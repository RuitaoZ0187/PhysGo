"""archive_contract — pure contract for PhysGo v1.1.0 archive records.

This module is pure data/validation code: it uses only the Python standard
library, never writes files, never takes locks, and never executes a
transaction.  It implements the stage-0 frozen Part 6/7 archive contract:
canonical JSON and hashing, manifest/item/active_expected/marker/archive_ref/
event/plan validators, path classification, protection-set queries, source
path checks, and the approved default limits.

Validation functions return a list of error dicts.  Each error carries a
stable ``error_code`` from :data:`ERROR_CODES`, a short ``error`` message and
``locator``/``locators``.  Validators never raise on malformed input.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Mapping, Protocol, runtime_checkable

CONTRACT_ID = "physgo-v1.1-part6-stage0-contract-v1"
SCHEMA_VERSION = 1

ARCHIVE_ROOT_REL = "PhysGo/archived"
ARCHIVE_LOG_REL = "PhysGo/archived/ARCHIVE-LOG.jsonl"
ARCHIVE_HEAD_REL = "PhysGo/archived/.physgo-archive-head.json"

# ---------------------------------------------------------------------------
# Error codes (frozen table)
# ---------------------------------------------------------------------------

E_ARCHIVE_MOVER_FROZEN = "E_ARCHIVE_MOVER_FROZEN"
E_PHASE_ARCHIVED = "E_PHASE_ARCHIVED"
E_ARCHIVE_WAL_CORRUPT = "E_ARCHIVE_WAL_CORRUPT"
E_ARCHIVE_PLAN_INVALID = "E_ARCHIVE_PLAN_INVALID"
E_ARCHIVE_PLAN_HASH_MISMATCH = "E_ARCHIVE_PLAN_HASH_MISMATCH"
E_ARCHIVE_PLAN_STALE = "E_ARCHIVE_PLAN_STALE"
E_ARCHIVE_APPROVAL_MISSING = "E_ARCHIVE_APPROVAL_MISSING"
E_ARCHIVE_PACKAGE_EXISTS = "E_ARCHIVE_PACKAGE_EXISTS"
E_ARCHIVE_PACKAGE_CORRUPT = "E_ARCHIVE_PACKAGE_CORRUPT"
E_ARCHIVE_MANIFEST_MISMATCH = "E_ARCHIVE_MANIFEST_MISMATCH"
E_ARCHIVE_LOG_TORN_TAIL = "E_ARCHIVE_LOG_TORN_TAIL"
E_ARCHIVE_LOG_CHAIN = "E_ARCHIVE_LOG_CHAIN"
E_ARCHIVE_HEAD_MISMATCH = "E_ARCHIVE_HEAD_MISMATCH"
E_ARCHIVE_EVENT_FAMILY = "E_ARCHIVE_EVENT_FAMILY"
E_ARCHIVE_RESTORED_TERMINAL = "E_ARCHIVE_RESTORED_TERMINAL"
E_ARCHIVE_RESTORE_CONFLICT = "E_ARCHIVE_RESTORE_CONFLICT"
E_ARCHIVE_EXTRA_FILES = "E_ARCHIVE_EXTRA_FILES"
E_ARCHIVE_PROTECTED_PATH = "E_ARCHIVE_PROTECTED_PATH"
E_ARCHIVE_TRACKED_UNPROVEN = "E_ARCHIVE_TRACKED_UNPROVEN"
E_ARCHIVE_SYMLINK = "E_ARCHIVE_SYMLINK"
E_ARCHIVE_HARDLINK = "E_ARCHIVE_HARDLINK"
E_ARCHIVE_SPECIAL_FILE = "E_ARCHIVE_SPECIAL_FILE"
E_ARCHIVE_CROSS_MOUNT = "E_ARCHIVE_CROSS_MOUNT"
E_ARCHIVE_PATH_ESCAPE = "E_ARCHIVE_PATH_ESCAPE"
E_ARCHIVE_SPACE = "E_ARCHIVE_SPACE"
E_ARCHIVE_LIMIT = "E_ARCHIVE_LIMIT"
E_ARCHIVE_UNSUPPORTED_MODE = "E_ARCHIVE_UNSUPPORTED_MODE"
E_ARCHIVE_NOT_ELIGIBLE = "E_ARCHIVE_NOT_ELIGIBLE"
E_ARCHIVE_CLOSE_CHAIN_UNVERIFIABLE = "E_ARCHIVE_CLOSE_CHAIN_UNVERIFIABLE"
E_ARCHIVE_UNACCEPTED_REQUIRES_APPROVAL = "E_ARCHIVE_UNACCEPTED_REQUIRES_APPROVAL"
E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED = "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED"
E_HISTORY_PROVIDER_UNAVAILABLE = "E_HISTORY_PROVIDER_UNAVAILABLE"
E_WAL_PENDING = "E_WAL_PENDING"

ERROR_CODES = {
    name: name
    for name in (
        "E_ARCHIVE_MOVER_FROZEN",
        "E_PHASE_ARCHIVED",
        "E_ARCHIVE_WAL_CORRUPT",
        "E_ARCHIVE_PLAN_INVALID",
        "E_ARCHIVE_PLAN_HASH_MISMATCH",
        "E_ARCHIVE_PLAN_STALE",
        "E_ARCHIVE_APPROVAL_MISSING",
        "E_ARCHIVE_PACKAGE_EXISTS",
        "E_ARCHIVE_PACKAGE_CORRUPT",
        "E_ARCHIVE_MANIFEST_MISMATCH",
        "E_ARCHIVE_LOG_TORN_TAIL",
        "E_ARCHIVE_LOG_CHAIN",
        "E_ARCHIVE_HEAD_MISMATCH",
        "E_ARCHIVE_EVENT_FAMILY",
        "E_ARCHIVE_RESTORED_TERMINAL",
        "E_ARCHIVE_RESTORE_CONFLICT",
        "E_ARCHIVE_EXTRA_FILES",
        "E_ARCHIVE_PROTECTED_PATH",
        "E_ARCHIVE_TRACKED_UNPROVEN",
        "E_ARCHIVE_SYMLINK",
        "E_ARCHIVE_HARDLINK",
        "E_ARCHIVE_SPECIAL_FILE",
        "E_ARCHIVE_CROSS_MOUNT",
        "E_ARCHIVE_PATH_ESCAPE",
        "E_ARCHIVE_SPACE",
        "E_ARCHIVE_LIMIT",
        "E_ARCHIVE_UNSUPPORTED_MODE",
        "E_ARCHIVE_NOT_ELIGIBLE",
        "E_ARCHIVE_CLOSE_CHAIN_UNVERIFIABLE",
        "E_ARCHIVE_UNACCEPTED_REQUIRES_APPROVAL",
        "E_ARCHIVE_SUMMARY_APPROVAL_REQUIRED",
        "E_HISTORY_PROVIDER_UNAVAILABLE",
        "E_WAL_PENDING",
    )
}

# ---------------------------------------------------------------------------
# Package/event family constants (frozen matrix)
# ---------------------------------------------------------------------------

PACKAGE_TYPES = ("phase", "records", "history")

EVENT_FAMILIES = {
    "phase": ("archive_apply", "archive_restore", "archive_resummarize"),
    "records": ("records_apply", "records_restore"),
    "history": ("history_apply", "history_restore", "history_resummarize"),
}
SPECIAL_EVENT_TYPES = ("archive_recover", "archive_log_repair")
EVENT_TYPES = (
    "archive_apply",
    "archive_restore",
    "archive_resummarize",
    "records_apply",
    "records_restore",
    "history_apply",
    "history_restore",
    "history_resummarize",
    "archive_recover",
    "archive_log_repair",
)
TX_KINDS = EVENT_TYPES
EVENT_STATES = ("committed", "restored", "resummarized", "quarantined", "repaired")
EVENT_STATE_MAP = {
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
EVENT_TYPE_TO_PACKAGE_TYPE = {
    event_type: package_type
    for package_type, event_types in EVENT_FAMILIES.items()
    for event_type in event_types
}
PACKAGE_LIFECYCLE = {
    "phase": ("committed", "resummarized", "restored"),
    "records": ("committed", "restored"),
    "history": ("committed", "resummarized", "restored"),
}
PLAN_TYPES_BY_PACKAGE = {
    "phase": ("archive_apply", "archive_restore", "archive_resummarize"),
    "records": ("records_move", "records_snapshot", "records_restore"),
    "history": ("history_apply", "history_restore", "history_resummarize"),
}
PLAN_TYPE_TO_TX_KIND = {
    "archive_apply": "archive_apply",
    "archive_restore": "archive_restore",
    "archive_resummarize": "archive_resummarize",
    "records_move": "records_apply",
    "records_snapshot": "records_apply",
    "records_restore": "records_restore",
    "history_apply": "history_apply",
    "history_restore": "history_restore",
    "history_resummarize": "history_resummarize",
}

# ---------------------------------------------------------------------------
# Approved default limits (P6-D03 default A)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ArchiveLimits:
    """Approved default limits/quota value object (Stage 1 code defaults)."""

    max_items_per_package: int = 100000
    max_package_bytes: int = 5000000000
    large_file_confirm_bytes: int = 1048576
    large_file_confirm_extensions: tuple[str, ...] = (
        ".bin",
        ".dat",
        ".h5",
        ".hdf5",
        ".npy",
        ".npz",
        ".zip",
        ".tar",
        ".gz",
        ".zst",
        ".pdf",
        ".png",
        ".jpg",
        ".jpeg",
        ".tif",
        ".tiff",
        ".so",
        ".dylib",
        ".exe",
    )
    max_plan_preview_items: int = 200
    legacy_metadata_scan_cap: int = 10000
    min_free_reserve_bytes: int = 16777216
    space_safety_factor: float = 1.10
    lock_timeout_seconds: float = 10.0
    retention: str = (
        "no automatic deletion/GC/rotation in v1.1.0; "
        "quarantine/staging/WAL/log/backups preserved"
    )

    def as_dict(self) -> dict:
        return {
            "max_items_per_package": self.max_items_per_package,
            "max_package_bytes": self.max_package_bytes,
            "large_file_confirm_bytes": self.large_file_confirm_bytes,
            "large_file_confirm_extensions": list(self.large_file_confirm_extensions),
            "max_plan_preview_items": self.max_plan_preview_items,
            "legacy_metadata_scan_cap": self.legacy_metadata_scan_cap,
            "min_free_reserve_bytes": self.min_free_reserve_bytes,
            "space_safety_factor": self.space_safety_factor,
            "lock_timeout_seconds": self.lock_timeout_seconds,
            "retention": self.retention,
        }


LIMITS = ArchiveLimits()
DEFAULT_LIMITS = LIMITS
MAX_ITEMS_PER_PACKAGE = LIMITS.max_items_per_package
MAX_PACKAGE_BYTES = LIMITS.max_package_bytes
LARGE_FILE_CONFIRM_BYTES = LIMITS.large_file_confirm_bytes
LARGE_FILE_CONFIRM_EXTENSIONS = LIMITS.large_file_confirm_extensions
MAX_PLAN_PREVIEW_ITEMS = LIMITS.max_plan_preview_items
LEGACY_METADATA_SCAN_CAP = LIMITS.legacy_metadata_scan_cap
MIN_FREE_RESERVE_BYTES = LIMITS.min_free_reserve_bytes
SPACE_SAFETY_FACTOR = LIMITS.space_safety_factor
LOCK_TIMEOUT_SECONDS = LIMITS.lock_timeout_seconds

# ---------------------------------------------------------------------------
# Frozen schema field sets
# ---------------------------------------------------------------------------

MANIFEST_CORE_REQUIRED_KEYS = (
    "schema_version",
    "package",
    "package_type",
    "created_at",
    "tool",
    "reason",
    "phase",
    "phase_index",
    "verification_status",
    "unverifiable_reason",
    "available_verification_snapshots",
    "unaccepted_archive",
    "items",
    "state",
)
MANIFEST_ENVELOPE_KEYS = ("manifest_core", "active_expected", "approval")
APPROVAL_FIELDS = ("plan_sha256", "quote", "approved_at")

ITEM_REQUIRED_FIELDS = (
    "id",
    "role",
    "kind",
    "original_path",
    "archive_path",
    "sha256",
    "size",
    "mode",
    "mtime_ns",
)
ITEM_OPTIONAL_FIELDS = (
    "original_entry_index",
    "original_entry_sha256",
    "entry_id",
)
ITEM_KINDS = ("file",)
ITEM_ROLES = (
    "phase",
    "active",
    "record",
    "verification",
    "history_entry",
    "history_context_segment",
)

ACTIVE_EXPECTED_ITEM_FIELDS = (
    "path",
    "role",
    "kind",
    "sha256",
    "summary_sha256",
    "marker",
    "domain",
    "active_after_sha256",
    "reconstruct",
)
ACTIVE_EXPECTED_ROLES = (
    "phase_meta",
    "phase_status",
    "phase_plan",
    "phase_context",
    "phase_summary",
    "phase_discussion",
    "project_context_domain",
    "state_domain",
    "state_file",
    "state_md",
    "history_index_marker",
    "history_pointer",
)
ACTIVE_EXPECTED_KINDS = ("exact_stub", "shared_domain", "derived_view")
ACTIVE_EXPECTED_RECONSTRUCTS = (
    "exact",
    "phase_meta",
    "phase_status",
    "phase_plan_stub",
    "state_mirror",
    "domain_only",
)
ACTIVE_EXPECTED_DOMAIN_KEYS = (
    "name",
    "sha256",
    "entry_ids",
    "section_id",
    "baseline_sha256",
)

MARKER_PREFIX = "<!-- phy-archive: "
MARKER_SUFFIX = " -->"
MARKER_REQUIRED_FIELDS = (
    "schema",
    "package",
    "manifest_sha256",
    "original_sha256",
    "summary_sha256",
    "archived_at",
    "verification_status",
)
MARKER_SCHEMA = "physgo-archive-summary-v1"

ARCHIVE_REF_REQUIRED_FIELDS = (
    "schema_version",
    "package",
    "package_type",
    "manifest_sha256",
    "archived_at",
    "verification_status",
)
ARCHIVE_REF_OPTIONAL_FIELDS = (
    "original_sha256",
    "unaccepted_archive",
    "entry_id",
    "original_entry_sha256",
    "archive_path",
)

ARCHIVE_LOG_REQUIRED_FIELDS = (
    "seq",
    "prev_event_sha256",
    "event_sha256",
    "ts",
    "event_type",
    "tx_kind",
    "tx_id",
    "plan_sha256",
    "approval",
    "package",
    "package_type",
    "manifest_core_sha256",
    "manifest_file_sha256",
    "active_expected_sha256",
    "base_log_seq",
    "base_log_head_sha256",
    "phase",
    "verification_status",
    "unaccepted_archive",
    "items_summary",
    "original_paths",
    "state",
)
ARCHIVE_LOG_OPTIONAL_FIELDS = (
    "resummarize_overlay",
    "old_summary_sha256",
    "summary_sha256",
    "quarantine_path",
    "repair_prefix_seq",
    "repair_prefix_event_sha256",
)
OVERLAY_FIELDS = (
    "schema_version",
    "package_type",
    "parent_event_seq",
    "parent_overlay_sha256",
    "expected_event_seq",
    "old_summary_sha256",
    "summary_sha256",
    "phase_index_active_summary_sha256",
    "approval",
    "active_expected",
)

PLAN_COMMON_FIELDS = (
    "schema_version",
    "plan_type",
    "package_type",
    "tx_kind",
    "plan_sha256",
    "base",
    "preflight",
    "target_package",
    "items",
    "target_bytes",
    "summary_plan",
)
HISTORY_PAYLOAD_REQUIRED_KEYS = (
    "schema_version",
    "history_kind",
    "policy_version",
    "selection",
    "summary",
)
HISTORY_PLAN_KINDS = ("state_history", "context_date_range", "phase_summary")
HISTORY_PLAN_OP_MAP = {
    "migrate": "history_apply",
    "compress": "history_apply",
    "restore": "history_restore",
    "resummarize": "history_resummarize",
}


@runtime_checkable
class HistoryPlanProvider(Protocol):
    """Part6/7 shared history plan provider protocol (Part7 S4/S7 supplies).

    Part 6 exposes registration/call hooks only; it never imports Part 7
    production code.  An absent or invalid provider fails closed with
    ``E_HISTORY_PROVIDER_UNAVAILABLE``.
    """

    def validate_history_plan(self, root: Any, plan: Mapping[str, Any]) -> list:
        ...

    def compute_history_targets(self, root: Any, plan: Mapping[str, Any]) -> dict:
        ...

# ---------------------------------------------------------------------------
# Protection set (frozen)
# ---------------------------------------------------------------------------

RECORDS_PROTECTED_EXACT = (
    "PhysGo/PROJECT.md",
    "PhysGo/ROADMAP.md",
    "PhysGo/CONVENTIONS.md",
    "PhysGo/SERVER-ACTION.md",
    "PhysGo/DEFICIENCIES.md",
    "PhysGo/SERVERS.md",
    "PhysGo/OVERLEAF.md",
    "PhysGo/overleaf.json",
    "PhysGo/OVERLEAF/**",
    "PhysGo/state.json",
    "PhysGo/STATE.md",
    "PhysGo/state.json.lock",
    "PhysGo/state.json.bak",
)
RECORDS_PROTECTED_TREES = (
    "PhysGo/review",
    "PhysGo/server-actions",
    "PhysGo/project",
    "PhysGo/reference",
    "PhysGo/archived",
    "PhysGo/phases",
)
PHASE_MUST_NOT_TOUCH_EXACT = (
    "PhysGo/PROJECT.md",
    "PhysGo/ROADMAP.md",
    "PhysGo/CONVENTIONS.md",
    "PhysGo/SERVER-ACTION.md",
    "PhysGo/DEFICIENCIES.md",
    "PhysGo/SERVERS.md",
    "PhysGo/OVERLEAF.md",
    "PhysGo/overleaf.json",
    "PhysGo/state.json.lock",
    "PhysGo/state.json.bak",
)
PHASE_MUST_NOT_TOUCH_TREES = (
    "PhysGo/OVERLEAF",
    "PhysGo/review",
    "PhysGo/server-actions",
    "PhysGo/project",
    "PhysGo/reference",
    "PhysGo/archived",
)
HISTORY_PROTECTED_TREES = PHASE_MUST_NOT_TOUCH_TREES + ("PhysGo/phases",)

HIDDEN_IGNORE_NAMES = (
    "PhysGo/.physgo-archive-wal-*.json",
    "PhysGo/archived/.staging-*/",
    "PhysGo/archived/.wal-staging-*/",
    "PhysGo/archived/.quarantine-*/",
    "PhysGo/archived/.physgo-archive-head.json",
)


def hidden_ignore_names() -> list[str]:
    """Return the canonical hidden ignore names (Part1 A3 consumes them)."""
    return list(HIDDEN_IGNORE_NAMES)


# ---------------------------------------------------------------------------
# Canonical JSON / hashing
# ---------------------------------------------------------------------------


def canonical_json(obj: Any) -> bytes:
    """Deterministic UTF-8 canonical JSON bytes used by the archive contract."""
    return json.dumps(
        obj,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_canonical(obj: Any) -> str:
    return sha256_bytes(canonical_json(obj))


def sha256_file(path: str | os.PathLike[str]) -> str:
    """Streaming SHA-256 of a file (bounded memory, hex lowercase)."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def compute_plan_sha256(plan: Mapping[str, Any]) -> str:
    body = {key: value for key, value in plan.items() if key != "plan_sha256"}
    return sha256_canonical(body)


