"""archive_readers — Part 6 W3a read-only archive projections for readers.

Pure/read-only projection helpers consumed by loader, next_action, misc_ops
(progress/suggest-next/resume/show-phase snapshot) and content alignment.
No writes, no locks, no work/raw body scans.
"""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path
from typing import Any, Mapping

from . import archive_contract
from . import archive_render as ar
from . import project_context as pc
from . import status_ops

RESTORE_HINT = "physgo archive phase plan --op restore --phase {phase}"


def _read_state(root: Path) -> dict:
    try:
        path = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
        if path.is_file() and not path.is_symlink():
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        pass
    return {}


def _read_json_file(path: Path) -> dict | None:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _phase_archive_info(root: str | Path, phase: Any) -> dict:
    root_path = Path(root)
    info = pc.find_phase(root_path, phase)
    if info is None:
        return {
            "phase": None,
            "info": None,
            "archived": False,
            "archive_ref": None,
            "archive_state": None,
            "meta": None,
            "status": None,
            "errors": [],
        }
    phase_number = info.get("padded_phase") or pc.phase_normalize(str(phase))
    phase_dir = root_path / info["phase_dir"]
    meta = _read_json_file(phase_dir / ".physgo-phase.json")
    status = None
    status_error = None
    try:
        status = status_ops.read_phase_status(root_path, phase)
    except Exception as exc:  # noqa: BLE001
        status_error = str(exc)
    state = _read_state(root_path)
    archived_phases = state.get("archived_phases")
    state_entry = (
        archived_phases.get(phase_number)
        if isinstance(archived_phases, Mapping) else None)
    errors: list[dict] = []
    meta_ref = meta.get("archive_ref") if isinstance(meta, Mapping) else None
    status_archive = status.get("archive") if isinstance(status, Mapping) else None
    status_ref = status_archive.get("ref") if isinstance(status_archive, Mapping) else None
    state_ref = state_entry.get("archive_ref") if isinstance(state_entry, Mapping) else None
    archived = bool(
        (isinstance(meta, Mapping) and meta.get("archived") is True)
        or meta_ref
        or (isinstance(status, Mapping) and status.get("archived") is True)
        or status_archive
        or state_entry
    )
    ref = meta_ref or status_ref or state_ref
    if ref is not None:
        ref_errors = archive_contract.validate_archive_ref(ref)
        if ref_errors:
            errors.extend(ref_errors)
        for other_label, other_ref in (
                ("status.archive.ref", status_ref),
                ("state.archived_phases.ref", state_ref)):
            if other_ref is not None and meta_ref is not None and other_ref != meta_ref:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": f"{other_label} disagrees with phase meta archive_ref",
                    "locator": other_label,
                    "locators": [other_label],
                })
    verification_status = None
    unaccepted_archive = False
    if isinstance(ref, Mapping):
        verification_status = ref.get("verification_status")
        if ref.get("unaccepted_archive") is True:
            unaccepted_archive = True
    if isinstance(status_archive, Mapping):
        verification_status = status_archive.get("verification_status") or verification_status
        if status_archive.get("unaccepted_archive") is True:
            unaccepted_archive = True
    if isinstance(state_entry, Mapping):
        verification_status = state_entry.get("verification_status") or verification_status
        if state_entry.get("unaccepted_archive") is True:
            unaccepted_archive = True
    archive_state = ar.archive_state_label(verification_status, unaccepted_archive) \
        if archived else None
    if status_error:
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"phase status invalid: {status_error}",
            "locator": f"{info['phase_dir']}/.physgo-status.json",
            "locators": [f"{info['phase_dir']}/.physgo-status.json"],
        })
    return {
        "phase": phase_number,
        "info": info,
        "phase_dir": info["phase_dir"],
        "padded_phase": phase_number,
        "archived": archived,
        "archive_ref": copy.deepcopy(ref) if isinstance(ref, Mapping) else None,
        "archive_state": archive_state,
        "verification_status": verification_status,
        "unaccepted_archive": unaccepted_archive,
        "meta": meta,
        "status": status,
        "state_entry": state_entry,
        "errors": errors,
    }


