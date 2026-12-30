"""phase 生命周期操作（P5 命令层）：add / insert / remove / list / next-decimal / set-type。

自由模式（mode: free）：平铺目录，无 ROADMAP，编号 max+1 或 NN.M。
标准模式（mode: standard）：ROADMAP.md `### Phase {N}: {name}` 条目 + 目录 + state。

v0.8.0 类型元数据（.physgo-phase.json）：
- add/insert：`--type` 必填（v0.8.0 批 3 起强制，fail-closed；批 2 兼容期的缺失态写入通道
  已移除，旧 phase 缺失类型经 `phase set-type` 补录）；
- set-type：唯一补录/改写命令（规范 02 §5/§6），引擎函数返回 dict，
  错误 = {"schema_version": 1, "error": ...}（由调用方决定 exit 1）。

0.9.2-b1 稳定 phase ID（专项 A，方案 A）：
- `.physgo-phase.json` additive `phase_id`（`p-`+8hex，与 NN 显示序分离、生命周期不变）；
  `_write_phase_meta_file` 为唯一写口漏斗——缺 id 时保留旧值/生成新值（写口触达
  旧 phase 即惰性回填，同一次原子写）；
- `phase resolve <NN|id>` 双向寻址（歧义 fail-closed）。
"""

from __future__ import annotations


import base64
import json
import os
import re
import shutil
import time
from pathlib import Path

from . import archive_tx
from . import plan_id
from . import plan_parser
from . import project_context as pc
from . import state_ops
from . import section_ops
from . import status_ops
from . import tx_lock
from . import wal_guard

_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现

_PHASE_HEADING_RE = re.compile(r"^#{2,4}\s+Phase\s+([0-9]+(?:\.[0-9]+)*)\s*[:：-]?\s*(.*)$")

# 0.9.2-b1：phase_id 形态（专项 A §3 方案 A；Q2 拍板 p-+8hex）
_PHASE_ID_RE = re.compile(r"^p-[0-9a-f]{8}$")

# 类型枚举与固定枚举序（规范 02 §2 / 规范 03 §3：literature < derivation < computation < general）
_PRIMARY_TYPES = ("literature", "derivation", "computation", "general")
_TYPE_ORDER = {t: i for i, t in enumerate(_PRIMARY_TYPES)}


def _slugify(description: str) -> str:
    slug = re.sub(r"[^\w\u4e00-\u9fff]+", "-", description.strip().lower()).strip("-")
    return slug or "phase"


def _phase_dir(root: str | Path, number: str) -> str:
    """按 phase 号找目录名（01 → 01-xxx）。"""
    dirs = pc.list_phases(root)
    try:
        return pc.find_phase_dir(number, dirs)
    except ValueError:
        return None


def phase_list(root: str | Path) -> dict:
    return {"mode": pc.project_mode(root), "phases": pc.list_phases(root)}


def _read_roadmap(root: str | Path) -> list[str] | None:
    path = pc.physgo_dir(root) / pc.ROADMAP_FILENAME
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None


def _write_roadmap(root: str | Path, lines: list[str]) -> None:
    path = pc.physgo_dir(root) / pc.ROADMAP_FILENAME
    rel = f"{pc.PROJECT_DIR_NAME}/{pc.ROADMAP_FILENAME}"
    from . import state_ops as _state_ops
    _state_ops._raise_owner_barrier(root, [rel])
    _state_ops._check_owner_phase(root, [path])
    from . import archive_tx
    archive_tx.assert_archive_write_allowed(root, path)
    section_ops.write_owner_bytes(
        root, relpath=f"{pc.PROJECT_DIR_NAME}/{pc.ROADMAP_FILENAME}",
        data=("\n".join(lines) + "\n").encode("utf-8"),
        operation="roadmap_write", target="roadmap", actor="phase_ops")


def _roadmap_phases(lines: list[str]) -> list[tuple[str, str, int]]:
    """[(number, name, line_index)]；number 经 phase_normalize 归一化（补零），
    使与 physgo 的补零语义（"01"）一致——修复 insert/remove 对未补零 ROADMAP 的失配。"""
    out = []
    for i, line in enumerate(lines):
        m = _PHASE_HEADING_RE.match(line.strip())
        if m:
            out.append((pc.phase_normalize(m.group(1)), (m.group(2) or "").strip(), i))
    return out


def _roadmap_style(lines: list[str]) -> dict:
    """检测既有 ROADMAP 条目标题风格：{heading, pad, sep}；无条目时默认补零 h3 冒号。"""
    style = {"heading": "### ", "pad": True, "sep": ": "}
    for line in lines:
        stripped = line.strip()
        m = _PHASE_HEADING_RE.match(stripped)
        if not m:
            continue
        hashes = len(stripped) - len(stripped.lstrip("#"))
        style["heading"] = "#" * hashes + " "
        style["pad"] = len(m.group(1)) >= 2 and m.group(1).startswith("0")
        rest = stripped[stripped.index("Phase") + len("Phase"):].strip()
        num_len = len(m.group(1))
        sep_raw = rest[num_len:]
        if sep_raw.startswith(("—", "-")) and not sep_raw.startswith(":"):
            style["sep"] = sep_raw.split()[0] + " " if sep_raw.strip() else ": "
        elif sep_raw.strip().startswith(":"):
            style["sep"] = ": "
        break
    return style


def _fmt_number(number: str, pad: bool) -> str:
    """按风格补零/去零："03" → "03"（pad）或 "3"；十进制 "01.1" → "1.1"。"""
    if pad:
        return number
    parts = number.split(".")
    parts[0] = str(int(parts[0]))
    return ".".join(parts)


def _fmt_heading(number: str, name: str, style: dict) -> str:
    return f"{style['heading']}Phase {_fmt_number(number, style['pad'])}{style['sep']}{name}"


def _update_state_position(root: str | Path, phase_number: str | None, name: str | None, total: int) -> None:
    # 0.9.8（§4.1）：current_phase_name/total_phases 为 loader 派生字段，
    # state.json 不再存储（STATE.md 人读标签仍镜像派生值）
    state = state_ops.load_state(root)
    position = state.setdefault("position", {})
    if phase_number is not None:
        position["current_phase"] = phase_number
    state_ops.save_state(root, state)
    lines = pc.read_text_file(pc.physgo_dir(root) / pc.STATE_MD_FILENAME)
    if lines is None:
        return
    md_lines = lines.splitlines()
    from .state_ops import _replace_field_line
    _replace_field_line(md_lines, "Current Position", "Total Phases", str(total))
    if phase_number is not None:
        _replace_field_line(md_lines, "Current Position", "Current Phase", str(phase_number))
        _replace_field_line(md_lines, "Current Position", "Current Phase Name", str(name or ""))
    state_ops._write_state_md(root, md_lines)


# ─── 类型元数据（.physgo-phase.json，规范 01 §2 / 规范 02 §4.1/§5） ──────────────


def _normalize_subtypes(primary_type: str | None, subtypes: list | None) -> list[str]:
    """subtypes 规范化（规范 03 §3）：去重 + 固定枚举序；非法枚举 / 等于主类型 → ValueError。

    fail-closed（规范 02 §5.3 #4，定夺 D4）：subtype == primary_type 拒绝而非静默剔除。
    """
    out: list[str] = []
    for s in subtypes or []:
        if not isinstance(s, str) or s not in _PRIMARY_TYPES:
            raise ValueError(
                f"invalid subtype {s!r} (must be one of {'/'.join(_PRIMARY_TYPES)})")
        if primary_type is not None and s == primary_type:
            raise ValueError(
                f"subtype {s!r} must not equal primary_type {primary_type!r}（账本 §1.2 规则 6）")
        if s not in out:
            out.append(s)
    out.sort(key=_TYPE_ORDER.__getitem__)
    return out


def _build_phase_meta(phase_type: str | None, subtypes: list | None) -> dict:
    """构造 .physgo-phase.json 核心内容（fail-closed：非法输入 ValueError，不写盘）。

    写入封闭（规范 01 §2.1 写方只写核心键、缺省显式写出）：schema_version 恒 1、
    primary_type 校验 ∈ 枚举或 null、subtypes 经 _normalize_subtypes 规范化
    （固定枚举序，规范 03 §3）。`phase_id` 不在此构造——由写口漏斗
    `_write_phase_meta_file` 统一 ensure（0.9.2-b1 additive）。不调用
    status_ops.validate_phase_meta：其排序检查用字典序 sorted()，与规范 03 §3 的
    固定枚举序（literature < derivation < computation < general）冲突（E1 遗留，见 flags）。
    """
    if phase_type is not None and phase_type not in _PRIMARY_TYPES:
        raise ValueError(
            f"invalid phase type {phase_type!r} (must be one of {'/'.join(_PRIMARY_TYPES)})")
    if phase_type is None and subtypes:
        raise ValueError("--subtype requires --type")
    return {
        "schema_version": 1,
        "primary_type": phase_type,
        "subtypes": _normalize_subtypes(phase_type, subtypes),
    }


def _new_phase_id() -> str:
    """生成 phase_id：`p-` + 8 hex（32bit：随机 32bit ^ 时间戳毫秒低 24bit，碰撞概率可忽略）。"""
    raw = int.from_bytes(os.urandom(4), "big")
    stamp = int(time.time() * 1000) & 0xFFFFFF
    return f"p-{(raw ^ stamp) & 0xFFFFFFFF:08x}"


def _read_meta_phase_id(phase_dir: Path) -> str | None:
    """读 phase 目录现有 phase_id；缺失/损坏/形态非法 → None。"""
    meta = pc.read_json_file(phase_dir / status_ops.PHASE_META_FILENAME) or {}
    pid = meta.get("phase_id")
    return pid if isinstance(pid, str) and _PHASE_ID_RE.fullmatch(pid) else None