def compute_event_sha256(event: Mapping[str, Any]) -> str:
    body = {key: value for key, value in event.items() if key != "event_sha256"}
    return sha256_canonical(body)


def compute_manifest_core_sha256(core: Mapping[str, Any]) -> str:
    return sha256_canonical(core)


def compute_manifest_file_sha256(raw_bytes: bytes) -> str:
    return sha256_bytes(raw_bytes)


def make_item_id(seq: int) -> str:
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 1:
        raise ValueError("seq must be a positive integer")
    return f"it-{seq:04d}"


# ---------------------------------------------------------------------------
# Small validation helpers
# ---------------------------------------------------------------------------

_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_PLAN_ID_RE = re.compile(r"^[0-9]{2}-[0-9]{2}$")
_NN_RE = re.compile(r"^[0-9]{2}$")
_ITEM_ID_RE = re.compile(r"^it-[0-9]{4,}$")
_DATE = r"[0-9]{4}-[0-9]{2}-[0-9]{2}"
_SLUG = r"[a-z0-9][a-z0-9-]*"
_PHASE_DIR = r"[0-9]{2}-[A-Za-z0-9][A-Za-z0-9._-]*"
_PACKAGE_RE = {
    "records": re.compile(rf"^records/{_DATE}-{_SLUG}$"),
    "phase": re.compile(rf"^phases/{_DATE}-[0-9]{{2}}-{_SLUG}$"),
    "history": re.compile(rf"^history/{_DATE}-{_SLUG}$"),
}
_RECORDS_CHILD_RE = re.compile(rf"^{_DATE}-{_SLUG}$")
_PHASES_CHILD_RE = re.compile(rf"^{_DATE}-[0-9]{{2}}-{_SLUG}$")
_OLD_PLAN_DIR_RE = re.compile(r"^[0-9]{2}-[0-9]{2}(?:-[a-z0-9][a-z0-9-]*)?$")
_PHASE_ENTRY_RE = re.compile(
    r"^files/entries/([^/]+)/([0-9]+)-([A-Za-z0-9._-]+)\.json$"
)
_SEGMENT_RE = re.compile(r"^files/segments/([A-Za-z0-9._-]+)\.md$")

_BAD_KEY_PARTS = (
    "comp" + "ression",
    "comp" + "ressed",
    "stored" + "_sha256",
    "gzi" + "p",
    "zst" + "d",
    "de" + "compress",
    "zip" + "file",
    "tar" + "file",
    "arch" + "ive-store",
)
_SELF_HASH_KEYS = ("active_after_sha256", "manifest_core_sha256", "manifest_file_sha256")


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and _HEX64_RE.match(value) is not None


def _is_int(value: Any, *, minimum: int | None = None) -> bool:
    if isinstance(value, bool) or not isinstance(value, int):
        return False
    if minimum is not None and value < minimum:
        return False
    return True


def _is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _is_iso8601(value: Any) -> bool:
    if not isinstance(value, str) or "T" not in value:
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def _err(error_code: str, message: str, locator: str | None = None) -> dict:
    return {
        "error_code": error_code,
        "error": message,
        "locator": locator,
        "locators": [locator] if locator is not None else [],
    }


def _has_forbidden_key_token(key: Any) -> bool:
    if not isinstance(key, str):
        return False
    lowered = key.lower()
    return any(part in lowered for part in _BAD_KEY_PARTS)


def _scan_forbidden_keys(
    obj: Any,
    locator: str,
    *,
    error_code: str,
    ban_self_hash: bool = False,
    self_hash_allow: tuple[str, ...] = (),
) -> list[dict]:
    errors: list[dict] = []
    if isinstance(obj, Mapping):
        for key, value in obj.items():
            child_loc = f"{locator}/{key}" if locator else str(key)
            if _has_forbidden_key_token(key):
                errors.append(
                    _err(
                        error_code,
                        f"forbidden archive field is not allowed: {key!r}",
                        child_loc,
                    )
                )
                continue
            if ban_self_hash and key in _SELF_HASH_KEYS and key not in self_hash_allow:
                errors.append(
                    _err(
                        error_code,
                        f"self-referential hash field is not allowed here: {key!r}",
                        child_loc,
                    )
                )
            errors.extend(
                _scan_forbidden_keys(
                    value,
                    child_loc,
                    error_code=error_code,
                    ban_self_hash=ban_self_hash,
                    self_hash_allow=self_hash_allow,
                )
            )
    elif isinstance(obj, list):
        for index, value in enumerate(obj):
            errors.extend(
                _scan_forbidden_keys(
                    value,
                    f"{locator}/{index}",
                    error_code=error_code,
                    ban_self_hash=ban_self_hash,
                    self_hash_allow=self_hash_allow,
                )
            )
    return errors


def _safe_rel(value: Any) -> tuple[bool, str | None]:
    """Validate a relative POSIX path (no absolute/drive/backslash/dot segments)."""
    if not isinstance(value, str) or not value:
        return False, "path must be a nonempty string"
    if "\x00" in value or "\\" in value:
        return False, "path must be POSIX without NUL/backslash"
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        return False, "path must be relative"
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return False, "path must not contain empty/./.. segments"
    return True, None


def _path_under(rel: str, prefix: str) -> bool:
    return rel == prefix or rel.startswith(prefix + "/")


def _package_type_of_path(package: Any) -> str | None:
    ok, _ = _safe_rel(package)
    if not ok:
        return None
    for package_type, pattern in _PACKAGE_RE.items():
        if pattern.match(package):
            return package_type
    return None


def _phase_index_errors(phase_index: Any, locator: str) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_MANIFEST_MISMATCH
    if not isinstance(phase_index, Mapping):
        return [_err(code, "phase_index must be an object or null", locator)]
    allowed = {"declared_plans", "close_chain", "active_summary_sha256"}
    keys = set(phase_index.keys())
    for missing in sorted(allowed - keys):
        errors.append(_err(code, f"phase_index missing field {missing!r}", f"{locator}/{missing}"))
    for unknown in sorted(keys - allowed):
        errors.append(_err(code, f"phase_index unknown field {unknown!r}", f"{locator}/{unknown}"))
    declared = phase_index.get("declared_plans")
    if not isinstance(declared, list):
        errors.append(_err(code, "declared_plans must be a list", f"{locator}/declared_plans"))
    else:
        if any(not isinstance(item, str) or not _PLAN_ID_RE.match(item) for item in declared):
            errors.append(_err(code, "declared_plans must contain canonical plan ids", f"{locator}/declared_plans"))
        if declared != sorted(declared) or len(set(declared)) != len(declared):
            errors.append(_err(code, "declared_plans must be sorted unique", f"{locator}/declared_plans"))
    close_chain = phase_index.get("close_chain")
    if not isinstance(close_chain, Mapping):
        errors.append(_err(code, "close_chain must be an object", f"{locator}/close_chain"))
    else:
        expected_cc = {"status", "entries", "close_history_sha256"}
        cc_keys = set(close_chain.keys())
        for missing in sorted(expected_cc - cc_keys):
            errors.append(_err(code, f"close_chain missing field {missing!r}", f"{locator}/close_chain/{missing}"))
        for unknown in sorted(cc_keys - expected_cc):
            errors.append(_err(code, f"close_chain unknown field {unknown!r}", f"{locator}/close_chain/{unknown}"))
        if close_chain.get("status") not in ("verified", "unverified", "none"):
            errors.append(_err(code, "close_chain.status invalid", f"{locator}/close_chain/status"))
        ch = close_chain.get("close_history_sha256")
        if ch is not None and not _is_hex64(ch):
            errors.append(_err(code, "close_history_sha256 must be sha256 or null", f"{locator}/close_chain/close_history_sha256"))
        entries = close_chain.get("entries")
        if not isinstance(entries, list):
            errors.append(_err(code, "close_chain.entries must be a list", f"{locator}/close_chain/entries"))
        else:
            for index, entry in enumerate(entries):
                eloc = f"{locator}/close_chain/entries/{index}"
                if not isinstance(entry, Mapping):
                    errors.append(_err(code, "close_chain entry must be an object", eloc))
                    continue
                expected_entry = {"plan", "acceptance", "close_payload_hash", "attestation_sha256"}
                ekeys = set(entry.keys())
                for missing in sorted(expected_entry - ekeys):
                    errors.append(_err(code, f"close_chain entry missing {missing!r}", f"{eloc}/{missing}"))
                for unknown in sorted(ekeys - expected_entry):
                    errors.append(_err(code, f"close_chain entry unknown {unknown!r}", f"{eloc}/{unknown}"))
                if not isinstance(entry.get("plan"), str) or not _PLAN_ID_RE.match(entry.get("plan", "")):
                    errors.append(_err(code, "close_chain entry plan invalid", f"{eloc}/plan"))
                if entry.get("acceptance") not in ("accepted", "unaccepted", "none"):
                    errors.append(_err(code, "close_chain entry acceptance invalid", f"{eloc}/acceptance"))
                for key in ("close_payload_hash", "attestation_sha256"):
                    val = entry.get(key)
                    if val is not None and not _is_hex64(val):
                        errors.append(_err(code, f"{key} must be sha256 or null", f"{eloc}/{key}"))
    asum = phase_index.get("active_summary_sha256")
    if asum is not None and not _is_hex64(asum):
        errors.append(_err(code, "active_summary_sha256 must be sha256 or null", f"{locator}/active_summary_sha256"))
    return errors


