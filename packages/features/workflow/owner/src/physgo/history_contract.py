"""CONTEXT 事件/legacy 映射纯契约（Part7 S4.1；纯常量/校验/哈希，无 I/O）。

本模块不读写文件、不引入 Path/os/atomic_io；只提供事件 marker 解析、
确定性 `event_id`、DISCUSSION 复合引用、legacy_key/source_snapshot_sha256/
append-only relocation 映射等纯函数。旧 CONTEXT 条目 `- YYYY-MM-DD：...`
只读兼容解析，不改写原件。
"""

from __future__ import annotations

import datetime
import json
import re

from .state_v2_schema import (
    canonical_json,
    canonical_sha256,
    normalize_phase_number,
    parse_discussion_ref,
    sha256_hex,
)


# ─── 错误码（Part7 错误码注册表） ────────────────────────────────────────────

E_CONTEXT_EVENT_MARKER_INVALID = "E_CONTEXT_EVENT_MARKER_INVALID"
E_CONTEXT_EVENT_ID_DUPLICATE = "E_CONTEXT_EVENT_ID_DUPLICATE"
E_CONTEXT_EVENT_KIND_INVALID = "E_CONTEXT_EVENT_KIND_INVALID"
E_CONTEXT_EVENT_STATUS_INVALID = "E_CONTEXT_EVENT_STATUS_INVALID"
E_CONTEXT_LEGACY_MAP_MISSING = "E_CONTEXT_LEGACY_MAP_MISSING"
E_CONTEXT_LEGACY_MAP_AMBIGUOUS = "E_CONTEXT_LEGACY_MAP_AMBIGUOUS"
E_DISCUSSION_REF_BARE_AMBIGUOUS = "E_DISCUSSION_REF_BARE_AMBIGUOUS"
E_DISCUSSION_ID_DUPLICATE = "E_DISCUSSION_ID_DUPLICATE"

# ─── Marker / event 常量设计（D7-P05 / M07） ────────────────────────────────

EVENT_SCHEMA_VERSION = 1
EVENT_MARKER_PREFIX = "<!-- phy-event: "
EVENT_MARKER_SUFFIX = " -->"
EVENT_KINDS = ("ad-hoc", "decision", "negative", "data", "milestone")
EVENT_STATUSES = ("active", "superseded")
EVENT_MARKER_ALLOWED_FIELDS = frozenset({
    "schema", "event_id", "kind", "date", "phase", "plan", "status",
    "refs", "original_entry_sha256",
})
EVENT_ID_RE = re.compile(r"^evt-(\d{8})-([0-9a-f]{12})$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
PLAN_REF_RE = re.compile(r"^(\d+(?:\.\d+)*)-(\d+)$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_LEGACY_ENTRY_RE = re.compile(r"^\s*-\s+(\d{4}-\d{2}-\d{2})\s*[：:]\s*(.*)$")


def _err(code: str, path: str, message: str) -> dict:
    return {"code": code, "path": path, "message": message}


def _fail(code: str, message: str, path: str = "event_marker") -> dict:
    err = _err(code, path, message)
    return {"error_code": code, "error": message, "errors": [err]}


def _valid_date(value) -> bool:
    if not isinstance(value, str) or not DATE_RE.match(value):
        return False
    try:
        datetime.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _is_hex64(value) -> bool:
    return isinstance(value, str) and bool(_HEX64_RE.match(value))


def normalize_plan_reference(plan) -> str | None:
    """纯 plan 号规范化（"7-2" → "07-02"）；非法返回 None。"""
    if not isinstance(plan, str) or not plan.strip():
        return None
    m = PLAN_REF_RE.match(plan.strip())
    if not m:
        return None
    phase_parts = m.group(1).split(".")
    norm_phase = ".".join(
        [str(int(phase_parts[0])).zfill(2)] +
        [str(int(part)) for part in phase_parts[1:]])
    return f"{norm_phase}-{int(m.group(2)):02d}"


# ─── event marker / event_id ────────────────────────────────────────────────


def format_event_marker(marker: dict) -> str:
    """序列化 marker 为单行 HTML 注释（字段顺序保持传入 dict 顺序）。"""
    if not isinstance(marker, dict):
        raise ValueError("event marker must be a JSON object")
    return (EVENT_MARKER_PREFIX
            + json.dumps(marker, ensure_ascii=False, separators=(",", ":"))
            + EVENT_MARKER_SUFFIX)


def parse_event_marker(line) -> dict:
    """解析/校验 `<!-- phy-event: {...} -->` 行。

    成功返回 marker dict；失败返回 `{error_code, error, errors}`。
    """
    if not isinstance(line, str):
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     "event marker line must be a string")
    stripped = line.strip()
    if not (stripped.startswith(EVENT_MARKER_PREFIX)
            and stripped.endswith(EVENT_MARKER_SUFFIX)):
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     "not a phy-event marker line")
    raw = stripped[len(EVENT_MARKER_PREFIX):-len(EVENT_MARKER_SUFFIX)].strip()
    try:
        obj = json.loads(raw)
    except ValueError as exc:
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     f"event marker JSON invalid: {exc}")
    if not isinstance(obj, dict):
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     "event marker must be a JSON object")
    errors: list[dict] = []
    extra = sorted(set(obj) - EVENT_MARKER_ALLOWED_FIELDS)
    if extra:
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID, "event_marker",
                           f"unknown event marker fields: {extra}"))
    schema = obj.get("schema")
    if isinstance(schema, bool) or schema != EVENT_SCHEMA_VERSION:
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.schema",
                           f"schema must be literal {EVENT_SCHEMA_VERSION}"))
    event_id = obj.get("event_id")
    m = EVENT_ID_RE.match(event_id) if isinstance(event_id, str) else None
    if m is None:
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.event_id",
                           "event_id must match evt-YYYYMMDD-<sha12>"))
    date_v = obj.get("date")
    if not _valid_date(date_v):
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.date",
                           "date must be valid YYYY-MM-DD"))
    elif m is not None and m.group(1) != date_v.replace("-", ""):
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.event_id",
                           "event_id date prefix must match marker date"))
    kind = obj.get("kind")
    if kind not in EVENT_KINDS:
        errors.append(_err(E_CONTEXT_EVENT_KIND_INVALID,
                           "event_marker.kind",
                           f"kind must be one of {list(EVENT_KINDS)}, got {kind!r}"))
    status = obj.get("status")
    if status not in EVENT_STATUSES:
        errors.append(_err(E_CONTEXT_EVENT_STATUS_INVALID,
                           "event_marker.status",
                           f"status must be one of {list(EVENT_STATUSES)}, "
                           f"got {status!r}"))
    phase = obj.get("phase")
    if phase is not None:
        if normalize_phase_number(phase) is None:
            errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                               "event_marker.phase",
                               f"invalid phase: {phase!r}"))
    plan = obj.get("plan")
    if plan is not None:
        if normalize_plan_reference(plan) is None:
            errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                               "event_marker.plan",
                               f"invalid plan: {plan!r}"))
    refs = obj.get("refs")
    if "refs" not in obj or not isinstance(refs, list):
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.refs",
                           "refs must be a JSON array"))
    else:
        for idx, ref in enumerate(refs):
            if isinstance(ref, str):
                if not ref.strip():
                    errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                                       f"event_marker.refs[{idx}]",
                                       "ref string must be non-empty"))
            elif not isinstance(ref, dict):
                errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                                   f"event_marker.refs[{idx}]",
                                   "ref must be string or object"))
    original = obj.get("original_entry_sha256")
    if original is not None and not _is_hex64(original):
        errors.append(_err(E_CONTEXT_EVENT_MARKER_INVALID,
                           "event_marker.original_entry_sha256",
                           "original_entry_sha256 must be lowercase hex sha256"))
    if errors:
        return {"error_code": errors[0]["code"], "error": errors[0]["message"],
                "errors": errors}
    return obj


