"""PhysGo/CONTEXT.md 读写操作（v2.0 累积式项目上下文，design v2-context-state-redesign.md §3.1/§4.4）。

原则：
- CONTEXT.md 累积 append，永不整体覆盖；
- 条目格式 `- <ISO 日期>：<内容>`（日期用 datetime.now 的 ISO date）；
- plan 完成提升：条目移入 phase 级 0X-CONTEXT.md，项目级压缩为一行指针；
- 写文件一律原子（临时文件 + os.replace），UTF-8；缺失文件容错创建骨架。
"""

from __future__ import annotations


import json
import re
from datetime import datetime
from pathlib import Path

from . import atomic_io
from . import history_contract as hc
from . import plan_id
from . import plan_parser
from . import section_ops
from . import project_context as pc
from . import state_v2_schema
from . import tx_lock
from . import wal_guard

_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现（合并六份逐字拷贝）

# Part7 S4.1 纯契约函数再导出（context_ops / history_contract 双入口）
parse_event_marker = hc.parse_event_marker
format_event_marker = hc.format_event_marker
derive_event_id = hc.derive_event_id
parse_discussion_ref = hc.parse_discussion_ref
parse_legacy_entry = hc.parse_legacy_entry
bind_legacy_entry = hc.bind_legacy_entry
bind_legacy_entries = hc.bind_legacy_entries
resolve_legacy_entry = hc.resolve_legacy_entry
append_relocation = hc.append_relocation

AD_HOC_SECTION = "工作日志（ad-hoc）"
INDEX_SECTION = "索引"
CONTEXT_RELPATH = f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"
_WAL_GLOBS = (
    ".physgo-close-wal-*.json",
    ".physgo-renumber-*.json",
    ".physgo-purge-pending-*.json",
    ".physgo-archive-wal-*.json",
)


def _load_wal_guard():
    """Lazy load canonical Part1 A4 wal_guard if available (Stage1 stub aware)."""
    try:
        from . import wal_guard
    except Exception:  # noqa: BLE001 - Stage1 fallback below
        return None
    if not callable(getattr(wal_guard, "assert_no_pending_wal", None)):
        return None
    return wal_guard


def _load_section_ops():
    """Lazy load canonical Part1 A4 section_ops if available."""
    try:
        from . import section_ops
    except Exception:  # noqa: BLE001 - Stage1 fallback path
        return None
    for name in ("preview_change", "apply_change"):
        if not callable(getattr(section_ops, name, None)):
            return None
    return section_ops


def _phase_dir_for(root, phase) -> Path | None:
    try:
        info = pc.find_phase(root, phase)
    except ValueError:
        return None
    if info is None:
        return None
    return Path(root) / info["phase_dir"]


def _fallback_phase_archived(root, phase) -> bool:
    if phase is None:
        return False
    pdir = _phase_dir_for(root, phase)
    if pdir is None:
        norm = pc.phase_normalize(str(phase))
        candidates = [Path(root) / pc.PROJECT_DIR_NAME / pc.PHASES_DIR_NAME / norm]
        pdir = candidates[0] if candidates[0].exists() else None
    if pdir is None:
        return False
    meta = pc.read_json_file(pdir / ".physgo-phase.json")
    if isinstance(meta, dict):
        if meta.get("archived") is True or meta.get("archive_ref") \
                or meta.get("archived") not in (None, False):
            return True
    status = pc.read_json_file(pdir / ".physgo-status.json")
    if isinstance(status, dict):
        if status.get("archived") is True or status.get("archive"):
            return True
    return False


def _wal_pending_fallback(root) -> list[str]:
    physgo = pc.physgo_dir(root)
    hits: list[str] = []
    if not physgo.is_dir():
        return hits
    active_close_stamp = None
    try:
        from . import status_ops
        active_close_stamp = getattr(status_ops, "_ACTIVE_CLOSE_STAMP", None)
    except Exception:  # noqa: BLE001
        active_close_stamp = None
    for pattern in _WAL_GLOBS:
        for path in sorted(physgo.glob(pattern)):
            if active_close_stamp and path.name == \
                    f".physgo-close-wal-{active_close_stamp}.json":
                try:
                    doc = json.loads(path.read_text(encoding="utf-8"))
                    if isinstance(doc, dict):
                        continue  # active close transaction owns its own WAL
                except Exception:  # noqa: BLE001
                    pass
            hits.append(str(path))
    return hits


def _context_write_precheck(root, phase=None, *, target_path=None
                            ) -> tuple[str | None, str | None]:
    """Canonical Part1 A4 WAL barrier + archived-phase guard (fail-closed)."""
    relpath = CONTEXT_RELPATH
    guard = _load_wal_guard()
    if guard is not None:
        try:
            guard.assert_no_pending_wal(root, paths=[relpath])
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "error_code", None) or "E_WAL_PENDING"
            return code, str(exc)
        if hasattr(guard, "assert_phase_writable"):
            paths_to_check = []
            if target_path is not None:
                paths_to_check.append(target_path)
            if phase is not None:
                pdir = _phase_dir_for(root, phase)
                if pdir is not None:
                    paths_to_check.append(pdir / f"{pc.phase_normalize(str(phase))}"
                                          f"{pc.CONTEXT_SUFFIX}")
            for tp in paths_to_check:
                try:
                    guard.assert_phase_writable(root, tp)
                except Exception as exc:  # noqa: BLE001
                    code = getattr(exc, "error_code", None) or "E_PHASE_ARCHIVED"
                    return code, str(exc)
        elif phase is not None and _fallback_phase_archived(root, phase):
            return ("E_PHASE_ARCHIVED",
                    f"archived phase is read-only: phase {phase!r}")
        return None, None
    hits = _wal_pending_fallback(root)
    if hits:
        return ("E_WAL_PENDING",
                f"存在未收敛 WAL（close/phase/archive）：{hits[0]}")
    if phase is not None and _fallback_phase_archived(root, phase):
        return ("E_PHASE_ARCHIVED",
                f"archived phase is read-only: phase {phase!r}")
    return None, None


def _result_to_dict(result) -> dict:
    if isinstance(result, dict):
        return result
    out = {}
    for field in ("written", "ok", "error_code", "file", "relpath", "section",
                  "before_sha256", "after_sha256", "backup", "log",
                  "readback", "diff_summary", "warnings"):
        if hasattr(result, field):
            value = getattr(result, field)
            if hasattr(value, "__dict__"):
                value = dict(value.__dict__)
            out[field] = value
    return out


def _section_body(lines: list[str], section: str) -> list[str]:
    start, end = pc._section_bounds(lines, section)
    if start < 0:
        return []
    body = lines[start + 1:end]
    while body and not body[0].strip():
        body.pop(0)
    while body and not body[-1].strip():
        body.pop()
    return body


def _apply_context_section_ops(root, *, operation: str, section: str,
                               new_lines: list[str],
                               expected_before_sha256: str | None = None,
                               actor: str = "context_ops",
                               plan_id: str | None = None) -> dict | None:
    """Apply a CONTEXT section change through canonical section_ops if present.

    Returns ApplyResult-like dict, or None when canonical section_ops is absent
    (Stage1 fallback path uses existing owner atomic writer).
    """
    so = _load_section_ops()
    if so is None:
        return None
    payload = {"section": section, "body": list(new_lines)}
    try:
        preview = so.preview_change(
            root, target_key="context_md", relpath=CONTEXT_RELPATH,
            operation=operation, payload=payload,
            expected_before_sha256=expected_before_sha256,
            actor=actor, plan_id=plan_id)
    except Exception as exc:  # noqa: BLE001
        return {"written": False, "ok": False,
                "error_code": getattr(exc, "error_code", None) or "section_parse_error",
                "error": str(exc)}
    try:
        result = so.apply_change(
            root, preview, expected_before_sha256=expected_before_sha256)
    except Exception as exc:  # noqa: BLE001
        return {"written": False, "ok": False,
                "error_code": getattr(exc, "error_code", None) or "write_failed",
                "error": str(exc)}
    return _result_to_dict(result)


def _fallback_write_context_checked(root, lines: list[str]) -> tuple[bool, str | None]:
    """Stage1 fallback writer: atomic write + readback verification (no JSON)."""
    path = pc.physgo_dir(root) / pc.CONTEXT_FILENAME
    before = path.read_bytes() if path.is_file() else None
    expected = "\n".join(lines) + "\n"
    try:
        _write_context(root, lines)
        actual = path.read_text(encoding="utf-8") if path.is_file() else None
        if actual != expected:
            if before is None:
                path.unlink(missing_ok=True)
            else:
                atomic_io.write_text_atomic(path, before.decode("utf-8"))
            return False, "write_readback_mismatch"
        return True, None
    except OSError as exc:
        if before is not None and path.is_file():
            try:
                if path.read_bytes() != before:
                    atomic_io.write_text_atomic(path, before.decode("utf-8"))
            except OSError:
                pass
        return False, str(exc)


def _apply_context_lines(root, lines: list[str], *, operation: str,
                         section: str, body_lines: list[str],
                         expected_before_sha256: str | None = None,
                         actor: str = "context_ops") -> dict:
    """Route a CONTEXT update through canonical section_ops or fallback."""
    guarded = _apply_context_section_ops(
        root, operation=operation, section=section,
        new_lines=body_lines, expected_before_sha256=expected_before_sha256,
        actor=actor)
    if guarded is not None:
        ok = bool(guarded.get("written") and guarded.get("ok", True))
        if not ok:
            return {"written": False, "ok": False,
                    "error_code": guarded.get("error_code") or "write_failed",
                    "error": (guarded.get("warnings") or [""])[0]
                    if isinstance(guarded.get("warnings"), list)
                    else guarded.get("error") or "write failed"}
        return guarded
    ok, error = _fallback_write_context_checked(root, lines)
    if not ok:
        code = ("write_readback_mismatch" if error == "write_readback_mismatch"
                else "write_failed")
        return {"written": False, "ok": False, "error_code": code,
                "error": error or "write failed"}
    return {"written": True, "ok": True, "error_code": None,
            "log": None, "backup": None}

_PLAN_HEADING_RE = re.compile(r"^###\s+([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)(.*)$")
_ANNOTATION_RE = re.compile(r"（[^（）]*(?:完成|已提升|人工确认)[^（）]*）\s*$")

# 0.9.6-b3：promote 幂等 marker（phase CONTEXT 内 plan block 上方一行 HTML 注释）
_PROMO_RE = re.compile(r"^<!-- phy-promotion: ([0-9]+(?:\.[0-9]+)*-[0-9]{2}):([0-9a-f]{12}) -->$")
# 总览受管前缀（字段级更新只动这些前缀行，未知行保留）
_OVERVIEW_PREFIXES = ("当前焦点：", "上次活动：", "项目现状：", "未完成主线：")
_OVERVIEW_PLACEHOLDER = "（新项目，尚无工作记录）"

_SKELETON = ["# 项目工作上下文（CONTEXT）", "## 总览"]


def _now_date() -> str:
    return datetime.now().date().isoformat()


def render_context_entry(entry: str, date: str | None = None) -> str:
    """Canonical CONTEXT bullet renderer (`- <ISO date>：<entry>`)."""
    return f"- {date or _now_date()}：{entry}"


def _normalize_plan(plan: str) -> str | None:
    """规范化 plan 号（canonical，plan_id.canonical；P0-ENG-01 统一）；非法返回 None。"""
    try:
        return plan_id.canonical(plan)
    except ValueError:
        return None


def _plan_heading_key(m: re.Match) -> str:
    return f"{pc.phase_normalize(m.group(1))}-{int(m.group(2)):02d}"


def _plan_name(m: re.Match) -> str:
    """plan 标题行里的名称部分（剥离完成/提升标注后缀）。"""
    return _ANNOTATION_RE.sub("", (m.group(3) or "").strip()).strip()


def _read_lines(root: str | Path) -> list[str]:
    """读 CONTEXT.md 行列表；缺失/空白文件 → 返回骨架。"""
    lines = pc.read_context_file(root)
    if lines is None or not any(line.strip() for line in lines):
        return list(_SKELETON)
    return lines


def _write_context(root: str | Path, lines: list[str]) -> None:
    from . import state_ops
    state_ops._owner_write_bytes(
        root, relpath=f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
        data="\n".join(lines) + "\n", operation="context_write",
        target="context_md", actor="context_ops")


def _phase_sections(lines: list[str]) -> list[tuple]:
    """[(sort_key, phase_norm, start, end, heading_name)]：全部 `## Phase NN…` 节（数字序）。"""
    h2 = []
    for i, line in enumerate(lines):
        m = pc._HEADING_RE.match(line.strip())
        if m and len(m.group(1)) == 2:
            h2.append((m.group(2).strip(), i))
    out = []
    for k, (name, start) in enumerate(h2):
        end = h2[k + 1][1] if k + 1 < len(h2) else len(lines)
        m = pc._PHASE_SECTION_RE.match(name)
        if m:
            out.append((pc._phase_sort_key(m.group(1)), pc.phase_normalize(m.group(1)), start, end, name))
    return sorted(out, key=lambda t: (t[0], t[1]))


def _find_plan(lines: list[str], phase_start: int, phase_end: int, plan_key: str) -> tuple[int, int] | None:
    """phase 节内定位 plan 小节 → (标题行索引, 小节末索引)；未找到返回 None。

    小节末 = 下一个级别 ≤ 3 的标题行（不含）或 phase 节末。
    """
    for i in range(phase_start + 1, phase_end):
        m = _PLAN_HEADING_RE.match(lines[i].strip())
        if m and _plan_heading_key(m) == plan_key:
            end = phase_end
            for j in range(i + 1, phase_end):
                hm = pc._HEADING_RE.match(lines[j].strip())
                if hm and len(hm.group(1)) <= 3:
                    end = j
                    break
            return i, end
    return None


