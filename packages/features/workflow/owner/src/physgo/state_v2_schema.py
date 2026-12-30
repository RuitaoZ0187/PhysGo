"""`state.json` v2 纯 schema/版本/枚举/ID/引用结构校验（Part7 S1.1/S1.3）。

本模块**无 I/O、无写者**：只做纯函数校验/规范化/哈希，供 `state_ops`、
`doc_ops`、loader/health/迁移等 owner 读取调用。旧项目缺省
`state_schema_version` 按 1（legacy）只读兼容；v2 校验不回写、不自动迁移、
不自动分配缺失 ID。

约束（D52/D56/INV-27）：
- 接受 `state_schema_version` ∈ {1, 2}；缺失或 1 → legacy 模式；其它值/
  非整数 fail-closed `E_STATE_SCHEMA_VERSION_UNSUPPORTED`。
- 禁止把 PROJECT/ROADMAP/CONVENTIONS 叙事、CONTEXT/STATE 全文等持久镜像
  进 `state.json`（`E_STATE_FORBIDDEN_MIRROR_KEY`）。
- `intermediate_results.id` 原样保留；v2 下缺失/重复 fail-closed。
- `decisions.entry_id` 已存在保留；v2 下缺失/重复 fail-closed；不自动分配。
- `evidence_ref`/`acceptance_ref` 只做结构校验（语义解析/绑定由 S2.1 负责）。
- `archive_ref` 形状逐字对齐 Part 6 `archive-contract-v1.json`：required
  6 字段 + optional 5 字段；禁止 `active_after_sha256`/整文件自引用/压缩字段。
"""

from __future__ import annotations

import datetime
import hashlib
import json
import re


# ─── 版本 / legacy 模式 ─────────────────────────────────────────────────────

STATE_SCHEMA_VERSION_FIELD = "state_schema_version"
LEGACY_SCHEMA_VERSION = 1
CURRENT_SCHEMA_VERSION = 2
SUPPORTED_SCHEMA_VERSIONS = (LEGACY_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION)

# ─── 错误码（与 Part7 错误码注册一致） ──────────────────────────────────────

E_STATE_SCHEMA_VERSION_UNSUPPORTED = "E_STATE_SCHEMA_VERSION_UNSUPPORTED"
E_STATE_SCHEMA_INVALID = "E_STATE_SCHEMA_INVALID"
E_STATE_RESULT_ID_DUPLICATE = "E_STATE_RESULT_ID_DUPLICATE"
E_STATE_RESULT_ID_MISSING = "E_STATE_RESULT_ID_MISSING"
E_STATE_DECISION_ENTRY_ID_DUPLICATE = "E_STATE_DECISION_ENTRY_ID_DUPLICATE"
E_STATE_FORBIDDEN_MIRROR_KEY = "E_STATE_FORBIDDEN_MIRROR_KEY"
E_SYNTHESIS_SCHEMA_INVALID = "E_SYNTHESIS_SCHEMA_INVALID"
E_SYNTHESIS_ACCEPTANCE_REF_INVALID = "E_SYNTHESIS_ACCEPTANCE_REF_INVALID"
E_SYNTHESIS_STATUS_ENUM_INVALID = "E_SYNTHESIS_STATUS_ENUM_INVALID"
E_SYNTHESIS_EVIDENCE_REQUIRED = "E_SYNTHESIS_EVIDENCE_REQUIRED"
E_SYNTHESIS_SELF_REFERENCE = "E_SYNTHESIS_SELF_REFERENCE"
E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH = "E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH"
E_SYNTHESIS_APPROVAL_STALE = "E_SYNTHESIS_APPROVAL_STALE"
E_SYNTHESIS_NUMERIC_VALUE_REQUIRED = "E_SYNTHESIS_NUMERIC_VALUE_REQUIRED"
E_SYNTHESIS_UNCERTAINTY_REQUIRED = "E_SYNTHESIS_UNCERTAINTY_REQUIRED"
E_SYNTHESIS_DISCUSSION_REF_INVALID = "E_SYNTHESIS_DISCUSSION_REF_INVALID"
E_DISCUSSION_REF_BARE_AMBIGUOUS = "E_DISCUSSION_REF_BARE_AMBIGUOUS"
E_DISCUSSION_ID_DUPLICATE = "E_DISCUSSION_ID_DUPLICATE"

# ─── 枚举（按对象分类；不设跨对象单一全局生命周期枚举） ────────────────────

EVIDENCE_STATUS_ENUM = ("current", "stale", "legacy", "unverified", "unknown")
CLAIM_KIND_ENUM = ("numeric", "qualitative", "negative_or_absence")
UNCERTAINTY_STATUS_ENUM = ("reported", "not_reported", "not_applicable")
DATA_KIND_ENUM = ("final_production", "intermediate", "negative")
METHOD_STATUS_ENUM = ("selected", "provisional", "superseded")
CODE_STATUS_ENUM = ("current", "superseded", "archived")
DATA_STATUS_ENUM = ("current", "superseded", "archived")
SELECTED_RESULT_STATUS_ENUM = (
    "provisional", "supported", "accepted", "superseded", "retracted", "archived")
ACTIVE_DECISION_STATUS_ENUM = ("active", "superseded")
LIMIT_STATUS_ENUM = ("open", "resolved")
NEGATIVE_RESULT_STATUS_ENUM = ("active", "superseded")
HISTORY_INDEX_ENTRY_STATUS_ENUM = ("archived", "migrated")

STATUS_ENUMS_BY_OBJECT = {
    "method.status": METHOD_STATUS_ENUM,
    "code.status": CODE_STATUS_ENUM,
    "data.status": DATA_STATUS_ENUM,
    "selected_results.status": SELECTED_RESULT_STATUS_ENUM,
    "active_decisions.status": ACTIVE_DECISION_STATUS_ENUM,
    "limits_and_unresolved.status": LIMIT_STATUS_ENUM,
    "negative_results.status": NEGATIVE_RESULT_STATUS_ENUM,
    "history_index.entries.status": HISTORY_INDEX_ENTRY_STATUS_ENUM,
}

EVIDENCE_REF_KIND_ENUM = (
    "file", "dir", "url", "observation", "assessment", "summary", "result",
    "archive", "context_event",
)
# summary/context_event 只能作索引/辅助定位，不得作唯一证据。
NON_AUTHORITATIVE_EVIDENCE_REF_KINDS = frozenset({"summary", "context_event"})
AUTHORITATIVE_EVIDENCE_REF_KINDS = frozenset(EVIDENCE_REF_KIND_ENUM) - NON_AUTHORITATIVE_EVIDENCE_REF_KINDS
EVIDENCE_REF_ALLOWED_FIELDS = frozenset({
    "kind", "locator", "anchor", "sha256", "phase", "plan", "archive_ref",
})

ACCEPTANCE_REF_REQUIRED_FIELDS = (
    "phase", "plan", "close_id", "result_id", "result_version",
    "evidence_target_sha256", "acceptance_sha256",
)
ACCEPTANCE_REF_ALLOWED_FIELDS = frozenset(ACCEPTANCE_REF_REQUIRED_FIELDS)

# ─── archive_ref / archived_phases / history_index（Part6 共享契约） ────────