def derive_event_id(date, phase, plan, kind, text, refs) -> str:
    """确定性 event_id：`evt-<YYYYMMDD>-<sha256(canonical_json(...))[:12]>`。

    模型不手填 ID；同输入确定；同日同文但 phase/plan/kind/refs/date 不同则不同。
    """
    if not _valid_date(date):
        raise ValueError(f"{E_CONTEXT_EVENT_MARKER_INVALID}: invalid date {date!r}")
    if kind not in EVENT_KINDS:
        raise ValueError(f"{E_CONTEXT_EVENT_KIND_INVALID}: invalid kind {kind!r}")
    if not isinstance(text, str):
        raise ValueError(f"{E_CONTEXT_EVENT_MARKER_INVALID}: text must be a string")
    if refs is None:
        refs = []
    if not isinstance(refs, list):
        raise ValueError(f"{E_CONTEXT_EVENT_MARKER_INVALID}: refs must be a list")
    phase_norm = normalize_phase_number(phase) if phase is not None else None
    if phase is not None and phase_norm is None:
        raise ValueError(f"{E_CONTEXT_EVENT_MARKER_INVALID}: invalid phase {phase!r}")
    plan_norm = normalize_plan_reference(plan) if plan is not None else None
    if plan is not None and plan_norm is None:
        raise ValueError(f"{E_CONTEXT_EVENT_MARKER_INVALID}: invalid plan {plan!r}")
    payload = {
        "schema": EVENT_SCHEMA_VERSION,
        "date": date,
        "phase": phase_norm,
        "plan": plan_norm,
        "kind": kind,
        "text_sha256": sha256_hex(text.encode("utf-8")),
        "refs_sha256": canonical_sha256(refs),
    }
    digest = canonical_sha256(payload)[:12]
    return f"evt-{date.replace('-', '')}-{digest}"


# ─── DISCUSSION 复合引用 ────────────────────────────────────────────────────


def check_discussion_ids(refs, *, phase_scope=None) -> dict:
    """校验一批 DISCUSSION 引用：composite 解析 + 同 phase 去重（跨 phase 同名合法）。"""
    parsed: list[dict] = []
    errors: list[dict] = []
    seen: set[tuple[str, str]] = set()
    if not isinstance(refs, (list, tuple)):
        return {"refs": parsed,
                "errors": [_err(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                                "discussion_refs", "refs must be a list")]}
    for idx, ref in enumerate(refs):
        out = parse_discussion_ref(ref, phase_scope)
        if "errors" in out or out.get("error_code"):
            for err in out.get("errors") or [{
                    "code": out.get("error_code"),
                    "path": f"discussion_refs[{idx}]",
                    "message": out.get("error", "")}]:
                errors.append({**err, "path": f"discussion_refs[{idx}]"})
            continue
        key = (out["phase"], out["discussion_id"])
        if key in seen:
            errors.append(_err(E_DISCUSSION_ID_DUPLICATE,
                               f"discussion_refs[{idx}]",
                               f"duplicate discussion id in phase {out['phase']}: "
                               f"{out['discussion_id']}"))
            continue
        seen.add(key)
        parsed.append(out)
    return {"refs": parsed, "errors": errors}


# ─── 旧条目兼容解析 / legacy 绑定与 relocation ──────────────────────────────


def parse_legacy_entry(line) -> dict:
    """旧格式 `- YYYY-MM-DD：内容` 只读兼容解析；不改写原文。"""
    if not isinstance(line, str):
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     "legacy entry must be a string", "legacy_entry")
    m = _LEGACY_ENTRY_RE.match(line)
    if not m or not _valid_date(m.group(1)):
        return _fail(E_CONTEXT_EVENT_MARKER_INVALID,
                     "not a legacy context entry `- YYYY-MM-DD：...`",
                     "legacy_entry")
    content = m.group(2).strip()
    return {"date": m.group(1), "content": content, "text": content,
            "legacy": True, "raw": line}