def _phase_insert_at(lines: list[str], phases: list[tuple], phase_norm: str) -> int:
    """新 phase 节插入点：按数字序（在第一个更大 phase 前；否则错误尝试索引前/文件尾）。"""
    key = pc._phase_sort_key(phase_norm)
    for phase in phases:
        if phase[0] > key:
            return phase[2]
    start, _ = pc._section_bounds(lines, "错误尝试索引")
    return start if start >= 0 else len(lines)


def _plan_insert_at(lines: list[str], phase_start: int, phase_end: int, plan_key: str) -> int:
    """新 plan 小节插入点：按 plan 号排序（在第一个更大的 plan 前；否则 phase 节末）。"""
    for i in range(phase_start + 1, phase_end):
        m = _PLAN_HEADING_RE.match(lines[i].strip())
        if m and _plan_heading_key(m) > plan_key:
            return i
    return phase_end


# ─── Part7 S4.1 事件解析 / ad-hoc 事件追加 ─────────────────────────────────


def parse_context_events(source) -> dict:
    """解析 CONTEXT 事件 marker / 旧式条目（只读；不修改原文）。"""
    if isinstance(source, str):
        lines = source.splitlines()
    elif isinstance(source, (list, tuple)):
        lines = list(source)
    else:
        lines = []
    events: list[dict] = []
    legacy_entries: list[dict] = []
    errors: list[dict] = []
    seen_ids: dict[str, int] = {}
    prev_marker = False
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith(hc.EVENT_MARKER_PREFIX):
            parsed = hc.parse_event_marker(line)
            if "error_code" in parsed:
                for err in parsed.get("errors") or [{
                        "code": parsed["error_code"],
                        "path": f"line {idx + 1}",
                        "message": parsed.get("error", "")}]:
                    errors.append({**err, "path": f"line {idx + 1}"})
                prev_marker = False
                continue
            eid = parsed.get("event_id")
            if eid in seen_ids:
                errors.append({
                    "code": hc.E_CONTEXT_EVENT_ID_DUPLICATE,
                    "path": f"line {idx + 1}",
                    "message": f"duplicate event_id {eid!r} "
                               f"(first at line {seen_ids[eid] + 1})",
                })
            else:
                seen_ids[eid] = idx
            events.append({"marker": parsed, "marker_line": line,
                           "line_number": idx + 1, "raw": line})
            prev_marker = True
            continue
        if prev_marker:
            if not stripped:
                # M05 fail-closed semantic binding: blank lines between an
                # event marker and its bullet do not detach the event.
                continue
            if stripped.startswith("- "):
                if events:
                    events[-1]["bullet"] = line
                    events[-1]["bullet_line_number"] = idx + 1
                prev_marker = False
                continue
            prev_marker = False
        if stripped.startswith("- "):
            legacy = hc.parse_legacy_entry(line)
            if "error_code" not in legacy:
                legacy["line_number"] = idx + 1
                legacy_entries.append(legacy)
    return {"events": events, "legacy_entries": legacy_entries, "errors": errors}


def _event_error(code: str, message: str) -> dict:
    return {"committed": False, "event_id": None, "marker": None,
            "error_code": code, "error": message}


def _render_event_refs(refs: list) -> str:
    rendered = []
    for ref in refs:
        if isinstance(ref, str):
            rendered.append(ref)
        else:
            rendered.append(hc.canonical_json(ref))
    return ", ".join(rendered)


@_locked
def append_ad_hoc_event(root: str | Path, *, date: str, kind: str, text: str,
                        refs: list | None = None, phase: str | None = None,
                        plan: str | None = None,
                        expected_revision=None, approval=None) -> dict:
    """追加 ad-hoc CONTEXT 事件（marker + bullet；不创建假 plan/不改 state）。

    事件身份由 owner 确定性派生（调用方不能指定 event_id）；重复 fail-closed
    `E_CONTEXT_EVENT_ID_DUPLICATE`；手写/未知段保留；失败零写。
    Stage1 仅做 CONTEXT 原子写（WAL/共享原语/cursor 归 S4.2/S6.1）。
    """
    _ = (expected_revision, approval)
    err_code, err_msg = _context_write_precheck(root, phase=phase)
    if err_code:
        return _event_error(err_code, err_msg)
    if kind not in hc.EVENT_KINDS:
        return _event_error(hc.E_CONTEXT_EVENT_KIND_INVALID,
                            f"invalid event kind: {kind!r}; "
                            f"expected {list(hc.EVENT_KINDS)}")
    if not isinstance(text, str) or not text.strip():
        return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                            "event text must be a non-empty string")
    if refs is None:
        refs = []
    if not isinstance(refs, list):
        return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                            "event refs must be a list")
    for idx, ref in enumerate(refs):
        if isinstance(ref, str):
            if not ref.strip():
                return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                                    f"ref[{idx}] must be non-empty string")
        elif not isinstance(ref, dict):
            return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                                f"ref[{idx}] must be string or object")
    phase_norm = None
    if phase is not None:
        phase_norm = state_v2_schema.normalize_phase_number(phase)
        if phase_norm is None:
            return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                                f"invalid phase: {phase!r}")
    plan_norm = None
    if plan is not None:
        plan_norm = hc.normalize_plan_reference(plan)
        if plan_norm is None:
            return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID,
                                f"invalid plan: {plan!r}")
    try:
        event_id = hc.derive_event_id(date, phase_norm, plan_norm, kind,
                                      text, refs)
    except ValueError as exc:
        return _event_error(hc.E_CONTEXT_EVENT_MARKER_INVALID, str(exc))

    lines = _read_lines(root)
    parsed = parse_context_events(lines)
    if parsed["errors"]:
        first = parsed["errors"][0]
        return _event_error(first["code"], first["message"])
    for existing in parsed["events"]:
        if existing["marker"].get("event_id") == event_id:
            return _event_error(
                hc.E_CONTEXT_EVENT_ID_DUPLICATE,
                f"duplicate event_id: {event_id} (deterministic id collision; "
                f"model-supplied ids are not trusted)")
    marker = {
        "schema": hc.EVENT_SCHEMA_VERSION,
        "event_id": event_id,
        "kind": kind,
        "date": date,
        "phase": phase_norm,
        "plan": plan_norm,
        "status": "active",
        "refs": refs,
        "original_entry_sha256": state_v2_schema.sha256_hex(
            text.encode("utf-8")),
    }
    marker_line = hc.format_event_marker(marker)
    bullet = f"- {date}：{text}"
    if refs:
        bullet += f"；refs: {_render_event_refs(refs)}"
    # 经 canonical section_ops 写口（若已接入）；否则 Stage1 owner fallback
    so = _load_section_ops()
    if so is not None:
        write_res = _apply_context_section_ops(
            root, operation="append_section_lines", section=AD_HOC_SECTION,
            new_lines=[marker_line, bullet], actor="context_ops")
        if not write_res.get("written") or not write_res.get("ok", True):
            return _event_error(
                write_res.get("error_code") or "write_failed",
                (write_res.get("warnings") or [""])[0]
                if isinstance(write_res.get("warnings"), list)
                else write_res.get("error") or "write failed")
        return {
            "committed": True,
            "event_id": event_id,
            "marker": marker,
            "marker_line": marker_line,
            "bullet": bullet,
            "section": AD_HOC_SECTION,
            "file": CONTEXT_RELPATH,
            "log": write_res.get("log"),
            "backup": write_res.get("backup"),
            "readback": write_res.get("readback"),
        }
    start, end = pc._section_bounds(lines, AD_HOC_SECTION)
    if start < 0:
        err_start, _ = pc._section_bounds(lines, "错误尝试索引")
        insert_at = err_start if err_start >= 0 else len(lines)
        block = [f"## {AD_HOC_SECTION}", "", marker_line, bullet]
        if insert_at > 0 and lines[insert_at - 1].strip():
            block.insert(0, "")
        if insert_at < len(lines) and lines[insert_at].strip():
            block.append("")
        lines[insert_at:insert_at] = block
    else:
        insert_at = end
        while insert_at > start + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines[insert_at:insert_at] = [marker_line, bullet]
    ok, write_err = _fallback_write_context_checked(root, lines)
    if not ok:
        return _event_error("write_failed", write_err or "CONTEXT write failed")
    return {
        "committed": True,
        "event_id": event_id,
        "marker": marker,
        "marker_line": marker_line,
        "bullet": bullet,
        "section": AD_HOC_SECTION,
        "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
    }


# ─── 公开操作 ─────────────────────────────────────────────────────────────────


@_locked
def append_context_entry(root: str | Path, *, phase: str, plan: str, entry: str,
                         allow_legacy: bool = False) -> dict:
    """在 CONTEXT.md 的 `## Phase NN` → `### NN-MM` 小节末尾追加一条工作条目。

    文件不存在 → 创建骨架（# 项目工作上下文 + ## 总览）；phase 节 / plan 小节
    不存在 → 按数字序创建；plan 小节标题带完成标注后缀时仍能定位追加。
    0.9.8（P0-CA-02）：写前经 plan_parser.check_declared_plan 声明验证——
    PLAN 缺失/不可解析 → missing_plan、plan 未声明 → undeclared_plan，稳定
    error_code + 零写盘；allow_legacy=True 仅显式迁移模式可用（正常生产路径禁用）。
    """
    err_code, err_msg = _context_write_precheck(root, phase=phase)
    if err_code:
        return {"appended": False, "error_code": err_code, "error": err_msg}
    plan_key = _normalize_plan(plan)
    if plan_key is None:
        return {"appended": False, "error": f"invalid plan id: {plan!r}（期望 NN-MM）"}
    if not allow_legacy:
        check = plan_parser.check_declared_plan(root, phase, plan)
        if not check["ok"]:
            return {"appended": False, "error_code": check["error_code"],
                    "error": check["error"]}
        plan_key = check["canonical"]
    phase_norm = pc.phase_normalize(phase)
    info = pc.find_phase(root, phase)
    if info is not None:
        phase_file = _phase_context_path(root, info)
        if _read_phase_promotion_marker(phase_file, plan_key) is not None:
            return {"appended": False, "error_code": "already_promoted",
                    "error": f"plan {plan_key} 已提升/已有 promotion marker，"
                             f"拒绝重复追加 CONTEXT 条目"}
    lines = _read_lines(root)
    bullet = render_context_entry(entry)
    phases = _phase_sections(lines)
    target = next((p for p in phases if p[1] == phase_norm), None)
    if target is None:
        insert_at = _phase_insert_at(lines, phases, phase_norm)
        while insert_at > 0 and not lines[insert_at - 1].strip():
            insert_at -= 1
        block = [f"## Phase {phase_norm}", f"### {plan_key}", bullet]
        if insert_at > 0:
            block.insert(0, "")
        if insert_at < len(lines) and lines[insert_at].strip():
            block.append("")
        lines[insert_at:insert_at] = block
    else:
        _, _, phase_start, phase_end, _ = target
        found = _find_plan(lines, phase_start, phase_end, plan_key)
        if found is None:
            insert_at = _plan_insert_at(lines, phase_start, phase_end, plan_key)
            while insert_at > phase_start + 1 and not lines[insert_at - 1].strip():
                insert_at -= 1
            block = [f"### {plan_key}", bullet]
            if insert_at > phase_start + 1 and lines[insert_at - 1].strip() \
                    and not _PLAN_HEADING_RE.match(lines[insert_at - 1].strip()):
                block.insert(0, "")
            if insert_at < len(lines) and lines[insert_at].strip():
                block.append("")
            lines[insert_at:insert_at] = block
        else:
            heading_i, body_end = found
            insert_at = body_end
            while insert_at > heading_i + 1 and not lines[insert_at - 1].strip():
                insert_at -= 1
            lines.insert(insert_at, bullet)
    from . import archive_tx
    try:
        _write_context(root, lines)
    except archive_tx.ArchiveTxError as exc:
        return {"appended": False, "error_code": exc.error_code,
                "error": exc.message}
    return {"appended": True, "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
            "phase": phase_norm, "plan": plan_key, "entry": bullet}


@_locked
def update_context_overview(root: str | Path, *, text: str) -> dict:
    """更新 ## 总览 区（0.9.6-b3 字段级语义，v0.9.6-fixup.md §3-b3/B8）。

    规则：受管前缀行（当前焦点/上次活动/项目现状/未完成主线）按 text 原位替换；
    **未知/自由行一律保留（不因调用方漏带而删）**；text 新增的前缀行追加在区末；
    显式占位行（（新项目，尚无工作记录））在有新内容时移除；text 为空 = 零改动。
    """
    err_code, err_msg = _context_write_precheck(root)
    if err_code:
        return {"updated": False, "error_code": err_code, "error": err_msg,
                "file": CONTEXT_RELPATH}
    lines = _read_lines(root)
    file_created = pc.read_context_file(root) is None
    body = text.splitlines()
    start, end = pc._section_bounds(lines, "总览")

    def _prefix(line: str) -> str | None:
        s = line.strip()
        for p in _OVERVIEW_PREFIXES:
            if s.startswith(p):
                return p
        return None

    if start < 0:
        if not body:
            return {"updated": False, "reason": "empty text no-op",
                    "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"}
        title_idx = next((i for i, line in enumerate(lines) if line.strip().startswith("# ")), None)
        insert_at = title_idx + 1 if title_idx is not None else 0
        block = ["## 总览"] + body
        if insert_at > 0:
            block.insert(0, "")
        if insert_at < len(lines) and lines[insert_at].strip():
            block.append("")
        lines[insert_at:insert_at] = block
        write_res = _apply_context_lines(
            root, lines, operation="set_section", section="总览",
            body_lines=_section_body(lines, "总览"))
        if not write_res.get("written"):
            return {"updated": False,
                    "error_code": write_res.get("error_code") or "write_failed",
                    "error": write_res.get("error") or "write failed",
                    "file": CONTEXT_RELPATH}
        return {"updated": True, "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
                "section_created": True, "file_created": file_created,
                "replaced": 0, "preserved_unknown": 0, "added": len(body),
                "log": write_res.get("log"), "backup": write_res.get("backup")}
    if not body:
        return {"updated": False, "reason": "empty text no-op",
                "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"}
    # 字段级：text 按前缀分组（同前缀多行保序）
    want: dict[str, list[str]] = {}
    for ln in body:
        p = _prefix(ln)
        want.setdefault(p if p is not None else "\x00free", []).append(ln)
    region = lines[start + 1:end]
    # 去尾部空行（保留前导/中部空行结构）
    pad = 0
    while region and not region[-1].strip():
        region.pop()
        pad += 1
    new_region: list[str] = []
    used: dict[str, int] = {}
    preserved = 0
    replaced = 0
    for ln in region:
        if not ln.strip():
            new_region.append(ln)
            continue
        if ln.strip() == _OVERVIEW_PLACEHOLDER:
            continue  # 有新内容时移除显式占位
        p = _prefix(ln)
        if p is None:
            new_region.append(ln)  # 未知自由行保留
            preserved += 1
            continue
        n = used.get(p, 0)
        pool = want.get(p, [])
        if n < len(pool):
            new_region.append(pool[n])
            used[p] = n + 1
            replaced += 1
        else:
            new_region.append(ln)  # 提供行不足时保留旧重复行（不丢信息）
            preserved += 1
    # 剩余未消费的提供行（新前缀/新增行）追加在区末（占位与尾部空行前）
    added = 0
    for p, pool in want.items():
        key = None if p == "\x00free" else p
        n = used.get(p, 0)
        for extra in pool[n:]:
            new_region.append(extra)
            added += 1
        if key is not None:
            used[p] = n
    lines[start + 1:end] = new_region + ([""] * pad if pad else [])
    write_res = _apply_context_lines(
        root, lines, operation="set_section", section="总览",
        body_lines=_section_body(lines, "总览"))
    if not write_res.get("written"):
        return {"updated": False,
                "error_code": write_res.get("error_code") or "write_failed",
                    "error": write_res.get("error") or "write failed",
                    "file": CONTEXT_RELPATH}
    return {"updated": True, "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
            "section_created": False, "file_created": file_created,
            "replaced": replaced, "preserved_unknown": preserved, "added": added,
            "log": write_res.get("log"), "backup": write_res.get("backup")}


