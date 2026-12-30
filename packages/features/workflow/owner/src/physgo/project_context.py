"""PhysGo/ 项目文件直读层（engine-interface.md §1.1 数据源）。

只依赖标准库。所有函数对缺失/损坏输入容错（返回 None / 空值 / False），
不抛异常；唯一例外是 phase 解析歧义（与官方 PhaseAmbiguityError 语义对齐，
由 loader 层转成错误载荷）。

文件命名常量与旧官方引擎的 constants 对齐（阶段产物后缀等）。
"""

from __future__ import annotations

import json
import re
from pathlib import Path

# ─── 文件/目录命名（与官方常量对齐） ────────────────────────────────────────
PROJECT_DIR_NAME = "PhysGo"
PHASES_DIR_NAME = "phases"
STATE_JSON_FILENAME = "state.json"
STATE_MD_FILENAME = "STATE.md"
PROJECT_FILENAME = "PROJECT.md"
ROADMAP_FILENAME = "ROADMAP.md"
CONVENTIONS_FILENAME = "CONVENTIONS.md"
# v2.0 累积式项目上下文（design §3.1）；0.9.8 移除无消费者快照常量/入口
CONTEXT_FILENAME = "CONTEXT.md"

PLAN_SUFFIX = "-PLAN.md"
STANDALONE_PLAN = "PLAN.md"
CONTEXT_SUFFIX = "-CONTEXT.md"
STANDALONE_CONTEXT = "CONTEXT.md"
SUMMARY_SUFFIX = "-SUMMARY.md"
STANDALONE_SUMMARY = "SUMMARY.md"

_PHASE_NUM_RE = re.compile(r"^(\d+(?:\.\d+)*)(.*)")
_PHASE_DIR_NUM_RE = re.compile(r"^(\d+(?:\.\d+)*)(?:-|$)")
_PHASE_DIR_FULL_RE = re.compile(r"^(\d+(?:\.\d+)*)-?(.*)")
_BINDING_SKILL_RE = re.compile(r"phy-[a-z0-9-]+")


# ─── 项目根定位 ──────────────────────────────────────────────────────────────


def find_project_root(cwd: str | Path) -> Path | None:
    """从 cwd 向上逐级寻找包含 PhysGo/ 目录的项目根；找不到返回 None。"""
    d = Path(cwd).resolve()
    for candidate in [d, *d.parents]:
        if (candidate / PROJECT_DIR_NAME).is_dir():
            return candidate
    return None


def physgo_dir(root: str | Path) -> Path:
    return Path(root) / PROJECT_DIR_NAME


# ─── JSON 读取（容错） ────────────────────────────────────────────────────────


def read_json_file(path: Path) -> dict | None:
    """读取 JSON 文件；缺失或解析失败返回 None（不抛异常）。"""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def read_state_json(root: str | Path) -> dict | None:
    """读取 PhysGo/state.json；缺失/损坏返回 None。"""
    return read_json_file(physgo_dir(root) / STATE_JSON_FILENAME)


def state_json_status(root: str | Path) -> str:
    """PhysGo/state.json 状态："ok" / "missing" / "invalid"（sync-state 分叉检测用）。"""
    path = physgo_dir(root) / STATE_JSON_FILENAME
    if not path.is_file():
        return "missing"
    return "ok" if read_json_file(path) is not None else "invalid"


# ─── PROJECT.md（模式 / 绑定 skill / 名称） ──────────────────────────────────