def legacy_content_sha256(content: str) -> str:
    if not isinstance(content, str):
        raise ValueError("legacy content must be a string")
    return sha256_hex(content.encode("utf-8"))


def _snapshot_sha(source_snapshot_sha256, snapshot_bytes, snapshot_text) -> str:
    candidates: list[tuple[str, str]] = []
    if source_snapshot_sha256 is not None:
        if not _is_hex64(source_snapshot_sha256):
            raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: "
                             "source_snapshot_sha256 must be lowercase hex sha256")
        candidates.append(("source_snapshot_sha256", source_snapshot_sha256))
    if snapshot_bytes is not None:
        if isinstance(snapshot_bytes, str):
            snapshot_bytes = snapshot_bytes.encode("utf-8")
        candidates.append(("snapshot_bytes", sha256_hex(bytes(snapshot_bytes))))
    if snapshot_text is not None:
        if not isinstance(snapshot_text, str):
            raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: "
                             "snapshot_text must be a string")
        candidates.append(("snapshot_text",
                           sha256_hex(snapshot_text.encode("utf-8"))))
    if not candidates:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: source_snapshot_sha256 "
                         "(or snapshot bytes/text) is required")
    values = {value for _, value in candidates}
    if len(values) > 1:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_AMBIGUOUS}: conflicting "
                         "source snapshot hashes supplied")
    return candidates[0][1]


def bind_legacy_entry(phase=None, plan=None, date=None,
                      ordinal_in_frozen_snapshot=None, content=None,
                      source_snapshot_sha256=None, *,
                      ordinal=None, entry_text=None,
                      snapshot_bytes=None, snapshot_text=None,
                      event_id=None, original_entry_sha256=None,
                      location=None, anchor=None) -> dict:
    """为旧 CONTEXT 条目生成不可变 legacy 绑定（纯函数，不改原文）。

    生成 `legacy_key={phase,plan,date,ordinal_in_frozen_snapshot,content_sha256}`
    + `source_snapshot_sha256` + `original_entry_sha256` + 原位置/anchor +
    `event_id`（同文本不同 ordinal 亦不串指）。
    """
    if ordinal_in_frozen_snapshot is None and ordinal is not None:
        ordinal_in_frozen_snapshot = ordinal
    if content is None and entry_text is not None:
        content = entry_text
    if content is None or not isinstance(content, str):
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: legacy content required")
    if not _valid_date(date):
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: invalid legacy date {date!r}")
    if isinstance(ordinal_in_frozen_snapshot, bool) \
            or not isinstance(ordinal_in_frozen_snapshot, int) \
            or ordinal_in_frozen_snapshot < 0:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: "
                         "ordinal_in_frozen_snapshot must be non-negative integer")
    phase_norm = normalize_phase_number(phase) if phase is not None else None
    if phase is not None and phase_norm is None:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: invalid phase {phase!r}")
    plan_norm = normalize_plan_reference(plan) if plan is not None else None
    if plan is not None and plan_norm is None:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: invalid plan {plan!r}")
    snap_sha = _snapshot_sha(source_snapshot_sha256, snapshot_bytes, snapshot_text)
    content_sha = legacy_content_sha256(content)
    if original_entry_sha256 is None:
        original_entry_sha256 = content_sha
    elif not _is_hex64(original_entry_sha256):
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: "
                         "original_entry_sha256 must be lowercase hex sha256")
    legacy_key = {
        "phase": phase_norm,
        "plan": plan_norm,
        "date": date,
        "ordinal_in_frozen_snapshot": ordinal_in_frozen_snapshot,
        "content_sha256": content_sha,
    }
    if event_id is None:
        payload = {
            "schema": EVENT_SCHEMA_VERSION,
            "legacy_key": legacy_key,
            "source_snapshot_sha256": snap_sha,
            "original_entry_sha256": original_entry_sha256,
        }
        event_id = (f"evt-{date.replace('-', '')}-"
                    f"{canonical_sha256(payload)[:12]}")
    else:
        m = EVENT_ID_RE.match(event_id) if isinstance(event_id, str) else None
        if m is None or m.group(1) != date.replace("-", ""):
            raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: invalid event_id "
                             f"{event_id!r} for date {date!r}")
    if location is None:
        original_location = {
            "phase": phase_norm,
            "plan": plan_norm,
            "ordinal_in_frozen_snapshot": ordinal_in_frozen_snapshot,
        }
    elif isinstance(location, dict):
        original_location = json.loads(canonical_json(location))
    else:
        original_location = {"ref": str(location)}
    return {
        "event_id": event_id,
        "legacy_key": legacy_key,
        "source_snapshot_sha256": snap_sha,
        "original_entry_sha256": original_entry_sha256,
        "content_sha256": content_sha,
        "original_location": original_location,
        "anchor": anchor,
        "relocation": [],
    }