def _validate_approval(approval: Any, locator: str) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_APPROVAL_MISSING
    if not isinstance(approval, Mapping):
        return [_err(code, "approval must be an object", locator)]
    allowed = set(APPROVAL_FIELDS)
    keys = set(approval.keys())
    for missing in sorted(allowed - keys):
        errors.append(_err(code, f"approval missing {missing!r}", f"{locator}/{missing}"))
    for unknown in sorted(keys - allowed):
        errors.append(_err(code, f"approval unknown field {unknown!r}", f"{locator}/{unknown}"))
    if not _is_hex64(approval.get("plan_sha256")):
        errors.append(_err(code, "approval.plan_sha256 must be sha256", f"{locator}/plan_sha256"))
    if not _is_nonempty_str(approval.get("quote")):
        errors.append(_err(code, "approval.quote must be nonempty", f"{locator}/quote"))
    if not _is_iso8601(approval.get("approved_at")):
        errors.append(_err(code, "approval.approved_at must be ISO8601", f"{locator}/approved_at"))
    return errors


def validate_approval(approval: Any) -> list[dict]:
    """Validate the outer approval segment ``{plan_sha256,quote,approved_at}``."""
    return _validate_approval(approval, "approval")


def validate_manifest_envelope(envelope: Any) -> list[dict]:
    """Validate the complete MANIFEST.json outer envelope and all three parts."""
    errors: list[dict] = []
    code = E_ARCHIVE_MANIFEST_MISMATCH
    if not isinstance(envelope, Mapping):
        return [_err(code, "manifest envelope must be an object")]
    keys = set(envelope.keys())
    required = set(MANIFEST_ENVELOPE_KEYS)
    for missing in sorted(required - keys):
        errors.append(_err(code, f"manifest envelope missing field {missing!r}", missing))
    for unknown in sorted(keys - required):
        errors.append(_err(code, f"manifest envelope unknown field {unknown!r}", unknown))
    errors.extend(_scan_forbidden_keys(envelope, "manifest", error_code=code))
    errors.extend(validate_manifest_core(envelope.get("manifest_core")))
    errors.extend(validate_active_expected(envelope.get("active_expected")))
    approval_errs = _validate_approval(envelope.get("approval"), "approval")
    errors.extend(approval_errs)
    return errors


# ---------------------------------------------------------------------------
# Item schema
# ---------------------------------------------------------------------------


def validate_item(item: Any) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_PACKAGE_CORRUPT
    if not isinstance(item, Mapping):
        return [_err(code, "manifest item must be an object")]
    allowed = set(ITEM_REQUIRED_FIELDS) | set(ITEM_OPTIONAL_FIELDS)
    keys = set(item.keys())
    for missing in sorted(set(ITEM_REQUIRED_FIELDS) - keys):
        errors.append(_err(code, f"item missing field {missing!r}", str(missing)))
    for unknown in sorted(keys - allowed):
        errors.append(_err(code, f"item unknown field {unknown!r}", str(unknown)))
    errors.extend(_scan_forbidden_keys(item, "item", error_code=code))
    if errors and any("forbidden archive field" in e["error"] for e in errors):
        return errors
    item_id = item.get("id")
    if not isinstance(item_id, str) or _ITEM_ID_RE.match(item_id) is None:
        errors.append(_err(code, "item id must be it-NNNN", "id"))
    role = item.get("role")
    if role not in ITEM_ROLES:
        errors.append(_err(code, "item role invalid", "role"))
    if item.get("kind") not in ITEM_KINDS:
        errors.append(_err(code, "item kind must be file", "kind"))
    original_path = item.get("original_path")
    archive_path = item.get("archive_path")
    ok_o, reason_o = _safe_rel(original_path)
    if not ok_o:
        errors.append(_err(code, f"original_path invalid: {reason_o}", "original_path"))
    ok_a, reason_a = _safe_rel(archive_path)
    if not ok_a:
        errors.append(_err(code, f"archive_path invalid: {reason_a}", "archive_path"))
    if not _is_hex64(item.get("sha256")):
        errors.append(_err(code, "sha256 must be lowercase sha256", "sha256"))
    if not _is_int(item.get("size"), minimum=0):
        errors.append(_err(code, "size must be non-negative integer", "size"))
    mode = item.get("mode")
    if not _is_int(mode, minimum=0) or mode > 0o7777:
        errors.append(_err(code, "mode must be integer permission bits", "mode"))
    if not _is_int(item.get("mtime_ns")):
        errors.append(_err(code, "mtime_ns must be integer", "mtime_ns"))
    if "original_entry_index" in item:
        val = item.get("original_entry_index")
        if val is not None and not _is_int(val, minimum=0):
            errors.append(_err(code, "original_entry_index must be non-negative integer or null", "original_entry_index"))
    for key in ("original_entry_sha256",):
        if key in item:
            val = item.get(key)
            if val is not None and not _is_hex64(val):
                errors.append(_err(code, f"{key} must be sha256 or null", key))
    if "entry_id" in item:
        val = item.get("entry_id")
        if val is not None and not _is_nonempty_str(val):
            errors.append(_err(code, "entry_id must be nonempty string or null", "entry_id"))
    if ok_o and ok_a and role in ITEM_ROLES:
        o_parts = original_path.split("/")
        a_parts = archive_path.split("/")
        if not archive_path.startswith("files/"):
            errors.append(_err(code, "archive_path must start with files/", "archive_path"))
        elif role == "phase":
            if len(o_parts) < 4 or o_parts[0] != "PhysGo" or o_parts[1] != "phases":
                errors.append(_err(code, "phase item original_path must be PhysGo/phases/<phase_dir>/<rel>", "original_path"))
            if len(a_parts) < 4 or a_parts[0] != "files" or a_parts[1] != "phase":
                errors.append(_err(code, "phase item archive_path must be files/phase/<phase_dir>/<rel>", "archive_path"))
            if len(o_parts) >= 4 and len(a_parts) >= 4:
                if o_parts[2] != a_parts[2] or o_parts[3:] != a_parts[3:]:
                    errors.append(_err(code, "phase item paths must bind same phase_dir/rel", "archive_path"))
        elif role == "active":
            if archive_path != "files/active/" + original_path:
                errors.append(_err(code, "active archive_path must be files/active/<original_path>", "archive_path"))
        elif role == "record":
            if archive_path != "files/" + original_path:
                errors.append(_err(code, "record archive_path must be files/<original_path>", "archive_path"))
        elif role == "verification":
            if not archive_path.startswith("files/verification/"):
                errors.append(_err(code, "verification archive_path must be files/verification/<rel>", "archive_path"))
        elif role == "history_entry":
            match = _PHASE_ENTRY_RE.match(archive_path)
            if match is None:
                errors.append(_err(code, "history_entry archive_path malformed", "archive_path"))
            else:
                idx = item.get("original_entry_index")
                entry_id = item.get("entry_id")
                sha = item.get("original_entry_sha256")
                if not _is_int(idx, minimum=0):
                    errors.append(_err(code, "history_entry requires original_entry_index", "original_entry_index"))
                elif match.group(2) != str(idx):
                    errors.append(_err(code, "history_entry filename index mismatch", "archive_path"))
                if not _is_hex64(sha):
                    errors.append(_err(code, "history_entry requires original_entry_sha256", "original_entry_sha256"))
                if not _is_nonempty_str(entry_id):
                    errors.append(_err(code, "history_entry requires entry_id", "entry_id"))
                elif match.group(3) not in (entry_id, sha[:12]):
                    errors.append(_err(code, "history_entry filename id/sha12 mismatch", "archive_path"))
        elif role == "history_context_segment":
            if _SEGMENT_RE.match(archive_path) is None:
                errors.append(_err(code, "history_context_segment archive_path must be files/segments/<id>.md", "archive_path"))
    return errors


# ---------------------------------------------------------------------------
# Manifest core / active_expected / marker / archive_ref
# ---------------------------------------------------------------------------


def validate_manifest_core(core: Any) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_MANIFEST_MISMATCH
    if not isinstance(core, Mapping):
        return [_err(code, "manifest_core must be an object")]
    keys = set(core.keys())
    required = set(MANIFEST_CORE_REQUIRED_KEYS)
    for missing in sorted(required - keys):
        errors.append(_err(code, f"manifest_core missing field {missing!r}", missing))
    for unknown in sorted(keys - required):
        errors.append(_err(code, f"manifest_core unknown field {unknown!r}", unknown))
    errors.extend(
        _scan_forbidden_keys(
            core,
            "manifest_core",
            error_code=code,
            ban_self_hash=True,
        )
    )
    if not _is_int(core.get("schema_version")) or core.get("schema_version") != 1:
        errors.append(_err(code, "schema_version must be integer 1", "schema_version"))
    package = core.get("package")
    package_type = core.get("package_type")
    if package_type not in PACKAGE_TYPES:
        errors.append(_err(code, "package_type invalid", "package_type"))
    if package_type in PACKAGE_TYPES:
        pattern = _PACKAGE_RE[package_type]
        if not isinstance(package, str) or pattern.match(package) is None:
            errors.append(_err(code, "package path invalid for package_type", "package"))
    if not _is_iso8601(core.get("created_at")):
        errors.append(_err(code, "created_at must be ISO8601", "created_at"))
    tool = core.get("tool")
    if not isinstance(tool, Mapping):
        errors.append(_err(code, "tool must be an object", "tool"))
    else:
        if set(tool.keys()) != {"name", "version"}:
            errors.append(_err(code, "tool must contain exactly name/version", "tool"))
        if tool.get("name") != "physgo":
            errors.append(_err(code, "tool.name must be physgo", "tool/name"))
        if not _is_nonempty_str(tool.get("version")):
            errors.append(_err(code, "tool.version must be nonempty string", "tool/version"))
    if not _is_nonempty_str(core.get("reason")):
        errors.append(_err(code, "reason must be nonempty string", "reason"))
    phase = core.get("phase")
    if package_type == "phase":
        if not isinstance(phase, Mapping):
            errors.append(_err(code, "phase package requires phase object", "phase"))
        else:
            ph_keys = set(phase.keys())
            allowed = {"number", "phase_id", "dir_name", "archived_at", "status"}
            for missing in sorted({"number", "dir_name", "archived_at"} - ph_keys):
                errors.append(_err(code, f"phase missing field {missing!r}", f"phase/{missing}"))
            for unknown in sorted(ph_keys - allowed):
                errors.append(_err(code, f"phase unknown field {unknown!r}", f"phase/{unknown}"))
            number = phase.get("number")
            if not isinstance(number, str) or _NN_RE.match(number) is None:
                errors.append(_err(code, "phase.number must be NN", "phase/number"))
            dir_name = phase.get("dir_name")
            if not isinstance(dir_name, str) or not re.match(rf"^{_PHASE_DIR}$", dir_name):
                errors.append(_err(code, "phase.dir_name invalid", "phase/dir_name"))
            elif isinstance(number, str) and not dir_name.startswith(number + "-"):
                errors.append(_err(code, "phase.dir_name must start with number-", "phase/dir_name"))
            if not _is_iso8601(phase.get("archived_at")):
                errors.append(_err(code, "phase.archived_at must be ISO8601", "phase/archived_at"))
            if "phase_id" in phase and phase.get("phase_id") is not None and not _is_nonempty_str(phase.get("phase_id")):
                errors.append(_err(code, "phase.phase_id must be nonempty string or null", "phase/phase_id"))
            if "status" in phase and phase.get("status") is not None and not _is_nonempty_str(phase.get("status")):
                errors.append(_err(code, "phase.status must be nonempty string or null", "phase/status"))
    elif package_type == "records":
        if phase is not None:
            errors.append(_err(code, "records phase must be null", "phase"))
    elif package_type == "history":
        if phase is not None:
            if not isinstance(phase, Mapping):
                errors.append(_err(code, "history phase must be null or object", "phase"))
            else:
                ph_keys = set(phase.keys())
                allowed = {"number", "phase_id", "dir_name", "archived_at", "status"}
                for unknown in sorted(ph_keys - allowed):
                    errors.append(_err(code, f"phase unknown field {unknown!r}", f"phase/{unknown}"))
                if "number" in phase and phase.get("number") is not None:
                    if not isinstance(phase.get("number"), str) or _NN_RE.match(phase.get("number")) is None:
                        errors.append(_err(code, "history phase.number must NN", "phase/number"))
                elif "number" not in phase:
                    errors.append(_err(code, "history phase object requires number", "phase/number"))
                if "archived_at" in phase and phase.get("archived_at") is not None and not _is_iso8601(phase.get("archived_at")):
                    errors.append(_err(code, "phase.archived_at must be ISO8601", "phase/archived_at"))
    phase_index = core.get("phase_index")
    if package_type == "phase":
        errors.extend(_phase_index_errors(phase_index, "phase_index"))
    elif package_type == "records":
        if phase_index is not None:
            errors.append(_err(code, "records phase_index must be null", "phase_index"))
    elif package_type == "history":
        if phase_index is not None:
            errors.extend(_phase_index_errors(phase_index, "phase_index"))
    verification_status = core.get("verification_status")
    if verification_status not in ("verified", "unverified"):
        errors.append(_err(code, "verification_status must be verified|unverified", "verification_status"))
    unverifiable_reason = core.get("unverifiable_reason")
    if verification_status == "unverified":
        if not _is_nonempty_str(unverifiable_reason):
            errors.append(_err(code, "unverifiable_reason required when unverified", "unverifiable_reason"))
    else:
        if unverifiable_reason is not None:
            errors.append(_err(code, "unverifiable_reason must be null when verified", "unverifiable_reason"))
    snapshots = core.get("available_verification_snapshots")
    if not isinstance(snapshots, list):
        errors.append(_err(code, "available_verification_snapshots must be a list", "available_verification_snapshots"))
    else:
        for index, snap in enumerate(snapshots):
            sloc = f"available_verification_snapshots/{index}"
            if not isinstance(snap, Mapping):
                errors.append(_err(code, "snapshot must be an object", sloc))
                continue
            skeys = set(snap.keys())
            allowed = {"kind", "ref", "sha256", "snapshot_id"}
            for missing in sorted({"kind", "ref"} - skeys):
                errors.append(_err(code, f"snapshot missing {missing!r}", f"{sloc}/{missing}"))
            for unknown in sorted(skeys - allowed):
                errors.append(_err(code, f"snapshot unknown {unknown!r}", f"{sloc}/{unknown}"))
            if not _is_nonempty_str(snap.get("kind")):
                errors.append(_err(code, "snapshot.kind must be nonempty", f"{sloc}/kind"))
            if not _is_nonempty_str(snap.get("ref")):
                errors.append(_err(code, "snapshot.ref must be nonempty", f"{sloc}/ref"))
            if "sha256" in snap and snap.get("sha256") is not None and not _is_hex64(snap.get("sha256")):
                errors.append(_err(code, "snapshot.sha256 must be sha256 or null", f"{sloc}/sha256"))
            if "snapshot_id" in snap and snap.get("snapshot_id") is not None and not _is_nonempty_str(snap.get("snapshot_id")):
                errors.append(_err(code, "snapshot.snapshot_id must be nonempty string or null", f"{sloc}/snapshot_id"))
    unaccepted = core.get("unaccepted_archive")
    if not isinstance(unaccepted, bool):
        errors.append(_err(code, "unaccepted_archive must be boolean", "unaccepted_archive"))
    elif unaccepted and package_type != "phase":
        errors.append(_err(code, "unaccepted_archive is only valid for phase packages", "unaccepted_archive"))
    items = core.get("items")
    if not isinstance(items, list) or not items:
        errors.append(_err(code, "items must be a nonempty list", "items"))
    else:
        seen_archive: set[str] = set()
        seen_orig: set[tuple[str, str]] = set()
        sort_keys: list[tuple[str, str]] = []
        for index, item in enumerate(items):
            iloc = f"items/{index}"
            ierrs = validate_item(item)
            errors.extend(
                _err(e["error_code"], e["error"], f"{iloc}/{e['locator']}" if e.get("locator") else iloc)
                for e in ierrs
            )
            if isinstance(item, Mapping):
                expected_id = make_item_id(index + 1)
                if item.get("id") != expected_id:
                    errors.append(_err(code, f"item id must be {expected_id}", f"{iloc}/id"))
                apath = item.get("archive_path")
                opath = item.get("original_path")
                role = item.get("role")
                if isinstance(apath, str):
                    if apath in seen_archive:
                        errors.append(_err(code, "duplicate archive_path", f"{iloc}/archive_path"))
                    seen_archive.add(apath)
                if isinstance(opath, str) and isinstance(role, str):
                    key = (role, opath)
                    if key in seen_orig:
                        errors.append(_err(code, "duplicate original_path within role", f"{iloc}/original_path"))
                    seen_orig.add(key)
                if isinstance(role, str) and isinstance(apath, str):
                    sort_keys.append((role, apath))
        if sort_keys and sort_keys != sorted(sort_keys):
            errors.append(_err(code, "items must be sorted by (role, archive_path)", "items"))
    if core.get("state") != "committed":
        errors.append(_err(code, "manifest_core.state must be literal committed", "state"))
    return errors


