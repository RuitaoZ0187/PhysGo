"""Part 2 (v1.1.0) minimal living-doc exact-diff editor.

This module is the single Part 2-owned business surface (B1-C0..C5, B2-C1):

- consumes the canonical Part 1 A5 classification interface
  ``doc_ops.classify_path(root, relpath) -> DocClassification`` and read-only
  ``docs_audit`` consumption;
- registers the ``living_doc`` Part 1 A4 ``SectionAdapter`` protocol
  (``parse(text) -> ParsedDocument``, ``render(doc, *, operation, payload)``,
  ``validate_after(before, after)``) and consumes the canonical
  ``section_ops.preview_change(...) -> ChangePreview`` /
  ``section_ops.apply_change(...) -> ApplyResult`` primitives;
- performs read-only WAL pre-checks and approval-bound apply/batch-selection
  orchestration through the canonical Part 1 A3/A4
  ``wal_guard.assert_no_pending_wal(...)``.

Canonical Part 1 modules are resolved lazily so importing this module does not
require them to be present in the Stage 1 tree; Stage 1 tests inject
canonical-signature stubs (``tests/lib/docs_edit_stubs.py``).  All actual writes,
backups, readback and after-hash logs are delegated to the canonical
``section_ops`` primitive; this module never writes files directly.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import stat
from pathlib import Path
from typing import Any, Mapping

SCHEMA_VERSION = 1
ACTOR = "part2-docs-edit"
TARGET_KEY = "living_doc"

# Part 1 A4 SectionAdapter protocol document payload (opaque to section_ops;
# Stage 1 concrete representation is a mapping holding parsed headings/text).
ParsedDocument = dict[str, Any]

# OD-02 frozen defaults (operation schema / limits).
OP_JSON_MAX_BYTES = 1_048_576
TEXT_FIELD_MAX_BYTES = 262_144
TARGET_FILE_MAX_BYTES = 4_194_304
FILE_FIELD_MAX_CHARS = 1024
SECTION_MAX_CHARS = 512

# Part 2 wrapper error codes (interface-freeze §6).
E_DOCS_PATH_UNSAFE = "E_DOCS_PATH_UNSAFE"
E_DOCS_CLASS_NOT_LIVING = "E_DOCS_CLASS_NOT_LIVING"
E_DOCS_SCHEMA_INVALID = "E_DOCS_SCHEMA_INVALID"
E_DOCS_OP_UNSUPPORTED = "E_DOCS_OP_UNSUPPORTED"
E_DOCS_SECTION_REQUIRED = "E_DOCS_SECTION_REQUIRED"
E_DOCS_SECTION_NOT_FOUND = "E_DOCS_SECTION_NOT_FOUND"
E_DOCS_SECTION_AMBIGUOUS = "E_DOCS_SECTION_AMBIGUOUS"
E_DOCS_OLD_TEXT_NOT_FOUND = "E_DOCS_OLD_TEXT_NOT_FOUND"
E_DOCS_OLD_TEXT_AMBIGUOUS = "E_DOCS_OLD_TEXT_AMBIGUOUS"
E_DOCS_NO_CHANGE = "E_DOCS_NO_CHANGE"
E_DOCS_CAS_CONFLICT = "E_DOCS_CAS_CONFLICT"
E_DOCS_PREVIEW_MISMATCH = "E_DOCS_PREVIEW_MISMATCH"
E_DOCS_APPROVAL_REQUIRED = "E_DOCS_APPROVAL_REQUIRED"
E_DOCS_BACKUP_FAILED = "E_DOCS_BACKUP_FAILED"
E_DOCS_ATOMIC_WRITE_FAILED = "E_DOCS_ATOMIC_WRITE_FAILED"
E_DOCS_READBACK_MISMATCH = "E_DOCS_READBACK_MISMATCH"
E_DOCS_LOG_FAILED = "E_DOCS_LOG_FAILED"
E_DOCS_UNKNOWN_ERROR = "E_DOCS_UNKNOWN_ERROR"
E_WAL_PENDING = "E_WAL_PENDING"  # canonical wal_guard.WalPendingError.error_code

ERROR_CODES = (
    E_DOCS_PATH_UNSAFE,
    E_DOCS_CLASS_NOT_LIVING,
    E_DOCS_SCHEMA_INVALID,
    E_DOCS_OP_UNSUPPORTED,
    E_DOCS_SECTION_REQUIRED,
    E_DOCS_SECTION_NOT_FOUND,
    E_DOCS_SECTION_AMBIGUOUS,
    E_DOCS_OLD_TEXT_NOT_FOUND,
    E_DOCS_OLD_TEXT_AMBIGUOUS,
    E_DOCS_NO_CHANGE,
    E_DOCS_CAS_CONFLICT,
    E_DOCS_PREVIEW_MISMATCH,
    E_DOCS_APPROVAL_REQUIRED,
    E_DOCS_BACKUP_FAILED,
    E_DOCS_ATOMIC_WRITE_FAILED,
    E_DOCS_READBACK_MISMATCH,
    E_DOCS_LOG_FAILED,
    E_DOCS_UNKNOWN_ERROR,
)

# Canonical 12-class enum (Part 1 A5 / docs-classification-contract.tsv).
CANONICAL_CLASSES = (
    "unsafe_path",
    "close_four",
    "phase_discussion_index",
    "raw",
    "governed",
    "owner_generated",
    "protected_state",
    "frozen",
    "working",
    "archive",
    "living_doc",
    "unknown",
)
LEGACY_CLASS_ALIASES = {"owner": "owner_generated", "generated": "owner_generated"}

CANONICAL_ERROR_MAP = {
    "section_parse_error": E_DOCS_SCHEMA_INVALID,
    "section_unknown_structure": E_DOCS_SCHEMA_INVALID,
    "section_conflict": E_DOCS_CAS_CONFLICT,
    "write_plan_stale": E_DOCS_CAS_CONFLICT,
    "write_path_unsafe": E_DOCS_PATH_UNSAFE,
    "write_backup_failed": E_DOCS_BACKUP_FAILED,
    "write_atomic_failed": E_DOCS_ATOMIC_WRITE_FAILED,
    "write_readback_mismatch": E_DOCS_READBACK_MISMATCH,
    "write_log_failed": E_DOCS_LOG_FAILED,
    E_WAL_PENDING: E_WAL_PENDING,
}

_SUBSET_FIELDS = (
    "path",
    "class",
    "role",
    "artifact_role",
    "scope_level",
    "owner",
    "editable_by_part2",
    "reasons",
    "route",
    "inbound_refs",
    "missing_refs",
    "sha256",
    "bytes",
    "lines",
)

_ROLE_BY_CLASS = {
    "unsafe_path": ("path", "unsafe_path"),
    "close_four": ("close_file", "close_four"),
    "phase_discussion_index": ("discussion_index", "phase_discussion_index"),
    "raw": ("raw_record", "raw"),
    "governed": ("governed_document", "governed"),
    "owner_generated": ("owner_ledger", "owner_generated"),
    "protected_state": ("protected_state", "protected_state"),
    "frozen": ("frozen_evidence", "frozen"),
    "working": ("working_file", "working"),
    "archive": ("archive_package", "archive"),
    "living_doc": ("living_doc", "living_doc"),
    "unknown": ("unknown", "unknown"),
}

# OD-01 default top-level living-doc whitelist exclusions.
_RESERVED_TOP_LEVEL_NAMES = {
    "CONTEXT.md",
    "STATE.md",
    "SERVERS.md",
    "OVERLEAF.md",
    "PROJECT.md",
    "ROADMAP.md",
    "CONVENTIONS.md",
    "DEFICIENCIES.md",
    "SERVER-ACTION.md",
    "SUMMARY.md",
    "PLAN.md",
    "BRIEF.md",
    "CODE-PLAN.md",
    "CONTRACT.md",
    "DISCUSSION.md",
}
_RESERVED_TOP_LEVEL_PATTERNS = (
    re.compile(r"(?i).*[-_]PLAN\.md$"),
    re.compile(r"(?i).*BRIEF.*\.md$"),
    re.compile(r"(?i).*CODE-PLAN.*\.md$"),
    re.compile(r"(?i).*SUMMARY.*\.md$"),
    re.compile(r"(?i).*DISCUSSION.*\.md$"),
    re.compile(r"(?i).*ASSESSMENT.*\.md$"),
    re.compile(r"(?i).*ACCEPTANCE.*\.md$"),
    re.compile(r"(?i).*REVIEW.*\.md$"),
    re.compile(r"^\..*"),
    re.compile(r"^~.*"),
    re.compile(r".*\.bak$"),
)

_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_ALLOWED_PHYSGO_META_NAMES = {".physgo-status.json", ".physgo-phase.json"}
_FENCE_OPEN_RE = re.compile(r"^( {0,3})(`{3,}|~{3,})(.*)$")
_ATX_RE = re.compile(r"^( {0,3})(#{1,6})[ \t]+(.*)$")
_ATX_CLOSE_RE = re.compile(r"[ \t]+#+[ \t]*$")


class DocsEditError(Exception):
    """Part 2 error carrying a canonical wrapper error_code and details."""

    def __init__(self, error_code: str, message: str = "", *, details: dict | None = None):
        self.error_code = error_code
        self.message = message or error_code
        self.details = dict(details or {})
        super().__init__(self.message)


def map_canonical_error(code: str | None) -> str:
    """Map a canonical Part 1 primitive error code to the Part 2 wrapper code."""
    if code == E_DOCS_UNKNOWN_ERROR:
        return E_DOCS_UNKNOWN_ERROR
    return CANONICAL_ERROR_MAP.get(code or "", E_DOCS_UNKNOWN_ERROR)


def _schema_error(reason: str, **extra: Any) -> DocsEditError:
    details = {"reason": reason}
    details.update(extra)
    return DocsEditError(E_DOCS_SCHEMA_INVALID, reason, details=details)


def _unsafe_error(reason: str, relpath: str | None = None) -> DocsEditError:
    details = {
        "class": "unsafe_path",
        "owner": None,
        "route": "report-only",
        "reasons": [reason],
        "artifact_role": "unsafe_path",
    }
    if relpath is not None:
        details["path"] = relpath
    return DocsEditError(E_DOCS_PATH_UNSAFE, reason, details=details)


def _scope_level(relpath: str) -> str:
    if relpath.startswith("PhysGo/phases/"):
        return "phase"
    if relpath.startswith("PhysGo/archived/") or "/archived/" in relpath:
        return "archive"
    if relpath.startswith("PhysGo/"):
        return "project"
    return "external"


def _classification_record(
    relpath: str,
    cls: str,
    *,
    owner: str | None = None,
    route: str = "report-only",
    reasons: list[str] | None = None,
    editable: bool = False,
    inbound_refs: list[str] | None = None,
    missing_refs: list[str] | None = None,
    raw_bytes: bytes | None = None,
) -> dict:
    if cls not in CANONICAL_CLASSES:
        cls = "unknown"
    role, artifact_role = _ROLE_BY_CLASS.get(cls, ("unknown", "unknown"))
    raw = raw_bytes or b""
    sha = hashlib.sha256(raw).hexdigest() if raw_bytes is not None else None
    lines = (raw.count(b"\n") + (1 if raw and not raw.endswith(b"\n") else 0)) if raw else 0
    return {
        "path": relpath,
        "class": cls,
        "role": role,
        "artifact_role": artifact_role,
        "scope_level": _scope_level(relpath),
        "owner": owner,
        "editable_by_part2": editable,
        "reasons": list(reasons or []),
        "route": route,
        "inbound_refs": list(inbound_refs or []),
        "missing_refs": list(missing_refs or []),
        "stale_triggers": [],
        "bytes": len(raw) if raw_bytes is not None else 0,
        "lines": lines if raw_bytes is not None else 0,
        "sha256": sha,
        "budget": {"max_bytes": TARGET_FILE_MAX_BYTES},
        "unknowns": [],
    }


def _normalize_classification(raw: Any, relpath: str) -> dict:
    if not isinstance(raw, Mapping):
        raise ValueError("classification must be a mapping")
    rec = dict(raw)
    reasons = list(rec.get("reasons") or [])
    raw_cls = rec.get("class")
    if raw_cls in LEGACY_CLASS_ALIASES:
        reasons.append(f"legacy_class_normalized:{raw_cls}->owner_generated")
        cls = LEGACY_CLASS_ALIASES[raw_cls]
    else:
        cls = raw_cls
    if not isinstance(cls, str) or cls not in CANONICAL_CLASSES:
        reasons.append(f"unlisted_classification_class:{raw_cls!r}")
        cls = "unknown"
    rec["class"] = cls
    rec.setdefault("path", relpath)
    rec.setdefault("role", _ROLE_BY_CLASS.get(cls, ("unknown", "unknown"))[0])
    rec.setdefault("artifact_role", _ROLE_BY_CLASS.get(cls, ("unknown", "unknown"))[1])
    rec.setdefault("scope_level", _scope_level(relpath))
    rec.setdefault("owner", None)
    rec["editable_by_part2"] = rec.get("editable_by_part2") is True
    rec["reasons"] = reasons
    rec.setdefault("route", "report-only")
    rec["inbound_refs"] = list(rec.get("inbound_refs") or [])
    rec["missing_refs"] = list(rec.get("missing_refs") or [])
    rec.setdefault("stale_triggers", [])
    rec.setdefault("bytes", None)
    rec.setdefault("lines", None)
    rec.setdefault("sha256", None)
    rec.setdefault("budget", {})
    rec.setdefault("unknowns", [])
    return rec


def _classification_subset(rec: Mapping) -> dict:
    return {field: rec.get(field) for field in _SUBSET_FIELDS}


def _detail_view(rec: Mapping) -> dict:
    return {
        "class": rec.get("class"),
        "owner": rec.get("owner"),
        "route": rec.get("route"),
        "reasons": list(rec.get("reasons") or []),
        "artifact_role": rec.get("artifact_role"),
    }


def _gate_payload(
    rec: dict,
    *,
    editable: bool,
    hard_denied: bool,
    error_code: str | None,
    details: dict,
) -> dict:
    return {
        "ok": error_code is None,
        "editable": editable,
        "hard_denied": hard_denied,
        "error_code": error_code,
        "classification": _classification_subset(rec),
        "details": details,
    }


def _target_path(root: Any, relpath: Any) -> tuple[Path, Path]:
    if not isinstance(relpath, str) or not relpath or relpath.strip() != relpath:
        raise _unsafe_error("unsafe_path:empty_or_whitespace", relpath if isinstance(relpath, str) else None)
    if "\x00" in relpath or "\n" in relpath or "\r" in relpath:
        raise _unsafe_error("unsafe_path:control_character", relpath)
    if relpath.startswith(("/", "~")) or _WIN_DRIVE_RE.match(relpath) or "\\" in relpath:
        raise _unsafe_error("unsafe_path:absolute_backslash_or_home", relpath)
    parts = relpath.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise _unsafe_error("unsafe_path:empty_dot_or_parent_component", relpath)
    if any(part.startswith(".physgo") and part not in _ALLOWED_PHYSGO_META_NAMES
           for part in parts):
        raise _unsafe_error("unsafe_path:hidden_runtime_path", relpath)
    try:
        root_res = Path(root).resolve(strict=True)
    except OSError:
        raise _unsafe_error("unsafe_path:project_root_unavailable", relpath)
    if not root_res.is_dir():
        raise _unsafe_error("unsafe_path:project_root_not_directory", relpath)
    cur = root_res
    for index, part in enumerate(parts):
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            raise _unsafe_error(f"unsafe_path:missing_component:{part}", relpath)
        except OSError:
            raise _unsafe_error(f"unsafe_path:stat_failed:{part}", relpath)
        if stat.S_ISLNK(st.st_mode):
            raise _unsafe_error(f"unsafe_path:symlink_component:{part}", relpath)
        if index < len(parts) - 1 and not stat.S_ISDIR(st.st_mode):
            raise _unsafe_error("unsafe_path:non_directory_component", relpath)
    st = os.lstat(cur)
    if not stat.S_ISREG(st.st_mode):
        raise _unsafe_error("unsafe_path:not_regular_file", relpath)
    try:
        target_res = cur.resolve(strict=True)
    except OSError:
        raise _unsafe_error("unsafe_path:resolve_failed", relpath)
    if root_res != target_res and root_res not in target_res.parents:
        raise _unsafe_error("unsafe_path:escapes_project_root", relpath)
    return root_res, target_res


def _read_target_text(target: Path, relpath: str) -> tuple[bytes, str]:
    """Shared OD-02 target precheck for preview and apply write entry.

    Enforces target file <=4 MiB, valid UTF-8, no NUL bytes, and read-only
    regular-file access before canonical preview/apply are called.
    """
    del relpath
    try:
        size = target.stat().st_size
    except OSError as exc:
        raise DocsEditError(
            E_DOCS_PATH_UNSAFE,
            f"target_stat_failed:{exc}",
            details={"reason": f"target_stat_failed:{exc}"},
        )
    if size > TARGET_FILE_MAX_BYTES:
        raise DocsEditError(
            E_DOCS_SCHEMA_INVALID,
            "target_file_too_large",
            details={
                "reason": "target_file_too_large",
                "bytes": size,
                "limit_bytes": TARGET_FILE_MAX_BYTES,
            },
        )
    try:
        raw_bytes = target.read_bytes()
    except OSError as exc:
        raise DocsEditError(
            E_DOCS_PATH_UNSAFE,
            f"target_read_failed:{exc}",
            details={"reason": f"target_read_failed:{exc}"},
        )
    if len(raw_bytes) > TARGET_FILE_MAX_BYTES:
        raise DocsEditError(
            E_DOCS_SCHEMA_INVALID,
            "target_file_too_large",
            details={
                "reason": "target_file_too_large",
                "bytes": len(raw_bytes),
                "limit_bytes": TARGET_FILE_MAX_BYTES,
            },
        )
    if b"\x00" in raw_bytes:
        raise DocsEditError(
            E_DOCS_SCHEMA_INVALID,
            "nul_byte_in_target",
            details={"reason": "nul_byte_in_target"},
        )
    try:
        before_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DocsEditError(
            E_DOCS_SCHEMA_INVALID,
            "target_not_utf8",
            details={"reason": "target_not_utf8", "detail": str(exc)},
        )
    return raw_bytes, before_text


def _is_reserved_top_level_name(name: str) -> bool:
    if name in _RESERVED_TOP_LEVEL_NAMES:
        return True
    return any(pattern.match(name) for pattern in _RESERVED_TOP_LEVEL_PATTERNS)


def _hard_deny_reasons(rec: Mapping, relpath: str) -> list[str]:
    reasons: list[str] = []
    if rec.get("class") != "living_doc":
        reasons.append(f"class_not_living:{rec.get('class')}")
    if rec.get("editable_by_part2") is not True:
        reasons.append("editable_by_part2_not_true")
    inbound = list(rec.get("inbound_refs") or [])
    missing = list(rec.get("missing_refs") or [])
    if inbound:
        reasons.append("inbound_refs:" + ",".join(sorted(str(x) for x in inbound)))
    if missing:
        reasons.append("missing_refs:" + ",".join(sorted(str(x) for x in missing)))
    parts = relpath.split("/")
    if len(parts) != 2 or parts[0] != "PhysGo" or not parts[1].endswith(".md"):
        reasons.append("whitelist_not_top_level_physgo_md")
    else:
        name = parts[1]
        if name.startswith((".", "~")):
            reasons.append("whitelist_hidden_name")
        if _is_reserved_top_level_name(name):
            reasons.append("whitelist_reserved_name")
    return reasons


def classify_for_edit(root: Any, relpath: str) -> dict:
    """Part 2 edit admission gate consuming canonical Part 1 A5 classify_path.

    Read-only.  Never normalizes shape beyond legacy owner/generated aliases;
    returns canonical classification subset plus an explicit admission verdict.
    """
    try:
        root_res, _target = _target_path(root, relpath)
    except DocsEditError as exc:
        rec = _classification_record(
            relpath if isinstance(relpath, str) else "",
            "unsafe_path",
            owner=None,
            route="report-only",
            reasons=list(exc.details.get("reasons") or [exc.message]),
            editable=False,
        )
        rec["reasons"] = list(dict.fromkeys([*rec["reasons"], exc.message]))
        return _gate_payload(
            rec,
            editable=False,
            hard_denied=True,
            error_code=E_DOCS_PATH_UNSAFE,
            details=_detail_view(rec),
        )
    try:
        from . import doc_ops
        classify = getattr(doc_ops, "classify_path", None)
        if not callable(classify):
            raise RuntimeError("canonical doc_ops.classify_path unavailable")
        raw = classify(str(root_res), relpath)
        rec = _normalize_classification(raw, relpath)
    except Exception as exc:  # noqa: BLE001 - fail-closed classification gate
        rec = _classification_record(
            relpath,
            "unknown",
            owner=None,
            route="report-only",
            reasons=[f"classification_unavailable:{type(exc).__name__}:{exc}"],
            editable=False,
        )
        return _gate_payload(
            rec,
            editable=False,
            hard_denied=True,
            error_code=E_DOCS_CLASS_NOT_LIVING,
            details=_detail_view(rec),
        )
    deny = _hard_deny_reasons(rec, relpath)
    if deny:
        rec = dict(rec)
        rec["reasons"] = list(dict.fromkeys([*rec.get("reasons", []), *deny]))
        return _gate_payload(
            rec,
            editable=False,
            hard_denied=True,
            error_code=E_DOCS_CLASS_NOT_LIVING,
            details=_detail_view(rec),
        )
    return _gate_payload(
        rec,
        editable=True,
        hard_denied=False,
        error_code=None,
        details=_detail_view(rec),
    )


def _validate_text_field(name: str, value: Any, *, min_chars: int = 0) -> str:
    if not isinstance(value, str):
        raise _schema_error(f"{name}_not_string")
    if "\x00" in value:
        raise _schema_error(f"nul_in_{name}")
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError:
        raise _schema_error(f"{name}_not_utf8")
    if len(encoded) > TEXT_FIELD_MAX_BYTES:
        raise _schema_error(f"{name}_too_large")
    if len(value) < min_chars:
        raise _schema_error(f"{name}_too_short")
    return value


def validate_operation(file: str, operation: Any) -> dict:
    """Validate one single-file exact-diff operation object (OD-02 schema).

    Returns ``{"file", "operation", "payload"}``; raises DocsEditError.
    """
    if not isinstance(file, str) or not file or file.strip() != file:
        raise _schema_error("file_field_invalid")
    if len(file) > FILE_FIELD_MAX_CHARS:
        raise _schema_error("file_field_too_long")
    if "\x00" in file or "\n" in file or "\r" in file or "\\" in file:
        raise _schema_error("file_field_control_or_backslash")
    if file.startswith(("/", "~")) or _WIN_DRIVE_RE.match(file):
        raise _schema_error("file_field_absolute")
    if not file.endswith(".md"):
        raise _schema_error("file_field_not_markdown")
    if any(part in ("", ".", "..") for part in file.split("/")):
        raise _schema_error("file_field_bad_component")
    if not isinstance(operation, Mapping):
        raise _schema_error("operation_document_must_be_object")
    op = dict(operation)
    try:
        serialized = json.dumps(op, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        op_bytes = serialized.encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError):
        raise _schema_error("operation_document_not_json_serializable")
    if len(op_bytes) > OP_JSON_MAX_BYTES:
        raise _schema_error("operation_document_too_large")
    allowed = {"schema_version", "file", "operation", "section", "old_text", "new_text", "text"}
    unknown = sorted(str(key) for key in op.keys() if key not in allowed)
    if unknown:
        raise _schema_error("unknown_field:" + ",".join(unknown), fields=unknown)
    for required in ("schema_version", "file", "operation"):
        if required not in op:
            raise _schema_error(f"missing_required_field:{required}")
    schema_version = op.get("schema_version")
    if isinstance(schema_version, bool) or schema_version != SCHEMA_VERSION:
        raise _schema_error("schema_version_unsupported", schema_version=schema_version)
    op_file = op.get("file")
    if not isinstance(op_file, str) or op_file != file:
        raise _schema_error("file_field_mismatch", file=op_file)
    raw_operation = op.get("operation")
    if not isinstance(raw_operation, str):
        raise _schema_error("operation_not_string")
    if raw_operation not in ("replace_text", "append_text"):
        raise DocsEditError(
            E_DOCS_OP_UNSUPPORTED,
            f"unsupported operation: {raw_operation}",
            details={"reason": "unsupported_operation", "operation": raw_operation},
        )
    section: str | None = None
    if "section" in op:
        raw_section = op.get("section")
        if raw_section is None:
            section = None
        elif (not isinstance(raw_section, str) or not raw_section or not raw_section.strip()
              or len(raw_section) > SECTION_MAX_CHARS or "\x00" in raw_section):
            raise _schema_error("section_invalid")
        else:
            section = raw_section
    if raw_operation == "replace_text":
        if "text" in op:
            raise _schema_error("unexpected_field_for_operation:text")
        for required in ("old_text", "new_text"):
            if required not in op:
                raise _schema_error(f"missing_required_field:{required}")
        old_text = _validate_text_field("old_text", op.get("old_text"), min_chars=1)
        new_text = _validate_text_field("new_text", op.get("new_text"))
        payload = {"section": section, "old_text": old_text, "new_text": new_text}
    else:
        for forbidden in ("old_text", "new_text"):
            if forbidden in op:
                raise _schema_error(f"unexpected_field_for_operation:{forbidden}")
        if "text" not in op:
            raise _schema_error("missing_required_field:text")
        text = _validate_text_field("text", op.get("text"), min_chars=1)
        payload = {"section": section, "text": text}
    return {"file": file, "operation": raw_operation, "payload": payload}


class LivingDocSectionAdapter:
    """Canonical ``section_ops`` SectionAdapter for target_key ``living_doc``.

    Implements exact-diff replace_text/append_text and byte-preserving render;
    only the target span is replaced/inserted, every other byte is untouched.
    """

    target_key = TARGET_KEY

    def parse(self, text: str) -> ParsedDocument:
        if not isinstance(text, str):
            raise _schema_error("target_not_text")
        if "\x00" in text:
            raise _schema_error("nul_byte_in_target")
        headings: list[dict] = []
        fence_char: str | None = None
        fence_len = 0
        offset = 0
        for raw_line in text.splitlines(keepends=True):
            line = raw_line
            if line.endswith("\n"):
                line = line[:-1]
            if line.endswith("\r"):
                line = line[:-1]
            if fence_char is not None:
                stripped = line.lstrip(" ")
                indent = len(line) - len(stripped)
                if indent <= 3 and stripped.startswith(fence_char * fence_len):
                    rest = stripped.lstrip(fence_char)
                    if rest.strip(" \t") == "":
                        fence_char = None
                        fence_len = 0
            else:
                open_match = _FENCE_OPEN_RE.match(line)
                if open_match:
                    fence_char = open_match.group(2)[0]
                    fence_len = len(open_match.group(2))
                else:
                    heading_match = _ATX_RE.match(line)
                    if heading_match:
                        heading_text = _ATX_CLOSE_RE.sub("", heading_match.group(3)).strip()
                        if heading_text:
                            headings.append(
                                {
                                    "level": len(heading_match.group(2)),
                                    "text": heading_text,
                                    "start": offset,
                                    "body_start": offset + len(raw_line),
                                }
                            )
            offset += len(raw_line)
        if fence_char is not None:
            raise DocsEditError(
                E_DOCS_SCHEMA_INVALID,
                "section_parse_error: unclosed code fence",
                details={"reason": "section_parse_error", "detail": "unclosed_code_fence"},
            )
        return {"text": text, "headings": headings}

    def _enclosing_heading(self, headings: list[dict], position: int) -> str | None:
        enclosing = None
        for heading in headings:
            if heading["start"] <= position:
                enclosing = heading["text"]
            else:
                break
        return enclosing

    def render(self, doc: ParsedDocument, *, operation: str,
               payload: Mapping[str, Any]) -> str:
        after_text, _meta = self._render_with_meta(
            doc, operation=operation, payload=payload)
        return after_text

    def operation_metadata(self, doc: ParsedDocument, *, operation: str,
                           payload: Mapping[str, Any]) -> dict:
        """Part 2 metadata helper (not part of the frozen SectionAdapter protocol)."""
        _after_text, meta = self._render_with_meta(
            doc, operation=operation, payload=payload)
        return meta

    def _render_with_meta(self, doc: ParsedDocument, *, operation: str,
                          payload: Mapping[str, Any]) -> tuple[str, dict]:
        if not isinstance(doc, Mapping):
            raise _schema_error("parsed_document_invalid")
        text = doc.get("text")
        headings = doc.get("headings")
        if not isinstance(text, str) or not isinstance(headings, list):
            raise _schema_error("parsed_document_invalid")
        if operation == "replace_text":
            old_text = payload.get("old_text")
            new_text = payload.get("new_text")
            if not isinstance(old_text, str) or not isinstance(new_text, str) or not old_text:
                raise _schema_error("replace_text_payload_invalid")
            count = text.count(old_text)
            if count == 0:
                raise DocsEditError(
                    E_DOCS_OLD_TEXT_NOT_FOUND,
                    "old_text not found",
                    details={"reason": "old_text_not_found"},
                )
            if count > 1:
                raise DocsEditError(
                    E_DOCS_OLD_TEXT_AMBIGUOUS,
                    f"old_text matched {count} times",
                    details={"reason": "old_text_ambiguous", "occurrences": count},
                )
            position = text.find(old_text)
            after = text[:position] + new_text + text[position + len(old_text):]
            if after == text:
                raise DocsEditError(
                    E_DOCS_NO_CHANGE,
                    "replace_text produces no change",
                    details={"reason": "no_change"},
                )
            derived_section = self._enclosing_heading(headings, position)
            hint = payload.get("section")
            if hint is not None and hint != derived_section:
                raise DocsEditError(
                    E_DOCS_SECTION_NOT_FOUND,
                    "replace_text section hint does not match enclosing heading",
                    details={
                        "reason": "section_hint_mismatch",
                        "section": hint,
                        "derived_section": derived_section,
                    },
                )
            touched = [derived_section] if derived_section is not None else []
            meta = {
                "section": derived_section,
                "sections_touched": touched,
                "unknown_sections": [],
            }
            return after, meta
        if operation == "append_text":
            new_text = payload.get("text")
            if not isinstance(new_text, str) or not new_text:
                raise _schema_error("append_text_payload_invalid")
            section = payload.get("section")
            if headings:
                if section is None:
                    raise DocsEditError(
                        E_DOCS_SECTION_REQUIRED,
                        "append_text requires section when target has headings",
                        details={"reason": "section_required"},
                    )
                matches = [heading for heading in headings if heading["text"] == section]
                if not matches:
                    raise DocsEditError(
                        E_DOCS_SECTION_NOT_FOUND,
                        f"section not found: {section}",
                        details={"reason": "section_not_found", "section": section},
                    )
                if len(matches) > 1:
                    raise DocsEditError(
                        E_DOCS_SECTION_AMBIGUOUS,
                        f"section matched {len(matches)} times: {section}",
                        details={"reason": "section_ambiguous", "section": section,
                                 "occurrences": len(matches)},
                    )
                target = matches[0]
                later = [
                    heading for heading in headings
                    if heading["start"] > target["start"] and heading["level"] <= target["level"]
                ]
                offset = later[0]["start"] if later else len(text)
                after = text[:offset] + new_text + text[offset:]
                meta = {
                    "section": target["text"],
                    "sections_touched": [target["text"]],
                    "unknown_sections": [],
                }
            else:
                if section is not None:
                    raise DocsEditError(
                        E_DOCS_SECTION_NOT_FOUND,
                        f"section not found in heading-less document: {section}",
                        details={"reason": "section_not_found", "section": section},
                    )
                after = text + new_text
                meta = {"section": None, "sections_touched": [], "unknown_sections": []}
            if after == text:
                raise DocsEditError(
                    E_DOCS_NO_CHANGE,
                    "append_text produces no change",
                    details={"reason": "no_change"},
                )
            return after, meta
        raise DocsEditError(
            E_DOCS_OP_UNSUPPORTED,
            f"unsupported operation: {operation}",
            details={"reason": "unsupported_operation", "operation": operation},
        )

    def validate_after(self, before: str, after: str) -> None:
        if not isinstance(after, str) or after == before:
            raise _schema_error("validate_after_no_change")
        # Protocol signature has no operation/payload; validate structural
        # after-state (parseable, no unclosed fence/NUL) here. Exact-diff
        # semantics are enforced by render() and the apply result hash check.
        self.parse(after)
        return None


_ADAPTER = LivingDocSectionAdapter()


def living_doc_adapter() -> LivingDocSectionAdapter:
    return _ADAPTER


def _load_section_ops():
    try:
        from . import section_ops
    except Exception as exc:  # noqa: BLE001 - canonical owner not available yet
        raise DocsEditError(
            E_DOCS_UNKNOWN_ERROR,
            f"canonical section_ops unavailable: {type(exc).__name__}: {exc}",
            details={"reason": "canonical_section_ops_unavailable"},
        )
    for name in ("preview_change", "apply_change", "write_managed_json", "register_target"):
        if not callable(getattr(section_ops, name, None)):
            raise DocsEditError(
                E_DOCS_UNKNOWN_ERROR,
                f"canonical section_ops.{name} unavailable",
                details={"reason": "canonical_section_ops_unavailable", "missing": name},
            )
    return section_ops


def _load_wal_guard():
    try:
        from . import wal_guard
    except Exception as exc:  # noqa: BLE001 - canonical owner not available yet
        raise DocsEditError(
            E_DOCS_UNKNOWN_ERROR,
            f"canonical wal_guard unavailable: {type(exc).__name__}: {exc}",
            details={"reason": "canonical_wal_guard_unavailable"},
        )
    for name in ("assert_no_pending_wal", "archive_wal_pending", "WalPendingError", "ArchiveOwnerTx"):
        if not hasattr(wal_guard, name):
            raise DocsEditError(
                E_DOCS_UNKNOWN_ERROR,
                f"canonical wal_guard.{name} unavailable",
                details={"reason": "canonical_wal_guard_unavailable", "missing": name},
            )
    return wal_guard


def register_living_doc_adapter(section_ops_module=None) -> None:
    """Register the Part 2 living_doc SectionAdapter with canonical section_ops."""
    mod = section_ops_module or _load_section_ops()
    mod.register_target(TARGET_KEY, living_doc_adapter())


def _get_field(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _base_candidate(file: str, classification: dict | None, route: str | None) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "ok": False,
        "error_code": None,
        "errors": [],
        "blocked": False,
        "editable": False,
        "classification": classification,
        "file": file,
        "section": None,
        "operation": None,
        "operation_document": None,
        "base_sha256": None,
        "result_sha256": None,
        "preview_id": None,
        "diff": None,
        "bytes_before": None,
        "bytes_after": None,
        "basis": None,
        "impact": None,
        "rollback_hint": None,
        "route": route,
        "unknown_sections": [],
        "sections_touched": [],
        "backup_required": True,
        "wal_pending": None,
        "details": None,
    }


def _error_candidate(
    file: str,
    classification: dict | None,
    route: str | None,
    error_code: str,
    *,
    details: dict | None = None,
    blocked: bool = False,
) -> dict:
    payload = _base_candidate(file, classification, route)
    payload["error_code"] = error_code
    payload["errors"] = [error_code]
    payload["blocked"] = blocked
    payload["editable"] = False
    payload["details"] = details or {}
    return payload


def _check_pending_wal(root_res: Path, file: str) -> DocsEditError | None:
    """Read-only canonical pending-WAL check; returns an error or None."""
    try:
        wal_guard = _load_wal_guard()
        wal_guard.assert_no_pending_wal(
            str(root_res),
            paths=[file],
            kinds=("close", "phase", "archive"),
            allow_archive_tx=None,
        )
    except DocsEditError as exc:
        return exc
    except Exception as exc:  # noqa: BLE001
        code = getattr(exc, "error_code", None)
        if code == E_WAL_PENDING:
            return exc
        return DocsEditError(
            E_DOCS_UNKNOWN_ERROR,
            f"canonical WAL check failed: {type(exc).__name__}: {exc}",
            details={"reason": "wal_check_failed"},
        )
    return None


def _rollback_hint() -> str:
    return (
        "Pre-write backup is created by canonical D37 section_ops under "
        "PhysGo/.physgo-tmp/backups/<operation_id>/... and retained until explicit user "
        "cleanup; restore original bytes only through an explicit user-approved action "
        "(no cross-file rollback, no automatic reversal of close-frozen references). "
        "Close four files, owner-generated/governed/frozen/protected targets, work/ "
        "and archived/** are rejected; if a close snapshot references the original "
        "bytes, re-review is required instead of silently rewriting history."
    )


def _operation_document(validated: Mapping[str, Any]) -> dict:
    """Build the replayable operation document from validated operation data."""
    document: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "file": validated["file"],
        "operation": validated["operation"],
    }
    payload = validated.get("payload") or {}
    section = payload.get("section")
    if section is not None:
        document["section"] = section
    if validated["operation"] == "replace_text":
        document["old_text"] = payload["old_text"]
        document["new_text"] = payload["new_text"]
    else:
        document["text"] = payload["text"]
    return document


def preview_candidate(root: Any, *, file: str, operation: Any) -> dict:
    """Read-only exact-diff preview bound to canonical ChangePreview.preview_id.

    Zero lock, zero write, zero backup/log/temp artifacts.  Returns a candidate
    payload (success or structured error).
    """
    gate = classify_for_edit(root, file)
    classification = gate.get("classification")
    route = (classification or {}).get("route")
    if gate.get("error_code"):
        return _error_candidate(
            file,
            classification,
            route,
            gate["error_code"],
            details=gate.get("details"),
        )
    try:
        root_res, target = _target_path(root, file)
    except DocsEditError as exc:
        return _error_candidate(
            file,
            classification,
            route,
            exc.error_code,
            details=exc.details,
        )
    try:
        validated = validate_operation(file, operation)
    except DocsEditError as exc:
        return _error_candidate(
            file,
            classification,
            route,
            exc.error_code,
            details=exc.details,
        )
    try:
        raw_bytes, before_text = _read_target_text(target, file)
    except DocsEditError as exc:
        return _error_candidate(
            file,
            classification,
            route,
            exc.error_code,
            details=exc.details,
        )
    try:
        section_ops = _load_section_ops()
        register_living_doc_adapter(section_ops)
        preview = section_ops.preview_change(
            str(root_res),
            target_key=TARGET_KEY,
            relpath=file,
            operation=validated["operation"],
            payload=validated["payload"],
            expected_before_sha256=None,
            actor=ACTOR,
            plan_id=None,
        )
    except DocsEditError as exc:
        return _error_candidate(
            file,
            classification,
            route,
            exc.error_code,
            details=exc.details,
        )
    except Exception as exc:  # noqa: BLE001 - map canonical primitive errors
        canonical_code = getattr(exc, "error_code", None)
        mapped = map_canonical_error(canonical_code) if canonical_code else E_DOCS_UNKNOWN_ERROR
        details = {
            "reason": str(exc) or type(exc).__name__,
            "canonical_error_code": canonical_code,
        }
        return _error_candidate(file, classification, route, mapped, details=details)
    preview_id = _get_field(preview, "preview_id")
    base_sha = _get_field(preview, "before_sha256", _get_field(preview, "base_sha256"))
    result_sha = _get_field(preview, "after_sha256", _get_field(preview, "result_sha256"))
    bytes_before = _get_field(preview, "bytes_before")
    bytes_after = _get_field(preview, "bytes_after")
    diff = _get_field(preview, "diff")
    expected_before_sha = hashlib.sha256(raw_bytes).hexdigest()
    if (not isinstance(preview_id, str) or not preview_id
            or base_sha != expected_before_sha
            or not isinstance(result_sha, str)
            or not isinstance(bytes_before, int)
            or type(bytes_after) is not int):
        return _error_candidate(
            file,
            classification,
            route,
            E_DOCS_UNKNOWN_ERROR,
            details={"reason": "canonical_preview_inconsistent",
                     "preview_id": preview_id,
                     "base_sha256": base_sha,
                     "expected_before_sha256": expected_before_sha},
        )
    try:
        adapter_doc = living_doc_adapter().parse(before_text)
        _after_text = living_doc_adapter().render(
            adapter_doc, operation=validated["operation"],
            payload=validated["payload"])
        meta = living_doc_adapter().operation_metadata(
            adapter_doc, operation=validated["operation"],
            payload=validated["payload"])
    except DocsEditError as exc:
        return _error_candidate(
            file,
            classification,
            route,
            exc.error_code,
            details=exc.details,
        )
    section = meta.get("section")
    sections_touched = list(meta.get("sections_touched") or [])
    unknown_sections = _get_field(preview, "unknown_sections")
    if unknown_sections is None:
        unknown_sections = list(meta.get("unknown_sections") or [])
    if bytes_before != len(raw_bytes):
        return _error_candidate(
            file,
            classification,
            route,
            E_DOCS_UNKNOWN_ERROR,
            details={"reason": "canonical_preview_bytes_mismatch"},
        )
    if bytes_after < 0:
        return _error_candidate(
            file,
            classification,
            route,
            E_DOCS_SCHEMA_INVALID,
            details={"reason": "result_bytes_after_invalid",
                     "bytes": bytes_after},
        )
    if bytes_after > TARGET_FILE_MAX_BYTES:
        return _error_candidate(
            file,
            classification,
            route,
            E_DOCS_SCHEMA_INVALID,
            details={"reason": "result_file_too_large", "bytes": bytes_after,
                     "limit_bytes": TARGET_FILE_MAX_BYTES},
        )
    candidate = _base_candidate(file, classification, route)
    candidate.update(
        {
            "ok": True,
            "editable": True,
            "operation": validated["operation"],
            "operation_document": _operation_document(validated),
            "section": section,
            "base_sha256": base_sha,
            "result_sha256": result_sha,
            "preview_id": preview_id,
            "diff": diff,
            "bytes_before": bytes_before,
            "bytes_after": bytes_after,
            "unknown_sections": list(unknown_sections),
            "sections_touched": sections_touched,
            "backup_required": bool(_get_field(preview, "backup_required", True)),
            "basis": {
                "classification": {
                    "class": classification.get("class"),
                    "owner": classification.get("owner"),
                    "route": classification.get("route"),
                    "reasons": list(classification.get("reasons") or []),
                },
                "operation": validated["operation"],
                "match": (
                    "unique_old_text"
                    if validated["operation"] == "replace_text"
                    else ("unique_section" if section is not None else "eof_append")
                ),
            },
            "impact": {
                "scope": "single_file",
                "files": [file],
                "section": section,
                "sections_touched": sections_touched,
                "bytes_before": bytes_before,
                "bytes_after": bytes_after,
                "bytes_delta": bytes_after - bytes_before,
                "close_or_owner_risk": (
                    "protected classes are rejected; close four files are never written; "
                    "re-review is required if a close snapshot references the original bytes"
                ),
            },
            "rollback_hint": _rollback_hint(),
        }
    )
    wal_error = _check_pending_wal(root_res, file)
    if wal_error is not None:
        if getattr(wal_error, "error_code", None) == E_WAL_PENDING:
            candidate["blocked"] = True
            candidate["ok"] = False
            candidate["editable"] = False
            candidate["error_code"] = E_WAL_PENDING
            candidate["errors"] = [E_WAL_PENDING]
            candidate["wal_pending"] = {
                "kind": getattr(wal_error, "kind", None),
                "wal_paths": list(getattr(wal_error, "wal_paths", []) or []),
                "corrupt": bool(getattr(wal_error, "corrupt", False)),
            }
        else:
            return _error_candidate(
                file,
                classification,
                route,
                E_DOCS_UNKNOWN_ERROR,
                details=wal_error.details or {"reason": wal_error.message},
                blocked=True,
            )
    return candidate


def impact_summary(candidate: Mapping[str, Any]) -> dict:
    """Return the deterministic impact/rollback summary for a candidate block.

    Purely derived from a preview candidate; zero write, no persistence.
    """
    impact = dict(candidate.get("impact") or {})
    impact.setdefault("scope", "single_file")
    impact.setdefault("files", [candidate.get("file")])
    impact.setdefault("section", candidate.get("section"))
    impact.setdefault("sections_touched", list(candidate.get("sections_touched") or []))
    impact.setdefault("bytes_before", candidate.get("bytes_before"))
    impact.setdefault("bytes_after", candidate.get("bytes_after"))
    before = impact.get("bytes_before")
    after = impact.get("bytes_after")
    if isinstance(before, int) and isinstance(after, int):
        impact.setdefault("bytes_delta", after - before)
    impact["backup_policy"] = (
        "pre-write backup under canonical D37 PhysGo/.physgo-tmp/backups/"
        "<operation_id>/...; backups/log are retained until explicit user cleanup "
        "(no automatic prune)"
    )
    impact["rollback"] = (
        "restore original bytes from the per-file pre-write backup with explicit "
        "user approval; no cross-file rollback and no automatic reversal of "
        "close-frozen references"
    )
    impact["close_or_owner_risk"] = (
        "close four files and owner-generated/governed/frozen/protected_state/archived "
        "targets are not editable; editing a file referenced by a close snapshot or "
        "evidence requires re-review (owner ledger updates use their own owner path)"
    )
    impact["confirmation"] = (
        "content edits require showing the diff and explicit user selection/confirmation"
    )
    return impact


_CANDIDATE_BLOCK_FIELDS = (
    "classification",
    "file",
    "section",
    "operation",
    "operation_document",
    "diff",
    "basis",
    "impact",
    "rollback_hint",
    "preview_id",
    "editable",
    "route",
)


def candidate_block(root: Any, *, file: str, operation: Any) -> dict:
    """Build a display candidate block bound to the read-only preview.

    Zero write / zero persistence; errors inherit the B1-C1/C2 gate and preview
    error codes.  Additional diagnostic keys are additive.
    """
    candidate = preview_candidate(root, file=file, operation=operation)
    impact = (
        impact_summary(candidate)
        if candidate.get("ok")
        else candidate.get("impact")
    )
    block = {
        "classification": candidate.get("classification"),
        "file": candidate.get("file", file),
        "section": candidate.get("section"),
        "operation": candidate.get("operation"),
        "operation_document": candidate.get("operation_document"),
        "diff": candidate.get("diff"),
        "basis": candidate.get("basis"),
        "impact": impact,
        "rollback_hint": candidate.get("rollback_hint"),
        "preview_id": candidate.get("preview_id"),
        "editable": bool(
            candidate.get("editable")
            and candidate.get("ok")
            and not candidate.get("blocked")
        ),
        "route": candidate.get("route"),
        "base_sha256": candidate.get("base_sha256"),
        "result_sha256": candidate.get("result_sha256"),
        "bytes_before": candidate.get("bytes_before"),
        "bytes_after": candidate.get("bytes_after"),
        "backup_required": candidate.get("backup_required", True),
        "blocked": bool(candidate.get("blocked")),
        "error_code": candidate.get("error_code"),
        "errors": list(candidate.get("errors") or []),
    }
    return block


def consume_audit(root: Any = None, *, audit: Any = None) -> dict:
    """Consume canonical docs_audit/DocClassification items read-only.

    Living-doc entries with an explicit Part 2 admission are listed as eligible
    candidates; protected/unknown/ambiguous entries are report-only and keep the
    canonical class/owner/route/artifact_role.  Never claims global absence of
    inbound references and never writes proposal/transaction state.
    """
    notes = [
        "docs audit consumption is read-only and point-in-time; it does not claim "
        "global absence of inbound references",
        "unknown/ambiguous/protected classes are report-only and never become candidates",
        "no proposal/receipt/transaction state is persisted by docs audit consumption",
    ]
    if audit is None:
        if root is None:
            return {
                "schema_version": SCHEMA_VERSION,
                "read_only": True,
                "ok": False,
                "error_code": E_DOCS_UNKNOWN_ERROR,
                "items": [],
                "living_candidates": [],
                "report_only": [],
                "summary": {"total": 0, "editable": 0, "report_only": 0, "by_class": {}},
                "unchecked": [],
                "notes": notes + ["audit input or project root is required"],
            }
        try:
            from . import doc_ops
            audit_fn = getattr(doc_ops, "docs_audit", None)
            if not callable(audit_fn):
                raise RuntimeError("canonical doc_ops.docs_audit unavailable")
            audit = audit_fn(str(root))
        except Exception as exc:  # noqa: BLE001 - report-only fail-closed
            return {
                "schema_version": SCHEMA_VERSION,
                "read_only": True,
                "ok": False,
                "error_code": E_DOCS_UNKNOWN_ERROR,
                "details": {"reason": f"docs_audit_unavailable:{type(exc).__name__}:{exc}"},
                "items": [],
                "living_candidates": [],
                "report_only": [],
                "summary": {"total": 0, "editable": 0, "report_only": 0, "by_class": {}},
                "unchecked": [],
                "notes": notes,
            }
    if isinstance(audit, Mapping):
        raw_items = audit.get("items") or []
        unchecked = list(audit.get("unchecked") or [])
    elif isinstance(audit, list):
        raw_items = audit
        unchecked = []
    else:
        return {
            "schema_version": SCHEMA_VERSION,
            "read_only": True,
            "ok": False,
            "error_code": E_DOCS_SCHEMA_INVALID,
            "details": {"reason": "audit_payload_invalid"},
            "items": [],
            "living_candidates": [],
            "report_only": [],
            "summary": {"total": 0, "editable": 0, "report_only": 0, "by_class": {}},
            "unchecked": [],
            "notes": notes,
        }
    summaries: list[dict] = []
    living_candidates: list[str] = []
    report_only: list[dict] = []
    by_class: dict[str, int] = {}
    for raw_item in raw_items:
        if not isinstance(raw_item, Mapping):
            continue
        relpath = raw_item.get("path")
        if not isinstance(relpath, str) or not relpath:
            continue
        try:
            rec = _normalize_classification(raw_item, relpath)
        except Exception as exc:  # noqa: BLE001
            rec = _classification_record(
                relpath, "unknown", owner=None, route="report-only",
                reasons=[f"classification_record_invalid:{type(exc).__name__}:{exc}"],
                editable=False,
            )
        deny = _hard_deny_reasons(rec, relpath)
        if deny:
            rec = dict(rec)
            rec["reasons"] = list(dict.fromkeys([*rec.get("reasons", []), *deny]))
        eligible = not deny and rec.get("class") == "living_doc" \
            and rec.get("editable_by_part2") is True
        summary_item = {
            "path": relpath,
            "file": relpath,
            "class": rec.get("class"),
            "owner": rec.get("owner"),
            "route": rec.get("route"),
            "artifact_role": rec.get("artifact_role"),
            "editable": eligible,
            "report_only": not eligible,
            "reasons": list(rec.get("reasons") or []),
        }
        summaries.append(summary_item)
        by_class[summary_item["class"]] = by_class.get(summary_item["class"], 0) + 1
        if eligible:
            living_candidates.append(relpath)
        else:
            report_only.append(summary_item)
    summaries.sort(key=lambda item: item["path"])
    living_candidates.sort()
    report_only.sort(key=lambda item: item["path"])
    return {
        "schema_version": SCHEMA_VERSION,
        "read_only": True,
        "ok": True,
        "error_code": None,
        "items": summaries,
        "living_candidates": living_candidates,
        "report_only": report_only,
        "summary": {
            "total": len(summaries),
            "editable": len(living_candidates),
            "report_only": len(report_only),
            "by_class": by_class,
        },
        "unchecked": unchecked,
        "notes": notes,
    }


def part2_policy_check(root: Any, relpath: str, preview: Any = None) -> None:
    """Lock-scoped Part 2 policy hook passed to canonical section_ops.apply_change.

    Re-runs the canonical classification admission gate inside the lock; raises
    DocsEditError on denial so no backup/temp/write happens.  Does not implement
    any write primitive or second classifier.
    """
    gate = classify_for_edit(root, relpath)
    if gate.get("error_code"):
        details = gate.get("details") or {}
        raise DocsEditError(gate["error_code"], "lock policy check denied", details=details)
    try:
        _root_res, target = _target_path(root, relpath)
        _read_target_text(target, relpath)
    except DocsEditError as exc:
        raise DocsEditError(
            exc.error_code,
            "lock policy check denied",
            details=exc.details,
        )
    if preview is not None:
        bytes_after = _get_field(preview, "bytes_after")
        if type(bytes_after) is not int or bytes_after < 0:
            raise DocsEditError(
                E_DOCS_SCHEMA_INVALID,
                "lock_result_bytes_after_invalid",
                details={
                    "reason": "result_bytes_after_invalid",
                    "bytes": bytes_after,
                },
            )
        if bytes_after > TARGET_FILE_MAX_BYTES:
            raise DocsEditError(
                E_DOCS_SCHEMA_INVALID,
                "lock_result_file_too_large",
                details={
                    "reason": "result_file_too_large",
                    "bytes": bytes_after,
                    "limit_bytes": TARGET_FILE_MAX_BYTES,
                },
            )
    return None


def _valid_user_quote(user_quote: Any) -> bool:
    return isinstance(user_quote, str) and bool(user_quote.strip())


def _valid_user_confirmed_at(user_confirmed_at: Any) -> bool:
    if not isinstance(user_confirmed_at, str):
        return False
    value = user_confirmed_at.strip()
    if not value or value != user_confirmed_at:
        return False
    if "T" not in value and " " not in value:
        return False
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return isinstance(parsed, datetime.datetime)


def _apply_base(file: str) -> dict:
    return {
        "written": False,
        "ok": False,
        "error_code": None,
        "errors": [],
        "file": file,
        "relpath": file,
        "section": None,
        "before_sha256": None,
        "after_sha256": None,
        "backup": None,
        "log": None,
        "readback": None,
        "diff_summary": None,
        "warnings": [],
        "details": None,
        "wal_pending": None,
    }


def _apply_failure(
    file: str,
    error_code: str,
    *,
    details: dict | None = None,
    canonical_error_code: str | None = None,
    wal_pending: dict | None = None,
    backup: Any = None,
    log: Any = None,
    readback: Any = None,
    selected: dict | None = None,
) -> dict:
    payload = _apply_base(file)
    if selected:
        payload.update(selected)
    payload["written"] = False
    payload["ok"] = False
    payload["error_code"] = error_code
    payload["errors"] = [error_code]
    payload["details"] = details or {}
    if canonical_error_code is not None:
        payload["canonical_error_code"] = canonical_error_code
    if wal_pending is not None:
        payload["wal_pending"] = wal_pending
    if backup is not None:
        payload["backup"] = backup
    if log is not None:
        payload["log"] = log
    if readback is not None:
        payload["readback"] = readback
    return payload


def _wal_pending_details(exc: Any) -> dict:
    return {
        "kind": getattr(exc, "kind", None),
        "wal_paths": list(getattr(exc, "wal_paths", []) or []),
        "corrupt": bool(getattr(exc, "corrupt", False)),
    }


def _apply_result_to_dict(file: str, result_obj: Any, *, source: str) -> dict:
    canonical_error = _get_field(result_obj, "error_code")
    written = bool(_get_field(result_obj, "written", False))
    ok = bool(_get_field(result_obj, "ok", False))
    backup = _get_field(result_obj, "backup")
    log = _get_field(result_obj, "log")
    readback = _get_field(result_obj, "readback")
    payload = _apply_base(file)
    payload.update(
        {
            "written": written,
            "ok": ok,
            "error_code": None if ok else (
                map_canonical_error(canonical_error)
                if canonical_error else E_DOCS_UNKNOWN_ERROR
            ),
            "errors": [] if ok else [
                map_canonical_error(canonical_error)
                if canonical_error else E_DOCS_UNKNOWN_ERROR
            ],
            "file": _get_field(result_obj, "file", file) or file,
            "relpath": _get_field(result_obj, "relpath", file) or file,
            "section": _get_field(result_obj, "section"),
            "before_sha256": _get_field(result_obj, "before_sha256"),
            "after_sha256": _get_field(result_obj, "after_sha256"),
            "backup": backup,
            "log": log,
            "readback": readback,
            "diff_summary": _get_field(result_obj, "diff_summary"),
            "warnings": list(_get_field(result_obj, "warnings", []) or []),
            "source": source,
        }
    )
    if canonical_error is not None:
        payload["canonical_error_code"] = canonical_error
    if not ok or not written:
        payload["ok"] = False
        payload["written"] = False
        if payload["error_code"] is None:
            payload["error_code"] = E_DOCS_UNKNOWN_ERROR
            payload["errors"] = [E_DOCS_UNKNOWN_ERROR]
        details: dict[str, Any] = {
            "reason": "canonical_apply_failed",
            "canonical_error_code": canonical_error,
        }
        if canonical_error == E_WAL_PENDING:
            pending = _extract_wal_pending(result_obj)
            if pending is not None:
                payload["wal_pending"] = pending
                details.update(pending)
            details["reason"] = "canonical_wal_pending"
        payload["details"] = details
        return payload
    if not isinstance(readback, dict) or readback.get("ok") is not True:
        return _apply_failure(
            file, E_DOCS_READBACK_MISMATCH,
            details={"reason": "canonical_readback_not_ok"},
            backup=backup, log=log, readback=readback,
        )
    if not isinstance(log, dict) or not log.get("path"):
        return _apply_failure(
            file, E_DOCS_LOG_FAILED,
            details={"reason": "canonical_log_missing"},
            backup=backup, log=log, readback=readback,
        )
    return payload


def _extract_wal_pending(result_obj: Any) -> dict | None:
    """Extract optional WAL details from a canonical ApplyResult-like object."""
    candidates: list[Any] = []
    for attr in ("wal_pending", "details"):
        value = getattr(result_obj, attr, None) if not isinstance(result_obj, Mapping) \
            else result_obj.get(attr)
        candidates.append(value)
    warnings = _get_field(result_obj, "warnings", []) or []
    if isinstance(warnings, list):
        candidates.extend(warnings)
    for value in candidates:
        if isinstance(value, Mapping) and any(
                key in value for key in ("kind", "wal_paths", "corrupt")):
            return {
                "kind": value.get("kind"),
                "wal_paths": list(value.get("wal_paths") or []),
                "corrupt": bool(value.get("corrupt", False)),
            }
    return None


def _validate_apply_success(
    file: str,
    payload: dict,
    *,
    preview_base: str | None,
    preview_after: str | None,
) -> dict:
    """Wrapper-side self-consistency validation of canonical ApplyResult metadata."""
    backup = payload.get("backup")
    if (not isinstance(backup, dict)
            or not isinstance(backup.get("path"), str)
            or not backup["path"].startswith("PhysGo/.physgo-tmp/backups/")
            or backup.get("sha256") != preview_base
            or not isinstance(backup.get("bytes"), int)):
        return _apply_failure(
            file, E_DOCS_BACKUP_FAILED,
            details={
                "reason": "backup_metadata_invalid",
                "backup": backup,
            },
            backup=backup, log=payload.get("log"),
            readback=payload.get("readback"),
        )
    log = payload.get("log")
    if (not isinstance(log, dict)
            or log.get("path") != "PhysGo/.physgo-tmp/write-log.jsonl"
            or not isinstance(log.get("entry_sha256"), str)
            or not log.get("entry_sha256")):
        return _apply_failure(
            file, E_DOCS_LOG_FAILED,
            details={
                "reason": "log_metadata_invalid",
                "log": log,
            },
            backup=backup, log=log, readback=payload.get("readback"),
        )
    if (payload.get("before_sha256") != preview_base
            or payload.get("after_sha256") != preview_after):
        return _apply_failure(
            file, E_DOCS_READBACK_MISMATCH,
            details={
                "reason": "result_hash_mismatch",
                "expected_before_sha256": preview_base,
                "expected_after_sha256": preview_after,
                "result_before_sha256": payload.get("before_sha256"),
                "result_after_sha256": payload.get("after_sha256"),
            },
            backup=backup, log=log, readback=payload.get("readback"),
        )
    readback = payload.get("readback")
    if (not isinstance(readback, dict)
            or readback.get("ok") is not True
            or readback.get("sha256") != preview_after):
        return _apply_failure(
            file, E_DOCS_READBACK_MISMATCH,
            details={
                "reason": "readback_sha256_mismatch",
                "expected_sha256": preview_after,
                "readback": readback,
            },
            backup=backup, log=log, readback=readback,
        )
    return payload


def apply(
    root: Any,
    *,
    file: str,
    operation: Any,
    expected_sha256: str,
    preview_id: str,
    user_quote: str,
    user_confirmed_at: str,
    source: str = "cli",
) -> dict:
    """Apply one confirmed exact-diff edit through canonical section_ops.apply_change.

    Part 2 only validates user approval, binds preview_id/expected hash, and
    delegates lock-scoped CAS/backup/atomic replace/readback/after-hash log/WAL
    barrier semantics to the canonical D37 primitive.  No second write path.
    """
    if source not in ("cli", "user", "save-work"):
        return _apply_failure(
            file, E_DOCS_SCHEMA_INVALID,
            details={"reason": "invalid_source", "source": source},
        )
    if not _valid_user_quote(user_quote):
        return _apply_failure(
            file, E_DOCS_APPROVAL_REQUIRED,
            details={"reason": "user_quote_required", "source": source},
        )
    if not _valid_user_confirmed_at(user_confirmed_at):
        return _apply_failure(
            file, E_DOCS_APPROVAL_REQUIRED,
            details={"reason": "user_confirmed_at_invalid", "source": source},
        )
    gate = classify_for_edit(root, file)
    if gate.get("error_code"):
        return _apply_failure(
            file,
            gate["error_code"],
            details=gate.get("details"),
        )
    try:
        validated = validate_operation(file, operation)
    except DocsEditError as exc:
        return _apply_failure(file, exc.error_code, details=exc.details)
    if not isinstance(expected_sha256, str) or not expected_sha256.strip():
        return _apply_failure(
            file, E_DOCS_CAS_CONFLICT,
            details={"reason": "expected_sha256_required"},
        )
    if not isinstance(preview_id, str) or not preview_id.strip():
        return _apply_failure(
            file, E_DOCS_PREVIEW_MISMATCH,
            details={"reason": "preview_id_required"},
        )
    try:
        root_res, target = _target_path(root, file)
    except DocsEditError as exc:
        return _apply_failure(file, exc.error_code, details=exc.details)
    try:
        wal_guard = _load_wal_guard()
        wal_guard.assert_no_pending_wal(
            str(root_res),
            paths=[file],
            kinds=("close", "phase", "archive"),
            allow_archive_tx=None,
        )
    except DocsEditError as exc:
        return _apply_failure(file, exc.error_code, details=exc.details)
    except Exception as exc:  # noqa: BLE001
        if getattr(exc, "error_code", None) == E_WAL_PENDING:
            pending = _wal_pending_details(exc)
            return _apply_failure(
                file, E_WAL_PENDING, details=pending, wal_pending=pending,
            )
        return _apply_failure(
            file, E_DOCS_UNKNOWN_ERROR,
            details={"reason": f"wal_check_failed:{type(exc).__name__}:{exc}"},
        )
    try:
        current_raw, _current_text = _read_target_text(target, file)
    except DocsEditError as exc:
        return _apply_failure(file, exc.error_code, details=exc.details)
    current_sha = hashlib.sha256(current_raw).hexdigest()
    if current_sha != expected_sha256:
        return _apply_failure(
            file, E_DOCS_CAS_CONFLICT,
            details={
                "reason": "expected_before_sha256_mismatch",
                "expected_sha256": expected_sha256,
                "actual_before_sha256": current_sha,
            },
        )
    try:
        section_ops = _load_section_ops()
        register_living_doc_adapter(section_ops)
        preview = section_ops.preview_change(
            str(root_res),
            target_key=TARGET_KEY,
            relpath=file,
            operation=validated["operation"],
            payload=validated["payload"],
            expected_before_sha256=None,
            actor=ACTOR,
            plan_id=None,
        )
    except DocsEditError as exc:
        return _apply_failure(file, exc.error_code, details=exc.details)
    except Exception as exc:  # noqa: BLE001
        canonical_code = getattr(exc, "error_code", None)
        if canonical_code == E_WAL_PENDING:
            pending = _wal_pending_details(exc)
            return _apply_failure(
                file, E_WAL_PENDING, details=pending, wal_pending=pending,
                canonical_error_code=canonical_code,
            )
        mapped = map_canonical_error(canonical_code) if canonical_code else E_DOCS_UNKNOWN_ERROR
        return _apply_failure(
            file, mapped,
            details={"reason": str(exc) or type(exc).__name__,
                     "canonical_error_code": canonical_code},
            canonical_error_code=canonical_code,
        )
    preview_base = _get_field(preview, "before_sha256", _get_field(preview, "base_sha256"))
    preview_after = _get_field(preview, "after_sha256", _get_field(preview, "result_sha256"))
    actual_preview_id = _get_field(preview, "preview_id")
    if preview_base != expected_sha256:
        return _apply_failure(
            file, E_DOCS_CAS_CONFLICT,
            details={
                "reason": "expected_before_sha256_mismatch",
                "expected_sha256": expected_sha256,
                "actual_before_sha256": preview_base,
            },
        )
    if actual_preview_id != preview_id:
        return _apply_failure(
            file, E_DOCS_PREVIEW_MISMATCH,
            details={
                "reason": "preview_id_mismatch",
                "requested_preview_id": preview_id,
                "actual_preview_id": actual_preview_id,
            },
        )
    preview_bytes_after = _get_field(preview, "bytes_after")
    if type(preview_bytes_after) is not int or preview_bytes_after < 0:
        return _apply_failure(
            file, E_DOCS_SCHEMA_INVALID,
            details={
                "reason": "result_bytes_after_invalid",
                "bytes": preview_bytes_after,
            },
        )
    if preview_bytes_after > TARGET_FILE_MAX_BYTES:
        return _apply_failure(
            file, E_DOCS_SCHEMA_INVALID,
            details={
                "reason": "result_file_too_large",
                "bytes": preview_bytes_after,
                "limit_bytes": TARGET_FILE_MAX_BYTES,
            },
        )
    try:
        result_obj = section_ops.apply_change(
            str(root_res),
            preview,
            confirm_token=preview_id,
            expected_before_sha256=expected_sha256,
            policy_check=part2_policy_check,
        )
    except DocsEditError as exc:
        return _apply_failure(
            file, exc.error_code,
            details=exc.details,
            selected={"before_sha256": preview_base, "after_sha256": preview_after},
        )
    except Exception as exc:  # noqa: BLE001
        canonical_code = getattr(exc, "error_code", None)
        if canonical_code == E_WAL_PENDING:
            pending = _wal_pending_details(exc)
            return _apply_failure(
                file, E_WAL_PENDING, details=pending, wal_pending=pending,
                canonical_error_code=canonical_code,
                selected={"before_sha256": preview_base, "after_sha256": preview_after},
            )
        mapped = map_canonical_error(canonical_code) if canonical_code else E_DOCS_UNKNOWN_ERROR
        return _apply_failure(
            file, mapped,
            details={"reason": str(exc) or type(exc).__name__,
                     "canonical_error_code": canonical_code},
            canonical_error_code=canonical_code,
            selected={"before_sha256": preview_base, "after_sha256": preview_after},
        )
    payload = _apply_result_to_dict(file, result_obj, source=source)
    payload.setdefault("before_sha256", preview_base)
    payload.setdefault("after_sha256", preview_after)
    if payload.get("ok") and payload.get("written"):
        return _validate_apply_success(
            file, payload, preview_base=preview_base, preview_after=preview_after)
    return payload


def _candidate_identity(candidate: Mapping[str, Any], index: int) -> str:
    for key in ("id", "candidate_id", "preview_id", "file"):
        value = candidate.get(key)
        if value is not None and str(value):
            return str(value)
    return f"candidate-{index}"


def _candidate_identities(candidate: Mapping[str, Any] | None,
                          index: int) -> list[str]:
    if candidate is None:
        return [f"candidate-{index}"]
    identities = []
    for key in ("id", "candidate_id", "preview_id", "file"):
        value = candidate.get(key)
        if value is not None and str(value) and str(value) not in identities:
            identities.append(str(value))
    return identities or [f"candidate-{index}"]


def _candidate_operation_document(candidate: Mapping[str, Any]) -> Any:
    """Accept unified candidate output and legacy fixture shape.

    Preferred key is ``operation_document`` (full exact-diff operation object
    emitted by preview_candidate/candidate_block).  A legacy Mapping under
    ``operation`` is also accepted; a display operation string alone is not a
    valid operation document and is rejected by apply().
    """
    document = candidate.get("operation_document")
    if document is not None:
        return document
    legacy = candidate.get("operation")
    if isinstance(legacy, Mapping):
        return legacy
    return document


def _batch_result_entry(
    candidate: Mapping[str, Any],
    cid: str,
    status: str,
    *,
    error_code: str | None = None,
    apply_result: Mapping[str, Any] | None = None,
    details: dict | None = None,
) -> dict:
    entry = {
        "id": cid,
        "file": candidate.get("file"),
        "status": status,
        "preview_id": candidate.get("preview_id"),
        "expected_sha256": candidate.get("expected_sha256", candidate.get("base_sha256")),
        "error_code": error_code,
        "written": False,
        "ok": False,
        "backup": None,
        "after_sha256": None,
        "log": None,
        "readback": None,
        "details": details,
    }
    if apply_result is not None:
        entry.update({
            "error_code": apply_result.get("error_code"),
            "written": bool(apply_result.get("written", False)),
            "ok": bool(apply_result.get("ok", False)),
            "backup": apply_result.get("backup"),
            "after_sha256": apply_result.get("after_sha256"),
            "log": apply_result.get("log"),
            "readback": apply_result.get("readback"),
            "details": apply_result.get("details"),
        })
        if apply_result.get("canonical_error_code") is not None:
            entry["canonical_error_code"] = apply_result.get("canonical_error_code")
    return entry


def apply_selected(
    root: Any,
    *,
    candidates: Any,
    selected_ids: Any,
    user_quote: str,
    user_confirmed_at: str,
    source: str = "save-work",
) -> dict:
    """Apply only user-selected candidate edits independently (B2-C1).

    Deterministic candidate order, no cross-file transaction/proposal/receipt
    state, no automatic rollback/retry, and global pending-WAL blocks the
    remaining selected items with zero writes.  Unselected items are skipped
    with zero calls/zero writes.
    """
    candidate_list = list(candidates) if candidates is not None else []
    selected = {str(item) for item in (selected_ids or [])}
    indexed = []
    all_identities: set[str] = set()
    for index, candidate in enumerate(candidate_list):
        if not isinstance(candidate, Mapping):
            identities = [f"candidate-{index}"]
            indexed.append((index, None, identities[0], False, identities))
            all_identities.update(identities)
            continue
        identities = _candidate_identities(candidate, index)
        primary = _candidate_identity(candidate, index)
        is_selected = any(identity in selected for identity in identities)
        indexed.append((index, candidate, primary, is_selected, identities))
        all_identities.update(identities)
    unknown_selected = sorted(selected - all_identities)
    selected_count = sum(1 for item in indexed if item[3])

    def _response(results: list[dict], applied: int, failed: int,
                  skipped: int, blocked: int) -> dict:
        completed = failed == 0
        partial = applied > 0 and failed > 0
        return {
            "schema_version": SCHEMA_VERSION,
            "results": results,
            "applied": applied,
            "failed": failed,
            "skipped": skipped,
            "blocked": blocked,
            "partial": partial,
            "completed": completed,
            "status": (
                "completed" if completed
                else ("partial" if applied > 0 else "failed")
            ),
            "source": source,
        }

    # Invalid confirmation blocks all selected items with zero apply calls/writes.
    approval_error = None
    if source not in ("cli", "user", "save-work"):
        approval_error = ("E_DOCS_SCHEMA_INVALID", {"reason": "invalid_source"})
    elif selected_count and not _valid_user_quote(user_quote):
        approval_error = ("E_DOCS_APPROVAL_REQUIRED",
                          {"reason": "user_quote_required", "source": source})
    elif selected_count and not _valid_user_confirmed_at(user_confirmed_at):
        approval_error = ("E_DOCS_APPROVAL_REQUIRED",
                          {"reason": "user_confirmed_at_invalid", "source": source})

    if approval_error is not None:
        results: list[dict] = []
        failed = skipped = blocked = 0
        for _index, candidate, cid, is_selected, _identities in indexed:
            if candidate is None:
                results.append({
                    "id": cid, "file": None, "status": "skipped",
                    "preview_id": None, "expected_sha256": None,
                    "error_code": None, "written": False, "ok": False,
                    "backup": None, "after_sha256": None,
                    "log": None, "readback": None, "details": None,
                })
                skipped += 1
                continue
            if is_selected:
                results.append(_batch_result_entry(
                    candidate, cid, "failed",
                    error_code=approval_error[0], details=approval_error[1]))
                failed += 1
            else:
                results.append(_batch_result_entry(candidate, cid, "skipped"))
                skipped += 1
        for cid in unknown_selected:
            results.append({
                "id": cid, "file": None, "status": "failed",
                "preview_id": None, "expected_sha256": None,
                "error_code": "E_DOCS_PREVIEW_MISMATCH",
                "written": False, "ok": False, "backup": None,
                "after_sha256": None, "log": None, "readback": None,
                "details": {"reason": "unknown_selected_id"},
            })
            failed += 1
        return _response(results, 0, failed, skipped, blocked)

    # Global read-only pending-WAL precheck (canonical primitive; zero writes).
    global_wal_error: dict | None = None
    global_wal_pending: dict | None = None
    if selected_count:
        try:
            wal_guard = _load_wal_guard()
            wal_guard.assert_no_pending_wal(
                str(root),
                paths=None,
                kinds=("close", "phase", "archive"),
                allow_archive_tx=None,
            )
        except DocsEditError as exc:
            if exc.error_code == E_DOCS_UNKNOWN_ERROR:
                global_wal_error = {
                    "error_code": E_DOCS_UNKNOWN_ERROR,
                    "details": exc.details,
                }
            else:
                global_wal_error = {
                    "error_code": exc.error_code,
                    "details": exc.details,
                }
        except Exception as exc:  # noqa: BLE001
            if getattr(exc, "error_code", None) == E_WAL_PENDING:
                pending = _wal_pending_details(exc)
                global_wal_error = {"error_code": E_WAL_PENDING, "details": pending}
                global_wal_pending = pending
            else:
                global_wal_error = {
                    "error_code": E_DOCS_UNKNOWN_ERROR,
                    "details": {
                        "reason": f"wal_check_failed:{type(exc).__name__}:{exc}"
                    },
                }

    results = []
    applied = failed = skipped = blocked = 0
    for _index, candidate, cid, is_selected, _identities in indexed:
        if candidate is None:
            results.append({
                "id": cid, "file": None, "status": "skipped",
                "preview_id": None, "expected_sha256": None,
                "error_code": None, "written": False, "ok": False,
                "backup": None, "after_sha256": None,
                "log": None, "readback": None, "details": None,
            })
            skipped += 1
            continue
        if not is_selected:
            results.append(_batch_result_entry(candidate, cid, "skipped"))
            skipped += 1
            continue
        if global_wal_error is not None:
            entry = _batch_result_entry(
                candidate, cid, "blocked",
                error_code=global_wal_error["error_code"],
                details=global_wal_error.get("details"),
            )
            if global_wal_pending is not None:
                entry["wal_pending"] = global_wal_pending
            results.append(entry)
            failed += 1
            blocked += 1
            continue
        file = candidate.get("file")
        operation = _candidate_operation_document(candidate)
        expected_sha = candidate.get("expected_sha256", candidate.get("base_sha256"))
        preview_id = candidate.get("preview_id")
        result = apply(
            root,
            file=file,
            operation=operation,
            expected_sha256=expected_sha,
            preview_id=preview_id,
            user_quote=user_quote,
            user_confirmed_at=user_confirmed_at,
            source=source,
        )
        if result.get("ok") and result.get("written"):
            results.append(_batch_result_entry(
                candidate, cid, "applied", apply_result=result))
            applied += 1
            continue
        if result.get("error_code") == E_WAL_PENDING:
            pending = result.get("wal_pending") or result.get("details") or {}
            entry = _batch_result_entry(
                candidate, cid, "failed",
                error_code=E_WAL_PENDING,
                apply_result=result,
            )
            entry["wal_pending"] = pending
            results.append(entry)
            failed += 1
            global_wal_error = {"error_code": E_WAL_PENDING, "details": pending}
            global_wal_pending = pending
            continue
        results.append(_batch_result_entry(
            candidate, cid, "failed", apply_result=result))
        failed += 1
    for cid in unknown_selected:
        results.append({
            "id": cid, "file": None, "status": "failed",
            "preview_id": None, "expected_sha256": None,
            "error_code": "E_DOCS_PREVIEW_MISMATCH",
            "written": False, "ok": False, "backup": None,
            "after_sha256": None, "log": None, "readback": None,
            "details": {"reason": "unknown_selected_id"},
        })
        failed += 1
    return _response(results, applied, failed, skipped, blocked)