ARCHIVE_REF_REQUIRED_FIELDS = (
    "schema_version", "package", "package_type", "manifest_sha256",
    "archived_at", "verification_status",
)
ARCHIVE_REF_OPTIONAL_FIELDS = (
    "original_sha256", "unaccepted_archive", "entry_id",
    "original_entry_sha256", "archive_path",
)
ARCHIVE_REF_ALLOWED_FIELDS = frozenset(
    ARCHIVE_REF_REQUIRED_FIELDS + ARCHIVE_REF_OPTIONAL_FIELDS)
VERIFICATION_STATUS_ENUM = ("verified", "unverified")
PACKAGE_TYPE_ENUM = ("phase", "records", "history")
FORBIDDEN_COMPRESSION_FIELDS = frozenset({
    "gzip", "tar", "zstd", "zip", "compressed", "compression",
    "stored_sha256", "compressed_bytes", "compressed_sha256",
})
ARCHIVE_REF_FORBIDDEN_FIELDS = frozenset({
    "active_after_sha256", "self_sha256", "whole_file_sha256",
}) | FORBIDDEN_COMPRESSION_FIELDS

ARCHIVED_PHASE_REQUIRED_FIELDS = (
    "archive_ref", "verification_status", "unaccepted_archive",
    "original_state_sha256", "entry_ids", "archived_at",
)
ARCHIVED_PHASE_FORBIDDEN_FIELDS = frozenset({
    "active_after_sha256", "self_sha256", "whole_file_sha256",
}) | FORBIDDEN_COMPRESSION_FIELDS

HISTORY_INDEX_ENTRY_REQUIRED_FIELDS = (
    "list", "entry_id", "summary", "archive_ref",
    "original_entry_sha256", "status",
)

# ─── 权威注册表（读时派生；禁止持久镜像键） ─────────────────────────────────

FORBIDDEN_PERSISTED_MIRROR_KEYS = (
    "project", "roadmap_index", "governed_mirror", "context_event_log",
)

# 只读描述，供 doc_ops.derive_registry_view 使用（无写口/无持久化）。
AUTHORITY_REGISTRY_SOURCES = {
    "project": {
        "filename": "PROJECT.md",
        "path": "PhysGo/PROJECT.md",
        "role": "governed_project_narrative",
        "authority": "governed_doc",
        "persisted_json_mirror": False,
    },
    "roadmap": {
        "filename": "ROADMAP.md",
        "path": "PhysGo/ROADMAP.md",
        "role": "governed_roadmap_narrative",
        "authority": "governed_doc",
        "persisted_json_mirror": False,
        "derived_index": "read-time only with source_hashes",
    },
    "conventions": {
        "filename": "CONVENTIONS.md",
        "path": "PhysGo/CONVENTIONS.md",
        "role": "governed_conventions",
        "authority": "governed_doc (prose); machine lock values authority = state.json#/convention_lock",
        "persisted_json_mirror": False,
    },
}

_HASH_RE = re.compile(r"^[0-9a-f]{64}$")
_PHASE_KEY_RE = re.compile(r"^[0-9]{2,}(?:\.[0-9]+)*$")
_DATE_YMD_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO8601_DATETIME_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?"
    r"(?:Z|[+-]\d{2}:\d{2})?$")


def _err(code: str, path: str, message: str) -> dict:
    return {"code": code, "path": path, "message": message}


def _issues_from(errors: list[dict]) -> list[str]:
    issues: list[str] = []
    for err in errors:
        path = err.get("path") or ""
        if path:
            issues.append(f"{err['code']}: {path}: {err['message']}")
        else:
            issues.append(f"{err['code']}: {err['message']}")
    return issues


def _nonempty_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _valid_ymd_date(value) -> bool:
    if not isinstance(value, str) or not _DATE_YMD_RE.match(value):
        return False
    try:
        datetime.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _valid_iso8601_datetime(value) -> bool:
    if not isinstance(value, str):
        return False
    text = value
    if not _ISO8601_DATETIME_RE.match(text):
        return False
    try:
        datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def _is_sha256_hex(value) -> bool:
    return isinstance(value, str) and bool(_HASH_RE.match(value))


# ─── canonical JSON / sha256 helpers（纯函数） ──────────────────────────────


def canonical_json(obj) -> str:
    """Canonical compact JSON（UTF-8、ensure_ascii=False、sorted keys、无缩进）。"""
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def canonical_bytes(obj) -> bytes:
    return canonical_json(obj).encode("utf-8")


def sha256_hex(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def canonical_sha256(obj) -> str:
    return sha256_hex(canonical_bytes(obj))


def derive_decision_entry_id(list_name: str, index: int, entry: dict) -> str:
    """确定性 decision `entry_id`（仅获批逐项选择/新决定创建时使用）。"""
    payload = {"list": list_name, "index": index, "entry": entry}
    return "e-" + canonical_sha256(payload)[:16]


# ─── 版本读取 ───────────────────────────────────────────────────────────────


def read_state_schema_version(state) -> tuple[int | None, str, list[str]]:
    """读取 `state_schema_version` → (version, mode, issues)。

    - 缺失或 1 → (1, "legacy", [])；
    - 2 → (2, "v2", [])；
    - 其它/非法 → (None 或原 int, "unsupported", ["E_STATE_SCHEMA_VERSION_UNSUPPORTED: ..."])。
    """
    if not isinstance(state, dict):
        return (None, "invalid",
                [f"{E_STATE_SCHEMA_INVALID}: state must be a JSON object"])
    if STATE_SCHEMA_VERSION_FIELD not in state:
        return (LEGACY_SCHEMA_VERSION, "legacy", [])
    raw = state.get(STATE_SCHEMA_VERSION_FIELD)
    if isinstance(raw, bool) or not isinstance(raw, int):
        return (None, "unsupported", [
            f"{E_STATE_SCHEMA_VERSION_UNSUPPORTED}: {STATE_SCHEMA_VERSION_FIELD} "
            f"must be one of {list(SUPPORTED_SCHEMA_VERSIONS)}, got {raw!r}"
        ])
    if raw not in SUPPORTED_SCHEMA_VERSIONS:
        return (raw, "unsupported", [
            f"{E_STATE_SCHEMA_VERSION_UNSUPPORTED}: unsupported "
            f"{STATE_SCHEMA_VERSION_FIELD} {raw!r}; accepted {list(SUPPORTED_SCHEMA_VERSIONS)}"
        ])
    return (raw, "legacy" if raw == LEGACY_SCHEMA_VERSION else "v2", [])


# ─── 禁止持久镜像键 ─────────────────────────────────────────────────────────


def forbidden_persisted_mirror_keys(state) -> list[str]:
    """检查 state.json 顶层禁止持久镜像键 → issues 列表（无则 []）。"""
    if not isinstance(state, dict):
        return []
    return [
        f"{E_STATE_FORBIDDEN_MIRROR_KEY}: forbidden persisted mirror key in "
        f"state.json: {key}"
        for key in FORBIDDEN_PERSISTED_MIRROR_KEYS
        if key in state
    ]


# ─── 引用结构校验（纯结构；语义解析归 S2.1） ─────────────────────────────────


def validate_archive_ref(ref, *, path: str = "archive_ref") -> list[dict]:
    """校验 canonical `archive_ref`（Part6 共享形状，6 必填 + 5 可选）。"""
    errors: list[dict] = []
    if not isinstance(ref, dict):
        return [_err(E_STATE_SCHEMA_INVALID, path, "archive_ref must be an object")]
    for key in sorted(set(ref) & ARCHIVE_REF_FORBIDDEN_FIELDS):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{key}",
                           f"forbidden archive_ref field: {key}"))
    for key in sorted(set(ref) - ARCHIVE_REF_ALLOWED_FIELDS - ARCHIVE_REF_FORBIDDEN_FIELDS):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{key}",
                           f"unknown archive_ref field: {key}"))
    for field in ARCHIVE_REF_REQUIRED_FIELDS:
        if field not in ref or ref.get(field) is None:
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{field}",
                               f"missing required archive_ref field: {field}"))
    schema_version = ref.get("schema_version")
    if schema_version is not None and (
            isinstance(schema_version, bool) or not isinstance(schema_version, int)
            or schema_version < 1):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.schema_version",
                           "archive_ref.schema_version must be a positive integer"))
    for field in ("package", "archived_at"):
        if field in ref and ref.get(field) is not None and not _nonempty_str(ref.get(field)):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{field}",
                               f"archive_ref.{field} must be a non-empty string"))
    package_type = ref.get("package_type")
    if package_type is not None and package_type not in PACKAGE_TYPE_ENUM:
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.package_type",
                           f"archive_ref.package_type must be one of {list(PACKAGE_TYPE_ENUM)}"))
    manifest_sha = ref.get("manifest_sha256")
    if manifest_sha is not None and not _is_sha256_hex(manifest_sha):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.manifest_sha256",
                           "archive_ref.manifest_sha256 must be lowercase hex sha256"))
    verification = ref.get("verification_status")
    if verification is not None and verification not in VERIFICATION_STATUS_ENUM:
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.verification_status",
                           f"archive_ref.verification_status must be one of "
                           f"{list(VERIFICATION_STATUS_ENUM)}"))
    for field in ("original_sha256", "original_entry_sha256"):
        if field in ref and ref.get(field) is not None and not _is_sha256_hex(ref.get(field)):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{field}",
                               f"archive_ref.{field} must be lowercase hex sha256"))
    if "unaccepted_archive" in ref and ref.get("unaccepted_archive") is not None:
        if not isinstance(ref.get("unaccepted_archive"), bool):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.unaccepted_archive",
                               "archive_ref.unaccepted_archive must be boolean"))
    for field in ("entry_id", "archive_path"):
        if field in ref and ref.get(field) is not None and not _nonempty_str(ref.get(field)):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{field}",
                               f"archive_ref.{field} must be a non-empty string or null"))
    return errors