def validate_active_expected(active_expected: Any) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_MANIFEST_MISMATCH
    if not isinstance(active_expected, Mapping):
        return [_err(code, "active_expected must be an object")]
    keys = set(active_expected.keys())
    allowed = {"schema_version", "items"}
    for missing in sorted(allowed - keys):
        errors.append(_err(code, f"active_expected missing {missing!r}", missing))
    for unknown in sorted(keys - allowed):
        errors.append(_err(code, f"active_expected unknown field {unknown!r}", unknown))
    errors.extend(_scan_forbidden_keys(active_expected, "active_expected", error_code=code))
    if not _is_int(active_expected.get("schema_version")) or active_expected.get("schema_version") != 1:
        errors.append(_err(code, "active_expected.schema_version must be integer 1", "schema_version"))
    items = active_expected.get("items")
    if not isinstance(items, list):
        errors.append(_err(code, "active_expected.items must be a list", "items"))
        return errors
    seen: set[tuple[str, str]] = set()
    for index, item in enumerate(items):
        loc = f"items/{index}"
        if not isinstance(item, Mapping):
            errors.append(_err(code, "active_expected item must be an object", loc))
            continue
        ikeys = set(item.keys())
        for missing in sorted(set(ACTIVE_EXPECTED_ITEM_FIELDS) - ikeys):
            errors.append(_err(code, f"active_expected item missing {missing!r}", f"{loc}/missing/{missing}"))
        for unknown in sorted(ikeys - set(ACTIVE_EXPECTED_ITEM_FIELDS)):
            errors.append(_err(code, f"active_expected item unknown field {unknown!r}", f"{loc}/{unknown}"))
        path = item.get("path")
        ok, reason = _safe_rel(path)
        if not ok:
            errors.append(_err(code, f"active_expected.path invalid: {reason}", f"{loc}/path"))
        role = item.get("role")
        if role not in ACTIVE_EXPECTED_ROLES:
            errors.append(_err(code, "active_expected.role invalid", f"{loc}/role"))
        kind = item.get("kind")
        if kind not in ACTIVE_EXPECTED_KINDS:
            errors.append(_err(code, "active_expected.kind invalid", f"{loc}/kind"))
        sha = item.get("sha256")
        if sha is not None and not _is_hex64(sha):
            errors.append(_err(code, "active_expected.sha256 must be sha256 or null", f"{loc}/sha256"))
        if kind == "exact_stub" and not _is_hex64(sha):
            errors.append(_err(code, "exact_stub requires whole-file sha256", f"{loc}/sha256"))
        summary_sha = item.get("summary_sha256")
        if summary_sha is not None and not _is_hex64(summary_sha):
            errors.append(_err(code, "active_expected.summary_sha256 must be sha256 or null", f"{loc}/summary_sha256"))
        marker = item.get("marker")
        if marker is not None:
            marker_errs = validate_marker(marker)
            errors.extend(
                _err(e["error_code"], e["error"], f"{loc}/marker/{e['locator']}" if e.get("locator") else f"{loc}/marker")
                for e in marker_errs
            )
            if (
                isinstance(marker, Mapping)
                and isinstance(summary_sha, str)
                and isinstance(marker.get("summary_sha256"), str)
                and marker.get("summary_sha256") != summary_sha
            ):
                errors.append(_err(code, "marker.summary_sha256 must equal active_expected.summary_sha256", f"{loc}/summary_sha256"))
        domain = item.get("domain")
        if domain is not None:
            if not isinstance(domain, Mapping):
                errors.append(_err(code, "active_expected.domain must be object or null", f"{loc}/domain"))
            else:
                dkeys = set(domain.keys())
                allowed_d = set(ACTIVE_EXPECTED_DOMAIN_KEYS)
                for unknown in sorted(dkeys - allowed_d):
                    errors.append(_err(code, f"domain unknown field {unknown!r}", f"{loc}/domain/{unknown}"))
                if not _is_nonempty_str(domain.get("name")):
                    errors.append(_err(code, "domain.name must be nonempty", f"{loc}/domain/name"))
                if not _is_hex64(domain.get("sha256")):
                    errors.append(_err(code, "domain.sha256 must be sha256", f"{loc}/domain/sha256"))
                if "entry_ids" in domain and domain.get("entry_ids") is not None:
                    if not isinstance(domain.get("entry_ids"), list) or any(not isinstance(x, str) or not x for x in domain.get("entry_ids")):
                        errors.append(_err(code, "domain.entry_ids must be list of nonempty strings", f"{loc}/domain/entry_ids"))
                if "section_id" in domain and domain.get("section_id") is not None and not _is_nonempty_str(domain.get("section_id")):
                    errors.append(_err(code, "domain.section_id must be nonempty string or null", f"{loc}/domain/section_id"))
                if "baseline_sha256" in domain and domain.get("baseline_sha256") is not None and not _is_hex64(domain.get("baseline_sha256")):
                    errors.append(_err(code, "domain.baseline_sha256 must be sha256 or null", f"{loc}/domain/baseline_sha256"))
        if kind == "shared_domain" and not isinstance(domain, Mapping):
            errors.append(_err(code, "shared_domain requires domain object", f"{loc}/domain"))
        after = item.get("active_after_sha256")
        if after is not None and not _is_hex64(after):
            errors.append(_err(code, "active_after_sha256 must be sha256 or null", f"{loc}/active_after_sha256"))
        reconstruct = item.get("reconstruct")
        if reconstruct is not None and reconstruct not in ACTIVE_EXPECTED_RECONSTRUCTS:
            errors.append(_err(code, "active_expected.reconstruct invalid", f"{loc}/reconstruct"))
        if ok and isinstance(role, str):
            key = (path, role)
            if key in seen:
                errors.append(_err(code, "duplicate active_expected (path, role)", f"{loc}/path"))
            seen.add(key)
    return errors


# ---------------------------------------------------------------------------
# Marker / no-ring summary hash
# ---------------------------------------------------------------------------


def summary_sha256_no_ring(body_bytes: bytes | str, marker: Mapping[str, Any]) -> str:
    """Compute the no-ring summary hash over body and marker minus self field."""
    if isinstance(body_bytes, str):
        body = body_bytes.encode("utf-8")
    elif isinstance(body_bytes, (bytes, bytearray)):
        body = bytes(body_bytes)
    else:
        raise TypeError("body_bytes must be bytes or str")
    if not isinstance(marker, Mapping):
        raise TypeError("marker must be a mapping")
    marker_minus_self = {key: value for key, value in marker.items() if key != "summary_sha256"}
    payload = {
        "schema": MARKER_SCHEMA,
        "body_sha256": sha256_bytes(body),
        "body_bytes": len(body),
        "marker": marker_minus_self,
    }
    return sha256_canonical(payload)


def render_marker(marker: Mapping[str, Any]) -> str:
    """Render a marker object as one single-line comment (no trailing newline)."""
    if not isinstance(marker, Mapping):
        raise TypeError("marker must be a mapping")
    text = canonical_json(dict(marker)).decode("utf-8")
    return f"{MARKER_PREFIX}{text}{MARKER_SUFFIX}"


def parse_marker(text: bytes | str) -> dict:
    """Parse the archive marker line out of a markdown stub.

    Returns ``{"ok": True, "marker": dict, "body_bytes": bytes,
    "marker_line": int, "marker_line_no": int}`` or
    ``{"ok": False, "errors": [...]}``.  Exactly one marker line is required;
    the body excludes that complete line (including its line ending).
    """
    code = E_ARCHIVE_PACKAGE_CORRUPT
    if isinstance(text, str):
        raw = text.encode("utf-8")
    elif isinstance(text, (bytes, bytearray)):
        raw = bytes(text)
    else:
        return {"ok": False, "errors": [_err(code, "marker input must be bytes or str")]}
    lines = raw.splitlines(keepends=True)
    found: list[tuple[int, bytes, bytes]] = []
    for index, line in enumerate(lines):
        stripped = line.rstrip(b"\r\n")
        if stripped.lstrip().startswith(MARKER_PREFIX.encode("utf-8")):
            found.append((index, line, stripped))
    if not found:
        return {"ok": False, "errors": [_err(code, "no archive marker line found")]}
    if len(found) > 1:
        return {
            "ok": False,
            "errors": [_err(code, "multiple archive marker lines found", f"line:{found[1][0] + 1}")],
        }
    index, line, stripped = found[0]
    inner = stripped.decode("utf-8", errors="strict").strip()
    if not inner.startswith(MARKER_PREFIX) or not inner.endswith(MARKER_SUFFIX):
        return {"ok": False, "errors": [_err(code, "malformed archive marker line", f"line:{index + 1}")]}
    payload = inner[len(MARKER_PREFIX):-len(MARKER_SUFFIX)].strip()
    try:
        marker = json.loads(payload)
    except (ValueError, TypeError) as exc:
        return {"ok": False, "errors": [_err(code, f"marker JSON invalid: {exc}", f"line:{index + 1}")]}
    if not isinstance(marker, dict):
        return {"ok": False, "errors": [_err(code, "marker JSON must be object", f"line:{index + 1}")]}
    body = b"".join(part for i, part in enumerate(lines) if i != index)
    return {
        "ok": True,
        "marker": marker,
        "body_bytes": body,
        "marker_line": index + 1,
    }


