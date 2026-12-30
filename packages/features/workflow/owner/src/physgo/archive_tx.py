"""archive_tx — Part 6 archive WAL / unified lock / owner tx / recovery.

Implements the W4a archive transaction engine under the canonical Part 1 A3/A4
interfaces (`wal_guard.archive_wal_pending` / `assert_no_pending_wal` /
`ArchiveOwnerTx`, `tx_lock.project_lock`, optional `section_ops` writes):

    - begin_transaction / stage_target_bytes / write_wal_pending /
      update_wal_step / atomic_publish_package / write_active_target_bytes /
      append_log_event / update_head_anchor / finalize_transaction
    - ArchiveTransaction implements wal_guard.ArchiveOwnerTx fields
      (tx_kind, tx_id, plan_sha256, base_log_seq, base_log_head_sha256,
      expected_event_type, expected_anchor) and methods
      assert_holder(root, lock_token) / authorizes(root, target_path,
      new_bytes_sha256)
    - verify_log_chain / detect_torn_tail / repair_log_torn_tail /
      quarantine_uncommitted_package / rollback_from_wal /
      forward_roll_from_wal / recover(root, apply=False)

Commit point = new family event line fsynced + ARCHIVE-HEAD anchor fsynced.
No second WAL name, no second transaction executor, no physical byte packing.
The W4c HistoryPlanProvider registration hook is preserved below.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tempfile
import threading
import base64
import copy
import functools
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from . import archive_contract
from . import tx_lock

ARCHIVE_WAL_GLOB = ".physgo-archive-wal-*.json"
ARCHIVE_WAL_PREFIX = ".physgo-archive-wal-"
HEAD_FILENAME = ".physgo-archive-head.json"
LOG_FILENAME = "ARCHIVE-LOG.jsonl"


class ArchiveTxError(RuntimeError):
    """Fail-closed archive transaction error carrying a stable error_code."""

    def __init__(self, error_code: str, message: str = "",
                 locators: list[str] | None = None, **details: Any) -> None:
        super().__init__(message or error_code)
        self.error_code = error_code
        self.message = message or error_code
        self.locators = list(locators or [])
        self.details = dict(details)

    def to_dict(self) -> dict:
        return {
            "ok": False,
            "error_code": self.error_code,
            "error": self.error_code,
            "message": self.message,
            "detail": self.message,
            "locators": list(self.locators),
            "errors": [{
                "error_code": self.error_code,
                "error": self.message,
                "locator": self.locators[0] if self.locators else None,
                "locators": list(self.locators),
            }],
        }


class ArchiveCrashInjected(RuntimeError):
    """Test-only injected crash marker (PHYSGO_ARCHIVE_CRASH_AFTER)."""


_ACTIVE_TXS: dict[str, "ArchiveTransaction"] = {}
_ACTIVE_GUARD = threading.Lock()
_ACTIVE_PHASE_WALS: set[str] = set()
_ACTIVE_PHASE_WAL_SCOPE_DEPTH = 0


def mark_active_phase_wal(path: str | Path) -> None:
    """Mark a phase transaction's own WAL as internally allowed (same-thread tx)."""
    _ACTIVE_PHASE_WALS.add(os.path.abspath(str(path)))


def unmark_active_phase_wal(path: str | Path) -> None:
    _ACTIVE_PHASE_WALS.discard(os.path.abspath(str(path)))