def bind_legacy_entries(entries, *, snapshot_text=None, snapshot_bytes=None,
                        source_snapshot_sha256=None, phase=None, plan=None) -> dict:
    """批量绑定旧条目（按冻结快照有序 ordinal）；返回 `{bindings, source_snapshot_sha256}`。"""
    if not isinstance(entries, (list, tuple)):
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: entries must be a list")
    if snapshot_text is None and snapshot_bytes is None \
            and source_snapshot_sha256 is None:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: snapshot hash/text/bytes "
                         "required")
    bindings: list[dict] = []
    for idx, item in enumerate(entries):
        if isinstance(item, str):
            parsed = parse_legacy_entry(item)
            if "error_code" in parsed:
                raise ValueError(f"{parsed['error_code']}: {parsed['error']}")
            entry_date = parsed["date"]
            content = parsed["content"]
            entry_phase = phase
            entry_plan = plan
            location = {"line_index": idx}
            anchor = None
        elif isinstance(item, dict):
            entry_date = item.get("date")
            content = item.get("content", item.get("text"))
            entry_phase = item.get("phase", phase)
            entry_plan = item.get("plan", plan)
            location = item.get("location", {"phase": entry_phase, "plan": entry_plan,
                                             "ordinal_in_frozen_snapshot": idx})
            anchor = item.get("anchor")
        else:
            raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: invalid legacy "
                             f"entry at index {idx}")
        bindings.append(bind_legacy_entry(
            phase=entry_phase, plan=entry_plan, date=entry_date,
            ordinal_in_frozen_snapshot=idx, content=content,
            source_snapshot_sha256=source_snapshot_sha256,
            snapshot_bytes=snapshot_bytes, snapshot_text=snapshot_text,
            original_entry_sha256=(item.get("original_entry_sha256")
                                   if isinstance(item, dict) else None),
            location=location, anchor=anchor))
    snap = bindings[0]["source_snapshot_sha256"] if bindings else _snapshot_sha(
        source_snapshot_sha256, snapshot_bytes, snapshot_text)
    return {"bindings": bindings, "source_snapshot_sha256": snap}


def append_relocation(mapping, record: dict) -> list[dict]:
    """append-only relocation 映射：返回新列表（不原地改旧记录）。"""
    if mapping is None:
        base: list[dict] = []
    elif isinstance(mapping, (list, tuple)):
        base = [dict(r) for r in mapping if isinstance(r, dict)]
    else:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: relocation mapping "
                         "must be a list")
    if not isinstance(record, dict):
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: relocation record "
                         "must be an object")
    event_id = record.get("event_id")
    if not isinstance(event_id, str) or not event_id.strip():
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: relocation record "
                         "requires event_id")
    target = record.get("to_location", record.get("to", record.get("new_location")))
    if target is None:
        raise ValueError(f"{E_CONTEXT_LEGACY_MAP_MISSING}: relocation record "
                         "requires to_location/to")
    new_record = json.loads(canonical_json(record))
    new_record.setdefault("sequence", len(base) + 1)
    return [*base, new_record]


def _legacy_key_error(message: str, code: str = E_CONTEXT_LEGACY_MAP_MISSING) -> dict:
    return {"ok": False, "errors": [_err(code, "legacy_key", message)],
            "error_code": code, "error": message}


def resolve_legacy_entry(bindings, query, *, relocations=None) -> dict:
    """按 legacy_key/event_id 解析旧条目绑定（禁止按当前重排顺序猜 ordinal）。"""
    if isinstance(bindings, dict) and isinstance(bindings.get("bindings"), list):
        items = bindings["bindings"]
    elif isinstance(bindings, (list, tuple)):
        items = list(bindings)
    else:
        return _legacy_key_error("bindings must be a list")
    items = [b for b in items if isinstance(b, dict)]
    required = ("phase", "plan", "date", "ordinal_in_frozen_snapshot",
                "content_sha256")

    if isinstance(query, str):
        if EVENT_ID_RE.match(query):
            query = {"event_id": query}
        else:
            return _legacy_key_error(
                f"legacy query must be a legacy_key/event_id mapping, got {query!r}")
    if not isinstance(query, dict):
        return _legacy_key_error("legacy query must be an object")

    candidates: list[dict]
    if "event_id" in query:
        eid = query.get("event_id")
        if not isinstance(eid, str) or not eid.strip():
            return _legacy_key_error("event_id query missing/empty")
        candidates = [b for b in items if b.get("event_id") == eid]
    else:
        key = query.get("legacy_key", query)
        if not isinstance(key, dict):
            return _legacy_key_error("legacy_key must be an object")
        missing = [field for field in required
                   if field not in key or key.get(field) is None
                   and field not in ("phase", "plan")]
        if missing:
            return _legacy_key_error(
                f"legacy_key missing required fields: {missing}")
        if not _is_hex64(key.get("content_sha256")):
            return _legacy_key_error(
                "legacy_key.content_sha256 must be lowercase hex sha256")
        if not isinstance(key.get("ordinal_in_frozen_snapshot"), int) \
                or isinstance(key.get("ordinal_in_frozen_snapshot"), bool):
            return _legacy_key_error(
                "legacy_key.ordinal_in_frozen_snapshot must be integer")
        candidates = [
            b for b in items
            if isinstance(b.get("legacy_key"), dict)
            and all(b["legacy_key"].get(field) == key.get(field)
                    for field in required)
        ]
    if not candidates:
        return _legacy_key_error(
            "no legacy binding matches query (missing mapping; fail-closed)")
    if len(candidates) > 1:
        return _legacy_key_error(
            "ambiguous legacy binding: multiple bindings match query",
            E_CONTEXT_LEGACY_MAP_AMBIGUOUS)
    binding = candidates[0]
    event_id = binding.get("event_id")

    relocation_records: list[dict] = []
    if isinstance(relocations, dict) and isinstance(relocations.get("relocations"), list):
        relocation_records.extend(relocations["relocations"])
    elif isinstance(relocations, (list, tuple)):
        relocation_records.extend(relocations)
    elif isinstance(bindings, dict) and isinstance(bindings.get("relocations"), list):
        relocation_records.extend(bindings["relocations"])
    if isinstance(binding.get("relocation"), list):
        relocation_records.extend(binding["relocation"])
    relevant = [r for r in relocation_records
                if isinstance(r, dict) and r.get("event_id") == event_id]
    relevant.sort(key=lambda r: r.get("sequence", 0))

    current_location = binding.get("original_location")
    current_anchor = binding.get("anchor")
    applied: list[dict] = []
    for rec in relevant:
        source = rec.get("from_location", rec.get("from", rec.get("original_location")))
        if source is not None and canonical_json(source) != canonical_json(current_location):
            return _legacy_key_error(
                "ambiguous relocation chain: from_location does not match current "
                "location", E_CONTEXT_LEGACY_MAP_AMBIGUOUS)
        target = rec.get("to_location", rec.get("to", rec.get("new_location")))
        if target is None:
            return _legacy_key_error(
                "relocation record missing target",
                E_CONTEXT_LEGACY_MAP_AMBIGUOUS)
        current_location = target
        if "anchor" in rec:
            current_anchor = rec.get("anchor")
        elif "to_anchor" in rec:
            current_anchor = rec.get("to_anchor")
        applied.append(rec)
    return {
        "ok": True,
        "event_id": event_id,
        "legacy_key": binding.get("legacy_key"),
        "source_snapshot_sha256": binding.get("source_snapshot_sha256"),
        "original_entry_sha256": binding.get("original_entry_sha256"),
        "content_sha256": binding.get("content_sha256"),
        "binding": binding,
        "current_location": current_location,
        "anchor": current_anchor,
        "relocations": applied,
    }