def validate_marker(
    marker: Any,
    *,
    body_bytes: bytes | str | None = None,
    expected: Mapping[str, Any] | None = None,
) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_MANIFEST_MISMATCH
    if isinstance(marker, (bytes, bytearray, str)):
        parsed = parse_marker(marker)
        if not parsed.get("ok"):
            return list(parsed.get("errors") or [])
        marker = parsed["marker"]
        if body_bytes is None:
            body_bytes = parsed["body_bytes"]
    if not isinstance(marker, Mapping):
        return [_err(code, "marker must be an object")]
    keys = set(marker.keys())
    required = set(MARKER_REQUIRED_FIELDS)
    for missing in sorted(required - keys):
        errors.append(_err(code, f"marker missing field {missing!r}", missing))
    for unknown in sorted(keys - required):
        errors.append(_err(code, f"marker unknown field {unknown!r}", unknown))
    errors.extend(_scan_forbidden_keys(marker, "marker", error_code=code))
    if not _is_int(marker.get("schema")) or marker.get("schema") != 1:
        errors.append(_err(code, "marker.schema must be integer 1", "schema"))
    package = marker.get("package")
    if not isinstance(package, str) or _package_type_of_path(package) is None:
        errors.append(_err(code, "marker.package must be a valid package path", "package"))
    for key in ("manifest_sha256", "original_sha256", "summary_sha256"):
        if not _is_hex64(marker.get(key)):
            errors.append(_err(code, f"marker.{key} must be sha256", key))
    if not _is_iso8601(marker.get("archived_at")):
        errors.append(_err(code, "marker.archived_at must be ISO8601", "archived_at"))
    if marker.get("verification_status") not in ("verified", "unverified"):
        errors.append(_err(code, "marker.verification_status invalid", "verification_status"))
    if body_bytes is not None and not errors:
        try:
            expected_hash = summary_sha256_no_ring(body_bytes, marker)
        except TypeError as exc:
            errors.append(_err(code, f"summary hash input invalid: {exc}", "summary_sha256"))
        else:
            if marker.get("summary_sha256") != expected_hash:
                errors.append(_err(code, "marker.summary_sha256 mismatch", "summary_sha256"))
    if expected is not None:
        if not isinstance(expected, Mapping):
            errors.append(_err(code, "expected marker binding must be an object", "expected"))
        else:
            for key, value in expected.items():
                if marker.get(key) != value:
                    errors.append(_err(code, f"marker.{key} mismatch expected", str(key)))
    return errors


def verify_marker(text: bytes | str, *, expected: Mapping[str, Any] | None = None) -> list[dict]:
    return validate_marker(text, expected=expected)


# ---------------------------------------------------------------------------
# Archive reference
# ---------------------------------------------------------------------------


def validate_archive_ref(ref: Any) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_PACKAGE_CORRUPT
    if not isinstance(ref, Mapping):
        return [_err(code, "archive_ref must be an object")]
    keys = set(ref.keys())
    required = set(ARCHIVE_REF_REQUIRED_FIELDS)
    allowed = required | set(ARCHIVE_REF_OPTIONAL_FIELDS)
    for missing in sorted(required - keys):
        errors.append(_err(code, f"archive_ref missing required field {missing!r}", missing))
    for unknown in sorted(keys - allowed):
        errors.append(_err(code, f"archive_ref unknown field {unknown!r}", unknown))
    errors.extend(_scan_forbidden_keys(ref, "archive_ref", error_code=code))
    if not _is_int(ref.get("schema_version")) or ref.get("schema_version") != 1:
        errors.append(_err(code, "archive_ref.schema_version must be integer 1", "schema_version"))
    package_type = ref.get("package_type")
    if package_type not in PACKAGE_TYPES:
        errors.append(_err(code, "archive_ref.package_type invalid", "package_type"))
    package = ref.get("package")
    if package_type in PACKAGE_TYPES:
        if not isinstance(package, str) or _PACKAGE_RE[package_type].match(package) is None:
            errors.append(_err(code, "archive_ref.package invalid for package_type", "package"))
    elif not isinstance(package, str) or _safe_rel(package)[0] is False:
        errors.append(_err(code, "archive_ref.package invalid", "package"))
    if not _is_hex64(ref.get("manifest_sha256")):
        errors.append(_err(code, "archive_ref.manifest_sha256 must be sha256", "manifest_sha256"))
    if not _is_iso8601(ref.get("archived_at")):
        errors.append(_err(code, "archive_ref.archived_at must be ISO8601", "archived_at"))
    if ref.get("verification_status") not in ("verified", "unverified"):
        errors.append(_err(code, "archive_ref.verification_status invalid", "verification_status"))
    if "original_sha256" in ref and ref.get("original_sha256") is not None and not _is_hex64(ref.get("original_sha256")):
        errors.append(_err(code, "archive_ref.original_sha256 must be sha256 or null", "original_sha256"))
    if "unaccepted_archive" in ref and ref.get("unaccepted_archive") is not None and not isinstance(ref.get("unaccepted_archive"), bool):
        errors.append(_err(code, "archive_ref.unaccepted_archive must be boolean or null", "unaccepted_archive"))
    if "entry_id" in ref and ref.get("entry_id") is not None and not _is_nonempty_str(ref.get("entry_id")):
        errors.append(_err(code, "archive_ref.entry_id must be nonempty string or null", "entry_id"))
    if "original_entry_sha256" in ref and ref.get("original_entry_sha256") is not None and not _is_hex64(ref.get("original_entry_sha256")):
        errors.append(_err(code, "archive_ref.original_entry_sha256 must be sha256 or null", "original_entry_sha256"))
    if "archive_path" in ref and ref.get("archive_path") is not None:
        ok, reason = _safe_rel(ref.get("archive_path"))
        if not ok:
            errors.append(_err(code, f"archive_ref.archive_path invalid: {reason}", "archive_path"))
    return errors


# ---------------------------------------------------------------------------
# Archive log event / overlay
# ---------------------------------------------------------------------------


def _items_summary_errors(items_summary: Any, locator: str) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_LOG_CHAIN
    if not isinstance(items_summary, list):
        return [_err(code, "items_summary must be a list", locator)]
    sort_keys: list[tuple[str, str]] = []
    expected_ids: list[str] = []
    for index, entry in enumerate(items_summary):
        eloc = f"{locator}/{index}"
        if not isinstance(entry, Mapping):
            errors.append(_err(code, "items_summary entry must be object", eloc))
            continue
        required = {"id", "role", "original_path", "archive_path", "sha256", "size"}
        ekeys = set(entry.keys())
        for missing in sorted(required - ekeys):
            errors.append(_err(code, f"items_summary missing {missing!r}", f"{eloc}/{missing}"))
        for unknown in sorted(ekeys - required):
            errors.append(_err(code, f"items_summary unknown {unknown!r}", f"{eloc}/{unknown}"))
        errors.extend(_scan_forbidden_keys(entry, eloc, error_code=code))
        if not isinstance(entry.get("id"), str) or _ITEM_ID_RE.match(entry.get("id", "")) is None:
            errors.append(_err(code, "items_summary id invalid", f"{eloc}/id"))
        if entry.get("role") not in ITEM_ROLES:
            errors.append(_err(code, "items_summary role invalid", f"{eloc}/role"))
        for key in ("original_path", "archive_path"):
            ok, reason = _safe_rel(entry.get(key))
            if not ok:
                errors.append(_err(code, f"items_summary {key} invalid: {reason}", f"{eloc}/{key}"))
        if not _is_hex64(entry.get("sha256")):
            errors.append(_err(code, "items_summary sha256 invalid", f"{eloc}/sha256"))
        if not _is_int(entry.get("size"), minimum=0):
            errors.append(_err(code, "items_summary size invalid", f"{eloc}/size"))
        if isinstance(entry.get("role"), str) and isinstance(entry.get("archive_path"), str):
            sort_keys.append((entry["role"], entry["archive_path"]))
        if isinstance(entry.get("id"), str):
            expected_ids.append(make_item_id(index + 1))
    if sort_keys and sort_keys != sorted(sort_keys):
        errors.append(_err(code, "items_summary must be sorted by (role, archive_path)", locator))
    actual_ids = [entry.get("id") for entry in items_summary if isinstance(entry, Mapping)]
    if actual_ids and actual_ids != expected_ids:
        errors.append(_err(code, "items_summary ids must be sequential it-0001..", locator))
    return errors


def _validate_overlay(
    overlay: Any,
    *,
    locator: str,
    event_package_type: Any,
    event_package: Any,
    event_seq: Any,
    event_approval: Any,
) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_LOG_CHAIN
    if not isinstance(overlay, Mapping):
        return [_err(code, "resummarize_overlay must be object", locator)]
    okeys = set(overlay.keys())
    allowed = set(OVERLAY_FIELDS)
    for missing in sorted(allowed - okeys):
        errors.append(_err(code, f"overlay missing field {missing!r}", f"{locator}/{missing}"))
    for unknown in sorted(okeys - allowed):
        errors.append(_err(code, f"overlay unknown field {unknown!r}", f"{locator}/{unknown}"))
    errors.extend(_scan_forbidden_keys(overlay, locator, error_code=code))
    if not _is_int(overlay.get("schema_version")) or overlay.get("schema_version") != 1:
        errors.append(_err(code, "overlay.schema_version must be 1", f"{locator}/schema_version"))
    if overlay.get("package_type") not in ("phase", "history"):
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "overlay.package_type invalid", f"{locator}/package_type"))
    elif overlay.get("package_type") != event_package_type:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "overlay.package_type must match event", f"{locator}/package_type"))
    for key in ("parent_event_seq", "expected_event_seq"):
        if not _is_int(overlay.get(key), minimum=1):
            errors.append(_err(code, f"overlay.{key} must be positive integer", f"{locator}/{key}"))
    if _is_int(overlay.get("parent_event_seq")) and _is_int(overlay.get("expected_event_seq")):
        if overlay["parent_event_seq"] >= overlay["expected_event_seq"]:
            errors.append(_err(code, "overlay.parent_event_seq must precede expected_event_seq", f"{locator}/parent_event_seq"))
    if _is_int(event_seq) and _is_int(overlay.get("expected_event_seq")):
        if overlay["expected_event_seq"] != event_seq:
            errors.append(_err(code, "overlay.expected_event_seq must equal event seq", f"{locator}/expected_event_seq"))
    parent_sha = overlay.get("parent_overlay_sha256")
    if parent_sha is not None and not _is_hex64(parent_sha):
        errors.append(_err(code, "overlay.parent_overlay_sha256 must be sha256 or null", f"{locator}/parent_overlay_sha256"))
    for key in ("old_summary_sha256", "summary_sha256"):
        if not _is_hex64(overlay.get(key)):
            errors.append(_err(code, f"overlay.{key} must be sha256", f"{locator}/{key}"))
    pias = overlay.get("phase_index_active_summary_sha256")
    if pias is not None and not _is_hex64(pias):
        errors.append(_err(code, "overlay.phase_index_active_summary_sha256 must be sha256 or null", f"{locator}/phase_index_active_summary_sha256"))
    a_errs = _validate_approval(overlay.get("approval"), f"{locator}/approval")
    errors.extend(a_errs)
    if isinstance(event_approval, Mapping) and isinstance(overlay.get("approval"), Mapping):
        if overlay["approval"] != event_approval:
            errors.append(_err(code, "overlay.approval must equal event approval", f"{locator}/approval"))
    ae_errs = validate_active_expected(overlay.get("active_expected"))
    errors.extend(
        _err(e["error_code"], e["error"], f"{locator}/active_expected/{e['locator']}" if e.get("locator") else f"{locator}/active_expected")
        for e in ae_errs
    )
    return errors