def _set_section_lines_fallback(lines: list[str], section: str,
                                body_lines: list[str]) -> list[str]:
    start, end = pc._section_bounds(lines, section)
    body = list(body_lines)
    if start >= 0:
        new_body = ([""] + body) if body else []
        return lines[:start + 1] + new_body + lines[end:]
    out = list(lines)
    while out and not out[-1].strip():
        out.pop()
    if out:
        out.append("")
    out.extend([f"## {section}", ""] + body)
    return out


def _default_context_index_lines(lines: list[str]) -> list[str]:
    phases = _phase_sections(lines)
    plan_count = sum(1 for ln in lines
                     if _PLAN_HEADING_RE.match(ln.strip()))
    events = parse_context_events(lines)
    event_count = len(events["events"]) + len(events["legacy_entries"])
    archive_count = sum(
        1 for ln in lines
        if ("archive_ref" in ln or "archived/" in ln
            or "已归档" in ln or "归档指针" in ln))
    return [
        f"- phases: {len(phases)}",
        f"- plans: {plan_count}",
        f"- events: {event_count}",
        f"- archive: {archive_count}",
    ]


@_locked
def update_context_index(root: str | Path, *, text: str | None = None,
                         expected_sha256: str | None = None) -> dict:
    """Owner-rendered deterministic `## 索引` 区（经共享原语/CAS/日志/屏障）。"""
    err_code, err_msg = _context_write_precheck(root)
    if err_code:
        return {"updated": False, "error_code": err_code, "error": err_msg,
                "section": INDEX_SECTION, "file": CONTEXT_RELPATH}
    lines = _read_lines(root)
    if text is None:
        index_lines = _default_context_index_lines(lines)
    else:
        if not isinstance(text, str):
            return {"updated": False, "error_code": "invalid_index_text",
                    "error": "index text must be a string",
                    "section": INDEX_SECTION, "file": CONTEXT_RELPATH}
        index_lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    existing = _section_body(lines, INDEX_SECTION)
    if existing == index_lines:
        return {"updated": False, "reason": "index up-to-date",
                "section": INDEX_SECTION, "lines": index_lines,
                "file": CONTEXT_RELPATH}
    before_bytes = (pc.physgo_dir(root) / pc.CONTEXT_FILENAME).read_bytes() \
        if (pc.physgo_dir(root) / pc.CONTEXT_FILENAME).is_file() else b""
    before_sha = state_v2_schema.sha256_hex(before_bytes)
    if expected_sha256 is not None and expected_sha256 != before_sha:
        return {"updated": False, "error_code": "write_plan_stale",
                "error": "CONTEXT.md changed since expected_sha256",
                "section": INDEX_SECTION, "file": CONTEXT_RELPATH}
    fallback_lines = _set_section_lines_fallback(
        lines, INDEX_SECTION, index_lines)
    write_res = _apply_context_lines(
        root, fallback_lines, operation="set_section", section=INDEX_SECTION,
        body_lines=index_lines, expected_before_sha256=expected_sha256)
    if not write_res.get("written"):
        return {"updated": False,
                "error_code": write_res.get("error_code") or "write_failed",
                "error": write_res.get("error") or "write failed",
                "section": INDEX_SECTION, "file": CONTEXT_RELPATH}
    return {"updated": True, "section": INDEX_SECTION, "lines": index_lines,
            "file": CONTEXT_RELPATH, "log": write_res.get("log"),
            "backup": write_res.get("backup"),
            "before_sha256": before_sha}


# ─── Part7 S4.3 受控压缩 plan / 资格与否决（M04/M05） ───────────────────────


_ACTIVE_STATE_STATUSES = frozenset({
    "active", "current", "provisional", "supported", "accepted",
})


def _normalize_selection(selection) -> tuple[dict | None, str | None]:
    if isinstance(selection, (list, tuple)):
        sel = {"items": list(selection)}
    elif isinstance(selection, dict):
        sel = dict(selection)
        if "items" not in sel and ("kind" in sel or "event_id" in sel
                                   or "entry_id" in sel or "list" in sel):
            sel = {"items": [sel]}
    else:
        return None, "selection must be a dict or list"
    items = sel.get("items")
    if not isinstance(items, list):
        return None, "selection.items must be a list"
    if not items:
        return None, "selection must not be empty"
    return sel, None


def _phase_history_veto(root, state: dict, phase) -> str | None:
    phase_norm = state_v2_schema.normalize_phase_number(phase)
    if phase_norm is None:
        return f"invalid_phase:{phase!r}"
    archived = state.get("archived_phases")
    if isinstance(archived, dict):
        for key in archived:
            if state_v2_schema.normalize_phase_number(key) == phase_norm:
                return f"archived_phase_domain:{phase_norm}"
    try:
        info = pc.find_phase(root, phase_norm)
    except ValueError:
        return f"ambiguous_phase:{phase_norm}"
    if info is None:
        return f"unclosed_or_unknown_phase:{phase_norm}"
    pdir = Path(root) / info["phase_dir"]
    meta = pc.read_json_file(pdir / ".physgo-phase.json")
    if isinstance(meta, dict):
        if meta.get("archived") is True or meta.get("archive_ref") \
                or meta.get("archived") not in (None, False):
            return f"archived_phase_domain:{phase_norm}"
    status = pc.read_json_file(pdir / ".physgo-status.json")
    if not isinstance(status, dict):
        return f"unclosed_or_unaccepted_phase:{phase_norm}"
    if status.get("archived") is True or status.get("archive"):
        return f"archived_phase_domain:{phase_norm}"
    pos = state.get("position") if isinstance(state.get("position"), dict) else {}
    cur_phase = state_v2_schema.normalize_phase_number(pos.get("current_phase"))
    if cur_phase == phase_norm:
        return f"active_phase:{phase_norm}"
    cur_plan = pos.get("current_plan")
    if isinstance(cur_plan, str) and cur_plan.strip():
        try:
            canon_plan = plan_id.canonical(cur_plan)
        except ValueError:
            canon_plan = cur_plan
        if canon_plan.split("-", 1)[0] == phase_norm:
            return f"current_round:{phase_norm}"
    session = status.get("session") if isinstance(status.get("session"), dict) else {}
    if session.get("dirty") is True:
        return f"unclosed_phase:{phase_norm}"
    pa = status.get("phase_acceptance")
    if not isinstance(pa, dict) or pa.get("accepted_by_user") is not True \
            or pa.get("stale") is True:
        return f"unaccepted_or_unclosed_phase:{phase_norm}"
    plans = status.get("plans") if isinstance(status.get("plans"), dict) else {}
    for key, entry in plans.items():
        if not isinstance(entry, dict):
            continue
        acc = entry.get("acceptance")
        if isinstance(acc, dict) and acc.get("accepted_by_user") is True:
            if acc.get("stale") is True:
                return f"plan_unaccepted:{phase_norm}:{key}"
    return None


def _synthesis_references(state: dict) -> tuple[set[str], str]:
    refs: set[str] = set()
    synthesis = state.get("current_synthesis")
    if isinstance(synthesis, dict):
        for row in synthesis.get("selected_results") or []:
            if isinstance(row, dict) and isinstance(row.get("result_id"), str):
                refs.add(row["result_id"])
        for row in synthesis.get("active_decisions") or []:
            if isinstance(row, dict):
                for key in ("decision_id", "entry_id"):
                    if isinstance(row.get(key), str):
                        refs.add(row[key])
    try:
        text = state_v2_schema.canonical_json({
            "current_synthesis": state.get("current_synthesis"),
            "open_questions": state.get("open_questions"),
            "pending_todos": state.get("pending_todos"),
        })
    except (TypeError, ValueError):
        text = ""
    return refs, text


def _context_line_owner(context_lines: list[str], line_idx: int,
                        phase_sections: list[tuple], adhoc_bounds: tuple
                        ) -> tuple[str, str | None]:
    """Resolve the context section/phase owning a CONTEXT line (M05)."""
    for _sort, phase_norm, start, end, _name in phase_sections:
        if start < line_idx < end:
            return "phase", phase_norm
    a_start, a_end = adhoc_bounds
    if a_start >= 0 and a_start < line_idx < a_end:
        return "adhoc", None
    heading = "unknown"
    for j in range(line_idx - 1, -1, -1):
        stripped = context_lines[j].strip()
        if stripped.startswith("## "):
            heading = stripped.lstrip("#").strip() or heading
            break
    return "other", heading


def _phase_source_vetoes(root, state: dict, sources: list[tuple[str, object]],
                         *, ambiguity_prefix: str) -> list[str]:
    """M05: evaluate every non-None phase source and fail closed on conflict.

    Physical section owner, marker.phase and caller raw_item/selection phases
    are all authoritative candidates; no source may override another. Any
    veto on any source rejects the whole plan, and disagreeing normalized
    phase owners add an explicit ambiguity veto.
    """
    items: list[tuple[str, object]] = []
    for label, value in sources:
        if value is not None:
            items.append((label, value))
    if not items:
        return []
    vetoes: list[str] = []
    normalized: list[tuple[str, str]] = []
    for label, value in items:
        veto = _phase_history_veto(root, state, value)
        if veto:
            vetoes.append(veto)
        norm = state_v2_schema.normalize_phase_number(value)
        normalized.append((label, norm if norm is not None
                           else f"invalid:{value!r}"))
    if len({norm for _label, norm in normalized}) > 1:
        detail = ",".join(f"{label}={norm}" for label, norm in normalized)
        vetoes.append(f"{ambiguity_prefix}:{detail}")
    return vetoes


def _caller_phase_sources(raw_item: dict, selection_phase) -> list[tuple[str, object]]:
    sources: list[tuple[str, object]] = []
    if raw_item.get("phase") is not None:
        sources.append(("caller", raw_item.get("phase")))
    if selection_phase is not None:
        sources.append(("selection", selection_phase))
    return sources


def _event_physical_phase_sources(context_lines: list[str], ev: dict,
                                  phase_sections: list[tuple],
                                  adhoc_bounds: tuple) -> list[tuple[str, object]]:
    sources: list[tuple[str, object]] = []
    marker_no = ev.get("line_number")
    if isinstance(marker_no, int) and 1 <= marker_no <= len(context_lines):
        marker_idx = marker_no - 1
        owner_kind, owner_val = _context_line_owner(
            context_lines, marker_idx, phase_sections, adhoc_bounds)
        if owner_kind == "phase" and owner_val is not None:
            sources.append(("owner", owner_val))
    bullet_no = ev.get("bullet_line_number")
    if isinstance(bullet_no, int) and 1 <= bullet_no <= len(context_lines):
        bullet_idx = bullet_no - 1
        if isinstance(marker_no, int) and bullet_idx != marker_no - 1:
            bullet_kind, bullet_val = _context_line_owner(
                context_lines, bullet_idx, phase_sections, adhoc_bounds)
            if bullet_kind == "phase" and bullet_val is not None:
                sources.append(("owner_bullet", bullet_val))
    return sources


def _legacy_line_referenced_by_current(line: str, synthesis_ref_text: str) -> bool:
    """M05: a legacy ad-hoc line still referenced by current synthesis/pending
    state is not terminal and cannot be compressed."""
    if not isinstance(line, str) or not synthesis_ref_text:
        return False
    parsed = hc.parse_legacy_entry(line)
    if "error_code" in parsed:
        return False
    content = parsed.get("content")
    if isinstance(content, str):
        content = content.strip()
        if len(content) >= 4 and content in synthesis_ref_text:
            return True
    stripped = line.strip()
    return len(stripped) >= 4 and stripped in synthesis_ref_text


def _event_lines_map(context_lines: list[str], events: list[dict]) -> dict[int, dict]:
    """Map marker/bullet line indexes to their parsed event (0-based)."""
    out: dict[int, dict] = {}
    for ev in events:
        marker_line_no = ev.get("line_number")
        if not isinstance(marker_line_no, int) or marker_line_no < 1:
            continue
        marker_idx = marker_line_no - 1
        out[marker_idx] = ev
        bullet_line_no = ev.get("bullet_line_number")
        if isinstance(bullet_line_no, int) and 1 <= bullet_line_no \
                <= len(context_lines):
            out[bullet_line_no - 1] = ev
            continue
        bullet = ev.get("bullet")
        if isinstance(bullet, str) and marker_idx + 1 < len(context_lines) \
                and context_lines[marker_idx + 1] == bullet:
            out[marker_idx + 1] = ev
    return out