# ─── S4.3 压缩/摘要/历史计划纯契约（Part6 共享契约纯常量/校验/哈希） ───────

HISTORY_PACKAGE_TYPE = "history"
HISTORY_PACKAGE_RE = re.compile(r"^history/\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*$")
HISTORY_PLAN_TYPES = ("history_apply", "history_restore", "history_resummarize")
HISTORY_PLAN_OP_MAP = {
    "migrate": "history_apply",
    "compress": "history_apply",
    "restore": "history_restore",
    "resummarize": "history_resummarize",
}
HISTORY_KIND_ENUM = ("state_history", "context_date_range", "phase_summary")
HISTORY_PLAN_ENVELOPE_FIELDS = (
    "schema_version", "plan_type", "package_type", "tx_kind", "plan_sha256",
    "base", "preflight", "target_package", "items", "target_bytes",
    "summary_plan", "history_plan_payload",
)
HISTORY_PLAN_PAYLOAD_MIN_KEYS = (
    "schema_version", "history_kind", "policy_version", "selection", "summary",
)
ARCHIVE_LOG_REQUIRED_FIELDS = (
    "seq", "prev_event_sha256", "event_sha256", "ts", "event_type",
    "tx_kind", "tx_id", "plan_sha256", "approval", "package",
    "package_type", "manifest_core_sha256", "manifest_file_sha256",
    "active_expected_sha256", "base_log_seq", "base_log_head_sha256",
    "phase", "verification_status", "unaccepted_archive", "items_summary",
    "original_paths", "state",
)
ARCHIVE_LOG_OPTIONAL_FIELDS = (
    "resummarize_overlay", "old_summary_sha256", "summary_sha256",
    "quarantine_path", "repair_prefix_seq", "repair_prefix_event_sha256",
)
ARCHIVE_EVENT_TYPES = (
    "archive_apply", "archive_restore", "archive_resummarize",
    "records_apply", "records_restore",
    "history_apply", "history_restore", "history_resummarize",
    "archive_recover", "archive_log_repair",
)
ARCHIVE_EVENT_STATE_MAP = {
    "archive_apply": ("committed",),
    "archive_restore": ("restored",),
    "archive_resummarize": ("resummarized",),
    "records_apply": ("committed",),
    "records_restore": ("restored",),
    "history_apply": ("committed",),
    "history_restore": ("restored",),
    "history_resummarize": ("resummarized",),
    "archive_recover": ("quarantined", "committed"),
    "archive_log_repair": ("repaired",),
}
ARCHIVE_MARKER_PREFIX = "<!-- phy-archive: "
ARCHIVE_MARKER_SUFFIX = " -->"
ARCHIVE_MARKER_SCHEMA = "physgo-archive-summary-v1"
ARCHIVE_MARKER_REQUIRED_FIELDS = (
    "schema", "package", "manifest_sha256", "original_sha256",
    "summary_sha256", "archived_at", "verification_status",
)
ARCHIVE_REF_REQUIRED_FIELDS = (
    "schema_version", "package", "package_type", "manifest_sha256",
    "archived_at", "verification_status",
)
ARCHIVE_REF_OPTIONAL_FIELDS = (
    "original_sha256", "unaccepted_archive", "entry_id",
    "original_entry_sha256", "archive_path",
)
_FORBIDDEN_PLAN_KEY_PARTS = (
    "compression", "compressed", "stored_sha256", "gzip", "zstd",
    "decompress", "zipfile", "tarfile", "archive-store",
)
E_ARCHIVE_PLAN_INVALID = "E_ARCHIVE_PLAN_INVALID"
E_ARCHIVE_EVENT_FAMILY = "E_ARCHIVE_EVENT_FAMILY"


def compute_plan_sha256(plan: dict) -> str:
    body = {k: v for k, v in plan.items() if k != "plan_sha256"}
    return canonical_sha256(body)


def compute_event_sha256(event: dict) -> str:
    body = {k: v for k, v in event.items() if k != "event_sha256"}
    return canonical_sha256(body)


def history_plan_type_for_op(op: str) -> str | None:
    return HISTORY_PLAN_OP_MAP.get(op)


def summary_sha256_no_ring(body_bytes, marker) -> str:
    """Part6 冻结无环摘要 hash 公式（body 去 marker 行、marker 去自身字段）。"""
    if isinstance(body_bytes, str):
        body_bytes = body_bytes.encode("utf-8")
    if not isinstance(body_bytes, (bytes, bytearray)):
        raise TypeError("body_bytes must be bytes or str")
    if not isinstance(marker, dict):
        raise TypeError("marker must be an object")
    marker_minus_self = {k: v for k, v in marker.items()
                         if k != "summary_sha256"}
    payload = {
        "schema": ARCHIVE_MARKER_SCHEMA,
        "body_sha256": sha256_hex(bytes(body_bytes)),
        "body_bytes": len(body_bytes),
        "marker": marker_minus_self,
    }
    return canonical_sha256(payload)


