"""wal_guard — canonical WAL barrier and archive-owner-tx interface (v1.1.0 Part 1).

This module is the single canonical WAL barrier module for PhysGo v1.1.0:

    - ``archive_wal_pending(root_or_physgo_dir) -> list[dict]``
    - ``assert_no_pending_wal(root_or_physgo_dir, paths=None, *,
          kinds=("close", "phase", "archive"),
          allow_archive_tx=None) -> None``
    - ``WalPendingError`` with canonical ``error_code = "E_WAL_PENDING"``
    - ``ArchiveOwnerTx`` protocol (``assert_holder`` / ``authorizes``)

Scanning root is always ``pc.physgo_dir(root)``; a path already pointing at
the ``PhysGo`` directory is normalised once (never appended twice).  Any
close/phase/archive WAL that exists but is unreadable/empty/unparseable is
reported as ``corrupt=True`` and fails closed.

No second WAL name set is created here (no ``assert_no_pending_close_wal`` /
``assert_no_pending_write_wal`` / ``OwnerScope`` / ``write_guard`` /
``allows(relpath)``).
"""
from __future__ import annotations

import contextlib as _contextlib

import json
import os
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Protocol, runtime_checkable

E_WAL_PENDING = "E_WAL_PENDING"
E_PHASE_ARCHIVED = "E_PHASE_ARCHIVED"
E_RECOVER_CONFLICT = "recover_conflict"

WAL_CLOSE_GLOB = ".physgo-close-wal-*.json"
WAL_PHASE_GLOBS = (".physgo-renumber-*.json", ".physgo-purge-pending-*.json")
WAL_ARCHIVE_GLOB = ".physgo-archive-wal-*.json"
WAL_KINDS = ("close", "phase", "archive")

# Canonical hidden runtime/ignore list (CODE-PLAN §2.2 rule 6).  All hidden
# runtime state lives under ``PhysGo/.physgo-*`` (or the archived staging
# children); ``.physgo-ops/`` is never created or recognised.
HIDDEN_RUNTIME_PATHS = (
    "PhysGo/.physgo-review-snapshots/",
    "PhysGo/.physgo-briefs/",
    "PhysGo/.physgo-tmp/",
    "PhysGo/.physgo.lock",
    "PhysGo/.physgo-close-wal-*.json",
    "PhysGo/.physgo-renumber-*.json",
    "PhysGo/.physgo-purge-pending-*.json",
    "PhysGo/.physgo-archive-wal-*.json",
    "PhysGo/.physgo-init.lock",
    "PhysGo/.physgo-staging-*",
    "PhysGo/archived/.staging-*/",
    "PhysGo/archived/.wal-staging-*/",
    "PhysGo/archived/.quarantine-*/",
    "PhysGo/archived/.physgo-archive-head.json",
)
HIDDEN_IGNORE_PATTERNS = HIDDEN_RUNTIME_PATHS


class WalPendingError(RuntimeError):
    """Fail-closed pending WAL error with canonical ``E_WAL_PENDING`` code."""

    error_code = E_WAL_PENDING

    def __init__(self, message: str = "", *, kind: str = "",
                 wal_paths: list[str] | None = None,
                 corrupt: bool = False,
                 details: dict | None = None) -> None:
        super().__init__(message)
        self.kind = kind
        self.wal_paths = [str(p) for p in (wal_paths or [])]
        self.corrupt = bool(corrupt)
        self.details = {
            "kind": self.kind,
            "wal_paths": list(self.wal_paths),
            "corrupt": self.corrupt,
        }
        if details:
            for key, value in details.items():
                if key not in self.details:
                    self.details[key] = value

    def to_dict(self) -> dict:
        return {
            "error_code": self.error_code,
            "error": str(self),
            "kind": self.kind,
            "wal_paths": list(self.wal_paths),
            "corrupt": self.corrupt,
        }