def validate_evidence_ref(ref, *, path: str = "evidence_ref") -> list[dict]:
    """校验 `evidence_ref` 结构（不解析文件/归档目标）。"""
    errors: list[dict] = []
    if not isinstance(ref, dict):
        return [_err(E_STATE_SCHEMA_INVALID, path, "evidence_ref must be an object")]
    for key in sorted(set(ref) - EVIDENCE_REF_ALLOWED_FIELDS):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{key}",
                           f"unknown evidence_ref field: {key}"))
    kind = ref.get("kind")
    if kind not in EVIDENCE_REF_KIND_ENUM:
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.kind",
                           f"evidence_ref.kind must be one of {list(EVIDENCE_REF_KIND_ENUM)}"))
    if not _nonempty_str(ref.get("locator")):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.locator",
                           "evidence_ref.locator must be a non-empty string"))
    if not _nonempty_str(ref.get("anchor")):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.anchor",
                           "evidence_ref.anchor must be a non-empty string"))
    if "sha256" in ref and ref.get("sha256") is not None:
        if not _is_sha256_hex(ref.get("sha256")):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.sha256",
                               "evidence_ref.sha256 must be lowercase hex sha256"))
    for field in ("phase", "plan"):
        if field in ref and ref.get(field) is not None and not _nonempty_str(ref.get(field)):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{field}",
                               f"evidence_ref.{field} must be a non-empty string"))
    if "archive_ref" in ref and ref.get("archive_ref") is not None:
        errors.extend(validate_archive_ref(ref["archive_ref"],
                                           path=f"{path}.archive_ref"))
    return errors


def validate_evidence_refs(refs, *, path: str = "evidence_refs") -> list[dict]:
    if not isinstance(refs, list):
        return [_err(E_STATE_SCHEMA_INVALID, path, "evidence_refs must be a list")]
    errors: list[dict] = []
    for idx, ref in enumerate(refs):
        errors.extend(validate_evidence_ref(ref, path=f"{path}[{idx}]"))
    return errors


def is_authoritative_evidence_ref(ref) -> bool:
    """evidence_ref 是否为独立权威证据/结果/assessment/archive（非 summary/event）。"""
    return isinstance(ref, dict) and ref.get("kind") in AUTHORITATIVE_EVIDENCE_REF_KINDS


def has_authoritative_evidence_ref(refs) -> bool:
    return isinstance(refs, list) and any(is_authoritative_evidence_ref(r) for r in refs)


def validate_acceptance_ref(ref, *, path: str = "acceptance_ref") -> list[dict]:
    """校验 `acceptance_ref` 结构（不解析权威验收链；解析归 S2.1）。"""
    errors: list[dict] = []
    if not isinstance(ref, dict):
        return [_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID, path,
                     "acceptance_ref must be an object")]
    for key in sorted(set(ref) - ACCEPTANCE_REF_ALLOWED_FIELDS):
        errors.append(_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID, f"{path}.{key}",
                           f"unknown acceptance_ref field: {key}"))
    for field in ACCEPTANCE_REF_REQUIRED_FIELDS:
        if field not in ref or ref.get(field) is None:
            errors.append(_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID, f"{path}.{field}",
                               f"missing required acceptance_ref field: {field}"))
    for field in ("phase", "plan", "close_id", "result_id"):
        if field in ref and ref.get(field) is not None and not _nonempty_str(ref.get(field)):
            errors.append(_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID, f"{path}.{field}",
                               f"acceptance_ref.{field} must be a non-empty string"))
    if "result_version" in ref and ref.get("result_version") is not None:
        rv = ref.get("result_version")
        valid_rv = _nonempty_str(rv) or (
            isinstance(rv, int) and not isinstance(rv, bool) and rv >= 0)
        if not valid_rv:
            errors.append(_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID,
                               f"{path}.result_version",
                               "acceptance_ref.result_version must be a string or non-negative integer"))
    for field in ("evidence_target_sha256", "acceptance_sha256"):
        if field in ref and ref.get(field) is not None and not _is_sha256_hex(ref.get(field)):
            errors.append(_err(E_SYNTHESIS_ACCEPTANCE_REF_INVALID, f"{path}.{field}",
                               f"acceptance_ref.{field} must be lowercase hex sha256"))
    return errors


# ─── history_index / archived_phases 结构校验 ───────────────────────────────