def render_archive_marker(marker: dict) -> str:
    if not isinstance(marker, dict):
        raise TypeError("marker must be an object")
    return (ARCHIVE_MARKER_PREFIX + canonical_json(marker)
            + ARCHIVE_MARKER_SUFFIX)


def parse_archive_marker(text) -> dict:
    """解析单个 `<!-- phy-archive: {...} -->` marker 行（返回 body bytes）。"""
    if isinstance(text, bytes):
        raw = text
    elif isinstance(text, str):
        raw = text.encode("utf-8")
    else:
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": "marker input must be bytes or str"}]}
    lines = raw.splitlines(keepends=True)
    found = []
    for idx, line in enumerate(lines):
        s = line.decode("utf-8", errors="replace").strip()
        if s.startswith(ARCHIVE_MARKER_PREFIX):
            found.append((idx, line, s))
    if not found:
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": "no archive marker line found"}]}
    if len(found) > 1:
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": "multiple archive marker lines found"}]}
    idx, line_bytes, s = found[0]
    if not s.endswith(ARCHIVE_MARKER_SUFFIX):
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": "malformed archive marker line"}]}
    payload = s[len(ARCHIVE_MARKER_PREFIX):-len(ARCHIVE_MARKER_SUFFIX)].strip()
    try:
        marker = json.loads(payload)
    except ValueError as exc:
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": f"archive marker JSON invalid: {exc}"}]}
    if not isinstance(marker, dict):
        return {"ok": False, "errors": [{
            "error_code": E_ARCHIVE_PLAN_INVALID,
            "error": "archive marker JSON must be object"}]}
    body_bytes = b"".join(lines[:idx] + lines[idx + 1:])
    return {"ok": True, "marker": marker, "body_bytes": body_bytes,
            "marker_line": idx + 1, "marker_line_bytes": line_bytes}


def build_archive_marker(*, package: str, manifest_sha256: str,
                         original_sha256: str, archived_at: str,
                         verification_status: str,
                         body_bytes: bytes) -> dict:
    if isinstance(body_bytes, str):
        body_bytes = body_bytes.encode("utf-8")
    marker = {
        "schema": 1,
        "package": package,
        "manifest_sha256": manifest_sha256,
        "original_sha256": original_sha256,
        "archived_at": archived_at,
        "verification_status": verification_status,
    }
    marker["summary_sha256"] = summary_sha256_no_ring(body_bytes, marker)
    return marker


def validate_archive_marker(marker, body_bytes=None) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_PLAN_INVALID
    if not isinstance(marker, dict):
        return [{"error_code": code, "error": "marker must be an object"}]
    for key in marker:
        if any(part in str(key).lower() for part in _FORBIDDEN_PLAN_KEY_PARTS):
            errors.append({"error_code": code,
                           "error": f"forbidden marker field: {key}"})
    missing = [f for f in ARCHIVE_MARKER_REQUIRED_FIELDS if f not in marker]
    unknown = [f for f in marker if f not in ARCHIVE_MARKER_REQUIRED_FIELDS
               and f not in ("summary_sha256",)]
    if missing:
        errors.append({"error_code": code,
                       "error": f"marker missing fields: {sorted(missing)}"})
    if unknown:
        errors.append({"error_code": code,
                       "error": f"marker unknown fields: {sorted(unknown)}"})
    if marker.get("schema") != 1 or isinstance(marker.get("schema"), bool):
        errors.append({"error_code": code, "error": "marker.schema must be 1"})
    pkg = marker.get("package")
    if not isinstance(pkg, str) or not HISTORY_PACKAGE_RE.match(pkg):
        errors.append({"error_code": code,
                       "error": "marker.package must match history/<date>-<slug>"})
    for field in ("manifest_sha256", "original_sha256", "summary_sha256"):
        if not _is_hex64(marker.get(field)):
            errors.append({"error_code": code,
                           "error": f"marker.{field} must be lowercase hex sha256"})
    if marker.get("verification_status") not in ("verified", "unverified"):
        errors.append({"error_code": code,
                       "error": "marker.verification_status invalid"})
    if not isinstance(marker.get("archived_at"), str) \
            or not marker.get("archived_at").strip():
        errors.append({"error_code": code,
                       "error": "marker.archived_at must be non-empty string"})
    if body_bytes is not None and not errors:
        try:
            expected = summary_sha256_no_ring(body_bytes, marker)
        except Exception as exc:  # noqa: BLE001
            errors.append({"error_code": code,
                           "error": f"summary hash input invalid: {exc}"})
        else:
            if marker.get("summary_sha256") != expected:
                errors.append({"error_code": code,
                               "error": "marker.summary_sha256 mismatch"})
    return errors


def _scan_forbidden_plan_keys(obj, path: str = "") -> list[dict]:
    errors: list[dict] = []
    if isinstance(obj, dict):
        for key, value in obj.items():
            low = str(key).lower()
            if any(part in low for part in _FORBIDDEN_PLAN_KEY_PARTS):
                errors.append({
                    "error_code": E_ARCHIVE_PLAN_INVALID,
                    "error": f"forbidden compression/second-root field: {path}{key}",
                    "locator": f"{path}{key}",
                })
            errors.extend(_scan_forbidden_plan_keys(value, f"{path}{key}/"))
    elif isinstance(obj, list):
        for idx, value in enumerate(obj):
            errors.extend(_scan_forbidden_plan_keys(value, f"{path}{idx}/"))
    return errors