class PhaseArchivedError(RuntimeError):
    """Fail-closed write to an archived phase / archived tree (internal stub)."""

    error_code = E_PHASE_ARCHIVED

    def __init__(self, message: str = "", *, path: str | None = None) -> None:
        super().__init__(message or "archived phase is read-only")
        self.path = path

    def to_dict(self) -> dict:
        return {"error_code": self.error_code, "error": str(self),
                "path": self.path}


class RecoverConflictError(RuntimeError):
    """Raised when WAL recovery detects external changes (fail-closed; no overwrite)."""

    error_code = E_RECOVER_CONFLICT

    def __init__(self, message: str = "recover_conflict", conflicts=None) -> None:
        super().__init__(message)
        self.conflicts = list(conflicts or [])

    def to_dict(self) -> dict:
        return {"error_code": self.error_code, "error": str(self),
                "conflicts": list(self.conflicts)}


@runtime_checkable
class ArchiveOwnerTx(Protocol):
    """Part 6 internal archive transaction capability (never public CLI/env)."""

    tx_kind: str
    tx_id: str
    plan_sha256: str
    base_log_seq: int
    base_log_head_sha256: str
    expected_event_type: str
    expected_anchor: dict

    def assert_holder(self, root, lock_token) -> None: ...

    def authorizes(self, root, target_path, new_bytes_sha256) -> bool: ...


# ─── internal active-close allowance (current close transaction only) ───────

_active_close_local = threading.local()
_active_phase_local = threading.local()


def _active_close_paths() -> set[str]:
    paths = getattr(_active_close_local, "paths", None)
    if paths is None:
        paths = set()
        _active_close_local.paths = paths
    return paths


@contextmanager
def _active_close_wal(path):
    """Internal context allowing the current close transaction's own close WAL."""
    key = _abspath(path)
    paths = _active_close_paths()
    paths.add(key)
    try:
        yield
    finally:
        paths.discard(key)


def _active_phase_paths() -> set[str]:
    paths = getattr(_active_phase_local, "paths", None)
    if paths is None:
        paths = set()
        _active_phase_local.paths = paths
    return paths


@contextmanager
def _active_phase_wal(path):
    """Internal context allowing the current phase transaction's own phase WAL."""
    key = _abspath(path)
    paths = _active_phase_paths()
    paths.add(key)
    try:
        yield
    finally:
        paths.discard(key)


def _abspath(path) -> str:
    return os.path.abspath(str(path))


def physgo_dir_for_path(path) -> Path | None:
    """Locate the enclosing ``PhysGo`` directory for an absolute/relative path.

    The un-collapsed absolute path is scanned for the innermost explicit
    ``PhysGo`` segment (honouring literal ``..``/``.``), and the lexically
    normalized path must remain inside that directory.  This keeps
    ``PhysGo/../outside/...`` from passing as if it were still under
    ``PhysGo`` even when an ancestor above the project root is itself named
    ``PhysGo`` (e.g. ``/outer/PhysGo/proj``): escaping the innermost
    ``PhysGo`` returns ``None`` instead of falling back to the outer one.
    A bare ancestor directory named ``PhysGo`` is not accepted as the project
    directory when the path carries no project ``PhysGo`` segment: the hit
    must either enter its ``phases/`` subtree or carry project skeleton
    markers (``state.json``/``PROJECT.md`` etc., as created by project_init).
    Symlinks are intentionally not resolved here; callers enforce resolved
    containment and reject symlinked ``PhysGo``.
    """
    raw = str(path)
    raw_abs = raw if os.path.isabs(raw) else os.path.join(os.getcwd(), raw)
    stack: list[str] = []
    innermost: Path | None = None
    for part in raw_abs.split(os.sep):
        if part in ("", "."):
            continue
        if part == "..":
            if stack:
                stack.pop()
            continue
        stack.append(part)
        if part == "PhysGo":
            innermost = Path(os.sep).joinpath(*stack)
    if innermost is None:
        return None
    normalized = Path(os.path.abspath(str(path)))
    try:
        rel = normalized.relative_to(innermost)
    except ValueError:
        return None
    # R6-M1: reject a path that only names an outer ancestor directory called
    # ``PhysGo`` (no project PhysGo segment in the path).  Accept the hit when
    # the path is inside that PhysGo's phases subtree or when the directory
    # carries real project markers.
    first_part = rel.parts[0] if rel.parts else ""
    marker_names = ("state.json", "PROJECT.md", "STATE.md",
                    "CONVENTIONS.md", "CONTEXT.md")
    if first_part != "phases" and not any(
            (innermost / name).is_file() for name in marker_names):
        return None
    return innermost