def _terminal_evidence_ok(root, raw_item: dict, selection_terminal,
                          reference_text: str = "") -> bool:
    """M05: ad-hoc legacy entries need independent terminal evidence.

    Caller self-reported ``status=superseded`` is never accepted as owner
    terminal evidence; an explicit terminal pointer must stay inside the
    project root, resolve to a readable file/dir, and not be a self/current
    authority pointer (CONTEXT.md itself, current STATE/state or governed
    current docs) or a weak evidence_ref kind (summary/context_event/self).
    """
    cand = (raw_item.get("terminal_evidence")
            or raw_item.get("terminal_evidence_ref")
            or selection_terminal)
    if isinstance(cand, dict):
        kind = cand.get("kind")
        if kind in ("summary", "context_event", "self", "current_synthesis",
                    "state", "state_md", "context", "approval",
                    "current_pending", "pending", "url"):
            return False
        if kind is not None and kind not in (
                "file", "dir", "archive", "observation", "assessment",
                "result", "evidence", "log", "owner_record", "acceptance"):
            return False
        cand = cand.get("locator") or cand.get("ref")
    if not isinstance(cand, str) or not cand.strip():
        return False
    path_part = cand.strip().split("#", 1)[0].strip()
    if not path_part:
        return False
    root_path = Path(root).resolve()
    try:
        raw_path = Path(path_part)
        resolved = (raw_path if raw_path.is_absolute()
                    else root_path / raw_path).resolve()
        resolved.relative_to(root_path)
    except (OSError, ValueError):
        return False
    physgo_dir = (root_path / pc.PROJECT_DIR_NAME).resolve()
    if resolved in (root_path, physgo_dir):
        return False
    self_or_current = {
        (physgo_dir / pc.CONTEXT_FILENAME).resolve(),
        (physgo_dir / pc.STATE_MD_FILENAME).resolve(),
        (physgo_dir / pc.STATE_JSON_FILENAME).resolve(),
        (physgo_dir / pc.PROJECT_FILENAME).resolve(),
        (physgo_dir / pc.ROADMAP_FILENAME).resolve(),
        (physgo_dir / pc.CONVENTIONS_FILENAME).resolve(),
    }
    if resolved in self_or_current:
        return False
    if reference_text:
        rel = resolved.relative_to(root_path).as_posix()
        path_norm = path_part.strip().replace("\\", "/")
        for token in (rel, path_norm):
            if token and len(token) >= 4 and token in reference_text:
                # pointer itself is a current pending/current synthesis reference
                return False
    return resolved.is_file() or resolved.is_dir()


def _legacy_line_vetoes(root, state: dict, context_lines: list[str],
                        matched_indices: list[int],
                        event_by_line: dict[int, dict],
                        phase_sections: list[tuple], adhoc_bounds: tuple,
                        synthesis_ref_text: str, *,
                        caller_phases: list[tuple[str, object]],
                        terminal_ok: bool) -> list[str]:
    """M05 veto precedence for legacy/date-range CONTEXT lines (fail-closed)."""
    vetoes: list[str] = []
    for line_idx in matched_indices:
        owner_kind, owner_val = _context_line_owner(
            context_lines, line_idx, phase_sections, adhoc_bounds)
        ev = event_by_line.get(line_idx)
        if ev is not None:
            marker = ev.get("marker") or {}
            eid = marker.get("event_id")
            if marker.get("status") == "active":
                vetoes.append(f"active_event:{eid}")
            if isinstance(eid, str) and eid in synthesis_ref_text:
                vetoes.append(f"event_referenced_by_current:{eid}")
            event_owner_kind, event_owner_val = owner_kind, owner_val
            marker_no = ev.get("line_number")
            if isinstance(marker_no, int) and 1 <= marker_no <= len(context_lines):
                event_owner_kind, event_owner_val = _context_line_owner(
                    context_lines, marker_no - 1, phase_sections, adhoc_bounds)
            sources = _event_physical_phase_sources(
                context_lines, ev, phase_sections, adhoc_bounds)
            if marker.get("phase") is not None:
                sources.append(("marker", marker.get("phase")))
            sources.extend(caller_phases)
            vetoes.extend(_phase_source_vetoes(
                root, state, sources,
                ambiguity_prefix="ambiguous_event_phase_owner"))
            if event_owner_kind == "other":
                vetoes.append(
                    f"unowned_context_line:{event_owner_val or 'unknown'}")
            elif event_owner_kind == "adhoc" and marker.get("status") not in (
                    "superseded", "closed"):
                vetoes.append(f"active_ad_hoc_event:{eid}")
            continue
        line_sources: list[tuple[str, object]] = []
        if owner_kind == "phase" and owner_val is not None:
            line_sources.append(("owner", owner_val))
        line_sources.extend(caller_phases)
        vetoes.extend(_phase_source_vetoes(
            root, state, line_sources,
            ambiguity_prefix="ambiguous_context_phase_owner"))
        if owner_kind == "adhoc":
            if not terminal_ok:
                vetoes.append("ad_hoc_without_terminal_evidence")
            if _legacy_line_referenced_by_current(
                    context_lines[line_idx], synthesis_ref_text):
                vetoes.append("ad_hoc_line_referenced_by_current")
        elif owner_kind == "other":
            vetoes.append(f"unowned_context_line:{owner_val or 'unknown'}")
    return sorted(set(vetoes))