def validate_history_plan_payload(payload) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_PLAN_INVALID
    if not isinstance(payload, dict):
        return [{"error_code": code,
                 "error": "history_plan_payload must be an object"}]
    missing = [k for k in HISTORY_PLAN_PAYLOAD_MIN_KEYS if k not in payload]
    if missing:
        errors.append({"error_code": code,
                       "error": f"history_plan_payload missing keys: {missing}"})
    if payload.get("history_kind") not in HISTORY_KIND_ENUM:
        errors.append({"error_code": code,
                       "error": "history_kind must be one of "
                                f"{list(HISTORY_KIND_ENUM)}"})
    if payload.get("schema_version") != 1 \
            or isinstance(payload.get("schema_version"), bool):
        errors.append({"error_code": code,
                       "error": "history_plan_payload.schema_version must be 1"})
    if not isinstance(payload.get("policy_version"), str) \
            or not payload.get("policy_version").strip():
        errors.append({"error_code": code,
                       "error": "policy_version must be non-empty string"})
    errors.extend(_scan_forbidden_plan_keys(payload, "history_plan_payload/"))
    return errors


def validate_history_plan_envelope(plan) -> list[dict]:
    """纯结构校验历史 plan envelope（Part6 共享契约，不触碰 Part6 执行器）。"""
    errors: list[dict] = []
    code = E_ARCHIVE_PLAN_INVALID
    if not isinstance(plan, dict):
        return [{"error_code": code, "error": "plan must be an object"}]
    missing = [f for f in HISTORY_PLAN_ENVELOPE_FIELDS if f not in plan]
    if missing:
        errors.append({"error_code": code,
                       "error": f"plan missing fields: {missing}"})
    errors.extend(_scan_forbidden_plan_keys(plan, "plan/"))
    if plan.get("schema_version") != 1 \
            or isinstance(plan.get("schema_version"), bool):
        errors.append({"error_code": code, "error": "plan.schema_version must be 1"})
    package_type = plan.get("package_type")
    plan_type = plan.get("plan_type")
    tx_kind = plan.get("tx_kind")
    if package_type != "history":
        errors.append({"error_code": code,
                       "error": "plan.package_type must be history"})
    if plan_type not in HISTORY_PLAN_TYPES:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "plan.plan_type must be history_apply|"
                                "history_restore|history_resummarize"})
    if tx_kind not in HISTORY_PLAN_TYPES:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "plan.tx_kind must be history_*"})
    elif tx_kind != plan_type:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "plan.tx_kind must equal plan.plan_type"})
    plan_sha = plan.get("plan_sha256")
    if not _is_hex64(plan_sha):
        errors.append({"error_code": code,
                       "error": "plan.plan_sha256 must be lowercase hex sha256"})
    else:
        try:
            expected = compute_plan_sha256(plan)
        except (TypeError, ValueError) as exc:
            errors.append({"error_code": code,
                           "error": f"plan hash failed: {exc}"})
        else:
            if expected != plan_sha:
                errors.append({"error_code": code,
                               "error": "plan.plan_sha256 mismatch plan body"})
    target = plan.get("target_package")
    if not isinstance(target, str) or not HISTORY_PACKAGE_RE.match(target):
        errors.append({"error_code": code,
                       "error": "plan.target_package must match "
                                "history/<YYYY-MM-DD>-<slug>"})
    for field in ("base", "preflight"):
        if not isinstance(plan.get(field), dict):
            errors.append({"error_code": code,
                           "error": f"plan.{field} must be an object"})
    items = plan.get("items")
    if not isinstance(items, list):
        errors.append({"error_code": code, "error": "plan.items must be a list"})
    target_bytes = plan.get("target_bytes")
    if not isinstance(target_bytes, list):
        errors.append({"error_code": code,
                       "error": "plan.target_bytes must be a list"})
    else:
        for idx, entry in enumerate(target_bytes):
            if not isinstance(entry, dict):
                errors.append({"error_code": code,
                               "error": f"target_bytes[{idx}] must be object"})
                continue
            if not isinstance(entry.get("path"), str) \
                    or not entry.get("path").strip():
                errors.append({"error_code": code,
                               "error": f"target_bytes[{idx}].path required"})
            if "sha256" in entry and not _is_hex64(entry.get("sha256")):
                errors.append({"error_code": code,
                               "error": f"target_bytes[{idx}].sha256 invalid"})
    if "summary_plan" in plan and plan.get("summary_plan") is not None \
            and not isinstance(plan.get("summary_plan"), dict):
        errors.append({"error_code": code,
                       "error": "plan.summary_plan must be object or null"})
    payload = plan.get("history_plan_payload")
    errors.extend(validate_history_plan_payload(payload))
    return errors


# ─── S7.1/S7.2：legacy_migrations 载体 + ARCHIVE-LOG event 纯契约校验 ──────

LEGACY_MIGRATIONS_SCHEMA_VERSION = 1
E_LEGACY_MIGRATION_UNAPPROVED = "E_LEGACY_MIGRATION_UNAPPROVED"
E_ARCHIVE_LOG_INVALID = "E_ARCHIVE_LOG_INVALID"
EVENT_TYPE_TO_PACKAGE_TYPE = {
    "archive_apply": "phase",
    "archive_restore": "phase",
    "archive_resummarize": "phase",
    "records_apply": "records",
    "records_restore": "records",
    "history_apply": "history",
    "history_restore": "history",
    "history_resummarize": "history",
    "archive_recover": None,
    "archive_log_repair": None,
}


def validate_legacy_migrations_carrier(carrier) -> list[dict]:
    from .state_v2_schema import validate_legacy_migrations
    return validate_legacy_migrations(carrier)