# ─── normalisation / scanning ───────────────────────────────────────────────


def normalize_physgo_dir(root_or_physgo_dir) -> Path:
    """Normalise a project root or a ``PhysGo`` directory to the PhysGo dir."""
    p = Path(root_or_physgo_dir)
    if p.name == "PhysGo":
        return p
    return p / "PhysGo"


def _glob_patterns(kind: str) -> tuple[str, ...]:
    if kind == "close":
        return (WAL_CLOSE_GLOB,)
    if kind == "phase":
        return tuple(WAL_PHASE_GLOBS)
    if kind == "archive":
        return (WAL_ARCHIVE_GLOB,)
    raise ValueError(f"unknown WAL kind: {kind!r}")


def _read_wal_doc(path: Path) -> tuple[dict | None, bool]:
    """Return ``(doc, corrupt)``; unreadable/empty/non-object JSON is corrupt."""
    try:
        if path.is_symlink() or not path.is_file():
            return None, True
        raw = path.read_text(encoding="utf-8")
        if not raw.strip():
            return None, True
        doc = json.loads(raw)
        if not isinstance(doc, dict) or not doc:
            return None, True
        return doc, False
    except (OSError, ValueError):
        return None, True


def _scan_pending_wal(root_or_physgo_dir, *,
                      kinds=WAL_KINDS) -> list[dict]:
    """Internal detailed scan: list of ``{path, corrupt, kind, doc}`` records."""
    physgo_dir = normalize_physgo_dir(root_or_physgo_dir)
    pending: list[dict] = []
    if not physgo_dir.is_dir():
        return pending
    for kind in kinds:
        if kind not in WAL_KINDS:
            raise ValueError(f"unknown WAL kind: {kind!r}")
        seen: set[str] = set()
        for pattern in _glob_patterns(kind):
            try:
                paths = sorted(physgo_dir.glob(pattern))
            except OSError:
                # undecidable scan -> fail-closed synthetic corrupt record
                pending.append({"path": str(physgo_dir / pattern),
                                "corrupt": True, "kind": kind, "doc": None})
                continue
            for p in paths:
                key = str(p)
                if key in seen:
                    continue
                seen.add(key)
                doc, corrupt = _read_wal_doc(p)
                pending.append({"path": key, "corrupt": corrupt,
                                "kind": kind, "doc": doc})
    return pending


_archive_auth_local = threading.local()


def _archive_auth_state():
    st = getattr(_archive_auth_local, "state", None)
    if st is None:
        st = []
        _archive_auth_local.state = st
    return st


@_contextlib.contextmanager
def archive_write_scope(target_path, new_bytes_sha256):
    """Bind target path + new-bytes sha256 for the current archive owner write."""
    st = _archive_auth_state()
    st.append((str(target_path), str(new_bytes_sha256)))
    try:
        yield
    finally:
        if st:
            st.pop()


def archive_wal_pending(root_or_physgo_dir) -> list[dict]:
    """Return pending archive WAL records as ``list[dict]``.

    Each record is ``{"path": str, "corrupt": bool, "kind": "archive"}``.
    Pure existence (corrupt/unreadable included) is pending; no Part 6 schema
    fields are required.
    """
    out: list[dict] = []
    for rec in _scan_pending_wal(root_or_physgo_dir, kinds=("archive",)):
        out.append({"path": rec["path"], "corrupt": bool(rec["corrupt"]),
                    "kind": "archive"})
    return out