def is_phase_archived(root: str | Path, phase: Any) -> bool:
    return bool(_phase_archive_info(root, phase).get("archived"))


def phase_projection(root: str | Path, phase: Any) -> dict:
    """Read-only three-state projection for one phase (old projects unaffected)."""
    root_path = Path(root)
    info = _phase_archive_info(root_path, phase)
    if info.get("info") is None:
        return {
            "phase": None,
            "phase_found": False,
            "phase_archived": False,
            "archive_ref": None,
            "archive_state": None,
            "read_only": False,
            "write_allowed": True,
            "errors": [],
        }
    status = info.get("status") if isinstance(info.get("status"), Mapping) else {}
    archive_state = info.get("archive_state")
    archived = bool(info.get("archived"))
    phase_completed = (
        ar.phase_completed_projection(status, archive_state=archive_state)
        if archived else bool(_live_phase_completed(status)))
    plans_proj: dict[str, dict] = {}
    plans = status.get("plans") if isinstance(status.get("plans"), Mapping) else {}
    for key, entry in plans.items():
        if not isinstance(entry, Mapping):
            continue
        accepted = bool(
            isinstance(entry.get("acceptance"), Mapping)
            and entry["acceptance"].get("accepted_by_user") is True
            and entry["acceptance"].get("stale") is not True)
        completed = (
            ar.plan_completed_projection(entry, archive_state=archive_state)
            if archived else accepted)
        plans_proj[key] = {
            "plan_completed": completed,
            "accepted": accepted,
            "acceptance": copy.deepcopy(entry.get("acceptance")),
            "assessment": copy.deepcopy(entry.get("assessment")),
            "archive_ref": copy.deepcopy(entry.get("archive_ref")),
        }
    phase_dir = root_path / info["phase_dir"]
    padded = info.get("padded_phase") or ""
    discussion_path = phase_dir / f"{padded}-DISCUSSION.md"
    discussion = {
        "path": discussion_path.relative_to(root_path).as_posix(),
        "exists": discussion_path.is_file() and not discussion_path.is_symlink(),
        "archived": archived,
        "stub_only": archived,
        "raw_dir": (
            f"{info['phase_dir']}/work/discussions" if archived else None),
        "raw_read": False,
        "marker": None,
        "summary_sha256": None,
        "max_bytes_read": 0,
    }
    if discussion["exists"]:
        try:
            st = os.lstat(discussion_path)
            if st.st_size <= 65536:
                text = discussion_path.read_text(encoding="utf-8", errors="replace")
                discussion["max_bytes_read"] = len(text.encode("utf-8"))
                parsed = archive_contract.parse_marker(text)
                if parsed.get("ok"):
                    marker = parsed.get("marker") or {}
                    discussion["marker"] = {
                        "package": marker.get("package"),
                        "manifest_sha256": marker.get("manifest_sha256"),
                        "summary_sha256": marker.get("summary_sha256"),
                        "verification_status": marker.get("verification_status"),
                    }
                    discussion["summary_sha256"] = marker.get("summary_sha256")
        except (OSError, UnicodeError):
            pass
    return {
        "phase": info.get("phase"),
        "phase_found": True,
        "phase_dir": info.get("phase_dir"),
        "phase_archived": archived,
        "archive_ref": info.get("archive_ref"),
        "archive_state": archive_state,
        "verification_status": info.get("verification_status"),
        "unaccepted_archive": bool(info.get("unaccepted_archive")),
        "verification_label": (
            f"archived {archive_state}" if archived and archive_state else None),
        "phase_completed": phase_completed,
        "plans": plans_proj,
        "phase_acceptance": copy.deepcopy(status.get("phase_acceptance")),
        "close_history": copy.deepcopy(status.get("close_history") or []),
        "session": copy.deepcopy(status.get("session")),
        "archive": copy.deepcopy(status.get("archive")),
        "discussion": discussion,
        "read_only": archived,
        "write_allowed": not archived,
        "restore_hint": (
            RESTORE_HINT.format(phase=info.get("phase")) if archived else None),
        "errors": list(info.get("errors") or []),
    }