def validate_history_index(history_index, *, path: str = "history_index") -> list[dict]:
    errors: list[dict] = []
    if history_index is None:
        return []
    if not isinstance(history_index, dict):
        return [_err(E_STATE_SCHEMA_INVALID, path, "history_index must be an object")]
    for key in sorted(set(history_index) - {"entries"}):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.{key}",
                           f"unknown history_index field: {key}"))
    entries = history_index.get("entries", [])
    if not isinstance(entries, list):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.entries",
                           "history_index.entries must be a list"))
        return errors
    for idx, entry in enumerate(entries):
        epath = f"{path}.entries[{idx}]"
        if not isinstance(entry, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, epath,
                               "history_index entry must be an object"))
            continue
        for key in sorted(set(entry) - set(HISTORY_INDEX_ENTRY_REQUIRED_FIELDS)):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{epath}.{key}",
                               f"unknown history_index entry field: {key}"))
        for field in HISTORY_INDEX_ENTRY_REQUIRED_FIELDS:
            if field not in entry or entry.get(field) is None:
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{epath}.{field}",
                                   f"missing required history_index entry field: {field}"))
        for field in ("list", "entry_id", "summary"):
            if field in entry and entry.get(field) is not None and not _nonempty_str(entry.get(field)):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{epath}.{field}",
                                   f"history_index entry {field} must be a non-empty string"))
        if "original_entry_sha256" in entry and entry.get("original_entry_sha256") is not None:
            if not _is_sha256_hex(entry.get("original_entry_sha256")):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{epath}.original_entry_sha256",
                                   "history_index entry original_entry_sha256 must be lowercase hex sha256"))
        status = entry.get("status")
        if status is not None and status not in HISTORY_INDEX_ENTRY_STATUS_ENUM:
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{epath}.status",
                               f"history_index entry status must be one of "
                               f"{list(HISTORY_INDEX_ENTRY_STATUS_ENUM)}"))
        if "archive_ref" in entry and entry.get("archive_ref") is not None:
            errors.extend(validate_archive_ref(entry["archive_ref"],
                                               path=f"{epath}.archive_ref"))
    return errors


def validate_archived_phases(archived_phases, *, path: str = "archived_phases") -> list[dict]:
    errors: list[dict] = []
    if archived_phases is None:
        return []
    if not isinstance(archived_phases, dict):
        return [_err(E_STATE_SCHEMA_INVALID, path, "archived_phases must be an object")]
    for phase_key, record in archived_phases.items():
        ppath = f"{path}.{phase_key}"
        if not isinstance(phase_key, str) or not _PHASE_KEY_RE.match(phase_key):
            errors.append(_err(E_STATE_SCHEMA_INVALID, ppath,
                               "archived_phases key must be normalized phase number (NN)"))
        if not isinstance(record, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, ppath,
                               "archived_phases entry must be an object"))
            continue
        for key in sorted(set(record) & ARCHIVED_PHASE_FORBIDDEN_FIELDS):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.{key}",
                               f"forbidden archived_phases field: {key}"))
        for field in ARCHIVED_PHASE_REQUIRED_FIELDS:
            if field not in record or record.get(field) is None:
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.{field}",
                                   f"missing required archived_phases field: {field}"))
        if "archive_ref" in record and record.get("archive_ref") is not None:
            errors.extend(validate_archive_ref(record["archive_ref"],
                                               path=f"{ppath}.archive_ref"))
        verification = record.get("verification_status")
        if verification is not None and verification not in VERIFICATION_STATUS_ENUM:
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.verification_status",
                               f"archived_phases verification_status must be one of "
                               f"{list(VERIFICATION_STATUS_ENUM)}"))
        if "unaccepted_archive" in record and record.get("unaccepted_archive") is not None:
            if not isinstance(record.get("unaccepted_archive"), bool):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.unaccepted_archive",
                                   "archived_phases unaccepted_archive must be boolean"))
        if "original_state_sha256" in record and record.get("original_state_sha256") is not None:
            if not _is_sha256_hex(record.get("original_state_sha256")):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.original_state_sha256",
                                   "archived_phases original_state_sha256 must be lowercase hex sha256"))
        if "entry_ids" in record and record.get("entry_ids") is not None:
            entry_ids = record.get("entry_ids")
            if not isinstance(entry_ids, list):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.entry_ids",
                                   "archived_phases entry_ids must be a list"))
            else:
                for idx, eid in enumerate(entry_ids):
                    if not _nonempty_str(eid):
                        errors.append(_err(E_STATE_SCHEMA_INVALID,
                                           f"{ppath}.entry_ids[{idx}]",
                                           "archived_phases entry_ids must be non-empty strings"))
        if "archived_at" in record and record.get("archived_at") is not None:
            if not _nonempty_str(record.get("archived_at")):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ppath}.archived_at",
                                   "archived_phases archived_at must be a non-empty string"))
    return errors


# ─── current_synthesis 结构校验（枚举/引用形状；语义归 S2.1） ───────────────


_SYNTHESIS_TOP_FIELDS = frozenset({
    "schema_version", "updated_at", "updated_by", "approved", "method",
    "code", "data", "selected_results", "active_decisions",
    "limits_and_unresolved", "negative_results",
})
_METHOD_FIELDS = frozenset({
    "entry_id", "statement", "status", "date", "decision_ref", "evidence_refs",
})
_CODE_FIELDS = frozenset({
    "entry_id", "locator", "content_sha256", "status", "evidence_status",
    "evidence_refs",
})
_DATA_FIELDS = frozenset({
    "entry_id", "kind", "locator", "manifest_sha256", "status",
    "evidence_status", "evidence_refs",
})
_SELECTED_RESULT_FIELDS = frozenset({
    "result_id", "claim", "claim_kind", "value", "unit", "uncertainty",
    "uncertainty_status", "evidence_status", "status", "acceptance_ref",
    "evidence_refs",
})
_ACTIVE_DECISION_FIELDS = frozenset({
    "decision_id", "phase", "summary", "rationale", "status", "date",
    "discussion_ref", "evidence_refs",
})
_LIMIT_FIELDS = frozenset({"entry_id", "text", "status", "refs"})
_NEGATIVE_RESULT_FIELDS = frozenset({"entry_id", "summary", "status", "ref"})
_APPROVED_FIELDS = frozenset({
    "by", "at", "quote", "baseline_sha256", "diff_sha256",
    "evidence_target_sha256", "external_ref",
})
_EXTERNAL_REF_FIELDS = frozenset({
    "ref", "sha256", "baseline_sha256", "diff_sha256", "evidence_target_sha256",
})


def _enum_error(errors: list[dict], value, enum: tuple, path: str, *,
                code: str = E_SYNTHESIS_STATUS_ENUM_INVALID) -> None:
    if value is None:
        errors.append(_err(code, path,
                           f"required value missing; expected one of {list(enum)}"))
    elif value not in enum:
        errors.append(_err(code, path, f"value {value!r} not in {list(enum)}"))


def _unknown_fields(errors: list[dict], obj: dict, allowed: frozenset, path: str) -> None:
    for key in sorted(set(obj) - allowed):
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.{key}",
                           f"unknown field: {key}"))