def _write_phase_meta_file(phase_dir: Path, meta: dict) -> None:
    """原子写 .physgo-phase.json（0.9.2-b1 起为唯一写口漏斗）。

    phase_id ensure（additive，专项 A）：meta 缺合法 phase_id → 保留旧文件中的 id；
    旧文件也无 → 生成新 id（与同项目现存 id 去重，至多 5 次重试）。
    语义：新 phase 首次落盘即带 id；旧 phase 任一写口触达即惰性回填——只动
    本文件、同一次原子写完成（同事务）。
    """
    out = dict(meta)
    pid = out.get("phase_id")
    if not (isinstance(pid, str) and _PHASE_ID_RE.fullmatch(pid)):
        pid = _read_meta_phase_id(phase_dir)
        if pid is None:
            root_dir = phase_dir.parents[2] if len(phase_dir.parents) >= 3 else None
            used: set = set()
            if root_dir is not None:
                for d in pc.list_phases(root_dir):
                    meta_path = phase_dir.parent / d / status_ops.PHASE_META_FILENAME
                    data = pc.read_json_file(meta_path) or {}
                    v = data.get("phase_id")
                    if isinstance(v, str) and _PHASE_ID_RE.fullmatch(v):
                        used.add(v)
            for _ in range(5):
                candidate = _new_phase_id()
                if candidate not in used:
                    pid = candidate
                    break
            if pid is None:
                raise RuntimeError("phase_id collision after 5 attempts — refusing to guess")
        out["phase_id"] = pid
    path = phase_dir / status_ops.PHASE_META_FILENAME
    from . import archive_tx
    root_guess = phase_dir
    for parent in phase_dir.parents:
        if parent.name == "PhysGo":
            root_guess = parent.parent
            break
    from . import state_ops as _state_ops
    _state_ops._raise_owner_barrier(root_guess, [f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{phase_dir.name}/{status_ops.PHASE_META_FILENAME}"])
    _state_ops._check_owner_phase(root_guess, [path])
    archive_tx.assert_archive_write_allowed(root_guess, path)
    root_dir = phase_dir.parents[2] if len(phase_dir.parents) >= 3 else phase_dir
    rel = path.resolve().relative_to(Path(root_dir).resolve()).as_posix()
    section_ops.write_owner_bytes(
        root_dir, relpath=rel,
        data=(json.dumps(out, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
        operation="write_phase_meta", target="phase_meta", actor="phase_ops")


def _read_meta_or_error(root: str | Path, match_dir: str) -> tuple[str | None, str | None]:
    """读指定 phase 目录的 phase_id：返回 (phase_id, error)（error 非空时 id 为 None）。"""
    phase_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / match_dir
    if not (phase_dir / status_ops.PHASE_META_FILENAME).is_file():
        return None, f"phase {match_dir} 无 .physgo-phase.json（缺失类型元数据，无法提供 id）"
    pid = _read_meta_phase_id(phase_dir)
    if pid is None:
        return None, f"phase {match_dir} 尚无 phase_id（任一写口触达会自动回填）"
    return pid, None


def phase_resolve(root: str | Path, query: str) -> dict:
    """双向寻址：`phase resolve <NN|id>`（0.9.2-b1，专项 A 方案 A）。

    NN/十进制 → phase_id，或 phase_id → NN/目录；歧义/未找到 fail-closed
    （返回 {"schema_version": 1, "error": ...}，不抛错，由调用方决定 exit 1）。
    成功 → {query, mode, phase_number, phase_id, directory}。
    """
    def _err(message: str) -> dict:
        return {"schema_version": 1, "error": message}

    query = str(query).strip()
    if not query:
        return _err("phase query required（NN 或 phase_id，如 01 / 1.2 / p-3f9a2c1b）")
    dirs = pc.list_phases(root)
    if not dirs:
        return _err("no phases yet")
    if _PHASE_ID_RE.fullmatch(query):
        # id → phase（同 id 多目录 = 仓库损坏，fail-closed）
        hits = []
        for d in dirs:
            pid, err = _read_meta_or_error(root, d)
            if pid == query:
                hits.append(d)
        if len(hits) > 1:
            return _err(f"phase_id {query} is ambiguous: {sorted(hits)}（仓库损坏，请人工修复）")
        if not hits:
            known = sorted(pid for d in dirs
                           if (pid := _read_meta_or_error(root, d)[0]) is not None)
            return _err(f"no phase with phase_id {query!r}"
                        + (f" (known ids: {', '.join(known)})" if known else ""))
        match_dir = hits[0]
    else:
        # NN → phase（数字/目录查询，沿用 find_phase_dir 语义与歧义规则）
        try:
            match_dir = pc.find_phase_dir(query, dirs)
        except ValueError as exc:
            return _err(str(exc))
        if match_dir is None:
            return _err(f"phase {query!r} not found (known: {', '.join(dirs) or 'none'})")
    pid, err = _read_meta_or_error(root, match_dir)
    if err:
        return _err(err)
    return {
        "query": query,
        "mode": pc.project_mode(root),
        "phase_number": pc._phase_dir_number(match_dir),
        "phase_id": pid,
        "directory": f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{match_dir}",
    }


# ─── add ─────────────────────────────────────────────────────────────────────


@_locked
def phase_add(root: str | Path, description: str, *,
              phase_type: str | None = None, subtypes: list | None = None) -> dict:
    wal_guard.assert_no_pending_wal(root)
    archive_tx.assert_archive_write_allowed(root)
    if not description.strip():
        raise ValueError("phase description required")
    # 类型必填（v0.8.0 批 3 起强制，账本 §7 批 3：fail-closed，不创建任何文件；
    # 旧 phase 缺失类型经 `phase set-type` 补录）
    if phase_type is None:
        raise ValueError("phase type required (--type ∈ literature/derivation/computation/"
                         "general；v0.8.0 批 3 起强制；旧 phase 缺失类型请用 phase set-type 补录)")
    # 先校验类型参数（fail-closed：非法值拒绝，不创建任何文件）
    meta = _build_phase_meta(phase_type, subtypes)
    mode = pc.project_mode(root)
    if mode == "free":
        return _add_free(root, description, meta=meta, warning=None)
    return _add_standard(root, description, meta=meta, warning=None)


def _add_free(root: str | Path, description: str, *, meta: dict, warning: str | None) -> dict:
    dirs = pc.list_phases(root)
    next_num = 1
    for d in dirs:
        num = pc._phase_dir_number(d)
        if num and num.isdigit():
            next_num = max(next_num, int(num) + 1)
    padded = f"{next_num:02d}"
    slug = _slugify(description)
    phase_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / f"{padded}-{slug}"
    phase_dir.mkdir(parents=True, exist_ok=True)
    # v2.0（design §3.6/§3.8）：新 phase 只建 docs/ + work/ 子目录，不再写 PHASE.md
    for sub in ("docs", "work"):
        (phase_dir / sub).mkdir(exist_ok=True)
    _write_phase_meta_file(phase_dir, meta)
    _update_state_position(root, padded, description, len(pc.list_phases(root)))
    out = {
        "mode": "free",
        "phase_number": padded,
        "padded": padded,
        "name": description,
        "slug": slug,
        "directory": f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{padded}-{slug}",
        "roadmap_updated": False,
    }
    return out


def _add_standard(root: str | Path, description: str, *, meta: dict, warning: str | None) -> dict:
    lines = _read_roadmap(root)
    if lines is None:
        raise ValueError(f"no {pc.ROADMAP_FILENAME} found (standard mode requires roadmap)")
    phases = _roadmap_phases(lines)
    next_num = max((int(n) for n, _, _ in phases if n.isdigit()), default=0) + 1
    padded = f"{next_num:02d}"
    slug = _slugify(description)
    style = _roadmap_style(lines)
    entry = [
        "",
        _fmt_heading(padded, description, style),
        "",
        "**Goal:** ",
        "",
        "**Depends on:** ",
        "",
        "**Plans:**",
        "- ",
        "",
    ]
    lines.extend(entry)
    _write_roadmap(root, lines)
    phase_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / f"{padded}-{slug}"
    phase_dir.mkdir(parents=True, exist_ok=True)
    for sub in ("docs", "work"):
        (phase_dir / sub).mkdir(exist_ok=True)
    _write_phase_meta_file(phase_dir, meta)
    # S2-4：标准模式只更新 total_phases（计数），不移动 current_phase
    _update_state_position(root, None, None, len(pc.list_phases(root)))
    out = {
        "mode": "standard",
        "phase_number": padded,
        "padded": padded,
        "name": description,
        "slug": slug,
        "directory": f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{padded}-{slug}",
        "roadmap_updated": True,
    }
    return out


# ─── insert（十进制） ────────────────────────────────────────────────────────


def _decimal_entries(root: str | Path, base: str) -> list[int]:
    """base 的十进制编号集合（磁盘目录 + 标准模式 ROADMAP 条目合并，避免重复 heading）。"""
    decimals = []
    for d in pc.list_phases(root):
        m = re.match(rf"^{re.escape(base)}\.(\d+)(?:-|$)", d)
        if m:
            decimals.append(int(m.group(1)))
    if pc.project_mode(root) == "standard":
        lines = _read_roadmap(root)
        if lines is not None:
            for n, _, _ in _roadmap_phases(lines):
                m = re.match(rf"^{re.escape(base)}\.(\d+)$", n)
                if m:
                    decimals.append(int(m.group(1)))
    return sorted(set(decimals))


@_locked
def phase_insert(root: str | Path, after: str, description: str, *,
                 phase_type: str | None = None, subtypes: list | None = None) -> dict:
    wal_guard.assert_no_pending_wal(root)
    archive_tx.assert_archive_write_allowed(root)
    if not description.strip():
        raise ValueError("phase description required")
    if not re.match(r"^\d+(\.\d+)*$", after.strip()):
        raise ValueError(f"invalid after-phase: {after!r} (must be numeric like 1 / 01 / 1.2)")
    # 类型必填（v0.8.0 批 3 起强制，账本 §7 批 3：fail-closed，不创建任何文件）
    if phase_type is None:
        raise ValueError("phase type required (--type ∈ literature/derivation/computation/"
                         "general；v0.8.0 批 3 起强制)")
    # 先校验类型参数（fail-closed：非法值拒绝，不创建任何文件）
    meta = _build_phase_meta(phase_type, subtypes)
    mode = pc.project_mode(root)
    base = pc.phase_normalize(after)
    # S1-6：标准模式要求 after 已存在于 ROADMAP（fail-closed，不创建孤儿）
    if mode == "standard":
        lines = _read_roadmap(root)
        if lines is None:
            raise ValueError(f"no {pc.ROADMAP_FILENAME} found (standard mode requires roadmap)")
        if base not in {n for n, _, _ in _roadmap_phases(lines)}:
            raise ValueError(f"after-phase {after!r} not found in {pc.ROADMAP_FILENAME}")
    next_dec = (max(_decimal_entries(root, base)) + 1) if _decimal_entries(root, base) else 1
    number = f"{base}.{next_dec}"
    slug = _slugify(description)
    phase_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / f"{number}-{slug}"
    phase_dir.mkdir(parents=True, exist_ok=True)
    for sub in ("docs", "work"):
        (phase_dir / sub).mkdir(exist_ok=True)
    _write_phase_meta_file(phase_dir, meta)
    roadmap_updated = False
    if mode == "standard":
        lines = _read_roadmap(root)
        phases = _roadmap_phases(lines)
        style = _roadmap_style(lines)
        base_line = next((idx for n, _, idx in phases if n == base), None)
        if base_line is not None:
            insert_at = base_line + 1
            while insert_at < len(lines) and not lines[insert_at].strip().startswith("#"):
                insert_at += 1
            entry = [
                _fmt_heading(number, description + " (INSERTED)", style),
                "",
                "**Goal:** ",
                "",
                "**Depends on:** ",
                "",
                "**Plans:**",
                "- ",
                "",
            ]
            lines[insert_at:insert_at] = entry
            _write_roadmap(root, lines)
            roadmap_updated = True
    _update_state_position(root, number, description, len(pc.list_phases(root)))
    out = {
        "mode": mode,
        "phase_number": number,
        "after_phase": base,
        "name": description,
        "slug": slug,
        "directory": f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{number}-{slug}",
        "roadmap_updated": roadmap_updated,
    }
    return out


# ─── remove ──────────────────────────────────────────────────────────────────
# 0.9-b3（fixup §4.3，REL-02）：删除/重编号**事务化**——默认整树移入回收站
# `PhysGo/archived/removed/<NN>-<slug>-<时间戳>/`（D1），不 rmtree；`--purge` 才真删
# （skill 层二次确认）。执行前写 `.physgo-renumber-<ts>.json` journal（记录可逆动作表），
# 任一步异常按逆序回滚（目录移回/文件改名回退/ROADMAP·state 备份恢复），成功删 journal。
# 0.9.4-b2：purge **先暂存后真删**——先移入 `phases/.purge-tmp-<ts>/`（可逆、记反向），
# ROADMAP/重编号/state 全部提交成功后才真删；期间异常 → 逆序回滚完整移回。
# 0.9.5-b4（v0.9.5-fixup.md B22/F25）：
#  - purge 真删移出事务 = 提交（journal 收缴）后 best-effort 清理；rmtree 半删失败 →
#    保留残留并如实回报（purge_cleanup.ok=false + leftover），**绝不把残缺目录移回
#    假装恢复**（修复 0.9.4-b2 的 rmtree 半删伪回滚窗口）；
#  - phase_id 缺位回填 = 事务前**独立 preflight 提交**（F25 方案 A）：remove 失败唯一
#    允许残留的副作用 = 合法 additive phase_id（返回值 phase_id_backfilled 报告）。
# 进程级中断残留（journal + 暂存）供人工恢复。


def _remove_stamp() -> str:
    from datetime import datetime
    return datetime.now().strftime("%Y%m%dT%H%M%S%f")


def _removed_archive_base(root: str | Path) -> Path:
    """回收站根：PhysGo/archived/removed/（规范 08 白名单；0.9-b3 补 removed 子区）。"""
    return pc.physgo_dir(root) / "archived" / "removed"


def _journal_path(physgo_dir: Path, stamp: str) -> Path:
    """journal 落点：<PhysGo>/.physgo-renumber-<ts>.json（入参为已解析的 PhysGo 目录）。"""
    return physgo_dir / f".physgo-renumber-{stamp}.json"


def _tx_move(src: Path, dst: Path) -> None:
    """事务动作原语：目录/文件移动（测试故障注入点）。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)


def _tx_rename(src: Path, dst: Path) -> None:
    """事务动作原语：目录内文件改名（测试故障注入点；0.9.6-b5 起改名逐对先记后做）。"""
    src.rename(dst)


def _tx_text_backup(path: Path, stamp: str) -> Path | None:
    """写前文本备份：返回备份路径（成功恢复用）；文件不存在 → None。"""
    if not path.is_file():
        return None
    bak = path.with_name(f"{path.name}.bak-{stamp}")
    shutil.copy2(path, bak)
    return bak


def _tx_write_text(path: Path, lines: list[str]) -> None:
    """事务动作原语：文本写（测试故障注入点）。lines 为无尾换行的行列表。"""
    physgo_dir = wal_guard.physgo_dir_for_path(path)
    if physgo_dir is not None:
        wal_guard.assert_no_pending_wal(physgo_dir, paths=[str(path)])
        wal_guard.assert_phase_writable(physgo_dir, path)
    tmp = path.with_name(path.name + ".txn-tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    tmp.replace(path)


# ─── 0.9.6-b5 durable WAL + recovery（v0.9.6-fixup §3-b5，addendum §1） ────────

_WAL_PREPARED = "prepared"
_WAL_APPLYING = "applying"
_WAL_APPLIED = "applied"
_WAL_COMMITTED = "committed"


def _wal_write(path: Path, doc: dict) -> None:
    """durable WAL 落盘：原子替换 + 文件 fsync + 目录 fsync（尽力）。"""
    from . import archive_tx
    archive_tx.mark_active_phase_wal(path)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8")
    with open(tmp, "rb") as fh:
        os.fsync(fh.fileno())
    tmp.replace(path)
    try:
        dfd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass  # 目录 fsync 平台不可用 → 文件 fsync 已尽力


def _wal_read(path: Path) -> dict | None:
    """容错读 journal/WAL：解析失败 → None（调用方按 unresolved 报告，不删）。"""
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return doc if isinstance(doc, dict) else None


# ─── P0-02：WAL closed schema + containment（recover 边界校验，fail-closed） ──
# 合法形状穷举以生产者为唯一权威（L937-950 顶层 doc + _record L965-973 全部调用点
# L995-1112 + _tx_text_backup L513-518 + _remove_stamp L487-489 + 既有合法 fixture）：
# 顶层 12 键全必填、无未知键；动作仅 move/file_rename/text_restore 三形；
# 所有路径必须绝对且 resolve 后落在项目根内；move 落点限正式 phase 目录 /
# .purge-tmp-<stamp> 或 .renumber-tmp-<stamp> 暂存子项 / archived/removed 归档子项；
# file_rename 同父目录且父目录在上述白名单；text_restore 的 backup 限
# _tx_text_backup 通用形状或 F25-B meta 备份形状（null = 写前不存在，合法）。

_WAL_TOP_KEYS = frozenset({
    "schema_version", "tx_id", "op", "stamp", "status", "mode", "purge",
    "removed", "removed_numbers", "renumber", "phase_id_backfilled", "actions",
})
_WAL_OP_VALUES = frozenset({"phase_remove"})
_WAL_STATUS_VALUES = frozenset({_WAL_PREPARED, _WAL_APPLYING, _WAL_APPLIED,
                                _WAL_COMMITTED})
_WAL_MODE_VALUES = frozenset({"standard", "free"})
_WAL_ACTION_KINDS = frozenset({"move", "file_rename", "text_restore"})
_WAL_ACTION_KEYS = {
    "move": frozenset({"kind", "src", "dst"}),
    "file_rename": frozenset({"kind", "old", "new"}),
    "text_restore": frozenset({"kind", "path", "backup"}),
}
_WAL_STAMP_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_WAL_NUM_RE = re.compile(r"^\d+(?:\.\d+)*$")


def _wal_resolve(path_str: str) -> Path | None:
    """绝对路径解析（resolve 跟随 symlink；symlink 环/异常 → None = fail-closed）。"""
    try:
        return Path(path_str).resolve()
    except (OSError, RuntimeError):
        return None


def _wal_contained(root_res: Path, p_res: Path) -> bool:
    """p 位于项目根内（根自身也算，判据 root == p or root in p.parents）。"""
    return root_res == p_res or root_res in p_res.parents


def _wal_move_location(proj_res: Path, stamp: str, p_res: Path) -> str | None:
    """move 落点白名单分类（生产者形状穷举）：formal_phase / purge_staging /
    renumber_staging / archive；不在白名单 → None。"""
    phases = proj_res / pc.PHASES_DIR_NAME
    if p_res.parent == phases and p_res.name and not p_res.name.startswith("."):
        return "formal_phase"
    if p_res.parent == phases / f".purge-tmp-{stamp}" \
            and p_res.name and not p_res.name.startswith("."):
        return "purge_staging"
    if p_res.parent == phases / f".renumber-tmp-{stamp}" \
            and p_res.name and not p_res.name.startswith("."):
        return "renumber_staging"
    archive = proj_res / "archived" / "removed"
    if p_res.parent == archive and re.fullmatch(
            rf".+-{re.escape(stamp)}(?:-p-[0-9a-f]{{8}})?(?:-[0-9]+)?", p_res.name):
        return "archive"
    return None


def _wal_rename_parent_ok(proj_res: Path, stamp: str, parent: Path) -> bool:
    """file_rename 父目录白名单 = move 落点白名单（生产者 stage2：改名发生在
    .renumber-tmp-<stamp>/<phase_dir>/ 内，即暂存子项）；暂存目录自身不在此列。"""
    return _wal_move_location(proj_res, stamp, parent) is not None


def validate_wal_doc(physgo_dir: Path, wal_path: Path, doc: dict) -> list[str]:
    """校验 WAL 文档安全性。返回问题列表（空 = 安全）。fail-closed：任何一条
    不合法即整体判 unsafe，调用方不得执行任何动作。"""
    problems: list[str] = []

    # 1) 顶层键封闭：未知键 / 缺失必填键 / 类型或取值不符 → 问题
    unknown = [k for k in doc if k not in _WAL_TOP_KEYS]
    if unknown:
        problems.append(f"未知顶层键: {sorted(map(str, unknown))}")
    for key in sorted(_WAL_TOP_KEYS):
        if key not in doc:
            problems.append(f"缺失必填键: {key}")
            continue
        value = doc[key]
        if key == "schema_version":
            if type(value) is not int or value != 2:
                problems.append(f"schema_version 必须为 2（得 {value!r}）")
        elif key == "tx_id":
            if not isinstance(value, str) or not value:
                problems.append(f"tx_id 必须为非空 str（得 {value!r}）")
        elif key == "op":
            if value not in _WAL_OP_VALUES:
                problems.append(f"未知 op: {value!r}")
        elif key == "stamp":
            if not isinstance(value, str) or not value:
                problems.append(f"stamp 必须为非空 str（得 {value!r}）")
        elif key == "status":
            if value not in _WAL_STATUS_VALUES:
                problems.append(f"未知 status: {value!r}")
        elif key == "mode":
            if value not in _WAL_MODE_VALUES:
                problems.append(f"未知 mode: {value!r}")
        elif key == "purge":
            if type(value) is not bool:
                problems.append(f"purge 必须为 bool（得 {value!r}）")
        elif key == "removed":
            if not isinstance(value, list) or not all(
                    isinstance(v, str) and v for v in value):
                problems.append(f"removed 必须为非空 str 列表（得 {value!r}）")
        elif key == "removed_numbers":
            if not isinstance(value, list) or not all(
                    isinstance(v, str) and _WAL_NUM_RE.fullmatch(v) for v in value):
                problems.append(f"removed_numbers 必须为数字串列表（得 {value!r}）")
        elif key == "renumber":
            if not isinstance(value, dict) or not all(
                    isinstance(k, str) and k and isinstance(v, str) and v
                    for k, v in value.items()):
                problems.append(f"renumber 必须为 str→str 映射（得 {value!r}）")
        elif key == "phase_id_backfilled":
            if not isinstance(value, list) or not all(
                    isinstance(v, str) and v for v in value):
                problems.append(f"phase_id_backfilled 必须为非空 str 列表（得 {value!r}）")
        elif key == "actions":
            if not isinstance(value, list):
                problems.append(f"actions 必须为列表（得 {value!r}）")

    # 2) stamp 一致 + 字符集（生产者 _remove_stamp：%Y%m%dT%H%M%S）
    stamp = doc.get("stamp")
    if not isinstance(stamp, str) or not stamp:
        stamp = ""
    elif not _WAL_STAMP_RE.fullmatch(stamp):
        problems.append(f"stamp 字符集非法（限 [A-Za-z0-9._-]+）: {stamp!r}")
    elif wal_path.name != f".physgo-renumber-{stamp}.json":
        problems.append(f"stamp 与文件名不符: {stamp!r} vs {wal_path.name}")

    # 3) 动作封闭 + 路径 containment + 白名单落点 + 重复检测
    actions = doc.get("actions")
    proj_res = _wal_resolve(str(physgo_dir))
    if proj_res is None:
        problems.append("PhysGo 目录无法解析")
        return problems
    if not isinstance(actions, list):
        return problems  # actions 类型已记问题，不再深入
    root_res = proj_res.parent
    removed = doc.get("removed") if isinstance(doc.get("removed"), list) else []
    seen: dict[str, int] = {}
    for i, act in enumerate(actions):
        where = f"actions[{i}]"
        if not isinstance(act, dict):
            problems.append(f"{where} 非 dict（得 {act!r}）")
            continue
        kind = act.get("kind")
        if kind not in _WAL_ACTION_KINDS:
            problems.append(f"{where} 未知 action kind: {kind!r}")
            continue
        extra = [k for k in act if k not in _WAL_ACTION_KEYS[kind]]
        if extra:
            problems.append(f"{where} 多余键: {sorted(map(str, extra))}")
        for k in sorted(_WAL_ACTION_KEYS[kind]):
            if k not in act:
                problems.append(f"{where} 缺失键: {k}")
        canonical = json.dumps(act, sort_keys=True, ensure_ascii=False)
        seen[canonical] = seen.get(canonical, 0) + 1
        if seen[canonical] == 2:
            problems.append(f"重复动作: {canonical}")

        if kind == "move":
            for field in ("src", "dst"):
                raw = act.get(field)
                if not isinstance(raw, str):
                    problems.append(f"{where}.{field} 必须为绝对路径 str（得 {raw!r}）")
                    continue
                if not Path(raw).is_absolute():
                    problems.append(f"{where}.{field} 非绝对路径: {raw!r}")
                    continue
                pres = _wal_resolve(raw)
                if pres is None:
                    problems.append(f"{where}.{field} 路径无法解析: {raw!r}")
                    continue
                if not _wal_contained(root_res, pres):
                    problems.append(f"{where}.{field} 越出项目根: {raw!r}")
                    continue
                if _wal_move_location(proj_res, stamp, pres) is None:
                    problems.append(f"{where}.{field} 不在白名单落点: {raw!r}")
        elif kind == "file_rename":
            resolved: dict[str, Path] = {}
            ok = True
            for field in ("old", "new"):
                raw = act.get(field)
                if not isinstance(raw, str):
                    problems.append(f"{where}.{field} 必须为绝对路径 str（得 {raw!r}）")
                    ok = False
                    continue
                if not Path(raw).is_absolute():
                    problems.append(f"{where}.{field} 非绝对路径: {raw!r}")
                    ok = False
                    continue
                pres = _wal_resolve(raw)
                if pres is None:
                    problems.append(f"{where}.{field} 路径无法解析: {raw!r}")
                    ok = False
                    continue
                if not _wal_contained(root_res, pres):
                    problems.append(f"{where}.{field} 越出项目根: {raw!r}")
                    ok = False
                    continue
                resolved[field] = pres
            if ok and resolved["old"].parent != resolved["new"].parent:
                problems.append(f"{where} old/new 不同父目录: "
                                f"{resolved['old'].parent} vs {resolved['new'].parent}")
            elif ok and not _wal_rename_parent_ok(proj_res, stamp,
                                                  resolved["old"].parent):
                problems.append(f"{where} 父目录不在白名单: {resolved['old'].parent}")
        elif kind == "text_restore":
            raw = act.get("path")
            pres = None
            if not isinstance(raw, str):
                problems.append(f"{where}.path 必须为绝对路径 str（得 {raw!r}）")
            elif not Path(raw).is_absolute():
                problems.append(f"{where}.path 非绝对路径: {raw!r}")
            else:
                pres = _wal_resolve(raw)
                if pres is None:
                    problems.append(f"{where}.path 路径无法解析: {raw!r}")
                elif not _wal_contained(root_res, pres):
                    problems.append(f"{where}.path 越出项目根: {raw!r}")
            backup = act.get("backup")
            if backup is None:
                pass  # 写前不存在 → 生产者记 null（合法，回滚端按无备份跳过）
            elif not isinstance(backup, str):
                problems.append(f"{where}.backup 必须为 str/null（得 {backup!r}）")
            elif not Path(backup).is_absolute():
                problems.append(f"{where}.backup 非绝对路径: {backup!r}")
            else:
                bres = _wal_resolve(backup)
                if bres is None:
                    problems.append(f"{where}.backup 路径无法解析: {backup!r}")
                elif not _wal_contained(root_res, bres):
                    problems.append(f"{where}.backup 越出项目根: {backup!r}")
                elif pres is not None and bres == pres.with_name(
                        pres.name + f".bak-{stamp}"):
                    pass  # _tx_text_backup 通用形状（L513-518）
                elif pres is not None and pres.name == status_ops.PHASE_META_FILENAME \
                        and pres.parent.parent == proj_res / pc.PHASES_DIR_NAME \
                        and pres.parent.name in removed and bres.parent == proj_res \
                        and bres.name in (
                            f"{pres.parent.name}.physgo-phase.json.bak-{stamp}",
                            f".physgo-phase.json.bak-{stamp}"):
                    pass  # F25-B meta 备份形状（生产者 L993 / 既有合法 fixture）
                else:
                    problems.append(f"{where}.backup 与 path/stamp 不匹配: {backup!r}")
    return problems


def _rollback_actions(actions: list[dict]) -> list[str]:
    """逆序回滚动作表（存在性守卫 = 幂等）：返回 problems（空 = 干净回滚）。

    进程内异常路径与 `phase recover` 共用同一实现（单一恢复源）。
    move：dst 存在才移回；file_rename：new 存在才改回；
    text_restore：backup 存在才覆盖恢复（幂等）。
    """
    problems = []
    for act in reversed(actions):
        try:
            kind = act["kind"]
            if kind == "move":
                dst = Path(act["dst"])
                if dst.exists():
                    _tx_move(dst, Path(act["src"]))
            elif kind == "file_rename":
                new = Path(act["new"])
                if new.exists():
                    _tx_move(new, Path(act["old"]))
            elif kind == "text_restore":
                backup = act.get("backup")
                if backup is not None and Path(backup).exists():
                    shutil.copy2(Path(backup), Path(act["path"]))
            else:
                problems.append(f"unknown action kind: {kind}")
        except Exception as e:  # 回滚自身异常 → 保留 WAL 供 recover 兜底
            problems.append(f"{act.get('kind')}: {e}")
    return problems


def _purge_marker_path(physgo_dir: Path, stamp: str) -> Path:
    """purge cleanup marker 落点：<PhysGo>/.physgo-purge-pending-<ts>.json。"""
    return physgo_dir / f".physgo-purge-pending-{stamp}.json"


def _write_purge_marker(path: Path, *, tx_id: str, stamp: str, staging: str,
                        removed: list[str]) -> None:
    """committed 事务的 cleanup marker（先于 WAL 收缴落盘，fsync）。"""
    _wal_write(path, {
        "schema_version": 1,
        "tx_id": tx_id,
        "op": "phase_purge_cleanup",
        "stamp": stamp,
        "committed": True,
        "cleanup_pending": True,
        "staging": staging,
        "removed": removed,
    })


def _cleanup_tx_backups(physgo_dir: Path, stamp: str) -> None:
    """事务收尾：删除本 tx 生成的 PhysGo 根级备份 *.bak-<stamp>（成功路径；
    回滚需要备份时它们已被 text_restore 消费）。"""
    for p in physgo_dir.glob(f"*.bak-{stamp}"):
        try:
            p.unlink()
        except OSError:
            pass


def _staging_safe(physgo_dir: Path, staging_str) -> Path | None:
    """purge staging 路径 containment 校验（复核 P2-4，防 marker 损坏误删）：
    必须位于 <PhysGo>/phases/ 下且目录名以 .purge-tmp- 开头，否则返回 None。"""
    if not isinstance(staging_str, str) or not staging_str:
        return None
    try:
        staging = Path(staging_str).resolve()
    except OSError:
        return None
    phases_dir = (physgo_dir / pc.PHASES_DIR_NAME).resolve()
    if not (staging.parent == phases_dir
            and staging.name.startswith(".purge-tmp-")):
        return None
    return staging


def _cleanup_committed_purge(physgo_dir: Path, doc: dict) -> dict:
    """committed WAL 遗留 purge staging 的幂等续清（复核 P2-1）：重建 cleanup
    marker（durable）再 best-effort rmtree；失败 → marker 保留供后续 recover。"""
    stamp = doc.get("stamp")
    if not isinstance(stamp, str) or not stamp:
        return {"ok": False, "reason": "stamp 缺失"}
    staging = _staging_safe(physgo_dir, doc.get("staging"))
    if staging is None:
        staging = physgo_dir / pc.PHASES_DIR_NAME / f".purge-tmp-{stamp}"
        if not staging.exists():
            return {"ok": True, "staging": None}
        if not staging.name.startswith(".purge-tmp-"):
            return {"ok": False, "reason": "staging 形态异常（fail-closed 不删）"}
    marker = _purge_marker_path(physgo_dir, stamp)
    try:
        _write_purge_marker(marker, tx_id=str(doc.get("tx_id") or f"tx-{stamp}"),
                            stamp=stamp, staging=str(staging),
                            removed=doc.get("removed") or [])
    except OSError as exc:
        return {"ok": False, "reason": f"marker write failed: {exc}"}
    return _purge_cleanup_once(marker, staging)


def _purge_cleanup_once(marker: Path, staging: Path) -> dict:
    """purge 真删清理（幂等）：rmtree staging → 成功收缴 marker。

    rmtree 半删失败 → marker 保留（committed=true/cleanup_pending=true）供
    recover/health 幂等续清（purge_cleanup.ok=false + leftover，不伪回滚）。
    """
    try:
        shutil.rmtree(staging)
    except FileNotFoundError:
        pass  # crash 恰在 rmtree 完成与 marker 收缴之间 → 视为已清
    except OSError as exc:
        return {"ok": False, "leftover": str(staging), "error": str(exc)}
    marker.unlink(missing_ok=True)
    archive_tx.unmark_active_phase_wal(marker)
    return {"ok": True, "leftover": None}


# ─── 0.9.9 close WAL（P0-2：close_plan durable WAL + 崩溃恢复）────────────

_CLOSE_WAL_SCHEMA_VERSION = 1
_CLOSE_WAL_TOP_KEYS = frozenset({
    "schema_version", "tx_id", "op", "stamp", "status", "step", "phase",
    "phase_dir", "plan", "files",
})
_CLOSE_WAL_STEPS = frozenset({"preflight", "summary", "promotion", "acceptance"})
_CLOSE_WAL_STATUSES = frozenset({_WAL_PREPARED, _WAL_APPLYING})


def close_wal_stamp() -> str:
    """close WAL 时间戳（与 _remove_stamp 同格式 %Y%m%dT%H%M%S%f）。"""
    return _remove_stamp()


def close_wal_path(physgo_dir: Path, stamp: str) -> Path:
    """close WAL 落点：<PhysGo>/.physgo-close-wal-<stamp>.json。"""
    return physgo_dir / f".physgo-close-wal-{stamp}.json"


def write_close_wal(physgo_dir: Path, *, tx_id: str, stamp: str, step: str,
                    phase: str, phase_dir: str, plan: str,
                    files: dict) -> Path:
    """durable close WAL 落盘（fsync）；files = {绝对路径: bytes | None}。

    bytes → base64 存储；None = 写前不存在（回滚端按删除处理）。返回 WAL 路径。
    """
    def _sha_of_path(path_str: str) -> str:
        import hashlib as _hl
        p = Path(path_str)
        try:
            if not p.is_file() or p.is_symlink():
                return "missing"
            return _hl.sha256(p.read_bytes()).hexdigest()
        except OSError:
            return "unreadable"
    def _sha_of_blob(blob) -> str:
        import hashlib as _hl
        if blob is None:
            return "missing"
        return _hl.sha256(blob).hexdigest()
    doc = {
        "schema_version": _CLOSE_WAL_SCHEMA_VERSION,
        "tx_id": tx_id,
        "op": "close_plan",
        "stamp": stamp,
        "status": _WAL_PREPARED,
        "step": step,
        "phase": phase,
        "phase_dir": phase_dir,
        "plan": plan,
        "files": {
            path_str: (base64.b64encode(blob).decode("ascii")
                       if blob is not None else None)
            for path_str, blob in sorted(files.items())
        },
        "observed_hashes": {ks: _sha_of_path(ks) for ks in sorted(files)},
        "allowed_hashes": {ks: [_sha_of_blob(blob)]
                           for ks, blob in sorted(files.items())},
    }
    path = close_wal_path(physgo_dir, stamp)
    _wal_write(path, doc)
    return path


def update_close_wal_step(physgo_dir: Path, stamp: str, *, step: str) -> None:
    """把当前步推进写回 WAL（durable，fsync）。"""
    path = close_wal_path(physgo_dir, stamp)
    doc = _wal_read(path)
    if doc is None:
        raise RuntimeError(f"close WAL unreadable while updating step: {path}")
    doc["step"] = step
    doc["status"] = _WAL_APPLYING
    import hashlib as _hl
    observed = {}
    for pstr in sorted((doc.get("files") or {}).keys()):
        fp = Path(pstr)
        try:
            if not fp.is_file() or fp.is_symlink():
                observed[pstr] = "missing"
            else:
                observed[pstr] = _hl.sha256(fp.read_bytes()).hexdigest()
        except OSError:
            observed[pstr] = "unreadable"
    doc["observed_hashes"] = observed
    _wal_write(path, doc)


def close_wal_allow_hash(physgo_dir: Path, stamp: str, path_str: str,
                         new_sha256: str) -> None:
    """Persist an expected post-write sha256 into close WAL BEFORE the write.

    Recovery accepts pre-image or any transaction-recorded expected post hash.
    """
    path = close_wal_path(physgo_dir, stamp)
    doc = _wal_read(path)
    if doc is None:
        raise RuntimeError(f"close WAL unreadable while recording allowed hash: {path}")
    files = doc.get("files")
    if not isinstance(files, dict):
        raise RuntimeError("close WAL files invalid while recording allowed hash")
    target_res = _wal_resolve(str(path_str))
    key = None
    for k in files:
        kr = _wal_resolve(str(k))
        if kr is not None and target_res is not None and kr == target_res:
            key = k
            break
    if key is None:
        raise RuntimeError("close WAL allow hash target not in close four-file set")
    allowed = doc.get("allowed_hashes")
    if not isinstance(allowed, dict):
        allowed = {}
        doc["allowed_hashes"] = allowed
    vals = allowed.setdefault(key, [])
    if not isinstance(vals, list):
        vals = []
        allowed[key] = vals
    if new_sha256 not in vals:
        vals.append(new_sha256)
    _wal_write(path, doc)


def remove_close_wal(physgo_dir: Path, stamp: str) -> None:
    """成功路径收缴 WAL（unlink + 目录 fsync 尽力）。"""
    path = close_wal_path(physgo_dir, stamp)
    path.unlink(missing_ok=True)
    archive_tx.unmark_active_phase_wal(path)
    try:
        dfd = os.open(str(physgo_dir), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass  # 目录 fsync 平台不可用 → unlink 已尽力


def restore_close_wal_files(doc: dict) -> None:
    """按 WAL files 快照精确恢复字节；外部改动不盲覆 → recover_conflict。"""
    import hashlib as _hl
    files = doc.get("files") if isinstance(doc.get("files"), dict) else {}
    file_keys = set(files.keys())
    allowed = doc.get("allowed_hashes")
    observed = doc.get("observed_hashes")
    conflicts = []
    if isinstance(allowed, dict) and allowed:
        for path_str, vals in allowed.items():
            if path_str not in file_keys:
                conflicts.append({"reason": "invalid_hash_key"})
                continue
            if not isinstance(vals, list) or any(not isinstance(v, str) for v in vals):
                conflicts.append({"path": path_str, "reason": "invalid_expected_list"})
                continue
            fp = Path(path_str)
            try:
                if not fp.is_file() or fp.is_symlink():
                    cur = "missing"
                else:
                    cur = _hl.sha256(fp.read_bytes()).hexdigest()
            except OSError:
                cur = "unreadable"
            if cur not in set(vals):
                conflicts.append({"path": path_str,
                                  "expected_allowed_sha256": list(vals),
                                  "current_sha256": cur})
    elif isinstance(observed, dict) and observed:
        for path_str, exp in observed.items():
            if path_str not in file_keys:
                conflicts.append({"reason": "invalid_hash_key"})
                continue
            fp = Path(path_str)
            try:
                if not fp.is_file() or fp.is_symlink():
                    cur = "missing"
                else:
                    cur = _hl.sha256(fp.read_bytes()).hexdigest()
            except OSError:
                cur = "unreadable"
            if cur != exp:
                conflicts.append({"path": path_str, "expected_sha256": exp,
                                 "current_sha256": cur})
    if conflicts:
        raise wal_guard.RecoverConflictError(
            "recover_conflict: close WAL 恢复前检测到外部改动，拒绝覆盖"
            "（保留 WAL 待用户确认）", conflicts=conflicts)
    stamp = str(doc.get("stamp") or "x")
    for path_str, b64 in (doc.get("files") or {}).items():
        p = Path(path_str)
        if b64 is None:
            p.unlink(missing_ok=True)
            continue
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + f".close-restore-{stamp}.tmp")
        tmp.write_bytes(base64.b64decode(b64))
        with open(tmp, "rb") as fh:
            os.fsync(fh.fileno())
        tmp.replace(p)
        try:
            dfd = os.open(str(p.parent), os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        except OSError:
            pass  # 目录 fsync 平台不可用 → 文件 fsync 已尽力


def validate_close_wal_doc(physgo_dir: Path, wal_path: Path, doc: dict) -> list[str]:
    """close WAL closed schema + 路径 containment + 精确四文件 allowlist 校验
    （fail-closed）。

    返回问题列表（空 = 安全可回滚）；任何一条不合法 → recover 拒执行并保留文件。
    """
    problems: list[str] = []
    if not isinstance(doc, dict):
        return ["doc 非对象"]
    allowed_top = _CLOSE_WAL_TOP_KEYS | {"observed_hashes", "allowed_hashes"}
    unknown = [k for k in doc if k not in allowed_top]
    if unknown:
        problems.append(f"未知顶层键: {sorted(map(str, unknown))}")
    for key in sorted(_CLOSE_WAL_TOP_KEYS):
        if key not in doc:
            problems.append(f"缺失必填键: {key}")
            continue
        value = doc[key]
        if key == "schema_version":
            if type(value) is not int or value != _CLOSE_WAL_SCHEMA_VERSION:
                problems.append(f"schema_version 必须为 {_CLOSE_WAL_SCHEMA_VERSION}"
                                f"（得 {value!r}）")
        elif key in ("tx_id", "phase", "phase_dir", "plan"):
            if not isinstance(value, str) or not value:
                problems.append(f"{key} 必须为非空 str（得 {value!r}）")
        elif key == "op":
            if value != "close_plan":
                problems.append(f"op 必须为 close_plan（得 {value!r}）")
        elif key == "stamp":
            if not isinstance(value, str) or not value:
                problems.append(f"stamp 必须为非空 str（得 {value!r}）")
            elif not _WAL_STAMP_RE.fullmatch(value):
                problems.append(f"stamp 字符集非法: {value!r}")
            elif wal_path.name != f".physgo-close-wal-{value}.json":
                problems.append(f"stamp 与文件名不符: {value!r} vs {wal_path.name}")
        elif key == "status":
            if value not in _CLOSE_WAL_STATUSES:
                problems.append(f"未知 status: {value!r}")
        elif key == "step":
            if value not in _CLOSE_WAL_STEPS:
                problems.append(f"未知 step: {value!r}")
        elif key == "files":
            if not isinstance(value, dict):
                problems.append(f"files 必须为对象（得 {value!r}）")
        elif key == "observed_hashes":
            if not isinstance(value, dict) or any(
                    not isinstance(k, str) or not isinstance(v, str)
                    for k, v in value.items()):
                problems.append("observed_hashes 必须为 str→str 对象")
        elif key == "allowed_hashes":
            if not isinstance(value, dict) or any(
                    not isinstance(k, str) or not isinstance(v, list)
                    or any(not isinstance(x, str) for x in v)
                    for k, v in value.items()):
                problems.append("allowed_hashes 必须为 str→list[str] 对象")
    files = doc.get("files")
    proj_res = _wal_resolve(str(physgo_dir))
    root_res = proj_res.parent if proj_res is not None else None
    if root_res is None:
        problems.append("PhysGo 目录无法解析")
        return problems
    if isinstance(files, dict):
        for path_str, b64 in sorted(files.items()):
            where = f"files[{path_str!r}]"
            if not isinstance(path_str, str) or not Path(path_str).is_absolute():
                problems.append(f"{where} 键必须为绝对路径 str")
                continue
            pres = _wal_resolve(path_str)
            if pres is None:
                problems.append(f"{where} 路径无法解析")
                continue
            if not _wal_contained(root_res, pres):
                problems.append(f"{where} 越出项目根")
            if b64 is None:
                continue
            if not isinstance(b64, str):
                problems.append(f"{where} 值必须为 str/null（得 {b64!r}）")
                continue
            try:
                base64.b64decode(b64, validate=True)
            except (ValueError, TypeError):
                problems.append(f"{where} 非合法 base64")
    # ── 0.9.10（P0-05）：精确四文件 allowlist ──
    # 由 phase/phase_dir 重算唯一合法文件集（项目 CONTEXT / phase CONTEXT /
    # phase SUMMARY / phase status）：files 键（resolve 后）必须精确等于该集合；
    # phase_dir（相对项目根或绝对均可）resolve 后必须等于 find_phase 的真实目录；
    # plan 必须 canonical 且属于该 phase 的声明集。
    phase = doc.get("phase")
    plan = doc.get("plan")
    phase_dir = doc.get("phase_dir")
    if (isinstance(phase, str) and phase and isinstance(plan, str) and plan
            and isinstance(phase_dir, str) and phase_dir):
        project_root = physgo_dir.parent
        try:
            info = pc.find_phase(project_root, phase)
        except ValueError as exc:
            info = None
            problems.append(f"phase 定位歧义（fail-closed）: {exc}")
        if info is None:
            problems.append(f"phase 不存在: {phase!r}")
        else:
            expected_dir = root_res / info["phase_dir"]
            expected_res = _wal_resolve(str(expected_dir))
            given_res = (_wal_resolve(phase_dir) if Path(phase_dir).is_absolute()
                         else _wal_resolve(str(root_res / phase_dir)))
            if expected_res is None or given_res is None \
                    or given_res != expected_res:
                problems.append(f"phase_dir 不是该 phase 真实目录: {phase_dir!r}")
            elif not expected_res.is_dir():
                problems.append(f"phase 目录不存在/非目录: {str(expected_dir)!r}")
            padded = info.get("padded_phase") or ""
            if isinstance(files, dict) and padded and expected_res is not None:
                allowed = {
                    proj_res / pc.CONTEXT_FILENAME,
                    expected_res / f"{padded}-CONTEXT.md",
                    expected_res / f"{padded}{pc.SUMMARY_SUFFIX}",
                    expected_res / status_ops.PHASE_STATUS_FILENAME,
                }
                keys: set = set()
                for path_str in files:
                    if isinstance(path_str, str) and Path(path_str).is_absolute():
                        pres = _wal_resolve(path_str)
                        if pres is not None:
                            keys.add(pres)
                if keys != allowed:
                    problems.append(
                        "files 必须恰为 close_plan 四文件 allowlist"
                        f"（键 {sorted(str(p) for p in keys)}）")
                # R2-2: hash maps keys must be subset of validated close four
                # files allowlist (no external path hash oracle).
                file_key_strs = set()
                if isinstance(files, dict):
                    file_key_strs = {k for k in files
                                     if isinstance(k, str)}
                valid_files = {str(p) for p in allowed}
                # absolute maybe resolve variants; compare resolved sets
                def _key_ok(k: str) -> bool:
                    if not isinstance(k, str) or not Path(k).is_absolute():
                        return False
                    if k not in file_key_strs:
                        return False
                    kr = _wal_resolve(k)
                    if kr is None:
                        return False
                    return str(kr) in valid_files
                for hname in ("observed_hashes", "allowed_hashes"):
                    hv = doc.get(hname)
                    if hv is None:
                        continue
                    if isinstance(hv, dict):
                        for k, v in hv.items():
                            if not _key_ok(k):
                                problems.append(
                                    f"{hname} 含 allowlist 外/非法键（拒绝读取外部路径）")
                                continue
                            vals = v if isinstance(v, list) else [v]
                            for item in vals:
                                if not isinstance(item, str) or not (
                                        item in ("missing", "unreadable")
                                        or (len(item) == 64 and all(
                                            c in "0123456789abcdef" for c in item))):
                                    problems.append(f"{hname} 值非法")
        try:
            canon = plan_id.canonical(plan)
        except ValueError as exc:
            problems.append(f"plan 非法: {exc}")
        else:
            if canon != plan:
                problems.append(f"plan 非 canonical: {plan!r}（应为 {canon!r}）")
            chk = plan_parser.check_declared_plan(project_root, phase, plan)
            if not chk.get("ok"):
                problems.append(f"plan 未声明: {plan!r}（{chk.get('error')}）")
    return problems


def close_wal_pending(physgo_dir: Path, status_path: Path) -> list[dict]:
    """pending close WAL 中覆盖 status_path 的列表 [{path, stamp}]
    （供状态文件写口 fail-closed 守卫：未收敛 WAL 覆盖本文件 → 拒写）。"""
    out: list[dict] = []
    target = _wal_resolve(str(status_path))
    if target is None:
        return out
    for p in sorted(physgo_dir.glob(".physgo-close-wal-*.json")):
        doc = _wal_read(p)
        if doc is None or not isinstance(doc.get("files"), dict):
            continue
        if any(_wal_resolve(ps) == target for ps in doc["files"]):
            out.append({"path": str(p),
                        "stamp": p.name[len(".physgo-close-wal-"):-len(".json")]})
    return out


def phase_tx_residue(root: str | Path) -> list[dict]:
    """只读残留盘点（health 报告源 / recover 输入）：WAL、close WAL、purge marker、暂存目录。"""
    physgo_dir = pc.physgo_dir(root)
    out: list[dict] = []
    for p in sorted(physgo_dir.glob(".physgo-close-wal-*.json")):
        doc = _wal_read(p)
        stamp = p.name[len(".physgo-close-wal-"):-len(".json")]
        if doc is None:
            out.append({"kind": "close_wal", "path": str(p), "stamp": stamp,
                        "status": "unreadable"})
        else:
            out.append({"kind": "close_wal", "path": str(p), "stamp": stamp,
                        "schema_version": doc.get("schema_version"),
                        "status": doc.get("status"), "tx_id": doc.get("tx_id"),
                        "step": doc.get("step"), "phase": doc.get("phase"),
                        "plan": doc.get("plan")})
    for p in sorted(physgo_dir.glob(".physgo-renumber-*.json")):
        doc = _wal_read(p)
        stamp = p.name[len(".physgo-renumber-"):-len(".json")]
        if doc is None:
            out.append({"kind": "wal", "path": str(p), "stamp": stamp,
                        "status": "unreadable"})
        else:
            out.append({"kind": "wal", "path": str(p), "stamp": stamp,
                        "schema_version": doc.get("schema_version"),
                        "status": doc.get("status"),
                        "tx_id": doc.get("tx_id")})
    for p in sorted(physgo_dir.glob(".physgo-purge-pending-*.json")):
        doc = _wal_read(p)
        stamp = p.name[len(".physgo-purge-pending-"):-len(".json")]
        out.append({"kind": "purge_marker", "path": str(p), "stamp": stamp,
                    "committed": bool(doc and doc.get("committed")),
                    "staging": (doc or {}).get("staging")})
    phases_dir = physgo_dir / pc.PHASES_DIR_NAME
    if phases_dir.is_dir():
        for p in sorted(phases_dir.glob(".purge-tmp-*")):
            out.append({"kind": "purge_staging", "path": str(p)})
        for p in sorted(phases_dir.glob(".renumber-tmp-*")):
            out.append({"kind": "renumber_staging", "path": str(p)})
    return out


def _phase_recover_impl(root: str | Path, *, apply: bool = False) -> dict:
    """0.9.6-b5：遗留 WAL/marker 幂等收敛（`physgo phase recover`）。

    - WAL（.physgo-renumber-*.json）先过 `validate_wal_doc`（closed schema + 路径
      containment + 白名单落点，fail-closed）：校验不过 → unresolved（unsafe
      原因，apply 跳过并保留文件，绝不部分执行）；通过且 status != committed →
      逆序回滚全部已记录动作（存在性守卫幂等）；status=committed → 同样先过
      校验再直接收缴（副作用已全部生效）；不可读 → unresolved（fail-closed 不删）。
    - purge cleanup marker：幂等续清 staging（rmtree 半删失败 → marker 保留 +
      leftover 如实回报）。
    - 回滚后 `.renumber-tmp-<stamp>/` `.purge-tmp-<stamp>/` 空目录 rmdir；
      非空/无主 → unresolved（不静默删）。
    - 缺省 dry-run 零写；--apply 执行。返回 {applied, wal_rolled_back,
      journals_cleared, markers_cleaned, purge_leftover, unresolved}。
    """
    physgo_dir = pc.physgo_dir(root)
    if apply:
        archive_tx.assert_no_archive_wal_pending(root)
    residue = phase_tx_residue(root)
    wal_items = [r for r in residue if r["kind"] == "wal"]
    close_items = [r for r in residue if r["kind"] == "close_wal"]
    marker_items = [r for r in residue if r["kind"] == "purge_marker"]
    staging_items = [r for r in residue if r["kind"] in ("purge_staging",
                                                         "renumber_staging")]

    wal_plan: list[dict] = []
    for item in wal_items:
        wal_path = Path(item["path"])
        doc = _wal_read(wal_path)
        problems = validate_wal_doc(physgo_dir, wal_path, doc) if doc is not None else []
        if doc is None:
            wal_plan.append({"path": item["path"], "stamp": item["stamp"],
                             "action": "unresolved",
                             "reason": "unreadable（fail-closed 不删）"})
        elif problems:
            wal_plan.append({"path": item["path"], "stamp": item["stamp"],
                             "action": "unresolved",
                             "reason": "unsafe: " + problems[0]})
        elif doc.get("status") == _WAL_COMMITTED:
            wal_plan.append({"path": item["path"], "stamp": item["stamp"],
                             "action": "clear",
                             "reason": "committed（副作用已全部生效）"})
        else:
            wal_plan.append({"path": item["path"], "stamp": item["stamp"],
                             "action": "rollback",
                             "actions": len(doc.get("actions") or []),
                             "status": doc.get("status")})
    marker_plan = [{"path": m["path"], "stamp": m["stamp"], "staging": m.get("staging"),
                    "action": "cleanup_pending" if m.get("committed") else "unresolved"}
                   for m in marker_items]
    # 0.9.9（P0-2）：pending close WAL → 校验后按快照精确回滚（无 committed 形态）
    close_plan_items: list[dict] = []
    for item in close_items:
        wal_path = Path(item["path"])
        doc = _wal_read(wal_path)
        problems = validate_close_wal_doc(physgo_dir, wal_path, doc) if doc is not None else []
        if doc is None:
            close_plan_items.append({"path": item["path"], "stamp": item["stamp"],
                                     "action": "unresolved",
                                     "reason": "unreadable（fail-closed 不删）"})
        elif problems:
            close_plan_items.append({"path": item["path"], "stamp": item["stamp"],
                                     "action": "unresolved",
                                     "reason": "unsafe: " + problems[0]})
        else:
            close_plan_items.append({"path": item["path"], "stamp": item["stamp"],
                                     "action": "rollback",
                                     "files": len(doc.get("files") or {}),
                                     "step": doc.get("step")})
    wal_stamps = {w["stamp"] for w in wal_items}
    marker_staging = {m.get("staging") for m in marker_items if m.get("staging")}
    staging_unowned = [s for s in staging_items
                       if _stamp_of_path(s["path"], "renumber") not in wal_stamps
                       and _stamp_of_path(s["path"], "purge") not in wal_stamps
                       and str(s["path"]) not in marker_staging]
    archive_pending = wal_guard.archive_wal_pending(physgo_dir)
    archive_unresolved = [
        {"path": p["path"],
         "reason": "archive WAL pending/corrupt（不由 phase_recover 清理）"}
        for p in archive_pending]
    # 与 WAL 同 stamp 的暂存目录由回滚/收缴流程处理（见下），无主目录 → unresolved
    unresolved: list[dict] = list(staging_unowned)
    unresolved += [w for w in wal_plan if w["action"] == "unresolved"]
    unresolved += [c for c in close_plan_items if c["action"] == "unresolved"]
    unresolved += [m for m in marker_plan if m["action"] == "unresolved"]
    unresolved += archive_unresolved

    if not apply:
        return {
            "applied": False,
            "dry_run": True,
            "wal_plan": wal_plan,
            "close_wal_plan": close_plan_items,
            "marker_plan": marker_plan,
            "staging_unowned": [s["path"] for s in staging_unowned],
            "unresolved": [{"path": u.get("path", u.get("staging")), "reason":
                             u.get("reason", "see kind")} for u in unresolved],
            "hint": "dry-run 零写：--apply 执行回滚/收缴/幂等续清",
        }

    # 遇 archive WAL pending：phase_recover 不静默清理，fail-closed 拒绝写操作。
    if archive_pending:
        return {
            "applied": False,
            "dry_run": False,
            "unresolved": [{"path": u.get("path"), "reason": u.get("reason")}
                           for u in archive_unresolved],
            "hint": "存在 archive WAL pending/corrupt：拒绝 phase_recover 写操作"
                    "（需由 archive owner tx 恢复；不删 WAL）",
        }

    wal_rolled_back = 0
    journals_cleared = 0
    close_wals_cleared = 0
    markers_cleaned = 0
    purge_leftover: list[dict] = []
    recover_conflicts: list[dict] = []
    unsafe_stamps: set[str] = set()
    for item in wal_items:
        path = Path(item["path"])
        doc = _wal_read(path)
        if doc is None:
            continue  # unresolved 保留
        if validate_wal_doc(physgo_dir, path, doc):
            unsafe_stamps.add(item["stamp"])
            continue  # 校验不过 → 跳过该文件、保留文件（fail-closed，绝不部分执行）
        if doc.get("status") == _WAL_COMMITTED:
            # 复核 P2-1：committed fsync 与 marker 写之间的崩溃（或 marker 写失败）
            # → committed WAL + 残留 purge staging：重建 marker 幂等续清
            if doc.get("purge"):
                result = _cleanup_committed_purge(physgo_dir, doc)
                if not result.get("ok"):
                    purge_leftover.append({"stamp": item["stamp"],
                                           "leftover": item["path"],
                                           "error": result.get("reason")})
            path.unlink(missing_ok=True)
            archive_tx.unmark_active_phase_wal(path)
            journals_cleared += 1
            continue
        problems = _rollback_actions(doc.get("actions") or [])
        if problems:
            unresolved.append({"path": str(path),
                               "reason": "rollback problems: " + "; ".join(problems)})
            continue
        wal_rolled_back += 1
        # 收缴同 stamp 的空暂存目录（非空 = 回滚不完全 → 保留并报告）
        phases_dir = physgo_dir / pc.PHASES_DIR_NAME
        stamp = item["stamp"]
        for leftover in (phases_dir / f".purge-tmp-{stamp}",
                         phases_dir / f".renumber-tmp-{stamp}"):
            if leftover.is_dir():
                try:
                    leftover.rmdir()
                except OSError:
                    unresolved.append({"path": str(leftover),
                                       "reason": "staging 非空（回滚不完全），保留待人工"})
        path.unlink(missing_ok=True)
        archive_tx.unmark_active_phase_wal(path)
        journals_cleared += 1
    # 0.9.9（P0-2）：pending close WAL → 按快照精确回滚四文件 → 收缴（幂等）
    for item in close_items:
        path = Path(item["path"])
        doc = _wal_read(path)
        if doc is None:
            continue  # unresolved 保留
        if validate_close_wal_doc(physgo_dir, path, doc):
            continue  # 校验不过 → 保留文件（fail-closed，绝不部分执行）
        try:
            restore_close_wal_files(doc)
            remove_close_wal(physgo_dir, item["stamp"])
        except wal_guard.RecoverConflictError as exc:
            recover_conflicts.append({"wal": str(path),
                                      **exc.to_dict()})
            unresolved.append({"path": str(path),
                               "reason": f"recover_conflict: {exc}",
                               "error_code": "recover_conflict",
                               "conflicts": exc.conflicts})
            continue
        except Exception as exc:  # 恢复自身异常 → WAL 保留供下轮 recover 兜底
            unresolved.append({"path": str(path),
                               "reason": f"close WAL 恢复异常："
                                         f"{type(exc).__name__}: {exc}"})
            continue
        close_wals_cleared += 1
    for item in marker_items:
        path = Path(item["path"])
        doc = _wal_read(path)
        if doc is None or not doc.get("committed"):
            continue  # unresolved 保留
        staging = _staging_safe(physgo_dir, doc.get("staging"))
        if staging is None:
            # 复核 P2-4：staging 路径越界/形态异常 → fail-closed 不 rmtree
            unresolved.append({"path": str(path),
                               "reason": f"marker staging 异常：{doc.get('staging')!r}"})
            continue
        result = _purge_cleanup_once(path, staging)
        if result["ok"]:
            markers_cleaned += 1
        else:
            purge_leftover.append({"stamp": item["stamp"],
                                   "leftover": result["leftover"],
                                   "error": result["error"]})
    # staging_unowned 中实际与已收缴 WAL 关联的目录已被上面处理；残余无主 → unresolved
    for s in staging_unowned:
        if Path(s["path"]).exists():
            unresolved.append({"path": s["path"],
                               "reason": "无主暂存目录（无 WAL/marker），不自动删"})
    # P3：unresolved WAL（v1/损坏/unsafe）名下同 stamp 暂存目录一并点名（fail-closed）
    for item in wal_items:
        if (item["status"] == "unreadable" or item.get("schema_version") != 2
                or item["stamp"] in unsafe_stamps):
            stamp = item["stamp"]
            phases_dir = physgo_dir / pc.PHASES_DIR_NAME
            for leftover in (phases_dir / f".purge-tmp-{stamp}",
                             phases_dir / f".renumber-tmp-{stamp}"):
                if leftover.is_dir() and not any(
                        u.get("path") == str(leftover) for u in unresolved):
                    unresolved.append({"path": str(leftover),
                                       "reason": "unresolved WAL 名下暂存（不自动删）"})
    # journal 原子写中途崩溃的孤儿 .tmp（无同名 json）→ 收缴（写前崩溃 = 零副作用）
    for tmp in physgo_dir.glob(".physgo-renumber-*.json.tmp"):
        if not (physgo_dir / tmp.name[:-len(".tmp")]).exists():
            tmp.unlink(missing_ok=True)
    for tmp in physgo_dir.glob(".physgo-close-wal-*.json.tmp"):
        if not (physgo_dir / tmp.name[:-len(".tmp")]).exists():
            tmp.unlink(missing_ok=True)
    _res = {
        "applied": True,
        "dry_run": False,
        "recover_conflict": bool(recover_conflicts),
        "recover_conflicts": recover_conflicts,
        "wal_rolled_back": wal_rolled_back,
        "journals_cleared": journals_cleared,
        "close_wals_cleared": close_wals_cleared,
        "markers_cleaned": markers_cleaned,
        "purge_leftover": purge_leftover,
        "unresolved": unresolved,
        "hint": ("全部残留已收敛；复核：physgo phase list + physgo state validate"
                 if not unresolved and not purge_leftover
                 else "仍有 unresolved/leftover（见上，fail-closed 保留待人工）"),
    }
    if recover_conflicts:
        _res["error_code"] = "recover_conflict"
    return _res


@archive_tx.phase_wal_scope
def phase_recover(root: str | Path, *, apply: bool = False) -> dict:
    """遗留 WAL/purge marker 幂等收敛（dry-run 零锁零写；--apply 在项目锁内）。"""
    if not apply:
        return _phase_recover_impl(root, apply=False)
    with tx_lock.project_lock(root):
        return _phase_recover_impl(root, apply=True)


def _stamp_of_path(path: str, kind: str) -> str:
    """从暂存目录名提取 stamp（.purge-tmp-<ts> / .renumber-tmp-<ts>）。"""
    name = Path(path).name
    prefix = f".{kind}-tmp-"
    return name[len(prefix):] if name.startswith(prefix) else ""


def _phase_history_protected(phase_path: Path) -> str | None:
    """P1-C07 historical protection for remove/purge (E_HISTORY_PROTECTED)."""
    if not phase_path.is_dir():
        return None
    status_path = phase_path / status_ops.PHASE_STATUS_FILENAME
    if status_path.is_file():
        try:
            data = json.loads(status_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return "phase_status_corrupt"
        if not isinstance(data, dict):
            return "phase_status_corrupt"
        if data.get("close_history"):
            return "close_history"
        pa = data.get("phase_acceptance")
        if isinstance(pa, dict) and pa.get("accepted_by_user") is True:
            return "phase_acceptance"
        plans = data.get("plans")
        if isinstance(plans, dict):
            for key, entry in plans.items():
                if not isinstance(entry, dict):
                    continue
                acc = entry.get("acceptance")
                if isinstance(acc, dict) and (
                        acc.get("accepted_by_user") is True
                        or acc.get("stale") is True
                        or acc.get("override") is not None):
                    return f"plan.{key}.acceptance"
                if isinstance(entry.get("content_review"), dict):
                    return f"plan.{key}.content_review"
                asm = entry.get("assessment")
                if isinstance(asm, dict) and (
                        asm.get("status") == "pass" or asm.get("stale") is True):
                    return f"plan.{key}.assessment"
    for f in sorted(phase_path.glob("*-SUMMARY.md")):
        try:
            if "phy-plan-section-hash" in f.read_text(encoding="utf-8"):
                return f"protected_summary:{f.name}"
        except OSError:
            return f"protected_summary_unreadable:{f.name}"
    return None


@_locked
@archive_tx.phase_wal_scope
def phase_remove(root: str | Path, number: str, *, force: bool = False,
                 purge: bool = False) -> dict:
    """删除 phase（0.9-b3 事务化；默认移入回收站，purge=True 才真删）。

    - 删除集合 = 目标 + 其十进制子树（整数删除时，子随父删）
    - 标准模式：ROADMAP 删条目（含子树条目）、后续整数重编号（其十进制子树前缀同步）
    - 已完成 phase（含 SUMMARY.md）默认拒绝，需 force=True（S2-6）
    - current_phase：被删 → 回退剩余最后一个；被重编号 → 映射新号（S1-1）
    - 事务：0.9.6-b5 durable WAL v2（每条动作先 fsync 落盘再执行副作用；状态机
      prepared → applying → applied → committed）+ 逆序回滚（任一异常 → 目录/文件/
      ROADMAP/state/meta 恢复原状）；崩溃（SIGKILL/断电）遗留由
      `physgo phase recover --apply` 幂等收敛（health 检出报告）；
    - 0.9.6-b5（F25 方案 A → B 型）：phase_id 缺位回填**进入 WAL**（meta 先备份，
      失败/回滚恢复原 meta，不再残留 additive id，`phase_id_backfilled` 报告）；
      purge 真删 = committed 后先写 `.physgo-purge-pending-<ts>.json` cleanup marker
      （committed=true/cleanup_pending=true）再 best-effort 清理（rmtree 半删失败 →
      marker 保留 + `purge_cleanup.ok=false` + leftover，recover/health 幂等续清，
      不伪回滚）
    """
    from . import archive_tx
    archive_tx.assert_archive_write_allowed(root)
    if archive_tx.phase_is_archived(root, str(number)):
        raise archive_tx.ArchiveTxError(
            "E_PHASE_ARCHIVED",
            f"phase {number!r} is archived (read-only)")
    mode = pc.project_mode(root)
    dirs = pc.list_phases(root)
    target_dir = _phase_dir(root, number)
    if target_dir is None:
        raise ValueError(f"phase {number} not found (known: {', '.join(dirs) or 'none'})")
    normalized = pc.phase_normalize(number)
    is_decimal = "." in normalized

    # 1) 计算删除集合（目标 + 十进制子树）
    removed_dirs = [target_dir]
    if not is_decimal:
        removed_dirs += [d for d in dirs if re.match(rf"^{re.escape(normalized)}\.\d+", d)]
    removed_numbers = {pc.phase_normalize(d.split("-", 1)[0]) for d in removed_dirs
                       if re.match(r"^\d+(\.\d+)*", d)}

    # 2) 标准模式：纯计算 ROADMAP 新内容 + 重编号表（不写盘）
    roadmap_lines = None
    roadmap_updated = False
    renumber: dict = {}
    if mode == "standard":
        lines = _read_roadmap(root)
        if lines is None:
            raise ValueError(f"no {pc.ROADMAP_FILENAME} found (standard mode requires roadmap)")
        roadmap_lines, roadmap_updated, renumber = _compute_roadmap_removal(lines, removed_numbers)

    # 3) 校验：已完成 phase 保护（含子树），全部通过才执行
    for d in removed_dirs:
        phase_path = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / d
        protected = _phase_history_protected(phase_path)
        if protected is not None:
            return {"error": f"phase {d} 含受保护历史/close_history（{protected}）"
                             f"，拒绝 remove/purge（E_HISTORY_PROTECTED）；"
                             f"历史只读保护不可静默删除",
                    "error_code": "E_HISTORY_PROTECTED",
                    "history_reason": protected}
        if phase_path.is_dir() and any(
                f.name.endswith(pc.SUMMARY_SUFFIX) or f.name == pc.STANDALONE_SUMMARY
                for f in phase_path.iterdir() if f.is_file()):
            if not force:
                raise ValueError(f"phase {d} has SUMMARY.md (completed) — refuse to delete; "
                                 f"use --force to override (修订请走 phy:reset-phase 的 revise 路径)")

    # 4) 事务执行（0.9.6-b5 durable WAL v2：先记录后副作用 + fsync 状态机）
    # v0.9.6-fixup §3-b5 / addendum §1：journal 升级 durable WAL——
    #   每条动作先 fsync 落盘再执行副作用（禁先做后记）；状态机 prepared →
    #   applying → applied → committed（边界 fsync）；崩溃（SIGKILL/断电）遗留由
    #   `physgo phase recover --apply` 幂等收敛（health 检出报告，单一恢复实现）。
    # F25 方案 A → B 型：phase_id 缺位回填进入 WAL（meta 先备份，失败/回滚恢复
    #   原 meta，不再残留 additive id）。purge 真删 = committed 后先写
    #   `.physgo-purge-pending-<ts>.json` cleanup marker 再 best-effort rmtree；
    #   半删失败 → marker 保留（幂等续清），绝不把残缺目录移回假装恢复。
    physgo_dir = pc.physgo_dir(root)
    # v1.1.0 A3-1（C05）：写入口 WAL 屏障 + 归档只读保护（在任何 WAL/备份前）
    wal_guard.assert_no_pending_wal(root)
    try:
        wal_guard.assert_phase_writable(
            root, physgo_dir / pc.PHASES_DIR_NAME / target_dir)
    except wal_guard.PhaseArchivedError as exc:
        return {"error": str(exc), "error_code": exc.error_code,
                "path": exc.path}
    stamp = _remove_stamp()
    tx_id = f"tx-{stamp}"
    journal_path = _journal_path(physgo_dir, stamp)
    doc: dict = {
        "schema_version": 2,
        "tx_id": tx_id,
        "op": "phase_remove",
        "stamp": stamp,
        "status": _WAL_PREPARED,
        "mode": mode,
        "purge": bool(purge),
        "removed": removed_dirs,
        "removed_numbers": sorted(removed_numbers),
        "renumber": {k: v for k, v in sorted(renumber.items())},
        "phase_id_backfilled": [],
        "actions": [],
    }
    _wal_write(journal_path, doc)
    state_ops._active_phase_register(journal_path)

    phase_id_backfilled: list[str] = []
    purge_cleanup = {"ok": True, "leftover": None}
    purge_marker: Path | None = None
    target_archived_name: str | None = None
    purge_staging: Path | None = None
    renumbered_dirs: list[dict] = []
    tmp_dir: Path | None = None

    def _set_status(status: str) -> None:
        doc["status"] = status
        _wal_write(journal_path, doc)

    def _record(kind: str, **kw) -> None:
        """先记录后副作用：动作先 fsync 落盘（status=applying），随后才执行。"""
        doc["status"] = _WAL_APPLYING
        act = {"kind": kind}
        for key, value in kw.items():
            # Path → str（WAL JSON 序列化；回滚端统一 Path() 包裹）
            act[key] = str(value) if isinstance(value, Path) else value
        doc["actions"].append(act)
        _wal_write(journal_path, doc)

    def _rollback() -> None:
        problems = _rollback_actions(doc["actions"])
        if problems:
            raise RuntimeError("rollback incomplete — WAL left for "
                               "`physgo phase recover --apply`: " + "; ".join(problems))

    try:
        # 4.1 F25-B：phase_id 缺位回填（meta 备份入 WAL；失败/回滚恢复原 meta）
        for d in removed_dirs:
            src = physgo_dir / pc.PHASES_DIR_NAME / d
            meta_path = src / status_ops.PHASE_META_FILENAME
            if not (src.is_dir() and meta_path.is_file()):
                continue
            meta = pc.read_json_file(meta_path) or {}
            if isinstance(meta.get("phase_id"), str) \
                    and _PHASE_ID_RE.fullmatch(meta["phase_id"]):
                continue
            # 备份放 PhysGo 根（不进 phase 目录——phase 目录内容随目录移动/归档）
            backup = physgo_dir / f"{d}.physgo-phase.json.bak-{stamp}"
            shutil.copy2(meta_path, backup)
            _record("text_restore", path=meta_path, backup=backup)
            _write_phase_meta_file(src, meta)
            phase_id_backfilled.append(d)
        doc["phase_id_backfilled"] = phase_id_backfilled

        # 4.2 回收站/暂存（先记录反向动作；真删推迟到全部提交成功后）
        archive_base = _removed_archive_base(root)
        for d in removed_dirs:
            src = physgo_dir / pc.PHASES_DIR_NAME / d
            if not src.exists():
                continue
            if purge:
                # 0.9.4-b2：先暂存后真删——移入 phases/.purge-tmp-<ts>/ 且先记
                # 反向动作（可逆），保证后续步骤失败时 phase 能完整移回
                if purge_staging is None:
                    purge_staging = physgo_dir / pc.PHASES_DIR_NAME / f".purge-tmp-{stamp}"
                    purge_staging.mkdir(parents=True, exist_ok=True)
                staged = purge_staging / d
                _record("move", src=src, dst=staged)
                _tx_move(src, staged)
            else:
                # 0.9.2-b2：回收站名含 phase_id（B 型回填后必在，极端旧 phase 无后缀）
                pid = None
                meta_path = src / status_ops.PHASE_META_FILENAME
                meta = pc.read_json_file(meta_path) if meta_path.is_file() else None
                if meta is not None and isinstance(meta.get("phase_id"), str) \
                        and _PHASE_ID_RE.fullmatch(meta["phase_id"]):
                    pid = meta["phase_id"]
                suffix = f"-{pid}" if pid else ""
                dst = archive_base / f"{d}-{stamp}{suffix}"
                if dst.exists():
                    dst = archive_base / f"{d}-{stamp}{suffix}-{len(doc['actions'])}"
                if d == target_dir:
                    target_archived_name = dst.name
                _record("move", src=src, dst=dst)
                _tx_move(src, dst)

        # 4.3 ROADMAP（写前备份；先记后写）
        roadmap_bak = None
        if roadmap_lines is not None:
            rp = physgo_dir / pc.ROADMAP_FILENAME
            roadmap_bak = _tx_text_backup(rp, stamp)
            _record("text_restore", path=rp, backup=roadmap_bak)
            _tx_write_text(rp, roadmap_lines)

        # 4.4 重编号：目录两阶段 rename（全部旧→临时成功后，临时→新）+ 内部文件改名
        tmp_dir = physgo_dir / pc.PHASES_DIR_NAME / f".renumber-tmp-{stamp}"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        pending = []
        for old_num in sorted(renumber, key=lambda k: [int(s) for s in k.split(".")]):
            old_dir = _phase_dir(root, old_num)
            if old_dir is None:
                continue
            new_num = renumber[old_num]
            slug = old_dir.split("-", 1)[1] if "-" in old_dir else "phase"
            old_path = physgo_dir / pc.PHASES_DIR_NAME / old_dir
            new_path = physgo_dir / pc.PHASES_DIR_NAME / f"{new_num}-{slug}"
            if old_path != new_path and old_path.exists():
                pending.append({"old_path": old_path, "new_path": new_path})
        # 阶段一：旧 → 临时（每条先记后移）
        for item in pending:
            tmp_path = tmp_dir / item["old_path"].name
            _record("move", src=item["old_path"], dst=tmp_path)
            _tx_move(item["old_path"], tmp_path)
        # 阶段二：临时 → 新（内部 NN- 前缀文件改名先逐对记录再执行，随后移出）
        for item in pending:
            tmp_path = tmp_dir / item["old_path"].name
            old_name = item["old_path"].name
            new_name = item["new_path"].name
            old_num = old_name.split("-", 1)[0]
            new_num = new_name.split("-", 1)[0]
            renames = [(f, tmp_path / (new_num + f.name[len(old_num):]))
                       for f in tmp_path.iterdir()
                       if f.is_file() and f.name.startswith(old_num + "-")]
            for old_f, new_f in renames:
                _record("file_rename", old=old_f, new=new_f)
                _tx_rename(old_f, new_f)
            _record("move", src=tmp_path, dst=item["new_path"])
            _tx_move(tmp_path, item["new_path"])
            renumbered_dirs.append({"from": old_name, "to": new_name})
        try:
            tmp_dir.rmdir()  # 空（阶段二全部迁出）
        except OSError:
            pass

        # 4.5 state.json + STATE.md 镜像（写前各自备份；先记后写）
        state_bak = _tx_text_backup(physgo_dir / pc.STATE_JSON_FILENAME, stamp)
        md_bak = _tx_text_backup(physgo_dir / pc.STATE_MD_FILENAME, stamp)
        state = state_ops.load_state(root)
        position = state.setdefault("position", {})
        # 0.9.8（§4.1）：total_phases/current_phase_name 派生不存储；STATE.md 镜像照写
        total_after = len(pc.list_phases(root))
        current = pc.phase_normalize(str(position.get("current_phase") or ""))
        phase_changed = False
        new_name = None
        if current in removed_numbers:
            remaining = pc.list_phases(root)
            if remaining:
                head, _, name = remaining[-1].partition("-")
                position["current_phase"] = head
                new_name = name
            else:
                position["current_phase"] = None
                new_name = None
            phase_changed = True
        elif current in renumber:
            position["current_phase"] = renumber[current]
            new_name = None
            for d in pc.list_phases(root):
                if pc.phase_normalize(d.split("-", 1)[0]) == renumber[current]:
                    new_name = d.partition("-")[2] or None
                    break
            phase_changed = True
        _record("text_restore", path=physgo_dir / pc.STATE_JSON_FILENAME, backup=state_bak)
        state_ops.save_state(root, state)
        md_lines = state_ops._read_state_md(root)
        if md_lines is not None:
            from .state_ops import _replace_field_line
            changed = _replace_field_line(md_lines, "Current Position", "Total Phases",
                                          str(total_after))
            if phase_changed:
                changed = _replace_field_line(md_lines, "Current Position", "Current Phase",
                                              str(position["current_phase"] or "none")) or changed
                changed = _replace_field_line(md_lines, "Current Position", "Current Phase Name",
                                              str(new_name or "none")) or changed
            if changed:
                _record("text_restore", path=physgo_dir / pc.STATE_MD_FILENAME, backup=md_bak)
                _tx_write_text(physgo_dir / pc.STATE_MD_FILENAME, md_lines)
    except Exception:
        _rollback()
        for leftover in (tmp_dir, purge_staging):
            if leftover is not None:
                try:
                    leftover.rmdir()  # 空目录清理（非空 = 回滚不完全，保留待 recover）
                except OSError:
                    pass
        journal_path.unlink(missing_ok=True)  # 回滚成功 → WAL 收缴
        state_ops._active_phase_unregister(journal_path)
        archive_tx.unmark_active_phase_wal(journal_path)
        _cleanup_tx_backups(physgo_dir, stamp)  # 回滚消费后收缴本 tx 备份副本
        raise

    _set_status(_WAL_APPLIED)
    _set_status(_WAL_COMMITTED)
    # 4.6 purge cleanup marker（先落盘再收缴 WAL，再 best-effort 清理）
    if purge and purge_staging is not None and purge_staging.exists():
        marker = _purge_marker_path(physgo_dir, stamp)
        try:
            _write_purge_marker(marker, tx_id=tx_id, stamp=stamp,
                                staging=str(purge_staging), removed=removed_dirs)
            purge_marker = marker
        except OSError as exc:
            # marker 写失败（复核 P2-1）：不清（无 marker 的清理不可续）——
            # staging 保留，recover 走 committed-WAL 路径重建 marker 幂等续清
            purge_cleanup = {"ok": False, "leftover": str(purge_staging),
                             "error": f"purge marker write failed: {exc}"}
    journal_path.unlink(missing_ok=True)  # 事务已提交（回滚期结束）
    state_ops._active_phase_unregister(journal_path)
    archive_tx.unmark_active_phase_wal(journal_path)
    if purge_marker is not None:
        purge_cleanup = _purge_cleanup_once(purge_marker, purge_staging)
    _cleanup_tx_backups(physgo_dir, stamp)  # 事务收尾：本 tx 备份文件收缴（成功路径）
    return {
        "mode": mode,
        "removed": target_dir,
        "removed_subtree": removed_dirs[1:],
        "archived_to": (str(_removed_archive_base(root) / target_archived_name)
                        if not purge and removed_dirs and target_archived_name else None),
        "purged": bool(purge and removed_dirs),
        "roadmap_updated": roadmap_updated,
        "renumbered_dirs": renumbered_dirs,
        "phase_id_backfilled": phase_id_backfilled,
        "purge_cleanup": purge_cleanup,
        "remaining_phases": pc.list_phases(root),
    }


def _compute_roadmap_removal(lines: list[str], removed_numbers: set) -> tuple[list[str], bool, dict]:
    """纯计算：删除被删条目（含子树）并重编号后续整数与十进制子树。

    返回 (新行, 是否变更, 旧归一化号→新归一化号映射)。不写盘（事务化）。
    """
    phases = _roadmap_phases(lines)  # [(norm_num, name, idx)]
    targets = [(n, idx) for n, _, idx in phases if n in removed_numbers]
    if not targets:
        return lines, False, {}
    # 被删条目的行区间（标题 → 下一 phase 标题前）
    removed_ranges = []
    for n, idx in targets:
        end = len(lines)
        for n2, _, idx2 in phases:
            if idx2 > idx:
                end = idx2
                break
        removed_ranges.append((idx, end))
    # 逆序删行
    new_lines = lines[:]
    for start, end in sorted(removed_ranges, reverse=True):
        del new_lines[start:end]
    # 重编号：仅当删除的是整数 phase 时，后续整数顶层 -1、其十进制子树前缀同步
    # （删除十进制子 phase 不触发任何重编号，对齐官方语义）
    int_removed = [n for n in removed_numbers if "." not in n]
    renumber: dict = {}
    if int_removed:
        top = int(int_removed[0])
        for n, _, _ in _roadmap_phases(new_lines):
            if n in removed_numbers:
                continue
            parts = n.split(".")
            top_n = int(parts[0])
            if top_n > top:
                new_top = top_n - 1
                new_n = f"{new_top:02d}" + (n[len(parts[0]):] if len(parts) > 1 else "")
                renumber[n] = new_n
    style = _roadmap_style(new_lines)
    out = []
    for line in new_lines:
        m = _PHASE_HEADING_RE.match(line.strip())
        if m:
            key = pc.phase_normalize(m.group(1))
            if key in renumber:
                new_num = _fmt_number(renumber[key], style["pad"])
                out.append(line.replace(f"Phase {m.group(1)}", f"Phase {new_num}", 1))
                continue
        out.append(line)
    return out, True, renumber


@_locked
def phase_sync_plan(root: str | Path, phase_query: str) -> dict:
    """0.9-b2（fixup §4.2）：PLAN 修订后的 hash 同步（plan-phase 写盘后调用）。

    委托 status_ops.sync_plan_hashes（全 phase 条目比对当前 PLAN 文本 SHA-256；
    不匹配 → 相关 assessment/acceptance 置 stale:true + stale_reason:'plan_changed'，
    历史保留）；PLAN 不可解析/文件缺失由 status_ops 保守处理（不标 stale 不猜测）。
    失败 → {"schema_version": 1, "error": "<message>"}。
    """
    from . import archive_tx
    try:
        archive_tx.assert_archive_write_allowed(root)
        if archive_tx.phase_is_archived(root, str(phase_query)):
            return {"schema_version": 1, "error_code": "E_PHASE_ARCHIVED",
                    "error": f"phase {phase_query!r} is archived (read-only)"}
    except archive_tx.ArchiveTxError as exc:
        return {"schema_version": 1, "error_code": exc.error_code,
                "error": exc.message}
    def _err(message: str) -> dict:
        return {"schema_version": 1, "error": message}

    dirs = pc.list_phases(root)
    try:
        match_dir = pc.find_phase_dir(str(phase_query).strip(), dirs)
    except ValueError as exc:
        return _err(str(exc))
    if match_dir is None:
        return _err(f"phase {phase_query!r} not found (known: {', '.join(dirs) or 'none'})")
    result = status_ops.sync_plan_hashes(root, phase_query)
    if not result.get("written"):
        return _err(result.get("error", "sync-plan failed"))
    return {"phase_number": pc._phase_dir_number(match_dir),
            "written": True,
            "staled_on_plan_change": result.get("staled_on_plan_change") or []}


# ─── refs 只读审计 + assign-id 批量回填（0.9.2-b2，专项 A 方案 A） ─────────────

_PLAN_TOKEN_RE = re.compile(r"(?<!\d)(\d+(?:\.\d+)*)-(\d{2})(?!\d)")
_PLAN_HEADING_RE = re.compile(r"^#{2,6}\s+(\d+(?:\.\d+)*)-(\d{2})(?:\s|$)")
_PHASE_WORD_RE = re.compile(r"Phase\s+([0-9]+(?:\.[0-9]+)*)")


def _refs_err(message: str) -> dict:
    return {"schema_version": 1, "error": message}


def _md_kind(name: str) -> str:
    if name.endswith(pc.SUMMARY_SUFFIX) or name == pc.STANDALONE_SUMMARY:
        return "summary_token"
    if name.endswith(pc.CONTEXT_SUFFIX) or name == pc.STANDALONE_CONTEXT:
        return "context_token"
    return "plan_token"


def _active_phase_nums(root: str | Path) -> dict:
    """现存 phase 目录号（归一化）→ 目录名。"""
    return {pc._phase_dir_number(d): d for d in pc.list_phases(root)}


def phase_refs(root: str | Path, query: str) -> dict:
    """只读引用审计：`phase refs <NN|id>`（0.9.2-b2，v1 不自动改写 prose）。

    - references：目标 phase 现 NN 在各处的引用点（ROADMAP 标题 / state.position /
      PLAN·SUMMARY·CONTEXT 小节头与正文 token / status plans keys / CONTEXT `Phase NN`
      节 / 回收站含同 id 的归档副本）；
    - self_drift：目标目录**内部**引用旧 NN 的条目（重编号后 PLAN 小节头、status plans
      keys、SUMMARY 键不随目录号变——账本 §1.3 已知语义，v1 只列出供人工修订）；
    - unresolved_pointers：全仓结构化引用（Phase NN / `## NN-MM` 标题）指向现存与回收站
      之外任何 phase 的号（重编号/删除后残留指针候选）。
    错误 → {"schema_version": 1, "error": ...}。
    """
    resolved = phase_resolve(root, query)
    if "error" in resolved:
        return resolved
    num = resolved["phase_number"]
    pid = resolved["phase_id"]
    dir_name = resolved["directory"].rsplit("/", 1)[-1]
    physgo_dir = pc.physgo_dir(root)
    phases_dir = physgo_dir / pc.PHASES_DIR_NAME
    active_nums = _active_phase_nums(root)
    archived_nums = set()
    removed_base = physgo_dir / "archived" / "removed"
    if removed_base.is_dir():
        for d in removed_base.iterdir():
            n = pc._phase_dir_number(d.name)
            if n:
                archived_nums.add(n)

    references: list[dict] = []
    self_drift: list[dict] = []
    unresolved: list[dict] = []

    def _is_known(n: str) -> bool:
        return n in active_nums or n in archived_nums or n == num

    md_files: list[tuple[str, Path]] = []
    if phases_dir.is_dir():
        for dname in sorted(x.name for x in phases_dir.iterdir() if x.is_dir()):
            pd = phases_dir / dname
            for f in sorted(pd.iterdir()):
                if f.is_file():
                    md_files.append((f"{pc.PHASES_DIR_NAME}/{dname}/{f.name}", f))

    # 1) ROADMAP / 项目级 CONTEXT / 各 phase 的 PLAN·SUMMARY·CONTEXT：标题与正文扫描
    for rel, p in md_files:
        dname = rel.split("/")[1]
        under_target = dname == dir_name
        if p.name == status_ops.PHASE_META_FILENAME:
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        kind = _md_kind(p.name)
        if p.suffix == ".json":
            # status plans keys：键不随目录重编号（账本 §1.3）——目标目录内键一律属本
            # phase；前缀 ≠ 现号 → self_drift（撞上其他现存号也不豁免）
            for m in re.finditer(r'"((?:\d+(?:\.\d+)*)-\d{2})"\s*:', text):
                key = m.group(1)
                n = pc.phase_normalize(key.rsplit("-", 1)[0])
                hit = {"file": rel, "line": None, "kind": "status_key", "phase": n,
                       "token": key, "text": key}
                if n == num:
                    references.append(hit)
                elif under_target:
                    self_drift.append(hit)
            continue
        for ln, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            hm = _PLAN_HEADING_RE.match(stripped)
            if hm:
                n = pc.phase_normalize(hm.group(1))
                hit = {"file": rel, "line": ln, "kind": "plan_heading", "phase": n,
                       "token": f"{hm.group(1)}-{hm.group(2)}",
                       "text": stripped[:120]}
                if n == num:
                    references.append(hit)
                elif under_target:
                    self_drift.append(hit)  # 目标目录内旧号小节头（重编号未随动）
                elif not _is_known(n):
                    unresolved.append(hit)
                continue
            pm = _PHASE_WORD_RE.search(stripped)
            if pm and not _PLAN_HEADING_RE.match(stripped) and ("Phase " in stripped):
                n = pc.phase_normalize(pm.group(1))
                if n == num:
                    references.append({"file": rel, "line": ln, "kind": "phase_heading",
                                       "phase": n, "text": stripped[:120]})
                elif not _is_known(n) and not under_target:
                    unresolved.append({"file": rel, "line": ln, "kind": "phase_heading",
                                       "phase": n, "text": stripped[:120]})
                continue
            # 正文 token：只收指向本 phase 的行（context_plan 类引用）
            for m in re.finditer(_PLAN_TOKEN_RE, line):
                n = pc.phase_normalize(m.group(1))
                if n == num:
                    references.append({"file": rel, "line": ln, "kind": kind, "phase": n,
                                       "token": m.group(0), "text": stripped[:120]})

    # 2) ROADMAP 标题行 + state.position
    rp = physgo_dir / pc.ROADMAP_FILENAME
    if rp.is_file():
        for ln, line in enumerate(rp.read_text(encoding="utf-8").splitlines(), start=1):
            pm = _PHASE_WORD_RE.search(line)
            if not pm:
                continue
            n = pc.phase_normalize(pm.group(1))
            if n == num:
                references.append({"file": pc.ROADMAP_FILENAME, "line": ln,
                                   "kind": "roadmap_heading", "phase": n,
                                   "text": line.strip()[:120]})
            elif not _is_known(n):
                unresolved.append({"file": pc.ROADMAP_FILENAME, "line": ln,
                                   "kind": "roadmap_heading", "phase": n,
                                   "text": line.strip()[:120]})
    # 2.5) 项目级 CONTEXT.md（`Phase NN` 节标题 + 节内 NN-MM 引用 token）
    cp = physgo_dir / pc.CONTEXT_FILENAME
    if cp.is_file():
        for ln, line in enumerate(cp.read_text(encoding="utf-8").splitlines(), start=1):
            stripped = line.strip()
            hm = _PLAN_HEADING_RE.match(stripped)
            if hm:
                n = pc.phase_normalize(hm.group(1))
                if n == num:
                    references.append({"file": pc.CONTEXT_FILENAME, "line": ln,
                                       "kind": "context_plan_heading", "phase": n,
                                       "token": f"{hm.group(1)}-{hm.group(2)}",
                                       "text": stripped[:120]})
                elif not _is_known(n):
                    unresolved.append({"file": pc.CONTEXT_FILENAME, "line": ln,
                                       "kind": "context_plan_heading", "phase": n,
                                       "token": f"{hm.group(1)}-{hm.group(2)}",
                                       "text": stripped[:120]})
                continue
            pm = _PHASE_WORD_RE.search(stripped)
            if pm and "Phase " in stripped:
                n = pc.phase_normalize(pm.group(1))
                if n == num:
                    references.append({"file": pc.CONTEXT_FILENAME, "line": ln,
                                       "kind": "context_section", "phase": n,
                                       "text": stripped[:120]})
                elif not _is_known(n):
                    unresolved.append({"file": pc.CONTEXT_FILENAME, "line": ln,
                                       "kind": "context_section", "phase": n,
                                       "text": stripped[:120]})
                continue
            for m in re.finditer(_PLAN_TOKEN_RE, line):
                n = pc.phase_normalize(m.group(1))
                if n == num:
                    references.append({"file": pc.CONTEXT_FILENAME, "line": ln,
                                       "kind": "context_plan", "phase": n,
                                       "token": m.group(0), "text": stripped[:120]})
    state = pc.read_state_json(root) or {}
    cur = (state.get("position") or {}).get("current_phase")
    if cur is not None and pc.phase_normalize(str(cur)) == num:
        references.append({"file": pc.STATE_JSON_FILENAME, "line": None,
                           "kind": "position", "phase": num, "text": f"current_phase = {cur}"})

    # 3) 回收站含同 id 归档副本
    if removed_base.is_dir():
        for d in sorted(x.name for x in removed_base.iterdir() if x.is_dir()):
            meta = pc.read_json_file(removed_base / d / status_ops.PHASE_META_FILENAME) or {}
            if meta.get("phase_id") == pid:
                references.append({"file": f"archived/removed/{d}", "line": None,
                                   "kind": "archived_self", "phase": num, "text": d})

    return {
        "query": query,
        "mode": pc.project_mode(root),
        "phase_number": num,
        "phase_id": pid,
        "directory": resolved["directory"],
        "references": references,
        "self_drift": self_drift,
        "unresolved_pointers": unresolved,
    }


def _phase_assign_id_impl(root: str | Path, query: str | None = None, *,
                          apply: bool = False) -> dict:
    """批量回填缺 phase_id 的存量 phase：`phase assign-id [NN] [--apply]`（0.9.2-b2）。

    - dry-run（缺省）：只列候选（meta 存在且缺合法 id），零写盘；hint 区分
      candidates（--apply 可回填）与 skipped（无类型元数据 → 先 set-type，0.9.3-b2）；
    - --apply：对候选逐一写口回填（只动 .physgo-phase.json）；
    - 缺 .physgo-phase.json 的 phase（无类型元数据）不在此列（skipped 报告，勿代猜类型）；
    - 可选 NN：只回填指定 phase。
    """
    from . import archive_tx
    if apply:
        try:
            archive_tx.assert_archive_write_allowed(root)
        except archive_tx.ArchiveTxError as exc:
            return {"schema_version": 1, "error_code": exc.error_code,
                    "error": exc.message}
    dirs = pc.list_phases(root)
    if query:
        try:
            match_dir = pc.find_phase_dir(query.strip(), dirs)
        except ValueError as exc:
            return _refs_err(str(exc))
        if match_dir is None:
            return _refs_err(f"phase {query!r} not found (known: {', '.join(dirs) or 'none'})")
        dirs = [match_dir]
    physgo_dir = pc.physgo_dir(root)
    phases_dir = physgo_dir / pc.PHASES_DIR_NAME
    candidates: list[str] = []
    skipped: list[str] = []
    for d in dirs:
        meta_path = phases_dir / d / status_ops.PHASE_META_FILENAME
        if not meta_path.is_file():
            skipped.append(d)
            continue
        meta = pc.read_json_file(meta_path) or {}
        pid = meta.get("phase_id")
        if isinstance(pid, str) and _PHASE_ID_RE.fullmatch(pid):
            continue
        candidates.append(d)
    if not apply:
        parts = []
        if candidates:
            parts.append(f"dry-run 零写；确认后 --apply 回填 {len(candidates)} 个候选")
        if skipped:
            parts.append("skipped 为缺 .physgo-phase.json 的 phase（无类型元数据）："
                         "不自动回填，先 physgo phase set-type <N> --type <T> "
                         "补录类型元数据后再回填")
        if not parts:
            parts.append("全部 phase 已具备合法 phase_id，无需回填")
        return {"dry_run": True, "candidates": candidates, "skipped": skipped,
                "hint": "；".join(parts)}
    ids: dict[str, str] = {}
    for d in candidates:
        meta_path = phases_dir / d / status_ops.PHASE_META_FILENAME
        meta = pc.read_json_file(meta_path) or {}
        _write_phase_meta_file(phases_dir / d, meta)  # 写口漏斗：ensure 新 id
        meta2 = pc.read_json_file(meta_path) or {}
        ids[d] = meta2.get("phase_id")
    return {"applied": len(candidates), "ids": ids, "skipped": skipped}


def phase_assign_id(root: str | Path, query: str | None = None, *,
                    apply: bool = False) -> dict:
    """批量回填 phase_id：dry-run 零锁零写；--apply 锁内过 WAL 屏障后写。"""
    if not apply:
        return _phase_assign_id_impl(root, query, apply=False)
    with tx_lock.project_lock(root):
        try:
            wal_guard.assert_no_pending_wal(root)
        except wal_guard.WalPendingError as exc:
            return {"error": str(exc), "error_code": exc.error_code,
                    "kind": exc.kind, "wal_paths": list(exc.wal_paths),
                    "corrupt": exc.corrupt}
        return _phase_assign_id_impl(root, query, apply=True)



def phase_next_decimal(root: str | Path, after: str) -> dict:
    if not re.match(r"^\d+(\.\d+)*$", after.strip()):
        raise ValueError(f"invalid after-phase: {after!r} (must be numeric like 1 / 01 / 1.2)")
    base = pc.phase_normalize(after)
    decimals = _decimal_entries(root, base)
    next_dec = (max(decimals) + 1) if decimals else 1
    return {"after_phase": base, "next_decimal": f"{base}.{next_dec}"}


# ─── set-type（规范 02 §5/§6：唯一补录/改写命令，用户确认落在调用层） ─────────


@_locked
def set_phase_type(root: str | Path, phase_query: str, *, primary_type,
                   subtypes: list | None = None, force: bool = False) -> dict:
    """set-type 引擎函数（physgo phase set-type <N> --type <T> [--subtype <T>]... [--force]）。

    成功 → 规范 02 §5.5 结果 dict（{phase_number, primary_type, subtypes,
    requires_rebase, invalidated: {assessments_staled, acceptances_staled}}）；
    失败 → {"schema_version": 1, "error": "<message>"}（不抛错，由调用方决定 exit 1）。

    时机四档（规范 02 §6，判定输入全走磁盘与 status_ops）：
    - has_plan = phase 目录存在 <padded_phase>-PLAN.md；
    - 执行记录 = .physgo-status.json plans 非空，或 <padded_phase>-CONTEXT.md 存在且非空
      （不扫 work/、不解析项目级 CONTEXT.md 叙事，定夺 D7）；
    - phase_completed = phase_acceptance.accepted_by_user == true（且非 stale，规范 01 §5.1）。
    档 1 无 PLAN → 直接写；档 2 有 PLAN 无执行 → 写 + requires_rebase；
    档 3 有执行记录 → 需 --force（mark_stale 全 phase 失效）；档 4 已完成 → 拒绝
    提示 reset/reopen。档 1/2 带 --force → 拒绝（定夺 D6）。全量写入（未传 subtype → []）。
    """
    def _err(message: str) -> dict:
        return {"schema_version": 1, "error": message}

    # 1) 定位唯一 phase（歧义 fail-closed，§5.3 #1）
    from . import archive_tx
    try:
        archive_tx.assert_archive_write_allowed(root)
        if archive_tx.phase_is_archived(root, str(phase_query)):
            return {"schema_version": 1, "error_code": "E_PHASE_ARCHIVED",
                    "error": f"phase {phase_query!r} is archived (read-only)"}
    except archive_tx.ArchiveTxError as exc:
        return {"schema_version": 1, "error_code": exc.error_code,
                "error": exc.message}
    dirs = pc.list_phases(root)
    try:
        match_dir = pc.find_phase_dir(str(phase_query).strip(), dirs)
    except ValueError as exc:
        return _err(str(exc))
    if match_dir is None:
        return _err(f"phase {phase_query!r} not found (known: {', '.join(dirs) or 'none'})")
    padded = pc._phase_dir_number(match_dir)
    if padded is None:
        return _err(f"cannot derive phase number from directory {match_dir!r}")

    # 2) 参数校验（§5.3 #2/#3/#4/#5：非法枚举 / subtype==primary → 拒绝；重复 subtype 去重）
    if primary_type not in _PRIMARY_TYPES:
        return _err(
            f"invalid --type {primary_type!r} (must be one of {'/'.join(_PRIMARY_TYPES)})")
    try:
        normalized_subtypes = _normalize_subtypes(primary_type, subtypes)
    except ValueError as exc:
        return _err(str(exc))

    # 3) 时机档位判定（§6；.physgo-status.json 损坏 → fail-closed，无法判定档位不写盘）
    phase_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / match_dir
    has_plan = (phase_dir / f"{padded}-PLAN.md").is_file()
    try:
        status = status_ops.read_phase_status(root, phase_query)
    except status_ops.StatusError as exc:
        return _err(f"corrupt .physgo-status.json (cannot determine set-type tier): {exc}")
    has_status_plans = bool(status.get("plans"))
    context_path = phase_dir / f"{padded}-CONTEXT.md"
    context_nonempty = False
    if context_path.is_file():
        text = pc.read_text_file(context_path)
        context_nonempty = bool(text and text.strip())
    has_execution = has_status_plans or context_nonempty
    phase_acceptance = status.get("phase_acceptance") or {}
    phase_completed = (phase_acceptance.get("accepted_by_user") is True
                       and phase_acceptance.get("stale") is not True)

    if phase_completed:
        return _err("phase 已完成（phase_acceptance.accepted_by_user=true）：set-type 拒绝；"
                    "修改类型请走 phy:reset-phase 的 revise/reopen 路径（保留变更历史）")
    if has_execution:
        if not force:
            return _err("已有执行记录/assessment：修改类型默认拒绝；需 --force 且用户确认"
                        "接受失效后果（旧 assessment 标 stale、acceptance 失效、PLAN 需 rebase）")
        requires_rebase = True
        invalidate = True
    elif has_plan:
        if force:
            return _err("档 2（有 PLAN、无执行记录）不需 --force；参数与档位不匹配，拒绝（定夺 D6）")
        requires_rebase = True
        invalidate = False
    else:
        if force:
            return _err("档 1（无 PLAN）不需 --force；参数与档位不匹配，拒绝（定夺 D6）")
        requires_rebase = False
        invalidate = False

    # 4) 档 3 连带失效（§6，经 status_ops.mark_stale 全 phase）+ 写入
    #    （meta 由校验过的输入构造，写入封闭 = 写入前 schema 校验 §5.3 #7；
    #     不调 status_ops.validate_phase_meta：其字典序排序与规范 03 §3 固定枚举序冲突）
    meta = {"schema_version": 1, "primary_type": primary_type,
            "subtypes": list(normalized_subtypes)}
    assessments_staled = 0
    acceptances_staled = 0
    if invalidate:
        assessments_staled = sum(
            1 for entry in status.get("plans", {}).values()
            if isinstance(entry, dict) and isinstance(entry.get("assessment"), dict))
        acceptances_staled = sum(
            1 for entry in status.get("plans", {}).values()
            if isinstance(entry, dict) and isinstance(entry.get("acceptance"), dict))
        stale_result = status_ops.mark_stale(root, phase_query, plan=None)
        if not stale_result.get("written"):
            return _err(f"failed to stale phase status: {stale_result.get('error')}")
    _write_phase_meta_file(phase_dir, meta)
    return {
        "phase_number": padded,
        "primary_type": primary_type,
        "subtypes": list(normalized_subtypes),
        "requires_rebase": requires_rebase,
        "invalidated": {
            "assessments_staled": assessments_staled,
            "acceptances_staled": acceptances_staled,
        },
    }