def _live_phase_completed(status: Mapping[str, Any]) -> bool:
    try:
        from . import next_action as na
        return bool(na.phase_completed({
            "status_exists": True, "status_valid": True,
            "status": dict(status),
        }))
    except Exception:  # noqa: BLE001
        return False


def core_archived_projection(root: str | Path,
                             state: Mapping[str, Any] | None = None) -> list[dict]:
    """List additive archived_phases projection from state.json (or root)."""
    root_path = Path(root)
    state_obj = state if isinstance(state, Mapping) else _read_state(root_path)
    archived = state_obj.get("archived_phases") if isinstance(state_obj, Mapping) else None
    if not isinstance(archived, Mapping):
        return []
    out: list[dict] = []
    for phase_key, entry in sorted(archived.items(), key=lambda kv: str(kv[0])):
        if not isinstance(entry, Mapping):
            out.append({
                "phase": str(phase_key),
                "archive_ref": None,
                "archive_state": None,
                "verification_status": None,
                "unaccepted_archive": False,
                "entry_ids": [],
                "archived_at": None,
                "errors": [{
                    "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    "error": "archived_phases entry must be object",
                }],
            })
            continue
        ref = entry.get("archive_ref")
        errors = archive_contract.validate_archive_ref(ref) if ref is not None else []
        verification_status = entry.get("verification_status")
        if verification_status is None and isinstance(ref, Mapping):
            verification_status = ref.get("verification_status")
        unaccepted = bool(entry.get("unaccepted_archive"))
        state_label = ar.archive_state_label(verification_status, unaccepted)
        out.append({
            "phase": str(phase_key),
            "archive_ref": copy.deepcopy(ref),
            "archive_state": state_label,
            "verification_status": verification_status,
            "unaccepted_archive": unaccepted,
            "original_state_sha256": entry.get("original_state_sha256"),
            "entry_ids": list(entry.get("entry_ids") or []),
            "archived_at": entry.get("archived_at"),
            "errors": errors,
        })
    return out


def next_action_archived_projection(root: str | Path, snapshot: Mapping[str, Any]) -> dict:
    """Derive read-only archived focus/all-archived notices from snapshot."""
    del root
    entries = snapshot.get("phases_status") if isinstance(snapshot, Mapping) else []
    entries = entries if isinstance(entries, list) else []
    archived_entries = [
        entry for entry in entries
        if isinstance(entry, Mapping) and entry.get("phase_archived") is True
    ]
    all_archived = bool(entries) and len(archived_entries) == len(
        [entry for entry in entries if isinstance(entry, Mapping)])
    position = snapshot.get("position") if isinstance(snapshot, Mapping) else None
    position = position if isinstance(position, Mapping) else {}
    current = position.get("current_phase")
    focus_entry = None
    if current:
        target = pc.phase_normalize(str(current)) if str(current) else None
        for entry in archived_entries:
            padded = entry.get("padded_phase") or pc.phase_normalize(
                str(entry.get("phase_number") or ""))
            if padded == target:
                focus_entry = entry
                break
    notice = None
    if focus_entry is not None:
        state = focus_entry.get("archive_state")
        if state == "unaccepted":
            kind = "archived_unaccepted"
        elif state == "unverified":
            kind = "archived_unverified"
        else:
            kind = "archived_focus"
        phase = focus_entry.get("padded_phase") or focus_entry.get("phase_number")
        notice = {
            "kind": kind,
            "phase": phase,
            "archive_ref": focus_entry.get("archive_ref"),
            "archive_state": state,
            "restore_hint": RESTORE_HINT.format(phase=phase),
            "requires_human": True,
            "write_allowed": False,
        }
    elif all_archived and not current:
        notice = {
            "kind": "all_phases_archived",
            "phase": None,
            "archive_ref": None,
            "archive_state": None,
            "restore_hint": RESTORE_HINT.format(phase="NN"),
            "requires_human": True,
            "write_allowed": False,
        }
    return {
        "has_archived": bool(archived_entries),
        "all_phases_archived": all_archived,
        "focus_archived": focus_entry is not None,
        "archive_notice": notice,
        "archived_phases": [
            {
                "phase": entry.get("padded_phase") or entry.get("phase_number"),
                "phase_dir": entry.get("phase_dir"),
                "archive_ref": entry.get("archive_ref"),
                "archive_state": entry.get("archive_state"),
                "phase_completed": entry.get("phase_completed"),
            } for entry in archived_entries
        ],
    }