def _validate_synthesis_structure(synthesis, errors: list[dict],
                                  ids: dict) -> None:
    path = "current_synthesis"
    if not isinstance(synthesis, dict):
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, path,
                           "current_synthesis must be an object"))
        return
    _unknown_fields(errors, synthesis, _SYNTHESIS_TOP_FIELDS, path)
    if synthesis.get("schema_version") != 1:
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.schema_version",
                           "current_synthesis.schema_version must be 1"))
    for field in ("updated_at", "updated_by"):
        if not _nonempty_str(synthesis.get(field)):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.{field}",
                               f"current_synthesis.{field} is required and "
                               "must be a non-empty string"))
    if _nonempty_str(synthesis.get("updated_at")) \
            and not _valid_iso8601_datetime(synthesis.get("updated_at")):
        errors.append(_err(
            E_SYNTHESIS_SCHEMA_INVALID, f"{path}.updated_at",
            "current_synthesis.updated_at must be an ISO8601 datetime"))

    approved = synthesis.get("approved")
    if "approved" in synthesis and approved is not None:
        if not isinstance(approved, dict):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.approved",
                               "current_synthesis.approved must be an object"))
        else:
            _unknown_fields(errors, approved, _APPROVED_FIELDS, f"{path}.approved")
            for field in ("by", "at", "quote"):
                if not _nonempty_str(approved.get(field)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{path}.approved.{field}",
                                       f"approved.{field} must be a non-empty string"))
            if _nonempty_str(approved.get("at")) \
                    and not _valid_iso8601_datetime(approved.get("at")):
                errors.append(_err(
                    E_SYNTHESIS_SCHEMA_INVALID, f"{path}.approved.at",
                    "approved.at must be an ISO8601 datetime"))
            ext = approved.get("external_ref")
            if ext is not None:
                if not isinstance(ext, dict):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{path}.approved.external_ref",
                                       "approved.external_ref must be an object"))
                else:
                    _unknown_fields(errors, ext, _EXTERNAL_REF_FIELDS,
                                    f"{path}.approved.external_ref")
                    for field in _EXTERNAL_REF_FIELDS:
                        if not _nonempty_str(ext.get(field)):
                            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                               f"{path}.approved.external_ref.{field}",
                                               f"external_ref.{field} must be a non-empty string"))
            for field in ("baseline_sha256", "diff_sha256", "evidence_target_sha256"):
                if field in approved and approved.get(field) is not None \
                        and not _is_sha256_hex(approved.get(field)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{path}.approved.{field}",
                                       f"approved.{field} must be lowercase hex sha256"))

    ids["current_synthesis"] = {
        "method": None, "code": [], "data": [], "selected_results": [],
        "active_decisions": [], "limits": [], "negative_results": [],
    }
    synth_ids = ids["current_synthesis"]

    method = synthesis.get("method")
    if not isinstance(method, dict):
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.method",
                           "current_synthesis.method is required and must be an object"))
    else:
        _unknown_fields(errors, method, _METHOD_FIELDS, f"{path}.method")
        for field in ("entry_id", "statement", "status", "date"):
            if not _nonempty_str(method.get(field)):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                   f"{path}.method.{field}",
                                   f"method.{field} is required and must be a "
                                   "non-empty string"))
        _enum_error(errors, method.get("status"), METHOD_STATUS_ENUM,
                    f"{path}.method.status")
        if _nonempty_str(method.get("date")) \
                and not _valid_ymd_date(method.get("date")):
            errors.append(_err(
                E_SYNTHESIS_SCHEMA_INVALID, f"{path}.method.date",
                "method.date must be valid YYYY-MM-DD"))
        if "decision_ref" in method and method.get("decision_ref") is not None:
            if not isinstance(method.get("decision_ref"), (str, dict)):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                   f"{path}.method.decision_ref",
                                   "method.decision_ref must be string or object"))
        if "evidence_refs" in method and method.get("evidence_refs") is not None:
            errors.extend(validate_evidence_refs(method.get("evidence_refs"),
                                                 path=f"{path}.method.evidence_refs"))
        synth_ids["method"] = method.get("entry_id") if _nonempty_str(method.get("entry_id")) else None

    for field, allowed, status_enum in (
            ("code", _CODE_FIELDS, CODE_STATUS_ENUM),
            ("data", _DATA_FIELDS, DATA_STATUS_ENUM)):
        rows = synthesis.get(field)
        if field not in synthesis or rows is None:
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.{field}",
                               f"current_synthesis.{field} is required and must be a list"))
            continue
        if not isinstance(rows, list):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.{field}",
                               f"current_synthesis.{field} must be a list"))
            continue
        for idx, row in enumerate(rows):
            rpath = f"{path}.{field}[{idx}]"
            if not isinstance(row, dict):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, rpath,
                                   f"{field} entry must be an object"))
                continue
            _unknown_fields(errors, row, allowed, rpath)
            if not _nonempty_str(row.get("entry_id")):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.entry_id",
                                   f"{field}.entry_id must be a non-empty string"))
            else:
                synth_ids[field].append(row.get("entry_id"))
            if "locator" in row and row.get("locator") is not None \
                    and not _nonempty_str(row.get("locator")):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.locator",
                                   f"{field}.locator must be a non-empty string"))
            elif not _nonempty_str(row.get("locator")):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.locator",
                                   f"{field}.locator is required and must be a "
                                   "non-empty string"))
            _enum_error(errors, row.get("status"), status_enum, f"{rpath}.status")
            _enum_error(errors, row.get("evidence_status"), EVIDENCE_STATUS_ENUM,
                        f"{rpath}.evidence_status")
            if field == "data":
                _enum_error(errors, row.get("kind"), DATA_KIND_ENUM,
                            f"{rpath}.kind", code=E_SYNTHESIS_SCHEMA_INVALID)
            for hash_field in ("content_sha256", "manifest_sha256"):
                if hash_field in row and row.get(hash_field) is not None \
                        and not _is_sha256_hex(row.get(hash_field)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.{hash_field}",
                                       f"{field}.{hash_field} must be lowercase hex sha256"))
            if "evidence_refs" in row and row.get("evidence_refs") is not None:
                errors.extend(validate_evidence_refs(row.get("evidence_refs"),
                                                     path=f"{rpath}.evidence_refs"))

    selected = synthesis.get("selected_results")
    if "selected_results" not in synthesis or selected is None:
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                           f"{path}.selected_results",
                           "current_synthesis.selected_results is required and "
                           "must be a list"))
    if "selected_results" in synthesis and selected is not None:
        if not isinstance(selected, list):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.selected_results",
                               "current_synthesis.selected_results must be a list"))
        else:
            for idx, row in enumerate(selected):
                rpath = f"{path}.selected_results[{idx}]"
                if not isinstance(row, dict):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, rpath,
                                       "selected_results entry must be an object"))
                    continue
                _unknown_fields(errors, row, _SELECTED_RESULT_FIELDS, rpath)
                if not _nonempty_str(row.get("result_id")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.result_id",
                                       "selected_results.result_id must be a non-empty string"))
                else:
                    synth_ids["selected_results"].append(row.get("result_id"))
                if not _nonempty_str(row.get("claim")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.claim",
                                       "selected_results.claim is required and "
                                       "must be a non-empty string"))
                _enum_error(errors, row.get("claim_kind"), CLAIM_KIND_ENUM,
                            f"{rpath}.claim_kind", code=E_SYNTHESIS_SCHEMA_INVALID)
                _enum_error(errors, row.get("uncertainty_status"),
                            UNCERTAINTY_STATUS_ENUM, f"{rpath}.uncertainty_status",
                            code=E_SYNTHESIS_SCHEMA_INVALID)
                _enum_error(errors, row.get("evidence_status"), EVIDENCE_STATUS_ENUM,
                            f"{rpath}.evidence_status")
                _enum_error(errors, row.get("status"), SELECTED_RESULT_STATUS_ENUM,
                            f"{rpath}.status")
                if "evidence_refs" in row and row.get("evidence_refs") is not None:
                    errors.extend(validate_evidence_refs(
                        row.get("evidence_refs"), path=f"{rpath}.evidence_refs"))
                if "acceptance_ref" in row and row.get("acceptance_ref") is not None:
                    errors.extend(validate_acceptance_ref(
                        row["acceptance_ref"], path=f"{rpath}.acceptance_ref"))

    active = synthesis.get("active_decisions")
    if "active_decisions" not in synthesis or active is None:
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                           f"{path}.active_decisions",
                           "current_synthesis.active_decisions is required and "
                           "must be a list"))
    if "active_decisions" in synthesis and active is not None:
        if not isinstance(active, list):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.active_decisions",
                               "current_synthesis.active_decisions must be a list"))
        else:
            for idx, row in enumerate(active):
                rpath = f"{path}.active_decisions[{idx}]"
                if not isinstance(row, dict):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, rpath,
                                       "active_decisions entry must be an object"))
                    continue
                _unknown_fields(errors, row, _ACTIVE_DECISION_FIELDS, rpath)
                _enum_error(errors, row.get("status"), ACTIVE_DECISION_STATUS_ENUM,
                            f"{rpath}.status")
                if not _nonempty_str(row.get("summary")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.summary",
                                       "active_decisions.summary is required and "
                                       "must be a non-empty string"))
                if not _nonempty_str(row.get("date")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.date",
                                       "active_decisions.date is required and "
                                       "must be a non-empty string"))
                elif not _valid_ymd_date(row.get("date")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.date",
                                       "active_decisions.date must be valid "
                                       "YYYY-MM-DD"))
                if "discussion_ref" in row and row.get("discussion_ref") is not None:
                    if not isinstance(row.get("discussion_ref"), (str, dict)):
                        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                           f"{rpath}.discussion_ref",
                                           "active_decisions.discussion_ref must be string or object"))
                if "evidence_refs" in row and row.get("evidence_refs") is not None:
                    errors.extend(validate_evidence_refs(row.get("evidence_refs"),
                                                         path=f"{rpath}.evidence_refs"))

    limits = synthesis.get("limits_and_unresolved")
    if "limits_and_unresolved" not in synthesis or limits is None:
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                           f"{path}.limits_and_unresolved",
                           "current_synthesis.limits_and_unresolved is required "
                           "and must be a list"))
    if "limits_and_unresolved" in synthesis and limits is not None:
        if not isinstance(limits, list):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                               f"{path}.limits_and_unresolved",
                               "current_synthesis.limits_and_unresolved must be a list"))
        else:
            for idx, row in enumerate(limits):
                rpath = f"{path}.limits_and_unresolved[{idx}]"
                if not isinstance(row, dict):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, rpath,
                                       "limits_and_unresolved entry must be an object"))
                    continue
                _unknown_fields(errors, row, _LIMIT_FIELDS, rpath)
                if not _nonempty_str(row.get("entry_id")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.entry_id",
                                       "limits_and_unresolved.entry_id must be a non-empty string"))
                else:
                    synth_ids["limits"].append(row.get("entry_id"))
                _enum_error(errors, row.get("status"), LIMIT_STATUS_ENUM,
                            f"{rpath}.status")
                if not _nonempty_str(row.get("text")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.text",
                                       "limits_and_unresolved.text is required "
                                       "and must be a non-empty string"))
                if "refs" in row and row.get("refs") is not None:
                    errors.extend(validate_evidence_refs(row.get("refs"),
                                                         path=f"{rpath}.refs"))

    negatives = synthesis.get("negative_results")
    if "negative_results" not in synthesis or negatives is None:
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                           f"{path}.negative_results",
                           "current_synthesis.negative_results is required and "
                           "must be a list"))
    if "negative_results" in synthesis and negatives is not None:
        if not isinstance(negatives, list):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.negative_results",
                               "current_synthesis.negative_results must be a list"))
        else:
            for idx, row in enumerate(negatives):
                rpath = f"{path}.negative_results[{idx}]"
                if not isinstance(row, dict):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, rpath,
                                       "negative_results entry must be an object"))
                    continue
                _unknown_fields(errors, row, _NEGATIVE_RESULT_FIELDS, rpath)
                if not _nonempty_str(row.get("entry_id")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{rpath}.entry_id",
                                       "negative_results.entry_id must be a non-empty string"))
                else:
                    synth_ids["negative_results"].append(row.get("entry_id"))
                _enum_error(errors, row.get("status"), NEGATIVE_RESULT_STATUS_ENUM,
                            f"{rpath}.status")
                if not _nonempty_str(row.get("summary")):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.summary",
                                       "negative_results.summary is required and "
                                       "must be a non-empty string"))
                ref = row.get("ref")
                if not (_nonempty_str(ref) or isinstance(ref, dict)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{rpath}.ref",
                                       "negative_results.ref is required"))