# ─── archive owner tx identity check ────────────────────────────────────────


def _archive_tx_matches(doc: dict, tx: ArchiveOwnerTx) -> bool:
    identity = {
        "tx_kind": getattr(tx, "tx_kind", None),
        "tx_id": getattr(tx, "tx_id", None),
        "plan_sha256": getattr(tx, "plan_sha256", None),
        "base_log_seq": getattr(tx, "base_log_seq", None),
        "base_log_head_sha256": getattr(tx, "base_log_head_sha256", None),
        "expected_event_type": getattr(tx, "expected_event_type", None),
        "expected_anchor": getattr(tx, "expected_anchor", None),
    }
    matched_any = False
    for key, expected in identity.items():
        if key in doc:
            if doc[key] != expected:
                return False
            matched_any = True
    return matched_any


def _verify_archive_owner_tx(physgo_dir: Path, doc: dict,
                             tx: ArchiveOwnerTx | None, *,
                             target_path=None, new_bytes_sha256=None) -> bool:
    """Return True iff tx holds lock, matches WAL identity, AND authorizes the
    exact target path + new-bytes sha256 (verified before any write)."""
    if tx is None:
        return False
    from . import tx_lock

    root = physgo_dir.parent
    token = tx_lock.current_lock_token(root)
    try:
        tx.assert_holder(root, token)
    except Exception:
        return False
    if not _archive_tx_matches(doc, tx):
        return False
    if target_path is None or new_bytes_sha256 is None:
        return False
    try:
        return bool(tx.authorizes(root, target_path, new_bytes_sha256))
    except Exception:
        return False


def assert_no_pending_wal(root_or_physgo_dir, paths=None, *,
                          kinds=("close", "phase", "archive"),
                          allow_archive_tx: ArchiveOwnerTx | None = None,
                          target_path=None, new_bytes_sha256=None,
                          new_bytes=None) -> None:
    """Fail closed with ``WalPendingError(E_WAL_PENDING)`` on pending WAL.

    Any pending close/phase/archive WAL (present, corrupt or unreadable) blocks
    the write.  The only exceptions are a close WAL owned by the *current*
    internal close transaction and a non-corrupt archive WAL covered by a
    matching, held ``ArchiveOwnerTx`` (which still must pass ``authorizes`` for
    the actual target bytes in the caller's write scope).
    """
    if isinstance(kinds, str):
        kinds = (kinds,)
    physgo_dir = normalize_physgo_dir(root_or_physgo_dir)
    records = _scan_pending_wal(physgo_dir, kinds=tuple(kinds))
    if not records:
        return
    active_close = _active_close_paths()
    active_phase = _active_phase_paths()
    blocking: list[dict] = []
    for rec in records:
        kind = rec["kind"]
        if kind == "close" and not rec["corrupt"] \
                and _abspath(rec["path"]) in active_close:
            continue
        if kind == "phase" and not rec["corrupt"] \
                and _abspath(rec["path"]) in active_phase:
            continue
        if kind == "archive" and not rec["corrupt"] \
                and allow_archive_tx is not None:
            if new_bytes_sha256 is None and new_bytes is not None:
                import hashlib as _hl
                blob = new_bytes.encode("utf-8") if isinstance(new_bytes, str) else bytes(new_bytes)
                new_bytes_sha256 = _hl.sha256(blob).hexdigest()
            tpath = target_path
            hval = new_bytes_sha256
            if (tpath is None or hval is None) and _archive_auth_state():
                ctx_tp, ctx_h = _archive_auth_state()[-1]
                tpath = ctx_tp if tpath is None else tpath
                hval = ctx_h if hval is None else hval
            if tpath is None and isinstance(paths, (list, tuple)) and len(paths) == 1:
                tpath = str(paths[0])
            if tpath is not None and not Path(tpath).is_absolute():
                tpath = str((physgo_dir.parent / tpath).resolve())
            if _verify_archive_owner_tx(
                    physgo_dir, rec["doc"] or {}, allow_archive_tx,
                    target_path=tpath, new_bytes_sha256=hval):
                continue
        blocking.append(rec)
    if not blocking:
        return
    first = blocking[0]
    wal_paths = [str(r["path"]) for r in blocking]
    corrupt = any(r["corrupt"] for r in blocking)
    detail = "；".join(
        f"{r['kind']} WAL {'损坏/不可读' if r['corrupt'] else 'pending'}: {r['path']}"
        for r in blocking[:5])
    if len(blocking) > 5:
        detail += f" …共 {len(blocking)} 项"
    if allow_archive_tx is not None and any(
            r["kind"] == "archive" for r in blocking):
        detail += "（archive owner tx 校验未通过/不匹配）"
    raise WalPendingError(
        f"存在未收敛 WAL（E_WAL_PENDING，{first['kind']}）：{detail}",
        kind=first["kind"], wal_paths=wal_paths, corrupt=corrupt)


