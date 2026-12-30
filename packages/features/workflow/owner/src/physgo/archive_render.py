"""archive_render — Part 6 W2a phase model A, stubs and state entry rules.

Implements the phase archive model from `part6-archive.md` / frozen contract:

    - collect_phase_sources / validate_phase_eligibility / validate_close_chain /
      build_phase_index / build_phase_manifest_core
    - select_state_entries / assign_archive_entry_id /
      render_archived_state_entry / build_archived_phases_entry
    - render_phase_meta_stub / render_compact_status /
      render_plan_stub / render_context_stub / render_summary_stub

All rendering is deterministic and uncompressed (content summarization only);
no physical byte packing, no automatic migration of old projects.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from . import archive_contract
from . import project_context as pc
from . import status_ops

STATE_LIST_NAMES = (
    "decisions",
    "intermediate_results",
    "open_questions",
    "pending_todos",
)
AUTO_LISTS = ("decisions", "intermediate_results")


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _err(error_code: str, message: str, locators: list[str] | None = None) -> dict:
    locs = list(locators or [])
    return {
        "error_code": error_code,
        "error": message,
        "locator": locs[0] if locs else None,
        "locators": locs,
    }


def _err_result(error_code: str, message: str,
                locators: list[str] | None = None, **extra: Any) -> dict:
    result = {
        "ok": False,
        "error_code": error_code,
        "error": error_code,
        "message": message,
        "detail": message,
        "locators": list(locators or []),
        "errors": [_err(error_code, message, locators)],
    }
    result.update(extra)
    return result


def _norm_phase(phase: Any) -> str | None:
    if phase is None:
        return None
    raw = str(phase).strip()
    if not raw:
        return None
    try:
        return f"{int(raw):02d}"
    except ValueError:
        try:
            return pc.phase_normalize(raw)
        except Exception:  # noqa: BLE001
            return None


def _phase_attr_matches(value: Any, target: str) -> bool:
    if value is None:
        return False
    norm = _norm_phase(value)
    return norm is not None and norm == target


def assign_archive_entry_id(list_name: str, index: int,
                            original_entry: Any) -> str:
    """Deterministic additive entry_id for a selected archived state entry."""
    if not isinstance(list_name, str) or not list_name:
        raise ValueError("list_name must be a nonempty string")
    if not isinstance(index, int) or isinstance(index, bool) or index < 0:
        raise ValueError("index must be a non-negative integer")
    payload = {
        "list": list_name,
        "index": index,
        "entry": original_entry,
    }
    return "e-" + archive_contract.sha256_canonical(payload)[:16]


def _entry_existing_entry_id(entry: Any) -> str | None:
    if isinstance(entry, Mapping):
        value = entry.get("entry_id")
        if isinstance(value, str) and value.strip():
            return value
    return None


def _entry_existing_result_id(entry: Any) -> str | None:
    if isinstance(entry, Mapping):
        value = entry.get("id")
        if isinstance(value, str) and value.strip():
            return value
    return None


def select_state_entries(state: Any, phase: Any, selected: Any = None,
                         policy: Any = None) -> dict:
    """Select explicit-phase or user-selected state entries (N15 rules).

    - decisions / intermediate_results auto-select only entries whose explicit
      ``phase`` normalizes to target phase (no plan auto-attribution);
    - open_questions / pending_todos are never auto-selected;
    - unselected / unassigned / project-level / legacy entries are preserved;
    - existing result ids / entry_ids are retained; duplicate ids fail closed;
    - missing intermediate_results.id fails closed unless explicitly selected
      (then deterministic additive entry_id is assigned);
    - missing decisions entry_id gets deterministic entry_id;
    - deterministic entry_id = e-<sha256(canonical_json({list,index,entry}))[:16]>.
    """
    errors: list[dict] = []
    target = _norm_phase(phase)
    if target is None:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            f"invalid phase: {phase!r}")
    if not isinstance(state, Mapping):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID, "state must be an object")
    policy_obj = policy if isinstance(policy, Mapping) else {}
    auto_decisions = policy_obj.get("auto_decisions", True)
    auto_results = policy_obj.get("auto_results", True)
    explicit: dict[str, set[int]] = {name: set() for name in STATE_LIST_NAMES}
    selector_expectations: dict[tuple[str, int], dict] = {}

    def _add_selector(item: Any) -> None:
        if isinstance(item, Mapping):
            list_name = item.get("list")
            index = item.get("original_index", item.get("index"))
            if list_name not in STATE_LIST_NAMES:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"invalid selection list: {list_name!r}"))
                return
            if not isinstance(index, int) or isinstance(index, bool) or index < 0:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "selection original_index must be non-negative integer",
                    [str(list_name)]))
                return
            explicit[list_name].add(index)
            selector_expectations[(list_name, index)] = {
                "original_entry_sha256": item.get("original_entry_sha256"),
                "entry_id": item.get("entry_id"),
            }
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            list_name, index = item
            if list_name not in STATE_LIST_NAMES or not isinstance(index, int):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "invalid selection tuple"))
                return
            explicit[list_name].add(index)
        else:
            errors.append(_err(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "selection entries must be objects or (list,index)"))

    if selected is not None:
        if isinstance(selected, Mapping):
            for list_name, indexes in selected.items():
                if list_name not in STATE_LIST_NAMES:
                    errors.append(_err(
                        archive_contract.E_ARCHIVE_PLAN_INVALID,
                        f"invalid selection list: {list_name!r}"))
                    continue
                if not isinstance(indexes, (list, tuple)):
                    indexes = [indexes]
                for index in indexes:
                    if isinstance(index, Mapping):
                        item = dict(index)
                        item.setdefault("list", list_name)
                        _add_selector(item)
                    else:
                        _add_selector({"list": list_name, "original_index": index})
        elif isinstance(selected, (list, tuple)):
            for item in selected:
                _add_selector(item)
        else:
            errors.append(_err(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "selected must be a list, tuple, or mapping"))
    if errors:
        return _err_result(errors[0]["error_code"], errors[0]["error"],
                           errors[0].get("locators") or [], errors=errors)

    selected_out: dict[str, list[dict]] = {}
    kept_out: dict[str, list[Any]] = {}
    archived_entry_ids: dict[str, list[str]] = {}
    for list_name in STATE_LIST_NAMES:
        records = state.get(list_name)
        if records is None:
            kept_out[list_name] = []
            selected_out[list_name] = []
            archived_entry_ids[list_name] = []
            continue
        if not isinstance(records, list):
            errors.append(_err(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                f"state.{list_name} must be a list", [list_name]))
            continue
        list_explicit = explicit.get(list_name, set())
        for index in sorted(list_explicit):
            if index >= len(records):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"selection original_index out of range: {list_name}[{index}]",
                    [f"{list_name}[{index}]"]))
        if errors:
            continue
        # Collect existing identifiers and detect duplicates/conflicts.
        existing_entry_ids: dict[str, int] = {}
        existing_result_ids: dict[str, int] = {}
        for index, entry in enumerate(records):
            eid = _entry_existing_entry_id(entry)
            if eid is not None:
                if eid in existing_entry_ids:
                    errors.append(_err(
                        archive_contract.E_ARCHIVE_PLAN_INVALID,
                        f"duplicate existing entry_id: {eid!r}",
                        [f"{list_name}[{index}]"]))
                existing_entry_ids[eid] = index
            if list_name == "intermediate_results":
                rid = _entry_existing_result_id(entry)
                if rid is not None:
                    if rid in existing_result_ids:
                        errors.append(_err(
                            archive_contract.E_ARCHIVE_PLAN_INVALID,
                            f"duplicate existing result id: {rid!r}",
                            [f"{list_name}[{index}]"]))
                    existing_result_ids[rid] = index
        if errors:
            continue
        auto_enabled = (
            (list_name == "decisions" and auto_decisions)
            or (list_name == "intermediate_results" and auto_results)
        )
        used_ids: set[str] = set(existing_entry_ids)
        used_ids.update(existing_result_ids)
        selected_entries: list[dict] = []
        kept_entries: list[Any] = []
        for index, entry in enumerate(records):
            explicit_selected = index in list_explicit
            auto_selected = bool(
                auto_enabled and isinstance(entry, Mapping)
                and _phase_attr_matches(entry.get("phase"), target)
            )
            if not explicit_selected and not auto_selected:
                kept_entries.append(copy.deepcopy(entry))
                continue
            if not isinstance(entry, Mapping):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"{list_name}[{index}] must be object to archive",
                    [f"{list_name}[{index}]"]))
                continue
            original_sha = archive_contract.sha256_canonical(entry)
            expectation = selector_expectations.get((list_name, index), {})
            exp_sha = expectation.get("original_entry_sha256")
            if exp_sha is not None and exp_sha != original_sha:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "selected original_entry_sha256 mismatch",
                    [f"{list_name}[{index}]"]))
                continue
            existing_entry_id = _entry_existing_entry_id(entry)
            existing_result_id = _entry_existing_result_id(entry)
            assigned_entry_id = False
            entry_id = existing_entry_id
            if list_name == "intermediate_results":
                if existing_result_id is None:
                    if not explicit_selected:
                        errors.append(_err(
                            archive_contract.E_ARCHIVE_PLAN_INVALID,
                            "intermediate_results entry missing id requires "
                            "explicit user selection",
                            [f"{list_name}[{index}]"]))
                        continue
                    if entry_id is None:
                        entry_id = assign_archive_entry_id(
                            list_name, index, entry)
                        assigned_entry_id = True
                else:
                    if entry_id is None:
                        entry_id = assign_archive_entry_id(
                            list_name, index, entry)
                        assigned_entry_id = True
            else:
                if entry_id is None:
                    entry_id = assign_archive_entry_id(list_name, index, entry)
                    assigned_entry_id = True
            if entry_id in used_ids and entry_id not in (
                    existing_entry_id, existing_result_id):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"entry_id collision: {entry_id!r}",
                    [f"{list_name}[{index}]"]))
                continue
            expected_eid = expectation.get("entry_id")
            if expected_eid is not None and expected_eid != entry_id:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "selected entry_id mismatch",
                    [f"{list_name}[{index}]"]))
                continue
            used_ids.add(entry_id)
            if existing_result_id is not None:
                used_ids.add(existing_result_id)
            selected_entries.append({
                "list": list_name,
                "original_index": index,
                "entry": copy.deepcopy(dict(entry)),
                "entry_id": entry_id,
                "original_entry_sha256": original_sha,
                "assigned_entry_id": assigned_entry_id,
                "explicit_selected": explicit_selected,
                "auto_selected": auto_selected,
                "existing_result_id": existing_result_id,
            })
        selected_out[list_name] = selected_entries
        kept_out[list_name] = kept_entries
        archived_entry_ids[list_name] = [
            item["entry_id"] for item in selected_entries]
    if errors:
        return _err_result(errors[0]["error_code"], errors[0]["error"],
                           errors[0].get("locators") or [], errors=errors)
    return {
        "ok": True,
        "phase": target,
        "selected": selected_out,
        "kept": kept_out,
        "archived_entry_ids": archived_entry_ids,
        "errors": [],
    }


def _copy_archive_ref(archive_ref: Any) -> dict:
    errors = archive_contract.validate_archive_ref(archive_ref)
    if errors:
        raise ValueError(f"invalid archive_ref: {errors[0].get('error')}")
    return copy.deepcopy(dict(archive_ref))


def render_archived_state_entry(list_name: str, entry: Any, *,
                                archive_ref: Mapping[str, Any],
                                summary: str | None = None,
                                entry_id: str | None = None,
                                original_entry_sha256: str | None = None,
                                original_index: int | None = None) -> dict:
    """Render one compact archived state entry (details folded to package)."""
    if list_name not in STATE_LIST_NAMES:
        raise ValueError(f"unsupported state list: {list_name!r}")
    if not isinstance(entry, Mapping):
        raise ValueError("entry must be an object")
    ref = _copy_archive_ref(archive_ref)
    orig_sha = original_entry_sha256 or archive_contract.sha256_canonical(entry)
    eid = entry_id or entry.get("entry_id")
    if not isinstance(eid, str) or not eid:
        if isinstance(original_index, int):
            eid = assign_archive_entry_id(list_name, original_index, dict(entry))
        else:
            eid = entry.get("id") or ""
    base: dict[str, Any] = {
        "archived": True,
        "archive_ref": ref,
    }
    if eid:
        base["entry_id"] = eid
    if entry.get("phase") is not None:
        base["phase"] = _norm_phase(entry.get("phase")) or entry.get("phase")
    base["original_entry_sha256"] = orig_sha
    if list_name == "decisions":
        text = summary if summary is not None else (
            entry.get("summary") if isinstance(entry.get("summary"), str)
            else "")
        base["summary"] = text
        return base
    if list_name == "intermediate_results":
        if isinstance(entry.get("id"), str) and entry.get("id"):
            base["id"] = entry["id"]
        if summary is not None:
            base["description"] = summary
        elif isinstance(entry.get("summary"), str):
            base["description"] = entry["summary"]
        elif isinstance(entry.get("description"), str):
            base["description"] = entry["description"]
        else:
            base["description"] = ""
        return base
    # open_questions / pending_todos (explicit selection only)
    text = summary
    if text is None:
        if isinstance(entry, str):
            text = entry
        else:
            for key in ("text", "question", "summary", "todo"):
                if isinstance(entry.get(key), str):
                    text = entry[key]
                    break
    base["summary"] = text if isinstance(text, str) else ""
    if isinstance(entry, Mapping) and isinstance(entry.get("text"), str):
        base["text"] = entry["text"]
    return base


def build_archived_phases_entry(archive_ref: Mapping[str, Any], *,
                                original_state_sha256: str,
                                entry_ids: list[str] | None = None,
                                archived_at: str | None = None,
                                verification_status: str | None = None,
                                unaccepted_archive: bool = False) -> dict:
    """Build state.json archived_phases[NN] value (no self-hash fields)."""
    ref = _copy_archive_ref(archive_ref)
    if not archive_contract._is_hex64(original_state_sha256):
        raise ValueError("original_state_sha256 must be lowercase sha256")
    ids = list(entry_ids or [])
    if any(not isinstance(item, str) or not item for item in ids):
        raise ValueError("entry_ids must be nonempty strings")
    return {
        "archive_ref": ref,
        "verification_status": verification_status
        or ref.get("verification_status"),
        "unaccepted_archive": bool(unaccepted_archive),
        "original_state_sha256": original_state_sha256,
        "entry_ids": ids,
        "archived_at": archived_at or ref.get("archived_at"),
    }


# ─── Phase stubs / renderers ────────────────────────────────────────────────


def render_phase_meta_stub(original_meta: Mapping[str, Any],
                           archive_ref: Mapping[str, Any], *,
                           archived_at: str | None = None) -> dict:
    if not isinstance(original_meta, Mapping):
        raise ValueError("original_meta must be object")
    ref = _copy_archive_ref(archive_ref)
    stub: dict[str, Any] = {}
    for key in ("schema_version", "primary_type", "subtypes", "phase_id"):
        if key in original_meta:
            stub[key] = copy.deepcopy(original_meta[key])
    stub["archived"] = True
    if archived_at is not None:
        stub["archived_at"] = archived_at
    stub["archive_ref"] = ref
    return stub


def render_compact_status(
    original_status: Mapping[str, Any],
    *,
    archive_ref: Mapping[str, Any],
    phase_index: Mapping[str, Any],
    original_status_sha256: str,
    active_updated_at: str | None = None,
    verification_status: str | None = None,
    unaccepted_archive: bool | None = None,
) -> dict:
    if not isinstance(original_status, Mapping):
        raise ValueError("original_status must be object")
    ref = _copy_archive_ref(archive_ref)
    if not archive_contract._is_hex64(original_status_sha256):
        raise ValueError("original_status_sha256 must be lowercase sha256")
    status_value = verification_status or ref.get("verification_status")
    unaccepted = (
        bool(unaccepted_archive) if unaccepted_archive is not None else False)
    session_in = original_status.get("session")
    session = copy.deepcopy(session_in) if isinstance(session_in, Mapping) else {}
    session["dirty"] = False
    plans_in = original_status.get("plans")
    plans_out: dict[str, Any] = {}
    if isinstance(plans_in, Mapping):
        assessment_keys = (
            "status", "provisional", "stale", "reviewed_by", "updated_at",
            "evidence_refs", "proof_ref",
        )
        for plan_key, entry in plans_in.items():
            if not isinstance(entry, Mapping):
                plans_out[plan_key] = copy.deepcopy(entry)
                continue
            comp: dict[str, Any] = {}
            assessment = entry.get("assessment")
            if isinstance(assessment, Mapping):
                comp["assessment"] = {
                    key: copy.deepcopy(assessment[key])
                    for key in assessment_keys if key in assessment
                }
            elif assessment is not None:
                comp["assessment"] = copy.deepcopy(assessment)
            else:
                comp["assessment"] = {}
            comp["acceptance"] = copy.deepcopy(entry.get("acceptance") or {})
            comp["archive_ref"] = copy.deepcopy(ref)
            plans_out[plan_key] = comp
    close_history_in = original_status.get("close_history")
    close_history = (
        copy.deepcopy(close_history_in)
        if isinstance(close_history_in, list) else [])
    phase_acceptance_in = original_status.get("phase_acceptance")
    phase_acceptance = (
        copy.deepcopy(phase_acceptance_in)
        if isinstance(phase_acceptance_in, Mapping)
        else copy.deepcopy(phase_acceptance_in or {}))
    compact = {
        "schema_version": 1,
        "archive": {
            "ref": ref,
            "verification_status": status_value,
            "unaccepted_archive": unaccepted,
            "original_status_sha256": original_status_sha256,
            "active_updated_at": active_updated_at or _now_iso(),
            "phase_index": copy.deepcopy(dict(phase_index)),
        },
        "session": session,
        "plans": plans_out,
        "phase_acceptance": phase_acceptance,
        "close_history": close_history,
    }
    return compact


def _render_md_stub(body: str, *, package: str, manifest_sha256: str,
                    original_sha256: str, archived_at: str,
                    verification_status: str) -> dict:
    if not archive_contract._is_hex64(manifest_sha256):
        raise ValueError("manifest_sha256 must be sha256")
    if not archive_contract._is_hex64(original_sha256):
        raise ValueError("original_sha256 must be sha256")
    body_bytes = body.encode("utf-8")
    marker_base = {
        "schema": 1,
        "package": package,
        "manifest_sha256": manifest_sha256,
        "original_sha256": original_sha256,
        "archived_at": archived_at,
        "verification_status": verification_status,
    }
    summary_sha = archive_contract.summary_sha256_no_ring(body_bytes, marker_base)
    marker = {**marker_base, "summary_sha256": summary_sha}
    marker_line = archive_contract.render_marker(marker)
    content = body + marker_line + "\n"
    verified = archive_contract.verify_marker(content)
    if verified:
        raise ValueError(f"rendered marker failed verification: {verified[0]}")
    return {
        "content": content,
        "body": body,
        "marker": marker,
        "marker_line": marker_line,
        "summary_sha256": summary_sha,
    }


def _original_sha(original_text: str | bytes, original_sha256: str | None) -> str:
    if original_sha256 is not None:
        return original_sha256
    data = original_text.encode("utf-8") if isinstance(original_text, str) \
        else bytes(original_text)
    return hashlib.sha256(data).hexdigest()


def render_plan_stub(original_text: str | bytes, *, package: str,
                     manifest_sha256: str, archived_at: str,
                     verification_status: str,
                     original_sha256: str | None = None,
                     plan_ids: list[str] | None = None,
                     phase_number: str = "") -> dict:
    orig_sha = _original_sha(original_text, original_sha256)
    ids = sorted(set(plan_ids or []))
    lines = [
        f"# Phase {phase_number} PLAN (archived pointer)".replace("  ", " "),
        "",
        f"- package: `{package}`",
        f"- manifest_sha256: `{manifest_sha256}`",
        f"- original_sha256: `{orig_sha}`",
        f"- declared_plans: {', '.join(ids) if ids else '(none)'}",
        "- originals: archived uncompressed (see package files/phase/)",
        "",
    ]
    return _render_md_stub(
        "\n".join(lines), package=package, manifest_sha256=manifest_sha256,
        original_sha256=orig_sha, archived_at=archived_at,
        verification_status=verification_status)


def render_context_stub(original_text: str | bytes, *, package: str,
                        manifest_sha256: str, archived_at: str,
                        verification_status: str,
                        original_sha256: str | None = None,
                        phase_number: str = "",
                        plan_ids: list[str] | None = None) -> dict:
    orig_sha = _original_sha(original_text, original_sha256)
    ids = sorted(set(plan_ids or []))
    lines = [
        f"# Phase {phase_number} Context (archived stub)".replace("  ", " "),
        "",
        f"- package: `{package}`",
        f"- manifest_sha256: `{manifest_sha256}`",
        f"- original_sha256: `{orig_sha}`",
        f"- plan_ids: {', '.join(ids) if ids else '(none)'}",
        "- originals: archived uncompressed (see package files/phase/)",
        "",
    ]
    return _render_md_stub(
        "\n".join(lines), package=package, manifest_sha256=manifest_sha256,
        original_sha256=orig_sha, archived_at=archived_at,
        verification_status=verification_status)


def render_summary_stub(original_text: str | bytes, *, package: str,
                        manifest_sha256: str, archived_at: str,
                        verification_status: str,
                        original_sha256: str | None = None,
                        phase_number: str = "",
                        plan_ids: list[str] | None = None) -> dict:
    orig_sha = _original_sha(original_text, original_sha256)
    ids = sorted(set(plan_ids or []))
    lines = [
        f"# Phase {phase_number} Summary (archived stub)".replace("  ", " "),
        "",
        f"- package: `{package}`",
        f"- manifest_sha256: `{manifest_sha256}`",
        f"- original_sha256: `{orig_sha}`",
        f"- plan_ids: {', '.join(ids) if ids else '(none)'}",
        "- originals: archived uncompressed (see package files/phase/)",
        "",
    ]
    return _render_md_stub(
        "\n".join(lines), package=package, manifest_sha256=manifest_sha256,
        original_sha256=orig_sha, archived_at=archived_at,
        verification_status=verification_status)


# ─── Phase index / close chain / eligibility / collect ──────────────────────


_PLAN_DECL_RE = re.compile(r"^#{2,4}\s+([0-9]{2}-[0-9]{2})(?:\s|$)")


def _extract_declared_plans(root: Path, info: dict, plans: Any,
                            status: Mapping[str, Any]) -> list[str]:
    if plans is not None:
        if isinstance(plans, str):
            plans = [plans]
        result = []
        for plan in plans:
            if not isinstance(plan, str) or not re.match(r"^[0-9]{2}-[0-9]{2}$", plan):
                continue
            result.append(plan)
        return sorted(set(result))
    found: set[str] = set()
    phase_dir = root / info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(str(info.get("phase_number", "")))
    plan_path = phase_dir / f"{padded}-PLAN.md"
    if plan_path.is_file() and not plan_path.is_symlink():
        try:
            for line in plan_path.read_text(encoding="utf-8").splitlines():
                match = _PLAN_DECL_RE.match(line.strip())
                if match:
                    found.add(match.group(1))
        except OSError:
            pass
    if not found:
        plans_obj = status.get("plans")
        if isinstance(plans_obj, Mapping):
            found.update(
                key for key in plans_obj
                if isinstance(key, str) and re.match(r"^[0-9]{2}-[0-9]{2}$", key)
            )
    return sorted(found)


def validate_close_chain(root: str | Path, phase: Any, *,
                         status: Mapping[str, Any] | None = None) -> dict:
    """Validate original close_history chain and report verified/unverified/none."""
    root_path = Path(root)
    if status is None:
        try:
            status = status_ops.read_phase_status(root_path, phase)
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "status": "unverified",
                "entries": [],
                "close_history_sha256": None,
                "available_verification_snapshots": [],
                "errors": [_err(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"cannot read phase status: {exc}")],
            }
    close_history = status.get("close_history")
    if not isinstance(close_history, list) or not close_history:
        return {
            "ok": True,
            "status": "none",
            "entries": [],
            "close_history_sha256": None,
            "available_verification_snapshots": [],
            "errors": [],
        }
    entries: list[dict] = []
    errors: list[dict] = []
    verified = True
    plans_status = status.get("plans") if isinstance(status.get("plans"), Mapping) else {}
    for index, raw in enumerate(close_history):
        if isinstance(raw, str):
            plan = raw if re.match(r"^[0-9]{2}-[0-9]{2}$", raw) else None
            acceptance = "none"
            payload_hash = None
            attestation = None
        elif isinstance(raw, Mapping):
            plan = raw.get("plan") or raw.get("plan_id")
            if not isinstance(plan, str) or not re.match(r"^[0-9]{2}-[0-9]{2}$", plan):
                plan = None
            acc = raw.get("acceptance")
            if acc in ("accepted", "unaccepted", "none"):
                acceptance = acc
            elif isinstance(acc, Mapping):
                acceptance = "accepted" if acc.get("accepted_by_user") else "unaccepted"
            elif raw.get("accepted") is True:
                acceptance = "accepted"
            elif raw.get("accepted") is False:
                acceptance = "unaccepted"
            else:
                acceptance = "none"
            payload_hash = raw.get("close_payload_hash", raw.get("payload_hash"))
            attestation = raw.get("attestation_sha256", raw.get("attestation_hash"))
            if attestation is None and isinstance(raw.get("attestation"), Mapping):
                attestation = raw["attestation"].get("sha256")
        else:
            errors.append(_err(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"close_history[{index}] invalid shape",
                [f"close_history[{index}]"]))
            verified = False
            continue
        if plan is None:
            errors.append(_err(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"close_history[{index}] missing canonical plan id",
                [f"close_history[{index}]"]))
            verified = False
        if payload_hash is not None and not archive_contract._is_hex64(payload_hash):
            errors.append(_err(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"close_history[{index}] close_payload_hash invalid",
                [f"close_history[{index}]"]))
            verified = False
        if attestation is not None and not archive_contract._is_hex64(attestation):
            errors.append(_err(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"close_history[{index}] attestation_sha256 invalid",
                [f"close_history[{index}]"]))
            verified = False
        if plan is not None and acceptance == "none" and isinstance(plans_status, Mapping):
            plan_entry = plans_status.get(plan)
            if isinstance(plan_entry, Mapping):
                acc_obj = plan_entry.get("acceptance")
                if isinstance(acc_obj, Mapping) and acc_obj.get("accepted_by_user"):
                    acceptance = "accepted"
        if acceptance not in ("accepted", "unaccepted", "none"):
            acceptance = "none"
        if payload_hash is None and attestation is None:
            verified = False
        entries.append({
            "plan": plan or "",
            "acceptance": acceptance,
            "close_payload_hash": payload_hash,
            "attestation_sha256": attestation,
        })
    try:
        close_history_sha = archive_contract.sha256_canonical(close_history)
    except (TypeError, ValueError):
        close_history_sha = None
        verified = False
    snapshots = status.get("available_verification_snapshots")
    available = copy.deepcopy(snapshots) if isinstance(snapshots, list) else []
    chain_status = "verified" if verified and not errors else "unverified"
    if verified and not errors and entries:
        chain_status = "verified"
    elif not entries:
        chain_status = "none"
    return {
        "ok": not errors,
        "status": chain_status,
        "entries": entries,
        "close_history_sha256": close_history_sha,
        "available_verification_snapshots": available,
        "errors": errors,
    }


def validate_phase_eligibility(
    root: str | Path, phase: Any, *, plans: Any = None,
    unaccepted_archive: bool = False, allow_unverified: bool = False,
    limits: Any = None,
) -> list[dict]:
    """Return stable error list for phase archive eligibility (empty = ok)."""
    del plans, limits
    errors: list[dict] = []
    root_path = Path(root)
    info = pc.find_phase(root_path, phase)
    if info is None:
        return [_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"phase {phase!r} not found")]
    try:
        meta = status_ops.read_phase_meta(root_path, phase)
    except Exception as exc:  # noqa: BLE001
        return [_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"phase meta invalid: {exc}")]
    if meta is None:
        errors.append(_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "phase meta missing", [info["phase_dir"]]))
    elif meta.get("archived") is True or meta.get("archive_ref"):
        errors.append(_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "phase is already archived", [info["phase_dir"]]))
    try:
        status = status_ops.read_phase_status(root_path, phase)
    except Exception as exc:  # noqa: BLE001
        return [_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"phase status invalid: {exc}")]
    if status.get("archived") is True or status.get("archive"):
        errors.append(_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "phase status already archived", [info["phase_dir"]]))
    session = status.get("session") if isinstance(status.get("session"), Mapping) else {}
    if session.get("dirty") is True:
        errors.append(_err(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "phase session is dirty (dirty must be false)",
            [f"{info['phase_dir']}/.physgo-status.json:session.dirty"]))
    accepted = _phase_is_accepted(status)
    if not accepted and not unaccepted_archive:
        errors.append(_err(
            archive_contract.E_ARCHIVE_UNACCEPTED_REQUIRES_APPROVAL,
            "phase is not accepted/closed; explicit unaccepted_archive required"))
    close_chain = validate_close_chain(root_path, phase, status=status)
    if close_chain.get("status") == "unverified" and not allow_unverified:
        errors.append(_err(
            archive_contract.E_ARCHIVE_CLOSE_CHAIN_UNVERIFIABLE,
            "close chain unverifiable without explicit user unverified approval",
            [f"{info['phase_dir']}/.physgo-status.json:close_history"]))
    # pending WAL check (read-only barrier)
    try:
        from . import archive_tx
        archive_tx.assert_archive_write_allowed(root_path)
    except Exception as exc:  # noqa: BLE001
        code = getattr(exc, "error_code", None) or archive_contract.E_WAL_PENDING
        errors.append(_err(code, getattr(exc, "message", str(exc))))
    return errors


def _phase_is_accepted(status: Mapping[str, Any]) -> bool:
    phase_acc = status.get("phase_acceptance")
    if isinstance(phase_acc, Mapping) and phase_acc.get("accepted_by_user") is True:
        if not phase_acc.get("stale"):
            return True
    plans = status.get("plans")
    if not isinstance(plans, Mapping) or not plans:
        return False
    for entry in plans.values():
        if not isinstance(entry, Mapping):
            return False
        acceptance = entry.get("acceptance")
        if isinstance(acceptance, Mapping) and acceptance.get("accepted_by_user") is True \
                and not acceptance.get("stale"):
            continue
        assessment = entry.get("assessment")
        if isinstance(assessment, Mapping) and assessment.get("status") == "pass" \
                and not assessment.get("provisional") \
                and not assessment.get("stale"):
            continue
        return False
    return bool(plans)


def _active_summary_sha256(root: Path, info: dict) -> str | None:
    phase_dir = root / info["phase_dir"]
    padded = info.get("padded_phase") or ""
    candidates: list[Path] = []
    for suffix in ("PLAN.md", "CONTEXT.md", "SUMMARY.md", "DISCUSSION.md"):
        candidates.append(phase_dir / f"{padded}-{suffix}")
    candidates.extend([
        phase_dir / ".physgo-status.json",
        phase_dir / ".physgo-phase.json",
        root / "PhysGo" / "CONTEXT.md",
        root / "PhysGo" / "state.json",
        root / "PhysGo" / "STATE.md",
    ])
    sha_map: dict[str, str] = {}
    for path in candidates:
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        rel = path.relative_to(root).as_posix()
        sha_map[rel] = archive_contract.sha256_file(path)
    if not sha_map:
        return None
    return archive_contract.sha256_canonical(sha_map)


def build_phase_index(root_or_status: Any, phase: Any = None,
                      plans: Any = None) -> dict:
    """Build frozen phase_index {declared_plans, close_chain, active_summary_sha256}."""
    if isinstance(root_or_status, Mapping):
        status = root_or_status
        info = {"phase_dir": "PhysGo/phases/00-phase",
                "padded_phase": _norm_phase(phase or "00") or "00"}
        root = None
    else:
        root = Path(root_or_status)
        info = pc.find_phase(root, phase)
        if info is None:
            raise ValueError(f"phase {phase!r} not found")
        try:
            status = status_ops.read_phase_status(root, phase)
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"phase status invalid: {exc}") from None
    declared = _extract_declared_plans(root, info, plans, status) if root is not None \
        else sorted(set(plans or []))
    close_chain_raw = validate_close_chain(
        root, phase, status=status) if root is not None else {
        "status": "none", "entries": [], "close_history_sha256": None}
    active_summary = _active_summary_sha256(root, info) if root is not None else None
    return {
        "declared_plans": declared,
        "close_chain": {
            "status": close_chain_raw.get("status", "none"),
            "entries": copy.deepcopy(close_chain_raw.get("entries") or []),
            "close_history_sha256": close_chain_raw.get("close_history_sha256"),
        },
        "active_summary_sha256": active_summary,
    }


def _walk_phase_files(root: Path, phase_rel_dir: str, limits: Any,
                      errors: list[dict]) -> list[str]:
    max_items = archive_contract.LEGACY_METADATA_SCAN_CAP
    if isinstance(limits, archive_contract.ArchiveLimits):
        max_items = limits.max_items_per_package
    elif isinstance(limits, Mapping):
        max_items = int(limits.get("max_items_per_package", max_items))
    files: list[str] = []
    stack = [phase_rel_dir]
    while stack:
        rel = stack.pop()
        try:
            with os.scandir(root / rel) as iterator:
                entries = sorted(list(iterator), key=lambda e: e.name)
        except OSError as exc:
            errors.append(_err(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"cannot scan phase directory: {exc}", [rel]))
            continue
        for entry in entries:
            child = f"{rel}/{entry.name}"
            if entry.is_symlink():
                errors.append(_err(
                    archive_contract.E_ARCHIVE_SYMLINK,
                    "symlink in phase tree rejected", [child]))
                continue
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as exc:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                    f"cannot stat phase entry: {exc}", [child]))
                continue
            if stat.S_ISDIR(st.st_mode):
                stack.append(child)
            elif stat.S_ISREG(st.st_mode):
                files.append(child)
            else:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "special file in phase tree rejected", [child]))
            if len(files) > max_items:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_LIMIT,
                    "phase source item count exceeds limit", [phase_rel_dir]))
                return sorted(files)
    return sorted(files)


def collect_phase_sources(
    root: str | Path, phase: Any, plans: Any = None, *,
    unaccepted_archive: bool = False, allow_unverified: bool = False,
    unverifiable_reason: str | None = None, limits: Any = None,
) -> dict:
    """Collect phase model-A source inventory and eligibility (read-only)."""
    root_path = Path(root)
    info = pc.find_phase(root_path, phase)
    if info is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"phase {phase!r} not found")
    eligibility_errors = validate_phase_eligibility(
        root_path, phase, plans=plans,
        unaccepted_archive=unaccepted_archive,
        allow_unverified=allow_unverified, limits=limits)
    if eligibility_errors:
        first = eligibility_errors[0]
        return _err_result(
            first["error_code"], first["error"],
            first.get("locators") or [], errors=eligibility_errors)
    try:
        meta = status_ops.read_phase_meta(root_path, phase) or {}
        status = status_ops.read_phase_status(root_path, phase)
    except Exception as exc:  # noqa: BLE001
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"cannot read phase metadata/status: {exc}")
    close_chain = validate_close_chain(root_path, phase, status=status)
    verification_status = (
        "unverified" if close_chain.get("status") == "unverified"
        else "verified")
    if verification_status == "unverified" and not allow_unverified:
        return _err_result(
            archive_contract.E_ARCHIVE_CLOSE_CHAIN_UNVERIFIABLE,
            "close chain unverifiable without explicit approval")
    reason = unverifiable_reason if verification_status == "unverified" else None
    if verification_status == "unverified" and not (isinstance(reason, str) and reason.strip()):
        reason = "close chain unverifiable"
    phase_index = build_phase_index(root_path, phase, plans=plans)
    phase_rel = info["phase_dir"]
    phase_dir_name = Path(phase_rel).name
    phase_number = info.get("padded_phase") or _norm_phase(info.get("phase_number")) or ""
    errors: list[dict] = []
    phase_files = _walk_phase_files(root_path, phase_rel, limits, errors)
    if errors:
        return _err_result(errors[0]["error_code"], errors[0]["error"],
                           errors[0].get("locators") or [], errors=errors)
    items: list[dict] = []
    large_items: list[str] = []
    total_bytes = 0
    for rel in phase_files:
        check = archive_contract.check_source_path(root_path, rel, limits)
        if not check["ok"]:
            return _err_result(
                check.get("error_code") or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                check.get("error") or "phase source rejected",
                check.get("locators") or [rel])
        inner = rel[len(phase_rel) + 1:] if rel.startswith(phase_rel + "/") else rel
        orig = rel
        arch = f"files/phase/{phase_dir_name}/{inner}"
        if check.get("requires_confirmation"):
            large_items.append(orig)
        total_bytes += int(check["size"])
        items.append({
            "role": "phase",
            "kind": "file",
            "original_path": orig,
            "archive_path": arch,
            "sha256": archive_contract.sha256_file(root_path / rel),
            "size": int(check["size"]),
            "mode": int(check["mode"]),
            "mtime_ns": int(check["mtime_ns"]),
        })
    # Project-level active snapshots (CONTEXT/state/STATE) role=active
    active_files: dict[str, str] = {}
    for rel in ("PhysGo/CONTEXT.md", "PhysGo/state.json", "PhysGo/STATE.md"):
        path = root_path / rel
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        check = archive_contract.check_source_path(root_path, rel, limits)
        if not check["ok"]:
            return _err_result(
                check.get("error_code") or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                check.get("error") or "active file rejected",
                check.get("locators") or [rel])
        items.append({
            "role": "active",
            "kind": "file",
            "original_path": rel,
            "archive_path": f"files/active/{rel}",
            "sha256": archive_contract.sha256_file(path),
            "size": int(check["size"]),
            "mode": int(check["mode"]),
            "mtime_ns": int(check["mtime_ns"]),
        })
        total_bytes += int(check["size"])
        active_files[rel] = items[-1]["sha256"]
    items.sort(key=lambda item: (item["role"], item["archive_path"]))
    max_items = archive_contract.MAX_ITEMS_PER_PACKAGE
    max_bytes = archive_contract.MAX_PACKAGE_BYTES
    if isinstance(limits, archive_contract.ArchiveLimits):
        max_items = limits.max_items_per_package
        max_bytes = limits.max_package_bytes
    elif isinstance(limits, Mapping):
        max_items = int(limits.get("max_items_per_package", max_items))
        max_bytes = int(limits.get("max_package_bytes", max_bytes))
    if len(items) > max_items:
        return _err_result(
            archive_contract.E_ARCHIVE_LIMIT,
            "phase item count exceeds limit", [phase_rel])
    if total_bytes > max_bytes:
        return _err_result(
            archive_contract.E_ARCHIVE_LIMIT,
            "phase total bytes exceed limit", [phase_rel])
    for index, item in enumerate(items, start=1):
        item["id"] = archive_contract.make_item_id(index)
    padded = phase_number
    phase_dir = root_path / phase_rel
    original_texts: dict[str, str] = {}
    for suffix in ("PLAN", "CONTEXT", "SUMMARY", "DISCUSSION"):
        path = phase_dir / f"{padded}-{suffix}.md"
        if path.is_file() and not path.is_symlink():
            try:
                original_texts[f"{padded}-{suffix}.md"] = path.read_text(encoding="utf-8")
            except OSError:
                pass
    state_path = root_path / "PhysGo" / "state.json"
    original_state_sha = (
        archive_contract.sha256_file(state_path)
        if state_path.is_file() and not state_path.is_symlink() else None)
    return {
        "ok": True,
        "root": str(root_path),
        "phase": padded,
        "phase_dir": phase_rel,
        "phase_dir_name": phase_dir_name,
        "phase_number": padded,
        "phase_name": info.get("phase_name"),
        "plans": phase_index["declared_plans"],
        "meta": copy.deepcopy(dict(meta)),
        "status": copy.deepcopy(dict(status)),
        "close_chain": close_chain,
        "phase_index": phase_index,
        "verification_status": verification_status,
        "unverifiable_reason": reason,
        "unaccepted_archive": bool(unaccepted_archive),
        "available_verification_snapshots": copy.deepcopy(
            close_chain.get("available_verification_snapshots") or []),
        "items": items,
        "phase_items_count": len(phase_files),
        "original_texts": original_texts,
        "originals": {
            "meta": copy.deepcopy(dict(meta)),
            "status": copy.deepcopy(dict(status)),
            "texts": original_texts,
            "active_files": active_files,
        },
        "original_state_sha256": original_state_sha,
        "archived_at": _now_iso(),
        "large_items": sorted(large_items),
        "requires_confirmation": bool(large_items),
        "total_bytes": total_bytes,
        "errors": [],
    }


def build_phase_manifest_core(
    sources: Mapping[str, Any] | str | Path, *,
    package: str, reason: str = "",
    phase_index: Mapping[str, Any] | None = None,
    verification_status: str | None = None,
    unverifiable_reason: str | None = None,
    unaccepted_archive: bool | None = None,
    created_at: str | None = None,
    tool_version: str = "1.1.0",
) -> dict:
    """Build and validate a phase manifest_core from collected sources."""
    if not isinstance(sources, Mapping):
        raise ValueError("sources must be collected PhaseSources mapping")
    phase = sources.get("phase") or "00"
    dir_name = sources.get("phase_dir_name") or f"{phase}-phase"
    meta = sources.get("meta") if isinstance(sources.get("meta"), Mapping) else {}
    status_obj = sources.get("status") if isinstance(sources.get("status"), Mapping) else {}
    phase_index_obj = phase_index if phase_index is not None else sources.get("phase_index")
    vstatus = verification_status or sources.get("verification_status") or "verified"
    reason_text = reason if isinstance(reason, str) and reason.strip() else "phase archive"
    uri_reason = unverifiable_reason if unverifiable_reason is not None \
        else sources.get("unverifiable_reason")
    unaccepted = bool(unaccepted_archive) if unaccepted_archive is not None \
        else bool(sources.get("unaccepted_archive"))
    archived_at = sources.get("archived_at") or _now_iso()
    phase_meta = {
        "number": phase,
        "phase_id": meta.get("phase_id"),
        "dir_name": dir_name,
        "archived_at": archived_at,
        "status": "accepted" if _phase_is_accepted(status_obj) else "unaccepted",
    }
    if phase_meta["phase_id"] is None:
        phase_meta.pop("phase_id")
    core = {
        "schema_version": 1,
        "package": package,
        "package_type": "phase",
        "created_at": created_at or _now_iso(),
        "tool": {"name": "physgo", "version": tool_version},
        "reason": reason_text,
        "phase": phase_meta,
        "phase_index": copy.deepcopy(dict(phase_index_obj)) if isinstance(phase_index_obj, Mapping) else None,
        "verification_status": vstatus,
        "unverifiable_reason": uri_reason,
        "available_verification_snapshots": copy.deepcopy(
            sources.get("available_verification_snapshots") or []),
        "unaccepted_archive": unaccepted,
        "items": copy.deepcopy(list(sources.get("items") or [])),
        "state": "committed",
    }
    errors = archive_contract.validate_manifest_core(core)
    if errors:
        raise ValueError(f"invalid phase manifest_core: {errors[0].get('error')}")
    return core


def archive_state_label(verification_status: Any,
                        unaccepted_archive: bool = False) -> str | None:
    """Derive frozen three-state label from archive_ref/compact status fields."""
    if unaccepted_archive:
        return "unaccepted"
    if verification_status == "verified":
        return "verified"
    if verification_status == "unverified":
        return "unverified"
    return None


def plan_completed_projection(plan_entry: Mapping[str, Any], *,
                              archive_state: str | None = None) -> bool:
    """Read-only completed predicate for archived plan projection (N1)."""
    if archive_state == "unaccepted":
        return False
    if not isinstance(plan_entry, Mapping):
        return False
    acceptance = plan_entry.get("acceptance")
    accepted = (
        isinstance(acceptance, Mapping)
        and acceptance.get("accepted_by_user") is True
        and acceptance.get("stale") is not True
    )
    if archive_state == "unverified":
        return bool(accepted)
    assessment = plan_entry.get("assessment")
    if isinstance(assessment, Mapping):
        final_pass = (
            assessment.get("status") == "pass"
            and not assessment.get("provisional")
            and not assessment.get("stale")
        )
        if final_pass:
            return True
    return bool(accepted)


def phase_completed_projection(status: Mapping[str, Any], *,
                               archive_state: str | None = None) -> bool:
    """Read-only phase completed predicate (unaccepted always false)."""
    if archive_state == "unaccepted":
        return False
    if not isinstance(status, Mapping):
        return False
    phase_acc = status.get("phase_acceptance")
    return bool(
        isinstance(phase_acc, Mapping)
        and phase_acc.get("accepted_by_user") is True
        and phase_acc.get("stale") is not True
    )


# ─── DISCUSSION stub / semantic summary / active_expected / overlay ─────────


_DISC_ID_RE = re.compile(r"\b(DISC-[0-9]+)\b")
_DATE_RE = re.compile(r"\b([0-9]{4}-[0-9]{2}-[0-9]{2})\b")
_TYPE_RE = re.compile(r"(?:type\s*[=:]\s*|\btype:)([A-Za-z0-9_-]+)")
_STATUS_RE = re.compile(r"(?:status\s*[=:]\s*|\bstatus:)([A-Za-z0-9_-]+)")


def parse_discussion_entries(original_text: bytes | str) -> list[dict]:
    """Mechanically parse DISCUSSION item IDs/date/type/status (no prose copy)."""
    text = original_text.decode("utf-8", errors="replace") \
        if isinstance(original_text, bytes) else str(original_text)
    entries: list[dict] = []
    for index, line in enumerate(text.splitlines()):
        stripped = line.strip()
        if not stripped:
            continue
        id_match = _DISC_ID_RE.search(stripped)
        if id_match is None:
            continue
        date_match = _DATE_RE.search(stripped)
        type_match = _TYPE_RE.search(stripped)
        status_match = _STATUS_RE.search(stripped)
        entry_type = type_match.group(1).lower() if type_match else "note"
        entry_status = status_match.group(1).lower() if status_match else "unspecified"
        entries.append({
            "id": id_match.group(1),
            "date": date_match.group(1) if date_match else None,
            "type": entry_type,
            "status": entry_status,
            "line_index": index,
        })
    return entries


def _discussion_counts(entries: list[dict]) -> tuple[dict, dict]:
    by_type: dict[str, int] = {}
    by_status: dict[str, int] = {}
    for entry in entries:
        by_type[entry["type"]] = by_type.get(entry["type"], 0) + 1
        by_status[entry["status"]] = by_status.get(entry["status"], 0) + 1
    return dict(sorted(by_type.items())), dict(sorted(by_status.items()))


def _discussion_package_info(package_ref: Mapping[str, Any],
                             original_sha: str) -> dict:
    if not isinstance(package_ref, Mapping):
        raise ValueError("package_ref must be an object")
    package = package_ref.get("package")
    manifest_sha = package_ref.get("manifest_sha256")
    if not isinstance(package, str) or not package:
        raise ValueError("package_ref.package required")
    if not isinstance(manifest_sha, str) or not archive_contract._is_hex64(manifest_sha):
        raise ValueError("package_ref.manifest_sha256 required")
    archived_at = package_ref.get("archived_at") or _now_iso()
    verification = package_ref.get("verification_status") or "verified"
    if verification not in ("verified", "unverified"):
        raise ValueError("package_ref.verification_status invalid")
    phase = package_ref.get("phase")
    if not isinstance(phase, str):
        # Derive from phases/YYYY-MM-DD-NN-slug or phases/NN-slug
        parts = package.split("/")
        phase = "00"
        if len(parts) >= 2:
            for token in parts[1].split("-"):
                if token.isdigit() and len(token) == 2:
                    phase = token
                    break
    phase_dir_name = package_ref.get("phase_dir_name")
    if not isinstance(phase_dir_name, str):
        phase_dir_name = f"{phase}-phase"
    discussion_original = package_ref.get(
        "discussion_original_path",
        f"PhysGo/phases/{phase_dir_name}/{phase}-DISCUSSION.md")
    discussion_archive = package_ref.get(
        "discussion_archive_path",
        f"{package}/files/phase/{phase_dir_name}/{phase}-DISCUSSION.md")
    raw_dir = package_ref.get("raw_dir", f"PhysGo/phases/{phase_dir_name}/work/discussions")
    raw_archived_dir = package_ref.get(
        "raw_archived_dir",
        f"{package}/files/phase/{phase_dir_name}/work/discussions")
    raw_paths = package_ref.get("raw_paths")
    if isinstance(raw_paths, Mapping):
        raw_mapping = {str(k): str(v) for k, v in sorted(raw_paths.items())}
    elif isinstance(raw_paths, list):
        raw_mapping = {str(p): f"{raw_archived_dir}/{Path(str(p)).name}"
                       for p in raw_paths}
    else:
        raw_mapping = {}
    return {
        "package": package,
        "manifest_sha256": manifest_sha,
        "archived_at": archived_at,
        "verification_status": verification,
        "original_sha256": package_ref.get("original_sha256") or original_sha,
        "phase": phase,
        "discussion_original_path": discussion_original,
        "discussion_archive_path": discussion_archive,
        "raw_dir": raw_dir,
        "raw_archived_dir": raw_archived_dir,
        "raw_mapping": raw_mapping,
    }


def render_discussion_stub(original_text: bytes | str,
                           package_ref: Mapping[str, Any],
                           approval_summary: Any = None
                           ) -> tuple[bytes, str, dict]:
    """Render mechanical DISCUSSION index stub or approved semantic summary.

    Returns ``(stub_bytes, summary_sha256, marker)``.  Unapproved semantic
    summary (mapping without valid approval) fails closed with
    ``E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED``; mechanical mode copies no entry
    prose and no raw discussion content.
    """
    orig_bytes = original_text.encode("utf-8") if isinstance(original_text, str) \
        else bytes(original_text)
    orig_sha = hashlib.sha256(orig_bytes).hexdigest()
    info = _discussion_package_info(package_ref, orig_sha)
    entries = parse_discussion_entries(original_text)
    by_type, by_status = _discussion_counts(entries)
    dates = sorted({e["date"] for e in entries if e.get("date")})
    date_range = f"{dates[0]}..{dates[-1]}" if dates else "none"
    lines = [
        f"# Phase {info['phase']} DISCUSSION (archived index stub)",
        "",
        f"- package: `{info['package']}`",
        f"- manifest_sha256: `{info['manifest_sha256']}`",
        f"- original_sha256: `{info['original_sha256']}`",
        f"- archived_at: {info['archived_at']}",
        f"- verification_status: {info['verification_status']}",
        "- stub_kind: mechanical_index"
        if approval_summary is None else "- stub_kind: approved_semantic_summary",
        f"- items_total: {len(entries)}",
        f"- date_range: {date_range}",
    ]
    for entry_type, count in by_type.items():
        lines.append(f"- count:type:{entry_type}: {count}")
    for entry_status, count in by_status.items():
        lines.append(f"- count:status:{entry_status}: {count}")
    lines.append("")
    lines.append("## Item Index")
    lines.append("")
    if entries:
        for entry in entries:
            lines.append(
                f"- {entry['id']} | {entry.get('date') or 'unknown'} | "
                f"{entry['type']} | {entry['status']}")
    else:
        lines.append("- (no items)")
    lines.append("")
    lines.append("## Archive Pointers")
    lines.append("")
    lines.append(
        f"- original_discussion: `{info['discussion_original_path']}`")
    lines.append(
        f"- archived_discussion: `{info['discussion_archive_path']}`")
    lines.append(f"- raw_dir: `{info['raw_dir']}`")
    lines.append(f"- raw_archived_dir: `{info['raw_archived_dir']}`")
    if info["raw_mapping"]:
        for orig, arch in info["raw_mapping"].items():
            lines.append(f"- raw_mapping: `{orig}` -> `{arch}`")
    lines.append(
        "- boundary: mechanical archive index/pointer only; no conclusion, "
        "acceptance, evidence, PLAN, or completion claim")
    text = "\n".join(lines) + "\n"
    if approval_summary is not None:
        if not isinstance(approval_summary, Mapping):
            raise ValueError(
                "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED: structured "
                "{body, approval} object required (plain string rejected)")
        summary_body = approval_summary.get(
            "body", approval_summary.get("summary"))
        approval = approval_summary.get("approval")
        approval_errors = archive_contract.validate_approval(approval)
        if approval_errors:
            raise ValueError(
                "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED: "
                + (approval_errors[0].get("error") or "approval missing"))
        if not isinstance(summary_body, str) or not summary_body.strip():
            raise ValueError(
                "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED: empty summary body")
        text += (
            "\n## Semantic Summary (user approved)\n\n"
            + summary_body.rstrip("\n") + "\n")
    body_bytes = text.encode("utf-8")
    marker_base = {
        "schema": 1,
        "package": info["package"],
        "manifest_sha256": info["manifest_sha256"],
        "original_sha256": info["original_sha256"],
        "archived_at": info["archived_at"],
        "verification_status": info["verification_status"],
    }
    summary_sha = archive_contract.summary_sha256_no_ring(body_bytes, marker_base)
    marker = {**marker_base, "summary_sha256": summary_sha}
    marker_line = archive_contract.render_marker(marker)
    content = text + marker_line + "\n"
    return content.encode("utf-8"), summary_sha, marker


def validate_discussion_items_ids_count(original_text: bytes | str,
                                        stub_text: bytes | str | None = None,
                                        marker: Mapping[str, Any] | None = None
                                        ) -> list[dict]:
    """Verify mechanical index item ids/count against original DISCUSSION."""
    errors: list[dict] = []
    entries = parse_discussion_entries(original_text)
    if marker is not None:
        errors.extend(archive_contract.validate_marker(marker))
    if stub_text is None:
        return errors
    text = stub_text.decode("utf-8", errors="replace") \
        if isinstance(stub_text, bytes) else str(stub_text)
    total_match = re.search(r"^- items_total:\s*(\d+)\s*$", text, re.M)
    if total_match is None or int(total_match.group(1)) != len(entries):
        errors.append(_err(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "discussion stub items_total mismatch"))
    stub_ids = re.findall(r"^- (DISC-[0-9]+) \|", text, re.M)
    if stub_ids != [entry["id"] for entry in entries]:
        errors.append(_err(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "discussion stub item ids/order mismatch"))
    return errors


def validate_discussion_status_counts(original_text: bytes | str,
                                      stub_text: bytes | str) -> list[dict]:
    errors: list[dict] = []
    entries = parse_discussion_entries(original_text)
    by_type, by_status = _discussion_counts(entries)
    text = stub_text.decode("utf-8", errors="replace") \
        if isinstance(stub_text, bytes) else str(stub_text)
    stub_types: dict[str, int] = {}
    stub_statuses: dict[str, int] = {}
    for match in re.finditer(r"^- count:type:([^:]+):\s*(\d+)\s*$", text, re.M):
        stub_types[match.group(1)] = int(match.group(2))
    for match in re.finditer(r"^- count:status:([^:]+):\s*(\d+)\s*$", text, re.M):
        stub_statuses[match.group(1)] = int(match.group(2))
    if stub_types != by_type:
        errors.append(_err(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "discussion stub type counts mismatch"))
    if stub_statuses != by_status:
        errors.append(_err(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "discussion stub status counts mismatch"))
    return errors


def validate_discussion_raw_mapping(package_ref: Mapping[str, Any],
                                    stub_text: bytes | str | None = None
                                    ) -> list[dict]:
    errors: list[dict] = []
    if not isinstance(package_ref, Mapping):
        return [_err(archive_contract.E_ARCHIVE_PLAN_INVALID,
                     "package_ref must be object")]
    info = _discussion_package_info(package_ref, "0" * 64)
    if stub_text is not None:
        text = stub_text.decode("utf-8", errors="replace") \
            if isinstance(stub_text, bytes) else str(stub_text)
        for needle in (
                f"original_discussion: `{info['discussion_original_path']}`",
                f"archived_discussion: `{info['discussion_archive_path']}`",
                f"raw_dir: `{info['raw_dir']}`"):
            if needle not in text:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    f"discussion stub missing pointer: {needle}"))
    return errors


def validate_discussion_stub(stub_text: bytes | str, *,
                             original_text: bytes | str | None = None,
                             package_ref: Mapping[str, Any] | None = None,
                             expected_marker: Mapping[str, Any] | None = None,
                             semantic_summary: bool = False) -> list[dict]:
    errors: list[dict] = []
    raw = stub_text.encode("utf-8") if isinstance(stub_text, str) else bytes(stub_text)
    expected = None
    if isinstance(package_ref, Mapping):
        expected = {
            "package": package_ref.get("package"),
            "manifest_sha256": package_ref.get("manifest_sha256"),
            "archived_at": package_ref.get("archived_at"),
            "verification_status": package_ref.get("verification_status"),
        }
        if package_ref.get("original_sha256"):
            expected["original_sha256"] = package_ref.get("original_sha256")
    if expected_marker:
        expected = {**(expected or {}), **dict(expected_marker)}
    errors.extend(archive_contract.verify_marker(raw, expected=expected))
    if errors:
        return errors
    parsed = archive_contract.parse_marker(raw)
    if not parsed.get("ok"):
        return list(parsed.get("errors") or [])
    text = raw.decode("utf-8", errors="replace")
    if "stub_kind: mechanical_index" not in text and \
            "stub_kind: approved_semantic_summary" not in text:
        errors.append(_err(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "discussion stub missing stub_kind"))
    if original_text is not None and not semantic_summary and \
            "stub_kind: mechanical_index" in text:
        errors.extend(validate_discussion_items_ids_count(
            original_text, raw, parsed.get("marker")))
        errors.extend(validate_discussion_status_counts(original_text, raw))
    if package_ref is not None:
        errors.extend(validate_discussion_raw_mapping(package_ref, raw))
    return errors


def approve_semantic_summary_binding(summary_body: bytes | str,
                                     marker: Mapping[str, Any],
                                     approval: Mapping[str, Any]) -> bool:
    """Fresh user approval + no-ring summary binding verifier (D44/INV-21)."""
    try:
        approval_errors = archive_contract.validate_approval(approval)
        if approval_errors:
            return False
        marker_errors = archive_contract.validate_marker(marker)
        if marker_errors:
            return False
        expected = archive_contract.summary_sha256_no_ring(summary_body, marker)
        if marker.get("summary_sha256") != expected:
            return False
        if not isinstance(approval, Mapping) or \
                approval.get("quote") is None or \
                not str(approval.get("quote")).strip():
            return False
        return True
    except Exception:  # noqa: BLE001 - binding failure is false, never raise
        return False


def _stub_item_from_content(path: str, role: str, stub: Any,
                            reconstruct: str) -> dict:
    if isinstance(stub, Mapping):
        content = stub.get("content")
        marker = stub.get("marker")
        summary_sha = stub.get("summary_sha256")
    else:
        content = stub
        marker = None
        summary_sha = None
    if isinstance(content, str):
        content_bytes = content.encode("utf-8")
    elif isinstance(content, (bytes, bytearray)):
        content_bytes = bytes(content)
    else:
        raise ValueError(f"stub content missing for {path}")
    return {
        "path": path,
        "role": role,
        "kind": "exact_stub",
        "sha256": hashlib.sha256(content_bytes).hexdigest(),
        "summary_sha256": summary_sha,
        "marker": copy.deepcopy(marker) if isinstance(marker, Mapping) else None,
        "domain": None,
        "active_after_sha256": None,
        "reconstruct": reconstruct,
    }


def build_active_expected(package_ref: Mapping[str, Any] | None = None, *,
                          items: list[dict] | None = None,
                          phase_meta: Mapping[str, Any] | None = None,
                          phase_status: Mapping[str, Any] | None = None,
                          plan_stub: Mapping[str, Any] | None = None,
                          context_stub: Mapping[str, Any] | None = None,
                          summary_stub: Mapping[str, Any] | None = None,
                          discussion_stub: Mapping[str, Any] | None = None,
                          domains: list[dict] | None = None,
                          extra_items: list[dict] | None = None) -> dict:
    """Build frozen active_expected object from rendered stubs/domains."""
    del package_ref
    out_items: list[dict] = []
    if items is not None:
        out_items.extend(copy.deepcopy(list(items)))
    for key, source, role, reconstruct in (
            ("phase_meta", phase_meta, "phase_meta", "phase_meta"),
            ("phase_status", phase_status, "phase_status", "phase_status"),
            ("plan_stub", plan_stub, "phase_plan", "exact"),
            ("context_stub", context_stub, "phase_context", "exact"),
            ("summary_stub", summary_stub, "phase_summary", "exact"),
            ("discussion_stub", discussion_stub, "phase_discussion", "exact")):
        if source is None:
            continue
        if not isinstance(source, Mapping) or not isinstance(source.get("path"), str):
            raise ValueError(f"{key} requires mapping with path")
        out_items.append(_stub_item_from_content(
            source["path"], role, source, reconstruct))
    for entry in domains or []:
        if not isinstance(entry, Mapping) or not isinstance(entry.get("path"), str):
            raise ValueError("domain entry requires path")
        item = {
            "path": entry["path"],
            "role": entry.get("role") or "project_context_domain",
            "kind": "shared_domain",
            "sha256": entry.get("sha256"),
            "summary_sha256": entry.get("summary_sha256"),
            "marker": copy.deepcopy(entry.get("marker")),
            "domain": copy.deepcopy(entry.get("domain")),
            "active_after_sha256": entry.get("active_after_sha256"),
            "reconstruct": entry.get("reconstruct") or "domain_only",
        }
        out_items.append(item)
    if extra_items:
        out_items.extend(copy.deepcopy(list(extra_items)))
    result = {"schema_version": 1, "items": out_items}
    errors = archive_contract.validate_active_expected(result)
    if errors:
        raise ValueError(
            f"invalid active_expected: {errors[0].get('error')}")
    return result


def validate_active_expected_against_actual(
    root: str | Path, active_expected: Mapping[str, Any], *,
    overlay: Mapping[str, Any] | None = None,
    lifecycle: str = "committed",
    package_dir: str | Path | None = None,
    virtual_files: Mapping[str, bytes] | None = None,
) -> list[dict]:
    """Compare active_expected (or latest overlay) against actual active files."""
    del package_dir
    root_path = Path(root)
    errors: list[dict] = []
    virtual: dict[str, bytes] = {}
    if isinstance(virtual_files, Mapping):
        for key, value in virtual_files.items():
            if isinstance(key, str) and isinstance(value, (bytes, bytearray)):
                virtual[key] = bytes(value)
    if not isinstance(active_expected, Mapping):
        return [_err(archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                     "active_expected must be an object")]
    effective = copy.deepcopy(dict(active_expected))
    if isinstance(overlay, Mapping):
        overlay_ae = overlay.get("active_expected")
        if isinstance(overlay_ae, Mapping):
            overlay_errors = archive_contract.validate_active_expected(overlay_ae)
            if overlay_errors:
                return overlay_errors
            keyed: dict[tuple[str, str], dict] = {}
            order: list[tuple[str, str]] = []
            for item in effective.get("items") or []:
                if isinstance(item, Mapping):
                    key = (str(item.get("path")), str(item.get("role")))
                    if key not in keyed:
                        order.append(key)
                    keyed[key] = copy.deepcopy(dict(item))
            for item in overlay_ae.get("items") or []:
                if isinstance(item, Mapping):
                    key = (str(item.get("path")), str(item.get("role")))
                    if key not in keyed:
                        order.append(key)
                    keyed[key] = copy.deepcopy(dict(item))
            effective["items"] = [keyed[key] for key in order]
    schema_errors = archive_contract.validate_active_expected(effective)
    if schema_errors:
        return schema_errors
    if lifecycle == "restored":
        return []
    for index, item in enumerate(effective.get("items") or []):
        path = item["path"]
        loc = f"active_expected/{path}"
        target = root_path / path
        virtual_data = virtual.get(path)
        if virtual_data is None:
            try:
                st = os.lstat(target)
            except OSError:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "active expected file missing/blocked", [path]))
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_SYMLINK,
                    "active expected target is not a regular file", [path]))
                continue
            actual_sha = archive_contract.sha256_file(target)
        else:
            actual_sha = hashlib.sha256(virtual_data).hexdigest()
        kind = item.get("kind")
        if kind == "exact_stub":
            if item.get("sha256") != actual_sha:
                errors.append(_err(
                    archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "active stub sha256 mismatch", [loc]))
        elif kind == "shared_domain":
            domain = item.get("domain") or {}
            domain_name = domain.get("name") if isinstance(domain, Mapping) else None
            dkind, dpackage, dphase = parse_domain_name(domain_name)
            if dkind is None:
                # Legacy synthetic domain names: preserve whole-file sha check.
                if isinstance(domain, Mapping) and \
                        domain.get("sha256") != actual_sha:
                    errors.append(_err(
                        archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "shared domain sha256 mismatch", [loc]))
            else:
                if virtual_data is not None:
                    data_bytes = virtual_data
                else:
                    try:
                        data_bytes = target.read_bytes()
                    except OSError:
                        data_bytes = b""
                actual_domain = domain_projection_sha(
                    path, data_bytes, package=dpackage or "",
                    phase=dphase or "", domain_name=domain_name)
                if actual_domain is None or \
                        actual_domain != domain.get("sha256"):
                    errors.append(_err(
                        archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "shared domain projection sha256 mismatch", [loc]))
        marker = item.get("marker")
        if isinstance(marker, Mapping):
            if virtual_data is not None:
                text = virtual_data.decode("utf-8", errors="replace")
            else:
                try:
                    text = target.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    text = ""
            verify_errors = archive_contract.verify_marker(
                text,
                expected={
                    "package": marker.get("package"),
                    "manifest_sha256": marker.get("manifest_sha256"),
                    "original_sha256": marker.get("original_sha256"),
                    "archived_at": marker.get("archived_at"),
                    "verification_status": marker.get("verification_status"),
                })
            if verify_errors:
                errors.extend(verify_errors)
            elif item.get("summary_sha256") and \
                    item.get("summary_sha256") != marker.get("summary_sha256"):
                errors.append(_err(
                    archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "summary_sha256 disagrees with marker", [loc]))
    return errors


validate_active_expected_actual = validate_active_expected_against_actual


def build_resummarize_overlay(pkg: Any, plan: Mapping[str, Any],
                              old_summary_sha256: str,
                              new_active_expected: Mapping[str, Any],
                              approval: Mapping[str, Any]) -> dict:
    """Build inline resummarize_overlay for phase/history (never records)."""
    if not isinstance(plan, Mapping):
        raise ValueError("plan must be object")
    package_type = plan.get("package_type")
    if package_type is None and isinstance(pkg, Mapping):
        package_type = pkg.get("package_type")
    package_type = package_type or "phase"
    if package_type not in ("phase", "history"):
        raise ValueError(
            "E_ARCHIVE_EVENT_FAMILY: overlay only for phase/history")
    if not archive_contract._is_hex64(old_summary_sha256):
        raise ValueError("old_summary_sha256 must be sha256")
    summary_sha = (
        plan.get("summary_sha256")
        or plan.get("new_summary_sha256")
        or plan.get("summary_hash"))
    if not archive_contract._is_hex64(summary_sha):
        raise ValueError("plan.summary_sha256 required")
    if summary_sha == old_summary_sha256:
        raise ValueError("resummarize overlay must change summary_sha256")
    approval_errors = archive_contract.validate_approval(approval)
    if approval_errors:
        raise ValueError(
            "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED: "
            + (approval_errors[0].get("error") or "approval missing"))
    ae_errors = archive_contract.validate_active_expected(new_active_expected)
    if ae_errors:
        raise ValueError(
            f"invalid active_expected: {ae_errors[0].get('error')}")
    parent_seq = (
        plan.get("parent_event_seq")
        if isinstance(plan.get("parent_event_seq"), int)
        else (pkg.get("seq") if isinstance(pkg, Mapping)
              and isinstance(pkg.get("seq"), int) else plan.get("base_log_seq")))
    if not isinstance(parent_seq, int) or isinstance(parent_seq, bool) or parent_seq < 1:
        parent_seq = 1
    expected_seq = plan.get("expected_event_seq")
    if not isinstance(expected_seq, int) or isinstance(expected_seq, bool):
        expected_seq = parent_seq + 1
    if expected_seq <= parent_seq:
        raise ValueError("expected_event_seq must follow parent_event_seq")
    parent_overlay = plan.get("parent_overlay_sha256")
    if parent_overlay is None and isinstance(pkg, Mapping):
        parent_overlay = pkg.get("overlay_sha256")
    if parent_overlay is not None and not archive_contract._is_hex64(parent_overlay):
        raise ValueError("parent_overlay_sha256 must be sha256 or null")
    pias = plan.get("phase_index_active_summary_sha256")
    if pias is None and isinstance(pkg, Mapping):
        pias = pkg.get("phase_index_active_summary_sha256")
    if pias is not None and not archive_contract._is_hex64(pias):
        raise ValueError("phase_index_active_summary_sha256 invalid")
    overlay = {
        "schema_version": 1,
        "package_type": package_type,
        "parent_event_seq": int(parent_seq),
        "parent_overlay_sha256": parent_overlay,
        "expected_event_seq": int(expected_seq),
        "old_summary_sha256": old_summary_sha256,
        "summary_sha256": summary_sha,
        "phase_index_active_summary_sha256": pias,
        "approval": copy.deepcopy(dict(approval)),
        "active_expected": copy.deepcopy(dict(new_active_expected)),
    }
    return overlay


def validate_overlay_chain(base: Mapping[str, Any] | None,
                           events: list[Mapping[str, Any]], *,
                           base_active_expected: Mapping[str, Any] | None = None,
                           root: str | Path | None = None) -> list[dict]:
    """Validate append-only overlay chain (no rollback/forgery/cross-domain)."""
    errors: list[dict] = []
    base_obj = base if isinstance(base, Mapping) else {}
    package = base_obj.get("package")
    package_type = base_obj.get("package_type")
    history_paths = (
        "PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md")
    history_roles = (
        "history_pointer", "history_index_marker", "state_file",
        "state_md", "project_context_domain")
    base_keys: set[tuple[str, str]] = set()
    if isinstance(base_active_expected, Mapping):
        for item in base_active_expected.get("items") or []:
            if isinstance(item, Mapping):
                base_keys.add(
                    (str(item.get("path")), str(item.get("role"))))
    prev_event_seq = base_obj.get("event_seq", base_obj.get("seq"))
    prev_summary = base_obj.get("summary_sha256")
    prev_overlay_sha = base_obj.get("overlay_sha256")
    if not isinstance(events, list):
        return [_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                     "events must be a list")]
    for index, event in enumerate(events):
        if not isinstance(event, Mapping):
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "event must be object", [str(index)]))
            continue
        overlay = event.get("resummarize_overlay")
        if overlay is None:
            continue
        loc = f"events[{index}].resummarize_overlay"
        if not isinstance(overlay, Mapping):
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay must be object", [loc]))
            continue
        ev_type = event.get("event_type")
        if ev_type not in ("archive_resummarize", "history_resummarize"):
            errors.append(_err(archive_contract.E_ARCHIVE_EVENT_FAMILY,
                               "overlay only allowed on resummarize events",
                               [loc]))
        if event.get("package_type") == "records" or \
                overlay.get("package_type") == "records":
            errors.append(_err(archive_contract.E_ARCHIVE_EVENT_FAMILY,
                               "records packages have no resummarize/overlay",
                               [loc]))
            continue
        if package is not None and event.get("package") != package:
            errors.append(_err(archive_contract.E_ARCHIVE_EVENT_FAMILY,
                               "cross-package overlay rejected", [loc]))
        if package_type is not None and event.get("package_type") != package_type:
            errors.append(_err(archive_contract.E_ARCHIVE_EVENT_FAMILY,
                               "cross-domain package_type overlay rejected",
                               [loc]))
        if overlay.get("package_type") != event.get("package_type"):
            errors.append(_err(archive_contract.E_ARCHIVE_EVENT_FAMILY,
                               "overlay package_type mismatch", [loc]))
        parent_seq = overlay.get("parent_event_seq")
        expected_seq = overlay.get("expected_event_seq")
        ev_seq = event.get("seq")
        if not isinstance(parent_seq, int) or not isinstance(expected_seq, int) \
                or not isinstance(ev_seq, int):
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay seq fields invalid", [loc]))
            continue
        if parent_seq >= expected_seq or expected_seq != ev_seq:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay parent/expected/event seq mismatch",
                               [loc]))
        if prev_event_seq is not None and parent_seq != prev_event_seq:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay parent_event_seq chain mismatch",
                               [loc]))
        if prev_overlay_sha is not None and \
                overlay.get("parent_overlay_sha256") != prev_overlay_sha:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay parent_overlay_sha256 chain mismatch",
                               [loc]))
        if prev_overlay_sha is None and overlay.get("parent_overlay_sha256") is not None:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "first overlay parent_overlay_sha256 must be null",
                               [loc]))
        old_sum = overlay.get("old_summary_sha256")
        new_sum = overlay.get("summary_sha256")
        if not archive_contract._is_hex64(old_sum) or \
                not archive_contract._is_hex64(new_sum):
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay summary hashes invalid", [loc]))
        if prev_summary is not None and old_sum != prev_summary:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay old_summary_sha256 does not match "
                               "previous summary (rollback/forgery rejected)",
                               [loc]))
        if old_sum == new_sum:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "overlay summary must change", [loc]))
        approval = overlay.get("approval")
        approval_errors = archive_contract.validate_approval(approval)
        if approval_errors:
            errors.extend(approval_errors)
        if event.get("approval") != approval:
            errors.append(_err(archive_contract.E_ARCHIVE_APPROVAL_MISSING,
                               "overlay approval must equal event approval",
                               [loc]))
        if event.get("old_summary_sha256") is not None and \
                event.get("old_summary_sha256") != old_sum:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "event old_summary_sha256 mismatch", [loc]))
        if event.get("summary_sha256") is not None and \
                event.get("summary_sha256") != new_sum:
            errors.append(_err(archive_contract.E_ARCHIVE_LOG_CHAIN,
                               "event summary_sha256 mismatch", [loc]))
        ae_errors = archive_contract.validate_active_expected(
            overlay.get("active_expected"))
        errors.extend(ae_errors)
        # Domain/path/role validation for overlay targets: target domain only,
        # protected/cross-domain paths fail closed.
        ae_obj = overlay.get("active_expected")
        if isinstance(ae_obj, Mapping):
            for idx, item in enumerate(ae_obj.get("items") or []):
                if not isinstance(item, Mapping):
                    continue
                raw_path = item.get("path")
                role = item.get("role")
                iloc = f"{loc}.active_expected.items[{idx}]"
                protected = archive_contract.is_protected_path(
                    root if root is not None else ".", raw_path,
                    mode=str(package_type or event.get("package_type") or ""))
                phase_meta_allowed = (
                    package_type == "phase"
                    and (str(raw_path), str(role)) in base_keys
                    and str(raw_path).startswith("PhysGo/phases/"))
                if protected.get("protected") and not phase_meta_allowed:
                    errors.append(_err(
                        archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "overlay active_expected path outside target domain "
                        "or protected",
                        [f"{iloc}:{raw_path}"]))
                    continue
                if package_type == "history":
                    if raw_path not in history_paths or role not in history_roles:
                        errors.append(_err(
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                            "history overlay active_expected target outside "
                            "shared allowed domain",
                            [f"{iloc}:{raw_path}"]))
                elif package_type == "phase" and base_keys:
                    if (str(raw_path), str(role)) not in base_keys:
                        errors.append(_err(
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                            "phase overlay active_expected adds/changes "
                            "outside base target domain",
                            [f"{iloc}:{raw_path}"]))
        prev_event_seq = ev_seq
        prev_summary = new_sum
        prev_overlay_sha = archive_contract.sha256_canonical(dict(overlay))
    return errors


# ─── Phase apply active model-A target bundle / F03 domain helpers ──────────


def phase_archive_ref(core: Mapping[str, Any], package: str) -> dict:
    """Derive the immutable archive_ref from manifest_core (no self hash)."""
    core_sha = archive_contract.sha256_canonical(core)
    phase = core.get("phase") if isinstance(core.get("phase"), Mapping) else {}
    ref = {
        "schema_version": 1,
        "package": package,
        "package_type": "phase",
        "manifest_sha256": core_sha,
        "archived_at": phase.get("archived_at") or core.get("created_at") or _now_iso(),
        "verification_status": core.get("verification_status") or "verified",
    }
    if core.get("unaccepted_archive"):
        ref["unaccepted_archive"] = True
    return ref


def _phase_section_bounds(lines: list[str], phase: str) -> tuple[int, int] | None:
    pat = re.compile(r"^##\s+Phase\s+" + re.escape(phase) + r"(?:\D|$)")
    start = None
    for i, line in enumerate(lines):
        if start is None:
            if pat.match(line.strip()):
                start = i
        else:
            m = re.match(r"^(#{1,2})\s+", line.strip())
            if m:
                return start, i
    if start is not None:
        return start, len(lines)
    return None


def project_context_domain_projection(data: bytes | str, package: str,
                                      phase: str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    lines = raw.decode("utf-8", errors="replace").splitlines()
    bounds = _phase_section_bounds(lines, phase)
    section = "\n".join(lines[bounds[0]:bounds[1]]) if bounds else ""
    return archive_contract.sha256_canonical({
        "package": package, "phase": phase, "section": section})


def transform_project_context_apply(original: bytes | str, *, phase: str,
                                    package: str, phase_dir_name: str,
                                    archive_ref: Mapping[str, Any]) -> bytes:
    raw = original.encode("utf-8") if isinstance(original, str) else bytes(original)
    lines = raw.decode("utf-8", errors="replace").splitlines()
    block = [
        f"## Phase {phase}（已归档 → 见 {package}）",
        "",
        f"- archive_ref: package={package} "
        f"manifest_sha256={archive_ref.get('manifest_sha256')}",
        f"- phase_context: {package}/files/phase/{phase_dir_name}/{phase}-CONTEXT.md",
    ]
    bounds = _phase_section_bounds(lines, phase)
    if bounds is not None:
        lines[bounds[0]:bounds[1]] = block
    else:
        if lines and lines[-1].strip():
            lines.append("")
        lines.extend(block)
    return ("\n".join(lines).rstrip("\n") + "\n").encode("utf-8")


def _replace_context_section(current_lines: list[str], orig_lines: list[str],
                             phase: str) -> list[str]:
    cur_bounds = _phase_section_bounds(current_lines, phase)
    orig_bounds = _phase_section_bounds(orig_lines, phase)
    orig_block = (orig_lines[orig_bounds[0]:orig_bounds[1]]
                  if orig_bounds is not None else [])
    if cur_bounds is None:
        if not orig_block:
            return list(current_lines)
        lines = list(current_lines)
        if lines and lines[-1].strip():
            lines.append("")
        lines.extend(orig_block)
        return lines
    lines = list(current_lines)
    lines[cur_bounds[0]:cur_bounds[1]] = orig_block
    return lines


def merge_project_context(current: bytes | str, b_orig: bytes | str, *,
                          phase: str) -> bytes:
    cur_lines = (current.encode("utf-8") if isinstance(current, str)
                 else bytes(current)).decode("utf-8", errors="replace").splitlines()
    orig_lines = (b_orig.encode("utf-8") if isinstance(b_orig, str)
                  else bytes(b_orig)).decode("utf-8", errors="replace").splitlines()
    merged = _replace_context_section(cur_lines, orig_lines, phase)
    return ("\n".join(merged).rstrip("\n") + "\n").encode("utf-8")


def _parse_state_bytes(data: bytes | str) -> dict:
    raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    obj = json.loads(raw.decode("utf-8"))
    if not isinstance(obj, dict):
        raise ValueError("state JSON must be an object")
    return obj


def _state_bytes(state: Mapping[str, Any]) -> bytes:
    return (json.dumps(state, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _is_archived_target_entry(entry: Any, package: str, phase: str) -> bool:
    if not isinstance(entry, Mapping) or entry.get("archived") is not True:
        return False
    ref = entry.get("archive_ref")
    if not isinstance(ref, Mapping) or ref.get("package") != package:
        return False
    entry_phase = _norm_phase(entry.get("phase"))
    return entry_phase == phase


def state_domain_projection(data: bytes | str, package: str,
                            phase: str) -> str | None:
    try:
        state = _parse_state_bytes(data)
    except (ValueError, UnicodeDecodeError):
        return None
    archived_phases = state.get("archived_phases")
    phase_entry = (archived_phases.get(phase)
                   if isinstance(archived_phases, Mapping) else None)
    archived_decisions = [
        e for e in (state.get("decisions") or [])
        if _is_archived_target_entry(e, package, phase)]
    archived_results = [
        e for e in (state.get("intermediate_results") or [])
        if _is_archived_target_entry(e, package, phase)]
    return archive_contract.sha256_canonical({
        "package": package,
        "phase": phase,
        "archived_phases_entry": phase_entry,
        "decisions": archived_decisions,
        "intermediate_results": archived_results,
    })


def state_md_domain_projection(data: bytes | str, package: str,
                               phase: str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    lines = [
        line.strip() for line in raw.decode("utf-8", errors="replace").splitlines()
        if f"[archived {package}]" in line
    ]
    return archive_contract.sha256_canonical({
        "package": package, "phase": phase, "lines": sorted(lines)})


def domain_projection_sha(path: str, data: bytes | str, *, package: str,
                          phase: str, domain_name: str | None = None) -> str | None:
    name = domain_name or ""
    kind = name.split(":", 1)[0] if name else ""
    if not kind:
        if path == "PhysGo/state.json":
            kind = "state_file"
        elif path == "PhysGo/STATE.md":
            kind = "state_md"
        elif path == "PhysGo/CONTEXT.md":
            kind = "project_context_domain"
    if kind in ("state_file", "state_domain"):
        return state_domain_projection(data, package, phase)
    if kind == "state_md":
        return state_md_domain_projection(data, package, phase)
    if kind == "project_context_domain":
        return project_context_domain_projection(data, package, phase)
    return None


def _domain_name(kind: str, package: str, phase: str) -> str:
    return f"{kind}:{package}:{phase}"


def parse_domain_name(name: Any) -> tuple[str | None, str | None, str | None]:
    if not isinstance(name, str) or name.count(":") < 2:
        return None, None, None
    kind, package, phase = name.split(":", 2)
    return kind or None, package or None, phase or None


def transform_state_apply(original_state: bytes | str, *, phase: str,
                          package: str, archive_ref: Mapping[str, Any],
                          original_state_sha256: str,
                          verification_status: str = "verified",
                          unaccepted_archive: bool = False,
                          selected: Any = None) -> dict:
    state = _parse_state_bytes(original_state)
    selection = select_state_entries(state, phase, selected=selected)
    if not selection.get("ok"):
        raise ValueError(selection.get("error") or "state selection failed")
    new_state = copy.deepcopy(state)
    all_ids: list[str] = []
    for list_name in ("decisions", "intermediate_results"):
        records = state.get(list_name)
        if not isinstance(records, list):
            continue
        selected_by_index = {
            item["original_index"]: item
            for item in selection["selected"].get(list_name, [])}
        out_list: list[Any] = []
        for index, entry in enumerate(records):
            sel = selected_by_index.get(index)
            if sel is None:
                out_list.append(copy.deepcopy(entry))
                continue
            summary = (entry.get("summary") if list_name == "decisions"
                       else entry.get("description"))
            if list_name == "intermediate_results" and not isinstance(summary, str):
                summary = entry.get("summary")
            rendered = render_archived_state_entry(
                list_name, entry, archive_ref=archive_ref, summary=summary,
                entry_id=sel.get("entry_id"), original_entry_sha256=sel.get(
                    "original_entry_sha256"),
                original_index=index)
            out_list.append(rendered)
            all_ids.append(sel["entry_id"])
        new_state[list_name] = out_list
    archived_phases = new_state.get("archived_phases")
    if not isinstance(archived_phases, dict):
        archived_phases = {}
        new_state["archived_phases"] = archived_phases
    archived_phases[phase] = build_archived_phases_entry(
        archive_ref, original_state_sha256=original_state_sha256,
        entry_ids=all_ids, verification_status=verification_status,
        unaccepted_archive=unaccepted_archive)
    new_bytes = _state_bytes(new_state)
    return {
        "state": new_state,
        "bytes": new_bytes,
        "entry_ids": all_ids,
        "domain_sha256": state_domain_projection(new_bytes, package, phase),
        "original_entry_ids": selection.get("archived_entry_ids") or {},
    }


def transform_state_md_apply(original_state_md: bytes | str,
                             old_state: Mapping[str, Any],
                             new_state: Mapping[str, Any]) -> bytes:
    from . import state_ops
    raw = (original_state_md.encode("utf-8")
           if isinstance(original_state_md, str) else bytes(original_state_md))
    lines = raw.decode("utf-8", errors="replace").splitlines()
    for section, key, render in state_ops.LIST_SECTIONS:
        old_bullets = [render(r) for r in (old_state.get(key) or [])]
        new_bullets = [render(r) for r in (new_state.get(key) or [])]
        lines = state_ops._apply_set_mirror_lines(
            lines, section, set(old_bullets), new_bullets)
    return ("\n".join(lines).rstrip("\n") + "\n").encode("utf-8")


def merge_state(current: bytes | str, b_orig: bytes | str, *,
                phase: str) -> dict:
    """F03 --merge for state.json: restore target phase domain, keep U."""
    cur_state = _parse_state_bytes(current)
    orig_state = _parse_state_bytes(b_orig)
    merged = copy.deepcopy(cur_state)
    # Determine which original entries belong to the target phase using the
    # same deterministic selection rule as apply.
    selection = select_state_entries(orig_state, phase)
    selected_indices: dict[str, set[int]] = {
        "decisions": set(), "intermediate_results": set()}
    if selection.get("ok"):
        for list_name in selected_indices:
            selected_indices[list_name] = {
                item["original_index"]
                for item in selection["selected"].get(list_name, [])}
    matches: list[str] = []
    for list_name in ("decisions", "intermediate_results"):
        cur_list = list(merged.get(list_name) or [])
        kept = [e for e in cur_list
                if not _is_archived_target_entry(e, None, phase)
                and not (isinstance(e, Mapping) and e.get("archived") is True
                         and isinstance(e.get("archive_ref"), Mapping)
                         and isinstance(e.get("archive_ref"), Mapping)
                         and str(e["archive_ref"].get("package", "")).startswith("phases/")
                         and _norm_phase(e.get("phase")) == phase)]
        orig_list = orig_state.get(list_name) or []
        existing_orig = {
            archive_contract.sha256_canonical(e): e for e in kept
            if isinstance(e, Mapping)}
        restored_entries = []
        for index in sorted(selected_indices[list_name]):
            if index >= len(orig_list):
                continue
            orig_entry = orig_list[index]
            key = archive_contract.sha256_canonical(orig_entry)
            if key in existing_orig:
                continue
            restored_entries.append(copy.deepcopy(orig_entry))
        matches.append(f"{list_name}:{len(restored_entries)}")
        merged[list_name] = kept + restored_entries
    archived_phases = merged.get("archived_phases")
    if isinstance(archived_phases, dict):
        archived_phases.pop(phase, None)
        if not archived_phases and "archived_phases" not in orig_state:
            merged.pop("archived_phases", None)
    return {
        "state": merged,
        "bytes": _state_bytes(merged),
        "restored_entries": matches,
    }


def merge_state_md(current_state_md: bytes | str,
                   current_state: Mapping[str, Any],
                   merged_state: Mapping[str, Any]) -> bytes:
    return transform_state_md_apply(
        current_state_md, current_state, merged_state)


def build_phase_apply_bundle(originals: Mapping[str, Any], *,
                             package: str, core: Mapping[str, Any],
                             approval_summary: Any = None) -> dict:
    """Build deterministic model-A active targets + active_expected (pure)."""
    ref = phase_archive_ref(core, package)
    phase = str(core["phase"]["number"])
    dir_name = str(core["phase"]["dir_name"])
    phase_dir_rel = f"PhysGo/phases/{dir_name}"
    verification = core.get("verification_status") or "verified"
    unaccepted = bool(core.get("unaccepted_archive"))
    archived_at = ref["archived_at"]
    core_sha = ref["manifest_sha256"]
    texts = originals.get("texts") or {}
    targets: dict[str, dict[str, Any]] = {}
    active_items: list[dict] = []

    def _add_target(rel: str, data: bytes, *, mode: int = 0o644,
                    mtime_ns: int | None = None) -> None:
        targets[rel] = {
            "path": rel, "data": data, "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data), "mode": int(mode),
            "mtime_ns": int(mtime_ns) if mtime_ns is not None else None,
        }

    meta_stub = render_phase_meta_stub(
        originals.get("meta") or {}, ref, archived_at=archived_at)
    meta_bytes = archive_contract.canonical_json(meta_stub) + b"\n"
    _add_target(f"{phase_dir_rel}/.physgo-phase.json", meta_bytes)
    active_items.append({
        "path": f"{phase_dir_rel}/.physgo-phase.json", "role": "phase_meta",
        "kind": "exact_stub", "sha256": hashlib.sha256(meta_bytes).hexdigest(),
        "summary_sha256": None, "marker": None, "domain": None,
        "active_after_sha256": None, "reconstruct": "phase_meta",
    })
    phase_index = core.get("phase_index") or {}
    status_sha = originals.get("status_sha256")
    if not isinstance(status_sha, str):
        status_sha = archive_contract.sha256_canonical(originals.get("status") or {})
    compact = render_compact_status(
        originals.get("status") or {}, archive_ref=ref,
        phase_index=phase_index, original_status_sha256=status_sha,
        active_updated_at=archived_at, verification_status=verification,
        unaccepted_archive=unaccepted)
    status_bytes = archive_contract.canonical_json(compact) + b"\n"
    _add_target(f"{phase_dir_rel}/.physgo-status.json", status_bytes)
    active_items.append({
        "path": f"{phase_dir_rel}/.physgo-status.json",
        "role": "phase_status", "kind": "exact_stub",
        "sha256": hashlib.sha256(status_bytes).hexdigest(),
        "summary_sha256": None, "marker": None, "domain": None,
        "active_after_sha256": None, "reconstruct": "phase_status",
    })
    plan_ids = list(phase_index.get("declared_plans") or [])
    for suffix, renderer, role, label in (
            ("PLAN", render_plan_stub, "phase_plan", "PLAN"),
            ("CONTEXT", render_context_stub, "phase_context", "CONTEXT"),
            ("SUMMARY", render_summary_stub, "phase_summary", "SUMMARY")):
        text = texts.get(f"{phase}-{suffix}.md")
        if text is None:
            continue
        stub = renderer(
            text, package=package, manifest_sha256=core_sha,
            archived_at=archived_at, verification_status=verification,
            plan_ids=plan_ids, phase_number=phase)
        rel = f"{phase_dir_rel}/{phase}-{suffix}.md"
        stub_bytes = stub["content"].encode("utf-8")
        _add_target(rel, stub_bytes)
        active_items.append({
            "path": rel, "role": role, "kind": "exact_stub",
            "sha256": hashlib.sha256(stub_bytes).hexdigest(),
            "summary_sha256": stub["summary_sha256"],
            "marker": copy.deepcopy(stub["marker"]),
            "domain": None, "active_after_sha256": None, "reconstruct": "exact",
        })
    disc_text = originals.get("discussion_text")
    if disc_text is not None:
        raw_paths = list(originals.get("raw_paths") or [])
        package_ref = {
            "schema_version": 1,
            "package": package, "package_type": "phase",
            "manifest_sha256": core_sha, "archived_at": archived_at,
            "verification_status": verification,
            "phase": phase, "phase_dir_name": dir_name,
            "raw_paths": raw_paths,
        }
        disc_bytes, disc_summary, disc_marker = render_discussion_stub(
            disc_text, package_ref, approval_summary=approval_summary)
        rel = f"{phase_dir_rel}/{phase}-DISCUSSION.md"
        _add_target(rel, disc_bytes)
        active_items.append({
            "path": rel, "role": "phase_discussion",
            "kind": "exact_stub",
            "sha256": hashlib.sha256(disc_bytes).hexdigest(),
            "summary_sha256": disc_summary,
            "marker": copy.deepcopy(disc_marker),
            "domain": None, "active_after_sha256": None, "reconstruct": "exact",
        })
    active_bytes = originals.get("active_bytes") or {}
    state_raw = active_bytes.get("PhysGo/state.json")
    state_md_raw = active_bytes.get("PhysGo/STATE.md")
    context_raw = active_bytes.get("PhysGo/CONTEXT.md")
    old_state = None
    new_state = None
    if isinstance(state_raw, (bytes, bytearray, str)):
        state_raw_b = (state_raw.encode("utf-8") if isinstance(state_raw, str)
                       else bytes(state_raw))
        old_state = _parse_state_bytes(state_raw_b)
        state_out = transform_state_apply(
            state_raw_b, phase=phase, package=package, archive_ref=ref,
            original_state_sha256=hashlib.sha256(state_raw_b).hexdigest(),
            verification_status=verification,
            unaccepted_archive=unaccepted)
        new_state = state_out["state"]
        _add_target("PhysGo/state.json", state_out["bytes"])
        active_items.append({
            "path": "PhysGo/state.json", "role": "state_file",
            "kind": "shared_domain", "sha256": None, "summary_sha256": None,
            "marker": None,
            "domain": {
                "name": _domain_name("state_file", package, phase),
                "sha256": state_out["domain_sha256"],
                "entry_ids": list(state_out["entry_ids"]),
                "section_id": phase,
                "baseline_sha256": hashlib.sha256(state_raw_b).hexdigest(),
            },
            "active_after_sha256": None, "reconstruct": "domain_only",
        })
    if isinstance(state_md_raw, (bytes, bytearray, str)):
        state_md_b = (state_md_raw.encode("utf-8") if isinstance(state_md_raw, str)
                      else bytes(state_md_raw))
        md_old = old_state if old_state is not None else {}
        md_new = new_state if new_state is not None else md_old
        new_md = transform_state_md_apply(state_md_b, md_old, md_new)
        _add_target("PhysGo/STATE.md", new_md)
        active_items.append({
            "path": "PhysGo/STATE.md", "role": "state_md",
            "kind": "shared_domain", "sha256": None, "summary_sha256": None,
            "marker": None,
            "domain": {
                "name": _domain_name("state_md", package, phase),
                "sha256": state_md_domain_projection(new_md, package, phase),
                "entry_ids": [], "section_id": phase,
                "baseline_sha256": hashlib.sha256(state_md_b).hexdigest(),
            },
            "active_after_sha256": None, "reconstruct": "domain_only",
        })
    if isinstance(context_raw, (bytes, bytearray, str)):
        ctx_b = (context_raw.encode("utf-8") if isinstance(context_raw, str)
                 else bytes(context_raw))
        new_ctx = transform_project_context_apply(
            ctx_b, phase=phase, package=package,
            phase_dir_name=dir_name, archive_ref=ref)
        _add_target("PhysGo/CONTEXT.md", new_ctx)
        active_items.append({
            "path": "PhysGo/CONTEXT.md", "role": "project_context_domain",
            "kind": "shared_domain", "sha256": None, "summary_sha256": None,
            "marker": None,
            "domain": {
                "name": _domain_name("project_context_domain", package, phase),
                "sha256": project_context_domain_projection(
                    new_ctx, package, phase),
                "entry_ids": [], "section_id": phase,
                "baseline_sha256": hashlib.sha256(ctx_b).hexdigest(),
            },
            "active_after_sha256": None, "reconstruct": "domain_only",
        })
    active_expected = {"schema_version": 1, "items": active_items}
    errors = archive_contract.validate_active_expected(active_expected)
    if errors:
        raise ValueError(f"invalid active_expected: {errors[0].get('error')}")
    return {
        "ref": ref,
        "targets": targets,
        "active_expected": active_expected,
        "state": new_state,
        "state_bytes": targets.get("PhysGo/state.json", {}).get("data"),
    }


def phase_originals_from_package(root: str | Path, package: str,
                                 envelope: Mapping[str, Any]) -> dict:
    """Reconstruct phase originals/inputs from an immutable package."""
    root_path = Path(root)
    core = envelope["manifest_core"]
    pkg_dir = root_path / "PhysGo" / "archived" / package
    phase = str(core["phase"]["number"])
    dir_name = str(core["phase"]["dir_name"])
    phase_dir_rel = f"PhysGo/phases/{dir_name}"
    items = core.get("items") or []
    files: dict[str, bytes] = {}
    for item in items:
        orig = item.get("original_path")
        arch = item.get("archive_path")
        if not isinstance(orig, str) or not isinstance(arch, str):
            continue
        try:
            files[orig] = (pkg_dir / arch).read_bytes()
        except OSError as exc:
            raise ValueError(f"archived original missing: {orig}") from exc
    def _json(rel: str) -> dict:
        raw = files.get(rel)
        if raw is None:
            return {}
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ValueError(f"invalid original JSON {rel}: {exc}") from exc
        return obj if isinstance(obj, dict) else {}
    meta = _json(f"{phase_dir_rel}/.physgo-phase.json")
    status = _json(f"{phase_dir_rel}/.physgo-status.json")
    status_sha = None
    for item in items:
        if item.get("original_path") == f"{phase_dir_rel}/.physgo-status.json":
            status_sha = item.get("sha256")
            break
    texts: dict[str, str] = {}
    for suffix in ("PLAN", "CONTEXT", "SUMMARY", "DISCUSSION"):
        rel = f"{phase_dir_rel}/{phase}-{suffix}.md"
        if rel in files:
            texts[f"{phase}-{suffix}.md"] = files[rel].decode(
                "utf-8", errors="replace")
    active_bytes = {}
    for rel in ("PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md"):
        if rel in files:
            active_bytes[rel] = files[rel]
    raw_paths = [
        item["original_path"] for item in items
        if isinstance(item.get("original_path"), str)
        and item["original_path"].startswith(f"{phase_dir_rel}/work/discussions/")]
    ref = phase_archive_ref(core, package)
    ref["archived_at"] = core["phase"].get("archived_at") or ref["archived_at"]
    return {
        "phase": phase, "phase_dir_name": dir_name,
        "meta": meta, "status": status, "status_sha256": status_sha,
        "texts": texts,
        "discussion_text": texts.get(f"{phase}-DISCUSSION.md"),
        "raw_paths": raw_paths,
        "active_bytes": active_bytes,
        "items": items,
    }


def reconstruct_phase_apply_targets(root: str | Path, package: str,
                                    envelope: Mapping[str, Any]) -> dict:
    originals = phase_originals_from_package(root, package, envelope)
    return build_phase_apply_bundle(
        originals, package=package, core=envelope["manifest_core"])


def render_resummarized_summary_stub(
        original_text: str | bytes, *, package: str, manifest_sha256: str,
        archived_at: str, verification_status: str,
        plan_ids: list[str], phase_number: str, reason: str,
        previous_summary_sha256: str) -> dict:
    """Deterministic re-summarized SUMMARY stub (new marker/summary sha)."""
    stub = render_summary_stub(
        original_text, package=package, manifest_sha256=manifest_sha256,
        archived_at=archived_at, verification_status=verification_status,
        plan_ids=plan_ids, phase_number=phase_number)
    body = stub["body"].rstrip("\n") + (
        "\n- resummarized: true"
        f"\n- previous_summary_sha256: `{previous_summary_sha256}`"
        f"\n- resummarize_reason: {reason}\n")
    return _render_md_stub(
        body, package=package, manifest_sha256=manifest_sha256,
        original_sha256=stub["marker"]["original_sha256"],
        archived_at=archived_at, verification_status=verification_status)


def effective_active_expected(envelope: Mapping[str, Any],
                              events: list[Mapping[str, Any]]) -> tuple[dict, dict | None]:
    """Merge latest resummarize overlay active_expected over base envelope."""
    base = envelope.get("active_expected") or {"schema_version": 1, "items": []}
    resum = [e for e in events
             if e.get("event_type") in ("archive_resummarize",
                                        "history_resummarize")
             and isinstance(e.get("resummarize_overlay"), Mapping)]
    if not resum:
        return copy.deepcopy(dict(base)), None
    keyed: dict[tuple[str, str], dict] = {}
    order: list[tuple[str, str]] = []
    for item in base.get("items") or []:
        if isinstance(item, Mapping):
            key = (str(item.get("path")), str(item.get("role")))
            if key not in keyed:
                order.append(key)
            keyed[key] = copy.deepcopy(dict(item))
    latest_overlay = None
    for event in resum:
        latest_overlay = event["resummarize_overlay"]
        overlay_ae = latest_overlay.get("active_expected") or {
            "schema_version": 1, "items": []}
        for item in overlay_ae.get("items") or []:
            if isinstance(item, Mapping):
                key = (str(item.get("path")), str(item.get("role")))
                if key not in keyed:
                    order.append(key)
                keyed[key] = copy.deepcopy(dict(item))
    overlay = latest_overlay
    return {"schema_version": 1, "items": [keyed[k] for k in order]}, overlay