# ─── v2 顶层校验 ────────────────────────────────────────────────────────────


def validate_state_v2(state, phase_status_lookup=None) -> dict:
    """校验 state.json v2 additive schema；返回 `{issues, errors, ids}`。

    - 纯函数、无 I/O、不改入参；
    - legacy 模式（缺省/1）不报 v2 缺失字段，也不追溯判旧 ID 缺失；
    - v2 模式校验重复/缺失 result `id` 与 decision `entry_id`；
    - `phase_status_lookup` 保留给后续阶段语义校验（本 chunk 不调用）。
    """
    _ = phase_status_lookup
    errors: list[dict] = []
    ids: dict = {"intermediate_results": [], "decisions": [],
                 "current_synthesis": None}

    if not isinstance(state, dict):
        errors.append(_err(E_STATE_SCHEMA_INVALID, "$", "state must be a JSON object"))
        return {"issues": _issues_from(errors), "errors": errors, "ids": ids}

    version, mode, version_issues = read_state_schema_version(state)
    if mode == "unsupported":
        errors.append(_err(E_STATE_SCHEMA_VERSION_UNSUPPORTED,
                           STATE_SCHEMA_VERSION_FIELD, version_issues[0]))
    v2_mode = (version == CURRENT_SCHEMA_VERSION and mode == "v2")

    for key in FORBIDDEN_PERSISTED_MIRROR_KEYS:
        if key in state:
            errors.append(_err(E_STATE_FORBIDDEN_MIRROR_KEY, key,
                               f"forbidden persisted mirror key: {key}"))

    results = state.get("intermediate_results")
    if results is not None:
        if not isinstance(results, list):
            errors.append(_err(E_STATE_SCHEMA_INVALID, "intermediate_results",
                               "intermediate_results must be a list"))
        else:
            seen_results: set[str] = set()
            for idx, item in enumerate(results):
                path = f"intermediate_results[{idx}]"
                if not isinstance(item, dict):
                    errors.append(_err(E_STATE_SCHEMA_INVALID, path,
                                       "intermediate_results entry must be an object"))
                    continue
                rid = item.get("id")
                if not _nonempty_str(rid):
                    if v2_mode:
                        errors.append(_err(E_STATE_RESULT_ID_MISSING, f"{path}.id",
                                           "missing intermediate_results.id"))
                    continue
                ids["intermediate_results"].append(rid)
                if rid in seen_results:
                    if v2_mode:
                        errors.append(_err(E_STATE_RESULT_ID_DUPLICATE, f"{path}.id",
                                           f"duplicate intermediate_results.id: {rid}"))
                seen_results.add(rid)

    decisions = state.get("decisions")
    if decisions is not None:
        if not isinstance(decisions, list):
            errors.append(_err(E_STATE_SCHEMA_INVALID, "decisions",
                               "decisions must be a list"))
        else:
            seen_entries: set[str] = set()
            for idx, item in enumerate(decisions):
                path = f"decisions[{idx}]"
                if not isinstance(item, dict):
                    errors.append(_err(E_STATE_SCHEMA_INVALID, path,
                                       "decisions entry must be an object"))
                    continue
                entry_id = item.get("entry_id")
                if not _nonempty_str(entry_id):
                    if v2_mode:
                        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.entry_id",
                                           "missing decisions.entry_id"))
                    continue
                ids["decisions"].append(entry_id)
                if entry_id in seen_entries:
                    if v2_mode:
                        errors.append(_err(E_STATE_DECISION_ENTRY_ID_DUPLICATE,
                                           f"{path}.entry_id",
                                           f"duplicate decisions.entry_id: {entry_id}"))
                seen_entries.add(entry_id)

    if "history_index" in state and state.get("history_index") is not None:
        errors.extend(validate_history_index(state.get("history_index")))
    if "archived_phases" in state and state.get("archived_phases") is not None:
        errors.extend(validate_archived_phases(state.get("archived_phases")))
    if "legacy_migrations" in state and state.get("legacy_migrations") is not None:
        errors.extend(validate_legacy_migrations(state.get("legacy_migrations")))
    if "current_synthesis" in state and state.get("current_synthesis") is not None:
        _validate_synthesis_structure(state.get("current_synthesis"), errors, ids)

    return {"issues": _issues_from(errors), "errors": errors, "ids": ids}