# ─── archived-phase write guard (internal Part1 stub; Part6 W3 later) ──────


def _load_json_dict(path: Path) -> dict | None:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else None
    except (OSError, ValueError):
        return None


def _relative_target_parts(physgo_dir: Path, target_path) -> tuple | None:
    target = Path(target_path)
    if not target.is_absolute():
        parts = target.parts
        if parts and parts[0] == "PhysGo":
            target = physgo_dir.parent / target
        else:
            target = physgo_dir / target
    abs_target = Path(os.path.abspath(str(target)))
    abs_physgo = Path(os.path.abspath(str(physgo_dir)))
    try:
        return abs_target.relative_to(abs_physgo).parts
    except ValueError:
        return None


def _archived_reason(physgo_dir: Path, rel_parts: tuple) -> str | None:
    if not rel_parts:
        return None
    if rel_parts[0] == "archived":
        return "PhysGo/archived/** is read-only"
    if len(rel_parts) >= 2 and rel_parts[0] == "phases":
        phase_name = rel_parts[1]
        if phase_name.startswith("."):
            return None
        phase_dir = physgo_dir / "phases" / phase_name
        meta = _load_json_dict(phase_dir / ".physgo-phase.json")
        if meta is not None:
            if meta.get("archived") is True or meta.get("archived") is not False \
                    and (meta.get("archived") or meta.get("archive_ref")):
                return f"phase {phase_name} is archived"
        status = _load_json_dict(phase_dir / ".physgo-status.json")
        if status is not None:
            archive = status.get("archive")
            if status.get("archived") is True or archive:
                return f"phase {phase_name} is archived"
    return None


def assert_phase_writable(root_or_physgo_dir, target_path) -> None:
    """Reject writes targeting an archived phase (``E_PHASE_ARCHIVED``)."""
    physgo_dir = normalize_physgo_dir(root_or_physgo_dir)
    rel_parts = _relative_target_parts(physgo_dir, target_path)
    if rel_parts is None:
        return
    reason = _archived_reason(physgo_dir, rel_parts)
    if reason is not None:
        raise PhaseArchivedError(
            f"E_PHASE_ARCHIVED：拒绝写入归档/只读目标 {target_path}（{reason}）",
            path=str(target_path))


# Keep frozen C00 surface signature visible while accepting optional auth-scope kwargs.
def _wal_public_signature():
    import inspect
    return inspect.Signature([
        inspect.Parameter("root_or_physgo_dir", inspect.Parameter.POSITIONAL_OR_KEYWORD),
        inspect.Parameter("paths", inspect.Parameter.POSITIONAL_OR_KEYWORD, default=None),
        inspect.Parameter("kinds", inspect.Parameter.KEYWORD_ONLY,
                          default=("close", "phase", "archive")),
        inspect.Parameter("allow_archive_tx", inspect.Parameter.KEYWORD_ONLY, default=None),
    ])


assert_no_pending_wal.__signature__ = _wal_public_signature()
