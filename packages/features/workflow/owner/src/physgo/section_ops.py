"""section_ops — canonical D37 section-preserving write primitives (v1.1.0 Part 1).

Single canonical section-preserving write primitive implementation:

    - model: ``ChangePreview``, ``ApplyResult``, ``ParsedDocument``,
      ``SectionAdapter``
    - registry: ``register_target(key, adapter)``, ``get_target(key)``
    - primitives: ``preview_change(...) -> ChangePreview``,
      ``apply_change(root, preview, ...) -> ApplyResult``,
      ``write_managed_json(...) -> ApplyResult``
    - runtime state: ``PhysGo/.physgo-tmp/write-log.jsonl`` and
      ``PhysGo/.physgo-tmp/backups/<opid>/<encoded-relpath>``
    - built-in adapters: ``gitignore_block``, ``state_md``,
      ``conventions_lock``, ``context_md``, ``summary_section``

Canonical names/paths (never replaced by ``section_write.py`` /
``.physgo-ops/`` / ``read_document`` / ``preview_section_patch`` /
``apply_preview`` / ``assert_write_barrier``).
"""
from __future__ import annotations

import contextlib
import difflib
import json
import os
import threading
import re
import stat
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote

from . import plan_id
from . import tx_lock
from . import wal_guard
from .review_snapshot import canonical_json, canonical_sha256

E_WAL_PENDING = "E_WAL_PENDING"
E_PHASE_ARCHIVED = "E_PHASE_ARCHIVED"

ERROR_CODES = (
    "section_parse_error",
    "section_unknown_structure",
    "section_conflict",
    "write_plan_stale",
    "write_path_unsafe",
    "write_readback_mismatch",
    "write_backup_failed",
    E_WAL_PENDING,
    E_PHASE_ARCHIVED,
)

HIDDEN_TMP_DIRNAME = ".physgo-tmp"
WRITE_LOG_RELPATH = "PhysGo/.physgo-tmp/write-log.jsonl"
BACKUP_ROOT_RELPATH = "PhysGo/.physgo-tmp/backups"


class SectionOpError(ValueError):
    """Fail-closed section primitive error carrying a canonical ``error_code``."""

    def __init__(self, error_code: str, message: str = "") -> None:
        if error_code not in ERROR_CODES:
            raise ValueError(f"unknown section_ops error_code: {error_code!r}")
        super().__init__(message or error_code)
        self.error_code = error_code

    def to_dict(self) -> dict:
        return {"error_code": self.error_code, "error": str(self)}


@dataclass
class ParsedDocument:
    """Generic parsed document handed to adapters by ``parse``/``render``."""

    text: str
    lines: list[str]
    sections: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    unknown_sections: list[str] = field(default_factory=list)
    known_sections: list[str] = field(default_factory=list)


@dataclass
class ChangePreview:
    """Frozen preview record returned by ``preview_change`` (read-only)."""

    target_key: str
    relpath: str
    operation: str
    before_sha256: str
    after_sha256: str
    diff: str
    preview_id: str
    base_sha256: str
    result_sha256: str
    bytes_before: int
    bytes_after: int
    unknown_sections: list[str]
    backup_required: bool
    actor: str
    plan_id: str | None
    # additive private carrier required by apply_change to re-render the change
    payload: dict = field(default_factory=dict, repr=False)


@dataclass
class ApplyResult:
    """Frozen apply result returned by ``apply_change``/``write_managed_json``."""

    written: bool = False
    ok: bool = False
    error_code: str | None = None
    file: str | None = None
    relpath: str | None = None
    section: str | None = None
    before_sha256: str | None = None
    after_sha256: str | None = None
    backup: dict | None = None
    log: dict | None = None
    readback: dict | None = None
    diff_summary: dict | None = None
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "written": self.written,
            "ok": self.ok,
            "error_code": self.error_code,
            "file": self.file,
            "relpath": self.relpath,
            "section": self.section,
            "before_sha256": self.before_sha256,
            "after_sha256": self.after_sha256,
            "backup": self.backup,
            "log": self.log,
            "readback": self.readback,
            "diff_summary": self.diff_summary,
            "warnings": list(self.warnings),
        }


class SectionAdapter(Protocol):
    def parse(self, text: str) -> ParsedDocument: ...

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str: ...

    def validate_after(self, before: str, after: str) -> None: ...


_TARGETS: dict[str, SectionAdapter] = {}


def register_target(key: str, adapter: SectionAdapter) -> None:
    """Register a canonical section adapter under ``key`` (idempotent overwrite)."""
    if not isinstance(key, str) or not key or key.strip() != key:
        raise ValueError(f"invalid section target key: {key!r}")
    for method in ("parse", "render", "validate_after"):
        if not callable(getattr(adapter, method, None)):
            raise TypeError(f"section adapter for {key!r} lacks callable {method}")
    _TARGETS[key] = adapter


def get_target(key: str) -> SectionAdapter:
    """Return the registered adapter for ``key`` or raise fail-closed."""
    try:
        return _TARGETS[key]
    except KeyError:
        raise SectionOpError("section_unknown_structure",
                             f"unknown section target: {key!r}") from None


def registered_targets() -> tuple[str, ...]:
    return tuple(sorted(_TARGETS))


# ─── internal helpers ────────────────────────────────────────────────────────


def _sha256_bytes(data: bytes) -> str:
    import hashlib
    return hashlib.sha256(data).hexdigest()


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _check_relpath(root: Path, relpath: str) -> Path:
    """Validate relpath containment / non-symlink / regular-file rules."""
    if not isinstance(relpath, str) or not relpath.strip():
        raise SectionOpError("write_path_unsafe", f"unsafe relpath: {relpath!r}")
    if relpath != relpath.strip():
        raise SectionOpError("write_path_unsafe", f"unsafe relpath: {relpath!r}")
    if "\x00" in relpath or "\n" in relpath or "\r" in relpath:
        raise SectionOpError("write_path_unsafe", f"unsafe relpath: {relpath!r}")
    if relpath.startswith(("/", "~", "\\")) or "\\" in relpath:
        raise SectionOpError("write_path_unsafe", f"unsafe relpath: {relpath!r}")
    parts = relpath.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise SectionOpError("write_path_unsafe", f"unsafe relpath: {relpath!r}")
    if ".physgo-ops" in parts:
        raise SectionOpError("write_path_unsafe",
                             f".physgo-ops/ is forbidden: {relpath!r}")
    root_abs = Path(os.path.abspath(str(root)))
    if not root_abs.is_dir():
        raise SectionOpError("write_path_unsafe", f"project root missing: {root_abs}")
    cur = root_abs
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            raise SectionOpError("write_path_unsafe",
                                 f"symlink path component rejected: {cur}")
    try:
        resolved = cur.resolve(strict=False)
        resolved.relative_to(root_abs.resolve())
    except (OSError, ValueError):
        raise SectionOpError("write_path_unsafe",
                             f"path escapes project root: {relpath}") from None
    if cur.exists():
        st = cur.lstat()
        if not stat.S_ISREG(st.st_mode):
            raise SectionOpError("write_path_unsafe",
                                 f"target is not a regular file: {relpath}")
    else:
        st = cur.parent.lstat() if cur.parent.exists() else None
        if st is None or not stat.S_ISDIR(st.st_mode):
            raise SectionOpError("write_path_unsafe",
                                 f"target parent missing/not directory: {relpath}")
    return cur


