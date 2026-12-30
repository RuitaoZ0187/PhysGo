"""phase 级 0X-SUMMARY.md 读写操作（v2.0 引擎层，design v2-context-state-redesign.md §3.5）。

原则：
- plan 完成时增量写小节（`## NN-MM <title>`），phase 完成时定稿总览；
- 小节替换以"到下一个 ## 为止"为界，标题行保留原样（完成标注不丢）；
- 写文件原子（临时文件 + os.replace），UTF-8；缺失文件创建骨架。
"""

from __future__ import annotations


import re
from pathlib import Path

from . import plan_parser
from . import project_context as pc
from . import section_ops
from . import tx_lock
from . import wal_guard

from .context_ops import _normalize_plan
_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现（合并六份逐字拷贝）

_PLAN_SECTION_RE = re.compile(r"^##\s+([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)(.*)$")
_OVERVIEW_HEADING_RE = re.compile(r"^##\s+总览")
_H2_RE = re.compile(r"^##\s")
# F-2（fixup §3.8）：title 自带 NN-MM 前缀时拼接前 strip（引擎容错；phase 号 ≤2 位防误伤年份式开头）
_TITLE_ID_PREFIX_RE = re.compile(r"^(?:0\d|[1-9]\d?)(?:\.\d+)*-\d{1,2}\s+")


def _summary_path(root: str | Path, info: dict) -> Path:
    return Path(root) / info["phase_dir"] / f"{info['padded_phase']}{pc.SUMMARY_SUFFIX}"


def _summary_skeleton(info: dict) -> list[str]:
    title = f"# Phase {info['padded_phase']}"
    if info["phase_name"]:
        title += f": {info['phase_name']}"
    return [title + " — SUMMARY", "", "## 总览（phase 完成定稿时写）"]


def _read_summary(path: Path, info: dict) -> list[str]:
    if not path.is_file():
        return _summary_skeleton(info)
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return _summary_skeleton(info)


def _write_summary(path: Path, lines: list[str]) -> None:
    physgo_dir = wal_guard.physgo_dir_for_path(path)
    if physgo_dir is not None:
        wal_guard.assert_no_pending_wal(physgo_dir, paths=[str(path)])
        wal_guard.assert_phase_writable(physgo_dir, path)
    root = physgo_dir.parent if physgo_dir is not None else Path(path).resolve().parents[2]
    from . import archive_tx
    archive_tx.assert_archive_write_allowed(root, path)
    section_ops.write_owner_bytes(
        root, relpath=Path(path).resolve().relative_to(Path(root).resolve()).as_posix(),
        data=("\n".join(lines) + "\n").encode("utf-8"),
        operation="summary_section", target="summary_section",
        actor="summary_ops")


def _plan_heading_key(m: re.Match) -> str:
    return f"{pc.phase_normalize(m.group(1))}-{int(m.group(2)):02d}"


def render_plan_summary_section(plan_key: str, title: str,
                                section_md: str) -> list[str]:
    """Canonical single renderer for SUMMARY plan section heading (C06/C07)."""
    clean = _TITLE_ID_PREFIX_RE.sub("", str(title or ""), count=1).strip()
    return [f"## {plan_key} {clean}".rstrip(), *str(section_md or "").splitlines()]


# ─── 公开操作 ─────────────────────────────────────────────────────────────────