def _evaluate_compression_selection(root, selection) -> dict:
    """只读评估 selection 资格/否决（M05 优先否决集合；不自动裁剪）。"""
    sel, sel_err = _normalize_selection(selection)
    if sel is None:
        return {"ok": False, "error_code": "E_CONTEXT_COMPRESS_INELIGIBLE",
                "error": sel_err, "veto_reasons": [sel_err],
                "items": [], "history_kind": None, "selection": None}
    items_in = sel["items"]
    history_kind = sel.get("history_kind")
    if history_kind is None:
        kinds = {str((it or {}).get("kind")
                     or (it or {}).get("type") or "") for it in items_in
                 if isinstance(it, dict)}
        if any(k in ("state_entry", "state_history") for k in kinds) or any(
                isinstance(it, dict)
                and it.get("list") in ("intermediate_results", "decisions")
                for it in items_in):
            history_kind = "state_history"
        elif any("phase_summary" in k for k in kinds):
            history_kind = "phase_summary"
        else:
            history_kind = "context_date_range"
    if history_kind not in hc.HISTORY_KIND_ENUM:
        reason = f"invalid_history_kind:{history_kind!r}"
        return {"ok": False, "error_code": "E_CONTEXT_COMPRESS_INELIGIBLE",
                "error": reason, "veto_reasons": [reason],
                "items": [], "history_kind": history_kind, "selection": sel}

    state = pc.read_state_json(root) or {}
    context_lines = pc.read_context_file(root) or []
    context_bytes = (pc.physgo_dir(root) / pc.CONTEXT_FILENAME).read_bytes() \
        if (pc.physgo_dir(root) / pc.CONTEXT_FILENAME).is_file() else b""
    parsed_context = parse_context_events(context_lines)
    events_by_id = {e["marker"]["event_id"]: e
                    for e in parsed_context["events"]}
    event_by_line = _event_lines_map(context_lines,
                                     parsed_context["events"])
    phase_sections = _phase_sections(context_lines)
    adhoc_bounds = pc._section_bounds(context_lines, AD_HOC_SECTION)
    synthesis_ref_ids, synthesis_ref_text = _synthesis_references(state)
    state_file = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    state_bytes = state_file.read_bytes() if state_file.is_file() else b""

    vetoes: list[str] = []
    for parse_err in parsed_context.get("errors") or []:
        code = parse_err.get("code") or parse_err.get("error_code") or "invalid"
        vetoes.append(f"context_parse_error:{code}")
    items_out: list[dict] = []
    selection_phase = sel.get("phase")
    selection_terminal = sel.get("terminal_evidence")
    for idx, raw_item in enumerate(items_in):
        if not isinstance(raw_item, dict):
            vetoes.append(f"invalid_item:{idx}")
            continue
        kind = raw_item.get("kind") or raw_item.get("type") \
            or raw_item.get("item_kind")
        if kind in (None, ""):
            if raw_item.get("event_id"):
                kind = "context_event"
            elif raw_item.get("list") in ("intermediate_results", "decisions") \
                    or raw_item.get("entry_id") or raw_item.get("index") is not None:
                kind = "state_entry"
            elif raw_item.get("terminal_evidence") or selection_terminal:
                kind = "legacy_context_entry"
            else:
                kind = "legacy_context_entry"
        item_veto: list[str] = []
        phase = raw_item.get("phase", selection_phase)
        caller_phase_sources = _caller_phase_sources(raw_item, selection_phase)
        raw_bytes = b""
        if kind == "context_event" or raw_item.get("event_id"):
            event_id = raw_item.get("event_id")
            ev = events_by_id.get(event_id)
            if ev is None:
                item_veto.append(f"event_not_found:{event_id}")
            else:
                marker = ev["marker"]
                if marker.get("status") == "active":
                    item_veto.append(f"active_event:{event_id}")
                if event_id in synthesis_ref_text:
                    item_veto.append(f"event_referenced_by_current:{event_id}")
                phase = raw_item.get("phase", marker.get("phase")
                                     or selection_phase)
                marker_idx = int(ev.get("line_number", 1)) - 1
                owner_kind, owner_val = _context_line_owner(
                    context_lines, marker_idx, phase_sections, adhoc_bounds)
                sources = _event_physical_phase_sources(
                    context_lines, ev, phase_sections, adhoc_bounds)
                if owner_kind == "phase" and owner_val is not None \
                        and not any(label == "owner" for label, _v in sources):
                    sources.append(("owner", owner_val))
                if marker.get("phase") is not None:
                    sources.append(("marker", marker.get("phase")))
                sources.extend(caller_phase_sources)
                item_veto.extend(_phase_source_vetoes(
                    root, state, sources,
                    ambiguity_prefix="ambiguous_event_phase_owner"))
                if owner_kind == "other":
                    item_veto.append(
                        f"unowned_context_line:{owner_val or 'unknown'}")
                elif owner_kind == "adhoc" \
                        and marker.get("status") not in ("superseded", "closed"):
                    item_veto.append(f"active_ad_hoc_event:{event_id}")
                raw_lines = [ev["marker_line"]]
                remove_indices = [marker_idx]
                if ev.get("bullet"):
                    raw_lines.append(ev["bullet"])
                    if isinstance(ev.get("bullet_line_number"), int):
                        remove_indices.append(ev["bullet_line_number"] - 1)
                    else:
                        for j in range(marker_idx + 1, len(context_lines)):
                            if context_lines[j] == ev["bullet"]:
                                remove_indices.append(j)
                                break
                raw_bytes = ("\n".join(raw_lines) + "\n").encode("utf-8")
                sha = state_v2_schema.sha256_hex(raw_bytes)
                archive_path = (f"files/segments/{sel.get('date', 'date')}-"
                                f"{idx:04d}-{sha[:12]}.md")
                items_out.append({
                    "_raw_bytes": raw_bytes,
                    "kind": "history_context_segment",
                    "phase": state_v2_schema.normalize_phase_number(phase)
                    if phase is not None else None,
                    "plan": None,
                    "event_id": event_id,
                    "date": marker.get("date"),
                    "source_relpath": CONTEXT_RELPATH,
                    "original_path":
                        f"{CONTEXT_RELPATH}#/events/{event_id}",
                    "archive_path": archive_path,
                    "role": "history_context_segment",
                    "sha256": sha, "size": len(raw_bytes),
                    "mtime_ns": 0, "mode": 0o644,
                    "_remove_indices": remove_indices,
                })
        elif kind in ("state_entry", "state_history"):
            list_name = raw_item.get("list") or "intermediate_results"
            if list_name not in ("intermediate_results", "decisions"):
                item_veto.append(f"invalid_state_list:{list_name}")
                entry = None
                entry_index = raw_item.get("index")
            else:
                rows = state.get(list_name)
                rows = rows if isinstance(rows, list) else []
                entry = None
                entry_index = raw_item.get("index", raw_item.get("original_index"))
                entry_id = raw_item.get("entry_id") or raw_item.get("id")
                for i, candidate in enumerate(rows):
                    if not isinstance(candidate, dict):
                        continue
                    if entry_index is not None and i == entry_index:
                        entry = candidate
                        entry_index = i
                        break
                    if entry_id is not None and (
                            candidate.get("id") == entry_id
                            or candidate.get("entry_id") == entry_id):
                        entry = candidate
                        entry_index = i
                        break
                if entry is None:
                    item_veto.append(
                        f"state_entry_not_found:{list_name}:{entry_id or entry_index}")
            if entry is not None:
                entry_uid = (entry.get("entry_id") if list_name == "decisions"
                             else entry.get("id") or entry.get("entry_id"))
                status = entry.get("status")
                if isinstance(status, str) and status in _ACTIVE_STATE_STATUSES:
                    item_veto.append(f"active_state_entry:{entry_uid}")
                if entry_uid and entry_uid in synthesis_ref_ids:
                    item_veto.append(f"active_state_entry_referenced:{entry_uid}")
                phase = raw_item.get("phase", entry.get("phase"))
                entry_phase_sources = []
                if entry.get("phase") is not None:
                    entry_phase_sources.append(("entry", entry.get("phase")))
                entry_phase_sources.extend(caller_phase_sources)
                item_veto.extend(_phase_source_vetoes(
                    root, state, entry_phase_sources,
                    ambiguity_prefix="ambiguous_state_entry_phase_owner"))
                raw_bytes = state_v2_schema.canonical_json(entry).encode("utf-8")
                sha = state_v2_schema.sha256_hex(raw_bytes)
                safe_uid = re.sub(r"[^A-Za-z0-9._-]+", "_",
                                  str(entry_uid or sha[:12]))
                archive_path = (f"files/entries/{list_name}/"
                                f"{entry_index}-{safe_uid}.json")
                item = {
                    "_raw_bytes": raw_bytes,
                    "kind": "history_entry",
                    "list": list_name,
                    "index": entry_index,
                    "entry_id": entry_uid,
                    "phase": state_v2_schema.normalize_phase_number(phase)
                    if phase is not None else None,
                    "plan": None,
                    "source_relpath": f"{pc.PROJECT_DIR_NAME}/"
                                      f"{pc.STATE_JSON_FILENAME}",
                    "original_path":
                        f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}"
                        f"#/{list_name}/{entry_index}",
                    "archive_path": archive_path,
                    "role": "history_entry",
                    "sha256": sha, "size": len(raw_bytes),
                    "mtime_ns": 0, "mode": 0o644,
                }
                if list_name == "decisions":
                    item["original_entry_index"] = entry_index
                    item["original_entry_sha256"] = sha
                    item["entry_id"] = entry_uid
                else:
                    item["original_entry_index"] = entry_index
                    item["original_entry_sha256"] = sha
                    if entry_uid:
                        item["entry_id"] = entry_uid
                items_out.append(item)
        elif kind == "phase_summary" or "phase_summary" in str(kind):
            phase_sources = [("item", raw_item.get("phase")),
                             *caller_phase_sources]
            phase_vetoes = _phase_source_vetoes(
                root, state, phase_sources,
                ambiguity_prefix="ambiguous_phase_summary_owner")
            item_veto.extend(phase_vetoes)
            if phase is None:
                item_veto.append("phase_summary_requires_phase")
            else:
                phase_norm = state_v2_schema.normalize_phase_number(phase)
                info = (pc.find_phase(root, phase_norm)
                        if not phase_vetoes else None)
                source_file = None
                if info is not None:
                    pdir = Path(root) / info["phase_dir"]
                    padded = info.get("padded_phase") or phase_norm
                    for name in (f"{padded}{pc.SUMMARY_SUFFIX}",
                                 f"{padded}{pc.CONTEXT_SUFFIX}"):
                        candidate = pdir / name
                        if candidate.is_file():
                            source_file = candidate
                            break
                content = raw_item.get("text", raw_item.get("raw"))
                if isinstance(content, str):
                    raw_bytes = content.encode("utf-8")
                elif source_file is not None:
                    raw_bytes = source_file.read_bytes()
                else:
                    item_veto.append(f"phase_summary_source_missing:{phase}")
                    raw_bytes = b""
                if raw_bytes:
                    sha = state_v2_schema.sha256_hex(raw_bytes)
                    archive_path = (f"files/segments/{sel.get('date', 'date')}-"
                                    f"{idx:04d}-{sha[:12]}.md")
                    rel_src = (str(source_file.relative_to(root)).replace(
                        "\\", "/") if source_file is not None
                        else f"PhysGo/phases/{phase_norm}")
                    items_out.append({
                        "_raw_bytes": raw_bytes,
                        "kind": "history_context_segment",
                        "phase": phase_norm,
                        "plan": raw_item.get("plan"),
                        "event_id": None,
                        "date": sel.get("date"),
                        "source_relpath": rel_src,
                        "original_path": rel_src,
                        "archive_path": archive_path,
                        "role": "history_context_segment",
                        "sha256": sha, "size": len(raw_bytes),
                        "mtime_ns": 0, "mode": 0o644,
                    })
        else:
            # legacy context entry / context date range (ad-hoc no-plan needs
            # independent terminal evidence + explicit user selection list)
            start_date = raw_item.get("start_date",
                                      raw_item.get("date_range_start"))
            end_date = raw_item.get("end_date", raw_item.get("date_range_end"))
            raw_text = raw_item.get("raw", raw_item.get("text"))
            content_text = raw_item.get("content")
            date_val = raw_item.get("date")
            matched_indices: list[int] = []
            parsed_legacy: list[tuple[int, str, dict]] = []
            for line_idx, ln in enumerate(context_lines):
                parsed_line = hc.parse_legacy_entry(ln)
                if "error_code" in parsed_line:
                    continue
                parsed_legacy.append((line_idx, ln, parsed_line))
            if start_date or end_date:
                lo = str(start_date or "0000-00-00")
                hi = str(end_date or "9999-99-99")
                for line_idx, _ln, parsed_line in parsed_legacy:
                    if lo <= parsed_line["date"] <= hi:
                        matched_indices.append(line_idx)
                if not matched_indices:
                    item_veto.append(f"context_segment_not_found:{lo}..{hi}")
            elif isinstance(raw_text, str) and raw_text.strip():
                target_raw = raw_text.strip()
                for line_idx, ln, _parsed_line in parsed_legacy:
                    if ln == raw_text or ln.strip() == target_raw:
                        matched_indices.append(line_idx)
                if len(matched_indices) > 1:
                    item_veto.append(
                        "ambiguous_context_segment:duplicate_raw_text")
                if not matched_indices:
                    item_veto.append("context_segment_not_found")
            elif isinstance(content_text, str) and content_text.strip():
                target_content = content_text.strip()
                for line_idx, _ln, parsed_line in parsed_legacy:
                    if date_val and parsed_line["date"] != date_val:
                        continue
                    if parsed_line["content"] == target_content:
                        matched_indices.append(line_idx)
                if len(matched_indices) > 1:
                    item_veto.append(
                        "ambiguous_context_segment:duplicate_content")
                if not matched_indices:
                    item_veto.append("context_segment_not_found")
            else:
                item_veto.append("context_segment_not_found")
            # MINOR-R3-03: a legacy/date-range selection that matches an event
            # bullet selects the complete event (marker + bound bullet) so the
            # target never leaves an orphan marker; exact line indices remain
            # the only removal mechanism.
            expanded_indices = set(matched_indices)
            for line_idx in matched_indices:
                ev = event_by_line.get(line_idx)
                if ev is None:
                    continue
                marker_no = ev.get("line_number")
                if isinstance(marker_no, int) and 1 <= marker_no <= len(context_lines):
                    expanded_indices.add(marker_no - 1)
            matched_indices = sorted(expanded_indices)
            matched_lines = [context_lines[i] for i in matched_indices
                             if 0 <= i < len(context_lines)]
            terminal_ok = _terminal_evidence_ok(
                root, raw_item, selection_terminal,
                reference_text=synthesis_ref_text)
            if matched_indices:
                item_veto.extend(_legacy_line_vetoes(
                    root, state, context_lines, matched_indices,
                    event_by_line, phase_sections, adhoc_bounds,
                    synthesis_ref_text, caller_phases=caller_phase_sources,
                    terminal_ok=terminal_ok))
            for _label, caller_phase in caller_phase_sources:
                pv = _phase_history_veto(root, state, caller_phase)
                if pv:
                    item_veto.append(pv)
            if matched_lines:
                raw_bytes = ("\n".join(matched_lines) + "\n").encode("utf-8")
                sha = state_v2_schema.sha256_hex(raw_bytes)
                archive_path = (f"files/segments/{sel.get('date', 'date')}-"
                                f"{idx:04d}-{sha[:12]}.md")
                items_out.append({
                    "_raw_bytes": raw_bytes,
                    "kind": "history_context_segment",
                    "phase": state_v2_schema.normalize_phase_number(phase)
                    if phase is not None else None,
                    "plan": raw_item.get("plan"),
                    "event_id": None,
                    "date": date_val or start_date or sel.get("date"),
                    "source_relpath": CONTEXT_RELPATH,
                    "original_path":
                        f"{CONTEXT_RELPATH}#/legacy/{idx}-{sha[:12]}",
                    "archive_path": archive_path,
                    "role": "history_context_segment",
                    "sha256": sha, "size": len(raw_bytes),
                    "mtime_ns": 0, "mode": 0o644,
                    "_matched_lines": list(matched_lines),
                    "_matched_indices": list(matched_indices),
                })
        if item_veto:
            vetoes.extend(sorted(set(item_veto)))

    # 跨族/目标路径：history plan 不得选择已归档 phase 域；target package 固定 history/
    if sel.get("target_package") is not None:
        if not isinstance(sel.get("target_package"), str) \
                or not sel["target_package"].startswith("history/"):
            vetoes.append("target_package_must_be_history_path")
    return {
        "ok": not vetoes,
        "error_code": None if not vetoes else "E_CONTEXT_COMPRESS_INELIGIBLE",
        "error": None if not vetoes else
        f"selection ineligible (fail-closed, no trimming): {vetoes}",
        "veto_reasons": sorted(set(vetoes)),
        "items": items_out,
        "history_kind": history_kind,
        "selection": sel,
        "phase": selection_phase,
        "context_lines": context_lines,
        "context_bytes": context_bytes,
        "state": state,
        "state_bytes": state_bytes,
    }


def _compression_result(*, ok: bool, error_code=None, error=None,
                        veto_reasons=None, eligible=None, items=None,
                        summary_binding=None, original_sha256=None,
                        targets=None, approval_template=None,
                        history_plan_payload=None, plan=None,
                        plan_sha256=None, target_package=None) -> dict:
    return {
        "ok": bool(ok),
        "error_code": error_code,
        "error": error,
        "plan_sha256": plan_sha256,
        "eligible": list(eligible or []),
        "veto_reasons": list(veto_reasons or []),
        "items": list(items or []),
        "summary_binding": summary_binding,
        "original_sha256": original_sha256,
        "targets": list(targets or []),
        "approval_template": approval_template,
        "history_plan_payload": history_plan_payload,
        "target_package": target_package,
        "plan": plan,
    }