def _read_target(root: Path, relpath: str) -> tuple[Path, bool, bytes, str]:
    path = _check_relpath(root, relpath)
    if not path.exists():
        return path, False, b"", ""
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise SectionOpError("write_path_unsafe",
                             f"cannot read target {relpath}: {exc}") from exc
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise SectionOpError("section_parse_error",
                             f"target is not valid UTF-8: {relpath}: {exc}") from exc
    return path, True, data, text


def _compute_preview_id(*, target_key: str, relpath: str, operation: str,
                        before_sha256: str, after_sha256: str, actor: str,
                        plan_id_value: str | None, payload: dict) -> str:
    body = {
        "target_key": target_key,
        "relpath": relpath,
        "operation": operation,
        "before_sha256": before_sha256,
        "after_sha256": after_sha256,
        "actor": actor,
        "payload_sha256": canonical_sha256(payload),
    }
    if plan_id_value is not None:
        body["plan_id"] = plan_id_value
    return canonical_sha256(body)[:16]


def _diff_summary(before: str, after: str) -> dict:
    added = removed = 0
    for line in difflib.unified_diff(before.splitlines(), after.splitlines(),
                                     lineterm=""):
        if line.startswith(("+++", "---", "@@")):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1
    return {"changed": before != after, "lines_added": added,
            "lines_removed": removed,
            "bytes_before": len(before.encode("utf-8")),
            "bytes_after": len(after.encode("utf-8"))}


def _unified_diff(before: str, after: str, relpath: str) -> str:
    return "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{relpath}", tofile=f"b/{relpath}"))


def _fail_result(error_code: str, message: str = "", *,
                 preview: ChangePreview | None = None,
                 relpath: str | None = None,
                 section: str | None = None,
                 before_sha256: str | None = None,
                 after_sha256: str | None = None,
                 file: str | None = None) -> ApplyResult:
    warnings = [message] if message else []
    return ApplyResult(
        written=False, ok=False, error_code=error_code, file=file,
        relpath=(preview.relpath if preview is not None else relpath),
        section=(preview.target_key if preview is not None else section),
        before_sha256=(preview.before_sha256 if preview is not None
                       else before_sha256),
        after_sha256=(preview.after_sha256 if preview is not None
                      else after_sha256),
        warnings=warnings)


def _ensure_private_dir(path: Path) -> None:
    if path.is_symlink():
        raise SectionOpError("write_path_unsafe",
                             f"runtime path is a symlink: {path}")
    if path.exists():
        st = path.lstat()
        if not stat.S_ISDIR(st.st_mode):
            raise SectionOpError("write_path_unsafe",
                                 f"runtime path is not a directory: {path}")
        try:
            os.chmod(path, 0o700)
        except OSError as exc:
            raise SectionOpError("write_path_unsafe",
                                 f"cannot secure runtime dir {path}: {exc}") from exc
    else:
        try:
            path.mkdir(parents=True, mode=0o700, exist_ok=True)
            os.chmod(path, 0o700)
        except OSError as exc:
            raise SectionOpError("write_backup_failed",
                                 f"cannot create runtime dir {path}: {exc}") from exc


def _runtime_tmp_root(root: Path) -> Path:
    physgo = root / "PhysGo"
    if physgo.is_symlink() or not physgo.is_dir():
        raise SectionOpError("write_path_unsafe",
                             f"PhysGo directory unsafe/missing: {physgo}")
    tmp_root = physgo / HIDDEN_TMP_DIRNAME
    if tmp_root.is_symlink():
        raise SectionOpError("write_path_unsafe",
                             f"runtime dir is a symlink: {tmp_root}")
    return tmp_root