def validate_log_event(event) -> list[dict]:
    """Pure validation of one ARCHIVE-LOG event (22 required + 6 optional)."""
    errors: list[dict] = []
    code = E_ARCHIVE_LOG_INVALID
    if not isinstance(event, dict):
        return [{"error_code": code, "error": "event must be an object"}]
    missing = [f for f in ARCHIVE_LOG_REQUIRED_FIELDS if f not in event]
    if missing:
        errors.append({"error_code": code,
                       "error": f"event missing fields: {missing}"})
    extra = sorted(set(event) - set(ARCHIVE_LOG_REQUIRED_FIELDS)
                   - set(ARCHIVE_LOG_OPTIONAL_FIELDS))
    if extra:
        errors.append({"error_code": code,
                       "error": f"event unknown fields: {extra}"})
    for key in extra:
        if any(part in str(key).lower() for part in _FORBIDDEN_PLAN_KEY_PARTS):
            errors.append({"error_code": code,
                           "error": f"forbidden compression field: {key}"})
    event_type = event.get("event_type")
    tx_kind = event.get("tx_kind")
    package_type = event.get("package_type")
    if event_type not in ARCHIVE_EVENT_TYPES:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": f"unknown event_type: {event_type!r}"})
    if tx_kind != event_type:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "tx_kind must equal event_type"})
    expected_pkg = EVENT_TYPE_TO_PACKAGE_TYPE.get(event_type)
    if expected_pkg is not None and package_type != expected_pkg:
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": f"event_type {event_type} requires "
                                f"package_type {expected_pkg!r}"})
    if expected_pkg is None and package_type not in (
            None, "phase", "records", "history"):
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "standalone event package_type invalid"})
    allowed_states = ARCHIVE_EVENT_STATE_MAP.get(event_type, ())
    if event.get("state") not in allowed_states:
        errors.append({"error_code": code,
                       "error": f"state {event.get('state')!r} invalid for "
                                f"{event_type} (allowed {list(allowed_states)})"})
    seq = event.get("seq")
    if type(seq) is not int or seq < 1:
        errors.append({"error_code": code, "error": "seq must be int >= 1"})
    if seq == 1 and event.get("prev_event_sha256") is not None:
        errors.append({"error_code": code,
                       "error": "seq=1 prev_event_sha256 must be null"})
    if isinstance(seq, int) and seq > 1 \
            and not _is_hex64(event.get("prev_event_sha256")):
        errors.append({"error_code": code,
                       "error": "seq>1 prev_event_sha256 must be hex sha256"})
    if not _is_hex64(event.get("event_sha256")):
        errors.append({"error_code": code,
                       "error": "event_sha256 must be hex sha256"})
    else:
        try:
            expected_sha = compute_event_sha256(event)
        except (TypeError, ValueError) as exc:
            errors.append({"error_code": code,
                           "error": f"event hash failed: {exc}"})
        else:
            if event.get("event_sha256") != expected_sha:
                errors.append({"error_code": code,
                               "error": "event_sha256 mismatch event body"})
    for key in ("manifest_core_sha256", "manifest_file_sha256",
                "active_expected_sha256"):
        if not _is_hex64(event.get(key)):
            errors.append({"error_code": code,
                           "error": f"{key} must be hex sha256"})
    if not _is_hex64(event.get("plan_sha256")):
        errors.append({"error_code": code,
                       "error": "plan_sha256 must be hex sha256"})
    pkg = event.get("package")
    if not isinstance(pkg, str) or not pkg:
        errors.append({"error_code": code,
                       "error": "package must be non-empty string"})
    if expected_pkg == "history" and isinstance(pkg, str):
        if not HISTORY_PACKAGE_RE.match(pkg):
            errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                           "error": "history package must match history/..."})
    if isinstance(event_type, str) and event_type.startswith("history_"):
        if event.get("unaccepted_archive") is not False:
            errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                           "error": "history event unaccepted_archive must be false"})
        if event.get("verification_status") not in ("verified", "unverified"):
            errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                           "error": "history verification_status must be "
                                    "verified|unverified"})
        phase = event.get("phase")
        if phase is not None:
            norm_phase = normalize_phase_number(phase)
            if norm_phase is None or (isinstance(phase, str)
                                      and phase != norm_phase):
                errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                               "error": "history phase must be null or "
                                        "normalized NN"})
    if not isinstance(event.get("base_log_seq"), int) \
            or isinstance(event.get("base_log_seq"), bool) \
            or event.get("base_log_seq") < 0:
        errors.append({"error_code": code,
                       "error": "base_log_seq must be non-negative int"})
    if event.get("base_log_seq") == 0 \
            and event.get("base_log_head_sha256") is not None:
        errors.append({"error_code": code,
                       "error": "base_log_seq=0 base_log_head_sha256 must be null"})
    if isinstance(event.get("base_log_seq"), int) \
            and event.get("base_log_seq") > 0 \
            and not _is_hex64(event.get("base_log_head_sha256")):
        errors.append({"error_code": code,
                       "error": "base_log_head_sha256 must be hex sha256"})
    if event.get("base_log_seq") != (seq - 1 if isinstance(seq, int) and seq >= 1
                                     else None):
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "base_log_seq must equal seq-1"})
    if event.get("base_log_head_sha256") != event.get("prev_event_sha256"):
        errors.append({"error_code": E_ARCHIVE_EVENT_FAMILY,
                       "error": "base_log_head_sha256 must equal prev_event_sha256"})
    return errors


def validate_log_sequence(events) -> list[dict]:
    errors: list[dict] = []
    if not isinstance(events, list):
        return [{"error_code": E_ARCHIVE_LOG_INVALID,
                 "error": "events must be a list"}]
    prev = None
    for idx, event in enumerate(events):
        errs = validate_log_event(event)
        errors.extend(errs)
        if isinstance(event, dict):
            expected_seq = idx + 1
            if event.get("seq") != expected_seq:
                errors.append({"error_code": E_ARCHIVE_LOG_INVALID,
                               "error": f"seq must start at 1 and increase by 1 "
                                        f"(expected {expected_seq})"})
            if event.get("prev_event_sha256") != prev:
                errors.append({"error_code": E_ARCHIVE_LOG_INVALID,
                               "error": "prev_event_sha256 does not match prior "
                                        "committed event_sha256"})
            prev = event.get("event_sha256")
    return errors