# ─── S2.1 纯语义辅助：approval 三 hash / discussion 复合引用 ───────────────


APPROVAL_HASH_FIELDS = ("baseline_sha256", "diff_sha256", "evidence_target_sha256")
_DISCUSSION_ID_RE = re.compile(r"^[^,()\s]+$")
_PHASE_PART_RE = re.compile(r"^\d+$")


def normalize_phase_number(phase) -> str | None:
    """纯 phase 号规范化（"7" → "07"，"4.1" → "04.1"）；非法返回 None。"""
    if not isinstance(phase, str) or not phase.strip():
        return None
    parts = phase.strip().split(".")
    if any(not _PHASE_PART_RE.match(part) for part in parts):
        return None
    return ".".join([str(int(parts[0])).zfill(2)] +
                    [str(int(part)) for part in parts[1:]])


def validate_synthesis_structure(synthesis) -> dict:
    """公开纯结构校验包装（`validate_current_synthesis` 的 schema 前半）。"""
    errors: list[dict] = []
    ids: dict = {}
    _validate_synthesis_structure(synthesis, errors, ids)
    return {"issues": _issues_from(errors), "errors": errors,
            "ids": ids.get("current_synthesis")}


def validate_approval_binding(approved, *,
                              expected_hashes: dict | None = None) -> list[dict]:
    """校验 `current_synthesis.approved` 科学内容批准三 hash 绑定（M03/D7-P03）。

    - 必须 `by/at/quote`；
    - 三 hash（`baseline_sha256/diff_sha256/evidence_target_sha256`）恒需：
      内联三键，或 `external_ref={ref,sha256,baseline_sha256,diff_sha256,
      evidence_target_sha256}` 等价路径；
    - 缺任一 hash/坏 hash/双路径同时出现（歧义）fail-closed；
    - `expected_hashes`（当前本地基线/diff/证据目标）不一致 →
      `E_SYNTHESIS_APPROVAL_STALE`（旧批准重放/目标变化）。
    """
    errors: list[dict] = []
    path = "current_synthesis.approved"
    if not isinstance(approved, dict):
        return [_err(E_SYNTHESIS_SCHEMA_INVALID, path,
                     "approved must be an object")]
    for field in ("by", "at", "quote"):
        if not _nonempty_str(approved.get(field)):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.{field}",
                               f"approved.{field} must be a non-empty string"))
    if _nonempty_str(approved.get("at")) \
            and not _valid_iso8601_datetime(approved.get("at")):
        errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID, f"{path}.at",
                           "approved.at must be an ISO8601 datetime"))
    inline_any = any(k in approved and approved.get(k) is not None
                     for k in APPROVAL_HASH_FIELDS)
    ext_present = ("external_ref" in approved
                   and approved.get("external_ref") is not None)
    effective: dict | None = None
    if inline_any and ext_present:
        errors.append(_err(
            E_SYNTHESIS_SCHEMA_INVALID, path,
            "ambiguous dual approval hash representation: both inline hashes "
            "and external_ref are present"))
    if inline_any:
        for field in APPROVAL_HASH_FIELDS:
            value = approved.get(field)
            if value is None or field not in approved:
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                   f"{path}.{field}",
                                   f"missing approval hash: {field}"))
            elif not _is_sha256_hex(value):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                   f"{path}.{field}",
                                   f"approval hash {field} must be lowercase hex sha256"))
        effective = {field: approved.get(field) for field in APPROVAL_HASH_FIELDS}
    if ext_present:
        ext = approved.get("external_ref")
        if not isinstance(ext, dict):
            errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                               f"{path}.external_ref",
                               "approved.external_ref must be an object"))
        else:
            for field in ("ref", "sha256") + APPROVAL_HASH_FIELDS:
                if not _nonempty_str(ext.get(field)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{path}.external_ref.{field}",
                                       f"external_ref.{field} must be a non-empty string"))
            if not _is_sha256_hex(ext.get("sha256")):
                errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                   f"{path}.external_ref.sha256",
                                   "external_ref.sha256 must be lowercase hex sha256"))
            for field in APPROVAL_HASH_FIELDS:
                if not _is_sha256_hex(ext.get(field)):
                    errors.append(_err(E_SYNTHESIS_SCHEMA_INVALID,
                                       f"{path}.external_ref.{field}",
                                       f"external_ref.{field} must be lowercase hex sha256"))
            if effective is None:
                effective = {field: ext.get(field) for field in APPROVAL_HASH_FIELDS}
    if not inline_any and not ext_present:
        errors.append(_err(
            E_SYNTHESIS_SCHEMA_INVALID, path,
            "scientific content approval requires baseline_sha256/diff_sha256/"
            "evidence_target_sha256 inline or external_ref carrying all three"))
    if effective is not None and isinstance(expected_hashes, dict):
        for field in APPROVAL_HASH_FIELDS:
            if field in expected_hashes and expected_hashes.get(field) is not None:
                if effective.get(field) != expected_hashes.get(field):
                    errors.append(_err(
                        E_SYNTHESIS_APPROVAL_STALE, f"{path}.{field}",
                        f"approval hash mismatch for {field} "
                        f"(old approval replay/target changed)"))
    return errors