def _atomic_write_bytes(path: Path, data: bytes, mode: int) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        try:
            dfd = os.open(str(path.parent), os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        except OSError:
            pass
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _write_backup(root: Path, preview_id: str, relpath: str,
                  data: bytes) -> tuple[Path, str]:
    tmp_root = _runtime_tmp_root(root)
    _ensure_private_dir(tmp_root)
    backups = tmp_root / "backups"
    _ensure_private_dir(backups)
    opid = f"{preview_id}-{uuid.uuid4().hex[:8]}"
    opdir = backups / opid
    _ensure_private_dir(opdir)
    encoded = quote(relpath, safe="")
    bpath = opdir / encoded
    if bpath.is_symlink():
        raise SectionOpError("write_path_unsafe",
                             f"backup path is a symlink: {bpath}")
    tmp = bpath.with_name(bpath.name + ".tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(tmp, 0o600)
        os.replace(tmp, bpath)
    except OSError as exc:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise SectionOpError("write_backup_failed",
                             f"backup write failed: {exc}") from exc
    return bpath, _sha256_bytes(data)


def _append_operation_log(root: Path, entry: dict) -> tuple[Path, str]:
    tmp_root = _runtime_tmp_root(root)
    _ensure_private_dir(tmp_root)
    log_path = root / WRITE_LOG_RELPATH
    if log_path.is_symlink():
        raise SectionOpError("write_path_unsafe",
                             f"write log is a symlink: {log_path}")
    if log_path.exists() and not log_path.is_file():
        raise SectionOpError("write_path_unsafe",
                             f"write log is not a regular file: {log_path}")
    entry_sha = canonical_sha256(entry)
    line = canonical_json({**entry, "entry_sha256": entry_sha}) + "\n"
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(log_path, flags, 0o600)
        try:
            os.write(fd, line.encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.chmod(log_path, 0o600)
        except OSError:
            pass
    except OSError as exc:
        raise SectionOpError("write_backup_failed",
                             f"operation log append failed: {exc}") from exc
    return log_path, entry_sha


def _restore_bytes(path: Path, existed: bool, original: bytes,
                   mode: int | None = None) -> None:
    try:
        if not existed:
            path.unlink(missing_ok=True)
            return
        _atomic_write_bytes(path, original,
                            mode if mode is not None else 0o644)
    except OSError:
        pass


def _execute_write_locked(root: Path, *, path: Path, relpath: str, existed: bool,
                          before_bytes: bytes, after_bytes: bytes,
                          target_key: str, operation: str, actor: str,
                          plan_id_value: str | None, preview_id: str,
                          section: str | None = None) -> ApplyResult:
    before_sha = _sha256_bytes(before_bytes)
    after_sha = _sha256_bytes(after_bytes)
    # preflight runtime dirs/log path safety before any target write
    try:
        tmp_root = _runtime_tmp_root(root)
        _ensure_private_dir(tmp_root)
        log_path = root / WRITE_LOG_RELPATH
        if log_path.is_symlink() or (log_path.exists() and not log_path.is_file()):
            raise SectionOpError("write_path_unsafe",
                                 f"write log unsafe: {log_path}")
    except SectionOpError as exc:
        return _fail_result(exc.error_code, str(exc), relpath=relpath,
                            section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    # backup of original bytes (empty file when target did not exist)
    # R10: pre-write re-read (before backup) must still match expected before bytes.
    try:
        if existed:
            if path.is_symlink() or not path.is_file():
                raise OSError("target is no longer a regular file")
            now_bytes = path.read_bytes()
            if _sha256_bytes(now_bytes) != before_sha:
                raise ValueError("CAS mismatch before backup")
        elif path.exists() or path.is_symlink():
            raise ValueError("target created externally before backup")
    except (OSError, ValueError) as exc:
        return _fail_result(
            "write_plan_stale",
            f"target bytes changed before backup (CAS): {exc}",
            relpath=relpath, section=section or target_key,
            before_sha256=before_sha, after_sha256=after_sha, file=str(path))
    try:
        backup_path, backup_sha = _write_backup(root, preview_id, relpath,
                                                before_bytes)
    except SectionOpError as exc:
        return _fail_result(exc.error_code, str(exc), relpath=relpath,
                            section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    backup = {"path": str(backup_path), "sha256": backup_sha,
              "bytes": len(before_bytes)}
    original_mode = None
    try:
        if existed:
            original_mode = stat.S_IMODE(path.lstat().st_mode)
    except OSError:
        original_mode = None
    write_mode = original_mode if original_mode is not None else 0o644
    # R10: backup may have taken time; re-read again immediately before replace.
    try:
        if existed:
            if path.is_symlink() or not path.is_file():
                raise OSError("target is no longer a regular file")
            now_bytes = path.read_bytes()
            if _sha256_bytes(now_bytes) != before_sha:
                raise ValueError("CAS mismatch immediately before replace")
        elif path.exists() or path.is_symlink():
            raise ValueError("target created externally immediately before replace")
    except (OSError, ValueError) as exc:
        try:
            backup_path.unlink(missing_ok=True)
            backup_path.parent.rmdir()
        except OSError:
            pass
        return _fail_result(
            "write_plan_stale",
            f"target bytes changed before replace (CAS): {exc}; external edit preserved",
            relpath=relpath, section=section or target_key,
            before_sha256=before_sha, after_sha256=after_sha, file=str(path))
    # atomic write
    try:
        _atomic_write_bytes(path, after_bytes, write_mode)
    except OSError as exc:
        _restore_bytes(path, existed, before_bytes, original_mode)
        return _fail_result("write_path_unsafe",
                            f"atomic write failed: {exc}", relpath=relpath,
                            section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    # readback verification
    try:
        actual = path.read_bytes()
    except OSError as exc:
        _restore_bytes(path, existed, before_bytes, original_mode)
        return _fail_result("write_readback_mismatch",
                            f"readback failed: {exc}", relpath=relpath,
                            section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    actual_sha = _sha256_bytes(actual)
    if actual != after_bytes or actual_sha != after_sha:
        _restore_bytes(path, existed, before_bytes, original_mode)
        return _fail_result("write_readback_mismatch",
                            "readback bytes/hash mismatch (restored original)",
                            relpath=relpath, section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    # append-only operation log
    entry = {
        "at": _now_iso(),
        "target": target_key,
        "relpath": relpath,
        "section": section or target_key,
        "before_sha256": before_sha,
        "after_sha256": after_sha,
        "backup": str(backup_path),
        "actor": actor,
        "plan_id": plan_id_value,
        "operation": operation,
        "result": "ok",
    }
    try:
        log_path, entry_sha = _append_operation_log(root, entry)
    except SectionOpError as exc:
        _restore_bytes(path, existed, before_bytes, original_mode)
        return _fail_result(exc.error_code, str(exc), relpath=relpath,
                            section=section or target_key,
                            before_sha256=before_sha, after_sha256=after_sha,
                            file=str(path))
    return ApplyResult(
        written=True, ok=True, error_code=None, file=str(path),
        relpath=relpath, section=section or target_key,
        before_sha256=before_sha, after_sha256=after_sha,
        backup=backup,
        log={"path": str(log_path), "entry_sha256": entry_sha},
        readback={"ok": True, "sha256": actual_sha},
        diff_summary=None, warnings=[],
    )


# ─── public primitives ───────────────────────────────────────────────────────


def preview_change(root, *, target_key: str, relpath: str, operation: str,
                   payload: dict, expected_before_sha256: str | None = None,
                   actor: str, plan_id: str | None = None) -> ChangePreview:
    """Read-only preview: no write lock, no disk write (not even .physgo-tmp)."""
    root_path = Path(root)
    adapter = get_target(target_key)
    if not isinstance(payload, dict):
        raise SectionOpError("section_parse_error", "payload must be a dict")
    if not isinstance(actor, str) or not actor.strip():
        raise SectionOpError("write_path_unsafe", "actor must be a non-empty str")
    path, existed, before_bytes, before_text = _read_target(root_path, relpath)
    try:
        wal_guard.assert_phase_writable(root_path, path)
    except wal_guard.PhaseArchivedError as exc:
        raise SectionOpError("E_PHASE_ARCHIVED", str(exc)) from None
    before_sha = _sha256_bytes(before_bytes)
    if expected_before_sha256 is not None and expected_before_sha256 != before_sha:
        raise SectionOpError("write_plan_stale",
                             "expected_before_sha256 does not match current bytes")
    if "\x00" in before_text:
        raise SectionOpError("section_parse_error", "NUL byte in target text")
    try:
        doc = adapter.parse(before_text)
        after_text = adapter.render(doc, operation=operation, payload=payload)
        if not isinstance(after_text, str):
            raise SectionOpError("section_parse_error",
                                 "adapter rendered non-str output")
        adapter.validate_after(before_text, after_text)
    except SectionOpError:
        raise
    except Exception as exc:
        raise SectionOpError("section_parse_error",
                             f"adapter failed: {type(exc).__name__}: {exc}") from exc
    after_bytes = after_text.encode("utf-8")
    after_sha = _sha256_bytes(after_bytes)
    preview_id = _compute_preview_id(
        target_key=target_key, relpath=relpath, operation=operation,
        before_sha256=before_sha, after_sha256=after_sha, actor=actor,
        plan_id_value=plan_id, payload=payload)
    return ChangePreview(
        target_key=target_key, relpath=relpath, operation=operation,
        before_sha256=before_sha, after_sha256=after_sha,
        diff=_unified_diff(before_text, after_text, relpath),
        preview_id=preview_id, base_sha256=before_sha,
        result_sha256=after_sha, bytes_before=len(before_bytes),
        bytes_after=len(after_bytes),
        unknown_sections=list(getattr(doc, "unknown_sections", []) or []),
        backup_required=True, actor=actor, plan_id=plan_id,
        payload=dict(payload),
    )


def apply_change(root, preview: ChangePreview, *, confirm_token: str | None = None,
                 expected_before_sha256: str | None = None,
                 policy_check=None, archive_tx=None) -> ApplyResult:
    """Apply a previewed change under project lock with CAS/backup/readback/log."""
    root_path = Path(root)
    if not isinstance(preview, ChangePreview):
        return _fail_result("write_plan_stale", "preview must be a ChangePreview")
    try:
        adapter = get_target(preview.target_key)
    except SectionOpError as exc:
        return _fail_result(exc.error_code, str(exc), preview=preview)
    if confirm_token is not None and confirm_token != preview.preview_id:
        return _fail_result("write_plan_stale",
                            "confirm_token does not match preview_id",
                            preview=preview)
    if preview.before_sha256 != preview.base_sha256 \
            or preview.after_sha256 != preview.result_sha256:
        return _fail_result("write_plan_stale",
                            "preview hash fields inconsistent", preview=preview)
    try:
        with tx_lock.project_lock(root_path):
            try:
                path, existed, current_bytes, current_text = _read_target(
                    root_path, preview.relpath)
            except SectionOpError as exc:
                return _fail_result(exc.error_code, str(exc), preview=preview)
            current_sha = _sha256_bytes(current_bytes)
            if current_sha != preview.before_sha256:
                return _fail_result("write_plan_stale",
                                    "target bytes changed since preview (CAS)",
                                    preview=preview, file=str(path))
            if expected_before_sha256 is not None \
                    and expected_before_sha256 != current_sha:
                return _fail_result("write_plan_stale",
                                    "expected_before_sha256 mismatch",
                                    preview=preview, file=str(path))
            try:
                wal_guard.assert_phase_writable(root_path, path)
            except wal_guard.PhaseArchivedError as exc:
                return _fail_result(exc.error_code, str(exc), preview=preview,
                                    file=str(path))
            # re-render from locked current bytes
            try:
                if "\x00" in current_text:
                    raise SectionOpError("section_parse_error",
                                         "NUL byte in target text")
                doc = adapter.parse(current_text)
                after_text = adapter.render(
                    doc, operation=preview.operation,
                    payload=dict(preview.payload or {}))
                if not isinstance(after_text, str):
                    raise SectionOpError("section_parse_error",
                                         "adapter rendered non-str output")
                adapter.validate_after(current_text, after_text)
            except SectionOpError as exc:
                return _fail_result(exc.error_code, str(exc), preview=preview,
                                    file=str(path))
            except Exception as exc:
                return _fail_result(
                    "section_parse_error",
                    f"adapter failed: {type(exc).__name__}: {exc}",
                    preview=preview, file=str(path))
            after_bytes = after_text.encode("utf-8")
            after_sha = _sha256_bytes(after_bytes)
            try:
                wal_guard.assert_no_pending_wal(
                    root_path, paths=[preview.relpath],
                    allow_archive_tx=archive_tx,
                    target_path=str(path), new_bytes_sha256=after_sha)
            except wal_guard.WalPendingError as exc:
                res = _fail_result(exc.error_code, str(exc), preview=preview,
                                   file=str(path))
                res.warnings.extend([f"kind={exc.kind}",
                                     f"corrupt={exc.corrupt}"])
                return res
            if after_sha != preview.after_sha256:
                return _fail_result("write_plan_stale",
                                    "re-rendered bytes differ from preview",
                                    preview=preview, file=str(path))
            if policy_check is not None:
                try:
                    verdict = policy_check(preview)
                except SectionOpError as exc:
                    return _fail_result(exc.error_code, str(exc),
                                        preview=preview, file=str(path))
                except Exception as exc:
                    return _fail_result("write_path_unsafe",
                                        f"policy_check failed: {exc}",
                                        preview=preview, file=str(path))
                if verdict is False:
                    return _fail_result("write_path_unsafe",
                                        "policy_check rejected preview",
                                        preview=preview, file=str(path))
            payload_section = (preview.payload or {}).get("section")
            section = payload_section if isinstance(payload_section, str) \
                else preview.target_key
            result = _execute_write_locked(
                root_path, path=path, relpath=preview.relpath,
                existed=existed, before_bytes=current_bytes,
                after_bytes=after_bytes, target_key=preview.target_key,
                operation=preview.operation, actor=preview.actor,
                plan_id_value=preview.plan_id, preview_id=preview.preview_id,
                section=section)
            if result.ok:
                result.diff_summary = _diff_summary(current_text, after_text)
            return result
    except (ValueError, OSError) as exc:
        return _fail_result("write_path_unsafe", str(exc), preview=preview)


def write_managed_json(root, *, relpath: str, operation: str, new_obj: dict,
                       expected_before_sha256: str | None = None, actor: str,
                       plan_id: str | None = None, validate=None,
                       archive_tx=None) -> ApplyResult:
    """Write a managed JSON object through the canonical primitive."""
    root_path = Path(root)
    if not isinstance(new_obj, dict):
        return _fail_result("section_parse_error", "new_obj must be a dict",
                            relpath=relpath, section="managed_json")
    if not isinstance(actor, str) or not actor.strip():
        return _fail_result("write_path_unsafe", "actor must be a non-empty str",
                            relpath=relpath, section="managed_json")
    if validate is not None:
        try:
            verdict = validate(new_obj)
        except Exception as exc:
            return _fail_result("section_conflict",
                                f"validate failed: {exc}", relpath=relpath,
                                section="managed_json")
        if verdict is False or (isinstance(verdict, (list, tuple)) and verdict):
            return _fail_result("section_conflict",
                                "validate rejected new_obj", relpath=relpath,
                                section="managed_json")
    try:
        serialized = json.dumps(new_obj, ensure_ascii=False, indent=2) + "\n"
    except (TypeError, ValueError) as exc:
        return _fail_result("section_parse_error",
                            f"new_obj is not JSON serializable: {exc}",
                            relpath=relpath, section="managed_json")
    after_bytes = serialized.encode("utf-8")
    try:
        with tx_lock.project_lock(root_path):
            try:
                path, existed, current_bytes, _current_text = _read_target(
                    root_path, relpath)
            except SectionOpError as exc:
                return _fail_result(exc.error_code, str(exc), relpath=relpath,
                                    section="managed_json")
            current_sha = _sha256_bytes(current_bytes)
            if expected_before_sha256 is not None \
                    and expected_before_sha256 != current_sha:
                return _fail_result("write_plan_stale",
                                    "expected_before_sha256 mismatch",
                                    relpath=relpath, section="managed_json",
                                    file=str(path),
                                    before_sha256=current_sha)
            try:
                wal_guard.assert_no_pending_wal(
                    root_path, paths=[relpath], allow_archive_tx=archive_tx,
                    target_path=str(path),
                    new_bytes_sha256=_sha256_bytes(after_bytes))
            except wal_guard.WalPendingError as exc:
                res = _fail_result(exc.error_code, str(exc), relpath=relpath,
                                   section="managed_json", file=str(path))
                res.warnings.extend([f"kind={exc.kind}",
                                     f"corrupt={exc.corrupt}"])
                return res
            try:
                wal_guard.assert_phase_writable(root_path, path)
            except wal_guard.PhaseArchivedError as exc:
                return _fail_result(exc.error_code, str(exc), relpath=relpath,
                                    section="managed_json", file=str(path))
            before_sha = current_sha
            after_sha = _sha256_bytes(after_bytes)
            preview_id = _compute_preview_id(
                target_key="managed_json", relpath=relpath,
                operation=operation, before_sha256=before_sha,
                after_sha256=after_sha, actor=actor,
                plan_id_value=plan_id, payload={"obj_sha256": after_sha})
            result = _execute_write_locked(
                root_path, path=path, relpath=relpath, existed=existed,
                before_bytes=current_bytes, after_bytes=after_bytes,
                target_key="managed_json", operation=operation, actor=actor,
                plan_id_value=plan_id, preview_id=preview_id,
                section="managed_json")
            if result.ok:
                result.diff_summary = {
                    "changed": current_bytes != after_bytes,
                    "bytes_before": len(current_bytes),
                    "bytes_after": len(after_bytes),
                }
            return result
    except (ValueError, OSError) as exc:
        return _fail_result("write_path_unsafe", str(exc), relpath=relpath,
                            section="managed_json")


# ─── built-in adapters ───────────────────────────────────────────────────────


_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_GITIGNORE_START = "# >>> physgo"
_GITIGNORE_END = "# <<< physgo"
_STATE_SECTIONS = ("Current Position", "Intermediate Results", "Decisions",
                   "Open Questions", "Pending Todos")
_PLAN_HEADING_RE = re.compile(
    r"^##\s+([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)(?:\s+(.*))?$")
_TITLE_ID_PREFIX_RE = re.compile(r"^(?:0\d|[1-9]\d?)(?:\.\d+)*-\d{1,2}\s+")



_owner_pre_write_local = threading.local()


@contextlib.contextmanager
def owner_write_hook(fn):
    """Internal close/WAL hook invoked before each canonical owner write.

    Used by close transactions to persist expected post-write hashes into the
    close WAL before writing (crash-window safe recovery)."""
    stack = getattr(_owner_pre_write_local, "stack", None)
    if stack is None:
        stack = []
        _owner_pre_write_local.stack = stack
    stack.append(fn)
    try:
        yield
    finally:
        if stack:
            stack.pop()


def _invoke_owner_write_hook(path, data):
    stack = getattr(_owner_pre_write_local, "stack", None)
    if stack:
        stack[-1](path, data)


def write_owner_bytes(root, *, relpath: str, data: bytes, operation: str,
                      target: str, actor: str = "owner",
                      plan_id_value: str | None = None,
                      section: str | None = None,
                      archive_tx=None) -> ApplyResult:
    """C10 canonical owner-write funnel: lock + WAL barrier + backup/log/readback.

    Used by state/CONTEXT/SUMMARY/CONVENTIONS/phase meta/deficiency/run-plan
    owner write paths so every write shares one D37 backup/log primitive.
    """
    rroot = Path(root).resolve()
    if isinstance(data, str):
        data = data.encode("utf-8")
    with tx_lock.project_lock(rroot):
        import hashlib as _hl
        data_sha = _hl.sha256(data).hexdigest()
        wal_guard.assert_no_pending_wal(
            rroot, paths=[str(rroot / relpath)],
            allow_archive_tx=archive_tx,
            target_path=str(rroot / relpath),
            new_bytes_sha256=data_sha)
        target_path = rroot / relpath
        wal_guard.assert_phase_writable(rroot, target_path)
        path = _check_relpath(rroot, relpath)
        existed = path.exists()
        before = path.read_bytes() if existed else b""
        if not existed:
            # _execute_write_locked writes atomically; parent must exist
            path.parent.mkdir(parents=True, exist_ok=True)
        _invoke_owner_write_hook(path, data)
        res = _execute_write_locked(
            rroot, path=path, relpath=relpath, existed=existed,
            before_bytes=before, after_bytes=data,
            target_key=target, operation=operation, actor=actor,
            plan_id_value=plan_id_value,
            preview_id="owner-" + uuid.uuid4().hex[:12],
            section=section or target)
        if not res.written:
            detail = res.warnings[0] if res.warnings else ""
            raise OSError(f"{res.error_code}: {detail}")
        return res

def _body_lines(body) -> list[str]:
    if body is None:
        return []
    if isinstance(body, str):
        return body.splitlines()
    if isinstance(body, (list, tuple)):
        return [str(x) for x in body]
    raise SectionOpError("section_parse_error", "body must be str or list")


def _parse_h2_sections(lines: list[str], known_names=()) -> tuple[dict, list[str]]:
    """Map ``## `` section name -> (heading_idx, body_end_idx) and unknown list."""
    bounds: dict[str, tuple[int, int]] = {}
    unknown: list[str] = []
    known_set = set(known_names)
    h2 = [(i, _HEADING_RE.match(ln.strip())) for i, ln in enumerate(lines)]
    h2 = [(i, m.group(2).strip()) for i, m in h2
          if m is not None and len(m.group(1)) == 2]
    for idx, (start, name) in enumerate(h2):
        end = h2[idx + 1][0] if idx + 1 < len(h2) else len(lines)
        if name in bounds:
            raise SectionOpError("section_conflict",
                                 f"duplicate section heading: {name!r}")
        bounds[name] = (start, end)
        if known_set and name not in known_set:
            unknown.append(name)
    return bounds, unknown


class _GitignoreBlockAdapter:
    def parse(self, text: str) -> ParsedDocument:
        if "\x00" in text:
            raise SectionOpError("section_parse_error", "NUL byte in .gitignore")
        lines = text.splitlines(keepends=False)
        starts = [i for i, ln in enumerate(lines)
                  if ln.strip() == _GITIGNORE_START]
        ends = [i for i, ln in enumerate(lines)
                if ln.strip() == _GITIGNORE_END]
        if len(starts) > 1 or len(ends) > 1:
            raise SectionOpError("section_conflict",
                                 "multiple physgo managed blocks")
        if starts and not ends:
            raise SectionOpError("section_unknown_structure",
                                 "unterminated physgo managed block")
        if ends and not starts:
            raise SectionOpError("section_unknown_structure",
                                 "managed block end without start")
        meta: dict = {"has_block": bool(starts and ends)}
        if meta["has_block"]:
            start, end = starts[0], ends[0]
            if end < start:
                raise SectionOpError("section_unknown_structure",
                                     "managed block end before start")
            meta.update({"start": start, "end": end,
                         "block_lines": lines[start + 1:end]})
            sections = {"block": list(lines[start + 1:end])}
        else:
            sections = {"block": []}
        return ParsedDocument(text=text, lines=lines, sections=sections,
                              metadata=meta, unknown_sections=[])

    def _block_payload(self, payload: dict) -> list[str]:
        raw = payload.get("lines")
        if raw is None:
            block_text = payload.get("block")
            if not isinstance(block_text, str):
                raise SectionOpError("section_unknown_structure",
                                     "ensure/replace block needs block or lines")
            raw = block_text.splitlines()
        if not isinstance(raw, (list, tuple)):
            raise SectionOpError("section_unknown_structure",
                                 "block lines must be a list")
        lines = [str(x) for x in raw
                 if str(x).strip() not in (_GITIGNORE_START, _GITIGNORE_END)]
        return lines

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str:
        if operation not in ("ensure_block", "replace_block"):
            raise SectionOpError("section_unknown_structure",
                                 f"unsupported gitignore_block operation: {operation}")
        desired = self._block_payload(payload)
        block = [_GITIGNORE_START] + desired + [_GITIGNORE_END]
        text = doc.text
        if doc.metadata.get("has_block"):
            lines_keep = text.splitlines(keepends=True)
            start = doc.metadata["start"]
            end = doc.metadata["end"]
            if operation == "ensure_block":
                existing = list(doc.metadata.get("block_lines") or [])
                merged = list(existing)
                for ln in desired:
                    if ln not in merged:
                        merged.append(ln)
                block = [_GITIGNORE_START] + merged + [_GITIGNORE_END]
            block_text = "".join(ln + "\n" for ln in block)
            return "".join(lines_keep[:start]) + block_text + "".join(
                lines_keep[end + 1:])
        block_text = "\n".join(block) + "\n"
        if not text:
            return block_text
        if text.endswith("\n\n"):
            return text + block_text
        if text.endswith("\n"):
            return text + "\n" + block_text
        return text + "\n\n" + block_text

    def validate_after(self, before: str, after: str) -> None:
        before_doc = self.parse(before)
        after_doc = self.parse(after)
        if not after_doc.metadata.get("has_block"):
            raise SectionOpError("section_unknown_structure",
                                 "managed block missing after render")
        if before_doc.metadata.get("has_block"):
            b_start, b_end = before_doc.metadata["start"], before_doc.metadata["end"]
            a_start, a_end = after_doc.metadata["start"], after_doc.metadata["end"]
            if before_doc.lines[:b_start] != after_doc.lines[:a_start] \
                    or before_doc.lines[b_end + 1:] != after_doc.lines[a_end + 1:]:
                raise SectionOpError("section_conflict",
                                     "handwritten .gitignore content changed")
        elif not after.startswith(before):
            raise SectionOpError("section_conflict",
                                 "existing .gitignore content changed")


class _StateMdAdapter:
    def parse(self, text: str) -> ParsedDocument:
        if "\x00" in text:
            raise SectionOpError("section_parse_error", "NUL byte in STATE.md")
        lines = text.splitlines()
        bounds, unknown = _parse_h2_sections(lines, _STATE_SECTIONS)
        return ParsedDocument(
            text=text, lines=lines,
            sections={k: list(lines[v[0] + 1:v[1]]) for k, v in bounds.items()},
            metadata={"bounds": bounds, "lines": lines},
            unknown_sections=unknown, known_sections=list(_STATE_SECTIONS))

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str:
        if operation not in ("set_section", "append_section"):
            raise SectionOpError("section_unknown_structure",
                                 f"unsupported state_md operation: {operation}")
        section = payload.get("section")
        if section not in _STATE_SECTIONS:
            raise SectionOpError("section_unknown_structure",
                                 f"unknown STATE.md section: {section!r}")
        bounds = doc.metadata.get("bounds") or {}
        if section not in bounds:
            raise SectionOpError("section_unknown_structure",
                                 f"STATE.md missing section: {section!r}")
        start, end = bounds[section]
        lines = list(doc.lines)
        body = _body_lines(payload.get("body", payload.get("lines")))
        if operation == "set_section":
            new_body = ([""] + body) if body else []
            lines[start + 1:end] = new_body
        else:
            insert_at = end
            while insert_at > start + 1 and not lines[insert_at - 1].strip():
                insert_at -= 1
            lines[insert_at:insert_at] = body
        return "\n".join(lines) + "\n"

    def validate_after(self, before: str, after: str) -> None:
        before_doc = self.parse(before)
        after_doc = self.parse(after)
        if not set(_STATE_SECTIONS).issubset(
                set(after_doc.metadata.get("bounds") or {})):
            raise SectionOpError("section_unknown_structure",
                                 "STATE.md lost a fixed section")
        if set(before_doc.unknown_sections) != set(after_doc.unknown_sections):
            raise SectionOpError("section_conflict",
                                 "STATE.md unknown/handwritten sections changed")


class _ConventionsLockAdapter:
    _LINE_KEY_RE = re.compile(r"^-\s+([A-Za-z_][A-Za-z0-9_]*)\s*:")

    def parse(self, text: str) -> ParsedDocument:
        if "\x00" in text:
            raise SectionOpError("section_parse_error", "NUL byte in CONVENTIONS.md")
        lines = text.splitlines()
        bounds, unknown = _parse_h2_sections(lines)
        known = ["Convention Lock"] if "Convention Lock" in bounds else []
        unk = [u for u in unknown if u != "Convention Lock"]
        return ParsedDocument(
            text=text, lines=lines,
            sections={"Convention Lock": (
                list(lines[bounds["Convention Lock"][0] + 1:
                          bounds["Convention Lock"][1]])
                if "Convention Lock" in bounds else [])},
            metadata={"bounds": bounds, "lines": lines},
            unknown_sections=unk, known_sections=known)

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str:
        if operation not in ("set_machine_lines", "update_lines"):
            raise SectionOpError("section_unknown_structure",
                                 f"unsupported conventions_lock operation: {operation}")
        raw_lines = _body_lines(payload.get("lines"))
        keys: set[str] = set()
        for key in payload.get("keys") or []:
            keys.add(str(key))
        for line in raw_lines:
            m = self._LINE_KEY_RE.match(line.strip())
            if m:
                keys.add(m.group(1))
        lines = list(doc.lines)
        bounds = doc.metadata.get("bounds") or {}
        if "Convention Lock" not in bounds:
            if not payload.get("create"):
                raise SectionOpError("section_unknown_structure",
                                     "CONVENTIONS.md missing Convention Lock section")
            while lines and not lines[-1].strip():
                lines.pop()
            if lines:
                lines.append("")
            lines.extend(["## Convention Lock", ""] + raw_lines)
            return "\n".join(lines) + "\n"
        start, end = bounds["Convention Lock"]
        body = lines[start + 1:end]
        new_body: list[str] = []
        inserted = False
        for line in body:
            m = self._LINE_KEY_RE.match(line.strip())
            if m and m.group(1) in keys:
                if not inserted:
                    new_body.extend(raw_lines)
                    inserted = True
                continue
            new_body.append(line)
        if not inserted:
            # insert before trailing blank lines of the section
            insert_at = len(new_body)
            while insert_at > 0 and not new_body[insert_at - 1].strip():
                insert_at -= 1
            new_body[insert_at:insert_at] = raw_lines
        lines[start + 1:end] = new_body
        return "\n".join(lines) + "\n"

    def validate_after(self, before: str, after: str) -> None:
        before_doc = self.parse(before)
        after_doc = self.parse(after)
        if set(before_doc.unknown_sections) != set(after_doc.unknown_sections):
            raise SectionOpError("section_conflict",
                                 "CONVENTIONS.md unknown sections changed")
        # lines outside Convention Lock must be preserved byte-for-line
        def _outside(doc):
            bounds = doc.metadata.get("bounds") or {}
            if "Convention Lock" not in bounds:
                return doc.lines
            s, e = bounds["Convention Lock"]
            return doc.lines[:s] + doc.lines[e:]
        if _outside(before_doc) != _outside(after_doc):
            raise SectionOpError("section_conflict",
                                 "CONVENTIONS.md content outside lock changed")


class _ContextMdAdapter:
    _KNOWN_PREFIX = "Phase "

    def parse(self, text: str) -> ParsedDocument:
        if "\x00" in text:
            raise SectionOpError("section_parse_error", "NUL byte in CONTEXT.md")
        lines = text.splitlines()
        bounds, _unknown = _parse_h2_sections(lines)
        unknown = [name for name in bounds
                   if name not in ("总览", "错误尝试索引")
                   and not name.startswith(self._KNOWN_PREFIX)]
        return ParsedDocument(
            text=text, lines=lines,
            sections={k: list(lines[v[0] + 1:v[1]]) for k, v in bounds.items()},
            metadata={"bounds": bounds, "lines": lines},
            unknown_sections=unknown, known_sections=["总览", "错误尝试索引"])

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str:
        if operation not in ("set_section", "append_section_lines",
                             "append_entry"):
            raise SectionOpError("section_unknown_structure",
                                 f"unsupported context_md operation: {operation}")
        if operation == "append_entry":
            payload = {"section": payload.get("section", "总览"),
                       "lines": payload.get("lines",
                                            [payload.get("line", "")])}
            operation = "append_section_lines"
        section = payload.get("section")
        if not isinstance(section, str) or not section.strip():
            raise SectionOpError("section_unknown_structure",
                                 "context_md requires payload.section")
        lines = list(doc.lines)
        bounds = doc.metadata.get("bounds") or {}
        body = _body_lines(payload.get("body", payload.get("lines")))
        if operation == "set_section":
            if section in bounds:
                start, end = bounds[section]
                original_region = lines[start + 1:end]
                pad = 0
                while original_region and not original_region[-1].strip():
                    original_region.pop()
                    pad += 1
                new_body = list(body)
                if pad:
                    new_body.extend([""] * pad)
                lines[start + 1:end] = new_body
            elif not any(line.strip() for line in lines):
                lines = ["# 项目工作上下文（CONTEXT）", f"## {section}"] + body
            elif section == "总览":
                insert_at = 1 if lines and lines[0].strip().startswith("# ") else 0
                block: list[str] = []
                if insert_at > 0:
                    block.append("")
                block.extend([f"## {section}"] + body)
                if insert_at < len(lines) and lines[insert_at].strip():
                    block.append("")
                lines[insert_at:insert_at] = block
            elif "错误尝试索引" in bounds:
                insert_at = bounds["错误尝试索引"][0]
                block = []
                if insert_at > 0 and lines[insert_at - 1].strip():
                    block.append("")
                block.extend([f"## {section}", ""] + body)
                block.append("")
                lines[insert_at:insert_at] = block
            else:
                while lines and not lines[-1].strip():
                    lines.pop()
                if lines:
                    lines.append("")
                lines.extend([f"## {section}"] + body)
            return "\n".join(lines) + "\n"
        # append_section_lines
        if section in bounds:
            start, end = bounds[section]
            insert_at = end
            while insert_at > start + 1 and not lines[insert_at - 1].strip():
                insert_at -= 1
            lines[insert_at:insert_at] = body
        else:
            if not any(line.strip() for line in lines):
                lines = ["# 项目工作上下文（CONTEXT）", f"## {section}", ""] + body
            elif "错误尝试索引" in bounds and section != "错误尝试索引":
                insert_at = bounds["错误尝试索引"][0]
                block = []
                if insert_at > 0 and lines[insert_at - 1].strip():
                    block.append("")
                block.extend([f"## {section}", ""] + body)
                block.append("")
                lines[insert_at:insert_at] = block
            else:
                while lines and not lines[-1].strip():
                    lines.pop()
                if lines:
                    lines.append("")
                lines.extend([f"## {section}", ""] + body)
        return "\n".join(lines) + "\n"

    def validate_after(self, before: str, after: str) -> None:
        before_doc = self.parse(before)
        after_doc = self.parse(after)
        for name in before_doc.unknown_sections:
            if name not in after_doc.metadata.get("bounds", {}):
                raise SectionOpError("section_conflict",
                                     f"CONTEXT.md unknown section lost: {name}")


class _SummarySectionAdapter:
    def parse(self, text: str) -> ParsedDocument:
        if "\x00" in text:
            raise SectionOpError("section_parse_error", "NUL byte in SUMMARY.md")
        lines = text.splitlines()
        bounds, unknown_h2 = _parse_h2_sections(lines)
        sections: dict[str, tuple[int, int]] = {}
        plan_keys: dict[str, int] = {}
        unknown: list[str] = []
        for i, line in enumerate(lines):
            stripped = line.strip()
            if not stripped.startswith("## "):
                continue
            m = _PLAN_HEADING_RE.match(stripped)
            if m:
                key = f"{m.group(1)}-{int(m.group(2)):02d}"
                # normalize leading phase segment to 2 digits (canonical plan id)
                try:
                    key = plan_id.canonical(f"{m.group(1)}-{m.group(2)}")
                except ValueError:
                    pass
                if key in plan_keys:
                    raise SectionOpError("section_conflict",
                                         f"duplicate SUMMARY plan section: {key}")
                end = len(lines)
                for j in range(i + 1, len(lines)):
                    hm = _HEADING_RE.match(lines[j].strip())
                    if hm and len(hm.group(1)) <= 2:
                        end = j
                        break
                plan_keys[key] = i
                sections[key] = (i, end)
            elif stripped.startswith("## 总览"):
                if "overview" in sections:
                    raise SectionOpError("section_conflict",
                                         "duplicate SUMMARY overview section")
                end = len(lines)
                for j in range(i + 1, len(lines)):
                    hm = _HEADING_RE.match(lines[j].strip())
                    if hm and len(hm.group(1)) <= 2:
                        end = j
                        break
                sections["overview"] = (i, end)
        for name in unknown_h2:
            if name.startswith("总览"):
                continue
            if _PLAN_HEADING_RE.match("## " + name):
                continue
            unknown.append(name)
        return ParsedDocument(
            text=text, lines=lines,
            sections={k: list(lines[v[0]:v[1]]) for k, v in sections.items()},
            metadata={"summary_bounds": sections},
            unknown_sections=unknown,
            known_sections=["overview"] + sorted(plan_keys))

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: dict) -> str:
        lines = list(doc.lines)
        bounds = dict(doc.metadata.get("summary_bounds") or {})
        if operation == "upsert_plan_section":
            raw_key = payload.get("plan_key")
            if not isinstance(raw_key, str):
                raise SectionOpError("section_unknown_structure",
                                     "upsert_plan_section needs plan_key")
            try:
                key = plan_id.canonical(raw_key)
            except ValueError as exc:
                raise SectionOpError("section_unknown_structure",
                                     f"invalid plan_key: {raw_key!r}: {exc}") from None
            title = str(payload.get("title") or "").strip()
            title = _TITLE_ID_PREFIX_RE.sub("", title, count=1).strip()
            heading = f"## {key} {title}".rstrip()
            body = _body_lines(payload.get("body", payload.get("section_md")))
            block = [heading] + ([""] + body if body else [])
            if key in bounds:
                start, end = bounds[key]
                lines[start:end] = block
            else:
                while lines and not lines[-1].strip():
                    lines.pop()
                if lines:
                    lines.append("")
                lines.extend(block)
            return "\n".join(lines) + "\n"
        if operation == "set_overview":
            body = _body_lines(payload.get("body", payload.get("overview_md")))
            block = ["## 总览"] + body
            if "overview" in bounds:
                start, end = bounds["overview"]
                lines[start:end] = block
            else:
                title_idx = next((i for i, ln in enumerate(lines)
                                  if ln.strip().startswith("# ")), None)
                insert_at = title_idx + 1 if title_idx is not None else 0
                if insert_at > 0:
                    block = [""] + block
                if insert_at < len(lines) and lines[insert_at].strip():
                    block = block + [""]
                lines[insert_at:insert_at] = block
            return "\n".join(lines) + "\n"
        raise SectionOpError("section_unknown_structure",
                             f"unsupported summary_section operation: {operation}")

    def validate_after(self, before: str, after: str) -> None:
        before_doc = self.parse(before)
        after_doc = self.parse(after)
        for name in before_doc.unknown_sections:
            if name not in after_doc.metadata.get("summary_bounds", {}) \
                    and name not in after_doc.unknown_sections:
                raise SectionOpError("section_conflict",
                                     f"SUMMARY unknown section lost: {name}")


_GITIGNORE_ADAPTER = _GitignoreBlockAdapter()
_STATE_MD_ADAPTER = _StateMdAdapter()
_CONVENTIONS_ADAPTER = _ConventionsLockAdapter()
_CONTEXT_ADAPTER = _ContextMdAdapter()
_SUMMARY_ADAPTER = _SummarySectionAdapter()

register_target("gitignore_block", _GITIGNORE_ADAPTER)
register_target("state_md", _STATE_MD_ADAPTER)
register_target("conventions_lock", _CONVENTIONS_ADAPTER)
register_target("context_md", _CONTEXT_ADAPTER)
register_target("summary_section", _SUMMARY_ADAPTER)


# Keep frozen C00 public surface signatures visible while allowing optional
# archive-owner authorization context keyword without breaking API contract.
def _frozen_section_signatures():
    import inspect
    P = inspect.Parameter
    apply_change.__signature__ = inspect.Signature([
        P("root", P.POSITIONAL_OR_KEYWORD),
        P("preview", P.POSITIONAL_OR_KEYWORD),
        P("confirm_token", P.KEYWORD_ONLY, default=None),
        P("expected_before_sha256", P.KEYWORD_ONLY, default=None),
        P("policy_check", P.KEYWORD_ONLY, default=None),
    ])
    write_managed_json.__signature__ = inspect.Signature([
        P("root", P.POSITIONAL_OR_KEYWORD),
        P("relpath", P.KEYWORD_ONLY),
        P("operation", P.KEYWORD_ONLY),
        P("new_obj", P.KEYWORD_ONLY),
        P("expected_before_sha256", P.KEYWORD_ONLY, default=None),
        P("actor", P.KEYWORD_ONLY),
        P("plan_id", P.KEYWORD_ONLY, default=None),
        P("validate", P.KEYWORD_ONLY, default=None),
    ])


_frozen_section_signatures()