def _iter_archive_packages(root: Path) -> list[tuple[str, str]]:
    """Shallow scan of new controlled namespaces (never recurses legacy)."""
    archived = root / "PhysGo" / "archived"
    packages: list[tuple[str, str]] = []
    if not archived.is_dir() or archived.is_symlink():
        return packages
    for ns_dir_name, package_type in (
            ("records", "records"), ("phases", "phase"), ("history", "history")):
        ns_dir = archived / ns_dir_name
        if not ns_dir.is_dir() or ns_dir.is_symlink():
            continue
        try:
            with os.scandir(ns_dir) as iterator:
                children = sorted(list(iterator), key=lambda e: e.name)
        except OSError:
            continue
        for child in children:
            if child.name.startswith(".") or child.is_symlink():
                continue
            if not child.is_dir(follow_symlinks=False):
                continue
            packages.append((package_type, f"{ns_dir_name}/{child.name}"))
    return packages


def archive_health_checks(root: str | Path) -> dict:
    """Read-only archive health checks/report items (W3b).

    Package/pointer/tamper failures are blockers (`checks ok=false`);
    unverified/unaccepted/restored states are explicit non-blocker report
    items; legacy/unmanaged/old-plan/removed entries are report-only and are
    never recursed. Pending/corrupt archive WAL is a blocker.
    """
    root_path = Path(root)
    checks: list[dict] = []
    report_items: list[dict] = []
    from . import archive_ops
    # pending/corrupt archive WAL blocker
    try:
        from . import wal_guard
        pending = wal_guard.archive_wal_pending(root_path)
    except Exception:  # noqa: BLE001
        from . import archive_tx
        pending = archive_tx._scan_pending_wal(
            root_path, kinds=("archive",))
    if pending:
        checks.append({
            "check": "archive WAL pending/blocker",
            "ok": False,
            "detail": f"存在未收敛 archive WAL（E_WAL_PENDING）：{len(pending)} 项",
        })
    archived = root_path / "PhysGo" / "archived"
    if not archived.exists():
        return {"checks": checks, "report_items": report_items}
    try:
        root_scan = archive_contract.classify_archive_root_entries(root_path)
    except Exception as exc:  # noqa: BLE001
        checks.append({
            "check": "archive root scan",
            "ok": False,
            "detail": f"archive root scan failed: {exc}",
        })
        return {"checks": checks, "report_items": report_items}
    if not root_scan.get("ok"):
        checks.append({
            "check": "archive root scan",
            "ok": False,
            "detail": root_scan.get("error") or "archive root scan failed",
        })
    for top in root_scan.get("entries") or []:
        kind = top.get("kind")
        if kind in ("legacy_unmanaged", "old_plan_package", "removed"):
            report_items.append({
                "check": "legacy archive report-only",
                "level": "report",
                "detail": f"{top.get('path')}: {kind} (read-only, not migrated)",
                "path": top.get("path"),
            })
    # Package integrity / state labels
    legacy_mode = False
    try:
        from . import state_ops as _state_ops
        legacy_mode = bool(_state_ops.state_validate(root_path).get("legacy_mode"))
    except Exception:  # noqa: BLE001
        legacy_mode = False
    verified_packages: dict[str, dict] = {}
    for package_type, package in _iter_archive_packages(root_path):
        verified = archive_ops.verify_package(root_path, package, deep=False)
        verified_packages[package] = verified
        if not verified.get("ok"):
            if legacy_mode and (
                    package_type == "history" or str(package).startswith("history/")):
                report_items.append({
                    "check": "legacy archive report-only",
                    "level": "report",
                    "detail": f"{package}: legacy package integrity not "
                              "enforced (read-only, not migrated)",
                    "path": package,
                })
                continue
            checks.append({
                "check": f"archive package {package}",
                "ok": False,
                "detail": (verified.get("error")
                           or verified.get("message") or "package verify failed"),
            })
            detail_text = json.dumps(verified, default=str)
            if ("active_expected" in detail_text
                    or "active stub" in detail_text
                    or "shared domain" in detail_text):
                checks.append({
                    "check": f"archive active_expected {package}",
                    "ok": False,
                    "detail": (verified.get("error")
                               or verified.get("message")
                               or "active_expected mismatch"),
                })
            continue
        lifecycle = verified.get("lifecycle")
        verification = verified.get("verification_status")
        unaccepted = bool(verified.get("unaccepted_archive"))
        state_label = ar.archive_state_label(verification, unaccepted)
        if lifecycle == "restored":
            state_label = "restored"
        checks.append({
            "check": f"archive package {package}",
            "ok": True,
            "detail": f"lifecycle={lifecycle}; state={state_label}",
        })
        if lifecycle != "restored" and state_label != "verified":
            report_items.append({
                "check": "archive state",
                "level": "report",
                "package": package,
                "archive_state": state_label,
                "lifecycle": lifecycle,
                "detail": f"{package}: {state_label} (not upgraded to verified)",
            })
        elif lifecycle == "restored":
            report_items.append({
                "check": "archive state",
                "level": "report",
                "package": package,
                "archive_state": "restored",
                "lifecycle": lifecycle,
                "detail": f"{package}: restored (package integrity only)",
            })
        # active_expected actual comparison for committed/resummarized packages
        if lifecycle in ("committed", "resummarized"):
            envelope, _raw, read_errors = archive_ops._read_package_manifest(
                root_path, package)
            if not read_errors and isinstance(envelope, Mapping):
                active_expected = envelope.get("active_expected") or {}
                if isinstance(active_expected, Mapping) and active_expected.get("items"):
                    ae_errors = ar.validate_active_expected_against_actual(
                        root_path, active_expected, lifecycle=lifecycle)
                    if ae_errors:
                        first = ae_errors[0]
                        checks.append({
                            "check": f"archive active_expected {package}",
                            "ok": False,
                            "detail": first.get("error")
                            or "active_expected mismatch",
                        })
    # Archived phase pointers (meta/status/state) must point to real packages
    for dir_name in sorted(pc.list_phases(root_path) or []):
        num = dir_name.split("-", 1)[0]
        normalized = pc.phase_normalize(num)
        proj = phase_projection(root_path, normalized)
        if proj.get("errors"):
            checks.append({
                "check": f"archive phase {normalized} pointer",
                "ok": False,
                "detail": "; ".join(
                    e.get("error") or e.get("error_code")
                    for e in proj["errors"][:3]),
            })
        if not proj.get("phase_archived"):
            continue
        ref = proj.get("archive_ref")
        package = ref.get("package") if isinstance(ref, Mapping) else None
        if not isinstance(package, str) or not package:
            checks.append({
                "check": f"archive phase {normalized} pointer",
                "ok": False,
                "detail": "archived phase missing archive_ref.package",
            })
            continue
        pkg_dir = archived / package
        if not pkg_dir.is_dir() or pkg_dir.is_symlink():
            checks.append({
                "check": f"archive phase {normalized} pointer",
                "ok": False,
                "detail": f"archive package missing: {package}",
            })
            continue
        if package not in verified_packages:
            verified_packages[package] = archive_ops.verify_package(
                root_path, package, deep=False)
        if verified_packages[package].get("ok"):
            checks.append({
                "check": f"archive phase {normalized} pointer",
                "ok": True,
                "detail": (
                    f"{package} ({proj.get('archive_state')}; "
                    f"lifecycle={verified_packages[package].get('lifecycle')})"),
            })
        state_label = proj.get("archive_state")
        if state_label in ("unverified", "unaccepted"):
            report_items.append({
                "check": "archive phase state",
                "level": "report",
                "phase": normalized,
                "package": package,
                "archive_state": state_label,
                "detail": f"phase {normalized} archived {state_label} "
                          "(preserved, not verified)",
            })
    return {"checks": checks, "report_items": report_items}