def build_compression_plan(root: str | Path, selection, *, slug: str | None = None,
                           date: str | None = None, reason: str | None = None,
                           summary: str | dict | None = None,
                           actor: str = "context_ops",
                           policy_version: str = "1",
                           approval_template: dict | None = None,
                           verification_status: str | None = None,
                           unverifiable_reason: str | None = None,
                           archived_at: str | None = None) -> dict:
    """构建日期范围/阶段/状态历史压缩 plan（只读，不写盘；Part6 执行器不做）。

    不可压对象混入 selection → 整份 plan 拒绝 fail-closed（不静默裁剪）；合法
    对象生成新建 history 包 `history/<date>-<slug>` 的 plan envelope/payload/
    目标新字节 staging 清单（摘要按 Part6 无环 `summary_sha256` 公式绑定）。
    """
    _ = actor
    evaluation = _evaluate_compression_selection(root, selection)
    sel = evaluation.get("selection") or {}
    if evaluation.get("veto_reasons"):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error=evaluation.get("error"),
            veto_reasons=evaluation["veto_reasons"],
            eligible=[], items=[], targets=[], original_sha256=None,
            summary_binding=None, history_plan_payload=None,
            approval_template=None, plan=None, plan_sha256=None)
    history_kind = evaluation["history_kind"]
    internal_items = evaluation["items"]
    if not internal_items:
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error="selection produced no eligible items",
            veto_reasons=["no_eligible_items"])

    run_date = date or sel.get("date") or datetime.date.today().isoformat()
    if not hc._valid_date(run_date):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error=f"invalid plan date: {run_date!r}",
            veto_reasons=[f"invalid_date:{run_date}"])
    raw_slug = slug or sel.get("slug") or history_kind.replace("_", "-")
    if not isinstance(raw_slug, str) or not re.match(
            r"^[a-z0-9][a-z0-9-]*$", raw_slug):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error=f"invalid history package slug: {raw_slug!r}",
            veto_reasons=["invalid_slug"])
    target_package = f"history/{run_date}-{raw_slug}"
    archived_at = (archived_at or sel.get("archived_at")
                   or f"{run_date}T00:00:00+00:00")
    verification_status = (verification_status
                           or sel.get("verification_status") or "verified")
    unverifiable_reason = (unverifiable_reason
                           or sel.get("unverifiable_reason"))
    if verification_status not in ("verified", "unverified"):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error="invalid verification_status",
            veto_reasons=["invalid_verification_status"])
    if verification_status == "unverified" and not (
            isinstance(unverifiable_reason, str)
            and unverifiable_reason.strip()):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error="unverified history plan requires explicit unverifiable_reason",
            veto_reasons=["unverified_reason_required"])

    # item descriptors + original bytes aggregation
    combined_parts = []
    original_by_item: dict[str, str] = {}
    plan_items: list[dict] = []
    eligible_details: list[dict] = []
    for idx, item in enumerate(internal_items, start=1):
        raw_bytes = item.pop("_raw_bytes", b"")
        combined_parts.append(raw_bytes)
        item_id = f"it-{idx:04d}"
        original_by_item[item_id] = item["sha256"]
        desc = {
            "id": item_id,
            "role": item["role"],
            "kind": "file",
            "original_path": item["original_path"],
            "archive_path": item["archive_path"],
            "sha256": item["sha256"],
            "size": item["size"],
            "mode": item.get("mode", 0o644),
            "mtime_ns": int(item.get("mtime_ns", 0)),
        }
        if item["role"] == "history_entry":
            desc.update({
                "original_entry_index": item.get("original_entry_index",
                                                item.get("index", 0)),
                "original_entry_sha256": item.get("original_entry_sha256",
                                                  item["sha256"]),
            })
            if item.get("entry_id") is not None:
                desc["entry_id"] = item["entry_id"]
        plan_items.append(desc)
        eligible_details.append({
            "id": item_id,
            "kind": item["kind"],
            "phase": item.get("phase"),
            "event_id": item.get("event_id"),
            "entry_id": item.get("entry_id"),
            "list": item.get("list"),
            "index": item.get("index"),
            "original_path": item["original_path"],
            "archive_path": item["archive_path"],
            "sha256": item["sha256"],
            "size": item["size"],
        })
    combined_bytes = b"\n".join(combined_parts)
    original_sha256 = state_v2_schema.sha256_hex(combined_bytes)

    planned_manifest_core = {
        "schema_version": 1,
        "package": target_package,
        "package_type": "history",
        "created_at": archived_at,
        "tool": {"name": "physgo", "version": "1.1.0"},
        "reason": reason or sel.get("reason") or "history compression plan",
        "phase": None,
        "phase_index": None,
        "verification_status": verification_status,
        "unverifiable_reason": unverifiable_reason,
        "available_verification_snapshots": [],
        "unaccepted_archive": False,
        "items": plan_items,
        "state": "committed",
    }
    manifest_sha256 = sel.get("manifest_sha256") \
        if isinstance(sel.get("manifest_sha256"), str) \
        and hc._is_hex64(sel.get("manifest_sha256")) \
        else state_v2_schema.canonical_sha256(planned_manifest_core)

    summary_raw = summary if summary is not None \
        else sel.get("summary", sel.get("summary_body",
                                        sel.get("summary_text")))
    summary_author = sel.get("summary_author")
    summary_text = None
    if isinstance(summary_raw, dict):
        summary_text = summary_raw.get("body", summary_raw.get("text",
                                                              summary_raw.get("summary")))
        summary_author = summary_raw.get("author", summary_raw.get("by",
                                                                  summary_author))
    elif isinstance(summary_raw, str):
        summary_text = summary_raw
    elif summary_raw is not None:
        summary_text = None
    if summary_raw is not None and not isinstance(summary_text, str):
        return _compression_result(
            ok=False, error_code="E_CONTEXT_COMPRESS_INELIGIBLE",
            error="summary must be string or object with body/text")
    marker = None
    if summary_text is not None:
        body_bytes = summary_text.encode("utf-8")
        marker = hc.build_archive_marker(
            package=target_package, manifest_sha256=manifest_sha256,
            original_sha256=original_sha256, archived_at=archived_at,
            verification_status=verification_status, body_bytes=body_bytes)
        summary_binding = {
            "provided": True,
            "summary_author": summary_author,
            "body": summary_text,
            "body_sha256": state_v2_schema.sha256_hex(body_bytes),
            "body_bytes": len(body_bytes),
            "original_sha256": original_sha256,
            "marker": marker,
            "summary_sha256": marker["summary_sha256"],
            "approval_required": True,
            "approval": sel.get("summary_approval"),
        }
    else:
        summary_binding = {
            "provided": False,
            "summary_author": summary_author,
            "body": None,
            "body_sha256": None,
            "body_bytes": None,
            "original_sha256": original_sha256,
            "marker": None,
            "summary_sha256": None,
            "approval_required": True,
            "approval": None,
        }

    # target new-bytes staging list
    targets: list[dict] = []
    package_rel = f"PhysGo/archived/{target_package}"
    for desc in plan_items:
        rel = f"{package_rel}/{desc['archive_path']}"
        targets.append({
            "path": rel,
            "relpath": rel,
            "role": desc["role"],
            "kind": "archived_original",
            "sha256": desc["sha256"],
            "bytes": desc["size"],
            "size": desc["size"],
            "original_path": desc["original_path"],
        })
    if history_kind in ("context_date_range", "phase_summary") \
            and marker is not None and evaluation.get("context_bytes") is not None:
        context_lines = evaluation.get("context_lines") or []
        remove_indices: set[int] = set()
        for item in internal_items:
            for line_idx in (item.get("_matched_indices") or []) \
                    + (item.get("_remove_indices") or []):
                if isinstance(line_idx, int) \
                        and 0 <= line_idx < len(context_lines):
                    remove_indices.add(line_idx)
        remaining = [ln for line_idx, ln in enumerate(context_lines)
                     if line_idx not in remove_indices]
        marker_line = hc.render_archive_marker(marker)
        first_summary = next((ln.strip() for ln in summary_text.splitlines()
                              if ln.strip()), "compressed summary")
        summary_line = (f"- {archived_at[:10]}：{first_summary[:160]}；"
                        f"archive_ref: {target_package}")
        while remaining and not remaining[-1].strip():
            remaining.pop()
        new_context = "\n".join(remaining + ["", marker_line, summary_line]) + "\n"
        new_bytes = new_context.encode("utf-8")
        original_context_sha = state_v2_schema.sha256_hex(
            evaluation.get("context_bytes") or b"")
        targets.append({
            "path": CONTEXT_RELPATH,
            "relpath": CONTEXT_RELPATH,
            "role": "project_context_domain",
            "kind": "shared_domain",
            "sha256": state_v2_schema.sha256_hex(new_bytes),
            "bytes": len(new_bytes),
            "size": len(new_bytes),
            "original_sha256": original_context_sha,
        })
    elif history_kind == "state_history":
        state_copy = json.loads(json.dumps(evaluation["state"],
                                           ensure_ascii=False))
        by_list: dict[str, list[int]] = {}
        for detail in eligible_details:
            if detail.get("list") and isinstance(detail.get("index"), int):
                by_list.setdefault(detail["list"], []).append(detail["index"])
        for list_name, indices in by_list.items():
            rows = state_copy.get(list_name)
            if not isinstance(rows, list):
                continue
            for i in sorted(set(indices), reverse=True):
                if 0 <= i < len(rows):
                    rows.pop(i)
        history_entries = []
        for detail in eligible_details:
            if detail.get("list") in ("intermediate_results", "decisions"):
                archive_ref = {
                    "schema_version": 1,
                    "package": target_package,
                    "package_type": "history",
                    "manifest_sha256": manifest_sha256,
                    "archived_at": archived_at,
                    "verification_status": verification_status,
                    "entry_id": detail.get("entry_id"),
                    "original_entry_sha256": detail.get("sha256"),
                    "archive_path": detail.get("archive_path"),
                }
                if archive_ref.get("entry_id") is None:
                    archive_ref.pop("entry_id", None)
                history_entries.append({
                    "list": detail["list"],
                    "entry_id": detail.get("entry_id"),
                    "summary": "archived history entry",
                    "archive_ref": archive_ref,
                    "original_entry_sha256": detail.get("sha256"),
                    "status": "archived",
                })
        if history_entries:
            hi = state_copy.get("history_index")
            if not isinstance(hi, dict):
                hi = {"entries": []}
            if not isinstance(hi.get("entries"), list):
                hi["entries"] = []
            hi["entries"].extend(history_entries)
            state_copy["history_index"] = hi
        new_state_bytes = (json.dumps(state_copy, ensure_ascii=False, indent=2)
                           + "\n").encode("utf-8")
        targets.append({
            "path": f"PhysGo/{pc.STATE_JSON_FILENAME}",
            "relpath": f"PhysGo/{pc.STATE_JSON_FILENAME}",
            "role": "state_file",
            "kind": "shared_domain",
            "sha256": state_v2_schema.sha256_hex(new_state_bytes),
            "bytes": len(new_state_bytes),
            "size": len(new_state_bytes),
            "original_sha256": state_v2_schema.sha256_hex(
                evaluation.get("state_bytes") or b""),
        })
        try:
            from . import state_ops as _state_ops
            rendered = _state_ops.render_state_md(root, state_copy)
            md_bytes = ("\n".join(rendered) + "\n").encode("utf-8")
            md_path = pc.physgo_dir(root) / pc.STATE_MD_FILENAME
            targets.append({
                "path": f"PhysGo/{pc.STATE_MD_FILENAME}",
                "relpath": f"PhysGo/{pc.STATE_MD_FILENAME}",
                "role": "state_md",
                "kind": "shared_domain",
                "sha256": state_v2_schema.sha256_hex(md_bytes),
                "bytes": len(md_bytes),
                "size": len(md_bytes),
                "original_sha256": state_v2_schema.sha256_hex(
                    md_path.read_bytes() if md_path.is_file() else b""),
            })
        except Exception:  # noqa: BLE001
            pass

    selection_payload = json.loads(json.dumps(
        selection, ensure_ascii=False, default=str))
    payload = {
        "schema_version": 1,
        "history_kind": history_kind,
        "policy_version": str(policy_version),
        "selection": selection_payload,
        "summary": summary_binding,
    }
    base = {
        "state_json_sha256": state_v2_schema.sha256_hex(
            evaluation.get("state_bytes") or b""),
        "context_md_sha256": state_v2_schema.sha256_hex(
            evaluation.get("context_bytes") or b""),
    }
    plan_body = {
        "schema_version": 1,
        "plan_type": "history_apply",
        "package_type": "history",
        "tx_kind": "history_apply",
        "base": base,
        "preflight": {
            "ok": True,
            "veto_reasons": [],
            "history_kind": history_kind,
            "item_count": len(plan_items),
            "summary_provided": summary_binding["provided"],
        },
        "target_package": target_package,
        "items": plan_items,
        "target_bytes": [{
            "path": t["path"], "sha256": t["sha256"], "size": t["bytes"],
        } for t in targets],
        "summary_plan": {
            "mode": "history",
            "history_kind": history_kind,
            "summary_sha256": summary_binding["summary_sha256"],
            "original_sha256": original_sha256,
            "target_package": target_package,
        },
        "history_plan_payload": payload,
    }
    plan_sha256 = hc.compute_plan_sha256(plan_body)
    plan = dict(plan_body)
    plan["plan_sha256"] = plan_sha256
    template = dict(approval_template or {})
    template.setdefault("plan_sha256", plan_sha256)
    template.setdefault("quote", "")
    template.setdefault("approved_at", "")
    template.setdefault("required", True)
    template.setdefault("note", "explicit user approval required; "
                                "no --yes/--force bypass")
    return _compression_result(
        ok=True, eligible=eligible_details, items=plan_items,
        summary_binding=summary_binding,
        original_sha256=original_sha256, targets=targets,
        approval_template=template, history_plan_payload=payload,
        plan=plan, plan_sha256=plan_sha256, target_package=target_package)

def _promotion_id(plan_key: str, name: str, entries: list[str]) -> str:
    """promotion 稳定身份 = plan_key+name+entries 内容哈希（0.9.6-b3 §3-b3）。"""
    import hashlib
    h = hashlib.sha1()
    h.update(plan_key.encode("utf-8"))
    h.update(b"\x00")
    h.update(name.encode("utf-8"))
    for e in entries:
        h.update(b"\x00")
        h.update(e.encode("utf-8"))
    return h.hexdigest()[:12]


def _phase_context_path(root: str | Path, info: dict) -> Path:
    phase_dir = Path(root) / info["phase_dir"]
    return phase_dir / f"{info['padded_phase']}{pc.CONTEXT_SUFFIX}"


def _read_phase_promotion_marker(path: Path, plan_key: str) -> str | None:
    """phase CONTEXT 中该 plan 的 promotion_id；无 marker 返回 None。读失败不吞（fail-closed）。"""
    if not path.is_file():
        return None
    lines = path.read_text(encoding="utf-8").splitlines()
    for ln in lines:
        m = _PROMO_RE.match(ln.strip())
        if m and m.group(1) == plan_key:
            return m.group(2)
    return None


def project_promotion_markers(root: str | Path) -> dict[str, str]:
    """项目级 CONTEXT.md 的 promotion marker 映射（plan_key → promotion_id）。

    只认 `context_ops.promote_plan` 写入的确定式 marker
    `<!-- phy-promotion: <plan_key>:<promotion_id> -->`；不靠标题启发式。
    """
    lines = pc.read_context_file(root) or []
    markers: dict[str, str] = {}
    for ln in lines:
        m = _PROMO_RE.match(ln.strip())
        if m is not None:
            markers.setdefault(m.group(1), m.group(2))
    return markers


def plan_promoted(root: str | Path, plan_key: str) -> bool:
    """该 plan 是否在项目 CONTEXT.md 有确定式 promotion marker。"""
    return plan_key in project_promotion_markers(root)