@_locked
def write_plan_summary_section(root: str | Path, *, phase: str, plan: str,
                               title: str, section_md: str,
                               allow_legacy: bool = False,
                               update_title: bool = False) -> dict:
    """写/追加 0X-SUMMARY.md 的 plan 小节（标题行 `## NN-MM <title>`）。

    存在同号小节 → 替换其下内容（到下一个 ## 为止，标题行保留原样）；
    不存在 → 追加在文件末尾。文件缺失 → 创建骨架
    （`# Phase NN: <name> — SUMMARY` + 空总览占位注释）。
    0.9.8（P0-CA-02）：写前经 plan_parser.check_declared_plan 声明验证——
    PLAN 缺失/不可解析 → missing_plan、plan 未声明 → undeclared_plan，稳定
    error_code + 零写盘；allow_legacy=True 仅显式迁移模式可用。
    """
    from . import archive_tx
    if archive_tx.phase_is_archived(root, phase):
        return {"written": False, "error_code": "E_PHASE_ARCHIVED",
                "error": "phase is archived (read-only)"}
    info = pc.find_phase(root, phase)
    if info is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    plan_key = _normalize_plan(plan)
    if plan_key is None:
        return {"written": False, "error": f"invalid plan id: {plan!r}（期望 NN-MM）"}
    if not allow_legacy:
        check = plan_parser.check_declared_plan(root, phase, plan)
        if not check["ok"]:
            return {"written": False, "error_code": check["error_code"],
                    "error": check["error"]}
        plan_key = check["canonical"]
    path = _summary_path(root, info)
    lines = _read_summary(path, info)
    body = section_md.splitlines()
    found = None
    for i, line in enumerate(lines):
        m = _PLAN_SECTION_RE.match(line.strip())
        if m and _plan_heading_key(m) == plan_key:
            end = len(lines)
            for j in range(i + 1, len(lines)):
                if _H2_RE.match(lines[j].strip()):
                    end = j
                    break
            found = (i, end)
            break
    if found is None:
        while lines and not lines[-1].strip():
            lines.pop()
        if lines:
            lines.append("")
        block = render_plan_summary_section(plan_key, title, section_md)
        lines.extend(block)
        created = True
    else:
        start, end = found
        if update_title:
            heading = render_plan_summary_section(plan_key, title, "")[0]
            block = [heading] + body
        else:
            block = [lines[start]] + body
        if end < len(lines):
            block.append("")
        lines[start:end] = block
        created = False
    try:
        _write_summary(path, lines)
    except archive_tx.ArchiveTxError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": exc.message}
    return {"written": True, "file": f"{info['phase_dir']}/{path.name}",
            "plan": plan_key, "created": created}


@_locked
def finalize_phase_summary(root: str | Path, *, phase: str, overview_md: str) -> dict:
    """phase 定稿：替换/填充 SUMMARY 的 ## 总览 区（不存在则插到文件头标题之后）。

    总览区标题以 `## 总览` 开头即视为命中（含"（phase 完成定稿时写）"占位注释），
    替换时标题行保留原样。
    """
    from . import archive_tx
    if archive_tx.phase_is_archived(root, phase):
        return {"written": False, "error_code": "E_PHASE_ARCHIVED",
                "error": "phase is archived (read-only)"}
    info = pc.find_phase(root, phase)
    if info is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    path = _summary_path(root, info)
    lines = _read_summary(path, info)
    body = overview_md.splitlines()
    found = None
    for i, line in enumerate(lines):
        if _OVERVIEW_HEADING_RE.match(line.strip()):
            end = len(lines)
            for j in range(i + 1, len(lines)):
                if _H2_RE.match(lines[j].strip()):
                    end = j
                    break
            found = (i, end)
            break
    if found is None:
        title_idx = next((i for i, line in enumerate(lines) if line.strip().startswith("# ")), None)
        insert_at = title_idx + 1 if title_idx is not None else 0
        block = ["## 总览"] + body
        if insert_at > 0:
            block.insert(0, "")
        if insert_at < len(lines) and lines[insert_at].strip():
            block.append("")
        lines[insert_at:insert_at] = block
        created = True
    else:
        start, end = found
        block = [lines[start]] + body
        if end < len(lines):
            block.append("")
        lines[start:end] = block
        created = False
    try:
        _write_summary(path, lines)
    except archive_tx.ArchiveTxError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": exc.message}
    return {"written": True, "file": f"{info['phase_dir']}/{path.name}", "overview_created": created}