def parse_discussion_ref(s, phase_scope=None) -> dict:
    """解析 DISCUSSION 复合引用（纯函数）。

    合法形态：`"(phase,discussion_id)"` 或 `{"phase": ..., "discussion_id": ...}`。
    裸 ID 仅在给出单值 `phase_scope` 时按该 phase 解析；否则（项目级/跨 phase/
    多 phase scope）fail-closed `E_DISCUSSION_REF_BARE_AMBIGUOUS`。
    成功返回 `{phase, discussion_id}`；失败返回 `{errors, error_code, error}`。
    """
    def _fail(code: str, message: str) -> dict:
        err = {"code": code, "path": "discussion_ref", "message": message}
        return {"errors": [err], "error_code": code, "error": message}

    def _ok(phase, discussion_id) -> dict:
        return {"phase": phase, "discussion_id": discussion_id}

    if isinstance(s, dict):
        extra = sorted(set(s) - {"phase", "discussion_id"})
        if extra:
            return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                         f"discussion_ref object has unknown fields: {extra}")
        phase = normalize_phase_number(s.get("phase"))
        discussion_id = s.get("discussion_id")
        if phase is None:
            return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                         "discussion_ref.phase must be a valid phase number")
        if not isinstance(discussion_id, str) \
                or not _DISCUSSION_ID_RE.match(discussion_id.strip()):
            return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                         "discussion_ref.discussion_id must be a non-empty id")
        return _ok(phase, discussion_id.strip())
    if isinstance(s, (list, tuple)):
        if len(s) != 2:
            return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                         "discussion_ref pair must be (phase, discussion_id)")
        return parse_discussion_ref(
            {"phase": s[0], "discussion_id": s[1]})
    if not isinstance(s, str):
        return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                     "discussion_ref must be a composite string or object")
    text = s.strip()
    if not text:
        return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                     "empty discussion_ref (bare ambiguous)")
    m = re.match(r"^\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)$", text)
    if m:
        phase = normalize_phase_number(m.group(1))
        discussion_id = m.group(2).strip()
        if phase is None or not _DISCUSSION_ID_RE.match(discussion_id):
            return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                         "malformed discussion_ref composite (phase,discussion_id)")
        return _ok(phase, discussion_id)
    if "," in text or text.startswith("(") or text.endswith(")"):
        return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                     "malformed discussion_ref composite (phase,discussion_id)")
    # bare id：仅单 phase scope 可解析，否则裸歧义
    scope = None
    if isinstance(phase_scope, str):
        scope = normalize_phase_number(phase_scope)
    elif isinstance(phase_scope, (list, tuple)) and len(phase_scope) == 1:
        scope = normalize_phase_number(phase_scope[0])
    if scope is None:
        return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                     f"bare discussion id {text!r} is ambiguous; "
                     "use (phase, discussion_id) composite reference")
    if not _DISCUSSION_ID_RE.match(text):
        return _fail(E_DISCUSSION_REF_BARE_AMBIGUOUS,
                     f"invalid bare discussion id {text!r}")
    return _ok(scope, text)


# ─── Part7 S7.1/S7.2：追加式 legacy_migrations 载体纯校验 ─────────────────

LEGACY_MIGRATIONS_SCHEMA_VERSION = 1
LEGACY_MIGRATION_ENTRY_FIELDS = (
    "migration_id", "target", "approved_plan_sha256", "approval",
    "source_snapshot_sha256", "created_at", "current",
)
E_LEGACY_MIGRATION_UNAPPROVED = "E_LEGACY_MIGRATION_UNAPPROVED"


def validate_legacy_migrations(carrier, *, path: str = "legacy_migrations"
                               ) -> list[dict]:
    errors: list[dict] = []
    if not isinstance(carrier, dict):
        return [_err(E_STATE_SCHEMA_INVALID, path,
                     "legacy_migrations must be an object")]
    extra = sorted(set(carrier) - {"schema_version", "entries"})
    if extra:
        errors.append(_err(E_STATE_SCHEMA_INVALID, path,
                           f"unknown legacy_migrations fields: {extra}"))
    if carrier.get("schema_version") != LEGACY_MIGRATIONS_SCHEMA_VERSION \
            or isinstance(carrier.get("schema_version"), bool):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.schema_version",
                           "legacy_migrations.schema_version must be 1"))
    entries = carrier.get("entries")
    if not isinstance(entries, list):
        errors.append(_err(E_STATE_SCHEMA_INVALID, f"{path}.entries",
                           "legacy_migrations.entries must be a list"))
        return errors
    seen: set[str] = set()
    for idx, entry in enumerate(entries):
        ep = f"{path}.entries[{idx}]"
        if not isinstance(entry, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, ep,
                               "legacy migration entry must be an object"))
            continue
        for field in LEGACY_MIGRATION_ENTRY_FIELDS:
            if field not in entry:
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.{field}",
                                   f"missing legacy migration field: {field}"))
        extra_e = sorted(set(entry) - set(LEGACY_MIGRATION_ENTRY_FIELDS))
        if extra_e:
            errors.append(_err(E_STATE_SCHEMA_INVALID, ep,
                               f"unknown legacy migration fields: {extra_e}"))
        mid = entry.get("migration_id")
        if not isinstance(mid, str) or not mid.startswith("mig-"):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.migration_id",
                               "migration_id must be 'mig-...' string"))
        elif mid in seen:
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.migration_id",
                               f"duplicate migration_id: {mid}"))
        else:
            seen.add(mid)
        target = entry.get("target")
        if not isinstance(target, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.target",
                               "target must be an object"))
        else:
            if normalize_phase_number(target.get("phase")) is None:
                errors.append(_err(E_STATE_SCHEMA_INVALID,
                                   f"{ep}.target.phase",
                                   "target.phase must be valid phase number"))
            if not isinstance(target.get("plan"), str) or not target["plan"]:
                errors.append(_err(E_STATE_SCHEMA_INVALID,
                                   f"{ep}.target.plan",
                                   "target.plan must be non-empty string"))
            if target.get("kind") != "assessment_evidence_current":
                errors.append(_err(E_STATE_SCHEMA_INVALID,
                                   f"{ep}.target.kind",
                                   "target.kind must be "
                                   "assessment_evidence_current"))
        for field in ("approved_plan_sha256", "source_snapshot_sha256"):
            value = entry.get(field)
            if not isinstance(value, str) or not re.fullmatch(
                    r"[0-9a-f]{64}", value):
                errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.{field}",
                                   f"{field} must be lowercase hex sha256"))
        approval = entry.get("approval")
        if not isinstance(approval, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.approval",
                               "approval must be an object"))
        else:
            for key in ("by", "at", "quote"):
                if not isinstance(approval.get(key), str) \
                        or not approval[key].strip():
                    errors.append(_err(E_STATE_SCHEMA_INVALID,
                                       f"{ep}.approval.{key}",
                                       f"approval.{key} must be non-empty"))
        if not isinstance(entry.get("created_at"), str) \
                or not entry["created_at"].strip():
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.created_at",
                               "created_at must be non-empty ISO string"))
        current = entry.get("current")
        if not isinstance(current, dict):
            errors.append(_err(E_STATE_SCHEMA_INVALID, f"{ep}.current",
                               "current must be an object"))
        else:
            if current.get("legacy_fields_preserved") is not True:
                errors.append(_err(E_STATE_SCHEMA_INVALID,
                                   f"{ep}.current.legacy_fields_preserved",
                                   "legacy_fields_preserved must be true"))
            if not isinstance(current.get("evidence_versions"), dict):
                errors.append(_err(E_STATE_SCHEMA_INVALID,
                                   f"{ep}.current.evidence_versions",
                                   "evidence_versions must be an object"))
    return errors