@_locked
def promote_plan(root: str | Path, *, phase: str, plan: str,
                 allow_legacy: bool = False) -> dict:
    """提升（§4.4，0.9.6-b3 幂等化）：plan 完成 → 条目移入 phase 级 0X-CONTEXT.md，
    项目级压缩指针。同一 plan 提升 N 次 = 单 block 单指针（marker 幂等）。

    0.9.8（P0-CA-02）：写前经 plan_parser.check_declared_plan 声明验证——
    PLAN 缺失/不可解析 → missing_plan、plan 未声明 → undeclared_plan，稳定
    error_code + 零写盘；allow_legacy=True 仅显式迁移模式可用。

    - 项目侧已压缩（plan/phase 指针标注）→ already_promoted=true，零写；
    - phase 侧已有同 id marker、项目未压缩（上次中断）→ 只补压缩
      （reconciled="project_side"）；
    - phase 侧 marker id 不同 → promotion_conflict 错误（不覆盖旧 block）；
    - 项目已压缩而 phase 侧无 marker → 数据损坏报告（不伪造恢复）；
    - phase 目录找不到 / plan 小节不存在 → 返回 error（不抛异常）。
    """
    err_code, err_msg = _context_write_precheck(root, phase=phase)
    if err_code:
        return {"promoted": False, "error_code": err_code, "error": err_msg}
    plan_key = _normalize_plan(plan)
    if plan_key is None:
        return {"promoted": False, "error": f"invalid plan id: {plan!r}（期望 NN-MM）"}
    if not allow_legacy:
        check = plan_parser.check_declared_plan(root, phase, plan)
        if not check["ok"]:
            return {"promoted": False, "error_code": check["error_code"],
                    "error": check["error"]}
        plan_key = check["canonical"]
    info = pc.find_phase(root, phase)
    if info is None:
        return {"promoted": False, "error": f"phase {phase!r} not found"}
    phase_norm = pc.phase_normalize(phase)
    lines = pc.read_context_file(root)
    if lines is None or not any(line.strip() for line in lines):
        return {"promoted": False, "error": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME} 不存在或为空"}
    phases = _phase_sections(lines)
    target = next((p for p in phases if p[1] == phase_norm), None)
    if target is None:
        return {"promoted": False, "error": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME} 无 Phase {phase_norm} 节"}
    _, _, phase_start, phase_end, heading_name = target
    phase_file = _phase_context_path(root, info)
    rel = f"{info['phase_dir']}/{phase_file.name}"
    if "已提升" in heading_name:
        # 整节已压缩为 phase 指针
        return {"promoted": True, "already_promoted": True, "phase": phase_norm,
                "plan": plan_key, "entries_moved": 0, "compressed": "phase",
                "pointer": lines[phase_start].strip(), "phase_context_file": rel}
    found = _find_plan(lines, phase_start, phase_end, plan_key)
    if found is None:
        return {"promoted": False, "error": f"plan {plan_key} 小节在 CONTEXT.md 未找到"}
    heading_i, body_end = found
    m = _PLAN_HEADING_RE.match(lines[heading_i].strip())
    name = _plan_name(m) if m else ""
    if _ANNOTATION_RE.search(lines[heading_i].strip()):
        # 项目侧 plan 级已压缩
        return {"promoted": True, "already_promoted": True, "phase": phase_norm,
                "plan": plan_key, "entries_moved": 0, "compressed": "plan",
                "pointer": lines[heading_i].strip(), "phase_context_file": rel}
    entries = [line for line in lines[heading_i + 1:body_end] if line.strip()]
    if not entries:
        return {"promoted": False, "error": f"plan {plan_key} 小节无条目可提升"}
    pid = _promotion_id(plan_key, name, entries)
    date = _now_date()
    padded = info["padded_phase"]
    remaining = lines[phase_start:heading_i] + lines[body_end:phase_end]
    has_other_plan = any(_PLAN_HEADING_RE.match(line.strip()) for line in remaining)
    has_other_entry = any(line.strip().startswith("- ") for line in remaining)
    if not has_other_plan and not has_other_entry and "进行中" in heading_name:
        pointer = f"## Phase {phase_norm}（已提升 → 见 {padded}-CONTEXT.md）"
        compress_range = (phase_start, phase_end)
        compressed = "phase"
    else:
        pointer = f"### {plan_key}"
        if name:
            pointer += f" {name}"
        pointer += f"（完成，{date} 人工确认 → 已提升，见 {padded}-CONTEXT.md）"
        compress_range = (heading_i, body_end)
        compressed = "plan"
    # 幂等：phase 侧 marker 检查（读失败 OSError 传播 = fail-closed）
    existing_pid = _read_phase_promotion_marker(phase_file, plan_key)
    if existing_pid is not None and existing_pid != pid:
        return {"promoted": False, "error_code": "promotion_conflict",
                "error": f"phase CONTEXT 已存在 plan {plan_key} 的不同 promotion block"
                         f"（{existing_pid} ≠ {pid}）——不覆盖旧历史，请人工核对",
                "phase": phase_norm, "plan": plan_key, "promotion_id": pid}
    project_markers = project_promotion_markers(root)
    existing_proj_pid = project_markers.get(plan_key)
    if existing_proj_pid is not None and existing_proj_pid != pid:
        return {"promoted": False, "error_code": "promotion_conflict",
                "error": f"项目 CONTEXT 已存在 plan {plan_key} 的不同 promotion marker"
                         f"（{existing_proj_pid} ≠ {pid}）——不覆盖旧历史",
                "phase": phase_norm, "plan": plan_key, "promotion_id": pid}
    phase_appended = existing_pid is None
    if phase_appended:
        app = _append_phase_context(root, info, plan_key, name, entries, pid)
        if not app["appended"]:
            return {"promoted": False,
                    "error_code": app.get("error_code"),
                    "error": app.get("error") or "phase CONTEXT 追加失败（未写盘）",
                    "phase": phase_norm, "plan": plan_key}
    from . import archive_tx
    # 项目侧压缩（确定式 marker 与指针同写；同 marker 不重复）
    marker_line = f"<!-- phy-promotion: {plan_key}:{pid} -->"
    block = [pointer] if existing_proj_pid == pid else [marker_line, pointer]
    lines[compress_range[0]:compress_range[1]] = block
    try:
        _write_context(root, lines)
    except archive_tx.ArchiveTxError as exc:
        return {"promoted": False, "error_code": exc.error_code,
                "error": exc.message}
    return {"promoted": True, "phase": phase_norm, "plan": plan_key,
            "entries_moved": len(entries), "pointer": pointer, "compressed": compressed,
            "phase_context_file": rel, "promotion_id": pid,
            "project_marker": marker_line,
            "already_promoted": existing_pid is not None,
            "reconciled": "project_side" if existing_pid is not None else None}


def _append_phase_context(root: str | Path, info: dict, plan_key: str, name: str,
                          entries: list[str], promotion_id: str) -> dict:
    """把 plan 小节（含全部条目 + promotion marker）追加进 phase 目录 0X-CONTEXT.md。

    0.9.6-b3：block 前写 `<!-- phy-promotion: <plan>:<id> -->`；同 key marker
    已存在 → 不重复追加（幂等）；读取既有文件失败 → OSError 传播（fail-closed，
    禁止降级为空覆盖——B1 闭环）。
    """
    path = _phase_context_path(root, info)
    err_code, err_msg = _context_write_precheck(
        root, phase=info.get("phase_number"), target_path=path)
    if err_code:
        return {"appended": False, "error_code": err_code, "error": err_msg}
    if path.is_file():
        lines = path.read_text(encoding="utf-8").splitlines()  # OSError 传播
    else:
        title = f"# Phase {info['padded_phase']}"
        if info["phase_name"]:
            title += f": {info['phase_name']}"
        lines = [title + " — Context"]
    while lines and not lines[-1].strip():
        lines.pop()
    wal_guard.assert_no_pending_wal(root, paths=[str(path)])
    wal_guard.assert_phase_writable(root, path)
    block = [f"<!-- phy-promotion: {plan_key}:{promotion_id} -->",
             f"## {plan_key} {name}".rstrip()] + entries
    if lines:
        lines.append("")
    lines.extend(block)
    from . import state_ops
    relpath = f"{info['phase_dir']}/{path.name}"
    state_ops._owner_write_bytes(
        root, relpath=relpath, data="\n".join(lines) + "\n",
        operation="append_phase_context", target="phase_context",
        actor="context_ops")
    return {"appended": True, "promotion_id": promotion_id,
            "path_rel": f"{info['phase_dir']}/{path.name}"}


@_locked
def add_error_entry(root: str | Path, *, entry: str) -> dict:
    """在 ## 错误尝试索引 节追加一条错误尝试（无该节则创建在文件末尾）。"""
    err_code, err_msg = _context_write_precheck(root)
    if err_code:
        return {"appended": False, "error_code": err_code, "error": err_msg}
    lines = _read_lines(root)
    bullet = f"- {_now_date()}：{entry}"
    start, end = pc._section_bounds(lines, "错误尝试索引")
    if _load_section_ops() is not None:
        write_res = _apply_context_section_ops(
            root, operation="append_section_lines", section="错误尝试索引",
            new_lines=[bullet], actor="context_ops")
        if not write_res.get("written") or not write_res.get("ok", True):
            return {"appended": False,
                    "error_code": write_res.get("error_code") or "write_failed",
                    "error": write_res.get("error") or "write failed"}
        return {"appended": True,
                "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
                "section_created": start < 0, "entry": bullet,
                "log": write_res.get("log"), "backup": write_res.get("backup")}
    if start < 0:
        while lines and not lines[-1].strip():
            lines.pop()
        if lines:
            lines.append("")
        lines.append("## 错误尝试索引")
        lines.append(bullet)
        created = True
    else:
        insert_at = end
        while insert_at > start + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines.insert(insert_at, bullet)
        created = False
    ok, write_err = _fallback_write_context_checked(root, lines)
    if not ok:
        return {"appended": False, "error_code": "write_failed",
                "error": write_err or "write failed"}
    return {"appended": True, "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
            "section_created": created, "entry": bullet}


# ─── P1-C11：DISCUSSION owner（phase 根薄索引 + raw 双入口） ─────────────────

_DISC_ID_RE = re.compile(r"^DISC-\d{4}-\d{2}-\d{2}-\d{2}$")
_DISC_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DISC_TYPES = ("note", "question", "decision", "risk")
_DISC_STATUSES = ("open", "decided", "deferred", "superseded")
_DISC_MARKER_PREFIX = "<!-- phy-discussion-entry: "
_DISC_MARKER_SUFFIX = " -->"


def _discussion_file(root: str | Path, phase: str) -> tuple[Path | None, dict | None]:
    try:
        info = pc.find_phase(root, phase)
    except ValueError:
        return None, None
    if info is None:
        return None, None
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    return (Path(root) / info["phase_dir"] / f"{padded}-DISCUSSION.md"), info


def _discussion_raw_boundary(root: Path, phase: str, date: str,
                             suffix: str | None = None) -> Path:
    if not isinstance(date, str) or not _DISC_DATE_RE.match(date):
        raise ValueError(f"invalid discussion date: {date!r} (YYYY-MM-DD)")
    try:
        info = pc.find_phase(root, phase)
    except ValueError as exc:
        raise ValueError(str(exc)) from exc
    if info is None:
        raise ValueError(f"phase {phase!r} not found")
    suffix = suffix or ""
    if not isinstance(suffix, str):
        raise ValueError("suffix must be str or None")
    if suffix:
        if not suffix.startswith("-"):
            suffix = "-" + suffix
        if not re.fullmatch(r"-[A-Za-z0-9._-]+", suffix):
            raise ValueError(f"unsafe raw suffix: {suffix!r}")
    name = f"{date}{suffix}.md"
    raw_dir = (Path(root) / info["phase_dir"] / "work" / "discussions")
    return raw_dir / name


def discussion_raw_path(root: str | Path, phase: str, date: str,
                        suffix: str | None = None) -> Path:
    """Deterministic raw entry path under phase work/discussions/ (no writes)."""
    return _discussion_raw_boundary(Path(root).resolve(), phase, date, suffix)


def _parse_discussion_text(text: str) -> tuple[list[dict], list[dict], dict[str, int]]:
    entries: list[dict] = []
    errors: list[dict] = []
    seen: dict[str, int] = {}
    for lineno, line in enumerate(text.splitlines(), 1):
        s = line.strip()
        if not (s.startswith(_DISC_MARKER_PREFIX) and s.endswith(_DISC_MARKER_SUFFIX)):
            continue
        raw = s[len(_DISC_MARKER_PREFIX):-len(_DISC_MARKER_SUFFIX)]
        try:
            obj = json.loads(raw)
        except ValueError:
            errors.append({"line": lineno, "error_code": "discussion_index_corrupt",
                           "error": "marker JSON invalid"})
            continue
        if not isinstance(obj, dict) or not isinstance(obj.get("discussion_id"), str) \
                or not _DISC_ID_RE.match(obj["discussion_id"]):
            errors.append({"line": lineno, "error_code": "discussion_index_corrupt",
                           "error": "marker missing/invalid discussion_id"})
            continue
        did = obj["discussion_id"]
        if did in seen:
            errors.append({"line": lineno, "error_code": "E_DISCUSSION_ID_DUPLICATE",
                           "error": f"duplicate discussion id {did}"})
            continue
        seen[did] = lineno
        item = {
            "discussion_id": did,
            "date": obj.get("date"),
            "type": obj.get("type", "note"),
            "status": obj.get("status", "open"),
            "summary": obj.get("summary", ""),
            "actor": obj.get("actor", ""),
            "supersedes": obj.get("supersedes"),
            "superseded_by": None,
            "raw_pointer": obj.get("raw_pointer"),
            "line": lineno,
        }
        if item["type"] not in _DISC_TYPES:
            errors.append({"line": lineno,
                           "error_code": "discussion_index_invalid_type",
                           "error": f"invalid type {item['type']!r}"})
        if item["status"] not in _DISC_STATUSES:
            errors.append({"line": lineno,
                           "error_code": "discussion_index_invalid_status",
                           "error": f"invalid status {item['status']!r}"})
        entries.append(item)
    by_id = {e["discussion_id"]: e for e in entries}
    for e in entries:
        sup = e.get("supersedes")
        if isinstance(sup, str) and sup in by_id:
            by_id[sup]["superseded_by"] = e["discussion_id"]
            if by_id[sup]["status"] != "superseded":
                by_id[sup]["status"] = "superseded"
    return entries, errors, seen


def parse_phase_discussion_index(root: str | Path, phase: str) -> dict:
    """Parse phase root `<NN>-DISCUSSION.md` thin index (read-only, unknown lines ok)."""
    path, info = _discussion_file(root, phase)
    if path is None or info is None:
        return {"exists": False, "file": None, "index_ref": None,
                "entries": [], "count": 0, "open_count": 0,
                "errors": [{"error_code": "phase_not_found",
                            "error": f"phase {phase!r} not found"}],
                "corrupt": False}
    rel = path.resolve().relative_to(Path(root).resolve()).as_posix() \
        if path.exists() else f"{info['phase_dir']}/{path.name}"
    if not path.is_file() or path.is_symlink():
        return {"exists": False, "file": None, "index_ref": None,
                "entries": [], "count": 0, "open_count": 0,
                "errors": [], "corrupt": bool(path.is_symlink())}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return {"exists": True, "file": None, "index_ref": rel,
                "entries": [], "count": 0, "open_count": 0,
                "errors": [{"error_code": "discussion_index_unreadable",
                            "error": str(exc)}], "corrupt": True}
    entries, errors, _seen = _parse_discussion_text(text)
    open_count = sum(1 for e in entries if e["status"] == "open")
    return {"exists": True, "file": str(path), "index_ref": rel,
            "entries": entries, "count": len(entries),
            "open_count": open_count, "errors": errors,
            "corrupt": any(e.get("error_code") == "discussion_index_corrupt"
                           for e in errors)}