def validate_archive_log_event(
    event: Any,
    prev: Any = None,
    expected_base: Any = None,
    expected_anchor: Any = None,
) -> list[dict]:
    """Validate one ARCHIVE-LOG event and its chain/base/anchor bindings.

    ``prev`` may be the previous event object, its event_sha256 string, or
    ``None`` (then the event must be seq 1).  ``expected_base`` may be
    ``{"seq": n, "event_sha256": ...}`` or
    ``{"base_log_seq": n, "base_log_head_sha256": ...}``.  ``expected_anchor``
    may be the ARCHIVE-HEAD object or ``{"seq": n, "event_sha256": ...}``.
    """
    errors: list[dict] = []
    code = E_ARCHIVE_LOG_CHAIN
    if not isinstance(event, Mapping):
        return [_err(code, "event must be an object")]
    keys = set(event.keys())
    required = set(ARCHIVE_LOG_REQUIRED_FIELDS)
    allowed = required | set(ARCHIVE_LOG_OPTIONAL_FIELDS)
    for missing in sorted(required - keys):
        errors.append(_err(E_ARCHIVE_PLAN_INVALID, f"event missing required field {missing!r}", missing))
    for unknown in sorted(keys - allowed):
        errors.append(_err(E_ARCHIVE_PLAN_INVALID, f"event unknown field {unknown!r}", unknown))
    errors.extend(_scan_forbidden_keys(event, "event", error_code=E_ARCHIVE_PLAN_INVALID))

    event_type = event.get("event_type")
    tx_kind = event.get("tx_kind")
    if event_type not in EVENT_TYPES:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "event_type invalid", "event_type"))
    if tx_kind not in TX_KINDS:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "tx_kind invalid", "tx_kind"))
    if event_type in EVENT_TYPES and tx_kind in TX_KINDS and tx_kind != event_type:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "tx_kind must equal event_type", "tx_kind"))
    package_type = event.get("package_type")
    if package_type not in PACKAGE_TYPES:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "package_type invalid", "package_type"))
    elif event_type in EVENT_TYPE_TO_PACKAGE_TYPE and package_type != EVENT_TYPE_TO_PACKAGE_TYPE[event_type]:
        errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "event_type/package_type family mismatch", "package_type"))
    package = event.get("package")
    if package_type in PACKAGE_TYPES:
        if not isinstance(package, str) or _PACKAGE_RE[package_type].match(package) is None:
            errors.append(_err(
                E_ARCHIVE_EVENT_FAMILY,
                "event package path does not match package_type/family",
                "package",
            ))

    seq = event.get("seq")
    if not _is_int(seq, minimum=1):
        errors.append(_err(code, "seq must be positive integer", "seq"))
    prev_sha = event.get("prev_event_sha256")
    if seq == 1:
        if prev_sha is not None:
            errors.append(_err(code, "seq 1 prev_event_sha256 must be null", "prev_event_sha256"))
    elif _is_int(seq, minimum=2):
        if not _is_hex64(prev_sha):
            errors.append(_err(code, "seq>1 prev_event_sha256 must be sha256", "prev_event_sha256"))
    elif prev_sha is not None and not _is_hex64(prev_sha):
        errors.append(_err(code, "prev_event_sha256 must be sha256 or null", "prev_event_sha256"))
    event_sha = event.get("event_sha256")
    if not _is_hex64(event_sha):
        errors.append(_err(code, "event_sha256 must be sha256", "event_sha256"))
    else:
        try:
            recomputed = compute_event_sha256(event)
        except (TypeError, ValueError) as exc:
            errors.append(_err(code, f"event canonical hash failed: {exc}", "event_sha256"))
        else:
            if recomputed != event_sha:
                errors.append(_err(code, "event_sha256 does not match event body", "event_sha256"))
    if not _is_iso8601(event.get("ts")):
        errors.append(_err(code, "ts must be ISO8601", "ts"))
    if not _is_nonempty_str(event.get("tx_id")):
        errors.append(_err(code, "tx_id must be nonempty string", "tx_id"))
    if not _is_hex64(event.get("plan_sha256")):
        errors.append(_err(code, "plan_sha256 must be sha256", "plan_sha256"))
    approval = event.get("approval")
    errors.extend(_validate_approval(approval, "approval"))
    if isinstance(approval, Mapping) and isinstance(event.get("plan_sha256"), str):
        if approval.get("plan_sha256") != event.get("plan_sha256"):
            errors.append(_err(E_ARCHIVE_APPROVAL_MISSING, "approval.plan_sha256 must equal event.plan_sha256", "approval/plan_sha256"))
    for key in ("manifest_core_sha256", "manifest_file_sha256", "active_expected_sha256"):
        if not _is_hex64(event.get(key)):
            errors.append(_err(code, f"{key} must be sha256", key))
    base_seq = event.get("base_log_seq")
    base_head = event.get("base_log_head_sha256")
    if not _is_int(base_seq, minimum=0):
        errors.append(_err(code, "base_log_seq must be non-negative integer", "base_log_seq"))
    elif _is_int(seq, minimum=1) and base_seq != seq - 1:
        errors.append(_err(code, "base_log_seq must equal seq-1", "base_log_seq"))
    if seq == 1:
        if base_head is not None:
            errors.append(_err(code, "base_log_head_sha256 must be null for seq 1", "base_log_head_sha256"))
    else:
        if not _is_hex64(base_head):
            errors.append(_err(code, "base_log_head_sha256 must be sha256", "base_log_head_sha256"))
        if prev_sha is not None and base_head != prev_sha:
            errors.append(_err(code, "base_log_head_sha256 must equal prev_event_sha256", "base_log_head_sha256"))

    # prev binding
    if prev is None:
        if _is_int(seq, minimum=1) and seq != 1:
            errors.append(_err(code, "prev event required for seq>1", "prev_event_sha256"))
    elif isinstance(prev, Mapping):
        pseq = prev.get("seq")
        psha = prev.get("event_sha256")
        if not _is_int(pseq, minimum=1):
            errors.append(_err(code, "prev event seq invalid", "prev"))
        elif _is_int(seq, minimum=1) and seq != pseq + 1:
            errors.append(_err(code, "seq must equal prev.seq+1", "seq"))
        if not _is_hex64(psha):
            errors.append(_err(code, "prev event_sha256 invalid", "prev"))
        elif isinstance(event_sha, str) and prev_sha != psha:
            errors.append(_err(code, "prev_event_sha256 must equal prev.event_sha256", "prev_event_sha256"))
        prev_family = prev.get("event_type") in EVENT_TYPE_TO_PACKAGE_TYPE
        cur_family = event_type in EVENT_TYPE_TO_PACKAGE_TYPE
        if prev_family and cur_family and prev.get("package") == package:
            if (
                prev.get("package_type") != package_type
                or EVENT_TYPE_TO_PACKAGE_TYPE.get(prev.get("event_type")) != EVENT_TYPE_TO_PACKAGE_TYPE.get(event_type)
            ):
                errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "same-package cross-family append rejected", "package"))
    elif isinstance(prev, str):
        if not _is_hex64(prev):
            errors.append(_err(code, "prev must be sha256 string or event", "prev"))
        elif prev_sha != prev:
            errors.append(_err(code, "prev_event_sha256 must equal prev", "prev_event_sha256"))
        if _is_int(seq, minimum=1) and seq == 1:
            errors.append(_err(code, "seq 1 cannot have prev event", "prev"))
    else:
        errors.append(_err(code, "prev must be event object, sha256 string, or null", "prev"))

    if expected_base is not None:
        if not isinstance(expected_base, Mapping):
            errors.append(_err(code, "expected_base must be object", "expected_base"))
        else:
            exp_seq = expected_base.get("base_log_seq", expected_base.get("seq"))
            exp_head = expected_base.get("base_log_head_sha256", expected_base.get("event_sha256"))
            if exp_seq is not None and exp_seq != base_seq:
                errors.append(_err(code, "base_log_seq mismatch expected_base", "base_log_seq"))
            if "base_log_head_sha256" in expected_base or "event_sha256" in expected_base:
                if exp_head != base_head:
                    errors.append(_err(code, "base_log_head_sha256 mismatch expected_base", "base_log_head_sha256"))
            if "seq" in expected_base and not _is_int(exp_seq, minimum=0):
                errors.append(_err(code, "expected_base.seq invalid", "expected_base"))
    if expected_anchor is not None:
        if not isinstance(expected_anchor, Mapping):
            errors.append(_err(E_ARCHIVE_HEAD_MISMATCH, "expected_anchor must be object", "expected_anchor"))
        else:
            if "schema_version" in expected_anchor and expected_anchor.get("schema_version") != 1:
                errors.append(_err(E_ARCHIVE_HEAD_MISMATCH, "anchor.schema_version must be 1", "expected_anchor/schema_version"))
            if expected_anchor.get("seq") != seq:
                errors.append(_err(E_ARCHIVE_HEAD_MISMATCH, "anchor.seq must equal event seq", "expected_anchor/seq"))
            if expected_anchor.get("event_sha256") != event_sha:
                errors.append(_err(E_ARCHIVE_HEAD_MISMATCH, "anchor.event_sha256 must equal event event_sha256", "expected_anchor/event_sha256"))

    phase = event.get("phase")
    if package_type == "records":
        if phase is not None:
            errors.append(_err(code, "records event phase must be null", "phase"))
    elif package_type == "phase":
        if not isinstance(phase, str) or _NN_RE.match(phase) is None:
            errors.append(_err(code, "phase event phase must be NN", "phase"))
    elif package_type == "history":
        if phase is not None and (not isinstance(phase, str) or _NN_RE.match(phase) is None):
            errors.append(_err(code, "history event phase must be null or NN", "phase"))

    verification_status = event.get("verification_status")
    if event_type in SPECIAL_EVENT_TYPES:
        if verification_status is not None and verification_status not in ("verified", "unverified"):
            errors.append(_err(code, "verification_status invalid", "verification_status"))
    elif verification_status not in ("verified", "unverified"):
        errors.append(_err(code, "verification_status must be verified|unverified", "verification_status"))
    unaccepted = event.get("unaccepted_archive")
    if not isinstance(unaccepted, bool):
        errors.append(_err(code, "unaccepted_archive must be boolean", "unaccepted_archive"))
    elif unaccepted and package_type != "phase":
        errors.append(_err(code, "unaccepted_archive must be false for non-phase events", "unaccepted_archive"))

    items_summary = event.get("items_summary")
    errors.extend(_items_summary_errors(items_summary, "items_summary"))
    original_paths = event.get("original_paths")
    if not isinstance(original_paths, list) or any(not isinstance(x, str) for x in original_paths):
        errors.append(_err(code, "original_paths must be list of strings", "original_paths"))
    elif original_paths != sorted(set(original_paths)):
        errors.append(_err(code, "original_paths must be sorted unique", "original_paths"))
    elif event_type in EVENT_TYPE_TO_PACKAGE_TYPE and isinstance(items_summary, list):
        expected_paths = sorted({
            entry.get("original_path")
            for entry in items_summary
            if isinstance(entry, Mapping) and isinstance(entry.get("original_path"), str)
        })
        if original_paths != expected_paths:
            errors.append(_err(code, "original_paths must match items_summary", "original_paths"))

    state = event.get("state")
    if state not in EVENT_STATES:
        errors.append(_err(code, "state invalid", "state"))
    elif event_type in EVENT_STATE_MAP and state not in EVENT_STATE_MAP[event_type]:
        errors.append(_err(code, "state does not match event_type mapping", "state"))

    # optional fields
    overlay = event.get("resummarize_overlay")
    is_resummarize = event_type in ("archive_resummarize", "history_resummarize")
    if is_resummarize and overlay is None:
        errors.append(_err(code, "resummarize event requires resummarize_overlay", "resummarize_overlay"))
    if overlay is not None:
        if not is_resummarize:
            errors.append(_err(E_ARCHIVE_EVENT_FAMILY, "resummarize_overlay only allowed on resummarize events", "resummarize_overlay"))
        else:
            errors.extend(
                _validate_overlay(
                    overlay,
                    locator="resummarize_overlay",
                    event_package_type=package_type,
                    event_package=package,
                    event_seq=seq,
                    event_approval=approval,
                )
            )
            if isinstance(overlay, Mapping):
                if "old_summary_sha256" in event and event.get("old_summary_sha256") != overlay.get("old_summary_sha256"):
                    errors.append(_err(code, "old_summary_sha256 must match overlay", "old_summary_sha256"))
                if "summary_sha256" in event and event.get("summary_sha256") != overlay.get("summary_sha256"):
                    errors.append(_err(code, "summary_sha256 must match overlay", "summary_sha256"))
    for key in ("old_summary_sha256", "summary_sha256"):
        if key in event:
            if package_type == "records":
                errors.append(_err(E_ARCHIVE_EVENT_FAMILY, f"{key} not allowed on records events", key))
            elif not _is_hex64(event.get(key)):
                errors.append(_err(code, f"{key} must be sha256", key))
    if is_resummarize and ("old_summary_sha256" not in event or "summary_sha256" not in event):
        errors.append(_err(code, "resummarize event requires old_summary_sha256 and summary_sha256", "summary_sha256"))
    if "quarantine_path" in event:
        ok, reason = _safe_rel(event.get("quarantine_path"))
        if not ok:
            errors.append(_err(code, f"quarantine_path invalid: {reason}", "quarantine_path"))
    for key in ("repair_prefix_seq", "repair_prefix_event_sha256"):
        if key in event:
            if event_type != "archive_log_repair":
                errors.append(_err(E_ARCHIVE_EVENT_FAMILY, f"{key} only allowed on archive_log_repair", key))
            if key == "repair_prefix_seq":
                if not _is_int(event.get(key), minimum=0):
                    errors.append(_err(code, "repair_prefix_seq must be non-negative integer", key))
            else:
                val = event.get(key)
                seq_val = event.get("repair_prefix_seq")
                if val is None:
                    if seq_val != 0:
                        errors.append(_err(code, "repair_prefix_event_sha256 may be null only when seq 0", key))
                elif not _is_hex64(val):
                    errors.append(_err(code, "repair_prefix_event_sha256 must be sha256 or null", key))
    if event_type == "archive_log_repair":
        if "repair_prefix_seq" not in event or "repair_prefix_event_sha256" not in event:
            errors.append(_err(code, "archive_log_repair requires repair_prefix_seq and repair_prefix_event_sha256", "repair_prefix_seq"))
    return errors


# ---------------------------------------------------------------------------
# Plan envelope
# ---------------------------------------------------------------------------