def phase_wal_scope(fn):
    """Scope active phase WAL self-exemption to one public operation only."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        global _ACTIVE_PHASE_WAL_SCOPE_DEPTH
        before = set(_ACTIVE_PHASE_WALS)
        _ACTIVE_PHASE_WAL_SCOPE_DEPTH += 1
        try:
            return fn(*args, **kwargs)
        finally:
            _ACTIVE_PHASE_WAL_SCOPE_DEPTH -= 1
            _ACTIVE_PHASE_WALS.difference_update(_ACTIVE_PHASE_WALS - before)
    return wrapper


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _root_path(root: str | Path) -> Path:
    path = Path(root)
    if path.name == "PhysGo" and path.is_dir():
        return path.parent
    return path


def _archived(root: Path) -> Path:
    return root / "PhysGo" / "archived"


def _wal_dir(root: Path) -> Path:
    return root / "PhysGo"


def _safe_rel(value: Any) -> tuple[bool, str | None]:
    return archive_contract._safe_rel(value)


def _sha_file(path: Path) -> str:
    return archive_contract.sha256_file(path)


def _fsync_dir(path: Path) -> None:
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _atomic_write_bytes(path: Path, data: bytes, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".physgo-tmp-", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
        _fsync_dir(path.parent)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _remove_tree(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink() or not path.is_dir():
        try:
            path.unlink()
        except OSError:
            pass
        return
    try:
        with os.scandir(path) as iterator:
            children = [Path(child.path) for child in iterator]
        for child in children:
            _remove_tree(child)
        try:
            os.rmdir(path)
        except OSError:
            pass
    except OSError:
        pass


def _maybe_crash(step: str) -> None:
    crash_after = os.environ.get("PHYSGO_ARCHIVE_CRASH_AFTER", "")
    if crash_after and step in [part.strip() for part in crash_after.split(",") if part.strip()]:
        raise ArchiveCrashInjected(f"injected archive crash after {step}")


def _canonical_obj_digest(obj: Any) -> str:
    return archive_contract.sha256_canonical(obj)


def _lock_path_resolved(root: Path) -> str:
    return str((root / "PhysGo" / ".physgo.lock").resolve())


def _lock_held_by_current_thread(root: Path) -> bool:
    try:
        key = _lock_path_resolved(root)
        registry = getattr(tx_lock, "_held", {})
        entry = registry.get(key)
        if entry and entry[0] > 0 and entry[2] == threading.get_ident():
            return True
    except Exception:  # noqa: BLE001
        pass
    return False


def _load_wal_guard():
    try:
        from . import wal_guard
        return wal_guard
    except Exception:  # noqa: BLE001
        return None


def _read_wal_doc(path: Path) -> tuple[dict | None, bool]:
    try:
        if path.is_symlink() or not path.is_file():
            return None, True
        text = path.read_text(encoding="utf-8")
        if not text.strip():
            return None, True
        doc = json.loads(text)
        if not isinstance(doc, dict) or not doc:
            return None, True
        return doc, False
    except (OSError, ValueError):
        return None, True


def _scan_pending_wal(root: Path, kinds=("close", "phase", "archive")) -> list[dict]:
    physgo = root / "PhysGo"
    if not physgo.is_dir():
        return []
    patterns = {
        "close": (".physgo-close-wal-*.json",),
        "phase": (".physgo-renumber-*.json", ".physgo-purge-pending-*.json"),
        "archive": (ARCHIVE_WAL_GLOB,),
    }
    records: list[dict] = []
    for kind in kinds:
        for pattern in patterns.get(kind, ()):
            for path in sorted(physgo.glob(pattern)):
                doc, corrupt = _read_wal_doc(path)
                records.append({
                    "kind": kind,
                    "path": str(path),
                    "relpath": path.relative_to(root).as_posix(),
                    "corrupt": corrupt,
                    "document": doc,
                })
    return records


def _assert_no_blocking_wal(root: Path, *, allow_archive_tx: Any = None) -> None:
    wal_guard = _load_wal_guard()
    if wal_guard is not None and callable(getattr(wal_guard, "assert_no_pending_wal", None)):
        try:
            wal_guard.assert_no_pending_wal(
                root,
                paths=None,
                kinds=("close", "phase", "archive"),
                allow_archive_tx=allow_archive_tx,
            )
            return
        except Exception as exc:  # noqa: BLE001
            raise ArchiveTxError(
                archive_contract.E_WAL_PENDING,
                str(exc) or "pending WAL blocks archive write",
                list(getattr(exc, "wal_paths", []) or []),
            ) from None
    # Stage-1 fallback before Part 1 merge: scan canonical WAL names.
    records = _scan_pending_wal(root)
    blocking = []
    for rec in records:
        if (rec["kind"] == "archive" and not rec["corrupt"]
                and allow_archive_tx is not None):
            try:
                if _wal_matches_owner_tx(rec["document"] or {}, allow_archive_tx):
                    continue
            except Exception:  # noqa: BLE001
                pass
        blocking.append(rec)
    if blocking:
        first = blocking[0]
        raise ArchiveTxError(
            archive_contract.E_WAL_PENDING,
            "pending WAL blocks archive write",
            [rec["path"] for rec in blocking],
            kind=first["kind"], corrupt=any(rec["corrupt"] for rec in blocking))


def _wal_matches_owner_tx(doc: Mapping[str, Any], tx: Any) -> bool:
    if not isinstance(doc, Mapping):
        return False
    identity = {
        "tx_kind": getattr(tx, "tx_kind", None),
        "tx_id": getattr(tx, "tx_id", None),
        "plan_sha256": getattr(tx, "plan_sha256", None),
        "base_log_seq": getattr(tx, "base_log_seq", None),
        "base_log_head_sha256": getattr(tx, "base_log_head_sha256", None),
        "expected_event_type": getattr(tx, "expected_event_type", None),
        "expected_anchor": getattr(tx, "expected_anchor", None),
    }
    if doc.get("tx_kind") != identity["tx_kind"]:
        return False
    if doc.get("tx_id") != identity["tx_id"]:
        return False
    if doc.get("plan_sha256") != identity["plan_sha256"]:
        return False
    if doc.get("base_log_seq") != identity["base_log_seq"]:
        return False
    if doc.get("base_log_head_sha256") != identity["base_log_head_sha256"]:
        return False
    expected_event = doc.get("expected_log_event")
    if isinstance(expected_event, Mapping):
        if expected_event.get("event_type") != identity["expected_event_type"]:
            return False
        if expected_event.get("tx_kind") != identity["expected_event_type"]:
            return False
    expected_anchor = doc.get("expected_head_anchor")
    if expected_anchor != identity["expected_anchor"]:
        return False
    return True


def _load_json_regular(path: Path) -> dict | None:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else None
    except (OSError, ValueError):
        return None


def archived_write_reason(root: str | Path, target_path: str | Path | None) -> str | None:
    """Return a read-only reason when target_path is archived/frozen."""
    if target_path is None:
        return None
    root_path = _root_path(root)
    physgo = root_path / "PhysGo"
    target = Path(target_path)
    if not target.is_absolute():
        raw = target.as_posix()
        if raw.startswith("PhysGo/"):
            target = root_path / target
        elif raw.startswith("PhysGo"):
            target = root_path / target
        else:
            target = physgo / target
    try:
        rel_parts = Path(os.path.abspath(str(target))).relative_to(
            Path(os.path.abspath(str(physgo)))).parts
    except ValueError:
        return None
    if not rel_parts:
        return None
    if rel_parts[0] == "archived":
        return "PhysGo/archived/** is read-only"
    if len(rel_parts) >= 2 and rel_parts[0] == "phases":
        phase_name = rel_parts[1]
        if phase_name.startswith("."):
            return None
        phase_dir = physgo / "phases" / phase_name
        meta = _load_json_regular(phase_dir / ".physgo-phase.json")
        if meta is not None and (
                meta.get("archived") is True
                or meta.get("archived") is not False
                and (meta.get("archived") or meta.get("archive_ref"))):
            return f"phase {phase_name} is archived"
        status = _load_json_regular(phase_dir / ".physgo-status.json")
        if status is not None and (
                status.get("archived") is True or status.get("archive")):
            return f"phase {phase_name} is archived"
    return None


def phase_is_archived(root: str | Path, phase: str | Path) -> bool:
    root_path = _root_path(root)
    physgo = root_path / "PhysGo"
    raw = str(phase)
    phase_dir = None
    if "/" in raw or raw.startswith("PhysGo/"):
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = root_path / candidate
        phase_dir = candidate
    else:
        try:
            num = f"{int(raw.split('.')[0]):02d}"
        except ValueError:
            num = raw
        phases_dir = physgo / "phases"
        if phases_dir.is_dir():
            for entry in sorted(phases_dir.iterdir()):
                if entry.name == raw or entry.name.startswith(num + "-") or entry.name == num:
                    phase_dir = entry
                    break
    if phase_dir is None:
        return False
    return archived_write_reason(root_path, phase_dir) is not None


def assert_phase_write_allowed(root: str | Path, phase: Any) -> None:
    """Reject writes attributed to an archived phase with E_PHASE_ARCHIVED."""
    if phase is None:
        return
    if phase_is_archived(root, phase):
        raise ArchiveTxError(
            archive_contract.E_PHASE_ARCHIVED,
            f"E_PHASE_ARCHIVED: phase {phase!r} is archived (read-only)",
            [str(phase)])


def assert_no_archive_wal_pending(root: str | Path) -> None:
    """Block entries that must not run while an archive WAL is pending."""
    root_path = _root_path(root)
    pending = _scan_pending_wal(root_path, kinds=("archive",))
    if pending:
        raise ArchiveTxError(
            archive_contract.E_WAL_PENDING,
            "pending archive WAL blocks write",
            [rec.get("path") for rec in pending])


def assert_archive_write_allowed(root: str | Path, target_path: str | Path | None = None,
                                 *, allow_archive_tx: Any = None,
                                 paths: list[str] | None = None) -> None:
    """Canonical barrier for active write entries (pending WAL + archived guard)."""
    root_path = _root_path(root)
    active_close_stamp = None
    try:
        from . import status_ops as _status_ops
        active_close_stamp = getattr(_status_ops, "_ACTIVE_CLOSE_STAMP", None)
    except Exception:  # noqa: BLE001
        active_close_stamp = None
    wal_guard = _load_wal_guard()
    _ACTIVE_PHASE_WALS.intersection_update(
        {path for path in _ACTIVE_PHASE_WALS if Path(path).exists()})
    skip_pending = False
    if active_close_stamp or (
            _ACTIVE_PHASE_WAL_SCOPE_DEPTH > 0 and _ACTIVE_PHASE_WALS):
        recs = _scan_pending_wal(root_path)
        remaining = [
            rec for rec in recs
            if not (rec["kind"] == "close" and active_close_stamp
                    and active_close_stamp in Path(rec["path"]).name)
            and not (rec["kind"] == "phase"
                     and _ACTIVE_PHASE_WAL_SCOPE_DEPTH > 0
                     and os.path.abspath(rec["path"]) in _ACTIVE_PHASE_WALS)
        ]
        if not remaining:
            skip_pending = True
    if not skip_pending:
        if wal_guard is not None and callable(getattr(wal_guard, "assert_no_pending_wal", None)):
            try:
                wal_guard.assert_no_pending_wal(
                    root_path,
                    paths=paths,
                    kinds=("close", "phase", "archive"),
                    allow_archive_tx=allow_archive_tx,
                )
            except Exception as exc:  # noqa: BLE001 - fail closed
                code = getattr(exc, "error_code", None) or archive_contract.E_WAL_PENDING
                raise ArchiveTxError(
                    archive_contract.E_WAL_PENDING if code == archive_contract.E_WAL_PENDING
                    else code,
                    str(exc) or "pending WAL blocks write",
                    list(getattr(exc, "wal_paths", []) or []),
                ) from None
        else:
            try:
                _assert_no_blocking_wal(root_path, allow_archive_tx=allow_archive_tx)
            except ArchiveTxError as exc:
                raise ArchiveTxError(
                    archive_contract.E_WAL_PENDING,
                    exc.message,
                    exc.locators or [],
                ) from None
    reason = archived_write_reason(root_path, target_path)
    if reason is not None:
        raise ArchiveTxError(
            archive_contract.E_PHASE_ARCHIVED,
            f"E_PHASE_ARCHIVED: {reason}",
            [str(target_path)] if target_path is not None else [],
        )


# ─── log / head helpers ─────────────────────────────────────────────────────


def _log_path(root: Path) -> Path:
    return _archived(root) / LOG_FILENAME


def _head_path(root: Path) -> Path:
    return _archived(root) / HEAD_FILENAME


def _parse_log_lines(raw: bytes) -> tuple[list[dict], bytes, list[dict], bool]:
    """Return (events, valid_prefix_bytes, errors, torn_tail)."""
    if not raw:
        return [], b"", [], False
    lines = raw.splitlines(keepends=True)
    events: list[dict] = []
    valid_prefix = bytearray()
    errors: list[dict] = []
    torn_tail = False
    prev: dict | None = None
    for index, line in enumerate(lines, start=1):
        is_last = index == len(lines)
        if not line.endswith(b"\n"):
            torn_tail = True
            if not errors:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
                    "error": "ARCHIVE-LOG tail line is not newline terminated",
                    "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
                })
            break
        try:
            event = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            if is_last:
                torn_tail = True
                code = archive_contract.E_ARCHIVE_LOG_TORN_TAIL
            else:
                code = archive_contract.E_ARCHIVE_LOG_CHAIN
            errors.append({
                "error_code": code,
                "error": f"invalid JSON line in ARCHIVE-LOG: {exc}",
                "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
            })
            break
        if not isinstance(event, dict):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL if is_last
                else archive_contract.E_ARCHIVE_LOG_CHAIN,
                "error": "ARCHIVE-LOG line is not a JSON object",
                "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
            })
            torn_tail = is_last
            break
        base_seq = prev["seq"] if prev else 0
        base_head = prev["event_sha256"] if prev else None
        ev_errors = archive_contract.validate_archive_log_event(
            event, prev=prev,
            expected_base={"seq": base_seq, "event_sha256": base_head})
        if ev_errors:
            for err in ev_errors:
                err.setdefault("locators", []).append(f"line:{index}")
            errors.extend(ev_errors)
            break
        events.append(event)
        valid_prefix.extend(line)
        prev = event
    return events, bytes(valid_prefix), errors, torn_tail


def _read_head(root: Path) -> tuple[dict | None, list[dict]]:
    path = _head_path(root)
    if not path.exists():
        return None, []
    if path.is_symlink():
        return None, [{
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "error": "ARCHIVE-HEAD is a symlink",
            "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
        }]
    try:
        raw = path.read_bytes()
        head = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return None, [{
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "error": f"ARCHIVE-HEAD invalid: {exc}",
            "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
        }]
    if (not isinstance(head, Mapping)
            or head.get("schema_version") != 1
            or not isinstance(head.get("seq"), int)
            or isinstance(head.get("seq"), bool)
            or not isinstance(head.get("event_sha256"), str)):
        return None, [{
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "error": "ARCHIVE-HEAD schema invalid",
            "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
        }]
    return dict(head), []


def verify_log_chain(root: str | Path, events: list[dict] | None = None) -> dict:
    """Verify ARCHIVE-LOG hash chain, seq/base continuity and head anchor."""
    root_path = _root_path(root)
    log_path = _log_path(root_path)
    if events is not None:
        prev = None
        for index, event in enumerate(events, start=1):
            base_seq = prev["seq"] if prev else 0
            base_head = prev["event_sha256"] if prev else None
            errs = archive_contract.validate_archive_log_event(
                event, prev=prev,
                expected_base={"seq": base_seq, "event_sha256": base_head})
            if errs:
                return {
                    "ok": False,
                    "error_code": errs[0].get("error_code")
                    or archive_contract.E_ARCHIVE_LOG_CHAIN,
                    "errors": errs,
                    "events": events[:index - 1],
                    "count": index - 1,
                }
            prev = event
        return {"ok": True, "errors": [], "events": list(events),
                "count": len(events), "head": None, "last_event": prev}
    if not log_path.exists():
        head, head_errors = _read_head(root_path)
        if head_errors:
            return {"ok": False, "error_code": head_errors[0]["error_code"],
                    "errors": head_errors, "events": [], "count": 0}
        if head is not None:
            return {
                "ok": False,
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "errors": [{
                    "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                    "error": "ARCHIVE-HEAD exists without ARCHIVE-LOG",
                    "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
                }],
                "events": [],
                "count": 0,
            }
        return {"ok": True, "errors": [], "events": [], "count": 0,
                "head": None, "last_event": None, "torn_tail": False}
    if log_path.is_symlink():
        return {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "errors": [{
                "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                "error": "ARCHIVE-LOG is a symlink",
                "locators": [f"PhysGo/archived/{LOG_FILENAME}"],
            }],
            "events": [], "count": 0,
        }
    raw = log_path.read_bytes()
    parsed_events, _prefix, errors, torn_tail = _parse_log_lines(raw)
    if errors:
        return {
            "ok": False,
            "error_code": errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_LOG_CHAIN,
            "errors": errors,
            "events": parsed_events,
            "count": len(parsed_events),
            "torn_tail": torn_tail,
        }
    head, head_errors = _read_head(root_path)
    if head_errors:
        return {"ok": False, "error_code": head_errors[0]["error_code"],
                "errors": head_errors, "events": parsed_events,
                "count": len(parsed_events)}
    if parsed_events:
        if head is None:
            return {
                "ok": False,
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "errors": [{
                    "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                    "error": "ARCHIVE-HEAD missing for nonempty ARCHIVE-LOG",
                    "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
                }],
                "events": parsed_events,
                "count": len(parsed_events),
            }
        last = parsed_events[-1]
        if head.get("seq") != last["seq"] or head.get("event_sha256") != last["event_sha256"]:
            return {
                "ok": False,
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "errors": [{
                    "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                    "error": "ARCHIVE-HEAD does not match last committed event",
                    "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
                }],
                "events": parsed_events,
                "count": len(parsed_events),
                "head": head,
            }
    elif head is not None:
        return {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "errors": [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "ARCHIVE-HEAD exists for empty log",
                "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
            }],
            "events": [],
            "count": 0,
            "head": head,
        }
    return {
        "ok": True,
        "errors": [],
        "events": parsed_events,
        "count": len(parsed_events),
        "head": head,
        "last_event": parsed_events[-1] if parsed_events else None,
        "torn_tail": False,
    }


def _write_head_anchor(root: Path, anchor: Mapping[str, Any]) -> None:
    _atomic_write_bytes(
        _head_path(root),
        archive_contract.canonical_json(dict(anchor)) + b"\n",
        0o644,
    )


def detect_torn_tail(root: str | Path) -> dict:
    """Detect torn/uncommitted tail bytes relative to the committed anchor."""
    root_path = _root_path(root)
    log_path = _log_path(root_path)
    if not log_path.exists():
        return {"ok": True, "torn_tail": False, "anchored_damage": False,
                "error_code": None, "anchor": None}
    raw = log_path.read_bytes()
    parsed_events, valid_prefix, errors, torn_tail = _parse_log_lines(raw)
    head, head_errors = _read_head(root_path)
    if head_errors:
        return {"ok": False, "torn_tail": torn_tail, "anchored_damage": True,
                "error_code": head_errors[0]["error_code"],
                "errors": head_errors, "anchor": None}
    anchor_seq = head.get("seq") if head else 0
    anchor_sha = head.get("event_sha256") if head else None
    if anchor_seq == 0:
        if head is None and parsed_events:
            return {
                "ok": False,
                "torn_tail": torn_tail,
                "anchored_damage": True,
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "errors": [{
                    "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                    "error": "ARCHIVE-HEAD missing for nonempty ARCHIVE-LOG",
                    "locators": [f"PhysGo/archived/{HEAD_FILENAME}"],
                }],
                "anchor": None,
            }
        # No committed events yet; any bytes are uncommitted tail.
        return {
            "ok": True,
            "torn_tail": bool(raw),
            "anchored_damage": False,
            "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL if raw else None,
            "errors": errors,
            "anchor": head,
            "anchor_event": None,
            "prefix_len": len(valid_prefix),
            "raw_len": len(raw),
            "uncommitted_tail": True if raw else False,
        }
    # Check committed anchor prefix exists and is intact.
    if len(parsed_events) < anchor_seq:
        return {
            "ok": False,
            "torn_tail": torn_tail,
            "anchored_damage": True,
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "errors": [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "anchored tail line missing/damaged",
                "locators": [f"PhysGo/archived/{LOG_FILENAME}"],
            }],
            "anchor": head,
        }
    anchor_event = parsed_events[anchor_seq - 1]
    if anchor_event.get("event_sha256") != anchor_sha:
        return {
            "ok": False,
            "torn_tail": torn_tail,
            "anchored_damage": True,
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "errors": [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "anchored event hash mismatch",
                "locators": [f"PhysGo/archived/{LOG_FILENAME}"],
            }],
            "anchor": head,
        }
    # Prefix through anchor must match valid prefix; bytes after anchor are
    # uncommitted tail (torn or complete uncommitted lines).
    prefix_lines = raw.splitlines(keepends=True)
    # compute byte offset of anchor line end
    offset = 0
    anchor_bytes_len = 0
    for i, line in enumerate(prefix_lines[:anchor_seq], start=1):
        offset += len(line)
        anchor_bytes_len = offset
    anchor_prefix = raw[:anchor_bytes_len]
    tail = raw[anchor_bytes_len:]
    uncommitted = bool(tail)
    repairable = uncommitted and len(parsed_events) >= anchor_seq
    return {
        "ok": True,
        "torn_tail": bool(torn_tail or uncommitted),
        "anchored_damage": False,
        "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL if uncommitted else None,
        "errors": errors if uncommitted else [],
        "anchor": head,
        "anchor_event": anchor_event,
        "prefix_len": anchor_bytes_len,
        "raw_len": len(raw),
        "uncommitted_tail": uncommitted,
        "repairable": repairable,
        "anchor_prefix_sha256": hashlib.sha256(anchor_prefix).hexdigest(),
    }


def _quarantine_dir(root: Path, stamp: str, name: str) -> Path:
    archived = _archived(root)
    archived.mkdir(parents=True, exist_ok=True)
    base = f".quarantine-{stamp}-{name}"
    candidate = archived / base
    index = 1
    while candidate.exists() or candidate.is_symlink():
        candidate = archived / f"{base}-{index}"
        index += 1
    return candidate


def quarantine_uncommitted_package(root: str | Path, tx_or_wal: Any,
                                   *, stamp: str | None = None) -> dict:
    """Move an uncommitted new package into hidden quarantine (never delete)."""
    root_path = _root_path(root)
    if isinstance(tx_or_wal, Mapping):
        target_package = tx_or_wal.get("target_package")
    else:
        target_package = getattr(tx_or_wal, "target_package", None)
    if not isinstance(target_package, str) or not target_package:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "quarantine requires target_package")
    ok, reason = _safe_rel(target_package)
    if not ok:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"unsafe package path: {reason}", [target_package])
    package_dir = _archived(root_path) / target_package
    if not os.path.lexists(package_dir):
        return {"ok": True, "quarantined": False, "path": None,
                "target_package": target_package}
    if package_dir.is_symlink() or not package_dir.is_dir():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SYMLINK,
            "target package is not a regular directory", [target_package])
    stamp_value = stamp or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    qdir = _quarantine_dir(root_path, stamp_value, Path(target_package).name)
    try:
        os.rename(package_dir, qdir)
        _fsync_dir(package_dir.parent)
    except OSError as exc:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            f"cannot quarantine uncommitted package: {exc}", [target_package])
    return {
        "ok": True,
        "quarantined": True,
        "path": qdir.relative_to(root_path).as_posix(),
        "target_package": target_package,
    }


# ─── ArchiveOwnerTx + transaction object ────────────────────────────────────


class ArchiveTransaction:
    """Held archive transaction implementing wal_guard.ArchiveOwnerTx."""

    def __init__(self, *, root: Path, plan: Mapping[str, Any], plan_sha256: str,
                 package_type: str, tx_kind: str, tx_id: str,
                 target_package: str, approval: Mapping[str, Any],
                 base_log_seq: int, base_log_head_sha256: str | None,
                 expected_log_event: dict, expected_head_anchor: dict,
                 target_bytes: list[dict], active_snapshots: list[dict],
                 source_move_list: list[dict], steps: dict, step_marker: dict,
                 staging_ref: str, created_at: str,
                 wal_path: Path) -> None:
        self.root = root
        self.plan = dict(plan)
        self.plan_sha256 = plan_sha256
        self.package_type = package_type
        self.tx_kind = tx_kind
        self.tx_id = tx_id
        self.target_package = target_package
        self.approval = dict(approval)
        self.base_log_seq = base_log_seq
        self.base_log_head_sha256 = base_log_head_sha256
        self.expected_log_event = dict(expected_log_event)
        self.expected_head_anchor = dict(expected_head_anchor)
        self.expected_event_type = tx_kind
        self.expected_anchor = dict(expected_head_anchor)
        self.target_bytes = list(target_bytes)
        self.active_snapshots = list(active_snapshots)
        self.source_move_list = list(source_move_list)
        self.steps = dict(steps)
        self.step_marker = dict(step_marker)
        self.staging_ref = staging_ref
        self.created_at = created_at
        self.wal_path = wal_path
        self.committed = False
        self.active = True
        self._lock_ctx = None
        self._lock_token = None
        self.require_package = tx_kind not in (
            "archive_log_repair", "archive_recover")
        self._closed = False

    @property
    def staging_dir(self) -> Path:
        return _archived(self.root) / Path(self.staging_ref).name

    def assert_holder(self, root: Any, lock_token: Any = None) -> None:
        if not self.active or self._closed:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "archive transaction is not active")
        other = _root_path(root)
        if os.path.abspath(str(other)) != os.path.abspath(str(self.root)):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "archive transaction root mismatch")
        if not self._lock_held():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "archive transaction project lock is not held")
        if lock_token is not None and self._lock_token is not None:
            if lock_token != self._lock_token:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "archive transaction lock token mismatch")

    def _lock_held(self) -> bool:
        with _ACTIVE_GUARD:
            if _ACTIVE_TXS.get(os.path.abspath(str(self.root))) is not self:
                return False
        return _lock_held_by_current_thread(self.root) or self._lock_token is not None

    def authorizes(self, root: Any, target_path: Any,
                   new_bytes_sha256: Any) -> bool:
        if not self.active or self._closed or self.committed:
            return False
        try:
            self.assert_holder(root)
        except ArchiveTxError:
            return False
        if not isinstance(new_bytes_sha256, str) or not archive_contract._is_hex64(new_bytes_sha256):
            return False
        raw = str(target_path)
        root_abs = Path(os.path.abspath(str(self.root)))
        p = Path(raw)
        if p.is_absolute():
            try:
                rel = Path(os.path.abspath(str(p))).relative_to(root_abs).as_posix()
            except ValueError:
                return False
        else:
            ok, _reason = _safe_rel(raw)
            if not ok:
                return False
            rel = raw
        # WAL on disk must still be valid pending and match identity.
        if not self.wal_path.exists():
            return False
        doc, corrupt = _read_wal_doc(self.wal_path)
        if corrupt or doc is None:
            return False
        if not _wal_matches_owner_tx(doc, self):
            return False
        for entry in self.target_bytes:
            if entry.get("path") == rel and entry.get("sha256") == new_bytes_sha256:
                return True
        return False

    def wal_document(self) -> dict:
        return {
            "schema_version": 1,
            "tx_kind": self.tx_kind,
            "tx_id": self.tx_id,
            "plan_sha256": self.plan_sha256,
            "approval": dict(self.approval),
            "base_log_seq": self.base_log_seq,
            "base_log_head_sha256": self.base_log_head_sha256,
            "expected_log_event": dict(self.expected_log_event),
            "expected_head_anchor": dict(self.expected_head_anchor),
            "target_package": self.target_package,
            "package_type": self.package_type,
            "staging_ref": self.staging_ref,
            "target_bytes": list(self.target_bytes),
            "active_snapshots": list(self.active_snapshots),
            "source_move_list": list(self.source_move_list),
            "steps": dict(self.steps),
            "step_marker": dict(self.step_marker),
            "created_at": self.created_at,
        }

    def write_wal_pending(self) -> Path:
        doc = self.wal_document()
        _atomic_write_bytes(
            self.wal_path,
            archive_contract.canonical_json(doc) + b"\n",
            0o600,
        )
        return self.wal_path

    def close_lock(self) -> None:
        if self._lock_ctx is not None:
            try:
                self._lock_ctx.__exit__(None, None, None)
            except Exception:  # noqa: BLE001
                pass
            self._lock_ctx = None

    def close(self) -> None:
        if self._closed:
            return
        self.active = False
        with _ACTIVE_GUARD:
            key = os.path.abspath(str(self.root))
            if _ACTIVE_TXS.get(key) is self:
                _ACTIVE_TXS.pop(key, None)
        self.close_lock()
        self._closed = True

    def __enter__(self) -> "ArchiveTransaction":
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        if exc_type is not None and not self.committed:
            try:
                rollback_from_wal(self.root, self.wal_document(),
                                  remove_wal=True, tx=self)
            except Exception:  # noqa: BLE001
                pass
        self.close()
        return False


def _build_default_event(plan: Mapping[str, Any], *, package_type: str,
                         tx_kind: str, target_package: str, plan_sha256: str,
                         approval: Mapping[str, Any], seq: int,
                         prev_event_sha256: str | None) -> dict:
    base_seq = seq - 1
    phase = None if package_type == "records" else plan.get("phase")
    if package_type == "phase" and not isinstance(phase, str):
        phase = "00"
    if package_type == "history" and phase is not None and not isinstance(phase, str):
        phase = None
    state = archive_contract.EVENT_STATE_MAP.get(tx_kind, ("committed",))[0]
    if tx_kind in ("archive_recover", "archive_log_repair"):
        phase = None
    body = {
        "seq": seq,
        "prev_event_sha256": prev_event_sha256,
        "event_sha256": None,
        "ts": _now_iso(),
        "event_type": tx_kind,
        "tx_kind": tx_kind,
        "tx_id": f"tx-{seq}",
        "plan_sha256": plan_sha256,
        "approval": dict(approval),
        "package": target_package,
        "package_type": package_type,
        "manifest_core_sha256": "0" * 64,
        "manifest_file_sha256": "0" * 64,
        "active_expected_sha256": "0" * 64,
        "base_log_seq": base_seq,
        "base_log_head_sha256": prev_event_sha256,
        "phase": phase,
        "verification_status": (
            None if tx_kind in ("archive_recover", "archive_log_repair")
            else "verified"),
        "unaccepted_archive": False,
        "items_summary": [],
        "original_paths": [],
        "state": state,
    }
    body["event_sha256"] = archive_contract.compute_event_sha256(body)
    return body


def begin_transaction(root: str | Path, plan: Mapping[str, Any],
                      package_type: str | None = None,
                      tx_kind: str | None = None,
                      target_package: str | None = None, *,
                      approval: Mapping[str, Any] | None = None,
                      expected_event: Mapping[str, Any] | None = None,
                      target_bytes: list[dict] | None = None,
                      active_snapshots: list[dict] | None = None,
                      source_move_list: list[dict] | None = None,
                      tx_id: str | None = None,
                      allow_torn_tail: bool = False) -> ArchiveTransaction:
    """Acquire project lock, verify baseline/log, and write WAL pending fsync."""
    root_path = _root_path(root)
    if not (root_path / "PhysGo").is_dir():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "not a PhysGo project")
    if not isinstance(plan, Mapping):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID, "plan must be object")
    package_type = package_type or plan.get("package_type")
    tx_kind = tx_kind or plan.get("tx_kind") or plan.get("plan_type")
    target_package = target_package or plan.get("target_package")
    if package_type not in archive_contract.PACKAGE_TYPES:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            f"invalid package_type: {package_type!r}")
    if tx_kind not in archive_contract.TX_KINDS:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            f"invalid tx_kind: {tx_kind!r}")
    if tx_kind in archive_contract.EVENT_TYPE_TO_PACKAGE_TYPE and \
            archive_contract.EVENT_TYPE_TO_PACKAGE_TYPE[tx_kind] != package_type:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "tx_kind/package_type family mismatch")
    if not isinstance(target_package, str) or not target_package:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "target_package required")
    ok, reason = _safe_rel(target_package)
    if not ok:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"unsafe target_package: {reason}", [target_package])
    package_pattern = archive_contract._PACKAGE_RE.get(package_type)
    if package_pattern is not None and package_pattern.match(target_package) is None:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "target_package does not match package_type layout",
            [target_package])
    plan_sha = plan.get("plan_sha256")
    if not isinstance(plan_sha, str) or not archive_contract._is_hex64(plan_sha):
        plan_sha = archive_contract.compute_plan_sha256(plan)
    approval_obj = approval if approval is not None else plan.get("approval")
    if approval_obj is None:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            "explicit approval {plan_sha256, quote, approved_at} required")
    approval_errors = archive_contract.validate_approval(approval_obj)
    if approval_errors:
        raise ArchiveTxError(
            approval_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            approval_errors[0].get("error") or "invalid approval",
            approval_errors[0].get("locators") or [])
    approval_dict = dict(approval_obj)
    if approval_dict.get("plan_sha256") != plan_sha:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval.plan_sha256 must match plan_sha256")
    # Acquire project lock; keep context open for tx lifetime.
    lock_ctx = tx_lock.project_lock(root_path)
    try:
        lock_ctx.__enter__()
    except Exception as exc:
        raise ArchiveTxError(
            archive_contract.E_WAL_PENDING, f"cannot acquire project lock: {exc}")
    tx: ArchiveTransaction | None = None
    try:
        _assert_no_blocking_wal(root_path, allow_archive_tx=None)
        log_state = verify_log_chain(root_path)
        if not log_state.get("ok") or (log_state.get("torn_tail") and not allow_torn_tail):
            if log_state.get("error_code") == archive_contract.E_ARCHIVE_LOG_TORN_TAIL:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
                    "ARCHIVE-LOG torn tail blocks transaction",
                    log_state.get("locators") or [])
            first = (log_state.get("errors") or [{}])[0]
            raise ArchiveTxError(
                log_state.get("error_code")
                or archive_contract.E_ARCHIVE_LOG_CHAIN,
                first.get("error") or "ARCHIVE-LOG chain invalid",
                first.get("locators") or [])
        events = log_state.get("events") or []
        base_seq = len(events)
        base_head = events[-1]["event_sha256"] if events else None
        prev_event = events[-1] if events else None
        seq = base_seq + 1
        tx_id_value = tx_id or f"{tx_kind}-{plan_sha[:12]}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%f')}"
        safe_tx = re.sub(r"[^A-Za-z0-9._-]", "-", tx_id_value)[:80]
        if expected_event is not None:
            ev = dict(expected_event)
            ev.setdefault("event_type", tx_kind)
            ev.setdefault("tx_kind", tx_kind)
            ev.setdefault("seq", seq)
            ev.setdefault("prev_event_sha256", base_head)
            ev.setdefault("base_log_seq", base_seq)
            ev.setdefault("base_log_head_sha256", base_head)
            ev.setdefault("ts", _now_iso())
            ev.setdefault("tx_id", tx_id_value)
            ev.setdefault("plan_sha256", plan_sha)
            ev.setdefault("approval", approval_dict)
            ev.setdefault("package", target_package)
            ev.setdefault("package_type", package_type)
            ev.setdefault("state",
                          archive_contract.EVENT_STATE_MAP.get(tx_kind, ("committed",))[0])
            if ev.get("event_sha256") is None:
                body = {k: v for k, v in ev.items() if k != "event_sha256"}
                ev["event_sha256"] = archive_contract.compute_event_sha256(body)
            elif archive_contract.compute_event_sha256(
                    {k: v for k, v in ev.items() if k != "event_sha256"}) != ev["event_sha256"]:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_LOG_CHAIN,
                    "expected_log_event event_sha256 mismatch")
            ev_errors = archive_contract.validate_archive_log_event(
                ev, prev=prev_event,
                expected_base={"seq": base_seq, "event_sha256": base_head})
            if ev_errors:
                first = ev_errors[0]
                raise ArchiveTxError(
                    first.get("error_code") or archive_contract.E_ARCHIVE_PLAN_INVALID,
                    first.get("error") or "expected_log_event invalid",
                    first.get("locators") or [])
        else:
            ev = _build_default_event(
                plan, package_type=package_type, tx_kind=tx_kind,
                target_package=target_package, plan_sha256=plan_sha,
                approval=approval_dict, seq=seq,
                prev_event_sha256=base_head)
        anchor = {"schema_version": 1, "seq": ev["seq"],
                  "event_sha256": ev["event_sha256"]}
        staging_ref = plan.get("staging_ref") or f".wal-staging-{safe_tx}"
        if not isinstance(staging_ref, str) or not staging_ref:
            staging_ref = f".wal-staging-{safe_tx}"
        staging_name = Path(staging_ref).name
        if not staging_name.startswith(".wal-staging-"):
            staging_ref = f".wal-staging-{safe_tx}"
        wal_path = _wal_dir(root_path) / f"{ARCHIVE_WAL_PREFIX}{safe_tx}.json"
        tx = ArchiveTransaction(
            root=root_path,
            plan=plan,
            plan_sha256=plan_sha,
            package_type=package_type,
            tx_kind=tx_kind,
            tx_id=tx_id_value,
            target_package=target_package,
            approval=approval_dict,
            base_log_seq=base_seq,
            base_log_head_sha256=base_head,
            expected_log_event=ev,
            expected_head_anchor=anchor,
            target_bytes=[dict(item) for item in (target_bytes or [])],
            active_snapshots=[dict(item) for item in (active_snapshots or [])],
            source_move_list=[dict(item) for item in (source_move_list or [])],
            steps={},
            step_marker={"step": "begin"},
            staging_ref=staging_ref,
            created_at=_now_iso(),
            wal_path=wal_path,
        )
        tx._lock_ctx = lock_ctx
        with _ACTIVE_GUARD:
            _ACTIVE_TXS[os.path.abspath(str(root_path))] = tx
        tx.write_wal_pending()
        _maybe_crash("wal-pending")
        return tx
    except Exception:
        if tx is not None:
            tx.close()
        else:
            try:
                lock_ctx.__exit__(None, None, None)
            except Exception:  # noqa: BLE001
                pass
        raise


def write_wal_pending(tx: ArchiveTransaction) -> Path:
    return tx.write_wal_pending()


def update_wal_step(tx: ArchiveTransaction, step: str, **details: Any) -> dict:
    tx.steps[step] = dict(details) if details else True
    tx.step_marker = {"step": step, "updated_at": _now_iso(), **details}
    tx.write_wal_pending()
    _maybe_crash(f"step:{step}")
    return tx.step_marker


def _normalize_target_spec(tx: ArchiveTransaction, spec: Any) -> dict:
    root = tx.root
    if isinstance(spec, Mapping):
        raw_path = spec.get("path")
        data = spec.get("data")
        source_path = spec.get("source_path")
        expected_sha = spec.get("sha256")
        mode = spec.get("mode")
        mtime_ns = spec.get("mtime_ns")
    else:
        raw_path = spec[0] if isinstance(spec, (list, tuple)) and spec else spec
        data = spec[1] if isinstance(spec, (list, tuple)) and len(spec) > 1 else None
        source_path = None
        expected_sha = None
        mode = None
        mtime_ns = None
    if not isinstance(raw_path, str):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "target path must be string")
    ok, reason = _safe_rel(raw_path)
    if not ok:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"unsafe target path: {reason}", [raw_path])
    if data is None and source_path is not None:
        src = Path(source_path)
        if not src.is_absolute():
            src = root / src
        try:
            data = src.read_bytes()
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                f"cannot read target source: {exc}", [raw_path])
    if isinstance(data, str):
        data = data.encode("utf-8")
    if not isinstance(data, (bytes, bytearray)):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "target requires bytes data or source_path", [raw_path])
    payload = bytes(data)
    sha = expected_sha or hashlib.sha256(payload).hexdigest()
    if sha != hashlib.sha256(payload).hexdigest():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "target sha256 does not match staged bytes", [raw_path])
    return {
        "path": raw_path,
        "sha256": sha,
        "size": len(payload),
        "mode": mode,
        "mtime_ns": mtime_ns,
        "_data": payload,
    }


def stage_target_bytes(tx: ArchiveTransaction, targets: list[Any]) -> dict:
    """Stage approved active target bytes under .wal-staging-<wal-id>/."""
    tx.assert_holder(tx.root)
    if not isinstance(targets, (list, tuple)):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "targets must be a list")
    staging_dir = tx.staging_dir
    target_dir = staging_dir / "targets"
    snapshot_dir = staging_dir / "active-snapshots"
    target_dir.mkdir(parents=True, exist_ok=True)
    snapshot_dir.mkdir(parents=True, exist_ok=True)
    staged: list[dict] = []
    for index, raw_spec in enumerate(targets):
        spec = _normalize_target_spec(tx, raw_spec)
        rel = spec["path"]
        encoded = f"{index:04d}-{hashlib.sha256(rel.encode('utf-8')).hexdigest()[:16]}"
        staged_path = target_dir / encoded
        _atomic_write_bytes(staged_path, spec["_data"], 0o644)
        staging_rel = staged_path.relative_to(tx.root).as_posix()
        entry = {
            "path": rel,
            "sha256": spec["sha256"],
            "size": spec["size"],
            "mode": spec["mode"],
            "mtime_ns": spec["mtime_ns"],
            "staging_path": staging_rel,
        }
        # Remove prior entry for same path, then append.
        tx.target_bytes = [e for e in tx.target_bytes if e.get("path") != rel]
        tx.target_bytes.append(entry)
        # Snapshot original active bytes (if not already snapshotted).
        if not any(s.get("path") == rel for s in tx.active_snapshots):
            active_path = tx.root / rel
            snap_entry: dict = {
                "path": rel,
                "existed": False,
                "sha256": None,
                "snapshot_path": None,
            }
            if os.path.lexists(active_path):
                st = os.lstat(active_path)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    raise ArchiveTxError(
                        archive_contract.E_ARCHIVE_PATH_ESCAPE
                        if stat.S_ISLNK(st.st_mode) and False
                        else archive_contract.E_ARCHIVE_SYMLINK,
                        "active target is symlink/special", [rel])
                original = active_path.read_bytes()
                snap_file = snapshot_dir / encoded
                _atomic_write_bytes(snap_file, original, 0o644)
                snap_entry.update({
                    "existed": True,
                    "sha256": hashlib.sha256(original).hexdigest(),
                    "snapshot_path": snap_file.relative_to(tx.root).as_posix(),
                })
            tx.active_snapshots.append(snap_entry)
        staged.append(entry)
    update_wal_step(tx, "staged", target_count=len(staged))
    return {"ok": True, "staged": staged, "staging_ref": tx.staging_ref}


def atomic_publish_package(tx: ArchiveTransaction, staging_dir: Any,
                           *, target_package: str | None = None) -> dict:
    """Atomically rename a fully built staging package to target_package."""
    tx.assert_holder(tx.root)
    staging_path = Path(staging_dir)
    if not staging_path.is_absolute():
        staging_path = tx.root / staging_path
    if staging_path.is_symlink() or not staging_path.is_dir():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "package staging directory missing/unsafe",
            [str(staging_path)])
    package = target_package or tx.target_package
    ok, reason = _safe_rel(package)
    if not ok:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"unsafe target package: {reason}", [str(package)])
    dest = _archived(tx.root) / package
    if os.path.lexists(dest):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
            "target package already exists", [package])
    if dest.parent.is_symlink():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SYMLINK,
            "target package namespace is a symlink", [package])
    dest.parent.mkdir(parents=True, exist_ok=True)
    _fsync_dir(staging_path)
    os.rename(staging_path, dest)
    _fsync_dir(dest.parent)
    update_wal_step(tx, "package_published", target_package=package)
    return {"ok": True, "package": package,
            "path": dest.relative_to(tx.root).as_posix()}


def _snapshot_active_if_needed(tx: ArchiveTransaction, rel: str) -> dict:
    for entry in tx.active_snapshots:
        if entry.get("path") == rel:
            return entry
    active_path = tx.root / rel
    snapshot_dir = tx.staging_dir / "active-snapshots"
    snapshot_dir.mkdir(parents=True, exist_ok=True)
    encoded = hashlib.sha256(rel.encode("utf-8")).hexdigest()[:16]
    snap_entry: dict = {
        "path": rel, "existed": False, "sha256": None, "snapshot_path": None,
    }
    if os.path.lexists(active_path):
        st = os.lstat(active_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_SYMLINK,
                "active target is symlink/special", [rel])
        original = active_path.read_bytes()
        snap_file = snapshot_dir / encoded
        _atomic_write_bytes(snap_file, original, 0o644)
        snap_entry.update({
            "existed": True,
            "sha256": hashlib.sha256(original).hexdigest(),
            "snapshot_path": snap_file.relative_to(tx.root).as_posix(),
        })
    tx.active_snapshots.append(snap_entry)
    return snap_entry


def write_active_target_bytes(tx: ArchiveTransaction, targets: list[Any] | None = None,
                              *, lock_token: Any = None) -> dict:
    """Write approved target bytes through the owner scope with readback."""
    tx.assert_holder(tx.root, lock_token)
    if tx.committed:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
            "transaction already committed")
    entries_by_path = {entry.get("path"): entry for entry in tx.target_bytes}
    if targets is None:
        selected = list(tx.target_bytes)
    else:
        selected = []
        for item in targets:
            rel = item.get("path") if isinstance(item, Mapping) else item
            if rel not in entries_by_path:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "target path not approved in WAL target_bytes", [str(rel)])
            selected.append(entries_by_path[rel])
    # Ensure WAL has active snapshots before any active write.
    for entry in selected:
        _snapshot_active_if_needed(tx, entry["path"])
    tx.write_wal_pending()
    written: list[str] = []
    for entry in selected:
        rel = entry["path"]
        sha = entry["sha256"]
        if not tx.authorizes(tx.root, rel, sha):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "owner scope does not authorize target bytes", [rel])
        staging_rel = entry.get("staging_path")
        if not isinstance(staging_rel, str):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "staged target path missing", [rel])
        staged = tx.root / staging_rel
        try:
            data = staged.read_bytes()
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"staged target unreadable: {exc}", [rel])
        if hashlib.sha256(data).hexdigest() != sha:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "staged target hash mismatch", [rel])
        dest = tx.root / rel
        if dest.is_symlink():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_SYMLINK,
                "active target is symlink", [rel])
        _atomic_write_bytes(dest, data, 0o644)
        if entry.get("mode") is not None:
            os.chmod(dest, int(entry["mode"]))
        if entry.get("mtime_ns") is not None:
            os.utime(dest, ns=(int(entry["mtime_ns"]), int(entry["mtime_ns"])))
        _fsync_dir(dest.parent)
        try:
            readback = _sha_file(dest)
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"active readback failed: {exc}", [rel])
        if readback != sha:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "active readback sha256 mismatch", [rel])
        written.append(rel)
        _maybe_crash(f"active-write:{rel}")
    update_wal_step(tx, "active_written", paths=written)
    return {"ok": True, "written": written}


def append_log_event(tx: ArchiveTransaction, event: Mapping[str, Any] | None = None) -> dict:
    """Verify preconditions, append family event line fsync (not yet anchor)."""
    tx.assert_holder(tx.root)
    if tx.committed:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
            "transaction already committed")
    # Active targets must have been written and read back.
    for entry in tx.target_bytes:
        rel = entry["path"]
        target = tx.root / rel
        if not target.is_file() or target.is_symlink():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "active target not written before log event", [rel])
        if _sha_file(target) != entry["sha256"]:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "active target changed before log event", [rel])
    if tx.require_package:
        package_dir = _archived(tx.root) / tx.target_package
        if not package_dir.is_dir() or package_dir.is_symlink():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "target package not published before log event",
                [tx.target_package])
    if event is not None:
        ev = dict(event)
        if not archive_contract._is_hex64(ev.get("event_sha256")):
            body = {k: v for k, v in ev.items() if k != "event_sha256"}
            ev["event_sha256"] = archive_contract.compute_event_sha256(body)
        tx.expected_log_event = ev
    ev = dict(tx.expected_log_event)
    log_state = verify_log_chain(tx.root)
    if not log_state.get("ok") or log_state.get("torn_tail"):
        first = (log_state.get("errors") or [{}])[0]
        raise ArchiveTxError(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid before append",
            first.get("locators") or [])
    events = log_state.get("events") or []
    if len(events) != tx.base_log_seq:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "base_log_seq changed before append",
            [f"expected:{tx.base_log_seq}", f"actual:{len(events)}"])
    last = events[-1] if events else None
    last_sha = last["event_sha256"] if last else None
    if last_sha != tx.base_log_head_sha256:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "base_log_head_sha256 changed before append")
    if ev.get("seq") != tx.base_log_seq + 1:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "expected_log_event seq mismatch",
            [str(ev.get("seq"))])
    if ev.get("prev_event_sha256") != last_sha:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "expected_log_event prev mismatch")
    if ev.get("base_log_seq") != tx.base_log_seq or \
            ev.get("base_log_head_sha256") != tx.base_log_head_sha256:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "expected_log_event base mismatch")
    ev_errors = archive_contract.validate_archive_log_event(
        ev, prev=last,
        expected_base={"seq": tx.base_log_seq, "event_sha256": tx.base_log_head_sha256},
        expected_anchor=tx.expected_head_anchor)
    if ev_errors:
        first = ev_errors[0]
        raise ArchiveTxError(
            first.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "expected_log_event invalid",
            first.get("locators") or [])
    archived = _archived(tx.root)
    archived.mkdir(parents=True, exist_ok=True)
    log_path = _log_path(tx.root)
    with open(log_path, "ab") as handle:
        handle.write(archive_contract.canonical_json(ev) + b"\n")
        handle.flush()
        os.fsync(handle.fileno())
    _fsync_dir(archived)
    update_wal_step(tx, "log_event_appended", seq=ev["seq"],
                    event_sha256=ev["event_sha256"])
    _maybe_crash("log-event")
    return ev


def update_head_anchor(tx: ArchiveTransaction, anchor: Mapping[str, Any] | None = None) -> dict:
    """Write ARCHIVE-HEAD anchor fsync; event+anchor fsync is commit point."""
    tx.assert_holder(tx.root)
    anchor_obj = dict(anchor or tx.expected_head_anchor)
    if anchor_obj != tx.expected_head_anchor:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "anchor does not match WAL expected_head_anchor")
    log_state = verify_log_chain(tx.root)
    if not log_state.get("ok"):
        # Event line was just appended but head not yet updated; verify chain
        # without head mismatch check on last event.
        raw = _log_path(tx.root).read_bytes() if _log_path(tx.root).exists() else b""
        evs, _prefix, errs, _torn = _parse_log_lines(raw)
        if errs:
            raise ArchiveTxError(
                errs[0].get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
                errs[0].get("error") or "ARCHIVE-LOG invalid",
                errs[0].get("locators") or [])
        last = evs[-1] if evs else None
    else:
        last = (log_state.get("events") or [None])[-1]
    if not isinstance(last, Mapping) or \
            last.get("seq") != anchor_obj.get("seq") or \
            last.get("event_sha256") != anchor_obj.get("event_sha256"):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "last event line does not match expected anchor")
    _write_head_anchor(tx.root, anchor_obj)
    tx.committed = True
    update_wal_step(tx, "committed", seq=anchor_obj.get("seq"),
                    event_sha256=anchor_obj.get("event_sha256"))
    _maybe_crash("head-anchor")
    return anchor_obj


def finalize_transaction(tx: ArchiveTransaction, *, remove_wal: bool = True,
                         remove_staging: bool = True) -> dict:
    """Clean up WAL/staging after commit (never before commit)."""
    if not tx.committed:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "cannot finalize an uncommitted archive transaction")
    if remove_wal and tx.wal_path.exists():
        try:
            tx.wal_path.unlink()
            _fsync_dir(tx.wal_path.parent)
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"cannot clean committed WAL: {exc}")
    if remove_staging and tx.staging_dir.exists():
        _remove_tree(tx.staging_dir)
    tx.close()
    return {"ok": True, "tx_id": tx.tx_id, "committed": True}


RESUMMARIZE_SNAPSHOT_DIR = "resummarize-targets"


def _resummarize_snapshot_rel(seq: Any) -> str:
    return f"{RESUMMARIZE_SNAPSHOT_DIR}/{int(seq):04d}.json"


def _resummarize_snapshot_targets(targets: list[Mapping[str, Any]]) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for entry in targets or []:
        if not isinstance(entry, Mapping):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "resummarize target entry invalid")
        rel = entry.get("path")
        ok, reason = _safe_rel(rel)
        if not ok:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                f"resummarize target path unsafe: {reason}", [str(rel)])
        if rel in seen:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "duplicate resummarize target path", [rel])
        seen.add(rel)
        data = entry.get("data")
        if isinstance(data, str):
            data = data.encode("utf-8")
        if not isinstance(data, (bytes, bytearray)):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "resummarize target bytes missing", [rel])
        payload = bytes(data)
        out.append({
            "path": rel,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "size": len(payload),
            "data_b64": base64.b64encode(payload).decode("ascii"),
        })
    out.sort(key=lambda item: item["path"])
    return out


def write_resummarize_snapshot(root: str | Path, package: str,
                               expected_event: Mapping[str, Any],
                               targets: list[Mapping[str, Any]], *,
                               tx: ArchiveTransaction | None = None) -> str | None:
    """Write trusted resummarize target bytes snapshot into the package.

    The overlay stays inline in the log event; this package-local snapshot
    binds active_expected target sha256 values to approved plan target bytes.
    """
    root_path = _root_path(root)
    overlay = expected_event.get("resummarize_overlay")
    if not isinstance(overlay, Mapping):
        return None
    pkg_dir = _archived(root_path) / package
    if pkg_dir.is_symlink() or not pkg_dir.is_dir():
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "target package missing/unsafe for resummarize snapshot",
            [str(package)])
    snap_targets = _resummarize_snapshot_targets(targets)
    seq = expected_event.get("seq")
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 1:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "resummarize snapshot event seq missing")
    doc = {
        "schema_version": 1,
        "package": package,
        "event_seq": seq,
        "event_type": expected_event.get("event_type"),
        "plan_sha256": expected_event.get("plan_sha256"),
        "approval": dict(expected_event.get("approval") or {}),
        "overlay_sha256": archive_contract.sha256_canonical(dict(overlay)),
        "old_summary_sha256": expected_event.get("old_summary_sha256"),
        "summary_sha256": expected_event.get("summary_sha256"),
        "targets": snap_targets,
    }
    rel = _resummarize_snapshot_rel(seq)
    payload = archive_contract.canonical_json(doc) + b"\n"
    snap_dir = pkg_dir / RESUMMARIZE_SNAPSHOT_DIR
    try:
        existing_st = os.lstat(snap_dir)
    except FileNotFoundError:
        existing_st = None
    except OSError as exc:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            f"cannot inspect resummarize snapshot dir: {exc}",
            [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"]) from None
    if existing_st is not None and (
            stat.S_ISLNK(existing_st.st_mode)
            or not stat.S_ISDIR(existing_st.st_mode)):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SYMLINK,
            "resummarize-targets is not a regular directory",
            [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"])
    if existing_st is None:
        try:
            snap_dir.mkdir(mode=0o755)
        except FileExistsError:
            pass
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"cannot create resummarize snapshot dir: {exc}",
                [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"]) from None
        _fsync_dir(pkg_dir)
    target = pkg_dir / rel
    if tx is not None:
        staging_dir = tx.staging_dir / "resummarize-snapshot"
        try:
            st_dir = os.lstat(tx.staging_dir)
        except FileNotFoundError:
            st_dir = None
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"cannot inspect snapshot staging dir: {exc}",
                [tx.staging_ref]) from None
        if st_dir is not None and (
                stat.S_ISLNK(st_dir.st_mode)
                or not stat.S_ISDIR(st_dir.st_mode)):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_SYMLINK,
                "snapshot staging path is not a regular directory",
                [tx.staging_ref])
        try:
            staging_dir.mkdir(parents=True, exist_ok=True)
            staged = staging_dir / "snapshot.json"
            _atomic_write_bytes(staged, payload, 0o644)
            os.replace(staged, target)
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"cannot publish resummarize snapshot: {exc}",
                [rel]) from None
    else:
        _atomic_write_bytes(target, payload, 0o644)
    _fsync_dir(snap_dir)
    _fsync_dir(pkg_dir)
    return rel


def _cleanup_resummarize_temps(root_path: Path, package: Any) -> list[dict]:
    """Remove known crash temp entries left in a package snapshot directory.

    Regular files and symlinks named ``.physgo-tmp-*`` are unlinked without
    following symlinks. Directories/special entries or unlink failures return
    structured errors so rollback/forward-roll retain the WAL instead of
    reporting success over a permanently unverifiable package.
    """
    errors: list[dict] = []
    if not isinstance(package, str) or not package:
        return errors
    pkg_dir = _archived(root_path) / package
    try:
        pst = os.lstat(pkg_dir)
    except FileNotFoundError:
        return errors
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot stat package during temp cleanup: {exc}",
            "locators": [package],
        }]
    if stat.S_ISLNK(pst.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "package directory is a symlink during temp cleanup",
            "locators": [package],
        }]
    if not stat.S_ISDIR(pst.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "package path is not a regular directory during temp "
                     "cleanup",
            "locators": [package],
        }]
    snap_dir = pkg_dir / RESUMMARIZE_SNAPSHOT_DIR
    try:
        st = os.lstat(snap_dir)
    except FileNotFoundError:
        return errors
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot stat resummarize snapshot dir: {exc}",
            "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
        }]
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK
            if stat.S_ISLNK(st.st_mode)
            else archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "resummarize-targets is not a regular directory",
            "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
        }]
    try:
        with os.scandir(snap_dir) as iterator:
            entries = sorted(list(iterator), key=lambda e: e.name)
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot scan resummarize snapshot dir: {exc}",
            "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
        }]
    removed = False
    for ent in entries:
        if not ent.name.startswith(".physgo-tmp-"):
            continue
        rel = f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}/{ent.name}"
        try:
            cst = os.lstat(ent.path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot stat known temp residue: {exc}",
                "locators": [rel],
            })
            continue
        if stat.S_ISREG(cst.st_mode) or stat.S_ISLNK(cst.st_mode):
            try:
                os.unlink(ent.path)
                removed = True
            except OSError as exc:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    "error": f"cannot remove known temp residue: {exc}",
                    "locators": [rel],
                })
            continue
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES
            if stat.S_ISDIR(cst.st_mode)
            else archive_contract.E_ARCHIVE_SPECIAL_FILE,
            "error": "non-regular resummarize temp residue cannot be safely "
                     "removed",
            "locators": [rel],
        })
    if removed:
        _fsync_dir(snap_dir)
    return errors


def _remove_resummarize_snapshot(root_path: Path, package: Any,
                                 seq: Any) -> list[dict]:
    """Remove the resummarize snapshot and known temp residue fail-closed."""
    errors: list[dict] = []
    if not isinstance(package, str) or not package:
        return errors
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 1:
        return errors
    pkg_dir = _archived(root_path) / package
    try:
        pst = os.lstat(pkg_dir)
    except FileNotFoundError:
        return errors
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot stat package during snapshot cleanup: {exc}",
            "locators": [package],
        }]
    if stat.S_ISLNK(pst.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "package directory is a symlink during snapshot cleanup",
            "locators": [package],
        }]
    if not stat.S_ISDIR(pst.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "package path is not a regular directory",
            "locators": [package],
        }]
    temp_errors = _cleanup_resummarize_temps(root_path, package)
    if temp_errors:
        return temp_errors
    rel = _resummarize_snapshot_rel(seq)
    target = pkg_dir / rel
    current = pkg_dir
    missing = False
    for part in rel.split("/"):
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            missing = True
            break
        except OSError as exc:
            return [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot stat resummarize snapshot path: {exc}",
                "locators": [f"{package}/{rel}"],
            }]
        if stat.S_ISLNK(st.st_mode):
            return [{
                "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                "error": "resummarize snapshot path contains symlink",
                "locators": [f"{package}/{rel}"],
            }]
        if current != target and not stat.S_ISDIR(st.st_mode):
            return [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "resummarize snapshot parent is not a directory",
                "locators": [f"{package}/{rel}"],
            }]
    if not missing:
        try:
            st = os.lstat(target)
        except FileNotFoundError:
            missing = True
        except OSError as exc:
            return [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot stat resummarize snapshot: {exc}",
                "locators": [f"{package}/{rel}"],
            }]
        else:
            if stat.S_ISLNK(st.st_mode):
                return [{
                    "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                    "error": "resummarize snapshot is a symlink",
                    "locators": [f"{package}/{rel}"],
                }]
            if not stat.S_ISREG(st.st_mode):
                return [{
                    "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "error": "resummarize snapshot is not a regular file",
                    "locators": [f"{package}/{rel}"],
                }]
            try:
                target.unlink()
                _fsync_dir(target.parent)
            except OSError as exc:
                return [{
                    "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    "error": f"cannot remove resummarize snapshot: {exc}",
                    "locators": [f"{package}/{rel}"],
                }]
    snap_dir = pkg_dir / RESUMMARIZE_SNAPSHOT_DIR
    try:
        sst = os.lstat(snap_dir)
    except FileNotFoundError:
        return errors
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot stat resummarize-targets: {exc}",
            "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
        }]
    if stat.S_ISLNK(sst.st_mode) or not stat.S_ISDIR(sst.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK
            if stat.S_ISLNK(sst.st_mode)
            else archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "resummarize-targets is not a regular directory",
            "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
        }]
    try:
        snap_dir.rmdir()
        _fsync_dir(pkg_dir)
    except FileNotFoundError:
        pass
    except OSError as exc:
        try:
            with os.scandir(snap_dir) as iterator:
                remaining = sorted(list(iterator), key=lambda e: e.name)
        except OSError as scan_exc:
            return [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot scan resummarize-targets after cleanup: "
                         f"{scan_exc}",
                "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
            }]
        if not remaining:
            return [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot remove empty resummarize-targets: {exc}",
                "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
            }]
        bad: list[str] = []
        for ent in remaining:
            m = re.match(r"^(\d{4,})\.json$", ent.name)
            allowed_seq = (
                int(m.group(1)) < seq) if m is not None else False
            if not allowed_seq:
                bad.append(ent.name)
                continue
            try:
                cst = os.lstat(ent.path)
            except OSError:
                bad.append(ent.name)
                continue
            if not stat.S_ISREG(cst.st_mode):
                bad.append(ent.name)
        if bad:
            return [{
                "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES,
                "error": "unexpected resummarize-targets residue after "
                         f"cleanup: {bad}",
                "locators": [
                    f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}/{name}"
                    for name in bad],
            }]
        # Remaining files are earlier committed sequence snapshots; the
        # directory is legitimately retained.
    return errors


def _load_resummarize_snapshot(root_path: Path, package: str,
                               seq: Any) -> tuple[dict | None, bytes | None, list[dict]]:
    pkg_dir = _archived(root_path) / package
    errors: list[dict] = []
    if pkg_dir.is_symlink() or not pkg_dir.is_dir():
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "package directory missing/unsafe",
            "locators": [package],
        }]
    rel = _resummarize_snapshot_rel(seq)
    target = pkg_dir / rel
    current = pkg_dir
    try:
        for part in rel.split("/"):
            current = current / part
            st = os.lstat(current)
            if stat.S_ISLNK(st.st_mode):
                return None, None, [{
                    "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                    "error": "resummarize snapshot path contains symlink",
                    "locators": [rel],
                }]
    except FileNotFoundError:
        return None, None, []
    except OSError as exc:
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot stat resummarize snapshot: {exc}",
            "locators": [rel],
        }]
    try:
        st = os.lstat(target)
        if not stat.S_ISREG(st.st_mode):
            return None, None, [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "resummarize snapshot is not a regular file",
                "locators": [rel],
            }]
        raw = target.read_bytes()
        doc = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"resummarize snapshot unreadable/invalid: {exc}",
            "locators": [rel],
        }]
    if not isinstance(doc, Mapping):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "error": "resummarize snapshot must be object",
            "locators": [rel],
        })
    return (dict(doc) if isinstance(doc, Mapping) else None), raw, errors


def validate_resummarize_snapshots(
        root: str | Path, package: str, envelope: Mapping[str, Any],
        package_events: list[Mapping[str, Any]], *,
        base_summary: str | None = None
) -> tuple[list[dict], set[str], dict[int, dict[str, bytes]]]:
    """Validate resummarize target snapshots against events/overlays.

    Returns ``(errors, allowed_snapshot_rels, snapshot_bytes_by_seq)``.
    """
    root_path = _root_path(root)
    pkg_dir = _archived(root_path) / package
    core = envelope.get("manifest_core") or {}
    package_type = core.get("package_type")
    base_ae = envelope.get("active_expected") or {
        "schema_version": 1, "items": []}
    base_items = [
        it for it in base_ae.get("items") or [] if isinstance(it, Mapping)]
    base_paths = {str(it.get("path")) for it in base_items}
    history_paths = (
        "PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md")
    history_roles = (
        "history_pointer", "history_index_marker", "state_file",
        "state_md", "project_context_domain")
    errors: list[dict] = []
    allowed_rels: set[str] = set()
    bytes_by_seq: dict[int, dict[str, bytes]] = {}
    resum_events = [
        e for e in package_events
        if e.get("event_type") in ("archive_resummarize",
                                   "history_resummarize")]
    prev_items = {
        (str(it.get("path")), str(it.get("role"))): copy.deepcopy(dict(it))
        for it in base_items}
    known_seqs: set[int] = set()
    for event in resum_events:
        seq = event.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            known_seqs.add(seq)
        overlay = event.get("resummarize_overlay")
        if not isinstance(overlay, Mapping):
            continue
        snap_doc, raw, snap_errors = _load_resummarize_snapshot(
            root_path, package, seq)
        errors.extend(snap_errors)
        snap_targets: dict[str, dict] = {}
        if isinstance(snap_doc, Mapping):
            rel = _resummarize_snapshot_rel(seq)
            allowed_rels.add(rel)
            locs = [f"{package}/{rel}"]
            checks = (
                ("schema_version", 1),
                ("package", package),
                ("event_seq", seq),
                ("event_type", event.get("event_type")),
                ("plan_sha256", event.get("plan_sha256")),
                ("approval", event.get("approval")),
                ("overlay_sha256",
                 archive_contract.sha256_canonical(dict(overlay))),
                ("old_summary_sha256", event.get("old_summary_sha256")),
                ("summary_sha256", event.get("summary_sha256")),
            )
            for key, expected in checks:
                if snap_doc.get(key) != expected:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": f"resummarize snapshot {key} does not bind "
                                 "this resummarize event",
                        "locators": locs,
                    })
            raw_targets = snap_doc.get("targets")
            if not isinstance(raw_targets, list):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "resummarize snapshot targets must be list",
                    "locators": locs,
                })
                raw_targets = []
            for entry in raw_targets:
                if not isinstance(entry, Mapping):
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "resummarize snapshot target invalid",
                        "locators": locs,
                    })
                    continue
                path = entry.get("path")
                ok, _reason = _safe_rel(path)
                if not ok:
                    errors.append({
                        "error_code": archive_contract.E_ARCHIVE_PATH_ESCAPE,
                        "error": "resummarize snapshot target path invalid",
                        "locators": [str(path)],
                    })
                    continue
                protected = archive_contract.is_protected_path(
                    root_path, path,
                    mode=str(package_type or ""))
                if protected.get("protected"):
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "error": "resummarize snapshot target outside "
                                 "domain/protected",
                        "locators": [path],
                    })
                    continue
                if package_type == "history" and path not in history_paths:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "error": "history resummarize target outside shared "
                                 "allowed domain",
                        "locators": [path],
                    })
                    continue
                if package_type == "phase" and path not in base_paths:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "error": "phase resummarize target outside base "
                                 "target domain",
                        "locators": [path],
                    })
                    continue
                if path in snap_targets:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "duplicate resummarize snapshot target",
                        "locators": [path],
                    })
                    continue
                data_b64 = entry.get("data_b64")
                try:
                    data = base64.b64decode(
                        str(data_b64).encode("ascii"), validate=False)
                except Exception:  # noqa: BLE001
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "resummarize snapshot target bytes invalid",
                        "locators": [str(path)],
                    })
                    continue
                if (hashlib.sha256(data).hexdigest() != entry.get("sha256")
                        or len(data) != entry.get("size")):
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "resummarize snapshot target bytes do not "
                                 "match declared sha256/size",
                        "locators": [str(path)],
                    })
                    continue
                snap_targets[path] = {
                    "sha256": entry.get("sha256"),
                    "size": entry.get("size"),
                    "data": data,
                }
        # Overlay active_expected target changes must be backed by snapshot
        overlay_ae = overlay.get("active_expected") or {
            "schema_version": 1, "items": []}
        overlay_items = [
            it for it in overlay_ae.get("items") or []
            if isinstance(it, Mapping)] if isinstance(overlay_ae, Mapping) else []
        overlay_keys = {
            (str(it.get("path")), str(it.get("role")))
            for it in overlay_items}
        omissions = sorted(set(prev_items) - overlay_keys)
        item_changed = any(
            prev_items.get((str(it.get("path")), str(it.get("role"))))
            != it for it in overlay_items)
        if (omissions or item_changed) and snap_doc is None:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "resummarize overlay changes/omits active_expected "
                         "targets without approved target-byte snapshot",
                "locators": [f"seq:{seq}"],
            })
        seen_overlay_paths: dict[str, set[Any]] = {}
        for idx, item in enumerate(overlay_items):
            path = str(item.get("path"))
            role = str(item.get("role"))
            key = (path, role)
            iloc = f"seq:{seq}/active_expected[{idx}]"
            seen_overlay_paths.setdefault(path, set()).add(item.get("sha256"))
            prev = prev_items.get(key)
            if prev is not None and prev == item:
                continue
            # Changed/new overlay item: must be backed by approved target bytes.
            if path not in snap_targets:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "resummarize changed active_expected target lacks "
                             "approved target-byte snapshot",
                    "locators": [iloc],
                })
                continue
            snap = snap_targets[path]
            if item.get("sha256") != snap["sha256"]:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "resummarize overlay target sha256 does not match "
                             "approved target-byte snapshot",
                    "locators": [iloc],
                })
                continue
            if package_type == "phase":
                if role != "phase_summary" or item.get("kind") != "exact_stub":
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "error": "phase resummarize may only update "
                                 "phase_summary exact_stub target",
                        "locators": [iloc],
                    })
                    continue
                parsed = archive_contract.parse_marker(snap["data"])
                if not parsed.get("ok"):
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "phase resummarize target stub marker invalid",
                        "locators": [iloc],
                    })
                    continue
                marker = parsed.get("marker") or {}
                if isinstance(item.get("marker"), Mapping) and \
                        dict(item["marker"]) != marker:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "phase resummarize target marker mismatch",
                        "locators": [iloc],
                    })
                if item.get("summary_sha256") is not None and \
                        item.get("summary_sha256") != marker.get("summary_sha256"):
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "phase resummarize target summary_sha256 "
                                 "mismatch",
                        "locators": [iloc],
                    })
            else:
                if role not in history_roles or path not in history_paths:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        "error": "history resummarize target outside shared "
                                 "allowed domain",
                        "locators": [iloc],
                    })
                if role == "history_index_marker" and base_summary and \
                        item.get("summary_sha256") != base_summary:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "history marker summary must equal "
                                 "deterministic base summary",
                        "locators": [iloc],
                    })
        # Every snapshot target must be reflected by an overlay item with the
        # same path and target sha256 (no unlisted target bytes).
        for path, snap in snap_targets.items():
            if snap["sha256"] not in seen_overlay_paths.get(path, set()):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "resummarize snapshot target not bound by overlay "
                             "active_expected",
                    "locators": [f"seq:{seq}:{path}"],
                })
        for item in overlay_items:
            key = (str(item.get("path")), str(item.get("role")))
            prev_items[key] = copy.deepcopy(dict(item))
        if isinstance(seq, int) and not isinstance(seq, bool):
            bytes_by_seq[seq] = {
                path: entry["data"] for path, entry in snap_targets.items()}
    # Stray snapshot files without a matching resummarize event fail closed.
    snap_dir = pkg_dir / RESUMMARIZE_SNAPSHOT_DIR
    if os.path.lexists(snap_dir):
        try:
            st = os.lstat(snap_dir)
        except OSError:
            st = None
        if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                "error": "resummarize-targets is not a regular directory",
                "locators": [f"{package}/{RESUMMARIZE_SNAPSHOT_DIR}"],
            })
        else:
            try:
                children = sorted(snap_dir.iterdir())
            except OSError:
                children = []
            for child in children:
                rel = f"{RESUMMARIZE_SNAPSHOT_DIR}/{child.name}"
                ok_seq = False
                try:
                    child_st = os.lstat(child)
                    if (stat.S_ISREG(child_st.st_mode)
                            and re.match(r"^(\d{4,})\.json$", child.name)):
                        ok_seq = int(child.name.split(".", 1)[0]) \
                            in known_seqs and rel in allowed_rels
                except (OSError, ValueError):
                    ok_seq = False
                if not ok_seq:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_EXTRA_FILES,
                        "error": "unlisted resummarize snapshot file in "
                                 "package",
                        "locators": [f"{package}/{rel}"],
                    })
    return errors, allowed_rels, bytes_by_seq


def _walk_components_nosymlink(root_abs: Path, rel: str) -> tuple[str, os.stat_result | None, dict | None]:
    """Walk a relative path from root, rejecting symlinks/non-dir parents.

    Returns (status, final_stat, error) where status is "ok", "missing".
    """
    try:
        root_st = os.lstat(root_abs)
    except OSError as exc:
        return "error", None, {
            "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "error": f"cannot stat project root: {exc}",
            "locators": [rel],
        }
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        return "error", None, {
            "error_code": archive_contract.E_ARCHIVE_SYMLINK
            if stat.S_ISLNK(root_st.st_mode)
            else archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "error": "project root is not a regular directory",
            "locators": [rel],
        }
    parts = rel.split("/")
    current = root_abs
    last_st = root_st
    for index, part in enumerate(parts):
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            return "missing", None, None
        except OSError as exc:
            return "error", None, {
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot stat path component: {exc}",
                "locators": [rel],
            }
        if stat.S_ISLNK(st.st_mode):
            return "error", None, {
                "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                "error": "symlink component in committed source path",
                "locators": [rel],
            }
        if st.st_dev != root_st.st_dev:
            return "error", None, {
                "error_code": archive_contract.E_ARCHIVE_CROSS_MOUNT,
                "error": "mount device change in committed source path",
                "locators": [rel],
            }
        if index < len(parts) - 1 and not stat.S_ISDIR(st.st_mode):
            return "error", None, {
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": "non-directory parent in committed source path",
                "locators": [rel],
            }
        last_st = st
    return "ok", last_st, None


def cleanup_committed_sources(root: str | Path,
                              source_move_list: list[Any] | None,
                              *, crash_hook: bool = False,
                              wal_doc: Mapping[str, Any] | None = None) -> dict:
    """Idempotently remove committed phase docs/work sources from WAL list.

    Called only after the commit point (event + anchor fsync); a crash during
    cleanup leaves the WAL pending so recover can finish idempotently.
    Every entry is validated against the committed archive_apply event,
    immutable package MANIFEST, phase target domain, protection set and
    canonical containment (including all parent components) before any delete.
    Any mismatch/symlink/escape/protected entry fails closed with zero delete.
    """
    root_path = _root_path(root)
    root_abs = Path(os.path.abspath(str(root_path)))
    deleted: list[str] = []
    errors: list[dict] = []
    phase_dir_abs: Path | None = None
    allowed: dict[str, dict] = {}
    resolved: list[tuple[str, dict]] = []
    # Resolve and validate committed apply event + package identity.
    log_state = verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return {"deleted": [], "errors": [{
            "error_code": first.get("error_code")
            or archive_contract.E_ARCHIVE_LOG_CHAIN,
            "error": first.get("error") or "ARCHIVE-LOG invalid during cleanup",
            "locators": list(first.get("locators") or []),
        }]}
    events = log_state.get("events") or []
    expected_event = None
    if isinstance(wal_doc, Mapping) and isinstance(
            wal_doc.get("expected_log_event"), Mapping):
        expected_event = wal_doc.get("expected_log_event")
    elif events:
        expected_event = events[-1]
    if not isinstance(expected_event, Mapping) or not events:
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "no committed archive_apply event for cleanup",
        }]}
    last = events[-1]
    if (last.get("seq") != expected_event.get("seq")
            or last.get("event_sha256") != expected_event.get("event_sha256")
            or last.get("event_type") != "archive_apply"
            or last.get("tx_kind") != "archive_apply"
            or last.get("package_type") != "phase"):
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "cleanup event is not the last committed archive_apply",
            "locators": ["expected_log_event"],
        }]}
    package = last.get("package")
    if not isinstance(package, str) or not package:
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "cleanup target package missing",
        }]}
    try:
        from . import archive_ops as _archive_ops
        verified = _archive_ops._verify_manifest_package(
            root_path, package, "phase", deep=False)
        if not verified.get("ok"):
            first = (verified.get("errors") or [{}])[0]
            return {"deleted": [], "errors": [{
                "error_code": first.get("error_code")
                or verified.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": first.get("error")
                or verified.get("error")
                or "committed phase package verify failed",
                "locators": list(first.get("locators")
                                 or verified.get("locators") or [package]),
            }]}
        envelope, _raw, read_errors = \
            _archive_ops._read_package_manifest(root_path, package)
        if read_errors or not isinstance(envelope, Mapping):
            return {"deleted": [], "errors": read_errors or [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "committed package MANIFEST unreadable",
                "locators": [package],
            }]}
    except Exception as exc:  # noqa: BLE001 - fail closed
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"committed package verification failed: {exc}",
            "locators": [package],
        }]}
    core = envelope.get("manifest_core") or {}
    phase_obj = core.get("phase") if isinstance(core.get("phase"), Mapping) else {}
    dir_name = phase_obj.get("dir_name")
    if not isinstance(dir_name, str) or not dir_name or "/" in dir_name \
            or dir_name in (".", ".."):
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "committed package phase dir_name invalid",
            "locators": [package],
        }]}
    event_paths = set(last.get("original_paths") or [])
    prefix = f"PhysGo/phases/{dir_name}/"
    for item in core.get("items") or []:
        if not isinstance(item, Mapping) or item.get("role") != "phase":
            continue
        orig = item.get("original_path")
        if not isinstance(orig, str) or not orig.startswith(prefix):
            continue
        rel_inside = orig[len(prefix):]
        if not (rel_inside.startswith("docs/")
                or rel_inside.startswith("work/")):
            continue
        if orig not in event_paths:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "package phase docs/work source missing from "
                         "committed event original_paths",
                "locators": [orig],
            })
            continue
        ok, _reason = _safe_rel(orig)
        if not ok:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "error": "package phase source path unsafe",
                "locators": [orig],
            })
            continue
        allowed[orig] = {
            "sha256": item.get("sha256"),
            "size": item.get("size"),
        }
    phase_dir_abs = root_abs / "PhysGo" / "phases" / dir_name
    status, phase_st, err = _walk_components_nosymlink(
        root_abs, f"PhysGo/phases/{dir_name}")
    if err is not None:
        errors.append(err)
    elif status == "ok" and phase_st is not None \
            and not stat.S_ISDIR(phase_st.st_mode):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
            "error": "phase directory is not a regular directory",
            "locators": [f"PhysGo/phases/{dir_name}"],
        })
    parsed_entries: dict[str, dict] = {}
    raw_list = source_move_list if isinstance(source_move_list, list) else []
    if source_move_list is not None and not isinstance(source_move_list, list):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "source_move_list must be list",
        })
    for entry in raw_list:
        if not isinstance(entry, Mapping):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "source_move_list entry invalid",
            })
            continue
        extra_keys = set(entry.keys()) - {"path", "sha256", "size"}
        if extra_keys:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": f"source_move_list entry unexpected keys: "
                         f"{sorted(extra_keys)}",
            })
            continue
        rel = entry.get("path")
        ok, reason = _safe_rel(rel)
        if not ok:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "error": f"source_move_list path unsafe: {reason}",
                "locators": [str(rel)],
            })
            continue
        if rel not in allowed:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT
                if rel.split("/")[:2] == ["PhysGo", "phases"]
                else archive_contract.E_ARCHIVE_PROTECTED_PATH,
                "error": "source_move_list entry not in committed package "
                         "phase docs/work delete set",
                "locators": [rel],
            })
            continue
        if rel in parsed_entries:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "duplicate source_move_list path",
                "locators": [rel],
            })
            continue
        if entry.get("sha256") != allowed[rel]["sha256"] \
                or entry.get("size") != allowed[rel]["size"]:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "source_move_list sha256/size differs from committed "
                         "package item",
                "locators": [rel],
            })
            continue
        protected = archive_contract.is_protected_path(
            root_path, rel, mode="phase")
        if protected.get("protected"):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
                "error": "source_move_list path is protected",
                "locators": [rel],
            })
            continue
        parsed_entries[rel] = dict(entry)
    if not errors and set(parsed_entries) != set(allowed):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "source_move_list does not match committed package "
                     "phase docs/work delete set",
            "locators": sorted(set(allowed) ^ set(parsed_entries)),
        })
    # Validate every source path (all components, containment, regular, sha)
    # before deleting anything: any mismatch yields zero delete.
    for rel, entry in parsed_entries.items():
        if errors:
            break
        status, st, err = _walk_components_nosymlink(root_abs, rel)
        if err is not None:
            errors.append(err)
            continue
        if status == "missing":
            continue  # already removed before crash/retry (idempotent)
        if st is None or not stat.S_ISREG(st.st_mode):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                "error": "source is no longer a regular file; left in place",
                "locators": [rel],
            })
            continue
        real_phase = os.path.realpath(phase_dir_abs)
        real_src = os.path.realpath(root_abs / rel)
        if real_src != real_phase and not real_src.startswith(
                real_phase + os.sep):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "error": "source realpath escapes phase directory",
                "locators": [rel],
            })
            continue
        check = archive_contract.check_source_path(root_abs, rel)
        if not check.get("ok"):
            errors.append({
                "error_code": check.get("error_code")
                or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": check.get("error") or "source path check failed",
                "locators": list(check.get("locators") or [rel]),
            })
            continue
        try:
            actual_sha = archive_contract.sha256_file(root_abs / rel)
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot hash archived source: {exc}",
                "locators": [rel],
            })
            continue
        if actual_sha != entry.get("sha256"):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "source changed after commit; left in place",
                "locators": [rel],
            })
            continue
        resolved.append((rel, entry))
    if errors:
        return {"deleted": [], "errors": errors}
    for rel, entry in resolved:
        try:
            status, st, err = _walk_components_nosymlink(root_abs, rel)
            if err is not None:
                errors.append(err)
                break
            if status == "missing":
                continue
            if st is None or not stat.S_ISREG(st.st_mode):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "error": "source changed to non-regular; left in place",
                    "locators": [rel],
                })
                break
            if archive_contract.sha256_file(root_abs / rel) != entry.get("sha256"):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "source changed during cleanup; left in place",
                    "locators": [rel],
                })
                break
            (root_abs / rel).unlink()
            deleted.append(rel)
            if crash_hook:
                _maybe_crash("source-remove")
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot remove archived source: {exc}",
                "locators": [rel],
            })
            break
    if not errors and phase_dir_abs is not None:
        errors.extend(_prune_empty_phase_subdirs(root_abs, dir_name))
    return {"deleted": deleted, "errors": errors}


def cleanup_committed_records_sources(root: str | Path,
                                      *, crash_hook: bool = False,
                                      wal_doc: Mapping[str, Any] | None = None) -> dict:
    """Idempotently remove committed records-move sources after event+anchor.

    Verifies the committed records package MANIFEST/integrity and every source
    path/sha256/size before deleting anything; any mismatch yields zero delete.
    Snapshot-mode records transactions are a validated no-op.
    """
    root_path = _root_path(root)
    root_abs = Path(os.path.abspath(str(root_path)))
    deleted: list[str] = []
    errors: list[dict] = []
    log_state = verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return {"deleted": [], "errors": [{
            "error_code": first.get("error_code")
            or archive_contract.E_ARCHIVE_LOG_CHAIN,
            "error": first.get("error") or "ARCHIVE-LOG invalid during records cleanup",
            "locators": list(first.get("locators") or []),
        }]}
    events = log_state.get("events") or []
    expected_event = None
    if isinstance(wal_doc, Mapping) and isinstance(
            wal_doc.get("expected_log_event"), Mapping):
        expected_event = wal_doc.get("expected_log_event")
    elif events:
        expected_event = events[-1]
    if not isinstance(expected_event, Mapping) or not events:
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "no committed records_apply event for cleanup",
        }]}
    last = events[-1]
    if (last.get("seq") != expected_event.get("seq")
            or last.get("event_sha256") != expected_event.get("event_sha256")
            or last.get("event_type") != "records_apply"
            or last.get("tx_kind") != "records_apply"
            or last.get("package_type") != "records"):
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "cleanup event is not the last committed records_apply",
            "locators": ["expected_log_event"],
        }]}
    package = last.get("package")
    if not isinstance(package, str) or not package:
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "error": "cleanup target records package missing",
        }]}
    tx_id = last.get("tx_id")
    if not (isinstance(tx_id, str) and tx_id.startswith("records-move-")):
        return {"deleted": [], "errors": []}
    try:
        from . import archive_ops as _archive_ops
        verified = _archive_ops._verify_manifest_package(
            root_path, package, "records", deep=False)
        if not verified.get("ok"):
            first = (verified.get("errors") or [{}])[0]
            return {"deleted": [], "errors": [{
                "error_code": first.get("error_code")
                or verified.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": first.get("error")
                or verified.get("error")
                or "committed records package verify failed",
                "locators": list(first.get("locators")
                                 or verified.get("locators") or [package]),
            }]}
        envelope, _raw, read_errors = \
            _archive_ops._read_package_manifest(root_path, package)
        if read_errors or not isinstance(envelope, Mapping):
            return {"deleted": [], "errors": read_errors or [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "committed records package MANIFEST unreadable",
                "locators": [package],
            }]}
    except Exception as exc:  # noqa: BLE001 - fail closed
        return {"deleted": [], "errors": [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"committed records package verification failed: {exc}",
            "locators": [package],
        }]}
    envelope_core = envelope.get("manifest_core") or {}
    event_paths = set(last.get("original_paths") or [])
    resolved: list[tuple[str, dict]] = []
    seen: set[str] = set()
    for item in envelope_core.get("items") or []:
        if not isinstance(item, Mapping):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "records package item is not an object",
                "locators": [package],
            })
            continue
        rel = item.get("original_path")
        if not isinstance(rel, str):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "records package item original_path missing",
                "locators": [package],
            })
            continue
        if rel in seen:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "duplicate records source path",
                "locators": [rel],
            })
            continue
        seen.add(rel)
        protected = archive_contract.is_protected_path(
            root_abs, rel, mode="records")
        if not protected.get("ok"):
            errors.append({
                "error_code": protected.get("error_code")
                or archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "error": protected.get("error")
                or "records source path invalid",
                "locators": [rel],
            })
            continue
        if protected.get("protected"):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
                "error": f"protected records source rejected: "
                         f"{protected.get('reason')}",
                "locators": [rel],
            })
            continue
        if rel not in event_paths:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "error": "records source not in committed event path set",
                "locators": [rel],
            })
            continue
        status, st, err = _walk_components_nosymlink(root_abs, rel)
        if err is not None:
            errors.append(err)
            continue
        if status == "missing":
            continue  # idempotent already-removed source
        check = archive_contract.check_source_path(root_abs, rel)
        if not check.get("ok"):
            errors.append({
                "error_code": check.get("error_code")
                or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": check.get("error") or "records source path rejected",
                "locators": list(check.get("locators") or [rel]),
            })
            continue
        if check.get("kind") != "file":
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                "error": "records source is not a regular file; left in place",
                "locators": [rel],
            })
            continue
        if st is None or not stat.S_ISREG(st.st_mode):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                "error": "records source is no longer a regular file; left in place",
                "locators": [rel],
            })
            continue
        try:
            actual_sha = archive_contract.sha256_file(root_abs / rel)
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot hash committed records source: {exc}",
                "locators": [rel],
            })
            continue
        if actual_sha != item.get("sha256") or st.st_size != item.get("size"):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "records source changed after commit; left in place",
                "locators": [rel],
            })
            continue
        resolved.append((rel, item))
    if errors:
        return {"deleted": [], "errors": errors}
    for rel, item in resolved:
        try:
            status, st, err = _walk_components_nosymlink(root_abs, rel)
            if err is not None:
                errors.append(err)
                break
            if status == "missing":
                continue
            check = archive_contract.check_source_path(root_abs, rel)
            if not check.get("ok"):
                errors.append({
                    "error_code": check.get("error_code")
                    or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                    "error": check.get("error")
                    or "records source path rejected during cleanup",
                    "locators": list(check.get("locators") or [rel]),
                })
                break
            if check.get("kind") != "file":
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "error": "records source changed to non-regular; left in place",
                    "locators": [rel],
                })
                break
            if st is None or not stat.S_ISREG(st.st_mode):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "error": "records source changed to non-regular; left in place",
                    "locators": [rel],
                })
                break
            if archive_contract.sha256_file(root_abs / rel) != item.get("sha256"):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "records source changed during cleanup; left in place",
                    "locators": [rel],
                })
                break
            (root_abs / rel).unlink()
            deleted.append(rel)
            if crash_hook:
                _maybe_crash("records-source-remove")
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot remove committed records source: {exc}",
                "locators": [rel],
            })
            break
    return {"deleted": deleted, "errors": errors}


def _prune_empty_phase_subdirs(root_abs: Path, dir_name: str) -> list[dict]:
    """Remove all empty directories inside an allowed phase tree.

    The policy for MINOR-17: empty directories under
    ``PhysGo/phases/<dir_name>/**`` (excluding the phase root itself) are
    pruned bottom-up during committed cleanup so restore plan/apply stays
    symmetric. Symlinks/special files/mount changes fail closed with an error
    and never followed or removed.
    """
    errors: list[dict] = []
    rel_root = f"PhysGo/phases/{dir_name}"
    status, phase_st, err = _walk_components_nosymlink(root_abs, rel_root)
    if err is not None:
        return [err]
    if status == "missing":
        return []
    if phase_st is None or not stat.S_ISDIR(phase_st.st_mode):
        return [{
            "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
            "error": "phase directory is not a regular directory",
            "locators": [rel_root],
        }]
    try:
        root_st = os.lstat(root_abs)
    except OSError as exc:
        return [{
            "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "error": f"cannot stat project root: {exc}",
            "locators": [rel_root],
        }]

    def _recurse(abs_dir: Path, rel_dir: str) -> None:
        try:
            with os.scandir(abs_dir) as iterator:
                entries = sorted(list(iterator), key=lambda e: e.name)
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot scan phase directory: {exc}",
                "locators": [rel_dir],
            })
            return
        for ent in entries:
            child_rel = f"{rel_dir}/{ent.name}"
            try:
                cst = os.lstat(ent.path)
            except OSError as exc:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                    "error": f"cannot stat phase child: {exc}",
                    "locators": [child_rel],
                })
                continue
            if stat.S_ISLNK(cst.st_mode):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                    "error": "symlink inside phase tree during cleanup",
                    "locators": [child_rel],
                })
                continue
            if cst.st_dev != root_st.st_dev:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_CROSS_MOUNT,
                    "error": "mount device change in phase tree",
                    "locators": [child_rel],
                })
                continue
            if not stat.S_ISDIR(cst.st_mode):
                continue
            before = len(errors)
            _recurse(Path(ent.path), child_rel)
            if len(errors) != before:
                continue
            try:
                os.rmdir(ent.path)
                _fsync_dir(abs_dir)
            except OSError:
                pass  # not empty

    _recurse(abs_dir=root_abs / "PhysGo" / "phases" / dir_name, rel_dir=rel_root)
    return errors


# ─── rollback / forward / recovery / JSONL repair ───────────────────────────


def _find_wal_path_for_doc(root: Path, doc: Mapping[str, Any]) -> Path | None:
    """Locate the on-disk archive WAL matching a WAL document identity."""
    tx_id = doc.get("tx_id")
    tx_kind = doc.get("tx_kind")
    plan_sha = doc.get("plan_sha256")
    for candidate in sorted((root / "PhysGo").glob(ARCHIVE_WAL_GLOB)):
        try:
            st = os.lstat(candidate)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        existing, corrupt = _read_wal_doc(candidate)
        if corrupt or existing is None:
            continue
        if (existing.get("tx_id") == tx_id
                and existing.get("tx_kind") == tx_kind
                and existing.get("plan_sha256") == plan_sha):
            return candidate
    return None


def _wal_from_arg(root: Path, wal: Any, *,
                  tx: ArchiveTransaction | None = None,
                  wal_path: str | Path | None = None) -> tuple[dict | None, Path | None]:
    if wal_path is not None:
        path = Path(wal_path)
        if not path.is_absolute():
            path = root / path
        if isinstance(wal, ArchiveTransaction):
            return wal.wal_document(), path
        if isinstance(wal, Mapping):
            return dict(wal), path
        doc, corrupt = _read_wal_doc(path)
        if corrupt or doc is None:
            return None, path
        return doc, path
    if wal is None:
        candidates = sorted((root / "PhysGo").glob(ARCHIVE_WAL_GLOB))
        if len(candidates) != 1:
            return None, None
        doc, corrupt = _read_wal_doc(candidates[0])
        if corrupt or doc is None:
            return None, candidates[0]
        return doc, candidates[0]
    if isinstance(wal, ArchiveTransaction):
        return wal.wal_document(), wal.wal_path
    if isinstance(wal, Mapping):
        doc = dict(wal)
        if tx is not None and getattr(tx, "wal_path", None) is not None \
                and (_wal_matches_owner_tx(doc, tx) or doc == tx.wal_document()):
            return doc, tx.wal_path
        return doc, _find_wal_path_for_doc(root, doc)
    if isinstance(wal, (str, Path)):
        path = Path(wal)
        if not path.is_absolute():
            path = root / path
        doc, corrupt = _read_wal_doc(path)
        if corrupt or doc is None:
            return None, path
        return doc, path
    return None, None


def _restore_active_snapshots(root: Path, doc: Mapping[str, Any],
                              *, tx: ArchiveTransaction | None = None) -> list[str]:
    """Restore active targets with current-byte CAS (R4).

    Preflight every target before touching any file.  Allowed current states:
      * already equal to expected-before -> no-op (do not rewrite);
      * equal to expected-after (transaction-written bytes) -> restore snapshot
        / remove created file;
      * anything else (external/user edit, missing unexpected, non-regular)
        -> E_ARCHIVE_RESTORE_CONFLICT fail-closed, WAL + current bytes kept.
    """
    after_by_path: dict[str, str] = {}
    for entry in doc.get("target_bytes") or []:
        if isinstance(entry, Mapping) and isinstance(entry.get("path"), str):
            sha = entry.get("sha256")
            if isinstance(sha, str):
                after_by_path[entry["path"]] = sha
    actions: list[tuple[str, str, Path, bytes | None, int | None]] = []
    for entry in doc.get("active_snapshots") or []:
        rel = entry.get("path")
        if not isinstance(rel, str):
            continue
        ok, _reason = _safe_rel(rel)
        if not ok:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "unsafe snapshot path", [rel])
        target = root / rel
        if target.is_symlink():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_SYMLINK,
                "rollback target active path is symlink", [rel])
        if target.exists() and not target.is_file():
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                "rollback target active path is not a regular file", [rel])
        before_sha = entry.get("sha256") if entry.get("existed") else None
        after_sha = after_by_path.get(rel)
        current_sha: str | None = None
        if target.is_file():
            try:
                current_sha = hashlib.sha256(target.read_bytes()).hexdigest()
            except OSError as exc:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    f"cannot read current active target for CAS: {exc}", [rel])
        if current_sha == before_sha:
            # Already in the expected pre-transaction state: no-op.
            actions.append(("noop", rel, target, None, None))
            continue
        if after_sha is None or current_sha != after_sha:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                "active target changed externally after transaction write; "
                "refusing rollback/overwrite (WAL and current bytes preserved)",
                [rel])
        if entry.get("existed"):
            snap_rel = entry.get("snapshot_path")
            if isinstance(snap_rel, str):
                snap_ok, snap_reason = _safe_rel(snap_rel)
                if not snap_ok:
                    raise ArchiveTxError(
                        archive_contract.E_ARCHIVE_PATH_ESCAPE,
                        f"unsafe snapshot_path: {snap_reason}", [rel])
                parts = Path(snap_rel).parts
                archived_parts = ("PhysGo", "archived")
                if (len(parts) < 4
                        or tuple(parts[:2]) != archived_parts
                        or not (parts[2].startswith(".wal-staging-")
                                or parts[2].startswith(".staging-"))
                        or "active-snapshots" not in parts[2:]):
                    raise ArchiveTxError(
                        archive_contract.E_ARCHIVE_WAL_CORRUPT,
                        "snapshot_path outside WAL staging active-snapshots",
                        [rel])
                snap = root / Path(*parts)
                if snap.is_symlink():
                    raise ArchiveTxError(
                        archive_contract.E_ARCHIVE_SYMLINK,
                        "active snapshot is symlink", [rel])
            elif tx is not None:
                snap = tx.staging_dir / "active-snapshots" / (
                    hashlib.sha256(rel.encode("utf-8")).hexdigest()[:16])
            else:
                snap = None
            if snap is None or not snap.is_file():
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    "active snapshot bytes missing", [rel])
            data = snap.read_bytes()
            expected_sha = entry.get("sha256")
            if not isinstance(expected_sha, str) or \
                    not archive_contract._is_hex64(expected_sha):
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "active snapshot expected sha256 missing/invalid", [rel])
            if hashlib.sha256(data).hexdigest() != expected_sha:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    "active snapshot hash mismatch", [rel])
            actions.append(("restore", rel, target, data, 0o644))
        else:
            actions.append(("remove", rel, target, None, None))
    restored: list[str] = []
    for kind, rel, target, data, mode in actions:
        if kind == "noop":
            continue
        if kind == "restore":
            assert data is not None
            _atomic_write_bytes(target, data, mode or 0o644)
            restored.append(rel)
        elif kind == "remove":
            try:
                target.unlink()
                restored.append(rel)
            except OSError as exc:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    f"cannot remove created active file: {exc}", [rel])
    return restored


def rollback_from_wal(root: str | Path, wal: Any = None, *,
                      remove_wal: bool = True,
                      tx: ArchiveTransaction | None = None,
                      wal_path: str | Path | None = None) -> dict:
    """Rollback active bytes from WAL snapshots, quarantine new package."""
    root_path = _root_path(root)
    doc, resolved_wal_path = _wal_from_arg(
        root_path, wal, tx=tx, wal_path=wal_path)
    wal_path = resolved_wal_path
    if doc is None:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "archive WAL missing/corrupt")
    tx_kind = doc.get("tx_kind")
    expected_event = doc.get("expected_log_event") or {}
    # If event+anchor already committed, rollback is refused unless caller
    # explicitly uses forward roll; committed transactions are preserved.
    log_state = verify_log_chain(root_path)
    committed_event = False
    if log_state.get("ok"):
        head = log_state.get("head") or {}
        if (head.get("seq") == expected_event.get("seq")
                and head.get("event_sha256") == expected_event.get("event_sha256")):
            committed_event = True
    if committed_event:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "transaction already committed; rollback refused")
    # R3: the expected log event may already be durable while HEAD anchor write
    # failed/was interrupted.  Rolling back then would delete the WAL and leave
    # an unanchored durable event (unrecoverable); refuse and keep WAL/package/
    # active snapshots for recover(apply=True) forward roll instead.
    exp_seq = expected_event.get("seq") if isinstance(expected_event, Mapping) else None
    exp_sha = expected_event.get("event_sha256") \
        if isinstance(expected_event, Mapping) else None
    if exp_seq is not None and isinstance(exp_sha, str):
        raw_log = _log_path(root_path).read_bytes() \
            if _log_path(root_path).exists() else b""
        evs, _prefix, _perrs, _torn = _parse_log_lines(raw_log)
        for ev in evs:
            if isinstance(ev, Mapping) and ev.get("seq") == exp_seq \
                    and ev.get("event_sha256") == exp_sha:
                raise ArchiveTxError(
                    archive_contract.E_ARCHIVE_LOG_CHAIN,
                    "transaction log event is durable although HEAD anchor is "
                    "missing; rollback refused (WAL retained; recover forward).")
    restored = _restore_active_snapshots(
        root_path, doc, tx=(tx or (wal if isinstance(wal, ArchiveTransaction) else None)))
    quarantined = None
    if isinstance(tx_kind, str) and tx_kind.endswith("_apply"):
        q = quarantine_uncommitted_package(root_path, doc)
        quarantined = q.get("path") if q.get("quarantined") else None
    # Remove package-local resummarize snapshot before the WAL disappears so a
    # crash between the two steps stays recoverable (WAL + staging remain).
    if isinstance(tx_kind, str) and tx_kind.endswith("_resummarize"):
        expected_ev = doc.get("expected_log_event") or {}
        target_pkg = expected_ev.get("package") or doc.get("target_package")
        snapshot_errors = _remove_resummarize_snapshot(
            root_path,
            target_pkg,
            expected_ev.get("seq"))
        if snapshot_errors:
            first = snapshot_errors[0]
            raise ArchiveTxError(
                first.get("error_code")
                or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                first.get("error") or "resummarize snapshot cleanup failed",
                list(first.get("locators") or []))
    # Remove the WAL before staging bytes: if WAL unlink fails the transaction
    # remains fully recoverable (WAL + active snapshots still present).
    if remove_wal and wal_path is not None and wal_path.exists():
        try:
            wal_path.unlink()
            _fsync_dir(wal_path.parent)
        except OSError as exc:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                f"cannot remove archive WAL during rollback: {exc}",
                [wal_path.name]) from None
    # Clean staging bytes after rollback (evidence preserved in quarantine).
    staging_ref = doc.get("staging_ref")
    if isinstance(staging_ref, str):
        staging_dir = _archived(root_path) / Path(staging_ref).name
        if staging_dir.exists() and staging_dir.name.startswith(".wal-staging-"):
            _remove_tree(staging_dir)
    return {
        "ok": True,
        "action": "rollback",
        "restored": restored,
        "quarantined": quarantined,
        "tx_id": doc.get("tx_id"),
        "tx_kind": tx_kind,
    }


def forward_roll_from_wal(root: str | Path, wal: Any = None, *,
                          tx: ArchiveTransaction | None = None,
                          remove_wal: bool = True) -> dict:
    """Forward-roll event-written-anchor-missing state using WAL expected event."""
    root_path = _root_path(root)
    doc, wal_path = _wal_from_arg(root_path, wal)
    if doc is None:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "archive WAL missing/corrupt")
    expected_event = doc.get("expected_log_event")
    expected_anchor = doc.get("expected_head_anchor")
    if not isinstance(expected_event, Mapping) or not isinstance(expected_anchor, Mapping):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "WAL expected event/anchor missing")
    if (expected_anchor.get("schema_version", 1) != 1
            or expected_anchor.get("seq") != expected_event.get("seq")
            or expected_anchor.get("event_sha256")
            != expected_event.get("event_sha256")
            or archive_contract.compute_event_sha256(
                {k: v for k, v in expected_event.items()
                 if k != "event_sha256"})
            != expected_event.get("event_sha256")):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "WAL expected anchor/event binding invalid; forward roll refused")
    raw = _log_path(root_path).read_bytes() if _log_path(root_path).exists() else b""
    events, _prefix, errors, _torn = _parse_log_lines(raw)
    if errors:
        first = errors[0]
        raise ArchiveTxError(
            first.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid during forward roll",
            first.get("locators") or [])
    matching = [
        event for event in events
        if event.get("seq") == expected_event.get("seq")
        and event.get("event_sha256") == expected_event.get("event_sha256")
    ]
    if not matching:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LOG_CHAIN,
            "expected log event not present; forward roll refused")
    if not events or events[-1].get("seq") != expected_event.get("seq") \
            or events[-1].get("event_sha256") != expected_event.get("event_sha256"):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "expected log event is not the last event; forward roll refused")
    _write_head_anchor(root_path, expected_anchor)
    # Remove active staging snapshots only after anchor fsync.
    staging_ref = doc.get("staging_ref")
    if isinstance(staging_ref, str):
        staging_dir = _archived(root_path) / Path(staging_ref).name
        if staging_dir.exists() and staging_dir.name.startswith(".wal-staging-"):
            _remove_tree(staging_dir)
    cleanup_errors: list[dict] = []
    cleanup_deleted: list[str] = []
    if doc.get("tx_kind") == "archive_apply":
        cleanup = cleanup_committed_sources(
            root_path, doc.get("source_move_list"), crash_hook=False,
            wal_doc=doc)
        cleanup_errors = list(cleanup.get("errors") or [])
        cleanup_deleted = list(cleanup.get("deleted") or [])
        if cleanup_errors:
            return {
                "ok": False,
                "action": "forward_roll",
                "wal_retained": True,
                "errors": cleanup_errors,
                "error_code": cleanup_errors[0].get("error_code"),
                "deleted_sources": cleanup_deleted,
                "anchor": dict(expected_anchor),
                "tx_id": doc.get("tx_id"),
                "tx_kind": doc.get("tx_kind"),
            }
    elif doc.get("tx_kind") == "records_apply":
        cleanup = cleanup_committed_records_sources(
            root_path, crash_hook=False, wal_doc=doc)
        cleanup_errors = list(cleanup.get("errors") or [])
        cleanup_deleted = list(cleanup.get("deleted") or [])
        if cleanup_errors:
            return {
                "ok": False,
                "action": "forward_roll",
                "wal_retained": True,
                "errors": cleanup_errors,
                "error_code": cleanup_errors[0].get("error_code"),
                "deleted_sources": cleanup_deleted,
                "anchor": dict(expected_anchor),
                "tx_id": doc.get("tx_id"),
                "tx_kind": doc.get("tx_kind"),
            }
    elif doc.get("tx_kind") in ("archive_resummarize",
                                "history_resummarize"):
        expected_pkg = (
            expected_event.get("package") or doc.get("target_package"))
        cleanup_errors = _cleanup_resummarize_temps(root_path, expected_pkg)
        if cleanup_errors:
            return {
                "ok": False,
                "action": "forward_roll",
                "wal_retained": True,
                "errors": cleanup_errors,
                "error_code": cleanup_errors[0].get("error_code"),
                "deleted_sources": cleanup_deleted,
                "anchor": dict(expected_anchor),
                "tx_id": doc.get("tx_id"),
                "tx_kind": doc.get("tx_kind"),
            }
    if remove_wal and wal_path is not None and wal_path.exists():
        try:
            wal_path.unlink()
            _fsync_dir(wal_path.parent)
        except OSError:
            pass
    return {
        "ok": True,
        "action": "forward",
        "anchor": dict(expected_anchor),
        "tx_id": doc.get("tx_id"),
        "tx_kind": doc.get("tx_kind"),
        "deleted_sources": cleanup_deleted,
    }


def _validate_wal_doc_for_recover(root: Path,
                                  doc: Mapping[str, Any]) -> list[dict]:
    """Strict WAL/expected event/anchor consistency validation for recover."""
    errors: list[dict] = []
    code = archive_contract.E_ARCHIVE_WAL_CORRUPT
    if doc.get("schema_version") != 1:
        errors.append({"error_code": code, "error": "WAL schema_version != 1",
                       "locators": ["schema_version"]})
    tx_kind = doc.get("tx_kind")
    package_type = doc.get("package_type")
    target_package = doc.get("target_package")
    if tx_kind not in archive_contract.TX_KINDS:
        errors.append({"error_code": code, "error": "WAL tx_kind invalid",
                       "locators": ["tx_kind"]})
    if package_type not in archive_contract.PACKAGE_TYPES:
        errors.append({"error_code": code, "error": "WAL package_type invalid",
                       "locators": ["package_type"]})
    if not isinstance(target_package, str) or not target_package:
        errors.append({"error_code": code, "error": "WAL target_package invalid",
                       "locators": ["target_package"]})
    plan_sha = doc.get("plan_sha256")
    if not archive_contract._is_hex64(plan_sha):
        errors.append({"error_code": code, "error": "WAL plan_sha256 invalid",
                       "locators": ["plan_sha256"]})
    approval = doc.get("approval")
    approval_errors = archive_contract.validate_approval(approval)
    if approval_errors:
        errors.extend(approval_errors)
    elif isinstance(approval, Mapping) and approval.get("plan_sha256") != plan_sha:
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "error": "WAL approval.plan_sha256 mismatch",
            "locators": ["approval/plan_sha256"],
        })
    base_seq = doc.get("base_log_seq")
    base_head = doc.get("base_log_head_sha256")
    if not isinstance(base_seq, int) or isinstance(base_seq, bool) or base_seq < 0:
        errors.append({"error_code": code, "error": "WAL base_log_seq invalid",
                       "locators": ["base_log_seq"]})
    elif base_seq == 0 and base_head is not None:
        errors.append({"error_code": code,
                       "error": "WAL base_log_head must be null for seq 0",
                       "locators": ["base_log_head_sha256"]})
    elif base_seq > 0 and not archive_contract._is_hex64(base_head):
        errors.append({"error_code": code,
                       "error": "WAL base_log_head invalid",
                       "locators": ["base_log_head_sha256"]})
    event = doc.get("expected_log_event")
    anchor = doc.get("expected_head_anchor")
    if not isinstance(event, Mapping):
        errors.append({"error_code": code, "error": "WAL expected event missing",
                       "locators": ["expected_log_event"]})
        return errors
    if not isinstance(anchor, Mapping):
        errors.append({"error_code": code, "error": "WAL expected anchor missing",
                       "locators": ["expected_head_anchor"]})
        return errors
    if (event.get("event_type") != tx_kind or event.get("tx_kind") != tx_kind
            or event.get("package") != target_package
            or event.get("package_type") != package_type
            or event.get("plan_sha256") != plan_sha
            or event.get("approval") != approval):
        errors.append({
            "error_code": code,
            "error": "WAL expected event identity mismatch",
            "locators": ["expected_log_event"],
        })
    if isinstance(base_seq, int) and (
            event.get("seq") != base_seq + 1
            or event.get("base_log_seq") != base_seq
            or event.get("prev_event_sha256") != base_head
            or event.get("base_log_head_sha256") != base_head):
        errors.append({
            "error_code": code,
            "error": "WAL expected event base/seq mismatch",
            "locators": ["expected_log_event"],
        })
    expected_sha = event.get("event_sha256")
    if not archive_contract._is_hex64(expected_sha):
        errors.append({"error_code": code,
                       "error": "WAL expected event sha invalid",
                       "locators": ["expected_log_event/event_sha256"]})
    else:
        try:
            recomputed = archive_contract.compute_event_sha256(
                {k: v for k, v in event.items() if k != "event_sha256"})
        except (TypeError, ValueError) as exc:
            errors.append({"error_code": code,
                           "error": f"WAL expected event canonical failed: {exc}",
                           "locators": ["expected_log_event"]})
        else:
            if recomputed != expected_sha:
                errors.append({
                    "error_code": code,
                    "error": "WAL expected event event_sha256 mismatch",
                    "locators": ["expected_log_event/event_sha256"],
                })
    if (anchor.get("schema_version", 1) != 1
            or anchor.get("seq") != event.get("seq")
            or anchor.get("event_sha256") != event.get("event_sha256")):
        errors.append({
            "error_code": code,
            "error": "WAL expected anchor does not bind expected event",
            "locators": ["expected_head_anchor"],
        })
    if not errors:
        ev_seq = event.get("seq")
        prev = None if ev_seq == 1 else {
            "seq": ev_seq - 1,
            "event_sha256": base_head,
            "event_type": event.get("event_type"),
            "package": event.get("package"),
            "package_type": event.get("package_type"),
        }
        val_errs = archive_contract.validate_archive_log_event(
            event, prev=prev,
            expected_base={"seq": base_seq, "event_sha256": base_head},
            expected_anchor=anchor)
        errors.extend(val_errs)
    return errors


def repair_log_torn_tail(root: str | Path, *, apply: bool = False,
                         plan_sha256: str | None = None,
                         approval: Mapping[str, Any] | None = None) -> dict:
    """Detect (default) or repair uncommitted torn/unanchored log tail."""
    root_path = _root_path(root)
    detected = detect_torn_tail(root_path)
    if not detected.get("ok"):
        return {
            "ok": False,
            "error_code": detected.get("error_code")
            or archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "errors": detected.get("errors") or [],
            "anchored_damage": True,
            "torn_tail": detected.get("torn_tail"),
            "locators": [f"PhysGo/archived/{LOG_FILENAME}"],
        }
    if not detected.get("torn_tail") and not detected.get("uncommitted_tail"):
        return {"ok": True, "torn_tail": False, "repaired": False, "apply": bool(apply)}
    log_path = _log_path(root_path)
    raw = log_path.read_bytes()
    prefix_len = int(detected.get("prefix_len") or 0)
    torn_bytes = raw[prefix_len:]
    if not apply:
        return {
            "ok": True,
            "torn_tail": True,
            "repaired": False,
            "apply": False,
            "prefix_len": prefix_len,
            "torn_bytes": len(torn_bytes),
            "anchor": detected.get("anchor"),
        }
    try:
        with tx_lock.project_lock(root_path):
            _assert_no_blocking_wal(root_path, allow_archive_tx=None)
            # Re-detect under lock.
            detected = detect_torn_tail(root_path)
            if not detected.get("ok"):
                return detected
            if not detected.get("torn_tail") and not detected.get("uncommitted_tail"):
                return {"ok": True, "torn_tail": False, "repaired": False,
                        "apply": True}
            raw = log_path.read_bytes()
            prefix_len = int(detected.get("prefix_len") or 0)
            torn_bytes = raw[prefix_len:]
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            archived = _archived(root_path)
            archived.mkdir(parents=True, exist_ok=True)
            qdir = _quarantine_dir(root_path, stamp, "log-torn-tail")
            qdir.mkdir(parents=True, exist_ok=True)
            (qdir / "torn-tail.bin").write_bytes(torn_bytes)
            _atomic_write_bytes(
                qdir / "evidence.json",
                archive_contract.canonical_json({
                    "schema_version": 1,
                    "prefix_len": prefix_len,
                    "torn_bytes": len(torn_bytes),
                    "torn_sha256": hashlib.sha256(torn_bytes).hexdigest(),
                    "anchor": detected.get("anchor"),
                    "created_at": _now_iso(),
                }) + b"\n",
                0o644,
            )
            # Build archive_log_repair event + anchor before any log mutation.
            anchor = detected.get("anchor")
            base_seq = int(anchor.get("seq") or 0) if anchor else 0
            base_head = anchor.get("event_sha256") if anchor else None
            seq = base_seq + 1
            plan_sha = plan_sha256 if isinstance(plan_sha256, str) and \
                archive_contract._is_hex64(plan_sha256) else "0" * 64
            approval_obj = approval if isinstance(approval, Mapping) else {
                "plan_sha256": plan_sha,
                "quote": "archive_log_repair",
                "approved_at": _now_iso(),
            }
            approval_errors = archive_contract.validate_approval(approval_obj)
            if approval_errors:
                return {"ok": False,
                        "error_code": archive_contract.E_ARCHIVE_APPROVAL_MISSING,
                        "errors": approval_errors}
            repair_package = f"records/1970-01-01-log-repair-{seq:04d}"
            body = {
                "seq": seq,
                "prev_event_sha256": base_head,
                "event_sha256": None,
                "ts": _now_iso(),
                "event_type": "archive_log_repair",
                "tx_kind": "archive_log_repair",
                "tx_id": f"log-repair-{stamp}",
                "plan_sha256": plan_sha,
                "approval": dict(approval_obj),
                "package": repair_package,
                "package_type": "records",
                "manifest_core_sha256": "0" * 64,
                "manifest_file_sha256": "0" * 64,
                "active_expected_sha256": "0" * 64,
                "base_log_seq": base_seq,
                "base_log_head_sha256": base_head,
                "phase": None,
                "verification_status": None,
                "unaccepted_archive": False,
                "items_summary": [],
                "original_paths": [],
                "state": "repaired",
                "quarantine_path": qdir.relative_to(root_path).as_posix(),
                "repair_prefix_seq": base_seq,
                "repair_prefix_event_sha256": base_head,
            }
            body["event_sha256"] = archive_contract.compute_event_sha256(body)
            prev_anchor_event = detected.get("anchor_event")
            errors = archive_contract.validate_archive_log_event(
                body, prev=prev_anchor_event if isinstance(prev_anchor_event, Mapping) else None,
                expected_base={"seq": base_seq, "event_sha256": base_head},
                expected_anchor={"schema_version": 1, "seq": seq,
                                 "event_sha256": body["event_sha256"]})
            if errors:
                return {"ok": False,
                        "error_code": errors[0].get("error_code")
                        or archive_contract.E_ARCHIVE_LOG_CHAIN,
                        "errors": errors}
            new_anchor = {"schema_version": 1, "seq": seq,
                          "event_sha256": body["event_sha256"]}
            repair_wal_path = (
                _wal_dir(root_path)
                / f"{ARCHIVE_WAL_PREFIX}log-repair-{stamp}.json")
            repair_wal_doc = {
                "schema_version": 1,
                "tx_kind": "archive_log_repair",
                "tx_id": body["tx_id"],
                "plan_sha256": plan_sha,
                "approval": dict(approval_obj),
                "base_log_seq": base_seq,
                "base_log_head_sha256": base_head,
                "expected_log_event": body,
                "expected_head_anchor": new_anchor,
                "target_package": repair_package,
                "package_type": "records",
                "staging_ref": f".wal-staging-log-repair-{stamp}",
                "target_bytes": [],
                "active_snapshots": [],
                "source_move_list": [],
                "steps": {},
                "step_marker": {"step": "repair_pending"},
                "created_at": _now_iso(),
            }
            _atomic_write_bytes(
                repair_wal_path,
                archive_contract.canonical_json(repair_wal_doc) + b"\n",
                0o600,
            )
            _maybe_crash("repair-wal-pending")
            # Truncate to committed anchor prefix.
            _atomic_write_bytes(log_path, raw[:prefix_len], 0o644)
            _maybe_crash("repair-truncate")
            with open(log_path, "ab") as handle:
                handle.write(archive_contract.canonical_json(body) + b"\n")
                handle.flush()
                os.fsync(handle.fileno())
            _fsync_dir(archived)
            _maybe_crash("repair-event")
            _write_head_anchor(root_path, new_anchor)
            try:
                repair_wal_path.unlink()
                _fsync_dir(repair_wal_path.parent)
            except OSError:
                pass
            return {
                "ok": True,
                "torn_tail": True,
                "repaired": True,
                "apply": True,
                "quarantined": qdir.relative_to(root_path).as_posix(),
                "repair_event": body,
                "anchor": new_anchor,
            }
    except tx_lock.TxLockTimeout as exc:
        return {"ok": False, "error_code": archive_contract.E_WAL_PENDING,
                "error": str(exc)}
    except ArchiveTxError as exc:
        return exc.to_dict()


def recover(root: str | Path, apply: bool = False) -> dict:
    """Recover pending archive WAL transactions; dry-run by default."""
    root_path = _root_path(root)
    wal_guard = _load_wal_guard()
    if wal_guard is not None and callable(getattr(wal_guard, "archive_wal_pending", None)):
        pending = wal_guard.archive_wal_pending(root_path)
        wal_paths = [entry.get("path") for entry in pending]
    else:
        pending = _scan_pending_wal(root_path, kinds=("archive",))
        wal_paths = [entry["path"] for entry in pending]
    torn = detect_torn_tail(root_path)
    report = {
        "ok": True,
        "apply": bool(apply),
        "pending_wal": wal_paths,
        "torn_tail": bool(torn.get("torn_tail")),
        "anchored_damage": bool(torn.get("anchored_damage")),
        "actions": [],
        "errors": [],
    }
    if torn.get("anchored_damage") and not pending:
        report["ok"] = False
        report["error_code"] = archive_contract.E_ARCHIVE_HEAD_MISMATCH
        report["errors"].extend(torn.get("errors") or [])
    if not apply:
        for entry in pending:
            report["actions"].append({
                "action": "would_recover",
                "wal": entry.get("path"),
                "corrupt": bool(entry.get("corrupt")),
            })
        return report
    if torn.get("anchored_damage") and not pending:
        report["ok"] = False
        report["errors"].append({
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "error": "anchored log tail damaged; preserve evidence and stop",
        })
        return report
    archived_dir_pre = _archived(root_path)
    staging_leftover = (
        archived_dir_pre.is_dir()
        and (any(archived_dir_pre.glob(".staging-*"))
             or any(archived_dir_pre.glob(".wal-staging-*"))))
    if (not pending and not torn.get("torn_tail")
            and not torn.get("uncommitted_tail") and not staging_leftover):
        return report
    try:
        with tx_lock.project_lock(root_path):
            for entry in pending:
                path = Path(entry.get("path"))
                doc, corrupt = _read_wal_doc(path)
                if corrupt or doc is None:
                    report["ok"] = False
                    report["errors"].append({
                        "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                        "error": f"corrupt archive WAL: {path}",
                        "locators": [str(path.relative_to(root_path))
                                     if str(path).startswith(str(root_path)) else str(path)],
                    })
                    continue
                # Validate WAL schema basics.
                required = (
                    "schema_version", "tx_kind", "tx_id", "plan_sha256",
                    "approval", "base_log_seq", "base_log_head_sha256",
                    "expected_log_event", "expected_head_anchor",
                    "target_package", "package_type", "staging_ref",
                    "target_bytes", "active_snapshots", "source_move_list",
                    "steps", "step_marker", "created_at",
                )
                missing = [key for key in required if key not in doc]
                if missing:
                    report["ok"] = False
                    report["errors"].append({
                        "error_code": archive_contract.E_ARCHIVE_WAL_CORRUPT,
                        "error": f"WAL missing fields: {missing}",
                        "locators": [path.name],
                    })
                    continue
                wal_errors = _validate_wal_doc_for_recover(root_path, doc)
                if wal_errors:
                    report["ok"] = False
                    report["errors"].extend(wal_errors)
                    continue
                expected_event = doc.get("expected_log_event")
                expected_anchor = doc.get("expected_head_anchor")
                if doc.get("tx_kind") == "archive_log_repair":
                    raw_log = (_log_path(root_path).read_bytes()
                               if _log_path(root_path).exists() else b"")
                    log_events, _prefix, _parse_errs, _torn = _parse_log_lines(raw_log)
                    repair_event_present = any(
                        isinstance(event, Mapping)
                        and event.get("seq") == expected_event.get("seq")
                        and event.get("event_sha256") == expected_event.get("event_sha256")
                        for event in log_events
                    )
                    head_now, _head_errs = _read_head(root_path)
                    anchor_now_present = (
                        isinstance(head_now, Mapping)
                        and head_now.get("seq") == expected_anchor.get("seq")
                        and head_now.get("event_sha256") == expected_anchor.get("event_sha256")
                    )
                    if repair_event_present:
                        if not anchor_now_present:
                            _write_head_anchor(root_path, expected_anchor)
                        try:
                            path.unlink()
                            _fsync_dir(path.parent)
                        except OSError:
                            pass
                        report["actions"].append({
                            "action": "forward_roll",
                            "wal": path.name,
                            "seq": expected_event.get("seq"),
                            "event_sha256": expected_event.get("event_sha256"),
                            "tx_kind": "archive_log_repair",
                        })
                    else:
                        try:
                            path.unlink()
                            _fsync_dir(path.parent)
                        except OSError:
                            pass
                        report["actions"].append({
                            "action": "rollback",
                            "wal": path.name,
                            "restored": [],
                            "quarantined": None,
                            "tx_kind": "archive_log_repair",
                        })
                    continue
                log_state = verify_log_chain(root_path)
                if not log_state.get("ok"):
                    # Event may be appended but head anchor missing.
                    raw = _log_path(root_path).read_bytes() if _log_path(root_path).exists() else b""
                    evs, _prefix, errs, _torn = _parse_log_lines(raw)
                    if errs:
                        event_present_partial = any(
                            isinstance(event, Mapping)
                            and event.get("seq") == expected_event.get("seq")
                            and event.get("event_sha256")
                            == expected_event.get("event_sha256")
                            for event in evs)
                        only_torn = (
                            _torn and not event_present_partial
                            and all(e.get("error_code")
                                    == archive_contract.E_ARCHIVE_LOG_TORN_TAIL
                                    for e in errs))
                        if only_torn and not torn.get("anchored_damage"):
                            # Pending WAL + half-written/uncommitted log tail:
                            # event cannot be complete; rollback active bytes,
                            # quarantine new package, then repair torn tail.
                            action = rollback_from_wal(
                                root_path, path, remove_wal=True)
                            report["actions"].append({
                                "action": "rollback",
                                "wal": path.name,
                                "restored": action.get("restored", []),
                                "quarantined": action.get("quarantined"),
                                "torn_tail": True,
                            })
                            continue
                        report["ok"] = False
                        report["errors"].extend(errs)
                        continue
                    head, _head_errs = _read_head(root_path)
                else:
                    evs = log_state.get("events") or []
                    head = log_state.get("head")
                event_present = any(
                    event.get("seq") == expected_event.get("seq")
                    and event.get("event_sha256") == expected_event.get("event_sha256")
                    for event in evs
                )
                event_is_last = bool(evs) and (
                    evs[-1].get("seq") == expected_event.get("seq")
                    and evs[-1].get("event_sha256")
                    == expected_event.get("event_sha256"))
                anchor_present = (
                    isinstance(head, Mapping)
                    and head.get("seq") == expected_anchor.get("seq")
                    and head.get("event_sha256") == expected_anchor.get("event_sha256")
                )
                if event_present:
                    if not event_is_last:
                        report["ok"] = False
                        report["errors"].append({
                            "error_code":
                                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                            "error": "WAL expected event is not the last "
                                     "committed event; fail closed",
                            "locators": [path.name],
                        })
                        continue
                    if not anchor_present:
                        # Event fsynced but anchor missing -> forward roll.
                        action = forward_roll_from_wal(
                            root_path, path, remove_wal=True)
                        if not action.get("ok"):
                            report["ok"] = False
                            fwd_errors = action.get("errors") or [{
                                "error_code": action.get("error_code")
                                or archive_contract.E_ARCHIVE_WAL_CORRUPT,
                                "error": "forward roll cleanup failed; "
                                         "WAL retained",
                            }]
                            if not report.get("error_code"):
                                report["error_code"] = (
                                    fwd_errors[0].get("error_code")
                                    or action.get("error_code"))
                            report["errors"].extend(fwd_errors)
                            continue
                        report["actions"].append({
                            "action": "forward_roll",
                            "wal": path.name,
                            "seq": expected_event.get("seq"),
                            "event_sha256": expected_event.get("event_sha256"),
                        })
                    else:
                        action = {"ok": True, "action": "already_committed"}
                        cleanup_deleted: list[str] = []
                        if doc.get("tx_kind") == "archive_apply":
                            cleanup = cleanup_committed_sources(
                                root_path, doc.get("source_move_list"),
                                crash_hook=False, wal_doc=doc)
                            if cleanup["errors"]:
                                report["ok"] = False
                                if not report.get("error_code"):
                                    report["error_code"] = (
                                        cleanup["errors"][0].get("error_code"))
                                report["errors"].extend(cleanup["errors"])
                                continue
                            cleanup_deleted = cleanup["deleted"]
                        elif doc.get("tx_kind") == "records_apply":
                            cleanup = cleanup_committed_records_sources(
                                root_path, crash_hook=False, wal_doc=doc)
                            if cleanup["errors"]:
                                report["ok"] = False
                                if not report.get("error_code"):
                                    report["error_code"] = (
                                        cleanup["errors"][0].get("error_code"))
                                report["errors"].extend(cleanup["errors"])
                                continue
                            cleanup_deleted = cleanup["deleted"]
                        elif doc.get("tx_kind") in (
                                "archive_resummarize", "history_resummarize"):
                            resum_cleanup_errors = \
                                _cleanup_resummarize_temps(
                                    root_path,
                                    expected_event.get("package")
                                    or doc.get("target_package"))
                            if resum_cleanup_errors:
                                report["ok"] = False
                                if not report.get("error_code"):
                                    report["error_code"] = (
                                        resum_cleanup_errors[0].get(
                                            "error_code"))
                                report["errors"].extend(resum_cleanup_errors)
                                continue
                        # Committed transaction leftover WAL: cleanup only.
                        try:
                            path.unlink()
                            _fsync_dir(path.parent)
                        except OSError:
                            pass
                        report["actions"].append({
                            "action": "cleanup_committed_wal",
                            "wal": path.name,
                            "deleted_sources": cleanup_deleted,
                        })
                else:
                    # Event missing/half/mismatch -> rollback active bytes.
                    action = rollback_from_wal(root_path, path, remove_wal=True)
                    report["actions"].append({
                        "action": "rollback",
                        "wal": path.name,
                        "restored": action.get("restored", []),
                        "quarantined": action.get("quarantined"),
                    })
            final_torn = detect_torn_tail(root_path)
            if final_torn.get("anchored_damage"):
                report["ok"] = False
                report["error_code"] = archive_contract.E_ARCHIVE_HEAD_MISMATCH
                report["errors"].extend(final_torn.get("errors") or [{
                    "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                    "error": "anchored log tail damaged; preserve evidence and stop",
                }])
            # Repair torn tail after WAL handling if still present.
            archived_dir = _archived(root_path)
            if archived_dir.is_dir():
                referenced_staging: set[str] = set()
                for wal_candidate in sorted(
                        (root_path / "PhysGo").glob(ARCHIVE_WAL_GLOB)):
                    wdoc, wcorrupt = _read_wal_doc(wal_candidate)
                    if not wcorrupt and isinstance(wdoc, Mapping):
                        sref = wdoc.get("staging_ref")
                        if isinstance(sref, str) and sref:
                            referenced_staging.add(Path(sref).name)
                leftovers = sorted(
                    set(archived_dir.glob(".staging-*"))
                    | set(archived_dir.glob(".wal-staging-*")))
                for child in leftovers:
                    if (child.name.startswith(".wal-staging-")
                            and child.name in referenced_staging):
                        continue
                    if child.is_dir() and not child.is_symlink():
                        stamp = datetime.now(timezone.utc).strftime(
                            "%Y%m%dT%H%M%SZ")
                        qdir = _quarantine_dir(
                            root_path, stamp, child.name.lstrip("."))
                        try:
                            os.rename(child, qdir)
                            _fsync_dir(archived_dir)
                            report["actions"].append({
                                "action": "quarantine_uncommitted_staging",
                                "staging": child.name,
                                "quarantined": qdir.relative_to(
                                    root_path).as_posix(),
                            })
                        except OSError as exc:
                            report["ok"] = False
                            report["errors"].append({
                                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                                "error": f"cannot quarantine staging {child.name}: {exc}",
                            })
            if detect_torn_tail(root_path).get("torn_tail"):
                repair = repair_log_torn_tail(root_path, apply=True)
                if not repair.get("ok"):
                    report["ok"] = False
                    report["errors"].extend(repair.get("errors") or [])
                else:
                    report["actions"].append({
                        "action": "repair_log_torn_tail",
                        "quarantined": repair.get("quarantined"),
                        "repaired": repair.get("repaired"),
                    })
    except tx_lock.TxLockTimeout as exc:
        report["ok"] = False
        report["error_code"] = archive_contract.E_WAL_PENDING
        report["errors"].append({
            "error_code": archive_contract.E_WAL_PENDING,
            "error": str(exc),
        })
    except ArchiveTxError as exc:
        report["ok"] = False
        report["error_code"] = exc.error_code
        report["errors"].append({
            "error_code": exc.error_code,
            "error": exc.message,
            "locators": list(exc.locators or []),
        })
    except Exception as exc:  # noqa: BLE001 - recover must stay structured
        code = (getattr(exc, "error_code", None)
                or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT)
        report["ok"] = False
        report["error_code"] = code
        report["errors"].append({
            "error_code": code,
            "error": f"archive recover failed: {type(exc).__name__}: {exc}",
            "locators": [],
        })
    return report


# ─── W4b: restore two contracts / F03 / merge / lifecycle / cross-volume ────


def validate_package_lifecycle(lifecycle: Any, op: Any, *,
                               package_type: str | None = None) -> list[dict]:
    """Return lifecycle transition guard errors (restored is terminal)."""
    errors: list[dict] = []
    if lifecycle not in (None, "committed", "resummarized", "restored"):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"invalid lifecycle: {lifecycle!r}",
            "locator": "lifecycle",
            "locators": ["lifecycle"],
        })
        return errors
    if package_type == "records" and op in (
            "resummarize", "archive_resummarize", "history_resummarize"):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "error": "records packages have no resummarize/overlay",
            "locator": "package_type",
            "locators": ["package_type"],
        })
    if lifecycle == "restored":
        allowed_ops = ("verify", "restore", "archive_restore", "records_restore",
                       "history_restore")
        if op not in allowed_ops:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
                "error": (
                    "restored package is terminal; only verify or idempotent "
                    "restore/conflict is allowed (re-archive a new package)"),
                "locator": "lifecycle",
                "locators": ["lifecycle"],
            })
    return errors


def guard_restored_terminal(pkg: Any, op: Any = "restore", *,
                            root: Any = None,
                            lifecycle: str | None = None,
                            package_type: str | None = None) -> None:
    """Raise E_ARCHIVE_RESTORED_TERMINAL for old restored package write ops."""
    if lifecycle is None and isinstance(pkg, Mapping):
        lifecycle = pkg.get("lifecycle") or pkg.get("state")
    if lifecycle is None and root is not None:
        root_path = _root_path(root)
        package = pkg if isinstance(pkg, str) else (
            pkg.get("package") if isinstance(pkg, Mapping) else None)
        if package:
            errs = verify_package(root_path, package, deep=False)
            if not errs.get("ok"):
                raise ArchiveTxError(
                    errs.get("error_code")
                    or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    errs.get("error") or "package verify failed",
                    errs.get("locators") or [str(package)])
            lifecycle = errs.get("lifecycle")
            package_type = package_type or errs.get("package_type")
    errors = validate_package_lifecycle(
        lifecycle, op, package_type=package_type)
    if errors:
        first = errors[0]
        raise ArchiveTxError(
            first["error_code"], first["error"], first.get("locators") or [])


def three_baseline_reconstruct(B_orig: bytes | str, T: bytes | str | None,
                               T_exp: bytes | str | None) -> bytes:
    """F03: reconstruct B_orig with target domain T replaced by T_exp."""
    orig = B_orig.encode("utf-8") if isinstance(B_orig, str) else bytes(B_orig)
    if T is None:
        return orig
    target = T.encode("utf-8") if isinstance(T, str) else bytes(T)
    expected = target if T_exp is None else (
        T_exp.encode("utf-8") if isinstance(T_exp, str) else bytes(T_exp))
    if not target:
        return orig + expected if expected else orig
    if target in orig:
        return orig.replace(target, expected, 1)
    return orig


def check_extra_manifest_external(phase_dir: str | Path,
                                  manifest: Mapping[str, Any]) -> dict:
    """Detect files/dirs/symlinks in phase tree not listed in MANIFEST items."""
    phase_path = Path(phase_dir)
    envelope = manifest if isinstance(manifest, Mapping) else {}
    core = envelope.get("manifest_core") if isinstance(
        envelope.get("manifest_core"), Mapping) else envelope
    items = core.get("items") if isinstance(core, Mapping) else []
    items = items if isinstance(items, list) else []
    phase_dir_name = phase_path.name
    expected_files: set[str] = set()
    expected_dirs: set[str] = set()
    for item in items:
        if not isinstance(item, Mapping) or item.get("role") != "phase":
            continue
        original = item.get("original_path")
        if not isinstance(original, str):
            continue
        prefix = f"PhysGo/phases/{phase_dir_name}/"
        if original.startswith(prefix):
            rel = original[len(prefix):]
        else:
            rel = original
        if not rel:
            continue
        expected_files.add(rel)
        parent = Path(rel).parent
        while str(parent) not in ("", "."):
            expected_dirs.add(parent.as_posix())
            parent = parent.parent
    extra_files: list[str] = []
    extra_dirs: list[str] = []
    symlinks: list[str] = []
    special: list[str] = []
    errors: list[dict] = []
    if not phase_path.is_dir():
        return {
            "ok": False,
            "extra_files": [], "extra_dirs": [], "symlinks": [],
            "special": [],
            "errors": [{
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "phase directory missing",
                "locators": [str(phase_dir)],
            }],
        }
    for dirpath, dirnames, filenames in os.walk(phase_path, followlinks=False):
        base = Path(dirpath)
        for dirname in list(dirnames):
            child = base / dirname
            rel = child.relative_to(phase_path).as_posix()
            if child.is_symlink():
                symlinks.append(rel)
                dirnames.remove(dirname)
            elif rel not in expected_dirs:
                extra_dirs.append(rel)
        for filename in filenames:
            child = base / filename
            rel = child.relative_to(phase_path).as_posix()
            try:
                st = os.lstat(child)
            except OSError:
                extra_files.append(rel)
                continue
            if stat.S_ISLNK(st.st_mode):
                symlinks.append(rel)
            elif not stat.S_ISREG(st.st_mode):
                special.append(rel)
            elif rel not in expected_files:
                extra_files.append(rel)
    for rel in sorted(symlinks):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "manifest-external symlink in phase tree",
            "locator": rel, "locators": [rel],
        })
    for rel in sorted(special):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
            "error": "manifest-external special file in phase tree",
            "locator": rel, "locators": [rel],
        })
    for rel in sorted(extra_files) + sorted(extra_dirs):
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES,
            "error": "manifest-external extra file/dir in phase tree",
            "locator": rel, "locators": [rel],
        })
    return {
        "ok": not errors,
        "extra_files": sorted(extra_files),
        "extra_dirs": sorted(extra_dirs),
        "symlinks": sorted(symlinks),
        "special": sorted(special),
        "errors": errors,
    }


def stat_and_validate_source(path: Any, root: Any = None,
                             limits: Any = None) -> dict:
    """Stat/validate one source path (symlink/hardlink/special/mount/escape)."""
    source = Path(path)
    if root is None:
        probe = source if source.is_absolute() else Path(
            os.path.abspath(str(source)))
        found_root = None
        for parent in (probe, *probe.parents):
            if parent.name == "PhysGo":
                found_root = parent.parent
                break
        if found_root is not None:
            root = found_root
        else:
            root = probe.parent
            source = Path(probe.name)
    root_path = _root_path(root)
    try:
        rel = Path(os.path.abspath(
            str(source if source.is_absolute() else root_path / source)
        )).relative_to(Path(os.path.abspath(str(root_path))).as_posix()).as_posix()
    except Exception:  # noqa: BLE001
        rel = str(source)
    return archive_contract.check_source_path(root_path, rel, limits)


def copy_stream_verify(src: Any, dst: Any, *,
                       expected_sha256: str | None = None,
                       expected_size: int | None = None,
                       mode: int | None = None,
                       mtime_ns: int | None = None,
                       limits: Any = None) -> dict:
    """Bounded-memory stream copy with sha256/size verification/atomic rename."""
    source = Path(src)
    dest = Path(dst)
    try:
        st = os.lstat(source)
    except OSError as exc:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"source missing: {exc}", [str(source)]) from None
    if stat.S_ISLNK(st.st_mode):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SYMLINK,
            "symlink source rejected", [str(source)])
    if not stat.S_ISREG(st.st_mode):
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SPECIAL_FILE,
            "non-regular source rejected", [str(source)])
    max_bytes = archive_contract.MAX_PACKAGE_BYTES
    if isinstance(limits, archive_contract.ArchiveLimits):
        max_bytes = limits.max_package_bytes
    elif isinstance(limits, Mapping) and limits.get("max_package_bytes"):
        max_bytes = int(limits["max_package_bytes"])
    if st.st_size > max_bytes:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_LIMIT,
            "source exceeds max_package_bytes", [str(source)])
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".physgo-tmp-", dir=str(dest.parent))
    tmp_path = Path(tmp_name)
    digest = hashlib.sha256()
    size = 0
    try:
        with open(source, "rb") as reader, os.fdopen(fd, "wb") as writer:
            for chunk in iter(lambda: reader.read(1024 * 1024), b""):
                writer.write(chunk)
                digest.update(chunk)
                size += len(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        sha = digest.hexdigest()
        if expected_sha256 is not None and sha != expected_sha256:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "copied sha256 mismatch", [str(dest)])
        if expected_size is not None and size != int(expected_size):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "copied size mismatch", [str(dest)])
        os.chmod(tmp_path, stat.S_IMODE(st.st_mode) if mode is None else int(mode))
        use_mtime = st.st_mtime_ns if mtime_ns is None else int(mtime_ns)
        os.utime(tmp_path, ns=(use_mtime, use_mtime))
        os.replace(tmp_path, dest)
        _fsync_dir(dest.parent)
        return {
            "ok": True,
            "path": str(dest),
            "sha256": sha,
            "size": size,
            "mode": int(mode) if mode is not None else stat.S_IMODE(st.st_mode),
            "mtime_ns": use_mtime,
        }
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def space_preflight(path: Any, required_bytes: int, *,
                    min_free_reserve_bytes: int | None = None,
                    space_safety_factor: float | None = None) -> dict:
    """Disk-space preflight: required*factor + free reserve <= available."""
    target = Path(path)
    probe = target if target.exists() else target.parent
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    try:
        vfs = os.statvfs(str(probe))
        available = int(vfs.f_bavail) * int(vfs.f_frsize)
        total = int(vfs.f_blocks) * int(vfs.f_frsize)
    except OSError as exc:
        raise ArchiveTxError(
            archive_contract.E_ARCHIVE_SPACE,
            f"cannot stat filesystem: {exc}", [str(probe)]) from None
    reserve = (archive_contract.MIN_FREE_RESERVE_BYTES
               if min_free_reserve_bytes is None
               else int(min_free_reserve_bytes))
    factor = (archive_contract.SPACE_SAFETY_FACTOR
              if space_safety_factor is None
              else float(space_safety_factor))
    required = int(int(required_bytes) * factor) + reserve
    ok = available >= required
    return {
        "ok": ok,
        "required_bytes": required,
        "required_raw_bytes": int(required_bytes),
        "reserve_bytes": reserve,
        "factor": factor,
        "available_bytes": available,
        "total_bytes": total,
        "error_code": None if ok else archive_contract.E_ARCHIVE_SPACE,
    }


def enforce_limits(item_count: int = 0, total_bytes: int = 0,
                   limits: Any = None) -> dict:
    max_items = archive_contract.MAX_ITEMS_PER_PACKAGE
    max_bytes = archive_contract.MAX_PACKAGE_BYTES
    if isinstance(limits, archive_contract.ArchiveLimits):
        max_items = limits.max_items_per_package
        max_bytes = limits.max_package_bytes
    elif isinstance(limits, Mapping):
        max_items = int(limits.get("max_items_per_package", max_items))
        max_bytes = int(limits.get("max_package_bytes", max_bytes))
    errors: list[dict] = []
    if int(item_count) > max_items:
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_LIMIT,
            "error": "item count exceeds max_items_per_package",
            "locator": "item_count", "locators": ["item_count"],
        })
    if int(total_bytes) > max_bytes:
        errors.append({
            "error_code": archive_contract.E_ARCHIVE_LIMIT,
            "error": "bytes exceed max_package_bytes",
            "locator": "total_bytes", "locators": ["total_bytes"],
        })
    return {
        "ok": not errors,
        "error_code": errors[0]["error_code"] if errors else None,
        "item_count": int(item_count),
        "max_items": max_items,
        "total_bytes": int(total_bytes),
        "max_package_bytes": max_bytes,
        "errors": errors,
    }


def _normalize_package_arg(root: Path, package: Any) -> tuple[str | None, dict | None]:
    if not isinstance(package, (str, Path)):
        return None, {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_PLAN_INVALID,
            "error": "package must be string path",
            "message": "package must be string path",
            "locators": [],
        }
    raw = str(package).rstrip("/")
    if raw.startswith("PhysGo/archived/"):
        raw = raw[len("PhysGo/archived/"):]
    elif raw.startswith("archived/"):
        raw = raw[len("archived/"):]
    ok, reason = _safe_rel(raw)
    if not ok:
        return None, {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_PATH_ESCAPE,
            "error": f"invalid package path: {reason}",
            "message": f"invalid package path: {reason}",
            "locators": [str(package)],
        }
    if not raw.startswith("phases/"):
        return None, {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "error": "restore_phase_tree requires a phases/ package",
            "message": "restore_phase_tree requires a phases/ package",
            "locators": [raw],
        }
    return raw, None


def _snapshot_log_base(root: Path) -> tuple[dict | None, list[dict]]:
    verified = verify_log_chain(root)
    if not verified.get("ok"):
        first = (verified.get("errors") or [{}])[0]
        return None, [{
            "error_code": verified.get("error_code")
            or archive_contract.E_ARCHIVE_LOG_CHAIN,
            "error": first.get("error") or "ARCHIVE-LOG invalid",
            "locator": first.get("locator"),
            "locators": first.get("locators") or [],
        }]
    events = verified.get("events") or []
    last = events[-1] if events else None
    head_path = _head_path(root)
    head = verify_log_chain(root).get("head") or {}
    return {
        "log_seq": len(events),
        "log_head_sha256": last["event_sha256"] if last else None,
        "archive_head": head,
        "head_file_sha256": _sha_file(head_path) if head_path.is_file() else None,
    }, []


def _package_lifecycle_from_events(events: list[Mapping[str, Any]],
                                   package: str) -> tuple[str | None, list[dict]]:
    latest = None
    for event in events:
        if event.get("package") == package:
            latest = event
    if latest is None:
        return None, [{
            "error_code": archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "error": "package has no family event in ARCHIVE-LOG",
            "locators": [package],
        }]
    return latest.get("state"), []


def _b64(data: bytes | str | None) -> str | None:
    if data is None:
        return None
    raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    return base64.b64encode(raw).decode("ascii")


def _unb64(value: Any) -> bytes | None:
    if value is None:
        return None
    return base64.b64decode(str(value).encode("ascii"))


def create_restore_plan(root: str | Path, packages: Any, *,
                        reason: str = "restore",
                        merge: bool = False,
                        shared_expectations: Mapping[str, Any] | None = None,
                        approval: Mapping[str, Any] | None = None) -> dict:
    """Build a phase restore plan (read-only; conflict/idempotency preflight)."""
    root_path = _root_path(root)
    if isinstance(packages, (str, Path)):
        package_arg = packages
    elif isinstance(packages, (list, tuple)) and packages:
        package_arg = packages[0]
    else:
        return {"ok": False, "error_code": archive_contract.E_ARCHIVE_PLAN_INVALID,
                "error": "packages required", "locators": []}
    package, norm_err = _normalize_package_arg(root_path, package_arg)
    if norm_err is not None:
        return norm_err
    assert package is not None
    from . import archive_ops
    verified = archive_ops.verify_package(root_path, package, deep=False)
    if not verified.get("ok"):
        return {
            "ok": False,
            "error_code": verified.get("error_code")
            or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": verified.get("error") or "package verify failed",
            "message": verified.get("error") or "package verify failed",
            "locators": verified.get("locators") or [package],
        }
    lifecycle = verified.get("lifecycle")
    envelope, raw, read_errors = archive_ops._read_package_manifest(root_path, package)
    if read_errors or envelope is None or raw is None:
        return {"ok": False,
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "MANIFEST unreadable", "locators": [package]}
    core = envelope["manifest_core"]
    items = copy.deepcopy(core["items"])
    base, base_errors = _snapshot_log_base(root_path)
    if base_errors:
        first = base_errors[0]
        return {"ok": False, "error_code": first["error_code"],
                "error": first["error"], "locators": first.get("locators") or []}
    phase_info = core.get("phase") or {}
    phase_number = phase_info.get("number") or "00"
    phase_dir_name = phase_info.get("dir_name") or f"{phase_number}-phase"
    phase_dir = root_path / "PhysGo" / "phases" / phase_dir_name
    extra = check_extra_manifest_external(phase_dir, envelope)
    shared_targets: list[dict] = []
    expectations = shared_expectations if isinstance(shared_expectations, Mapping) else {}
    from . import archive_render as _ar
    try:
        bundle = _ar.reconstruct_phase_apply_targets(
            root_path, package, envelope)
    except Exception:  # noqa: BLE001 - fall back to explicit/legacy path
        bundle = {"targets": {}, "active_expected": envelope.get("active_expected")}
    pkg_dir_for_plan = root_path / "PhysGo" / "archived" / package
    active_state_archive = next((
        it.get("archive_path") for it in items
        if it.get("role") == "active"
        and it.get("original_path") == "PhysGo/state.json"), None)
    archive_state_bytes = (
        (pkg_dir_for_plan / active_state_archive).read_bytes()
        if isinstance(active_state_archive, str) else None)
    package_events = [
        e for e in (verify_log_chain(root_path).get("events") or [])
        if e.get("package") == package]
    effective_ae, _latest_overlay = _ar.effective_active_expected(
        envelope, package_events)
    effective_by_key = {
        (item.get("path"), item.get("role")): item
        for item in (effective_ae.get("items") or [])
        if isinstance(item, Mapping)}
    for item in items:
        if item.get("role") != "active":
            continue
        rel = item["original_path"]
        archived_rel = item["archive_path"]
        B_orig = (root_path / "PhysGo" / "archived" / package / archived_rel).read_bytes()
        exp = expectations.get(rel) if isinstance(expectations.get(rel), Mapping) else {}
        explicit = bool(exp) and (
            "target_domain" in exp or "expected_domain" in exp)
        T = exp.get("target_domain")
        T_exp = exp.get("expected_domain")
        cur_path = root_path / rel
        current = cur_path.read_bytes() if cur_path.is_file() and not cur_path.is_symlink() else None
        domain_kind = None
        expected_apply = None
        if explicit:
            expected_before = three_baseline_reconstruct(B_orig, T, T_exp)
            if merge:
                t_bytes = T.encode("utf-8") if isinstance(T, str) else (bytes(T) if isinstance(T, (bytes, bytearray)) else None)
                e_bytes = T_exp.encode("utf-8") if isinstance(T_exp, str) else (bytes(T_exp) if isinstance(T_exp, (bytes, bytearray)) else None)
                if current is not None and current == expected_before:
                    result = B_orig
                elif current is not None and e_bytes and e_bytes in current and t_bytes is not None:
                    result = current.replace(e_bytes, t_bytes, 1)
                elif current is not None and current == B_orig:
                    result = B_orig
                else:
                    result = expected_before
            else:
                result = B_orig
        else:
            expected_apply = (bundle.get("targets") or {}).get(
                rel, {}).get("data")
            if not isinstance(expected_apply, (bytes, bytearray)):
                expected_apply = B_orig
            expected_before = bytes(expected_apply)
            role_hint = {
                "PhysGo/state.json": "state_file",
                "PhysGo/STATE.md": "state_md",
                "PhysGo/CONTEXT.md": "project_context_domain",
            }.get(rel)
            for r in ("state_file", "state_md", "project_context_domain",
                      "state_domain"):
                cand = effective_by_key.get((rel, r))
                if cand is not None:
                    domain_kind = _ar.parse_domain_name(
                        (cand.get("domain") or {}).get("name"))[0] or r
                    break
            if domain_kind is None:
                domain_kind = role_hint or "unknown"
            if current is not None and current == expected_before:
                result = B_orig
            elif current is not None and current == B_orig:
                result = B_orig
            elif merge and current is not None:
                if domain_kind == "state_file":
                    try:
                        result = _ar.merge_state(
                            current, B_orig, phase=phase_number)["bytes"]
                    except Exception:
                        result = expected_before
                elif domain_kind == "state_md":
                    try:
                        cur_state_path = root_path / "PhysGo" / "state.json"
                        cur_state_bytes = (cur_state_path.read_bytes()
                                           if cur_state_path.is_file() else b"{}")
                        merged_state = _ar.merge_state(
                            cur_state_bytes, archive_state_bytes or b"{}",
                            phase=phase_number)["state"]
                        cur_json = json.loads(cur_state_bytes.decode("utf-8"))
                        result = _ar.merge_state_md(
                            current, cur_json, merged_state)
                    except Exception:
                        result = expected_before
                elif domain_kind == "project_context_domain":
                    result = _ar.merge_project_context(
                        current, B_orig, phase=phase_number)
                else:
                    result = expected_before
            else:
                result = expected_before
        shared_targets.append({
            "path": rel,
            "archive_path": archived_rel,
            "b_orig_sha256": hashlib.sha256(B_orig).hexdigest(),
            "target_domain_b64": _b64(T),
            "expected_domain_b64": _b64(T_exp),
            "expected_before_sha256": hashlib.sha256(bytes(expected_before)).hexdigest(),
            "result_sha256": hashlib.sha256(result).hexdigest(),
            "explicit_expectations": explicit,
            "domain_kind": domain_kind,
            "expected_apply_sha256": (
                hashlib.sha256(bytes(expected_apply)).hexdigest()
                if isinstance(expected_apply, (bytes, bytearray)) else None),
            "mode": item.get("mode"),
            "mtime_ns": item.get("mtime_ns"),
        })
    now = _now_iso()
    plan = {
        "ok": True,
        "schema_version": 1,
        "plan_type": "archive_restore",
        "package_type": "phase",
        "tx_kind": "archive_restore",
        "mode": "restore",
        "merge": bool(merge),
        "reason": reason,
        "packages": [package],
        "created_at": now,
        "base": base,
        "preflight": {
            "ok": bool(extra.get("ok")) and not (
                lifecycle == "restored" and not extra.get("ok")),
            "merge": bool(merge),
            "package_lifecycle": lifecycle,
            "verification_status": core.get("verification_status"),
            "unaccepted_archive": bool(core.get("unaccepted_archive")),
            "shared_targets": shared_targets,
            "extra_check": extra,
            "old_chain_scope": (
                "archived_only" if merge else (
                    "unverified" if core.get("verification_status") == "unverified"
                    else "live")),
        },
        "target_package": package,
        "items": items,
        "target_bytes": [],
        "summary_plan": {
            "mode": "restore",
            "reason": reason,
            "packages": [package],
            "merge": bool(merge),
            "item_count": len(items),
        },
        "staging_ref": "",
    }
    if approval is not None:
        plan["approval"] = copy.deepcopy(dict(approval))
    plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
    envelope_errors = archive_contract.validate_plan_envelope(plan)
    if envelope_errors:
        return {"ok": False,
                "error_code": envelope_errors[0].get("error_code")
                or archive_contract.E_ARCHIVE_PLAN_INVALID,
                "error": envelope_errors[0].get("error") or "invalid restore plan",
                "locators": envelope_errors[0].get("locators") or [],
                "errors": envelope_errors}
    return plan


def _validate_restore_plan_approval(plan: Mapping[str, Any],
                                    approval: Any) -> tuple[dict | None, list[dict]]:
    errors = archive_contract.validate_approval(approval)
    if errors:
        return None, errors
    if not isinstance(approval, Mapping):
        return None, [_err_restore(
            archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            "approval must be object")]
    if approval.get("plan_sha256") != plan.get("plan_sha256"):
        return None, [_err_restore(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval plan_sha256 does not match plan")]
    return {
        "plan_sha256": approval["plan_sha256"],
        "quote": approval["quote"],
        "approved_at": approval["approved_at"],
    }, []


def _err_restore(code: str, message: str,
                 locators: list[str] | None = None) -> dict:
    locs = list(locators or [])
    return {
        "error_code": code,
        "error": message,
        "locator": locs[0] if locs else None,
        "locators": locs,
    }


def _err_dict(code: str, message: str,
              locators: list[str] | None = None, **extra: Any) -> dict:
    result = {
        "ok": False,
        "error_code": code,
        "error": code,
        "message": message,
        "detail": message,
        "locators": list(locators or []),
        "errors": [_err_restore(code, message, locators)],
    }
    result.update(extra)
    return result


def _package_dir_bytes(root: Path, package: str, archive_rel: str) -> bytes:
    return (_archived(root) / package / archive_rel).read_bytes()


def _restore_package(root: Path, pkg: str, plan: Mapping[str, Any],
                     approval: Any, *, merge: bool,
                     restore_phase: bool = True,
                     restore_shared: bool = True) -> dict:
    from . import archive_ops
    plan_errors = archive_contract.validate_plan_envelope(plan)
    if plan_errors:
        first = plan_errors[0]
        return _err_dict(
            first.get("error_code") or archive_contract.E_ARCHIVE_PLAN_INVALID,
            first.get("error") or "invalid restore plan",
            first.get("locators") or [], errors=plan_errors)
    if plan.get("plan_type") != "archive_restore":
        return _err_dict(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "restore requires archive_restore plan", [str(plan.get("plan_type"))])
    approval_obj, approval_errors = _validate_restore_plan_approval(plan, approval)
    if approval_errors:
        first = approval_errors[0]
        return _err_dict(
            first.get("error_code") or archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            first.get("error") or "approval invalid",
            first.get("locators") or [])
    assert approval_obj is not None
    verified = archive_ops.verify_package(root, pkg, deep=False)
    if not verified.get("ok"):
        return _err_dict(
            verified.get("error_code") or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            verified.get("error") or "package verify failed",
            verified.get("locators") or [pkg])
    lifecycle = verified.get("lifecycle")
    if plan.get("target_package") != pkg:
        return _err_dict(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "plan target_package does not match package", [pkg])
    envelope, raw, read_errors = archive_ops._read_package_manifest(root, pkg)
    if read_errors or envelope is None or raw is None:
        return _err_dict(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "MANIFEST unreadable", [pkg])
    core = envelope["manifest_core"]
    items = core["items"]
    events, _head, log_errors = archive_ops._read_log_events(root)
    if log_errors:
        first = log_errors[0]
        return _err_dict(
            first.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    # lifecycle from log events
    last_event = None
    for event in events:
        if event.get("package") == pkg:
            last_event = event
    if last_event is None:
        return _err_dict(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "package has no family event", [pkg])
    lifecycle = last_event.get("state")
    lifecycle_errors = validate_package_lifecycle(
        lifecycle, "restore", package_type="phase")
    if lifecycle_errors:
        return _err_dict(
            lifecycle_errors[0]["error_code"],
            lifecycle_errors[0]["error"],
            lifecycle_errors[0].get("locators") or [])
    phase_info = core.get("phase") or {}
    phase_number = phase_info.get("number") or "00"
    phase_dir_name = phase_info.get("dir_name") or f"{phase_number}-phase"
    phase_dir = root / "PhysGo" / "phases" / phase_dir_name
    extra = check_extra_manifest_external(phase_dir, envelope)
    if not extra.get("ok"):
        extra_only = [
            err for err in extra["errors"]
            if err["error_code"] == archive_contract.E_ARCHIVE_EXTRA_FILES]
        first = (extra_only or extra["errors"])[0]
        return _err_dict(
            first["error_code"], first["error"],
            first.get("locators") or [], extra=extra)
    # Active expected check for committed/resummarized packages.
    active_errors: list[dict] = []
    if lifecycle in ("committed", "resummarized"):
        try:
            from . import archive_render
            pkg_events = [e for e in events if e.get("package") == pkg]
            _effective_ae, _latest_overlay = \
                archive_render.effective_active_expected(envelope, pkg_events)
            active_errors = archive_render.validate_active_expected_against_actual(
                root, envelope.get("active_expected") or {"schema_version": 1, "items": []},
                overlay=_latest_overlay, lifecycle=lifecycle)
        except Exception as exc:  # noqa: BLE001
            active_errors = [_err_restore(
                archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                f"active_expected verification failed: {exc}")]
    if active_errors:
        first = active_errors[0]
        return _err_dict(
            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
            f"active target did not match archived active_expected: "
            f"{first.get('error')}", first.get("locators") or [])
    merge_flag = bool(merge or plan.get("merge") or
                      (plan.get("preflight") or {}).get("merge"))
    plan_shared = {
        entry.get("path"): entry
        for entry in ((plan.get("preflight") or {}).get("shared_targets") or [])
        if isinstance(entry, Mapping) and isinstance(entry.get("path"), str)
    }
    phase_writes: list[dict] = []
    shared_writes: list[dict] = []
    shared_results: list[dict] = []
    if restore_phase:
        for item in items:
            if item.get("role") != "phase":
                continue
            rel = item["original_path"]
            archived_bytes = _package_dir_bytes(root, pkg, item["archive_path"])
            dest = root / rel
            current = dest.read_bytes() if dest.is_file() and not dest.is_symlink() else None
            changed = current != archived_bytes
            if changed:
                phase_writes.append({
                    "path": rel, "data": archived_bytes,
                    "mode": item.get("mode"), "mtime_ns": item.get("mtime_ns"),
                })
    if restore_shared:
        from . import archive_render as _ar
        try:
            rebuilt_shared = _ar.reconstruct_phase_apply_targets(
                root, pkg, envelope).get("targets", {})
        except Exception:
            rebuilt_shared = {}
        try:
            pkg_events_live = [e for e in events
                               if e.get("package") == pkg]
            effective_ae_live, _latest_ov_live = \
                _ar.effective_active_expected(envelope, pkg_events_live)
            effective_by_key_live = {
                (it.get("path"), it.get("role")): it
                for it in (effective_ae_live.get("items") or [])
                if isinstance(it, Mapping)}
        except Exception:  # noqa: BLE001
            effective_by_key_live = {}
        active_state_archive = next((
            it.get("archive_path") for it in items
            if it.get("role") == "active"
            and it.get("original_path") == "PhysGo/state.json"), None)
        archive_state_bytes = (
            _package_dir_bytes(root, pkg, active_state_archive)
            if isinstance(active_state_archive, str) else None)
        for item in items:
            if item.get("role") != "active":
                continue
            rel = item["original_path"]
            B_orig = _package_dir_bytes(root, pkg, item["archive_path"])
            pre = plan_shared.get(rel) or {}
            explicit = bool(pre.get("explicit_expectations"))
            T = _unb64(pre.get("target_domain_b64"))
            T_exp = _unb64(pre.get("expected_domain_b64"))
            if explicit:
                if T is not None:
                    t_bytes = (T.encode("utf-8")
                               if isinstance(T, str) else bytes(T))
                    if t_bytes not in B_orig:
                        return _err_dict(
                            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                            "explicit target_domain not present in archived "
                            "original", [rel])
                expected_before = three_baseline_reconstruct(B_orig, T, T_exp)
                planned_before = pre.get("expected_before_sha256")
                if planned_before and hashlib.sha256(
                        bytes(expected_before)).hexdigest() != planned_before:
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "explicit shared target expectation diverges from "
                        "plan", [rel])
            else:
                expected_before = (rebuilt_shared.get(rel, {}) or {}).get("data")
                if not isinstance(expected_before, (bytes, bytearray)):
                    expected_before = B_orig
                expected_before = bytes(expected_before)
                planned_apply = pre.get("expected_apply_sha256")
                if planned_apply and \
                        hashlib.sha256(expected_before).hexdigest() != planned_apply:
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "reconstructed shared target diverges from plan", [rel])
                planned_before = pre.get("expected_before_sha256")
                if planned_before and hashlib.sha256(
                        expected_before).hexdigest() != planned_before:
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "reconstructed shared target baseline diverges from "
                        "plan", [rel])
            if not merge_flag and "result_sha256" in pre:
                # R8-M1: non-merge restore always derives the archived bytes;
                # a present preflight result_sha256 must match that derived
                # value (stale/tampered preflight fields fail closed).
                pre_result_sha = pre.get("result_sha256")
                if (not isinstance(pre_result_sha, str)
                        or pre_result_sha
                        != hashlib.sha256(B_orig).hexdigest()):
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "non-merge shared target result diverges from plan",
                        [rel])
            dest = root / rel
            current = dest.read_bytes() if dest.is_file() and not dest.is_symlink() else None
            if current is None:
                return _err_dict(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "shared active file missing", [rel])
            if lifecycle == "restored":
                pre_sha = pre.get("result_sha256")
                if (merge_flag and pre_sha
                        and hashlib.sha256(current).hexdigest() == pre_sha):
                    result = current
                elif current == B_orig:
                    result = B_orig
                else:
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "restored package shared file changed/conflict", [rel])
            elif merge_flag:
                if explicit:
                    if current == expected_before:
                        result = B_orig
                    elif T_exp is not None and T_exp in current and T is not None:
                        result = current.replace(T_exp, T, 1)
                    elif current == B_orig:
                        result = B_orig
                    else:
                        return _err_dict(
                            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                            "shared file outside-domain U/conflict; merge refused",
                            [rel])
                else:
                    role_hint = {
                        "PhysGo/state.json": "state_file",
                        "PhysGo/STATE.md": "state_md",
                        "PhysGo/CONTEXT.md": "project_context_domain",
                    }.get(rel)
                    domain_kind = None
                    for cand_role in (
                            "state_file", "state_md",
                            "project_context_domain", "state_domain"):
                        cand = effective_by_key_live.get((rel, cand_role))
                        if cand is not None:
                            domain_kind = _ar.parse_domain_name(
                                (cand.get("domain") or {}).get("name"))[0] \
                                or cand_role
                            break
                    if domain_kind is None:
                        domain_kind = role_hint or "unknown"
                    if current == expected_before or current == B_orig:
                        result = B_orig
                    elif domain_kind == "state_file":
                        try:
                            result = _ar.merge_state(
                                current, B_orig, phase=phase_number)["bytes"]
                        except Exception:
                            return _err_dict(
                                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                                "state shared merge failed/conflict", [rel])
                    elif domain_kind == "state_md":
                        try:
                            cur_state_path = root / "PhysGo" / "state.json"
                            cur_state_bytes = (cur_state_path.read_bytes()
                                               if cur_state_path.is_file() else b"{}")
                            merged_state = _ar.merge_state(
                                cur_state_bytes, archive_state_bytes or b"{}",
                                phase=phase_number)["state"]
                            cur_json = json.loads(cur_state_bytes.decode("utf-8"))
                            result = _ar.merge_state_md(
                                current, cur_json, merged_state)
                        except Exception:
                            return _err_dict(
                                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                                "STATE shared merge failed/conflict", [rel])
                    elif domain_kind == "project_context_domain":
                        result = _ar.merge_project_context(
                            current, B_orig, phase=phase_number)
                    else:
                        return _err_dict(
                            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                            "shared file outside-domain U/conflict; merge refused",
                            [rel])
                expected_sha = pre.get("result_sha256")
                if expected_sha and hashlib.sha256(result).hexdigest() != expected_sha:
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "merge target domain/U changed since plan", [rel])
            else:
                if current not in (expected_before, B_orig):
                    return _err_dict(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "shared file outside-domain U present; use --merge or "
                        "conflict", [rel])
                result = B_orig
            shared_results.append({
                "path": rel,
                "before_sha256": hashlib.sha256(current).hexdigest(),
                "after_sha256": hashlib.sha256(result).hexdigest(),
                "domain_sha256": pre.get("result_sha256"),
            })
            if current != result:
                shared_writes.append({
                    "path": rel, "data": result,
                    "mode": item.get("mode"), "mtime_ns": item.get("mtime_ns"),
                })
    writes = phase_writes + shared_writes
    # Restored package: idempotent repeat requires current bytes equal archived
    # originals/expected merge result and no extras; else conflict.
    if lifecycle == "restored":
        if not writes:
            return {
                "ok": True,
                "noop": True,
                "package": pkg,
                "plan_sha256": plan.get("plan_sha256"),
                "plan_type": "archive_restore",
                "lifecycle": "restored",
                "restored": [],
                "skipped": [item["original_path"] for item in items],
                "events": [],
                "verification_status": core.get("verification_status"),
                "unaccepted_archive": bool(core.get("unaccepted_archive")),
                "old_chain_scope": (plan.get("preflight") or {}).get("old_chain_scope"),
                "shared_results": shared_results,
                "manifest_unchanged": True,
            }
        return _err_dict(
            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
            "restored package repeat restore conflict (modified/extra files)",
            [w["path"] for w in writes[:5]], writes=[w["path"] for w in writes])
    # Plan base stale check (first restore).
    base_now, base_errors = _snapshot_log_base(root)
    if base_errors:
        return _err_dict(
            base_errors[0]["error_code"], base_errors[0]["error"],
            base_errors[0].get("locators") or [])
    plan_base = plan.get("base") or {}
    if plan_base and base_now:
        for key in ("log_seq", "log_head_sha256"):
            if key in plan_base and plan_base.get(key) != base_now.get(key):
                return _err_dict(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "ARCHIVE-LOG head changed since restore plan", [pkg])
    # Build expected archive_restore event.
    core_sha = archive_contract.sha256_canonical(core)
    file_sha = archive_contract.sha256_bytes(raw)
    ae_sha = archive_contract.sha256_canonical(envelope["active_expected"])
    seq = len(events) + 1
    prev_sha = events[-1]["event_sha256"] if events else None
    event_fields = {
        "seq": seq,
        "prev_event_sha256": prev_sha,
        "event_sha256": None,
        "ts": _now_iso(),
        "event_type": "archive_restore",
        "tx_kind": "archive_restore",
        "tx_id": f"phase-restore-{plan['plan_sha256'][:12]}-{pkg}",
        "plan_sha256": plan["plan_sha256"],
        "approval": dict(approval_obj),
        "package": pkg,
        "package_type": "phase",
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
        "active_expected_sha256": ae_sha,
        "base_log_seq": len(events),
        "base_log_head_sha256": prev_sha,
        "phase": phase_number,
        "verification_status": core.get("verification_status"),
        "unaccepted_archive": bool(core.get("unaccepted_archive")),
        "items_summary": archive_ops._event_items_summary(items),
        "original_paths": sorted({item["original_path"] for item in items}),
        "state": "restored",
    }
    event_fields["event_sha256"] = archive_contract.compute_event_sha256(
        event_fields)
    tx = None
    try:
        tx = begin_transaction(
            root, plan, "phase", "archive_restore", pkg,
            approval=approval_obj, expected_event=event_fields,
            target_bytes=[])
        if writes:
            story = [{
                "path": w["path"], "data": w["data"],
                "mode": w.get("mode"), "mtime_ns": w.get("mtime_ns"),
            } for w in writes]
            stage_target_bytes(tx, story)
            write_active_target_bytes(tx)
        event = append_log_event(tx)
        anchor = update_head_anchor(tx)
        finalize_transaction(tx)
        tx = None
    except ArchiveCrashInjected:
        if tx is not None:
            tx.close()
        raise
    except ArchiveTxError as exc:
        if tx is not None and tx.active and not tx.committed:
            try:
                rollback_from_wal(root, tx.wal_document(),
                                  remove_wal=True, tx=tx)
            except Exception:  # noqa: BLE001
                pass
        if tx is not None:
            tx.close()
        return _err_dict(exc.error_code, exc.message, exc.locators)
    return {
        "ok": True,
        "noop": False,
        "package": pkg,
        "plan_sha256": plan["plan_sha256"],
        "plan_type": "archive_restore",
        "lifecycle": "restored",
        "merge": merge_flag,
        "restored": [w["path"] for w in writes],
        "skipped": [item["original_path"] for item in items
                    if item["original_path"] not in {w["path"] for w in writes}],
        "events": [{
            "package": pkg,
            "seq": event["seq"],
            "event_sha256": event["event_sha256"],
            "event_type": event["event_type"],
            "anchor": anchor,
        }],
        "verification_status": core.get("verification_status"),
        "unaccepted_archive": bool(core.get("unaccepted_archive")),
        "old_chain_scope": (plan.get("preflight") or {}).get("old_chain_scope"),
        "shared_results": shared_results,
        "manifest_unchanged": True,
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
    }


def restore_phase_tree(root: str | Path, pkg: Any, plan: Any,
                       approval: Any = None, *, merge: bool | None = None) -> dict:
    """Restore phase tree + project shared files from an approved restore plan."""
    root_path = _root_path(root)
    package, norm_err = _normalize_package_arg(root_path, pkg)
    if norm_err is not None:
        return norm_err
    assert package is not None
    plan_obj, plan_err = _load_plan_obj(root_path, plan)
    if plan_err is not None:
        return plan_err
    assert plan_obj is not None
    merge_flag = bool(
        merge if merge is not None
        else (plan_obj.get("merge") or (plan_obj.get("preflight") or {}).get("merge")))
    return _restore_package(
        root_path, package, plan_obj, approval, merge=merge_flag,
        restore_phase=True, restore_shared=True)


def restore_shared_file(root: str | Path, pkg: Any, plan: Any,
                        approval: Any = None, *,
                        merge: bool | None = None) -> dict:
    """Restore project-level shared files only (F03/merge contract)."""
    root_path = _root_path(root)
    package, norm_err = _normalize_package_arg(root_path, pkg)
    if norm_err is not None:
        return norm_err
    assert package is not None
    plan_obj, plan_err = _load_plan_obj(root_path, plan)
    if plan_err is not None:
        return plan_err
    assert plan_obj is not None
    if approval is None:
        approval = plan_obj.get("approval")
    if approval is None:
        return _err_dict(
            archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            "explicit approval required for shared-file restore",
            ["approval"])
    merge_flag = bool(
        merge if merge is not None
        else (plan_obj.get("merge") or (plan_obj.get("preflight") or {}).get("merge")))
    return _restore_package(
        root_path, package, plan_obj, approval, merge=merge_flag,
        restore_phase=False, restore_shared=True)


def restore_merge(root: str | Path, pkg: Any, plan: Any,
                  approval: Any = None) -> dict:
    return restore_phase_tree(root, pkg, plan, approval, merge=True)


def _load_plan_obj(root: Path, plan: Any) -> tuple[dict | None, dict | None]:
    if isinstance(plan, Mapping):
        return dict(plan), None
    if isinstance(plan, (str, Path)):
        path = Path(plan)
        if not path.is_absolute():
            path = root / path
        try:
            obj = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return None, _err_dict(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                f"cannot load restore plan: {exc}", [str(plan)])
        if not isinstance(obj, dict):
            return None, _err_dict(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "restore plan file must contain object", [str(plan)])
        return obj, None
    return None, _err_dict(
        archive_contract.E_ARCHIVE_PLAN_INVALID,
        "plan must be object or file path")


def restore_idempotency(lifecycle: Any, *, target_matches_archived: bool = False,
                        extra_files: bool = False,
                        merge_unchanged: bool = False) -> dict:
    """Pure restored-package idempotency/conflict decision helper."""
    if lifecycle != "restored":
        return {"ok": True, "action": "restore", "noop": False}
    if extra_files:
        return {"ok": False, "action": "conflict",
                "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES}
    if target_matches_archived or merge_unchanged:
        return {"ok": True, "action": "noop", "noop": True}
    return {"ok": False, "action": "conflict",
            "error_code": archive_contract.E_ARCHIVE_RESTORE_CONFLICT}


def atomic_write_targets(root: str | Path, targets: list[dict]) -> dict:
    """Atomic write target bytes list [{path,data,mode?,mtime_ns?}]."""
    root_path = _root_path(root)
    written: list[str] = []
    for entry in targets:
        rel = entry.get("path")
        ok, reason = _safe_rel(rel)
        if not ok:
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                f"unsafe target path: {reason}", [str(rel)])
        data = entry.get("data")
        if isinstance(data, str):
            data = data.encode("utf-8")
        if not isinstance(data, (bytes, bytearray)):
            raise ArchiveTxError(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "target data required", [rel])
        dest = root_path / rel
        _atomic_write_bytes(dest, bytes(data), int(entry.get("mode") or 0o644))
        if entry.get("mtime_ns") is not None:
            mt = int(entry["mtime_ns"])
            os.utime(dest, ns=(mt, mt))
        _fsync_dir(dest.parent)
        written.append(rel)
    return {"ok": True, "written": written}


def verify_package(root: str | Path, package: Any, deep: bool = False) -> dict:
    from . import archive_ops
    return archive_ops.verify_package(root, package, deep=deep)


def old_close_chain_verification(core: Mapping[str, Any], *,
                                 merge: bool = False,
                                 live_scope_matches: bool | None = None) -> dict:
    """Old close-chain re-verifiability branch after restore (W4b (c))."""
    verification = core.get("verification_status") if isinstance(core, Mapping) else None
    if verification == "unverified":
        return {
            "verification_status": "unverified",
            "old_chain_scope": "archived_only" if merge else "unverified",
            "reverifiable": False,
            "note": "unverified remains unverified after restore",
        }
    if merge:
        return {
            "verification_status": verification or "verified",
            "old_chain_scope": "archived_only",
            "reverifiable": False,
            "note": "merge changed live scope; old chain only verifiable in archive snapshot",
        }
    if live_scope_matches is True:
        return {
            "verification_status": verification or "verified",
            "old_chain_scope": "live",
            "reverifiable": True,
            "note": "live scope matches close-time scope",
        }
    return {
        "verification_status": verification or "verified",
        "old_chain_scope": "scope_drift",
        "reverifiable": False,
        "note": "live scope differs from close-time scope; unverified until re-review",
    }


# ---------------------------------------------------------------------------
# W4c shared history contract provider hook (preserved; no production Part7)
# ---------------------------------------------------------------------------

_HISTORY_PROVIDER: Any = None


def _provider_valid(provider: Any) -> bool:
    if provider is None:
        return False
    return (
        callable(getattr(provider, "validate_history_plan", None))
        and callable(getattr(provider, "compute_history_targets", None))
    )


def register_history_provider(provider: Any) -> Any:
    """Register the Part 7 S4/S7 HistoryPlanProvider (``None`` clears it)."""
    global _HISTORY_PROVIDER
    if provider is None:
        _HISTORY_PROVIDER = None
        return None
    if not _provider_valid(provider):
        raise ValueError(
            "invalid HistoryPlanProvider: validate_history_plan and "
            "compute_history_targets callables are required"
        )
    _HISTORY_PROVIDER = provider
    return provider


def get_history_provider() -> Any:
    return _HISTORY_PROVIDER


def clear_history_provider() -> None:
    global _HISTORY_PROVIDER
    _HISTORY_PROVIDER = None


def _provider_unavailable(message: str = "history plan provider unavailable") -> dict:
    return {
        "ok": False,
        "error_code": archive_contract.E_HISTORY_PROVIDER_UNAVAILABLE,
        "error": archive_contract.E_HISTORY_PROVIDER_UNAVAILABLE,
        "message": message,
        "detail": message,
        "locators": [],
        "errors": [{
            "error_code": archive_contract.E_HISTORY_PROVIDER_UNAVAILABLE,
            "error": message,
            "locator": None,
            "locators": [],
        }],
    }


def compute_history_targets(root: Any, plan: Any, *,
                            provider: Any = None) -> dict:
    """Call ``provider.compute_history_targets(root, plan)`` fail-closed."""
    active = provider if provider is not None else _HISTORY_PROVIDER
    if not _provider_valid(active):
        return _provider_unavailable()
    try:
        targets = active.compute_history_targets(root, plan)
    except Exception as exc:  # noqa: BLE001 - provider boundary fail-closed
        return _provider_unavailable(
            f"history provider raised: {type(exc).__name__}: {exc}")
    return {"ok": True, "targets": targets}


def _history_error(code: str, message: str,
                   locators: list[str] | None = None,
                   **extra: Any) -> dict:
    result = {
        "ok": False, "error_code": code, "error": code,
        "message": message, "detail": message,
        "locators": list(locators or []),
        "errors": [{"error_code": code, "error": message,
                    "locator": (locators or [None])[0],
                    "locators": list(locators or [])}],
    }
    result.update(extra)
    return result


HISTORY_ALLOWED_ACTIVE_PATHS = (
    "PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md")


def _history_base_summary_sha256(package: str,
                                 manifest_core_sha256: str) -> str:
    """Deterministic base summary identity derived from the immutable core."""
    return archive_contract.sha256_canonical({
        "history_package": package,
        "manifest_core_sha256": manifest_core_sha256,
    })


def _history_validate_path(root: Path, path: Any, *,
                           target: bool = False) -> dict | None:
    """Enforce safe_rel + history protection set + allowed target domain."""
    ok, reason = _safe_rel(path)
    if not ok:
        return _history_error(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"history path invalid: {reason}", [str(path)])
    protected = archive_contract.is_protected_path(
        root, path, mode="history")
    if protected.get("protected"):
        return _history_error(
            archive_contract.E_ARCHIVE_PROTECTED_PATH,
            f"history provider path is protected: {protected.get('reason')}",
            [path])
    if target and path not in HISTORY_ALLOWED_ACTIVE_PATHS:
        return _history_error(
            archive_contract.E_ARCHIVE_PROTECTED_PATH,
            "history target outside allowed shared domain "
            "(state.json/STATE.md/CONTEXT.md)", [path])
    return None


def _history_decode_data(item: Mapping[str, Any]) -> bytes | None:
    if isinstance(item.get("data_b64"), str):
        return base64.b64decode(item["data_b64"].encode("ascii"))
    if "data" in item and item.get("data") is not None:
        data = item["data"]
        return data.encode("utf-8") if isinstance(data, str) else bytes(data)
    if "content" in item and item.get("content") is not None:
        content = item["content"]
        return (content.encode("utf-8") if isinstance(content, str)
                else bytes(content))
    return None


def _history_prepare_archive_items(root: Path,
                                   targets: Mapping[str, Any]) -> tuple[list[dict], dict | None]:
    raw_items = targets.get("items") or []
    if not isinstance(raw_items, list):
        return [], _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "provider targets.items must be list")
    specs: list[dict] = []
    for index, item in enumerate(raw_items):
        if not isinstance(item, Mapping):
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "provider target item must be object", [f"items/{index}"])
        original = item.get("original_path", item.get("path"))
        if not isinstance(original, str) or not original:
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "provider target item path required", [f"items/{index}"])
        data = _history_decode_data(item)
        source_base = original.split("#", 1)[0]
        path_err = _history_validate_path(root, source_base, target=False)
        if path_err is not None:
            return [], path_err
        if data is None:
            src = root / source_base
            check = archive_contract.check_source_path(root, source_base)
            if not check.get("ok") or not src.is_file() or src.is_symlink():
                return [], _history_error(
                    check.get("error_code")
                    or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                    check.get("error")
                    or "history target source missing/unsafe", [source_base])
            data = src.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        expected_sha = item.get("sha256")
        if expected_sha is not None and data is not None and \
                isinstance(expected_sha, str) and \
                archive_contract._is_hex64(expected_sha) and \
                _history_decode_data(item) is not None and \
                expected_sha != digest:
            return [], _history_error(
                archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "provider item sha256 mismatch", [original])
        archive_path = item.get("archive_path")
        role = item.get("role") or "history_context_segment"
        if not isinstance(archive_path, str) or not archive_path:
            if role == "history_context_segment":
                archive_path = f"files/segments/seg-{index + 1:04d}.md"
            else:
                slug = re.sub(r"[^A-Za-z0-9._-]+", "-",
                              source_base.replace("/", "__"))[:80] or "item"
                archive_path = f"files/history/{index:04d}-{slug}"
        ok, reason = _safe_rel(archive_path)
        if not ok:
            return [], _history_error(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                f"provider archive_path unsafe: {reason}", [archive_path])
        src = root / source_base
        mode = item.get("mode")
        if not isinstance(mode, int):
            try:
                mode = stat.S_IMODE(os.lstat(src).st_mode) if src.is_file() else 0o644
            except OSError:
                mode = 0o644
        mtime_ns = item.get("mtime_ns")
        if not isinstance(mtime_ns, int):
            try:
                mtime_ns = int(os.lstat(src).st_mtime_ns) if src.is_file() else 0
            except OSError:
                mtime_ns = 0
        specs.append({
            "role": role,
            "kind": "file",
            "original_path": original,
            "archive_path": archive_path,
            "data": data,
            "sha256": digest,
            "size": len(data),
            "mode": int(mode),
            "mtime_ns": int(mtime_ns),
            "explicit_data": _history_decode_data(item) is not None,
        })
    specs.sort(key=lambda s: (s["role"], s["archive_path"]))
    for index, spec in enumerate(specs, start=1):
        spec["id"] = archive_contract.make_item_id(index)
    return specs, None


def _history_prepare_target_writes(
        root: Path, targets: Mapping[str, Any]) -> tuple[list[dict], dict | None]:
    raw = targets.get("target_bytes") or targets.get("writes") or []
    if isinstance(raw, Mapping):
        raw = list(raw.values())
    if not isinstance(raw, list):
        return [], _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "provider target_bytes must be list")
    writes: list[dict] = []
    for index, item in enumerate(raw):
        if not isinstance(item, Mapping):
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "provider target_bytes item must be object", [f"target_bytes/{index}"])
        path = item.get("path")
        path_err = _history_validate_path(root, path, target=True)
        if path_err is not None:
            return [], path_err
        data = _history_decode_data(item)
        if data is None:
            # Provider pointer-only target entry: no bytes to write.
            continue
        digest = hashlib.sha256(data).hexdigest()
        declared = item.get("sha256")
        if isinstance(declared, str) and archive_contract._is_hex64(declared) \
                and declared != digest:
            return [], _history_error(
                archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "provider target_bytes sha256 mismatch", [path])
        declared_size = item.get("size")
        if isinstance(declared_size, int) and not isinstance(
                declared_size, bool) and declared_size != len(data):
            return [], _history_error(
                archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "provider target_bytes size mismatch", [path])
        entry = {
            "path": path, "data": data, "sha256": digest,
            "size": len(data),
            "mode": int(item.get("mode")) if isinstance(item.get("mode"), int) else 0o644,
            "mtime_ns": int(item["mtime_ns"]) if isinstance(item.get("mtime_ns"), int) else None,
        }
        writes.append(entry)
    return writes, None


def _history_build_active_expected(targets: Mapping[str, Any],
                                   writes: list[dict],
                                   root: Path | None = None) -> tuple[dict, dict | None]:
    raw = targets.get("active_expected")
    if raw is None:
        raw = {"schema_version": 1, "items": []}
    if raw == []:
        raw = {"schema_version": 1, "items": []}
    if not isinstance(raw, Mapping):
        return {}, _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "provider active_expected must be object")
    ae = copy.deepcopy(dict(raw))
    items = list(ae.get("items") or [])
    if root is not None:
        for item in items:
            if isinstance(item, Mapping):
                path_err = _history_validate_path(
                    root, item.get("path"), target=True)
                if path_err is not None:
                    return {}, path_err
    for item in items:
        if (isinstance(item, Mapping)
                and item.get("role") in ("history_pointer",
                                         "history_index_marker")
                and item.get("kind") == "exact_stub"):
            item["kind"] = "derived_view"
            item["reconstruct"] = "domain_only"
    for w in writes:
        updated = False
        for item in items:
            if (isinstance(item, Mapping) and item.get("path") == w["path"]
                    and item.get("role") in ("history_pointer",
                                             "history_index_marker")):
                item["sha256"] = w["sha256"]
                if item.get("role") == "history_pointer":
                    item["kind"] = "derived_view"
                    item["reconstruct"] = "domain_only"
                updated = True
                break
        if updated:
            continue
        items.append({
            "path": w["path"], "role": "history_pointer",
            "kind": "derived_view", "sha256": w["sha256"],
            "summary_sha256": None, "marker": None, "domain": None,
            "active_after_sha256": None, "reconstruct": "domain_only",
        })
    ae["items"] = items
    errors = archive_contract.validate_active_expected(ae)
    if errors:
        return {}, _history_error(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            errors[0].get("error") or "invalid provider active_expected")
    return ae, None


_HISTORY_OVERLAY_PATHS = (
    "PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md")
_HISTORY_OVERLAY_ROLES = (
    "history_pointer", "history_index_marker", "state_file",
    "state_md", "project_context_domain")


def _resummarize_overlay_backing_errors(
        prev_ae: Mapping[str, Any] | None,
        new_ae: Mapping[str, Any] | None,
        writes: list[dict],
        *, package_type: str = "history",
        base_summary: str | None = None) -> list[dict]:
    """Validate overlay active_expected against approved target bytes.

    Mirrors the verify-time overlay<->snapshot backing checks (MAJOR-15) so
    plan/apply never commit a resummarize whose changed/new overlay item has no
    matching target-byte snapshot entry.  Returns error dicts (empty == ok).
    """
    code_mismatch = archive_contract.E_ARCHIVE_MANIFEST_MISMATCH
    code_protected = archive_contract.E_ARCHIVE_PROTECTED_PATH
    errors: list[dict] = []
    prev_items: dict[tuple[str, str], Any] = {}
    for item in (prev_ae or {}).get("items") or []:
        if isinstance(item, Mapping):
            prev_items[(str(item.get("path")), str(item.get("role")))] = (
                copy.deepcopy(dict(item)))
    overlay_items = [
        it for it in (new_ae or {}).get("items") or []
        if isinstance(it, Mapping)]
    snap_targets: dict[str, dict] = {}
    for write in writes or []:
        if not isinstance(write, Mapping):
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize target bytes entry invalid",
                "locators": ["target_bytes"],
            })
            continue
        path = write.get("path")
        if not isinstance(path, str) or not path:
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize target bytes path missing",
                "locators": [str(path)],
            })
            continue
        if path in snap_targets:
            errors.append({
                "error_code": code_mismatch,
                "error": "duplicate resummarize target-byte snapshot path",
                "locators": [path],
            })
            continue
        data = write.get("data")
        digest = write.get("sha256")
        size = write.get("size")
        if isinstance(data, (bytes, bytearray)):
            actual_sha = hashlib.sha256(bytes(data)).hexdigest()
            actual_size = len(data)
            if (isinstance(digest, str) and digest != actual_sha) or (
                    isinstance(size, int) and not isinstance(size, bool)
                    and size != actual_size):
                errors.append({
                    "error_code": code_mismatch,
                    "error": "resummarize target bytes do not match declared "
                             "sha256/size",
                    "locators": [path],
                })
                continue
            digest = digest if isinstance(digest, str) else actual_sha
            size = size if isinstance(size, int) else actual_size
        if not isinstance(digest, str) or not archive_contract._is_hex64(digest):
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize target bytes sha256 missing/invalid",
                "locators": [path],
            })
            continue
        snap_targets[path] = {
            "sha256": digest, "size": size,
            "data": bytes(data) if isinstance(data, (bytes, bytearray))
            else None,
        }
    base_paths = {path for path, _role in prev_items}
    if package_type == "phase":
        for path in snap_targets:
            if path not in base_paths:
                errors.append({
                    "error_code": code_protected,
                    "error": "phase resummarize target outside base target "
                             "domain",
                    "locators": [path],
                })
    seen_overlay_paths: dict[str, set[Any]] = {}
    for idx, item in enumerate(overlay_items):
        path = str(item.get("path"))
        role = str(item.get("role"))
        key = (path, role)
        iloc = f"active_expected[{idx}]"
        seen_overlay_paths.setdefault(path, set()).add(item.get("sha256"))
        prev = prev_items.get(key)
        if package_type == "phase" and key not in prev_items:
            errors.append({
                "error_code": code_protected,
                "error": "phase overlay active_expected adds/changes outside "
                         "base target domain",
                "locators": [f"{iloc}:{path}"],
            })
            continue
        if prev is not None and prev == item:
            continue
        if path not in snap_targets:
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize changed active_expected target lacks "
                         "approved target-byte snapshot",
                "locators": [iloc],
            })
            continue
        snap = snap_targets[path]
        if item.get("sha256") != snap["sha256"]:
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize overlay target sha256 does not match "
                         "approved target-byte snapshot",
                "locators": [iloc],
            })
            continue
        if package_type == "phase":
            if role != "phase_summary" or item.get("kind") != "exact_stub":
                errors.append({
                    "error_code": code_protected,
                    "error": "phase resummarize may only update "
                             "phase_summary exact_stub target",
                    "locators": [iloc],
                })
                continue
            stub_data = snap.get("data")
            if not isinstance(stub_data, (bytes, bytearray)):
                errors.append({
                    "error_code": code_mismatch,
                    "error": "phase resummarize target stub bytes missing",
                    "locators": [iloc],
                })
                continue
            parsed = archive_contract.parse_marker(bytes(stub_data))
            if not parsed.get("ok"):
                errors.append({
                    "error_code": code_mismatch,
                    "error": "phase resummarize target stub marker invalid",
                    "locators": [iloc],
                })
                continue
            marker = parsed.get("marker") or {}
            if isinstance(item.get("marker"), Mapping) and \
                    dict(item["marker"]) != marker:
                errors.append({
                    "error_code": code_mismatch,
                    "error": "phase resummarize target marker mismatch",
                    "locators": [iloc],
                })
            if item.get("summary_sha256") is not None and \
                    item.get("summary_sha256") != marker.get("summary_sha256"):
                errors.append({
                    "error_code": code_mismatch,
                    "error": "phase resummarize target summary_sha256 "
                             "mismatch",
                    "locators": [iloc],
                })
            continue
        if role not in _HISTORY_OVERLAY_ROLES or path not in _HISTORY_OVERLAY_PATHS:
            errors.append({
                "error_code": code_protected,
                "error": "history resummarize target outside shared allowed "
                         "domain",
                "locators": [iloc],
            })
            continue
        if role == "history_index_marker" and base_summary and \
                item.get("summary_sha256") != base_summary:
            errors.append({
                "error_code": code_mismatch,
                "error": "history marker summary must equal deterministic "
                         "base summary",
                "locators": [iloc],
            })
    for path, snap in snap_targets.items():
        if snap["sha256"] not in seen_overlay_paths.get(path, set()):
            errors.append({
                "error_code": code_mismatch,
                "error": "resummarize snapshot target not bound by overlay "
                         "active_expected",
                "locators": [f"target_bytes:{path}"],
            })
    return errors


def _history_target_item_specs(writes: list[dict]) -> list[dict]:
    """Archive approved history target bytes as immutable active items."""
    specs: list[dict] = []
    for w in sorted(writes, key=lambda entry: entry["path"]):
        specs.append({
            "role": "active",
            "kind": "file",
            "original_path": w["path"],
            "archive_path": f"files/active/{w['path']}",
            "data": w["data"],
            "sha256": w["sha256"],
            "size": w["size"],
            "mode": int(w.get("mode")) if isinstance(w.get("mode"), int)
            else 0o644,
            "mtime_ns": int(w["mtime_ns"])
            if isinstance(w.get("mtime_ns"), int) else 0,
            "explicit_data": True,
        })
    return specs


def _history_combine_item_specs(source_specs: list[dict],
                                writes: list[dict]) -> list[dict]:
    combined = [dict(spec) for spec in source_specs]
    combined.extend(_history_target_item_specs(writes))
    combined.sort(key=lambda spec: (spec["role"], spec["archive_path"]))
    for index, spec in enumerate(combined, start=1):
        spec["id"] = archive_contract.make_item_id(index)
    return combined


def _history_ensure_marker_item(
        ae: Mapping[str, Any], root: Path, package: str,
        base_summary: str) -> tuple[dict, dict | None]:
    """Bind the immutable base summary into active_expected when available."""
    out = copy.deepcopy(dict(ae))
    items = list(out.get("items") or [])
    marker_items = [
        it for it in items
        if isinstance(it, Mapping)
        and it.get("role") == "history_index_marker"]
    if marker_items:
        for item in marker_items:
            item["summary_sha256"] = base_summary
    else:
        marker_path = None
        for cand in ("PhysGo/state.json", "PhysGo/CONTEXT.md",
                     "PhysGo/STATE.md"):
            p = root / cand
            if p.is_file() and not p.is_symlink():
                marker_path = cand
                break
        if marker_path is not None:
            items.append({
                "path": marker_path, "role": "history_index_marker",
                "kind": "derived_view", "sha256": None,
                "summary_sha256": base_summary, "marker": None,
                "domain": None, "active_after_sha256": None,
                "reconstruct": "domain_only",
            })
    out["items"] = items
    errors = archive_contract.validate_active_expected(out)
    if errors:
        return {}, _history_error(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            errors[0].get("error") or "invalid history active_expected")
    return out, None


def _history_stage_package(tx: "ArchiveTransaction", items_spec: list[dict],
                           manifest_bytes: bytes) -> Path:
    staging = tx.staging_dir / "package"
    if staging.exists():
        _remove_tree(staging)
    staging.mkdir(parents=True, exist_ok=True)
    for spec in items_spec:
        _atomic_write_bytes(
            staging / spec["archive_path"], spec["data"],
            int(spec.get("mode") or 0o644))
        if spec.get("mtime_ns"):
            os.utime(staging / spec["archive_path"],
                     ns=(spec["mtime_ns"], spec["mtime_ns"]))
    _atomic_write_bytes(staging / "MANIFEST.json", manifest_bytes, 0o644)
    return staging


def _history_b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _history_digest(items_spec: list[dict], writes: list[dict],
                    active_expected: dict) -> str:
    return archive_contract.sha256_canonical({
        "items": [{
            "original_path": s["original_path"],
            "archive_path": s["archive_path"],
            "role": s["role"], "sha256": s["sha256"], "size": s["size"],
            "mode": s["mode"], "mtime_ns": s["mtime_ns"],
        } for s in items_spec],
        "writes": [{
            "path": w["path"], "sha256": w["sha256"], "size": w["size"],
            "mode": w.get("mode"), "mtime_ns": w.get("mtime_ns"),
        } for w in writes],
        "active_expected": active_expected,
    })


def _history_items_signature(items_spec: list[dict]) -> list[dict]:
    rows: list[dict] = []
    for spec in items_spec or []:
        if not isinstance(spec, Mapping):
            continue
        data = spec.get("data")
        rows.append({
            "id": spec.get("id"),
            "role": spec.get("role"),
            "kind": spec.get("kind"),
            "original_path": spec.get("original_path"),
            "archive_path": spec.get("archive_path"),
            "sha256": spec.get("sha256"),
            "size": spec.get("size"),
            "mode": spec.get("mode"),
            "mtime_ns": spec.get("mtime_ns"),
            "data_b64": (_history_b64(bytes(data))
                         if isinstance(data, (bytes, bytearray)) else None),
        })
    return sorted(rows,
                  key=lambda row: archive_contract.sha256_canonical(row))


def _history_writes_signature(writes: list[dict]) -> list[dict]:
    rows: list[dict] = []
    for write in writes or []:
        if not isinstance(write, Mapping):
            continue
        data = write.get("data")
        rows.append({
            "path": write.get("path"),
            "sha256": write.get("sha256"),
            "size": write.get("size"),
            "mode": write.get("mode"),
            "mtime_ns": write.get("mtime_ns"),
            "data_b64": (_history_b64(bytes(data))
                         if isinstance(data, (bytes, bytearray)) else None),
        })
    return sorted(rows, key=lambda row: str(row.get("path")))


def _history_ae_signature(active_expected: Any) -> str | None:
    if not isinstance(active_expected, Mapping):
        return None
    return archive_contract.sha256_canonical(dict(active_expected))


def _history_restore_specs_signature(specs: Any) -> list[dict] | None:
    if not isinstance(specs, list):
        return None
    rows: list[dict] = []
    for spec in specs:
        if not isinstance(spec, Mapping):
            return None
        rows.append({key: spec.get(key) for key in (
            "path", "b_orig_sha256", "expected_apply_sha256",
            "t_exp_sha256", "before_sha256", "result_sha256",
            "result_b64", "merge")})
    return sorted(rows, key=lambda row: str(row.get("path")))


_MISSING = object()


def _history_seq_3way_merge(base_items: list[Any], target_items: list[Any],
                            current_items: list[Any]) -> list[Any]:
    """Revert target domain edits to base while keeping non-overlapping U.

    Standard 3-way sequence merge with the resummarized target as ancestor:
    ``base_items`` is the target-domain revert side, ``current_items`` carries
    user (U) changes.  Diffing base->current against target instead of
    base->target avoids SequenceMatcher coalescing a target edit with an
    adjacent U edit (MINOR/MAJOR-13-R); hunks are then disjoint unless U
    actually touched a target-changed element (fail-closed conflict).
    """
    import difflib

    def _key(value: Any) -> Any:
        try:
            return archive_contract.canonical_json(value)
        except (TypeError, ValueError):
            return repr(value)

    ancestor = list(target_items)
    ancestor_keys = [_key(item) for item in ancestor]

    def _changes(side_items: list[Any]) -> list[dict]:
        side_keys = [_key(item) for item in side_items]
        matcher = difflib.SequenceMatcher(
            None, ancestor_keys, side_keys, autojunk=False)
        out: list[dict] = []
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                continue
            out.append({
                "start": i1, "end": i2,
                "keys": list(side_keys[j1:j2]),
                "items": copy.deepcopy(list(side_items[j1:j2])),
            })
        return out

    target_changes = _changes(list(base_items))
    current_changes = _changes(list(current_items))

    def _overlap(a: dict, b: dict) -> bool:
        a1, a2 = a["start"], a["end"]
        b1, b2 = b["start"], b["end"]
        if a1 == a2 and b1 == b2:
            return a1 == b1
        if a1 == a2:
            return b1 < a1 < b2
        if b1 == b2:
            return a1 < b1 < a2
        return max(a1, b1) < min(a2, b2)

    kept: list[dict] = []
    for side, changes in (("revert", target_changes),
                          ("u", current_changes)):
        for change in changes:
            duplicate = False
            for other, other_side in kept:
                if other_side == side or not _overlap(change, other):
                    continue
                if (change["start"] == other["start"]
                        and change["end"] == other["end"]
                        and change["keys"] == other["keys"]):
                    duplicate = True
                    break
                raise ValueError(
                    "overlapping target-domain change and outside-domain U")
            if not duplicate:
                kept.append((change, side))
    kept_changes = [change for change, _side in kept]
    out: list[Any] = []
    cursor = 0
    for change in sorted(kept_changes,
                         key=lambda c: (c["start"], c["end"])):
        if change["start"] < cursor:
            raise ValueError("overlapping merge hunks")
        out.extend(copy.deepcopy(ancestor[cursor:change["start"]]))
        out.extend(copy.deepcopy(change["items"]))
        cursor = change["end"]
    out.extend(copy.deepcopy(ancestor[cursor:]))
    return out


def _history_json_3way_revert(base: Any, target: Any, current: Any) -> Any:
    if isinstance(base, dict) and isinstance(target, dict) \
            and isinstance(current, dict):
        keys: list[str] = list(base.keys())
        for key in target:
            if key not in keys:
                keys.append(key)
        for key in current:
            if key not in keys:
                keys.append(key)
        out: dict[str, Any] = {}
        for key in keys:
            in_b, in_t, in_c = key in base, key in target, key in current
            b = base.get(key, _MISSING)
            t = target.get(key, _MISSING)
            c = current.get(key, _MISSING)
            if in_b and in_t:
                if b == t:
                    if in_c:
                        out[key] = copy.deepcopy(c)
                    continue
                if in_c and (c == t or c == b):
                    if b is not _MISSING:
                        out[key] = copy.deepcopy(b)
                    continue
                if in_c:
                    try:
                        out[key] = _history_json_3way_revert(b, t, c)
                    except ValueError as exc:
                        raise ValueError(
                            f"overlapping target-domain state key conflict: "
                            f"{key}: {exc}") from None
                    continue
                raise ValueError(
                    f"overlapping target-domain state key conflict: {key}")
            if in_t and not in_b:
                if in_c and c == t:
                    continue
                if not in_c:
                    continue
                raise ValueError(
                    f"overlapping target-domain added key conflict: {key}")
            if in_b and not in_t:
                if not in_c or c == b:
                    out[key] = copy.deepcopy(b)
                    continue
                raise ValueError(
                    f"overlapping target-domain removed key conflict: {key}")
            if in_c:
                out[key] = copy.deepcopy(c)
        return out
    if isinstance(base, list) and isinstance(target, list) \
            and isinstance(current, list):
        if base == target:
            return copy.deepcopy(current)
        if current == target or current == base:
            return copy.deepcopy(base)
        return _history_seq_3way_merge(base, target, current)
    if base == target:
        return copy.deepcopy(current)
    if current == target or current == base:
        return copy.deepcopy(base)
    raise ValueError("overlapping target-domain value conflict")


def _history_json_diff_paths(base: Any, target: Any,
                             prefix: tuple = ()) -> list[tuple]:
    paths: list[tuple] = []
    if isinstance(base, dict) and isinstance(target, dict):
        for key in sorted(set(base.keys()) | set(target.keys())):
            if key not in base or key not in target:
                paths.append(prefix + (key,))
                continue
            b, t = base[key], target[key]
            if b == t:
                continue
            if isinstance(b, dict) and isinstance(t, dict):
                paths.extend(_history_json_diff_paths(b, t, prefix + (key,)))
            else:
                paths.append(prefix + (key,))
        return paths
    if base != target:
        paths.append(prefix)
    return paths


def _history_json_get(obj: Any, path: tuple) -> Any:
    cur = obj
    for key in path:
        if not isinstance(cur, dict) or key not in cur:
            return _MISSING
        cur = cur[key]
    return cur


def _history_json_set(obj: Any, path: tuple, value: Any) -> None:
    if not path:
        return
    cur = obj
    for key in path[:-1]:
        if not isinstance(cur, dict):
            return
        cur = cur.setdefault(key, {})
    if not isinstance(cur, dict):
        return
    if value is _MISSING:
        cur.pop(path[-1], None)
    else:
        cur[path[-1]] = copy.deepcopy(value)


def _history_state_json_bytes(obj: Any) -> list[bytes]:
    out: list[bytes] = []
    for kwargs in (
            {"indent": 2, "ensure_ascii": False},
            {"ensure_ascii": False},
            {"ensure_ascii": False, "separators": (",", ":")}):
        text = json.dumps(obj, **kwargs)
        out.append((text + "\n").encode("utf-8"))
        out.append(text.encode("utf-8"))
    return out


def _history_candidate_t_exp(path: str, base: bytes, target: bytes,
                             current: bytes, expected_sha: str) -> bytes | None:
    """Derive latest overlay T_exp bytes when resummarize changed target."""
    if hashlib.sha256(target).hexdigest() == expected_sha:
        return target
    if path == "PhysGo/state.json":
        try:
            base_obj = json.loads(base.decode("utf-8"))
            target_obj = json.loads(target.decode("utf-8"))
            current_obj = json.loads(current.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        if not all(isinstance(obj, dict)
                   for obj in (base_obj, target_obj, current_obj)):
            return None
        domain_paths = _history_json_diff_paths(base_obj, target_obj)
        candidates: list[dict] = []
        # Candidate A: start from current, revert non-domain keys to base.
        cand = copy.deepcopy(current_obj)
        domain_set = set(domain_paths)
        for key in list(cand.keys()):
            if (key,) in domain_set:
                continue
            if key in base_obj:
                cand[key] = copy.deepcopy(base_obj[key])
            else:
                cand.pop(key, None)
        for key, value in base_obj.items():
            if (key,) not in domain_set and key not in cand:
                cand[key] = copy.deepcopy(value)
        for dpath in domain_paths:
            val = _history_json_get(current_obj, dpath)
            if len(dpath) == 1:
                if val is _MISSING:
                    cand.pop(dpath[0], None)
                else:
                    cand[dpath[0]] = copy.deepcopy(val)
            else:
                _history_json_set(cand, dpath, val)
        candidates.append(cand)
        # Candidate B: start from base, apply current domain values.
        cand2 = copy.deepcopy(base_obj)
        for dpath in domain_paths:
            _history_json_set(
                cand2, dpath, _history_json_get(current_obj, dpath))
        candidates.append(cand2)
        for candidate in candidates:
            for raw in _history_state_json_bytes(candidate):
                if hashlib.sha256(raw).hexdigest() == expected_sha:
                    return raw
        return None
    if path in ("PhysGo/CONTEXT.md", "PhysGo/STATE.md"):
        import difflib
        try:
            base_lines = base.decode("utf-8").splitlines(keepends=True)
            target_lines = target.decode("utf-8").splitlines(keepends=True)
            current_lines = current.decode("utf-8").splitlines(keepends=True)
        except UnicodeDecodeError:
            return None
        t_ranges: list[tuple[int, int]] = []
        matcher = difflib.SequenceMatcher(
            None, base_lines, target_lines, autojunk=False)
        for tag, i1, i2, _j1, _j2 in matcher.get_opcodes():
            if tag != "equal":
                t_ranges.append((i1, i2))
        out: list[str] = []
        c_matcher = difflib.SequenceMatcher(
            None, base_lines, current_lines, autojunk=False)
        cursor = 0
        try:
            for tag, i1, i2, j1, j2 in c_matcher.get_opcodes():
                if tag == "equal":
                    continue
                overlaps = any(
                    (i1 == i2 and t1 <= i1 <= t2)
                    or (t1 == t2 and i1 <= t1 <= i2)
                    or max(i1, t1) < min(i2, t2)
                    for t1, t2 in t_ranges)
                if not overlaps:
                    continue
                out.extend(base_lines[cursor:i1])
                out.extend(current_lines[j1:j2])
                cursor = i2
            out.extend(base_lines[cursor:])
            candidate = "".join(out).encode("utf-8")
        except ValueError:
            return None
        if hashlib.sha256(candidate).hexdigest() == expected_sha:
            return candidate
        return None
    return None


def _history_merge_bytes(path: str, base: bytes, target: bytes,
                         current: bytes) -> bytes:
    """Domain-aware F03 --merge: revert target domain, preserve U, conflict."""
    if current == base:
        return base
    if path == "PhysGo/state.json":
        try:
            base_obj = json.loads(base.decode("utf-8"))
            target_obj = json.loads(target.decode("utf-8"))
            current_obj = json.loads(current.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ValueError(f"state JSON invalid: {exc}") from None
        if not all(isinstance(obj, dict)
                   for obj in (base_obj, target_obj, current_obj)):
            raise ValueError("state root must be object")
        merged = _history_json_3way_revert(
            base_obj, target_obj, current_obj)
        return (json.dumps(merged, indent=2, ensure_ascii=False) + "\n").encode(
            "utf-8")
    if path in ("PhysGo/CONTEXT.md", "PhysGo/STATE.md"):
        try:
            base_lines = base.decode("utf-8").splitlines(keepends=True)
            target_lines = target.decode("utf-8").splitlines(keepends=True)
            current_lines = current.decode("utf-8").splitlines(keepends=True)
        except UnicodeDecodeError:
            raise ValueError("non-UTF8 shared text cannot merge") from None
        merged_lines = _history_seq_3way_merge(
            base_lines, target_lines, current_lines)
        return "".join(merged_lines).encode("utf-8")
    raise ValueError("path has no history merge domain")


def _history_restore_specs(root: Path, package: str, envelope: dict,
                           *, merge: bool = False,
                           pkg_events: list[Mapping[str, Any]] | None = None,
                           lifecycle: str = "committed"
                           ) -> tuple[list[dict], dict | None]:
    core = envelope["manifest_core"]
    pkg_dir = _archived(root) / package
    grouped: dict[str, list[bytes]] = {}
    target_base: dict[str, bytes] = {}
    source_roles = ("history_context_segment", "history_entry")
    for item in core.get("items") or []:
        orig = item.get("original_path") or ""
        target_rel = orig.split("#", 1)[0]
        path_err = _history_validate_path(root, target_rel, target=False)
        if path_err is not None:
            return [], path_err
        archived = pkg_dir / item["archive_path"]
        try:
            data = archived.read_bytes()
        except OSError:
            return [], _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "history archived original missing", [item["archive_path"]])
        role = item.get("role")
        if role == "active" and "#" not in orig:
            target_base[target_rel] = data
        elif role in source_roles:
            grouped.setdefault(target_rel, []).append(data)
    if not grouped:
        return [], _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "history restore has no target items", [package])
    from . import archive_render as _ar
    effective_ae, _latest_overlay = _ar.effective_active_expected(
        envelope, list(pkg_events or []))
    core_sha = archive_contract.sha256_canonical(core)
    base_summary = _history_base_summary_sha256(package, core_sha)
    snap_errors, _allowed_rels, snap_bytes_by_seq = \
        validate_resummarize_snapshots(
            root, package, envelope, list(pkg_events or []),
            base_summary=base_summary)
    if snap_errors:
        first = snap_errors[0]
        return [], _history_error(
            first.get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            first.get("error") or "resummarize target snapshot invalid",
            list(first.get("locators") or [package]))
    snapshot_by_path_sha: dict[tuple[str, str], bytes] = {}
    for seq in sorted(snap_bytes_by_seq):
        for path, data in snap_bytes_by_seq[seq].items():
            snapshot_by_path_sha[
                (path, hashlib.sha256(data).hexdigest())] = data
    ae_items = {
        (it.get("path"), it.get("role")): it
        for it in (effective_ae or {}).get("items") or []
        if isinstance(it, Mapping)}
    specs: list[dict] = []
    for target_rel, chunks in sorted(grouped.items()):
        B_orig = b"".join(chunks)
        expected_apply_sha = None
        for role in ("history_pointer", "history_index_marker",
                     "state_file", "state_md", "project_context_domain"):
            ae_item = ae_items.get((target_rel, role))
            if isinstance(ae_item, Mapping) and archive_contract._is_hex64(
                    ae_item.get("sha256")):
                expected_apply_sha = ae_item["sha256"]
                break
        if expected_apply_sha is None:
            expected_apply_sha = hashlib.sha256(B_orig).hexdigest()
        T_base = target_base.get(target_rel, B_orig)
        cur_path = root / target_rel
        if cur_path.is_symlink():
            return [], _history_error(
                archive_contract.E_ARCHIVE_SYMLINK,
                "history restore target is symlink", [target_rel])
        if cur_path.is_dir():
            extras = _history_extra_file_conflicts(
                root, [target_rel], core.get("items") or [])
            if extras:
                return [], _history_error(
                    archive_contract.E_ARCHIVE_EXTRA_FILES,
                    "history restore detected manifest-external extra files",
                    extras)
            return [], _history_error(
                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                "history restore target is a directory", [target_rel])
        current = (cur_path.read_bytes()
                   if cur_path.is_file() and not cur_path.is_symlink() else None)
        if current is None:
            return [], _history_error(
                archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                "history restore target missing", [target_rel])
        b_orig_sha = hashlib.sha256(B_orig).hexdigest()
        current_sha = hashlib.sha256(current).hexdigest()
        T_base_sha = hashlib.sha256(T_base).hexdigest()
        desired = B_orig
        T_exp: bytes | None = None
        if expected_apply_sha == T_base_sha:
            T_exp = T_base
        elif (target_rel, expected_apply_sha) in snapshot_by_path_sha:
            T_exp = snapshot_by_path_sha[(target_rel, expected_apply_sha)]
        else:
            T_exp = _history_candidate_t_exp(
                target_rel, B_orig, T_base, current, expected_apply_sha)
        if current == desired:
            result = desired
        elif merge:
            if lifecycle == "restored":
                return [], _history_error(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "restored history package merge retry requires the same "
                    "approved plan or original bytes", [target_rel])
            if T_exp is None:
                return [], _history_error(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "history merge target-domain T_exp cannot be "
                    "reconstructed from frozen baselines", [target_rel])
            try:
                result = _history_merge_bytes(
                    target_rel, B_orig, T_exp, current)
            except ValueError as exc:
                return [], _history_error(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    f"history merge conflict: {exc}", [target_rel])
        else:
            # Plan records conflict preflight; apply rechecks live current.
            result = desired
        specs.append({
            "path": target_rel,
            "b_orig_sha256": b_orig_sha,
            "expected_apply_sha256": expected_apply_sha,
            "t_exp_sha256": (hashlib.sha256(T_exp).hexdigest()
                             if T_exp is not None else None),
            "before_sha256": current_sha,
            "result_sha256": hashlib.sha256(result).hexdigest(),
            "result_b64": _history_b64(result),
            "merge": bool(merge),
        })
    return specs, None


def bind_history_plan_targets(root: str | Path, plan: Mapping[str, Any], *,
                              merge: bool = False) -> tuple[dict | None, dict | None]:
    """Bind provider target spec/bytes into a history plan (plan phase)."""
    root_path = _root_path(root)
    provider = _HISTORY_PROVIDER
    if not _provider_valid(provider):
        return None, _provider_unavailable()
    errors = archive_contract.validate_history_plan_envelope(
        plan, provider, root=root_path)
    if errors:
        first = errors[0]
        return None, _history_error(
            first.get("error_code") or archive_contract.E_ARCHIVE_PLAN_INVALID,
            first.get("error") or "history plan validation failed",
            first.get("locators") or [])
    plan_type = plan.get("plan_type")
    targets_info = compute_history_targets(root_path, plan, provider=provider)
    if not targets_info.get("ok"):
        return None, targets_info
    targets = targets_info.get("targets")
    if not isinstance(targets, Mapping):
        targets = {}
    plan_obj = copy.deepcopy(dict(plan))
    preflight = plan_obj.get("preflight") \
        if isinstance(plan_obj.get("preflight"), Mapping) else {}
    preflight = copy.deepcopy(dict(preflight))
    package = plan_obj.get("target_package")
    if plan_type == "history_apply":
        source_items, err = _history_prepare_archive_items(root_path, targets)
        if err is not None:
            return None, err
        writes, err = _history_prepare_target_writes(root_path, targets)
        if err is not None:
            return None, err
        ae, err = _history_build_active_expected(targets, writes, root_path)
        if err is not None:
            return None, err
        if not source_items and not writes:
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "history provider returned empty targets", [str(package)])
        items_spec = _history_combine_item_specs(source_items, writes)
        digest = _history_digest(items_spec, writes, ae)
        item_meta = [{
            "id": s["id"], "role": s["role"], "kind": s["kind"],
            "original_path": s["original_path"],
            "archive_path": s["archive_path"],
            "sha256": s["sha256"], "size": s["size"],
            "mode": s["mode"], "mtime_ns": s["mtime_ns"],
        } for s in items_spec]
        data_b64 = {s["archive_path"]: _history_b64(s["data"])
                    for s in items_spec if s.get("explicit_data")}
        write_meta = [{
            "path": w["path"], "sha256": w["sha256"],
            "size": w["size"], "mode": w.get("mode"),
            "mtime_ns": w.get("mtime_ns"),
        } for w in writes]
        core_candidate = {
            "schema_version": 1, "package": package,
            "package_type": "history", "created_at": plan_obj.get("created_at")
            or _now_iso(),
            "tool": {"name": "physgo", "version": "1.1.0"},
            "reason": plan_obj.get("reason") or "history apply",
            "phase": plan_obj.get("phase") if isinstance(
                plan_obj.get("phase"), str)
            and re.match(r"^\d{2}$", plan_obj.get("phase")) else None,
            "phase_index": None, "verification_status": "verified",
            "unverifiable_reason": None,
            "available_verification_snapshots": [],
            "unaccepted_archive": False, "items": item_meta,
            "state": "committed",
        }
        core_sha_candidate = archive_contract.sha256_canonical(core_candidate)
        base_summary = _history_base_summary_sha256(
            package, core_sha_candidate)
        ae_with_marker, marker_err = _history_ensure_marker_item(
            ae, root_path, package, base_summary)
        if marker_err is not None:
            return None, marker_err
        from . import archive_ops as _archive_ops_plan_ae
        plan_domain_errors = _archive_ops_plan_ae._active_expected_domain_errors(
            root_path, "history",
            {"manifest_core": core_candidate, "active_expected": ae_with_marker},
            base_summary=base_summary)
        if plan_domain_errors:
            first = plan_domain_errors[0]
            return None, _history_error(
                first.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                first.get("error")
                or "history apply active_expected domain validation failed",
                list(first.get("locators") or [str(package)]))
        preflight.update({
            "history_bound_targets": True,
            "history_bound_op": "apply",
            "provider_targets_digest": digest,
            "history_apply_items_meta": item_meta,
            "history_apply_items_data_b64": data_b64,
            "history_apply_writes_meta": write_meta,
            "history_apply_writes_data_b64": {
                w["path"]: _history_b64(w["data"]) for w in writes},
            "history_apply_active_expected": ae_with_marker,
            "history_base_summary_sha256": base_summary,
        })
        plan_obj["items"] = item_meta
        plan_obj["target_bytes"] = write_meta
    elif plan_type == "history_restore":
        if not isinstance(package, str) or (
                not (_archived(root_path) / package).is_dir()):
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "history restore plan requires an existing target package",
                [str(package)])
        from . import archive_ops as _archive_ops
        envelope_pre, _raw_pre, read_err_pre = \
            _archive_ops._read_package_manifest(root_path, package)
        if not read_err_pre and isinstance(envelope_pre, Mapping):
            pre_extras = _history_package_extra_conflicts(
                root_path, envelope_pre)
            if pre_extras:
                return None, _history_error(
                    archive_contract.E_ARCHIVE_EXTRA_FILES,
                    "history restore detected manifest-external extra files",
                    pre_extras)
        verified = verify_package(root_path, package)
        if not verified.get("ok"):
            return None, _history_error(
                verified.get("error_code")
                or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                verified.get("error") or "history package verify failed",
                [package])
        envelope, _raw, read_errors = _archive_ops._read_package_manifest(
            root_path, package)
        if read_errors or envelope is None:
            return None, _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "history MANIFEST unreadable", [package])
        log_state = verify_log_chain(root_path)
        pkg_events = [
            e for e in (log_state.get("events") or [])
            if e.get("package") == package]
        specs, err = _history_restore_specs(
            root_path, package, envelope, merge=bool(merge),
            pkg_events=pkg_events,
            lifecycle=verified.get("lifecycle") or "committed")
        if err is not None:
            return None, err
        preflight.update({
            "history_bound_targets": True,
            "history_bound_op": "restore",
            "merge": bool(merge),
            "history_restore_targets": specs,
            "provider_targets_digest": archive_contract.sha256_canonical({
                "op": "restore", "package": package,
                "targets": [{k: s[k] for k in (
                    "path", "b_orig_sha256", "expected_apply_sha256",
                    "result_sha256")} for s in specs],
            }),
        })
        plan_obj["items"] = copy.deepcopy(envelope["manifest_core"]["items"])
        plan_obj["target_bytes"] = [{
            "path": s["path"], "sha256": s["result_sha256"],
            "size": len(base64.b64decode(s["result_b64"])),
        } for s in specs]
    else:  # history_resummarize
        if not isinstance(package, str) or (
                not (_archived(root_path) / package).is_dir()):
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "history resummarize plan requires existing target package",
                [str(package)])
        verified = verify_package(root_path, package)
        if not verified.get("ok"):
            return None, _history_error(
                verified.get("error_code")
                or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                verified.get("error") or "history package verify failed",
                [package])
        from . import archive_ops as _archive_ops
        envelope, _raw, read_errors = _archive_ops._read_package_manifest(
            root_path, package)
        if read_errors or envelope is None:
            return None, _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "history MANIFEST unreadable", [package])
        writes, err = _history_prepare_target_writes(root_path, targets)
        if err is not None:
            return None, err
        old_summary = targets.get("old_summary_sha256")
        new_summary = targets.get("summary_sha256")
        if not archive_contract._is_hex64(new_summary) or \
                new_summary == old_summary:
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "history provider must supply new summary_sha256")
        from . import archive_render as _ar
        core_sha_env = archive_contract.sha256_canonical(
            envelope["manifest_core"])
        base_summary = _history_base_summary_sha256(package, core_sha_env)
        log_state = verify_log_chain(root_path)
        pkg_events = [
            e for e in (log_state.get("events") or [])
            if e.get("package") == package]
        effective_ae, _ov = _ar.effective_active_expected(
            envelope, pkg_events)
        marker_items = [
            it for it in (envelope.get("active_expected") or {}).get(
                "items") or []
            if isinstance(it, Mapping)
            and it.get("role") == "history_index_marker"
            and archive_contract._is_hex64(it.get("summary_sha256"))]
        if any(it["summary_sha256"] != base_summary
               for it in marker_items):
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "history base marker summary does not match deterministic "
                "base summary", [str(package)])
        previous_resum = [
            e for e in pkg_events
            if e.get("event_type") == "history_resummarize"]
        expected_base = (
            previous_resum[-1].get("summary_sha256")
            if previous_resum else base_summary)
        if not archive_contract._is_hex64(old_summary) or \
                old_summary != expected_base:
            return None, _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "history provider old_summary_sha256 does not match "
                "previous/base summary", [str(package)])
        raw_ae = targets.get("active_expected")
        if raw_ae == []:
            raw_ae = {"schema_version": 1, "items": []}
        if not isinstance(raw_ae, Mapping):
            raw_ae = effective_ae
        ae, err = _history_build_active_expected(
            {"active_expected": raw_ae}, writes, root_path)
        if err is not None:
            return None, err
        backing_errors = _resummarize_overlay_backing_errors(
            effective_ae, ae, writes, package_type="history",
            base_summary=base_summary)
        if backing_errors:
            first = backing_errors[0]
            return None, _history_error(
                first.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                first.get("error")
                or "history resummarize active_expected lacks approved target "
                   "bytes",
                list(first.get("locators") or [str(package)]))
        digest = archive_contract.sha256_canonical({
            "op": "resummarize", "old_summary_sha256": old_summary,
            "summary_sha256": new_summary, "active_expected": ae,
            "writes": [{
                "path": w["path"], "sha256": w["sha256"],
                "size": w["size"]} for w in writes],
        })
        preflight.update({
            "history_bound_targets": True,
            "history_bound_op": "resummarize",
            "provider_targets_digest": digest,
            "history_resummarize_old_summary_sha256": old_summary,
            "history_resummarize_summary_sha256": new_summary,
            "history_resummarize_active_expected": ae,
            "history_resummarize_writes_meta": [{
                "path": w["path"], "sha256": w["sha256"],
                "size": w["size"], "mode": w.get("mode"),
                "mtime_ns": w.get("mtime_ns"),
            } for w in writes],
            "history_resummarize_writes_data_b64": {
                w["path"]: _history_b64(w["data"]) for w in writes},
        })
        plan_obj["items"] = copy.deepcopy(envelope["manifest_core"]["items"])
        plan_obj["target_bytes"] = [{
            "path": w["path"], "sha256": w["sha256"], "size": w["size"],
        } for w in writes]
    plan_obj["preflight"] = preflight
    plan_obj["plan_sha256"] = archive_contract.compute_plan_sha256(plan_obj)
    final_errors = archive_contract.validate_history_plan_envelope(
        plan_obj, provider, root=root_path)
    if final_errors:
        first = final_errors[0]
        return None, _history_error(
            first.get("error_code")
            or archive_contract.E_ARCHIVE_PLAN_INVALID,
            first.get("error") or "bound history plan invalid",
            first.get("locators") or [])
    return plan_obj, None


def _history_reconstruct_item_specs(root: Path,
                                    preflight: Mapping[str, Any]) -> tuple[list[dict], dict | None]:
    meta = preflight.get("history_apply_items_meta") or []
    data_map = preflight.get("history_apply_items_data_b64") or {}
    out: list[dict] = []
    for entry in meta:
        if not isinstance(entry, Mapping):
            return [], _history_error(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "bound history item metadata invalid")
        spec = {k: entry.get(k) for k in (
            "id", "role", "kind", "original_path", "archive_path",
            "sha256", "size", "mode", "mtime_ns")}
        archive_path = spec["archive_path"]
        if isinstance(archive_path, str) and archive_path in data_map:
            try:
                data = base64.b64decode(str(data_map[archive_path]).encode("ascii"))
            except Exception:
                return [], _history_error(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "bound history item data invalid", [str(archive_path)])
        else:
            orig = str(spec.get("original_path") or "")
            source_base = orig.split("#", 1)[0]
            ok, reason = _safe_rel(source_base)
            if not ok:
                return [], _history_error(
                    archive_contract.E_ARCHIVE_PATH_ESCAPE,
                    f"bound history item source invalid: {reason}", [orig])
            src = root / source_base
            if not src.is_file() or src.is_symlink():
                return [], _history_error(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "bound history source file missing/changed", [source_base])
            data = src.read_bytes()
        if hashlib.sha256(data).hexdigest() != spec.get("sha256") or \
                len(data) != int(spec.get("size") or -1):
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "bound history item bytes changed since plan",
                [str(spec.get("original_path"))])
        spec["data"] = data
        out.append(spec)
    return out, None


def _history_reconstruct_writes(root: Path, preflight: Mapping[str, Any],
                                *, op: str) -> tuple[list[dict], dict | None]:
    if op == "apply":
        meta = preflight.get("history_apply_writes_meta") or []
        data_map = preflight.get("history_apply_writes_data_b64") or {}
    else:
        meta = preflight.get("history_resummarize_writes_meta") or []
        data_map = preflight.get("history_resummarize_writes_data_b64") or {}
    out: list[dict] = []
    for entry in meta:
        if not isinstance(entry, Mapping):
            return [], _history_error(
                archive_contract.E_ARCHIVE_WAL_CORRUPT,
                "bound history target metadata invalid")
        path = entry.get("path")
        path_err = _history_validate_path(root, path, target=True)
        if path_err is not None:
            return [], path_err
        if path not in data_map:
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "bound history target data missing", [str(path)])
        try:
            data = base64.b64decode(str(data_map[path]).encode("ascii"))
        except Exception:
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "bound history target data invalid", [str(path)])
        if hashlib.sha256(data).hexdigest() != entry.get("sha256") or \
                len(data) != int(entry.get("size") or -1):
            return [], _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "bound history target bytes do not match plan", [str(path)])
        out.append({
            "path": path, "data": data, "sha256": entry["sha256"],
            "size": entry["size"], "mode": entry.get("mode"),
            "mtime_ns": entry.get("mtime_ns"),
        })
    return out, None


def _history_extra_file_conflicts(root: Path,
                                  target_paths: list[str],
                                  package_items: list[Mapping[str, Any]]) -> list[str]:
    """Detect manifest-external extra files for history restore scopes.

    History targets are normally PhysGo/{state.json,STATE.md,CONTEXT.md};
    if targets share a more specific subdirectory (or items target a
    directory), files in that directory not belonging to the plan/package
    are reported as extra conflicts (fail-closed).
    """
    paths = [p for p in target_paths if isinstance(p, str) and p]
    allowed = set(paths)
    for item in package_items:
        orig = item.get("original_path")
        if isinstance(orig, str):
            allowed.add(orig.split("#", 1)[0])
    scopes: set[Path] = set()
    for path in paths:
        if path.endswith("/"):
            scopes.add((root / path).resolve())
    if len(paths) > 1:
        common = os.path.commonpath([str((root / p).parent) for p in paths])
        common_rel = Path(common).relative_to(root).as_posix()
        if common_rel not in ("PhysGo", "PhysGo/phases", "."):
            scopes.add(Path(common))
    for p in paths:
        candidate = root / p
        if candidate.is_dir() and not candidate.is_symlink():
            scopes.add(candidate.resolve())
    extras: list[str] = []
    root_resolved = root.resolve()
    for scope in sorted(scopes):
        if not scope.is_dir() or root_resolved not in scope.parents and scope != root_resolved:
            continue
        for dirpath, _dirnames, filenames in os.walk(scope):
            for filename in filenames:
                full = Path(dirpath) / filename
                rel = full.relative_to(root).as_posix()
                if rel not in allowed:
                    extras.append(rel)
    return sorted(set(extras))


def _history_package_extra_conflicts(
        root: Path, envelope: Mapping[str, Any]) -> list[str]:
    core = envelope.get("manifest_core") or {}
    target_paths = sorted({
        (item.get("original_path") or "").split("#", 1)[0]
        for item in core.get("items") or []
        if isinstance(item, Mapping)
        and item.get("role") in ("history_context_segment", "history_entry")
        and isinstance(item.get("original_path"), str)})
    return _history_extra_file_conflicts(
        root, target_paths, list(core.get("items") or []))


def apply_history_transaction(root: Any, plan: Any, approval: Any = None, *,
                              provider: Any = None) -> dict:
    """Canonical real history transaction executor (single archive WAL path)."""
    active = provider if provider is not None else _HISTORY_PROVIDER
    if not _provider_valid(active):
        return _provider_unavailable()
    errors = archive_contract.validate_history_plan_envelope(
        plan, active, root=root)
    if errors:
        first = errors[0]
        code = first.get("error_code") or archive_contract.E_ARCHIVE_PLAN_INVALID
        locs = list(first.get("locators") or [])
        return {
            "ok": False,
            "error_code": code,
            "error": code,
            "message": first.get("error") or "history plan validation failed",
            "detail": first.get("error") or "history plan validation failed",
            "locators": locs,
            "errors": errors,
        }
    target_info = compute_history_targets(root, plan, provider=active)
    if not target_info.get("ok"):
        return target_info
    root_path = _root_path(root)
    if not (root_path / "PhysGo").is_dir():
        return _history_error(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if not isinstance(plan, Mapping):
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID, "plan must be object")
    plan_type = plan.get("plan_type")
    tx_kind = plan.get("tx_kind")
    package = plan.get("target_package")
    if plan_type not in ("history_apply", "history_restore",
                         "history_resummarize") or tx_kind != plan_type:
        return _history_error(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "history plan_type/tx_kind must be history_* and equal")
    # Explicit approval is mandatory (never fabricated).
    if approval is None:
        approval = plan.get("approval")
    if approval is None:
        return _history_error(
            archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            "explicit approval {plan_sha256, quote, approved_at} required")
    approval_errors = archive_contract.validate_approval(approval)
    if approval_errors:
        return {
            "ok": False,
            "error_code": approval_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_APPROVAL_MISSING,
            "error": approval_errors[0].get("error") or "approval invalid",
            "locators": approval_errors[0].get("locators") or [],
            "errors": approval_errors,
        }
    if approval.get("plan_sha256") != plan.get("plan_sha256"):
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval plan_sha256 does not match plan")
    approval_obj = {
        "plan_sha256": approval["plan_sha256"],
        "quote": approval["quote"],
        "approved_at": approval["approved_at"],
    }
    targets = target_info.get("targets")
    if not isinstance(targets, Mapping):
        targets = {}
    log_state = verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return _history_error(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    events = log_state.get("events") or []
    plan_base = plan.get("base") or {}
    if plan_type != "history_restore" and "log_seq" in plan_base and (
            plan_base.get("log_seq") != len(events)
            or plan_base.get("log_head_sha256")
            != (events[-1]["event_sha256"] if events else None)):
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "ARCHIVE-LOG head changed since history plan", [str(package)])
    preflight = plan.get("preflight") if isinstance(
        plan.get("preflight"), Mapping) else {}
    bound = bool(preflight.get("history_bound_targets"))
    bound_op = preflight.get("history_bound_op")
    bound_items = None
    bound_writes = None
    bound_ae = None
    live_apply_items = None
    live_apply_writes = None
    live_apply_ae_raw = None
    live_resum_writes = None
    live_resum_ae = None
    live_resum_old = None
    live_resum_summary = None
    pkg_events_all = [
        e for e in events if e.get("package") == package]
    if bound:
        if plan_type == "history_apply":
            if bound_op != "apply":
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "history_apply plan bound op mismatch")
            r_items, r_err = _history_prepare_archive_items(root_path, targets)
            if r_err is not None:
                return r_err
            r_writes, r_err = _history_prepare_target_writes(root_path, targets)
            if r_err is not None:
                return r_err
            r_ae, r_err = _history_build_active_expected(
                targets, r_writes, root_path)
            if r_err is not None:
                return r_err
            r_combined = _history_combine_item_specs(r_items, r_writes)
            current_digest = _history_digest(r_combined, r_writes, r_ae)
            if current_digest != preflight.get("provider_targets_digest"):
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "history provider targets changed since plan",
                    [str(package)])
            items_spec, item_err = _history_reconstruct_item_specs(
                root_path, preflight)
            if item_err is not None:
                return item_err
            writes, write_err = _history_reconstruct_writes(
                root_path, preflight, op="apply")
            if write_err is not None:
                return write_err
            ae = preflight.get("history_apply_active_expected")
            if not isinstance(ae, Mapping):
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "bound history plan active_expected missing")
            bound_items, bound_writes, bound_ae = items_spec, writes, ae
            live_apply_items = r_combined
            live_apply_writes = r_writes
            live_apply_ae_raw = r_ae
        elif plan_type == "history_resummarize":
            if bound_op != "resummarize":
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    "history_resummarize plan bound op mismatch")
            r_writes, r_err = _history_prepare_target_writes(root_path, targets)
            if r_err is not None:
                return r_err
            raw_ae = targets.get("active_expected")
            if raw_ae == []:
                raw_ae = {"schema_version": 1, "items": []}
            if not isinstance(raw_ae, Mapping):
                from . import archive_render as _ar_bound
                from . import archive_ops as _archive_ops_bound
                env_bound, _rb, _eb = _archive_ops_bound._read_package_manifest(
                    root_path, package)
                if _eb or not isinstance(env_bound, Mapping):
                    raw_ae = {"schema_version": 1, "items": []}
                else:
                    raw_ae, _ovb = _ar_bound.effective_active_expected(
                        env_bound, pkg_events_all)
            r_ae, r_err = _history_build_active_expected(
                {"active_expected": raw_ae}, r_writes, root_path)
            if r_err is not None:
                return r_err
            current_digest = archive_contract.sha256_canonical({
                "op": "resummarize",
                "old_summary_sha256": targets.get("old_summary_sha256"),
                "summary_sha256": targets.get("summary_sha256"),
                "active_expected": r_ae,
                "writes": [{
                    "path": w["path"], "sha256": w["sha256"],
                    "size": w["size"]} for w in r_writes],
            })
            if current_digest != preflight.get("provider_targets_digest"):
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "history provider resummarize targets changed since plan",
                    [str(package)])
            writes, write_err = _history_reconstruct_writes(
                root_path, preflight, op="resummarize")
            if write_err is not None:
                return write_err
            bound_writes = writes
            live_resum_writes = r_writes
            live_resum_ae = r_ae
            live_resum_old = targets.get("old_summary_sha256")
            live_resum_summary = targets.get("summary_sha256")
        else:
            writes = []
    else:
        writes, write_err = _history_prepare_target_writes(
            root_path, targets)
        if write_err is not None:
            return write_err
    if plan_type == "history_apply":
        if (root_path / "PhysGo" / "archived" / str(package)).exists():
            return _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
                "target history package already exists", [str(package)])
        if bound_items is not None:
            items_spec = bound_items
            writes = bound_writes or []
            ae = bound_ae
        else:
            source_items, item_err = _history_prepare_archive_items(
                root_path, targets)
            if item_err is not None:
                return item_err
            ae, ae_err = _history_build_active_expected(
                targets, writes, root_path)
            if ae_err is not None:
                return ae_err
            items_spec = _history_combine_item_specs(source_items, writes)
        now = plan.get("created_at") or _now_iso() \
            if bound else _now_iso()
        core = {
            "schema_version": 1, "package": package,
            "package_type": "history", "created_at": now,
            "tool": {"name": "physgo", "version": "1.1.0"},
            "reason": plan.get("reason") or "history apply",
            "phase": plan.get("phase") if isinstance(
                plan.get("phase"), str) and re.match(r"^\d{2}$", plan.get("phase")) else None,
            "phase_index": None,
            "verification_status": "verified",
            "unverifiable_reason": None,
            "available_verification_snapshots": [],
            "unaccepted_archive": False,
            "items": [{
                "id": s["id"], "role": s["role"], "kind": s["kind"],
                "original_path": s["original_path"],
                "archive_path": s["archive_path"],
                "sha256": s["sha256"], "size": s["size"],
                "mode": s["mode"], "mtime_ns": s["mtime_ns"],
            } for s in items_spec],
            "state": "committed",
        }
        core_errors = archive_contract.validate_manifest_core(core)
        if core_errors:
            return _history_error(
                core_errors[0].get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                core_errors[0].get("error") or "invalid history manifest_core")
        core_sha_bound = archive_contract.sha256_canonical(core)
        base_summary = _history_base_summary_sha256(package, core_sha_bound)
        if bound:
            live_ae_with_marker, live_ae_err = _history_ensure_marker_item(
                live_apply_ae_raw, root_path, package, base_summary)
            if live_ae_err is not None:
                return live_ae_err
            if preflight.get("history_base_summary_sha256") and \
                    base_summary != preflight.get("history_base_summary_sha256"):
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "history base summary changed since plan", [str(package)])
            marker_items = [
                it for it in (ae.get("items") or [])
                if isinstance(it, Mapping)
                and it.get("role") == "history_index_marker"]
            if any(it.get("summary_sha256") != base_summary
                   for it in marker_items):
                return _history_error(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "history marker summary does not match base summary",
                    [str(package)])
        else:
            ae, marker_err = _history_ensure_marker_item(
                ae, root_path, package, base_summary)
            if marker_err is not None:
                return marker_err
        envelope = {
            "manifest_core": core, "active_expected": ae,
            "approval": approval_obj,
        }
        env_errors = archive_contract.validate_manifest_envelope(envelope)
        if env_errors:
            return _history_error(
                env_errors[0].get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                env_errors[0].get("error") or "invalid history MANIFEST")
        from . import archive_ops as _archive_ops_apply_ae
        from . import archive_render as _ar_apply_ae
        domain_errors = _archive_ops_apply_ae._active_expected_domain_errors(
            root_path, "history", envelope, base_summary=base_summary)
        if domain_errors:
            first = domain_errors[0]
            return _history_error(
                first.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                first.get("error") or "history apply active_expected invalid",
                list(first.get("locators") or [str(package)]))
        virtual_writes = {
            w["path"]: bytes(w["data"]) for w in writes
            if isinstance(w.get("path"), str)
            and isinstance(w.get("data"), (bytes, bytearray))}
        ae_actual_errors = _ar_apply_ae.validate_active_expected_against_actual(
            root_path, ae, overlay=None, lifecycle="committed",
            virtual_files=virtual_writes)
        if ae_actual_errors:
            first = ae_actual_errors[0]
            return _history_error(
                first.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                first.get("error")
                or "history apply active_expected vs target bytes invalid",
                list(first.get("locators") or [str(package)]))
        if bound and (
                _history_items_signature(items_spec)
                != _history_items_signature(live_apply_items)
                or _history_writes_signature(writes)
                != _history_writes_signature(live_apply_writes)
                or _history_ae_signature(ae)
                != _history_ae_signature(live_ae_with_marker)):
            return _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "bound history apply preflight payload does not match "
                "live provider targets", [str(package)])
        manifest_bytes = archive_contract.canonical_json(envelope)
        core_sha = archive_contract.sha256_canonical(core)
        file_sha = hashlib.sha256(manifest_bytes).hexdigest()
        ae_sha = archive_contract.sha256_canonical(ae)
        items_for_event = [{
            "id": s["id"], "role": s["role"],
            "original_path": s["original_path"],
            "archive_path": s["archive_path"],
            "sha256": s["sha256"], "size": s["size"],
        } for s in items_spec]
        event_fields = {
            "event_type": "history_apply", "tx_kind": "history_apply",
            "package": package, "package_type": "history",
            "phase": core.get("phase"),
            "manifest_core_sha256": core_sha,
            "manifest_file_sha256": file_sha,
            "active_expected_sha256": ae_sha,
            "verification_status": "verified", "unaccepted_archive": False,
            "items_summary": items_for_event,
            "original_paths": sorted({
                s["original_path"] for s in items_spec}),
            "state": "committed",
        }
        tx = None
        try:
            tx = begin_transaction(
                root_path, plan, "history", "history_apply", package,
                approval=approval_obj, expected_event=event_fields)
            if writes:
                stage_target_bytes(tx, [{
                    "path": w["path"], "data": w["data"],
                    "mode": w.get("mode"), "mtime_ns": w.get("mtime_ns"),
                } for w in writes])
            staging = _history_stage_package(tx, items_spec, manifest_bytes)
            atomic_publish_package(tx, staging)
            if writes:
                write_active_target_bytes(tx)
            event = append_log_event(tx)
            anchor = update_head_anchor(tx)
            finalize_transaction(tx)
            tx = None
        except ArchiveCrashInjected:
            raise
        except ArchiveTxError as exc:
            if tx is not None:
                if tx.active and not tx.committed:
                    try:
                        rollback_from_wal(
                            root_path, tx.wal_document(), remove_wal=True, tx=tx)
                    except Exception:  # noqa: BLE001
                        pass
                wal_retained = bool(tx.wal_path.exists())
                tx.close()
            else:
                wal_retained = False
            return _history_error(
                exc.error_code, exc.message, exc.locators,
                wal_retained=wal_retained)
        except OSError as exc:
            if tx is not None:
                if tx.active and not tx.committed:
                    try:
                        rollback_from_wal(
                            root_path, tx.wal_document(), remove_wal=True, tx=tx)
                    except Exception:  # noqa: BLE001
                        pass
                wal_retained = bool(tx.wal_path.exists())
                tx.close()
            else:
                wal_retained = False
            return _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"history apply IO error: {exc}",
                [str(package)], wal_retained=wal_retained)
        return {
            "ok": True, "plan_sha256": plan["plan_sha256"],
            "plan_type": "history_apply", "package": package,
            "package_type": "history", "lifecycle": "committed",
            "events": [{
                "package": package, "seq": event["seq"],
                "event_sha256": event["event_sha256"],
                "event_type": event["event_type"], "anchor": anchor,
            }],
            "written": [w["path"] for w in writes],
            "items": len(items_spec),
            "manifest_core_sha256": core_sha,
            "manifest_file_sha256": file_sha,
        }
    # restore / resummarize require an existing verified history package
    if plan_type == "history_restore" and isinstance(package, str):
        from . import archive_ops as _archive_ops_pre
        envelope_pre, _raw_pre, read_err_pre = \
            _archive_ops_pre._read_package_manifest(root_path, package)
        if not read_err_pre and isinstance(envelope_pre, Mapping):
            pre_extras = _history_package_extra_conflicts(
                root_path, envelope_pre)
            if pre_extras:
                return _history_error(
                    archive_contract.E_ARCHIVE_EXTRA_FILES,
                    "history restore detected manifest-external extra files",
                    pre_extras)
    verified = verify_package(root_path, package)
    if not verified.get("ok"):
        return _history_error(
            verified.get("error_code") or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            verified.get("error") or "history package verify failed",
            verified.get("locators") or [str(package)])
    lifecycle = verified.get("lifecycle")
    from . import archive_ops as _archive_ops
    envelope, raw, read_errors = _archive_ops._read_package_manifest(
        root_path, package)
    if read_errors or envelope is None or raw is None:
        return _history_error(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "history MANIFEST unreadable", [str(package)])
    core = envelope["manifest_core"]
    core_sha = archive_contract.sha256_canonical(core)
    file_sha = hashlib.sha256(raw).hexdigest()
    pkg_events = pkg_events_all
    if plan_type == "history_restore":
        bound_restore = bool(
            bound and preflight.get("history_bound_op") == "restore")
        if bound_restore:
            specs = preflight.get("history_restore_targets")
            if not isinstance(specs, list) or not specs:
                return _history_error(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "bound history restore targets missing")
            if lifecycle != "restored":
                live_specs, live_spec_err = _history_restore_specs(
                    root_path, package, envelope,
                    merge=bool(preflight.get("merge")),
                    pkg_events=pkg_events, lifecycle=lifecycle)
                if live_spec_err is not None:
                    return live_spec_err
                if (_history_restore_specs_signature(specs)
                        != _history_restore_specs_signature(live_specs)):
                    return _history_error(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "bound history restore preflight targets do not match "
                        "package-derived targets", [str(package)])
                live_restore_digest = archive_contract.sha256_canonical({
                    "op": "restore", "package": package,
                    "targets": [{k: s[k] for k in (
                        "path", "b_orig_sha256", "expected_apply_sha256",
                        "result_sha256")} for s in live_specs],
                })
                stored_restore_digest = preflight.get(
                    "provider_targets_digest")
                if stored_restore_digest and \
                        live_restore_digest != stored_restore_digest:
                    return _history_error(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "history restore provider digest changed since plan",
                        [str(package)])
        else:
            specs, spec_err = _history_restore_specs(
                root_path, package, envelope,
                merge=bool(preflight.get("merge")),
                pkg_events=pkg_events, lifecycle=lifecycle)
            if spec_err is not None:
                return spec_err
        # validate plan target_bytes bind result hashes
        planned_tb = {
            e.get("path"): e.get("sha256")
            for e in plan.get("target_bytes") or [] if isinstance(e, Mapping)}
        spec_tb = {s.get("path"): s.get("result_sha256") for s in specs}
        if bound_restore and planned_tb and planned_tb != spec_tb:
            return _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "history restore target_bytes changed since plan", [package])
        extras = _history_extra_file_conflicts(
            root_path, [s["path"] for s in specs], core.get("items") or [])
        if extras:
            return _history_error(
                archive_contract.E_ARCHIVE_EXTRA_FILES,
                "history restore detected manifest-external extra files",
                extras)
        resolved_specs: list[dict] = []
        for spec in specs:
            if not isinstance(spec, Mapping):
                return _history_error(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "history restore target spec invalid")
            path = spec.get("path")
            path_err = _history_validate_path(root_path, path, target=False)
            if path_err is not None:
                return path_err
            try:
                result_bytes = base64.b64decode(
                    str(spec.get("result_b64")).encode("ascii"))
            except Exception:
                return _history_error(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "history restore result bytes invalid", [str(path)])
            if hashlib.sha256(result_bytes).hexdigest() != \
                    spec.get("result_sha256"):
                return _history_error(
                    archive_contract.E_ARCHIVE_WAL_CORRUPT,
                    "history restore result sha mismatch", [str(path)])
            resolved_specs.append({**dict(spec), "result_bytes": result_bytes})
        if lifecycle == "restored":
            for spec in resolved_specs:
                dest = root_path / spec["path"]
                if not dest.is_file() or dest.is_symlink():
                    return _history_error(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "restored history target missing/extra conflict",
                        [spec["path"]])
                current = dest.read_bytes()
                cur_sha = hashlib.sha256(current).hexdigest()
                allowed_sha = {spec["result_sha256"]}
                if not spec.get("merge") and spec.get("result_sha256") == \
                        spec.get("b_orig_sha256"):
                    allowed_sha.add(spec["b_orig_sha256"])
                if cur_sha not in allowed_sha:
                    return _history_error(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "restored history target changed; repeat restore "
                        "conflict", [spec["path"]])
            return {
                "ok": True, "noop": True,
                "plan_sha256": plan["plan_sha256"],
                "plan_type": "history_restore", "package": package,
                "package_type": "history", "lifecycle": "restored",
                "events": [], "written": [],
                "manifest_unchanged": True,
            }
        if "log_seq" in plan_base and (
                plan_base.get("log_seq") != len(events)
                or plan_base.get("log_head_sha256")
                != (events[-1]["event_sha256"] if events else None)):
            return _history_error(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "ARCHIVE-LOG head changed since history restore plan",
                [str(package)])
        restore_writes: list[dict] = []
        for spec in resolved_specs:
            dest = root_path / spec["path"]
            if dest.is_symlink():
                return _history_error(
                    archive_contract.E_ARCHIVE_SYMLINK,
                    "history restore target is symlink", [spec["path"]])
            if not dest.is_file():
                return _history_error(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "history restore target missing", [spec["path"]])
            current = dest.read_bytes()
            cur_sha = hashlib.sha256(current).hexdigest()
            result_bytes = spec["result_bytes"]
            merge = bool(spec.get("merge"))
            b_orig = spec.get("b_orig_sha256")
            expected_apply = spec.get("expected_apply_sha256")
            before = spec.get("before_sha256")
            if merge:
                if cur_sha == before or cur_sha == spec["result_sha256"]:
                    final_result = result_bytes
                elif cur_sha == b_orig and \
                        spec["result_sha256"] == b_orig:
                    final_result = result_bytes
                else:
                    return _history_error(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "history merge target/U changed since plan", [
                            spec["path"]])
            else:
                t_exp_sha = spec.get("t_exp_sha256")
                trusted_target = (
                    isinstance(t_exp_sha, str)
                    and expected_apply == t_exp_sha
                    and cur_sha == t_exp_sha)
                if cur_sha != b_orig and not trusted_target:
                    return _history_error(
                        archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                        "history restore would overwrite outside-domain U; "
                        "use --merge or conflict", [spec["path"]])
                final_result = result_bytes
            if current != final_result:
                restore_writes.append({
                    "path": spec["path"], "data": final_result,
                    "sha256": hashlib.sha256(final_result).hexdigest(),
                    "size": len(final_result), "mode": 0o644,
                    "mtime_ns": None,
                })
        ae = envelope.get("active_expected") or {"schema_version": 1, "items": []}
        event_fields = {
            "event_type": "history_restore", "tx_kind": "history_restore",
            "package": package, "package_type": "history",
            "phase": core.get("phase"),
            "manifest_core_sha256": core_sha,
            "manifest_file_sha256": file_sha,
            "active_expected_sha256": archive_contract.sha256_canonical(ae),
            "verification_status": core["verification_status"],
            "unaccepted_archive": False,
            "items_summary": [{
                "id": it["id"], "role": it["role"],
                "original_path": it["original_path"],
                "archive_path": it["archive_path"],
                "sha256": it["sha256"], "size": it["size"],
            } for it in core["items"]],
            "original_paths": sorted({
                it["original_path"] for it in core["items"]}),
            "state": "restored",
        }
        tx = None
        try:
            tx = begin_transaction(
                root_path, plan, "history", "history_restore", package,
                approval=approval_obj, expected_event=event_fields)
            if restore_writes:
                stage_target_bytes(tx, [{
                    "path": w["path"], "data": w["data"],
                    "mode": 0o644, "mtime_ns": None,
                } for w in restore_writes])
                write_active_target_bytes(tx)
            event = append_log_event(tx)
            anchor = update_head_anchor(tx)
            finalize_transaction(tx)
            tx = None
        except ArchiveCrashInjected:
            raise
        except ArchiveTxError as exc:
            if tx is not None:
                if tx.active and not tx.committed:
                    try:
                        rollback_from_wal(
                            root_path, tx.wal_document(), remove_wal=True, tx=tx)
                    except Exception:  # noqa: BLE001
                        pass
                wal_retained = bool(tx.wal_path.exists())
                tx.close()
            else:
                wal_retained = False
            return _history_error(
                exc.error_code, exc.message, exc.locators,
                wal_retained=wal_retained)
        except OSError as exc:
            if tx is not None:
                if tx.active and not tx.committed:
                    try:
                        rollback_from_wal(
                            root_path, tx.wal_document(), remove_wal=True, tx=tx)
                    except Exception:  # noqa: BLE001
                        pass
                wal_retained = bool(tx.wal_path.exists())
                tx.close()
            else:
                wal_retained = False
            return _history_error(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                f"history restore IO error: {exc}",
                [str(package)], wal_retained=wal_retained)
        return {
            "ok": True, "plan_sha256": plan["plan_sha256"],
            "plan_type": "history_restore", "package": package,
            "package_type": "history", "lifecycle": "restored",
            "events": [{
                "package": package, "seq": event["seq"],
                "event_sha256": event["event_sha256"],
                "event_type": event["event_type"], "anchor": anchor,
            }],
            "written": [w["path"] for w in restore_writes],
            "manifest_unchanged": True,
        }
    # history_resummarize
    if lifecycle == "restored":
        return _history_error(
            archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
            "restored history package is terminal", [str(package)])
    from . import archive_render as _ar
    previous_resum = [e for e in pkg_events
                      if e.get("event_type") == "history_resummarize"]
    bound_resum = bool(
        bound and preflight.get("history_bound_op") == "resummarize")
    old_summary = (preflight.get("history_resummarize_old_summary_sha256")
                   if bound_resum else targets.get("old_summary_sha256"))
    if previous_resum:
        expected_old = previous_resum[-1].get("summary_sha256")
        parent_seq = previous_resum[-1].get("seq")
        parent_overlay_sha = archive_contract.sha256_canonical(
            previous_resum[-1].get("resummarize_overlay") or {})
    else:
        base_summary = _history_base_summary_sha256(package, core_sha)
        marker_items = [
            it for it in (envelope.get("active_expected") or {}).get(
                "items") or []
            if isinstance(it, Mapping)
            and it.get("role") == "history_index_marker"
            and archive_contract._is_hex64(it.get("summary_sha256"))]
        if any(it["summary_sha256"] != base_summary
               for it in marker_items):
            return _history_error(
                archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "history marker summary does not match base summary",
                [str(package)])
        expected_old = base_summary
        parent_seq = pkg_events[-1].get("seq") if pkg_events else 1
        parent_overlay_sha = None
    if not isinstance(old_summary, str) or \
            not archive_contract._is_hex64(old_summary):
        old_summary = expected_old
    if old_summary != expected_old:
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "history resummarize old_summary_sha256 mismatch", [str(package)])
    new_summary = (preflight.get("history_resummarize_summary_sha256")
                   if bound_resum else targets.get("summary_sha256"))
    if not isinstance(new_summary, str) or \
            not archive_contract._is_hex64(new_summary) or \
            new_summary == old_summary:
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "history provider must supply a new summary_sha256")
    if bound_resum:
        new_ae = preflight.get("history_resummarize_active_expected")
        if not isinstance(new_ae, Mapping):
            return _history_error(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "bound history resummarize active_expected missing")
    else:
        effective_ae, _ov = _ar.effective_active_expected(
            envelope, pkg_events)
        new_ae = targets.get("active_expected")
        if new_ae == []:
            new_ae = {"schema_version": 1, "items": []}
        if not isinstance(new_ae, Mapping):
            new_ae = effective_ae
        new_ae, ae_build_err = _history_build_active_expected(
            {"active_expected": new_ae}, writes, root_path)
        if ae_build_err is not None:
            return ae_build_err
    prev_effective_ae, _prev_ov = _ar.effective_active_expected(
        envelope, pkg_events)
    apply_base_summary = _history_base_summary_sha256(package, core_sha)
    backing_errors = _resummarize_overlay_backing_errors(
        prev_effective_ae, new_ae, writes, package_type="history",
        base_summary=apply_base_summary)
    if backing_errors:
        first = backing_errors[0]
        return _history_error(
            first.get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            first.get("error")
            or "history resummarize active_expected lacks approved target "
               "bytes",
            list(first.get("locators") or [str(package)]))
    ae_errors = archive_contract.validate_active_expected(new_ae)
    if ae_errors:
        return _history_error(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            ae_errors[0].get("error") or "invalid overlay active_expected")
    if bound_resum and (
            _history_ae_signature(new_ae)
            != _history_ae_signature(live_resum_ae)
            or _history_writes_signature(writes)
            != _history_writes_signature(live_resum_writes)
            or old_summary != live_resum_old
            or new_summary != live_resum_summary):
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "bound history resummarize preflight payload does not match "
            "live provider targets", [str(package)])
    seq = len(events) + 1
    plan_for_overlay = {
        "package_type": "history",
        "parent_event_seq": parent_seq,
        "parent_overlay_sha256": parent_overlay_sha,
        "expected_event_seq": seq,
        "summary_sha256": new_summary,
        "phase_index_active_summary_sha256": None,
    }
    try:
        overlay = _ar.build_resummarize_overlay(
            {"seq": parent_seq, "overlay_sha256": parent_overlay_sha},
            plan_for_overlay, old_summary, new_ae, approval_obj)
    except ValueError as exc:
        return _history_error(
            archive_contract.E_ARCHIVE_PLAN_INVALID, str(exc))
    virtual_resum_writes = {
        w["path"]: bytes(w["data"]) for w in writes
        if isinstance(w.get("path"), str)
        and isinstance(w.get("data"), (bytes, bytearray))}
    ae_actual_errors = _ar.validate_active_expected_against_actual(
        root_path,
        prev_effective_ae,
        overlay=overlay,
        lifecycle="resummarized",
        virtual_files=virtual_resum_writes)
    if ae_actual_errors:
        first = ae_actual_errors[0]
        return _history_error(
            first.get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            first.get("error")
            or "history resummarize active_expected vs target bytes invalid",
            list(first.get("locators") or [str(package)]))
    event_fields = {
        "event_type": "history_resummarize",
        "tx_kind": "history_resummarize",
        "package": package, "package_type": "history",
        "phase": core.get("phase"),
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
        "active_expected_sha256": archive_contract.sha256_canonical(new_ae),
        "verification_status": core["verification_status"],
        "unaccepted_archive": False,
        "items_summary": [{
            "id": it["id"], "role": it["role"],
            "original_path": it["original_path"],
            "archive_path": it["archive_path"],
            "sha256": it["sha256"], "size": it["size"],
        } for it in core["items"]],
        "original_paths": sorted({
            it["original_path"] for it in core["items"]}),
        "state": "resummarized",
        "old_summary_sha256": old_summary,
        "summary_sha256": new_summary,
        "resummarize_overlay": overlay,
    }
    tx = None
    try:
        tx = begin_transaction(
            root_path, plan, "history", "history_resummarize", package,
            approval=approval_obj, expected_event=event_fields)
        write_resummarize_snapshot(
            root_path, package, tx.expected_log_event, [
                {"path": w["path"], "data": w["data"]} for w in writes],
            tx=tx)
        if writes:
            stage_target_bytes(tx, [{
                "path": w["path"], "data": w["data"],
                "mode": w.get("mode"), "mtime_ns": w.get("mtime_ns"),
            } for w in writes])
            write_active_target_bytes(tx)
        event = append_log_event(tx)
        anchor = update_head_anchor(tx)
        finalize_transaction(tx)
        tx = None
    except ArchiveCrashInjected:
        raise
    except ArchiveTxError as exc:
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _history_error(
            exc.error_code, exc.message, exc.locators,
            wal_retained=wal_retained)
    except OSError as exc:
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _history_error(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            f"history resummarize IO error: {exc}",
            [str(package)], wal_retained=wal_retained)
    return {
        "ok": True, "plan_sha256": plan["plan_sha256"],
        "plan_type": "history_resummarize", "package": package,
        "package_type": "history", "lifecycle": "resummarized",
        "events": [{
            "package": package, "seq": event["seq"],
            "event_sha256": event["event_sha256"],
            "event_type": event["event_type"], "anchor": anchor,
        }],
        "written": [w["path"] for w in writes],
        "old_summary_sha256": old_summary,
        "summary_sha256": new_summary,
        "manifest_unchanged": True,
    }