def read_text_file(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def project_mode(root: str | Path) -> str:
    """从 PROJECT.md 解析项目模式：`- mode: free` → "free"，否则 "standard"。"""
    text = read_text_file(physgo_dir(root) / PROJECT_FILENAME)
    if text and re.search(r"^\s*-\s*mode\s*:\s*free\s*$", text, re.MULTILINE):
        return "free"
    return "standard"


def project_bindings(root: str | Path) -> list[str]:
    """从 PROJECT.md 提取绑定 skill 列表（phy-* token，去重保序）。"""
    text = read_text_file(physgo_dir(root) / PROJECT_FILENAME)
    if not text:
        return []
    seen: list[str] = []
    for token in _BINDING_SKILL_RE.findall(text):
        if token not in seen:
            seen.append(token)
    return seen


def project_name(root: str | Path, state: dict | None) -> str | None:
    """项目名：state.json project_reference.project_name 优先，PROJECT.md 首行标题兜底。"""
    if state:
        ref = state.get("project_reference") or {}
        if isinstance(ref, dict) and ref.get("project_name"):
            return str(ref["project_name"])
    text = read_text_file(physgo_dir(root) / PROJECT_FILENAME)
    if text:
        for line in text.splitlines():
            if line.startswith("# "):
                return line[2:].strip()
    return None


# ─── 存在性检查 ───────────────────────────────────────────────────────────────


def file_exists(root: str | Path, *parts: str) -> bool:
    return (physgo_dir(root).joinpath(*parts)).is_file()


def roadmap_exists(root: str | Path) -> bool:
    return file_exists(root, ROADMAP_FILENAME)


def state_md_exists(root: str | Path) -> bool:
    return file_exists(root, STATE_MD_FILENAME)


# ─── phase 磁盘扫描（与官方 phases.py 语义对齐） ──────────────────────────────


def phase_normalize(name: str) -> str:
    """补零规范化：顶层段补两位，子段不补——"3.1.2" → "03.1.2"，"12" → "12"。"""
    if not name:
        return ""
    match = _PHASE_NUM_RE.match(name)
    if not match:
        return name
    numeric, suffix = match.group(1), match.group(2)
    parts = []
    for i, part in enumerate(numeric.split(".")):
        try:
            value = int(part)
            parts.append(str(value).zfill(2) if i == 0 else str(value))
        except ValueError:
            parts.append(part)
    return ".".join(parts) + suffix


def _phase_sort_key(name: str) -> tuple:
    """按数字段排序 key（与官方 phase_sort_key 对齐）："03-setup"→[3]，"2.1-derive"→[2,1]。
    非数字名 → [999999]（排最后）；返回形态统一为 tuple，避免 int vs tuple 比较 TypeError。"""
    match = _PHASE_DIR_NUM_RE.match(name)
    if not match:
        return ((999999,), name)
    return (tuple(int(s) for s in match.group(1).split(".")), name)


def list_phases(root: str | Path) -> list[str]:
    """PhysGo/phases/ 下 phase 目录名（按数字段排序；排除 symlink，对齐官方 _is_real_directory）。"""
    phases_dir = physgo_dir(root) / PHASES_DIR_NAME
    if not phases_dir.is_dir():
        return []
    # 0.9.6-b5：排除隐藏目录（事务暂存 .purge-tmp-*/.renumber-tmp-* 等）——
    # 旧版把暂存目录计入 total_phases，purge 提交后 state/STATE.md 计数漂移
    dirs = [d.name for d in phases_dir.iterdir()
            if d.is_dir() and not d.is_symlink() and not d.name.startswith(".")]
    return sorted(dirs, key=lambda name: (_phase_sort_key(name), name))


def _phase_dir_number(dir_name: str) -> str | None:
    match = _PHASE_DIR_NUM_RE.match(dir_name)
    if match is None:
        return None
    return phase_normalize(match.group(1))


def _is_immediate_descendant(dir_name: str, normalized_phase: str) -> bool:
    prefix = normalized_phase + "."
    if not dir_name.startswith(prefix):
        return False
    rest = dir_name[len(prefix):]
    return re.match(r"^\d+(?:-|$)", rest) is not None and re.match(r"^\d+\.", rest) is None


def find_phase_dir(phase: str, dirs: list[str]) -> str | None:
    """把 phase 查询解析到唯一目录；歧义抛 ValueError（fail-closed，对齐官方）。"""
    normalized = phase_normalize(phase)
    if normalized in dirs:
        return normalized
    exact = [d for d in dirs if _phase_dir_number(d) == normalized]
    if len(exact) > 1:
        raise ValueError(f"phase {phase!r} is ambiguous: {sorted(exact)}")
    if len(exact) == 1:
        return exact[0]
    descendants = [d for d in dirs if _is_immediate_descendant(d, normalized)]
    if len(descendants) > 1:
        raise ValueError(f"phase {phase!r} is ambiguous: {sorted(descendants)}")
    if len(descendants) == 1:
        return descendants[0]
    return None


def find_phase(root: str | Path, phase: str) -> dict | None:
    """按官方 find_phase 语义解析 phase；未找到返回 None。

    返回字段（与官方 init 载荷对齐）：
    phase_dir / phase_number / phase_name / phase_slug / padded_phase /
    has_context / has_plans / plan_count

    v2.0：-RESEARCH/-VERIFICATION/-VALIDATION 后缀工件已废弃（design §3.8），
    has_research / has_verification / has_validation 字段不再返回。
    """
    dirs = list_phases(root)
    match_dir = find_phase_dir(phase, dirs)
    if match_dir is None:
        return None

    dir_match = _PHASE_DIR_FULL_RE.match(match_dir)
    phase_number = dir_match.group(1) if dir_match else phase_normalize(phase)
    phase_name = dir_match.group(2) if dir_match and dir_match.group(2) else None
    phase_slug = None
    if phase_name:
        phase_slug = re.sub(r"[^a-z0-9]+", "-", phase_name.lower()).strip("-") or None

    phase_dir = physgo_dir(root) / PHASES_DIR_NAME / match_dir
    phase_files = sorted(f.name for f in phase_dir.iterdir() if f.is_file())

    plans = sorted(f for f in phase_files if f.endswith(PLAN_SUFFIX) or f == STANDALONE_PLAN)
    return {
        "phase_dir": f"{PROJECT_DIR_NAME}/{PHASES_DIR_NAME}/{match_dir}",
        "phase_number": phase_number,
        "phase_name": phase_name,
        "phase_slug": phase_slug,
        "padded_phase": phase_normalize(phase_number),
        "has_context": any(f.endswith(CONTEXT_SUFFIX) or f == STANDALONE_CONTEXT for f in phase_files),
        "has_plans": bool(plans),
        "plan_count": len(plans),
    }


# ─── CONTEXT.md（v2.0 累积式项目上下文，design §3.1）直读解析 ─────────────────

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*$")
_PHASE_SECTION_RE = re.compile(r"^Phase\s+([0-9]+(?:\.[0-9]+)*)\s*(.*)$")


def read_context_file(root: str | Path) -> list[str] | None:
    """读取 PhysGo/CONTEXT.md 行列表；文件缺失/不可读返回 None（不抛异常）。"""
    try:
        return (physgo_dir(root) / CONTEXT_FILENAME).read_text(encoding="utf-8").splitlines()
    except OSError:
        return None


def _section_bounds(lines: list[str], section: str) -> tuple[int, int]:
    """返回 (起始行, 结束行)：任意层级标题中名字恰为 section 的区。

    end 语义：下一个同级或更高级标题行（不含）之前；文件尾为 len(lines)；
    未找到返回 (-1, -1)。（与 state_ops._section_bounds 语义一致。）
    """
    target = None
    for i, line in enumerate(lines):
        m = _HEADING_RE.match(line.strip())
        if m is None:
            continue
        level = len(m.group(1))
        name = m.group(2).strip()
        if target is None and name == section:
            target = (i, level)
        elif target is not None and level <= target[1]:
            return target[0], i
    return (target[0], len(lines)) if target else (-1, -1)


def context_overview(root: str | Path) -> dict:
    """PhysGo/CONTEXT.md 总览区（## 总览 与下一个 ## 节之间）内容。

    返回 {"exists": 总览区是否存在, "path": "PhysGo/CONTEXT.md",
    "lines": 区内行列表（首尾空行剔除）, "text": 拼接文本}；
    文件缺失或无总览区 → exists False、内容为空。
    """
    path = f"{PROJECT_DIR_NAME}/{CONTEXT_FILENAME}"
    lines = read_context_file(root)
    if lines is None:
        return {"exists": False, "path": path, "lines": [], "text": ""}
    start, end = _section_bounds(lines, "总览")
    if start < 0:
        return {"exists": False, "path": path, "lines": [], "text": ""}
    body = lines[start + 1:end]
    while body and not body[0].strip():
        body.pop(0)
    while body and not body[-1].strip():
        body.pop()
    return {"exists": True, "path": path, "lines": body, "text": "\n".join(body)}


def context_phase_blocks(root: str | Path) -> list[dict]:
    """解析 PhysGo/CONTEXT.md 全部 `## Phase NN…` 节（数字序返回，含十进制）。

    每节返回 {"phase": 规范化号（"4"→"04"）, "heading": 标题行原文（含 ## 前缀）,
    "lines": 节内行（不含标题行）, "start"/"end": 标题行索引 / 节末索引
    （相对 read_context_file(root) 返回的行列表，供 context_ops 按行改写）。
    错误尝试索引节不在此列，可用 _section_bounds(lines, "错误尝试索引") 定位。
    """
    lines = read_context_file(root)
    if lines is None:
        return []
    h2 = []
    for i, line in enumerate(lines):
        m = _HEADING_RE.match(line.strip())
        if m and len(m.group(1)) == 2:
            h2.append((m.group(2).strip(), i))
    blocks = []
    for k, (name, start) in enumerate(h2):
        end = h2[k + 1][1] if k + 1 < len(h2) else len(lines)
        m = _PHASE_SECTION_RE.match(name)
        if m:
            blocks.append({
                "phase": phase_normalize(m.group(1)),
                "heading": lines[start],
                "lines": lines[start + 1:end],
                "start": start,
                "end": end,
            })
    blocks.sort(key=lambda b: (_phase_sort_key(b["phase"]), b["phase"]))
    return blocks


# ─── P1-C02/C10 safe phase metadata helpers ─────────────────────────────────

def read_phase_meta_safe(root: str | Path, phase: str) -> dict:
    """Best-effort read of phase meta/status JSON without raising (read-only)."""
    try:
        info = find_phase(root, phase)
    except ValueError:
        return {}
    if not info:
        return {}
    meta = read_json_file(Path(root) / info["phase_dir"] / ".physgo-phase.json")
    return meta if isinstance(meta, dict) else {}


def phase_archive_info(root: str | Path, phase: str) -> dict | None:
    """Return archived read-only projection stub info for a phase, or None.

    Safe/fail-closed: malformed meta/status never fabricates acceptance; an
    archive marker only yields a read-only notice (verified/unverified/unaccepted).
    """
    try:
        info = find_phase(root, phase)
    except ValueError:
        return None
    if not info:
        return None
    phase_dir = Path(root) / info["phase_dir"]
    meta = read_json_file(phase_dir / ".physgo-phase.json")
    meta = meta if isinstance(meta, dict) else {}
    status = read_json_file(phase_dir / ".physgo-status.json")
    status = status if isinstance(status, dict) else {}
    archive = status.get("archive") if isinstance(status.get("archive"), dict) else {}
    archive_ref = meta.get("archive_ref") or status.get("archive_ref") or archive.get("archive_ref")
    is_archived = bool(meta.get("archived") is True or status.get("archived") is True
                       or archive_ref or archive)
    if not is_archived:
        return None
    vs = (archive.get("verification_status") or archive.get("verification")
          or meta.get("archive_verification") or meta.get("verification_status"))
    if vs not in ("verified", "unverified", "unaccepted"):
        accepted_plan = False
        plans = status.get("plans") if isinstance(status.get("plans"), dict) else {}
        for entry in plans.values():
            if isinstance(entry, dict):
                acc = entry.get("acceptance")
                if isinstance(acc, dict) and acc.get("accepted_by_user") is True                         and acc.get("stale") is not True:
                    accepted_plan = True
                    break
        phase_acc = status.get("phase_acceptance")
        phase_accepted = isinstance(phase_acc, dict)             and phase_acc.get("accepted_by_user") is True
        explicit_unaccepted = (archive.get("accepted") is False
                               or archive.get("acceptance") in (False, "unaccepted")
                               or archive.get("verification_status") == "unaccepted")
        if explicit_unaccepted:
            vs = "unaccepted"
        elif (archive.get("verified") is True or meta.get("verified") is True
              or accepted_plan or phase_accepted or bool(status.get("close_history"))):
            vs = "verified"
        else:
            vs = "unverified"
    notice = {
        "verification_status": vs,
        "message": (f"phase {info.get('padded_phase') or phase_normalize(str(phase))} "
                    f"已归档（verification_status={vs}）：只读归档投影 stub；"
                    f"不伪造 acceptance/完成，不提供可写动作"),
        "restore_hint": ("归档只读；恢复/校验由 Part6 受控归档流程（physgo archive "
                         "verify/restore）与 health 报告处理，本阶段不自动恢复"),
        "archive_ref": str(archive_ref) if archive_ref else None,
    }
    return {"archived": True, "verification_status": vs,
            "archived_notice": notice,
            "archive_ref": notice["archive_ref"]}