def validate_plan_envelope(plan: Any) -> list[dict]:
    errors: list[dict] = []
    code = E_ARCHIVE_PLAN_INVALID
    if not isinstance(plan, Mapping):
        return [_err(code, "plan must be an object")]
    keys = set(plan.keys())
    for missing in sorted(set(PLAN_COMMON_FIELDS) - keys):
        errors.append(_err(code, f"plan missing required field {missing!r}", missing))
    errors.extend(_scan_forbidden_keys(plan, "plan", error_code=code))
    if not _is_int(plan.get("schema_version")) or plan.get("schema_version") != 1:
        errors.append(_err(code, "plan.schema_version must be integer 1", "schema_version"))
    package_type = plan.get("package_type")
    plan_type = plan.get("plan_type")
    tx_kind = plan.get("tx_kind")
    if package_type not in PACKAGE_TYPES:
        errors.append(_err(code, "plan.package_type invalid", "package_type"))
    if tx_kind not in TX_KINDS:
        errors.append(_err(code, "plan.tx_kind invalid", "tx_kind"))
    if package_type in PLAN_TYPES_BY_PACKAGE:
        if plan_type not in PLAN_TYPES_BY_PACKAGE[package_type]:
            errors.append(_err(code, "plan.plan_type invalid for package_type", "plan_type"))
        elif PLAN_TYPE_TO_TX_KIND.get(plan_type) != tx_kind:
            errors.append(_err(code, "plan.plan_type/tx_kind mismatch", "tx_kind"))
    plan_sha = plan.get("plan_sha256")
    if not _is_hex64(plan_sha):
        errors.append(_err(code, "plan.plan_sha256 must be sha256", "plan_sha256"))
    else:
        try:
            expected = compute_plan_sha256(plan)
        except (TypeError, ValueError) as exc:
            errors.append(_err(code, f"plan canonical hash failed: {exc}", "plan_sha256"))
        else:
            if expected != plan_sha:
                errors.append(_err(E_ARCHIVE_PLAN_HASH_MISMATCH, "plan_sha256 mismatch plan body", "plan_sha256"))
    if not isinstance(plan.get("base"), Mapping):
        errors.append(_err(code, "plan.base must be an object", "base"))
    if not isinstance(plan.get("preflight"), Mapping):
        errors.append(_err(code, "plan.preflight must be an object", "preflight"))
    target_package = plan.get("target_package")
    if package_type in PACKAGE_TYPES:
        if not isinstance(target_package, str) or _PACKAGE_RE[package_type].match(target_package) is None:
            errors.append(_err(code, "plan.target_package invalid for package_type", "target_package"))
    elif not isinstance(target_package, str) or not target_package:
        errors.append(_err(code, "plan.target_package invalid", "target_package"))
    items = plan.get("items")
    if not isinstance(items, list):
        errors.append(_err(code, "plan.items must be a list", "items"))
    else:
        for index, item in enumerate(items):
            for e in validate_item(item):
                errors.append(_err(e["error_code"], e["error"], f"items/{index}/{e['locator']}" if e.get("locator") else f"items/{index}"))
    target_bytes = plan.get("target_bytes")
    if isinstance(target_bytes, list):
        for index, entry in enumerate(target_bytes):
            loc = f"target_bytes/{index}"
            if not isinstance(entry, Mapping):
                errors.append(_err(code, "target_bytes entry must be object", loc))
                continue
            errors.extend(_scan_forbidden_keys(entry, loc, error_code=code))
            if not _is_nonempty_str(entry.get("path")):
                errors.append(_err(code, "target_bytes.path must be nonempty string", f"{loc}/path"))
            if "sha256" in entry and not _is_hex64(entry.get("sha256")):
                errors.append(_err(code, "target_bytes.sha256 must be sha256", f"{loc}/sha256"))
    elif not isinstance(target_bytes, Mapping):
        errors.append(_err(code, "target_bytes must be list or object", "target_bytes"))
    else:
        errors.extend(_scan_forbidden_keys(target_bytes, "target_bytes", error_code=code))
    summary_plan = plan.get("summary_plan")
    if summary_plan is not None and not isinstance(summary_plan, Mapping):
        errors.append(_err(code, "summary_plan must be object or null", "summary_plan"))
    payload = plan.get("history_plan_payload")
    if package_type == "history":
        if not isinstance(payload, Mapping):
            errors.append(_err(code, "history plan requires history_plan_payload object", "history_plan_payload"))
        else:
            for missing in sorted(set(HISTORY_PAYLOAD_REQUIRED_KEYS) - set(payload.keys())):
                errors.append(_err(code, f"history_plan_payload missing {missing!r}", f"history_plan_payload/{missing}"))
            if payload.get("history_kind") not in HISTORY_PLAN_KINDS:
                errors.append(_err(code, "history_plan_payload.history_kind invalid", "history_plan_payload/history_kind"))
    elif payload is not None:
        errors.append(_err(code, "history_plan_payload only allowed for package_type=history", "history_plan_payload"))
    return errors


def history_plan_type_for_op(op: Any) -> str | None:
    """Return the frozen history plan_type/event_type for a CLI ``--op`` value."""
    if not isinstance(op, str):
        return None
    return HISTORY_PLAN_OP_MAP.get(op)


def _normalize_provider_errors(result: Any) -> list[dict]:
    if result is None or result is False:
        return []
    if isinstance(result, Mapping):
        if result.get("ok") is True and not result.get("errors"):
            return []
        if "error_code" in result:
            return [{
                "error_code": result.get("error_code") or E_ARCHIVE_PLAN_INVALID,
                "error": result.get("error") or result.get("message") or "history provider rejected plan",
                "locator": result.get("locator"),
                "locators": list(result.get("locators") or ([result.get("locator")] if result.get("locator") else [])),
            }]
        if result.get("errors"):
            return _normalize_provider_errors(result.get("errors"))
        return [_err(E_ARCHIVE_PLAN_INVALID, str(result))]
    if isinstance(result, (list, tuple)):
        errors: list[dict] = []
        for entry in result:
            if isinstance(entry, Mapping):
                errors.append({
                    "error_code": entry.get("error_code") or E_ARCHIVE_PLAN_INVALID,
                    "error": entry.get("error") or entry.get("message") or "history provider error",
                    "locator": entry.get("locator"),
                    "locators": list(entry.get("locators") or []),
                })
            else:
                errors.append(_err(E_ARCHIVE_PLAN_INVALID, str(entry)))
        return errors
    if result:
        return [_err(E_ARCHIVE_PLAN_INVALID, str(result))]
    return []


def validate_history_plan_envelope(
    plan: Any,
    provider: Any = None,
    *,
    root: Any = None,
) -> list[dict]:
    """Validate a shared Part6/7 history plan envelope with a provider hook.

    Structural validation runs first; an absent or invalid provider fails
    closed with ``E_HISTORY_PROVIDER_UNAVAILABLE``.  When a provider is given,
    ``provider.validate_history_plan(root, plan)`` is called and any returned
    errors are normalized into stable error dicts.  This pure contract stub
    never imports Part 7 production code.
    """
    errors = validate_plan_envelope(plan)
    if isinstance(plan, Mapping):
        if plan.get("package_type") != "history":
            errors.append(_err(
                E_ARCHIVE_EVENT_FAMILY,
                "history plan package_type must be history",
                "package_type",
            ))
        if plan.get("plan_type") not in (
            "history_apply", "history_restore", "history_resummarize"
        ):
            errors.append(_err(
                E_ARCHIVE_EVENT_FAMILY,
                "history plan_type must be history_apply|history_restore|history_resummarize",
                "plan_type",
            ))
        if plan.get("tx_kind") not in (
            "history_apply", "history_restore", "history_resummarize"
        ):
            errors.append(_err(
                E_ARCHIVE_EVENT_FAMILY,
                "history plan tx_kind must be history_* and equal plan_type",
                "tx_kind",
            ))
    if provider is None:
        errors.append(_err(
            E_HISTORY_PROVIDER_UNAVAILABLE,
            "history plan provider unavailable",
            "provider",
        ))
        return errors
    validate_fn = getattr(provider, "validate_history_plan", None)
    target_fn = getattr(provider, "compute_history_targets", None)
    if not callable(validate_fn) or not callable(target_fn):
        errors.append(_err(
            E_HISTORY_PROVIDER_UNAVAILABLE,
            "history plan provider is invalid (missing provider methods)",
            "provider",
        ))
        return errors
    try:
        result = validate_fn(root, plan)
    except Exception as exc:  # noqa: BLE001 - provider boundary is fail-closed
        errors.append(_err(
            E_HISTORY_PROVIDER_UNAVAILABLE,
            f"history plan provider raised: {type(exc).__name__}: {exc}",
            "provider",
        ))
        return errors
    errors.extend(_normalize_provider_errors(result))
    return errors


# ---------------------------------------------------------------------------
# Archive path classification
# ---------------------------------------------------------------------------


def _lstat_optional(path: Path) -> os.stat_result | None:
    try:
        return os.lstat(path)
    except OSError:
        return None


def _old_plan_layout(entry_path: Path) -> bool:
    """Shallow check for the legacy plan-package layout (never recurses)."""
    st = _lstat_optional(entry_path)
    if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return False
    try:
        with os.scandir(entry_path) as iterator:
            names = {child.name for child in iterator}
    except OSError:
        return False
    return bool(names & {"code", "derivation", "run", "reviews", "candidates"})


def _history_root_has_valid_package(entry_path: Path) -> bool:
    st = _lstat_optional(entry_path)
    if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return False
    try:
        with os.scandir(entry_path) as iterator:
            for child in iterator:
                if _RECORDS_CHILD_RE.match(child.name) and not child.is_symlink():
                    return True
    except OSError:
        return False
    return False


def _archive_result(
    *,
    ok: bool,
    kind: str,
    rel: str | None,
    project_path: str | None,
    package: str | None = None,
    package_type: str | None = None,
    is_package: bool = False,
    read_only: bool = True,
    legacy: bool = False,
    symlink: bool = False,
    entry_path: Path | None = None,
    st: os.stat_result | None = None,
    error_code: str | None = None,
    error: str | None = None,
) -> dict:
    result = {
        "ok": ok,
        "kind": kind,
        "path": rel,
        "project_path": project_path,
        "name": Path(rel).name if rel and rel != "<root>" else None,
        "package": package,
        "package_type": package_type,
        "is_package": is_package,
        "read_only": read_only,
        "legacy": legacy,
        "symlink": symlink,
        "follow_symlink": False,
        "exists": st is not None,
        "type": None,
        "size": None,
        "mode": None,
        "mtime_ns": None,
        "error_code": error_code,
        "error": error,
        "locators": [project_path] if project_path and error_code else [],
    }
    if st is not None:
        if stat.S_ISLNK(st.st_mode):
            result["type"] = "symlink"
        elif stat.S_ISDIR(st.st_mode):
            result["type"] = "directory"
        elif stat.S_ISREG(st.st_mode):
            result["type"] = "file"
        else:
            result["type"] = "special"
        result["size"] = st.st_size
        result["mode"] = stat.S_IMODE(st.st_mode)
        result["mtime_ns"] = st.st_mtime_ns
    return result


def classify_archived_path(root: str | os.PathLike[str], rel: str | os.PathLike[str]) -> dict:
    """Classify a path under ``PhysGo/archived/`` (metadata-only, no recursion).

    ``rel`` may be project-root-relative (``PhysGo/archived/...``),
    ``archived/...``, or archive-relative (``records/...``).  Symlinks are
    reported, never followed.  Legacy/manual/old-plan/removed paths are
    always read-only.
    """
    raw = str(rel)
    if not raw or "\x00" in raw or "\\" in raw:
        return _archive_result(ok=False, kind="escape", rel=None, project_path=raw,
                               error_code=E_ARCHIVE_PATH_ESCAPE, error="invalid path")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        return _archive_result(ok=False, kind="escape", rel=None, project_path=raw,
                               error_code=E_ARCHIVE_PATH_ESCAPE, error="absolute path rejected")
    raw = raw.rstrip("/")
    parts = raw.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return _archive_result(ok=False, kind="escape", rel=None, project_path=raw,
                               error_code=E_ARCHIVE_PATH_ESCAPE, error="dot/dotdot/empty segment rejected")
    if parts[0] == "PhysGo":
        if len(parts) < 2 or parts[1] != "archived":
            return _archive_result(ok=False, kind="outside", rel=None, project_path=raw,
                                   error_code=E_ARCHIVE_PATH_ESCAPE,
                                   error="path is outside PhysGo/archived")
        parts = parts[2:]
    elif parts[0] == "archived":
        parts = parts[1:]
    project_path = ARCHIVE_ROOT_REL
    archive_dir = Path(root) / "PhysGo" / "archived"
    if not parts:
        st = _lstat_optional(archive_dir)
        return _archive_result(
            ok=True, kind="archive_root", rel="", project_path=project_path,
            read_only=False, symlink=bool(st and stat.S_ISLNK(st.st_mode)),
            entry_path=archive_dir, st=st,
        )
    project_path = f"{ARCHIVE_ROOT_REL}/{'/'.join(parts)}"
    rel_path = "/".join(parts)
    first = parts[0]
    entry_path = archive_dir / first
    st = _lstat_optional(entry_path)
    symlink = bool(st and stat.S_ISLNK(st.st_mode))
    if symlink:
        # Never follow symlinks; classify by name as read-only legacy/unmanaged.
        if first.startswith("."):
            return _archive_result(ok=True, kind="hidden", rel=rel_path, project_path=project_path,
                                   read_only=True, symlink=True, entry_path=entry_path, st=st)
        if first == "removed":
            return _archive_result(ok=True, kind="removed", rel=rel_path, project_path=project_path,
                                   read_only=True, legacy=True, symlink=True, entry_path=entry_path, st=st)
        return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, symlink=True, entry_path=entry_path, st=st)
    if first.startswith(".physgo-") or first.startswith(".staging-") or first.startswith(".wal-staging-") or first.startswith(".quarantine-"):
        return _archive_result(ok=True, kind="hidden", rel=rel_path, project_path=project_path,
                               read_only=True, entry_path=entry_path, st=st)
    if first == "ARCHIVE-LOG.jsonl":
        return _archive_result(ok=True, kind="archive_log", rel=rel_path, project_path=project_path,
                               read_only=True, entry_path=entry_path, st=st)
    if first == "removed":
        return _archive_result(ok=True, kind="removed", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, entry_path=entry_path, st=st)
    if first == "records":
        if len(parts) == 1:
            pkg_type = "records"
            return _archive_result(ok=True, kind="new_records", rel=rel_path, project_path=project_path,
                                   package_type=pkg_type, read_only=False, entry_path=entry_path, st=st)
        child = parts[1]
        if _RECORDS_CHILD_RE.match(child):
            pkg = f"records/{child}"
            return _archive_result(ok=True, kind="new_records", rel=rel_path, project_path=project_path,
                                   package=pkg, package_type="records", is_package=True,
                                   read_only=False, entry_path=entry_path, st=st)
        return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, entry_path=entry_path, st=st)
    if first == "phases":
        if len(parts) == 1:
            return _archive_result(ok=True, kind="new_phase", rel=rel_path, project_path=project_path,
                                   package_type="phase", read_only=False, entry_path=entry_path, st=st)
        child = parts[1]
        if _PHASES_CHILD_RE.match(child):
            pkg = f"phases/{child}"
            return _archive_result(ok=True, kind="new_phase", rel=rel_path, project_path=project_path,
                                   package=pkg, package_type="phase", is_package=True,
                                   read_only=False, entry_path=entry_path, st=st)
        return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, entry_path=entry_path, st=st)
    if first == "history":
        if len(parts) == 1:
            if _history_root_has_valid_package(entry_path):
                return _archive_result(ok=True, kind="new_history", rel=rel_path, project_path=project_path,
                                       package_type="history", read_only=False, entry_path=entry_path, st=st)
            return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                                   read_only=True, legacy=True, entry_path=entry_path, st=st)
        child = parts[1]
        if _RECORDS_CHILD_RE.match(child):
            pkg = f"history/{child}"
            return _archive_result(ok=True, kind="new_history", rel=rel_path, project_path=project_path,
                                   package=pkg, package_type="history", is_package=True,
                                   read_only=False, entry_path=entry_path, st=st)
        return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, entry_path=entry_path, st=st)
    if _OLD_PLAN_DIR_RE.match(first):
        if _old_plan_layout(entry_path):
            pkg = first if len(parts) == 1 else None
            return _archive_result(ok=True, kind="old_plan_package", rel=rel_path, project_path=project_path,
                                   package=pkg, package_type=None, is_package=len(parts) == 1,
                                   read_only=True, legacy=True, entry_path=entry_path, st=st)
        return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                               read_only=True, legacy=True, entry_path=entry_path, st=st)
    return _archive_result(ok=True, kind="legacy_unmanaged", rel=rel_path, project_path=project_path,
                           read_only=True, legacy=True, entry_path=entry_path, st=st)