def discussion_metrics(root: str | Path, phase: str) -> dict:
    """Bounded metrics derived from the thin DISCUSSION index."""
    parsed = parse_phase_discussion_index(root, phase)
    entries = parsed["entries"]
    by_type = {t: 0 for t in _DISC_TYPES}
    by_status = {s: 0 for s in _DISC_STATUSES}
    for e in entries:
        if e.get("type") in by_type:
            by_type[e["type"]] += 1
        if e.get("status") in by_status:
            by_status[e["status"]] += 1
    recent = list(entries[-5:])
    return {"exists": parsed["exists"], "index_ref": parsed.get("index_ref"),
            "count": len(entries), "open_count": parsed["open_count"],
            "by_type": by_type, "by_status": by_status, "recent": recent,
            "errors": parsed["errors"], "corrupt": parsed["corrupt"]}


@_locked
def append_discussion_entry(root: str | Path, *, phase: str, entry,
                            actor: str = "") -> dict:
    """Append one DISCUSSION entry to phase root index (append-only/marker)."""
    path, info = _discussion_file(root, phase)
    if path is None or info is None:
        return {"ok": False, "written": False, "error_code": "phase_not_found",
                "error": f"phase {phase!r} not found"}
    try:
        wal_guard.assert_no_pending_wal(root, paths=[str(path)])
        wal_guard.assert_phase_writable(root, path)
    except wal_guard.WalPendingError as exc:
        return {"ok": False, "written": False, "error_code": exc.error_code,
                "error": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths)}
    except wal_guard.PhaseArchivedError as exc:
        return {"ok": False, "written": False, "error_code": exc.error_code,
                "error": str(exc)}
    if isinstance(entry, str):
        data = {"summary": entry}
    elif isinstance(entry, dict):
        data = dict(entry)
    else:
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": "entry must be str or dict"}
    date = data.get("date") or _now_date()
    if not isinstance(date, str) or not _DISC_DATE_RE.match(date):
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": f"invalid date: {date!r}"}
    typ = data.get("type", "note")
    status = data.get("status", "open")
    if typ not in _DISC_TYPES:
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": f"invalid type: {typ!r}"}
    if status not in _DISC_STATUSES:
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": f"invalid status: {status!r}"}
    summary = str(data.get("summary", "")).strip()
    if not summary:
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": "summary required"}
    existing_text = path.read_text(encoding="utf-8") if path.is_file() else ""
    entries, errors, _seen = _parse_discussion_text(existing_text)
    if any(e.get("error_code") == "E_DISCUSSION_ID_DUPLICATE" for e in errors):
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_ID_DUPLICATE",
                "error": "existing index has duplicate IDs"}
    explicit = data.get("discussion_id")
    if explicit is not None:
        if not isinstance(explicit, str) or not _DISC_ID_RE.match(explicit):
            return {"ok": False, "written": False,
                    "error_code": "E_DISCUSSION_ID_INVALID",
                    "error": f"invalid discussion_id: {explicit!r}"}
        if any(e["discussion_id"] == explicit for e in entries):
            return {"ok": False, "written": False,
                    "error_code": "E_DISCUSSION_ID_DUPLICATE",
                    "error": f"discussion id already exists: {explicit}"}
        did = explicit
    else:
        nums = []
        for e in entries:
            if e.get("date") == date:
                tail = e["discussion_id"].rsplit("-", 1)[-1]
                if tail.isdigit():
                    nums.append(int(tail))
        did = f"DISC-{date}-{(max(nums) + 1 if nums else 1):02d}"
    supersedes = data.get("supersedes")
    if supersedes is not None:
        if not isinstance(supersedes, str) or not any(
                e["discussion_id"] == supersedes for e in entries):
            return {"ok": False, "written": False,
                    "error_code": "E_DISCUSSION_SUPERSEDE_TARGET_MISSING",
                    "error": f"supersedes target not found: {supersedes!r}"}
    raw_pointer = data.get("raw_pointer")
    if raw_pointer is not None and not isinstance(raw_pointer, str):
        return {"ok": False, "written": False,
                "error_code": "discussion_entry_invalid",
                "error": "raw_pointer must be str or None"}
    marker_obj = {"discussion_id": did, "date": date, "type": typ,
                  "status": status, "summary": summary, "actor": actor,
                  "supersedes": supersedes, "raw_pointer": raw_pointer}
    marker = _DISC_MARKER_PREFIX + json.dumps(
        marker_obj, ensure_ascii=False, sort_keys=True,
        separators=(",", ":")) + _DISC_MARKER_SUFFIX
    block = marker + "\n" + f"## {did} {summary}\n"
    if not path.is_file():
        header = f"# Phase {info.get('padded_phase') or pc.phase_normalize(phase)} — DISCUSSION\n\n"
        new_text = header + block
    else:
        prefix = existing_text
        if prefix and not prefix.endswith("\n"):
            prefix += "\n"
        if prefix and not prefix.endswith("\n\n"):
            prefix += "\n"
        new_text = prefix + block
    rroot = Path(root).resolve()
    section_ops.write_owner_bytes(
        rroot, relpath=path.resolve().relative_to(rroot).as_posix(),
        data=new_text.encode("utf-8"), operation="append_discussion",
        target="phase_discussion_index", actor=actor or "context_ops")
    return {"ok": True, "written": True, "appended": True,
            "discussion_id": did, "date": date, "type": typ,
            "status": status, "summary": summary, "actor": actor,
            "supersedes": supersedes, "file": str(path)}


@_locked
def supersede_discussion_entry(root: str | Path, *, phase: str,
                               discussion_id: str, reason: str = "",
                               actor: str = "") -> dict:
    """Append a superseding entry; old entry stays in file (superseded_by link)."""
    parsed = parse_phase_discussion_index(root, phase)
    if not parsed["exists"]:
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_ID_NOT_FOUND",
                "error": f"discussion index missing for phase {phase!r}"}
    old = next((e for e in parsed["entries"]
                if e["discussion_id"] == discussion_id), None)
    if old is None:
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_ID_NOT_FOUND",
                "error": f"unknown discussion_id: {discussion_id}"}
    if old.get("superseded_by"):
        return {"ok": True, "written": False, "idempotent": True,
                "discussion_id": old["superseded_by"],
                "supersedes": discussion_id, "old_preserved": True}
    res = append_discussion_entry(
        root, phase=phase,
        entry={"summary": reason.strip() or f"supersedes {discussion_id}",
               "type": old.get("type", "note"), "status": "open",
               "supersedes": discussion_id},
        actor=actor)
    if res.get("ok"):
        res["old_preserved"] = True
    return res


@_locked
def project_context_add_discussion_pointer(root: str | Path, *, phase: str,
                                           discussion_id: str,
                                           summary: str = "") -> dict:
    """Project CONTEXT one-line DISCUSSION pointer `(phase,DISC-ID)` (idempotent)."""
    if not isinstance(discussion_id, str) or not _DISC_ID_RE.match(discussion_id):
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_ID_INVALID",
                "error": f"invalid discussion_id: {discussion_id!r}"}
    phase_norm = pc.phase_normalize(phase)
    try:
        info = pc.find_phase(root, phase)
    except ValueError as exc:
        return {"ok": False, "written": False,
                "error_code": "phase_ambiguous", "error": str(exc)}
    if info is None:
        return {"ok": False, "written": False,
                "error_code": "phase_not_found",
                "error": f"phase {phase!r} not found"}
    parsed = parse_phase_discussion_index(root, phase)
    if parsed["entries"] and not any(
            e["discussion_id"] == discussion_id for e in parsed["entries"]):
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_ID_NOT_FOUND",
                "error": "discussion entry not registered in phase index"}
    lines = _read_lines(root)
    section = "DISCUSSION 指针"
    start, end = pc._section_bounds(lines, section)
    bullet = f"- ({phase_norm},{discussion_id})"
    if summary.strip():
        bullet += f"：{summary.strip()}"
    if start >= 0:
        body = lines[start + 1:end]
        if any(ln.strip().startswith(f"- ({phase_norm},{discussion_id})")
               for ln in body):
            return {"ok": True, "written": False, "idempotent": True,
                    "pointer": f"({phase_norm},{discussion_id})",
                    "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"}
        insert_at = end
        while insert_at > start + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines.insert(insert_at, bullet)
    else:
        while lines and not lines[-1].strip():
            lines.pop()
        if lines:
            lines.append("")
        lines.extend([f"## {section}", bullet])
    _write_context(root, lines)
    return {"ok": True, "written": True,
            "pointer": f"({phase_norm},{discussion_id})", "bullet": bullet,
            "file": f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"}


@_locked
def write_authorized_discussion_raw(root: str | Path, *, phase: str,
                                    source: str, content: str,
                                    confirmed_by_user: bool = True) -> dict:
    """Authorized raw entry writer (brain-storm/save-work only; atomic+readback)."""
    if confirmed_by_user is not True:
        return {"ok": False, "written": False,
                "error_code": "E_DISCUSSION_RAW_UNAUTHORIZED",
                "error": "confirmed_by_user=True required"}
    if not isinstance(content, str):
        return {"ok": False, "written": False,
                "error_code": "discussion_raw_invalid",
                "error": "content must be str"}
    date = source if isinstance(source, str) and _DISC_DATE_RE.match(source) \
        else _now_date()
    try:
        path = _discussion_raw_boundary(Path(root).resolve(), phase, date)
    except ValueError as exc:
        return {"ok": False, "written": False,
                "error_code": "discussion_raw_invalid", "error": str(exc)}
    try:
        wal_guard.assert_no_pending_wal(root, paths=[str(path)])
        wal_guard.assert_phase_writable(root, path)
    except wal_guard.WalPendingError as exc:
        return {"ok": False, "written": False, "error_code": exc.error_code,
                "error": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths)}
    except wal_guard.PhaseArchivedError as exc:
        return {"ok": False, "written": False, "error_code": exc.error_code,
                "error": str(exc)}
    # same-day suffix never overwrites existing raw
    candidate = path
    n = 2
    while candidate.exists():
        candidate = path.with_name(f"{path.stem}-{n}{path.suffix}")
        n += 1
    try:
        candidate.parent.mkdir(parents=True, exist_ok=True)
        rroot = Path(root).resolve()
        section_ops.write_owner_bytes(
            rroot, relpath=candidate.resolve().relative_to(rroot).as_posix(),
            data=content.encode("utf-8"), operation="write_discussion_raw",
            target="discussion_raw", actor="context_ops")
        readback = candidate.read_text(encoding="utf-8")
    except OSError as exc:
        return {"ok": False, "written": False,
                "error_code": "discussion_raw_write_failed",
                "error": str(exc)}
    if readback != content:
        try:
            candidate.unlink(missing_ok=True)
        except OSError:
            pass
        return {"ok": False, "written": False,
                "error_code": "discussion_raw_write_failed",
                "error": "readback mismatch"}
    rel = candidate.resolve().relative_to(Path(root).resolve()).as_posix()
    return {"ok": True, "written": True, "path": str(candidate),
            "relpath": rel, "raw_pointer": rel, "date": date,
            "discussion_registered": False}


def build_state_history_migration_plan(
        root: str | Path, selection, *, op: str = "migrate",
        **kwargs) -> dict:
    """S7.1 history migration/restore/resummarize plan builder (read-only).

    op mapping follows Part6 frozen contract:
    migrate|compress -> history_apply; restore -> history_restore;
    resummarize -> history_resummarize. Never executes a transaction and
    never writes files/WAL/packages; execution belongs to Part6.
    """
    plan_type = hc.history_plan_type_for_op(op)
    if plan_type is None:
        return _compression_result(
            ok=False, error_code=hc.E_ARCHIVE_PLAN_INVALID,
            error=f"unknown history migration op: {op!r}")
    if plan_type == "history_apply":
        if isinstance(selection, dict) and "history_kind" not in selection:
            selection = dict(selection, history_kind="state_history")
        result = build_compression_plan(root, selection, **kwargs)
        if result.get("ok") and result.get("plan"):
            result["state_history_migration"] = True
            result["op"] = op
            result["plan_type"] = result["plan"].get("plan_type")
        return result
    # restore/resummarize: build from an explicit source history plan envelope
    source = selection if isinstance(selection, dict) else {}
    if not isinstance(source.get("plan"), dict):
        return _compression_result(
            ok=False, error_code=hc.E_ARCHIVE_PLAN_INVALID,
            error=f"{op} requires an existing history plan envelope "
                  "(no fabricated target bytes)")
    src = source["plan"]
    if src.get("package_type") != "history":
        return _compression_result(
            ok=False, error_code=hc.E_ARCHIVE_EVENT_FAMILY,
            error="source plan package_type must be history")
    plan = json.loads(json.dumps(src, ensure_ascii=False))
    plan["plan_type"] = plan_type
    plan["tx_kind"] = plan_type
    source_plan_sha = src.get("plan_sha256")
    # MINOR-01: restore/resummarize target bytes are NOT the apply-plan target
    # bytes. Recompute is impossible in the Stage1 stub (archive package content
    # is owned by Part6); declare the derivation explicitly and never present
    # stale apply targets as restore/resummarize targets.
    plan["target_bytes"] = []
    preflight = dict(plan.get("preflight") or {}) \
        if isinstance(plan.get("preflight"), dict) else {}
    preflight.update({
        "ok": preflight.get("ok", True),
        "target_bytes_recomputed": False,
        "target_bytes_derived_by": "part6_history_provider_stage2",
        "source_plan_type": src.get("plan_type"),
        "source_plan_sha256": source_plan_sha,
        "target_bytes_derivation": (
            f"{plan_type} target bytes are derived by Part6 from the archive "
            "package MANIFEST/content in Stage2; apply-plan target_bytes are "
            "not reused (Stage1 stub does not claim recomputation)."),
    })
    plan["preflight"] = preflight
    plan.pop("plan_sha256", None)
    plan["plan_sha256"] = hc.compute_plan_sha256(plan)
    errors = hc.validate_history_plan_envelope(plan)
    if errors:
        return _compression_result(
            ok=False, error_code=errors[0].get("error_code",
                                               hc.E_ARCHIVE_PLAN_INVALID),
            error=errors[0].get("error", "invalid history plan"))
    return {
        **_compression_result(ok=True, plan=plan,
                              plan_sha256=plan["plan_sha256"]),
        "state_history_migration": True,
        "op": op,
        "plan_type": plan_type,
    }