def classify_archive_root_entries(root: str | os.PathLike[str], *, cap: int | None = None) -> dict:
    """Classify top-level ``PhysGo/archived/`` entries without recursing."""
    limit = LEGACY_METADATA_SCAN_CAP if cap is None else cap
    if not _is_int(limit, minimum=1):
        return {
            "ok": False,
            "error_code": E_ARCHIVE_LIMIT,
            "error": "cap must be a positive integer",
            "locators": [ARCHIVE_ROOT_REL],
            "entries": [],
        }
    archive_dir = Path(root) / "PhysGo" / "archived"
    st = _lstat_optional(archive_dir)
    if st is None:
        return {
            "ok": True,
            "root": ARCHIVE_ROOT_REL,
            "exists": False,
            "entries": [],
            "count": 0,
            "counts": {},
            "truncated": False,
            "scan_cap": limit,
        }
    if stat.S_ISLNK(st.st_mode):
        return {
            "ok": False,
            "error_code": E_ARCHIVE_SYMLINK,
            "error": "PhysGo/archived is a symlink",
            "locators": [ARCHIVE_ROOT_REL],
            "entries": [],
            "exists": True,
            "truncated": False,
            "scan_cap": limit,
        }
    if not stat.S_ISDIR(st.st_mode):
        return {
            "ok": False,
            "error_code": E_ARCHIVE_PATH_ESCAPE,
            "error": "PhysGo/archived is not a directory",
            "locators": [ARCHIVE_ROOT_REL],
            "entries": [],
            "exists": True,
            "truncated": False,
            "scan_cap": limit,
        }
    entries: list[dict] = []
    truncated = False
    try:
        with os.scandir(archive_dir) as iterator:
            for child in iterator:
                if len(entries) >= limit:
                    truncated = True
                    break
                entries.append(classify_archived_path(root, f"PhysGo/archived/{child.name}"))
    except OSError as exc:
        return {
            "ok": False,
            "error_code": E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot scan archive root: {exc}",
            "locators": [ARCHIVE_ROOT_REL],
            "entries": [],
            "exists": True,
            "truncated": False,
            "scan_cap": limit,
        }
    entries.sort(key=lambda item: item.get("name") or "")
    counts: dict[str, int] = {}
    for entry in entries:
        counts[entry["kind"]] = counts.get(entry["kind"], 0) + 1
    result = {
        "ok": not truncated,
        "root": ARCHIVE_ROOT_REL,
        "exists": True,
        "entries": entries,
        "count": len(entries),
        "counts": counts,
        "truncated": truncated,
        "scan_cap": limit,
    }
    if truncated:
        result["error_code"] = E_ARCHIVE_LIMIT
        result["error"] = "archive root metadata scan cap exceeded"
        result["locators"] = [ARCHIVE_ROOT_REL]
    return result


def list_legacy_archive_metadata(root: str | os.PathLike[str], cap: int | None = None) -> dict:
    """Return legacy/unmanaged/old-plan/removed metadata (top-level only).

    New controlled packages and hidden staging/WAL/quarantine entries are
    excluded from the legacy listing; no legacy directory is recursed into.
    """
    scanned = classify_archive_root_entries(root, cap=cap)
    entries = scanned.get("entries") or []
    legacy_kinds = {"legacy_unmanaged", "old_plan_package", "removed"}
    legacy_entries = [entry for entry in entries if entry.get("kind") in legacy_kinds]
    result = {
        "ok": scanned.get("ok", False),
        "root": ARCHIVE_ROOT_REL,
        "exists": scanned.get("exists", False),
        "entries": legacy_entries,
        "count": len(legacy_entries),
        "all_entries_count": len(entries),
        "counts": {},
        "truncated": scanned.get("truncated", False),
        "scan_cap": scanned.get("scan_cap"),
    }
    for entry in legacy_entries:
        result["counts"][entry["kind"]] = result["counts"].get(entry["kind"], 0) + 1
    if not scanned.get("ok", False):
        result["error_code"] = scanned.get("error_code")
        result["error"] = scanned.get("error")
        result["locators"] = scanned.get("locators", [])
    return result


# ---------------------------------------------------------------------------
# Protection set
# ---------------------------------------------------------------------------

_SECRET_NAME_RE = re.compile(
    r"(^|[._-])(credential|credentials|cookie|cookies|token|tokens|secret|secrets|auth|session)([._-]|$)",
    re.IGNORECASE,
)
_SECRET_SUFFIXES = (".key", ".pem", ".p12", ".pfx", ".kdbx", ".gpg", ".age")


def _secret_reason(rel: str) -> str | None:
    parts = rel.split("/")
    for part in parts:
        lowered = part.lower()
        if lowered in (".ssh", ".gnupg", ".aws", ".netrc"):
            return "secret_path"
        if lowered == ".env" or lowered.startswith(".env."):
            return "secret_path"
        if any(lowered.endswith(suffix) for suffix in _SECRET_SUFFIXES):
            return "secret_pattern"
        if _SECRET_NAME_RE.search(part):
            return "secret_pattern"
    return None


def _protected_mode(rel: str, mode: str) -> tuple[bool, str | None]:
    parts = rel.split("/")
    if any(part == ".git" for part in parts):
        return True, "vcs_metadata"
    if any(part.startswith(".physgo-") for part in parts):
        return True, "hidden_runtime"
    secret = _secret_reason(rel)
    if secret:
        return True, secret
    if mode == "records":
        if rel in RECORDS_PROTECTED_EXACT:
            return True, "records_protected_exact"
        if _path_under(rel, "PhysGo/OVERLEAF"):
            return True, "records_protected_exact:PhysGo/OVERLEAF/**"
        for tree in RECORDS_PROTECTED_TREES:
            if _path_under(rel, tree):
                return True, f"records_protected_tree:{tree}"
        if rel == "PhysGo/CONTEXT.md":
            return True, "close_four_file"
        if re.match(r"^PhysGo/phases/[^/]+/([0-9]{2}-CONTEXT\.md|[0-9]{2}-SUMMARY\.md|\.physgo-status\.json)$", rel):
            return True, "close_four_file"
        return False, None
    if mode in ("phase", "history"):
        if rel in PHASE_MUST_NOT_TOUCH_EXACT:
            return True, "phase_must_not_touch_exact"
        trees = HISTORY_PROTECTED_TREES if mode == "history" else PHASE_MUST_NOT_TOUCH_TREES
        for tree in trees:
            if _path_under(rel, tree):
                return True, f"phase_must_not_touch_tree:{tree}"
        return False, None
    return False, None


def is_protected_path(
    root: str | os.PathLike[str],
    rel: str | os.PathLike[str],
    *,
    mode: str,
) -> dict:
    """Check whether ``rel`` is in the frozen protection set for ``mode``.

    Modes: ``records`` (canonical records protection set), ``phase``
    (phase-archive must-not-touch set; CONTEXT/state/STATE/phase tree are
    controlled targets), ``history`` (phase-archive must-not-touch plus
    phases tree).  Secrets/hidden runtime/outside are always protected.
    """
    raw = str(rel)
    if mode not in ("records", "phase", "history"):
        return {
            "ok": False,
            "path": raw,
            "protected": True,
            "reason": "unsupported_mode",
            "rule": None,
            "error_code": E_ARCHIVE_UNSUPPORTED_MODE,
            "error": f"unsupported protection mode: {mode!r}",
            "locators": [raw],
        }
    if not raw or "\x00" in raw or "\\" in raw or raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        return {
            "ok": False,
            "path": raw,
            "protected": True,
            "reason": "path_escape",
            "rule": None,
            "error_code": E_ARCHIVE_PATH_ESCAPE,
            "error": "absolute or malformed path rejected",
            "locators": [raw],
        }
    parts = raw.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return {
            "ok": False,
            "path": raw,
            "protected": True,
            "reason": "path_escape",
            "rule": None,
            "error_code": E_ARCHIVE_PATH_ESCAPE,
            "error": "dot/dotdot/empty segment rejected",
            "locators": [raw],
        }
    protected, reason = _protected_mode(raw, mode)
    return {
        "ok": True,
        "path": raw,
        "protected": protected,
        "reason": reason,
        "rule": reason,
        "error_code": None,
        "error": None,
        "locators": [],
    }


# ---------------------------------------------------------------------------
# Source path check
# ---------------------------------------------------------------------------


def _limit_value(limits: Any, name: str, default: Any) -> Any:
    if limits is None:
        return default
    if isinstance(limits, ArchiveLimits):
        return getattr(limits, name)
    if isinstance(limits, Mapping) and name in limits:
        return limits[name]
    return default


def check_source_path(
    root: str | os.PathLike[str],
    path: str | os.PathLike[str],
    limits: Any = None,
) -> dict:
    """Validate one source path without following symlinks.

    Rejects symlink components, hardlinks (nlink>1), special files, mount
    crossing inside the source tree, containment escapes, and paths above the
    max package byte limit.  Returns metadata and confirmation flags.
    """
    root_path = Path(root)
    raw_path = Path(path)
    root_abs = Path(os.path.abspath(str(root_path)))
    if raw_path.is_absolute():
        candidate = Path(os.path.abspath(str(raw_path)))
    else:
        parts = raw_path.parts
        if any(part == ".." for part in parts):
            return {
                "ok": False,
                "error_code": E_ARCHIVE_PATH_ESCAPE,
                "error": "dotdot path segment rejected",
                "locators": [str(path)],
            }
        candidate = Path(os.path.abspath(str(root_path / raw_path)))
    try:
        rel_path = candidate.relative_to(root_abs).as_posix()
    except ValueError:
        return {
            "ok": False,
            "error_code": E_ARCHIVE_PATH_ESCAPE,
            "error": "source path escapes project root",
            "locators": [str(path)],
        }
    if rel_path in ("", ".") or rel_path == ".." or rel_path.startswith("../"):
        return {
            "ok": False,
            "error_code": E_ARCHIVE_PATH_ESCAPE,
            "error": "source path escapes project root",
            "locators": [str(path)],
        }
    root_st = _lstat_optional(root_abs)
    if root_st is None or stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        return {
            "ok": False,
            "error_code": E_ARCHIVE_NOT_ELIGIBLE,
            "error": "project root missing or unsafe",
            "locators": [rel_path],
        }
    current = root_abs
    target_st = root_st
    for part in rel_path.split("/"):
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            return {
                "ok": False,
                "error_code": E_ARCHIVE_NOT_ELIGIBLE,
                "error": "source path does not exist",
                "locators": [rel_path],
            }
        except OSError as exc:
            return {
                "ok": False,
                "error_code": E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot stat source path: {exc}",
                "locators": [rel_path],
            }
        if stat.S_ISLNK(st.st_mode):
            return {
                "ok": False,
                "error_code": E_ARCHIVE_SYMLINK,
                "error": "symlink component rejected",
                "locators": [rel_path],
            }
        if st.st_dev != root_st.st_dev:
            return {
                "ok": False,
                "error_code": E_ARCHIVE_CROSS_MOUNT,
                "error": "mount device change inside source tree",
                "locators": [rel_path],
            }
        target_st = st
    if stat.S_ISREG(target_st.st_mode):
        kind = "file"
        if target_st.st_nlink > 1:
            return {
                "ok": False,
                "error_code": E_ARCHIVE_HARDLINK,
                "error": "hardlink nlink>1 rejected",
                "locators": [rel_path],
            }
    elif stat.S_ISDIR(target_st.st_mode):
        kind = "directory"
    else:
        return {
            "ok": False,
            "error_code": E_ARCHIVE_SPECIAL_FILE,
            "error": "special file rejected",
            "locators": [rel_path],
        }
    max_bytes = _limit_value(limits, "max_package_bytes", MAX_PACKAGE_BYTES)
    confirm_bytes = _limit_value(limits, "large_file_confirm_bytes", LARGE_FILE_CONFIRM_BYTES)
    extensions = _limit_value(
        limits, "large_file_confirm_extensions", LARGE_FILE_CONFIRM_EXTENSIONS
    )
    size = target_st.st_size
    if kind == "file" and isinstance(max_bytes, int) and size > max_bytes:
        return {
            "ok": False,
            "error_code": E_ARCHIVE_LIMIT,
            "error": "file exceeds max_package_bytes",
            "locators": [rel_path],
        }
    suffix = Path(rel_path).suffix.lower()
    large_ext = suffix in tuple(extensions or ())
    large_size = kind == "file" and isinstance(confirm_bytes, int) and size >= confirm_bytes
    return {
        "ok": True,
        "path": rel_path,
        "kind": kind,
        "size": size,
        "mode": stat.S_IMODE(target_st.st_mode),
        "mtime_ns": target_st.st_mtime_ns,
        "st_dev": target_st.st_dev,
        "requires_confirmation": bool(large_ext or large_size),
        "large_file": bool(large_size),
        "large_extension": bool(large_ext),
        "error_code": None,
        "error": None,
        "locators": [],
    }
