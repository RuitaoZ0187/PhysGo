"""brief_ops — PhysGo run-plan 受管 brief 签发/投影/记录生命周期（v1.1.0 Part 3 C1）。

本模块只做本地确定性工作（stdlib only，零网络/零模型/不派发、不改项目状态）：

- `derive_purpose_policy`：按冻结的 purpose→允许角色/task_mode/kind/隔离级别
  派生表校验参数，产出确定策略；未知/歧义/不匹配 fail-closed。
- `build_projection`：按 purpose 收集来源、构造投影；`blind` 仅投影可分离的
  问题/目标/约定/已知锚（绝不读取候选/路线/作者预测）；`audit` 在 prompt 内
  引用候选工件（audit_only），输出/记录不写候选路径；`execute/evidence` 按
  kind 收集允许源；不扫描 work/ 未登记对象以外的项目正文。
- `render_brief_prompt`：渲染 `brief-v1` 源 prompt（确定性）。
- `expected_submission_bytes`：`brief-v1` 最终提交字节模板（与 Part1 A2 JS
  插件逐字节一致的冻结契约；插件构造实际提交字节并交 Python 验证器比对）。
- `issue_brief`：签发并原子写 `PhysGo/.physgo-briefs/<brief_id>.json`
  （`tx_lock.project_lock` + `atomic_io.write_text_atomic` + 0600/0700 +
  containment/非 symlink/回读校验；失败零半写；不写记录外任何项目文件）。
- `load_brief_record`：只读校验记录路径/JSON/schema/record_sha256/过期状态；
  过期记录只读忽略、不自动删除（prune 留 P2）。
- `load_roles_file_for_submission`：只读解析 roles.yml 子集（rules/roles 标量），
  找不到/损坏 fail-closed。

记录不存完整 prompt_text/候选路径（blind/audit）；所有 hash 用 canonical JSON
（sort_keys=True,separators=(",",":"),ensure_ascii=False）UTF-8 无换行。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import atomic_io
from . import plan_id
from . import plan_parser
from . import project_context as pc
from . import run_plan_ops
from . import tx_lock

BRIEF_SCHEMA_VERSION = 1
BRIEF_PROTOCOL_VERSION = 1
BRIEF_TEMPLATE_VERSION = "brief-v1"
BRIEF_ID_PREFIX = "b-"
BRIEF_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
BRIEF_DIR_NAME = ".physgo-briefs"
BRIEF_DIR = f"PhysGo/{BRIEF_DIR_NAME}"

BRIEF_DEFAULT_TTL_SECONDS = 3600
DEFAULT_TTL_SECONDS = BRIEF_DEFAULT_TTL_SECONDS
BRIEF_MIN_TTL_SECONDS = 30
MIN_TTL_SECONDS = BRIEF_MIN_TTL_SECONDS
BRIEF_MAX_TTL_SECONDS = 86400
MAX_TTL_SECONDS = BRIEF_MAX_TTL_SECONDS
VERIFY_TIMEOUT_SECONDS = 5
PLUGIN_VERIFY_OUTER_TIMEOUT_SECONDS = 10

PURPOSES = ("execute", "blind", "audit", "evidence")
ROLES_FOR_BRIEF = ("worker", "thinker", "reviewer")
TASK_MODES = ("artifact", "evidence")
DISPATCH_MODES = ("fresh", "fork", "continue")
REVIEW_MODES = ("new", "self", "reuse")
MILESTONE_RISKS = ("high", "low")
ISOLATION_LEVELS = ("standard", "fresh_context", "blind_projection_only", "read_only")
LEAK_RISKS = ("low", "medium", "high")
DELIVERY_STATES = ("submitted", "delivered")

PURPOSE_TABLE = {
    "execute": {
        "allowed_roles": ["thinker", "worker"],
        "default_role": "thinker",
        "task_modes": ["artifact"],
        "default_task_mode": "artifact",
        "template_version": BRIEF_TEMPLATE_VERSION,
        "allowed_kinds": ["code", "derivation", "mixed"],
        "criterion_required_for": ["mixed"],
        "isolation_level": "standard",
        "candidate_required": False,
    },
    "blind": {
        "allowed_roles": ["reviewer"],
        "default_role": "reviewer",
        "task_modes": ["artifact"],
        "default_task_mode": "artifact",
        "template_version": BRIEF_TEMPLATE_VERSION,
        "allowed_kinds": ["derivation", "mixed"],
        "criterion_required_for": ["mixed"],
        "isolation_level": "blind_projection_only",
        "candidate_required": False,
        "projection": (
            "separable_problem_definition_anchors_only; "
            "exclude candidates/routes/answers/author_prediction"
        ),
    },
    "audit": {
        "allowed_roles": ["reviewer"],
        "default_role": "reviewer",
        "task_modes": ["artifact"],
        "default_task_mode": "artifact",
        "template_version": BRIEF_TEMPLATE_VERSION,
        "allowed_kinds": ["code", "derivation", "mixed"],
        "criterion_required_for": ["mixed"],
        "isolation_level": "fresh_context",
        "candidate_required": True,
    },
    "evidence": {
        "allowed_roles": ["worker", "thinker", "reviewer"],
        "default_role": "worker",
        "task_modes": ["evidence"],
        "default_task_mode": "evidence",
        "template_version": BRIEF_TEMPLATE_VERSION,
        "allowed_kinds": ["code", "derivation", "mixed", "none"],
        "criterion_required_for": ["mixed"],
        "isolation_level": "read_only",
        "candidate_required": False,
    },
}

BRIEF_ERROR_CODES = frozenset({
    "brief_usage",
    "brief_project_not_found",
    "brief_plan_not_found",
    "brief_run_state_missing",
    "brief_run_state_corrupt",
    "brief_drift_blocking",
    "brief_kind_forbidden",
    "brief_approval_required",
    "brief_candidate_missing",
    "brief_purpose_role_mismatch",
    "brief_task_mode_mismatch",
    "brief_criterion_required",
    "brief_criterion_undeclared",
    "brief_leak_detected",
    "brief_path_unsafe",
    "brief_ttl_invalid",
    "brief_id_collision",
    "brief_record_corrupt",
    # verify/lifecycle 共用错误码（C1-2 复用）
    "brief_record_not_found",
    "brief_record_hash_mismatch",
    "brief_expired",
    "brief_baseline_drift",
    "brief_approval_changed",
    "brief_template_version_mismatch",
    "brief_prompt_hash_mismatch",
    "brief_route_mismatch",
    "brief_review_mode_forbidden",
    "brief_conflict",
    "brief_roles_invalid",
    "brief_verify_timeout",
    "brief_write_failed",
})
ERROR_CODES = BRIEF_ERROR_CODES

_RECORD_FIELDS = (
    "schema_version", "protocol_version", "brief_id", "issued_at", "expires_at",
    "ttl_seconds", "plan_key", "phase", "purpose", "criterion", "role", "task_mode",
    "template_version", "prompt_sha256", "prompt_bytes", "projection_hash",
    "source_refs_digest", "source_refs_redacted", "omitted", "warnings",
    "dispatch_mode", "reused_existing", "agent_id", "dispatch_reason",
    "constraint_basis", "review_mode", "milestone_risk", "isolation_level",
    "leak_risk", "state_baseline", "approval_summary", "record_sha256",
)

# 确定性泄漏/答案检测规则（不依赖 LLM judge）。
_STRONG_LEAK_RE = re.compile(
    r"(?i)(?:答案\s*[:：]|標準答案|标准答案|answer\s*[:：]|reference[ _-]?answer|"
    r"golden[ _-]?answer|final[ _-]?answer|expected[ _-]?answer|"
    r"作者预测|author[ _-]?prediction|leak[ _-]?seed|嵌入答案|泄露种子)"
)
_LINE_ANSWER_RE = re.compile(
    r"(?im)^\s*(?:[-*]\s*)?(?:答案|answer|最终结果|final\s+result|结论|conclusion|"
    r"解答|solution)\s*[:：]"
)
_WITHHELD_RE = re.compile(
    r"(?i)(?:承重选择|预注册分支|推导路线|前序对话|author[ _-]?prediction|作者预测|"
    r"\bBLIND\.md\b|\bAUDIT\.md\b|load[ _-]?bearing[ _-]?choices?)"
)
_CANDIDATE_PATH_RE = re.compile(r"(?:^|[/\\])candidates[/\\]|derivation-[A-Za-z0-9_.-]+\.tex")


class BriefError(ValueError):
    """brief 输入/路径/记录错误（CLI 转 JSON error_code，非零退出）。"""

    def __init__(self, error_code: str, message: str = ""):
        self.error_code = str(error_code)
        self.code = self.error_code
        self.error = message or self.error_code
        super().__init__(self.error)


# ── canonical JSON / hashing ─────────────────────────────────────────────────

def canonical_json(obj) -> str:
    """规范 JSON：sort_keys=True,separators=(",",":"),ensure_ascii=False，无换行。"""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


# ── 时间与 TTL ───────────────────────────────────────────────────────────────

def _coerce_now(now=None) -> datetime:
    if now is None:
        return datetime.now().astimezone()
    if isinstance(now, datetime):
        if now.tzinfo is None:
            return now.replace(tzinfo=datetime.now().astimezone().tzinfo)
        return now
    if isinstance(now, str):
        try:
            parsed = datetime.fromisoformat(now.replace("Z", "+00:00"))
        except ValueError as exc:
            raise BriefError("brief_ttl_invalid", f"invalid now timestamp: {now!r}") from exc
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=datetime.now().astimezone().tzinfo)
        return parsed
    if isinstance(now, (int, float)):
        return datetime.fromtimestamp(now, tz=timezone.utc)
    raise BriefError("brief_ttl_invalid", f"invalid now value: {now!r}")


def _format_time(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _parse_time(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError as exc:
        raise BriefError("brief_record_corrupt", f"invalid timestamp in record: {value!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.now().astimezone().tzinfo)
    return parsed


def _validate_ttl(ttl_seconds) -> int:
    if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int):
        raise BriefError("brief_ttl_invalid",
                         f"ttl_seconds 必须是整数（{MIN_TTL_SECONDS}..{MAX_TTL_SECONDS}）")
    if not MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS:
        raise BriefError(
            "brief_ttl_invalid",
            f"ttl_seconds={ttl_seconds} 超出范围 {MIN_TTL_SECONDS}..{MAX_TTL_SECONDS}",
        )
    return ttl_seconds


# ── 项目根/来源/投影 ─────────────────────────────────────────────────────────

def _project_root(value) -> Path:
    path = Path(value)
    if (path / "PhysGo").is_dir():
        return path
    found = pc.find_project_root(path)
    if found is None:
        raise BriefError("brief_project_not_found",
                         f"不是 PhysGo 项目（找不到 PhysGo/）: {value}")
    return found


def _state_kind(state: dict | None) -> str | None:
    if not isinstance(state, dict):
        return None
    specialist = state.get("specialist")
    if isinstance(specialist, dict) and specialist.get("kind") is not None:
        return specialist.get("kind")
    kind = state.get("kind")
    return kind if isinstance(kind, str) else None


def _declared_criteria(state: dict | None) -> list[str]:
    if not isinstance(state, dict):
        return []
    section = state.get("plan_section")
    if not isinstance(section, dict):
        return []
    result = []
    for item in section.get("criteria") or []:
        if isinstance(item, dict) and item.get("id"):
            result.append(str(item["id"]))
    return result


def _normalize_criterion(criterion) -> str | None:
    if criterion is None:
        return None
    if not isinstance(criterion, str):
        raise BriefError("brief_usage", "criterion 必须是字符串（如 C1）")
    value = criterion.strip().upper()
    return value or None


def derive_purpose_policy(
    plan_key: str,
    purpose: str,
    *,
    role=None,
    task_mode=None,
    criterion=None,
    dispatch_mode: str = "fresh",
    reused_existing: bool = False,
    agent_id=None,
    dispatch_reason=None,
    constraint_basis=None,
    review_mode=None,
    milestone_risk=None,
    isolation_level=None,
    state: dict | None = None,
) -> dict:
    """按冻结派生表校验/派生策略参数；不读盘、不写盘。"""
    if purpose not in PURPOSES:
        raise BriefError("brief_usage",
                         f"purpose 必须是 {'|'.join(PURPOSES)} 之一，实得 {purpose!r}")
    if dispatch_mode not in DISPATCH_MODES:
        raise BriefError("brief_usage",
                         f"dispatch_mode 必须是 {'|'.join(DISPATCH_MODES)} 之一，实得 {dispatch_mode!r}")
    if not isinstance(reused_existing, bool):
        raise BriefError("brief_usage", "reused_existing 必须是布尔值")
    if reused_existing and (not isinstance(agent_id, str) or not agent_id.strip()):
        raise BriefError("brief_usage", "reused_existing=true 时必须提供非空 --agent-id")
    if agent_id is not None and (not isinstance(agent_id, str) or not agent_id.strip()):
        raise BriefError("brief_usage", "agent_id 必须是非空字符串")
    if dispatch_reason is not None and not isinstance(dispatch_reason, str):
        raise BriefError("brief_usage", "dispatch_reason 必须是字符串")
    if constraint_basis is not None and not isinstance(constraint_basis, str):
        raise BriefError("brief_usage", "constraint_basis 必须是字符串")
    if review_mode is not None and review_mode not in REVIEW_MODES:
        raise BriefError("brief_usage",
                         f"review_mode 必须是 {'|'.join(REVIEW_MODES)} 之一")
    if milestone_risk is not None and milestone_risk not in MILESTONE_RISKS:
        raise BriefError("brief_usage",
                         f"milestone_risk 必须是 {'|'.join(MILESTONE_RISKS)} 之一")

    policy = PURPOSE_TABLE[purpose]
    if role is None:
        role = policy["default_role"]
    elif role not in policy["allowed_roles"]:
        raise BriefError(
            "brief_purpose_role_mismatch",
            f"purpose={purpose} 不允许 role={role!r}（允许：{policy['allowed_roles']}）",
        )
    if task_mode is None:
        task_mode = policy["default_task_mode"]
    elif task_mode not in policy["task_modes"]:
        raise BriefError(
            "brief_task_mode_mismatch",
            f"purpose={purpose} 不允许 task_mode={task_mode!r}（允许：{policy['task_modes']}）",
        )

    isolation = policy["isolation_level"]
    if isolation_level is not None and isolation_level != isolation:
        raise BriefError("brief_usage",
                         f"purpose={purpose} 的 isolation_level 固定为 {isolation}，"
                         f"不得覆盖为 {isolation_level!r}")

    criterion_norm = _normalize_criterion(criterion)
    kind = _state_kind(state)
    if kind is not None and kind not in policy["allowed_kinds"]:
        raise BriefError(
            "brief_kind_forbidden",
            f"purpose={purpose} 不允许 plan kind={kind!r}（允许：{policy['allowed_kinds']}）",
        )
    if kind is not None:
        if kind in policy["criterion_required_for"] and criterion_norm is None:
            raise BriefError("brief_criterion_required",
                             f"kind={kind} 必须指定 --criterion")
        if criterion_norm is not None:
            declared = _declared_criteria(state)
            if declared and criterion_norm not in declared:
                raise BriefError(
                    "brief_criterion_undeclared",
                    f"criterion={criterion_norm} 未在 phase PLAN 声明集 {declared} 内",
                )
    if isinstance(state, dict):
        specialist = state.get("specialist")
        if isinstance(specialist, dict):
            items = specialist.get("items") or []
            if specialist.get("approved") is False or any(
                isinstance(item, dict) and item.get("approved") is False for item in items
            ):
                raise BriefError("brief_approval_required",
                                 "专项计划工件未获用户批准（approved=false）；先补批准")

    try:
        canonical_key = plan_id.canonical(plan_key)
    except ValueError as exc:
        raise BriefError("brief_usage", str(exc)) from exc
    return {
        "plan_key": canonical_key,
        "purpose": purpose,
        "role": role,
        "task_mode": task_mode,
        "criterion": criterion_norm,
        "template_version": policy["template_version"],
        "isolation_level": isolation,
        "dispatch_mode": dispatch_mode,
        "reused_existing": reused_existing,
        "agent_id": agent_id,
        "dispatch_reason": dispatch_reason,
        "constraint_basis": constraint_basis,
        "review_mode": review_mode,
        "milestone_risk": milestone_risk,
    }


def _safe_rel(root: Path, path: Path) -> str:
    root_res = root.resolve()
    path_res = path.resolve()
    if path_res != root_res and root_res not in path_res.parents:
        raise BriefError("brief_path_unsafe",
                         f"source path escapes project root: {path}")
    return str(path_res.relative_to(root_res)).replace(os.sep, "/")


def _source_ref(root: Path, relpath: str) -> dict:
    try:
        path = Path(relpath)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("unsafe relative path")
        candidate = root / path
        if not candidate.is_file():
            raise BriefError("brief_plan_not_found", f"source file missing: {relpath}")
        rel = _safe_rel(root, candidate)
        data = candidate.read_bytes()
    except BriefError:
        raise
    except (OSError, ValueError) as exc:
        raise BriefError("brief_path_unsafe", f"source path unsafe: {relpath}: {exc}") from exc
    return {"path": rel, "sha256": sha256_bytes(data), "bytes": len(data)}


def _candidate_paths(root: Path, state: dict) -> tuple[list[str], list[str]]:
    """返回 (候选 .tex 相对路径列表, 安全 warning 列表)；不读候选内容。"""
    phase_dir_rel = state.get("phase_dir")
    if not phase_dir_rel:
        return [], []
    cand_dir = root / Path(phase_dir_rel) / "work" / "candidates"
    if not cand_dir.is_dir() or cand_dir.is_symlink():
        return [], []
    found: list[str] = []
    warnings: list[str] = []
    try:
        entries = sorted(cand_dir.iterdir(), key=lambda p: p.name)
    except OSError:
        return [], warnings
    for path in entries:
        if not path.name.endswith(".tex"):
            continue
        if path.is_symlink() or not path.is_file():
            warnings.append("candidate_symlink_or_non_file_omitted")
            continue
        try:
            found.append(_safe_rel(root, path))
        except BriefError:
            warnings.append("candidate_path_unsafe_omitted")
    return sorted(found), warnings


def _read_text_file(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return ""


def _strip_frontmatter(text: str) -> str:
    m = re.match(r"^---\s*\n.*?\n---\s*(?:\n|$)", text, re.S)
    return text[m.end():] if m else text


def _md_sections(text: str) -> list[tuple[str, str]]:
    body = _strip_frontmatter(text)
    lines = body.splitlines()
    sections: list[tuple[str, list[str]]] = []
    current_title: str | None = None
    current_lines: list[str] = []

    def flush():
        if current_title is not None:
            sections.append((current_title, current_lines))

    for line in lines:
        m = re.match(r"^##\s+(.+?)\s*$", line)
        if m:
            flush()
            current_title = m.group(1).strip()
            current_lines = []
        else:
            # 一级标题终止当前节（如文件标题）
            if re.match(r"^#\s+", line):
                flush()
                current_title = None
                current_lines = []
            elif current_title is not None:
                current_lines.append(line)
    flush()
    return [(title, "\n".join(body_lines).strip()) for title, body_lines in sections]


def _find_section(sections: list[tuple[str, str]], patterns: list[str]) -> str:
    combined = re.compile("|".join(patterns), re.IGNORECASE)
    for title, body in sections:
        if combined.search(title) and body.strip():
            return body.strip()
    return ""


def _extract_blind_sections(brief_text: str) -> dict:
    sections = _md_sections(brief_text)
    problem = _find_section(sections, [
        r"^\s*1(?:[.、\s]|$)", r"现象与问题", r"问题与目标", r"^\s*问题\s*$",
    ])
    conventions = _find_section(sections, [
        r"^\s*4(?:[.、\s]|$)", r"记号", r"约定", r"符号",
    ])
    anchors = _find_section(sections, [
        r"^\s*5(?:[.、\s]|$)", r"锚", r"预期行为",
    ])
    return {"problem": problem, "conventions": conventions, "anchors": anchors}


def _plan_section_fields(root: Path, state: dict) -> dict:
    rel = state.get("plan_file")
    if not rel:
        return {}
    path = root / rel
    text = _read_text_file(path)
    if not text:
        return {}
    parsed = plan_parser.parse_plan_text(text)
    key = state.get("plan_key")
    section = next((item for item in parsed.get("plan_sections") or []
                    if item.get("id") == key), None)
    if section is None:
        return {}
    fields = dict(section.get("fields") or {})
    fields["criteria"] = section.get("criteria") or []
    fields["canonical_text"] = section.get("canonical_text") or ""
    return fields


def _scan_leak_markers(text: str, *, allow_candidate_paths: bool) -> list[str]:
    hits: list[str] = []
    if _STRONG_LEAK_RE.search(text or "") or _LINE_ANSWER_RE.search(text or ""):
        hits.append("answer_marker")
    if not allow_candidate_paths and _CANDIDATE_PATH_RE.search(text or ""):
        hits.append("candidate_path")
    if _WITHHELD_RE.search(text or ""):
        hits.append("withheld_marker")
    return hits


def _scan_answer_markers(text: str) -> list[str]:
    """仅检出显式答案种子（不把 PLAN 普通文字当泄漏）。"""
    hits: list[str] = []
    if _STRONG_LEAK_RE.search(text or "") or _LINE_ANSWER_RE.search(text or ""):
        hits.append("answer_marker")
    return hits


def _redact_refs(refs: list[dict]) -> list[dict]:
    return [{"path": "<redacted>", "sha256": ref.get("sha256"),
             "bytes": ref.get("bytes")} for ref in refs]


def _filter_warning_paths(warnings: list, redact: bool) -> list[str]:
    result: list[str] = []
    for item in warnings or []:
        text = str(item)
        if redact and ("candidates/" in text or "derivation-" in text):
            text = "path_redacted"
        result.append(text)
    return result


def _base_baseline(state: dict, kind: str, criterion, digest: str) -> tuple[dict, dict]:
    items = []
    specialist = state.get("specialist") if isinstance(state.get("specialist"), dict) else {}
    for item in specialist.get("items") or []:
        if not isinstance(item, dict):
            continue
        approval_doc = item.get("approval") if isinstance(item.get("approval"), dict) else {}
        items.append({
            "kind": item.get("kind"),
            "path": item.get("path"),
            "sha256": item.get("sha256"),
            "contract_sha256": item.get("contract_sha256"),
            "approved": item.get("approved"),
            "approval": {
                "status": approval_doc.get("status"),
                "approved_by": approval_doc.get("approved_by"),
                "approved_at": approval_doc.get("approved_at"),
                "approval_quote": approval_doc.get("approval_quote"),
                "approval_scope": approval_doc.get("approval_scope"),
            },
        })
    approved = all(bool(item.get("approved")) for item in items) if items else True
    baseline = {
        "plan_key": state.get("plan_key"),
        "phase": state.get("phase"),
        "plan_file": state.get("plan_file"),
        "plan_sha256": state.get("plan_sha256"),
        "plan_section_sha256": state.get("plan_section_sha256"),
        "specialist_kind": kind,
        "specialist_items": items,
        "criterion": criterion,
        "source_refs_digest": digest,
        "approved": approved,
    }
    approval_summary = {
        "required": kind != "none",
        "approved": approved,
        "items": [
            {
                "kind": item["kind"],
                "path": item["path"],
                "approved": item["approved"],
                **item["approval"],
            }
            for item in items
        ],
    }
    return baseline, approval_summary


def build_projection(root, plan_key, purpose, role, task_mode, criterion, state=None) -> dict:
    """构造 purpose 投影与来源摘要；不写盘、不投影候选正文。

    候选引用/哈希：audit 对所有 allowed kinds 收集并绑定；execute/evidence 维持
    derivation/mixed 契约；blind 不扫描、不读取、不绑定候选（仅投影可分离文本）。
    """
    root_path = _project_root(root)
    if state is None:
        state = run_plan_ops.status(root_path, plan_key)
    elif not isinstance(state, dict) or not state.get("plan_file") or not state.get("phase_dir"):
        fresh = run_plan_ops.status(root_path, plan_key)
        if isinstance(state, dict):
            state = {**fresh, **state}
        else:
            state = fresh
    if not isinstance(state, dict):
        raise BriefError("brief_run_state_corrupt", "run-plan state 不可用")
    kind = _state_kind(state) or "none"
    section_fields = _plan_section_fields(root_path, state)
    plan_sec_text = section_fields.get("canonical_text") or ""

    # 来源文件：PLAN + 已批准专项计划（+ 用途允许的候选 .tex）
    all_refs: list[dict] = []
    source_warnings: list[str] = []
    plan_rel = state.get("plan_file")
    if plan_rel:
        all_refs.append(_source_ref(root_path, plan_rel))
    specialist_paths: list[dict] = []
    specialist = state.get("specialist") if isinstance(state.get("specialist"), dict) else {}
    brief_text = ""
    for item in specialist.get("items") or []:
        if not isinstance(item, dict):
            continue
        path = item.get("path")
        if not path:
            continue
        ref = _source_ref(root_path, path)
        all_refs.append(ref)
        specialist_paths.append({"kind": item.get("kind"), "path": ref["path"]})
        if item.get("kind") == "derivation":
            brief_text = _read_text_file(root_path / path)
    # F-01/F-04：audit 对 code/derivation/mixed 等 allowed kinds 均收集候选引用/
    # 哈希并只在 prompt 内 audit_only 引用；blind 不扫描/不读取/不绑定候选
    # （不进入 source_refs_digest，候选变化不触发 blind baseline_drift）；
    # execute/evidence 保持既有 derivation/mixed 候选来源契约。
    if purpose == "blind":
        candidate_rels, cand_warnings = [], []
    else:
        candidate_rels, cand_warnings = _candidate_paths(root_path, state)
    source_warnings.extend(cand_warnings)
    if purpose == "audit" or (
        purpose in ("execute", "evidence") and kind in ("derivation", "mixed")
    ):
        candidate_refs = [_source_ref(root_path, rel) for rel in candidate_rels]
    else:
        candidate_refs = []
    if candidate_refs:
        all_refs.extend(candidate_refs)
    # 去重并按仓库相对路径排序
    dedup: dict[str, dict] = {ref["path"]: ref for ref in all_refs}
    all_refs = [dedup[p] for p in sorted(dedup)]
    if not all_refs and plan_rel:
        all_refs = [_source_ref(root_path, plan_rel)]
    source_refs_digest = sha256_text(canonical_json(all_refs))
    display_refs = (
        _redact_refs(all_refs) if purpose in ("blind", "audit") else list(all_refs)
    )

    criteria = section_fields.get("criteria")
    if not criteria:
        plan_section = state.get("plan_section") if isinstance(state.get("plan_section"), dict) else {}
        criteria = plan_section.get("criteria") or []
    criteria_lines = []
    for item in criteria:
        if isinstance(item, dict):
            criteria_lines.append({"id": item.get("id"), "text": item.get("text")})
        else:
            criteria_lines.append({"id": None, "text": str(item)})

    omitted: list[str] = []
    warnings: list[str] = list(source_warnings)
    for w in state.get("warnings") or []:
        if isinstance(w, str):
            warnings.append(w)

    if purpose == "blind":
        if not brief_text:
            raise BriefError("brief_leak_detected",
                             "blind 不可分离：缺少 approved derivation brief 投影源")
        extracted = _extract_blind_sections(brief_text)
        problem = (
            extracted["problem"]
            or section_fields.get("big_goal", "")
            or section_fields.get("small_goals", "")
        )
        conventions = extracted["conventions"]
        anchors = extracted["anchors"]
        target_lines = "\n".join(
            f"- {item['id']}: {item['text']}" if item.get("id") else f"- {item.get('text')}"
            for item in criteria_lines
        )
        if not problem or not conventions or not anchors:
            raise BriefError(
                "brief_leak_detected",
                "blind 不可分离：需要非空问题/约定/已知锚投影段"
                f"（problem={bool(problem)}, conventions={bool(conventions)}, "
                f"anchors={bool(anchors)}）",
            )
        # 泄漏/答案检测：投影文本（问题/目标/约定/锚）禁候选/路线/答案；
        # PLAN 小节单独只查显式答案种子（避免把未投影的普通方法文字误判为泄漏）。
        projected_text = "\n".join([problem, conventions, anchors, target_lines])
        hits = _scan_leak_markers(projected_text, allow_candidate_paths=False)
        hits.extend(_scan_answer_markers(plan_sec_text))
        if hits:
            raise BriefError(
                "brief_leak_detected",
                f"blind 投影命中泄漏/答案规则：{','.join(sorted(set(hits)))}",
            )
        projection = {
            "problem": problem,
            "target": target_lines,
            "conventions": conventions,
            "anchors": anchors,
        }
        omitted.extend([
            "brief_load_bearing_and_route_sections_withheld",
            "candidate_and_log_artifacts_withheld",
            "source_paths_withheld_from_blind_prompt",
        ])
        leak_risk = "low"
        warnings = _filter_warning_paths(warnings, redact=True)
    elif purpose == "audit":
        if not candidate_refs:
            raise BriefError(
                "brief_candidate_missing",
                "audit 需要候选工件（work/candidates/*.tex）；未找到",
            )
        problem = (
            _extract_blind_sections(brief_text)["problem"] if brief_text else ""
        ) or section_fields.get("big_goal", "")
        projection = {
            "problem": problem,
            "target": "\n".join(
                f"- {item['id']}: {item['text']}" if item.get("id") else f"- {item.get('text')}"
                for item in criteria_lines
            ),
            "specialist": specialist_paths,
            "candidate_refs": [ref["path"] for ref in candidate_refs],
        }
        # 非候选投影文本不得含答案/未投影标记；候选引用仅 prompt 内 audit_only
        non_candidate_text = "\n".join([
            problem, str(projection["target"]), plan_sec_text,
        ])
        hits = _scan_leak_markers(non_candidate_text, allow_candidate_paths=True)
        leak_risk = "high" if hits else ("medium" if candidate_refs else "low")
        omitted.append("audit_candidate_refs_prompt_only_not_in_record_or_output")
        warnings = _filter_warning_paths(warnings, redact=True)
    else:
        # execute / evidence：按 kind 收集允许源；不扫描未登记正文
        problem = (
            _extract_blind_sections(brief_text)["problem"] if brief_text else ""
        ) or section_fields.get("big_goal", "")
        projection = {
            "problem": problem,
            "plan_goal": section_fields.get("big_goal", ""),
            "plan_small_goals": section_fields.get("small_goals", ""),
            "plan_work_path": section_fields.get("work_path", ""),
            "plan_method": section_fields.get("method", ""),
            "criteria": criteria_lines,
            "specialist": specialist_paths,
        }
        scan_text = "\n".join([
            str(section_fields.get("big_goal", "")),
            str(section_fields.get("small_goals", "")),
            str(section_fields.get("work_path", "")),
            str(section_fields.get("method", "")),
            str(section_fields.get("canonical_text", "")),
        ])
        hits = _scan_leak_markers(scan_text, allow_candidate_paths=True)
        leak_risk = "high" if hits else "low"
        # execute/evidence 可见候选工件路径（若有）作为来源
        if purpose in ("execute", "evidence") and candidate_refs:
            projection["specialist"] = [
                *specialist_paths,
                *[{"kind": "candidate", "path": ref["path"]} for ref in candidate_refs],
            ]
        warnings = _filter_warning_paths(warnings, redact=False)

    if not omitted:
        omitted = []
    baseline, approval_summary = _base_baseline(state, kind, criterion, source_refs_digest)
    return {
        "projection": projection,
        "source_refs": display_refs,
        "source_refs_digest": source_refs_digest,
        "omitted": omitted,
        "warnings": warnings,
        "leak_risk": leak_risk,
        "state_baseline": baseline,
        "approval_summary": approval_summary,
    }


# ── prompt / submission bytes ────────────────────────────────────────────────

_PROJECTION_LABELS = (
    ("problem", "问题"),
    ("target", "目标与成功判据"),
    ("conventions", "约定"),
    ("anchors", "已知锚"),
    ("plan_goal", "大目标"),
    ("plan_small_goals", "小目标（验证点）"),
    ("plan_work_path", "工作路径"),
    ("plan_method", "方法指引"),
    ("criteria", "完成标准"),
    ("specialist", "专项计划"),
    ("candidate_refs", "候选工件（audit_only；仅本 prompt 输入，不写入输出记录）"),
)
_PROJECTION_META_KEYS = {key for key, _ in _PROJECTION_LABELS}


def _format_projection_value(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        return canonical_json(value)
    if isinstance(value, list):
        rows = []
        for item in value:
            if isinstance(item, dict):
                if "id" in item and "text" in item:
                    rows.append(f"- {item.get('id')}: {item.get('text')}")
                else:
                    rows.append(f"- {canonical_json(item)}")
            else:
                rows.append(f"- {item}")
        return "\n".join(rows)
    return str(value)


def _render_projection(projection: dict) -> list[str]:
    lines: list[str] = []
    for key, label in _PROJECTION_LABELS:
        value = projection.get(key)
        formatted = _format_projection_value(value)
        if formatted:
            lines.append(f"### {label}")
            lines.append(formatted)
            lines.append("")
    extra_keys = sorted(k for k in projection if k not in _PROJECTION_META_KEYS)
    for key in extra_keys:
        formatted = _format_projection_value(projection.get(key))
        if formatted:
            lines.append(f"### {key}")
            lines.append(formatted)
            lines.append("")
    return lines


_TASK_LINES = {
    "execute": "按已批准计划执行并交付可核验工件；遵守角色/写集/最小 diff/单一写者边界。",
    "blind": "仅依据下方投影独立完成；只使用本简报内容，不读取投影之外的材料。",
    "audit": "按候选工件做独立审计；候选引用仅在 prompt 内作为审查输入，不写入输出记录。",
    "evidence": "只读证据核查；不修改文件；每条结论附可定位证据（路径/行号/节/式/表/图）。",
}
_LIMIT_LINES = [
    "子代理看不到主会话上下文；只按本简报工作。",
    "达到停止条件（无新证据、同错重复、连续无进展、上下文预算预警、范围变化）时先停并写最小交接/报告，不自动重派/拆单/无界续谈。",
    "遵守角色/写集/输出/停止条件；用户当次指令与 skill 强制纪律/安全门优先于软思考，冲突显式报告并给安全替代/请求确认。",
    "无强制派发/token 上限、无新增 deny/ask；可测 provider usage 才记录，未测标未测、不把本地字节折算 token/缓存。",
]


def render_brief_prompt(record_meta: dict, projection: dict, source_refs: list,
                        omitted: list, warnings: list) -> str:
    """渲染 `brief-v1` 源 prompt；确定性、无时间戳。"""
    meta = record_meta if isinstance(record_meta, dict) else {}
    purpose = meta.get("purpose")
    role = meta.get("role")
    task_mode = meta.get("task_mode")
    plan_key = meta.get("plan_key")
    criterion = meta.get("criterion")
    template_version = meta.get("template_version") or BRIEF_TEMPLATE_VERSION
    lines: list[str] = [
        f"# PhysGo run-plan brief（{template_version}）",
        f"- plan: {plan_key}",
        f"- purpose: {purpose}",
        f"- role: {role}",
        f"- task_mode: {task_mode}",
        f"- criterion: {criterion or '-'}",
        f"- isolation_level: {meta.get('isolation_level') or '-'}",
    ]
    if meta.get("dispatch_mode"):
        lines.append(f"- dispatch_mode: {meta.get('dispatch_mode')}")
    if meta.get("review_mode"):
        lines.append(f"- review_mode: {meta.get('review_mode')}")
    if meta.get("milestone_risk"):
        lines.append(f"- milestone_risk: {meta.get('milestone_risk')}")
    lines.extend(["", "## 任务", _TASK_LINES.get(purpose, _TASK_LINES["execute"]), ""])
    lines.extend(["## 投影"])
    lines.extend(_render_projection(projection if isinstance(projection, dict) else {}))
    # blind prompt 不给路径（投影文本已自包含）；其余用途给出可见来源路径
    if purpose != "blind":
        ref_lines = []
        for ref in source_refs or []:
            if not isinstance(ref, dict):
                continue
            path = ref.get("path")
            if not path or str(path).startswith("<redacted"):
                continue
            ref_lines.append(
                f"- {path} (sha256={str(ref.get('sha256', ''))[:12]}..., "
                f"bytes={ref.get('bytes')})"
            )
        if ref_lines:
            lines.extend(["## 来源"])
            lines.extend(ref_lines)
            lines.append("")
    if omitted and purpose not in ("blind",):
        lines.extend(["## 省略"])
        for item in omitted:
            lines.append(f"- {item}")
        lines.append("")
    if warnings:
        lines.extend(["## 警告"])
        for item in warnings:
            lines.append(f"- {item}")
        lines.append("")
    lines.extend(["## 限制与停止条件"])
    for item in _LIMIT_LINES:
        lines.append(f"- {item}")
    lines.append("")
    if task_mode == "evidence":
        lines.append("输出：只读证据；不得为交付新建文件；按 physgo_return 信封返回 status 与 evidence/定位。")
    else:
        lines.append("输出：按 physgo_return 信封返回；artifact 须把产物真实落盘并回报 files_written 路径。")
    return "\n".join(lines).rstrip() + "\n"


def _expected_submission_text(record_meta: dict, prompt_text: str, roles_data: dict) -> str:
    meta = record_meta if isinstance(record_meta, dict) else {}
    roles = roles_data if isinstance(roles_data, dict) else {}
    rules = roles.get("rules") if isinstance(roles.get("rules"), dict) else roles
    report_envelope = rules.get("report_envelope") if isinstance(
        rules.get("report_envelope"), str) else ""
    artifact_gate = rules.get("child_artifact_gate") is True
    requested = meta.get("task_mode", "artifact")
    effective = "artifact" if (artifact_gate and requested != "evidence") else "evidence"
    child_contract: list[str] = []
    if report_envelope:
        child_contract.append(
            f'回报格式：遵守 {report_envelope} 信封——结论、证据（路径/行号）、状态与判据分开写；'
            '禁止把"没查到"写成"没有"。'
        )
    if artifact_gate:
        child_contract.append(
            "child-artifact-gate：产物必须落盘才算完成（写出文件并回报其路径）；"
            "只在回复里贴内容不算交付。"
        )
    if effective == "artifact":
        mode_lines = [
            "任务类型：artifact（要求交付工件）。physgo_return 必须含 status、summary 与 "
            "files_written；files_written 里的路径必须真实落盘（绝对路径，或相对调用方会话 cwd），"
            "文件需存在、可读、非空。只有文件核验通过时才可写 status: completed；"
            "只在回复里贴内容不算交付。",
        ]
    else:
        mode_lines = [
            "任务类型：evidence（只读证据，不要求交付工件）。不要为了“交付”新建文件；"
            "physgo_return 必须含 status 与 evidence（或 citations/locators）列表，每条写"
            "「断言 → 原文定位（节/式/表/图/页码/行号）→ 原文引句」。"
            "只读任务允许且应当只返回引文与定位；汇总、定级与报告由主会话负责。",
        ]
    contract_lines = [*child_contract, *mode_lines]
    if not contract_lines:
        return prompt_text
    return (
        f"{prompt_text}\n\n【派发契约（由 roles.yml 注入，不可省）】\n"
        + "\n".join(f"- {line}" for line in contract_lines)
    )


def expected_submission_bytes(record_meta: dict, prompt_text: str, roles_data: dict) -> bytes:
    """`brief-v1` 最终提交字节（与 JS 插件模板逐字节一致）；返回 UTF-8 bytes。"""
    return _expected_submission_text(record_meta, prompt_text, roles_data).encode("utf-8")


# ── roles.yml 只读解析 ───────────────────────────────────────────────────────

def _default_roles_candidates() -> list[Path]:
    candidates: list[Path] = []
    env_path = os.environ.get("PHYSGO_ROLES_FILE")
    if env_path:
        candidates.append(Path(env_path))
    try:
        from . import paths_ops
        install_root = Path(paths_ops.resolve_paths()["install_root"])
        candidates.append(install_root / "ext" / "dispatch" / "roles.yml")
    except Exception:
        pass
    candidates.append(Path(__file__).resolve().parents[2] / "ext" / "dispatch" / "roles.yml")
    env_home = os.environ.get("DSH_HOME")
    if env_home:
        candidates.append(Path(env_home) / "physgo" / "dispatch" / "roles.yml")
    else:
        home = os.environ.get("HOME")
        if home:
            candidates.append(Path(home) / ".dsh" / "physgo" / "dispatch" / "roles.yml")
    return candidates


def _strip_yaml_comment(line: str) -> str:
    in_single = in_double = False
    out = []
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                break
        out.append(ch)
    return "".join(out)


def _parse_yaml_scalar(raw: str):
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    low = value.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    if re.fullmatch(r"-?\d+", value):
        return int(value)
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(part) for part in inner.split(",") if part.strip()]
    return value


def _parse_roles_text(text: str) -> dict:
    roles: list[dict] = []
    rules: dict = {}
    section: str | None = None
    current_role: dict | None = None
    role_item_indent: int | None = None
    role_key_indent: int | None = None
    rules_indent: int | None = None
    for raw in text.splitlines():
        line = _strip_yaml_comment(raw).rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            if stripped == "roles:":
                if current_role is not None:
                    roles.append(current_role)
                    current_role = None
                section = "roles"
                role_item_indent = None
                role_key_indent = None
            elif stripped == "rules:":
                if current_role is not None:
                    roles.append(current_role)
                    current_role = None
                section = "rules"
                rules_indent = None
            else:
                if current_role is not None:
                    roles.append(current_role)
                    current_role = None
                section = None
            continue
        if section == "roles":
            if stripped.startswith("- ") and (
                role_item_indent is None or indent == role_item_indent
            ):
                if role_item_indent is None:
                    role_item_indent = indent
                if current_role is not None:
                    roles.append(current_role)
                current_role = {}
                role_key_indent = indent + 2
                stripped = stripped[2:].strip()
                m = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", stripped)
                if m and m.group(1) in (
                    "slot", "provider", "model", "reasoning_effort", "manual_gate", "purpose"
                ):
                    current_role[m.group(1)] = _parse_yaml_scalar(m.group(2))
                continue
            if current_role is not None and role_key_indent is not None and indent == role_key_indent:
                m = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", stripped)
                if m and m.group(1) in (
                    "slot", "provider", "model", "reasoning_effort", "manual_gate", "purpose"
                ):
                    current_role[m.group(1)] = _parse_yaml_scalar(m.group(2))
                continue
        elif section == "rules":
            if rules_indent is None:
                rules_indent = indent
            if indent == rules_indent:
                m = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", stripped)
                if m:
                    rules[m.group(1)] = _parse_yaml_scalar(m.group(2))
    if current_role is not None:
        roles.append(current_role)
    return {"roles": roles, "rules": rules}


def load_roles_file_for_submission(path=None) -> dict:
    """只读加载 roles.yml 子集并校验；找不到/损坏 fail-closed（不写盘）。"""
    target: Path | None = None
    if path is not None:
        target = Path(path)
        if not target.is_file():
            raise BriefError("brief_roles_invalid", f"roles 文件不存在: {path}")
    else:
        for candidate in _default_roles_candidates():
            if candidate.is_file():
                target = candidate
                break
        if target is None:
            raise BriefError("brief_roles_invalid", "找不到 roles.yml（ext/dispatch/roles.yml）")
    try:
        text = target.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise BriefError("brief_roles_invalid", f"roles 文件不可读: {exc}") from exc
    parsed = _parse_roles_text(text)
    rules = parsed.get("rules") or {}
    roles = parsed.get("roles") or []
    if not isinstance(rules, dict) or not rules:
        raise BriefError("brief_roles_invalid", "roles.yml 缺少 rules 映射或不可解析")
    if "report_envelope" in rules and not isinstance(rules["report_envelope"], str):
        raise BriefError("brief_roles_invalid", "rules.report_envelope 必须是字符串")
    if "child_artifact_gate" in rules and not isinstance(rules["child_artifact_gate"], bool):
        raise BriefError("brief_roles_invalid", "rules.child_artifact_gate 必须是布尔值")
    for role in roles:
        for key in ("slot", "provider", "model"):
            if not isinstance(role.get(key), str) or not role.get(key).strip():
                raise BriefError("brief_roles_invalid",
                                 f"roles 项缺合法 {key}: {role!r}")
    return {"roles": roles, "rules": rules}


# ── 记录路径/读写生命周期 ─────────────────────────────────────────────────────

def _check_brief_dir_safety(root: Path, *, create: bool) -> Path:
    physgo = root / "PhysGo"
    if physgo.is_symlink():
        raise BriefError("brief_path_unsafe", "PhysGo 不得是 symlink")
    if not physgo.is_dir():
        raise BriefError("brief_project_not_found", f"PhysGo/ 不存在: {root}")
    brief_dir = physgo / BRIEF_DIR_NAME
    if brief_dir.is_symlink():
        raise BriefError("brief_path_unsafe", ".physgo-briefs 不得是 symlink")
    if brief_dir.exists() and not brief_dir.is_dir():
        raise BriefError("brief_path_unsafe", ".physgo-briefs 必须是普通目录")
    physgo_res = physgo.resolve()
    expected = physgo_res / BRIEF_DIR_NAME
    if brief_dir.exists():
        resolved = brief_dir.resolve()
        if resolved != expected or physgo_res not in resolved.parents:
            raise BriefError("brief_path_unsafe", ".physgo-briefs 越出项目 PhysGo/")
    elif create:
        try:
            os.mkdir(brief_dir, 0o700)
            os.chmod(brief_dir, 0o700)
        except OSError as exc:
            raise BriefError("brief_path_unsafe",
                             f"无法创建 .physgo-briefs: {exc}") from exc
    return brief_dir


def _record_file(root: Path, brief_id: str, *, for_write: bool) -> Path:
    if not isinstance(brief_id, str) or not BRIEF_ID_RE.match(brief_id):
        if isinstance(brief_id, str) and any(ch in brief_id for ch in ("/", "\\")) or (
            isinstance(brief_id, str) and ".." in brief_id
        ):
            raise BriefError("brief_path_unsafe", f"brief_id 路径不安全: {brief_id!r}")
        code = "brief_id_invalid" if for_write else "brief_record_not_found"
        raise BriefError(code, f"brief_id 不合法: {brief_id!r}")
    brief_dir = _check_brief_dir_safety(root, create=False)
    path = brief_dir / f"{brief_id}.json"
    if path.is_symlink():
        raise BriefError("brief_path_unsafe", f"brief 记录不得是 symlink: {brief_id}")
    if path.exists():
        if not path.is_file():
            raise BriefError("brief_path_unsafe", f"brief 记录必须是普通文件: {brief_id}")
        resolved = path.resolve()
        expected_parent = brief_dir.resolve()
        if resolved.parent != expected_parent:
            raise BriefError("brief_path_unsafe", f"brief 记录越出 .physgo-briefs: {brief_id}")
    return path


def _validate_record_shape(record: dict, requested_id: str) -> dict:
    if not isinstance(record, dict):
        raise BriefError("brief_record_corrupt", "brief 记录不是 JSON object")
    for field in _RECORD_FIELDS:
        if field not in record and field != "record_sha256":
            raise BriefError("brief_record_corrupt", f"brief 记录缺字段: {field}")
    if record.get("schema_version") != BRIEF_SCHEMA_VERSION:
        raise BriefError("brief_record_corrupt",
                         f"schema_version 不符: {record.get('schema_version')!r}")
    if record.get("protocol_version") != BRIEF_PROTOCOL_VERSION:
        raise BriefError("brief_record_corrupt",
                         f"protocol_version 不符: {record.get('protocol_version')!r}")
    if record.get("brief_id") != requested_id:
        raise BriefError("brief_record_corrupt", "brief_id 与请求不一致")
    claimed = record.get("record_sha256")
    if not isinstance(claimed, str) or not claimed:
        raise BriefError("brief_record_corrupt", "缺少 record_sha256")
    body = {k: v for k, v in record.items() if k != "record_sha256"}
    actual = sha256_text(canonical_json(body))
    if actual != claimed:
        raise BriefError("brief_record_hash_mismatch",
                         f"record_sha256 不匹配: expected={claimed} actual={actual}")
    try:
        _parse_time(record.get("issued_at"))
        _parse_time(record.get("expires_at"))
    except BriefError:
        raise
    return record


def record_status(record: dict, *, now=None) -> str:
    """返回 lifecycle 状态：`active` 或 `expired`（不修改/不删除记录）。"""
    expires = _parse_time(record.get("expires_at"))
    return "expired" if _coerce_now(now) >= expires else "active"


def load_brief_record(root, brief_id: str, *, now=None,
                      include_expired: bool = False) -> dict:
    """读取并校验 `PhysGo/.physgo-briefs/<brief_id>.json`（只读、零写、不取锁）。"""
    root_path = _project_root(root)
    path = _record_file(root_path, brief_id, for_write=False)
    if not path.exists():
        raise BriefError("brief_record_not_found", f"brief 记录不存在: {brief_id}")
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise BriefError("brief_record_corrupt",
                         f"brief 记录不可解析: {brief_id}: {exc}") from exc
    record = _validate_record_shape(data, brief_id)
    if not include_expired and record_status(record, now=now) == "expired":
        raise BriefError("brief_expired", f"brief 记录已过期: {brief_id}")
    return record


def list_brief_records(root, *, now=None, include_expired: bool = True) -> list[dict]:
    """列出（只读）合法记录元数据；损坏记录跳过并附错误标记，不删除任何文件。"""
    root_path = _project_root(root)
    brief_dir = root_path / "PhysGo" / BRIEF_DIR_NAME
    if not brief_dir.is_dir() or brief_dir.is_symlink():
        return []
    result: list[dict] = []
    for path in sorted(brief_dir.glob("*.json")):
        brief_id = path.stem
        try:
            record = load_brief_record(root_path, brief_id, now=now,
                                       include_expired=True)
        except BriefError as exc:
            result.append({"brief_id": brief_id, "state": "corrupt",
                           "error_code": exc.error_code, "error": str(exc)})
            continue
        state = record_status(record, now=now)
        if state == "expired" and not include_expired:
            continue
        result.append({"brief_id": brief_id, "state": state, "record": record})
    return result


# ── 签发 ─────────────────────────────────────────────────────────────────────

def _assert_issue_state_ready(root: Path, state: dict, plan_key: str) -> None:
    errors = state.get("errors") or []
    if not state.get("phase_dir") or not state.get("plan_file") or not state.get("plan_section") \
            or state.get("plan_section_sha256") is None:
        raise BriefError("brief_plan_not_found",
                         f"phase PLAN 的 {plan_key} 小节不存在/不可解析：{errors}")
    if any("歧义" in str(e) for e in errors):
        raise BriefError("brief_plan_not_found", f"plan/专项工件歧义：{errors}")
    specialist = state.get("specialist") if isinstance(state.get("specialist"), dict) else {}
    items = specialist.get("items") or []
    if specialist.get("approved") is False or any(
        isinstance(item, dict) and item.get("approved") is False for item in items
    ):
        raise BriefError("brief_approval_required",
                         "专项计划工件未获用户批准（approved=false）；先补批准")
    if state.get("archived") and not items:
        raise BriefError("brief_drift_blocking",
                         "plan 已归档关闭；不得直接签发 brief")
    if any("已归档关闭" in str(e) for e in errors) and not items:
        raise BriefError("brief_drift_blocking",
                         "plan 已归档关闭；不得直接签发 brief")
    run_state = state.get("run_state")
    if run_state is None:
        raise BriefError("brief_run_state_missing",
                         f"RUN-STATE 缺失（先 physgo run-plan init {plan_key}）")
    if isinstance(run_state, dict) and run_state.get("_corrupt"):
        raise BriefError("brief_run_state_corrupt", "RUN-STATE 不可解析")
    if any("不一致" in str(e) for e in errors):
        raise BriefError("brief_run_state_corrupt", f"RUN-STATE 与请求不一致：{errors}")
    drift = state.get("drift") or []
    if drift or state.get("blocking") or state.get("ok") is False:
        raise BriefError("brief_drift_blocking",
                         f"run-plan 漂移/阻塞：drift={drift} errors={errors}")


def issue_brief(
    root,
    plan_key: str,
    *,
    purpose: str,
    role=None,
    task_mode=None,
    criterion=None,
    ttl_seconds: int = DEFAULT_TTL_SECONDS,
    dispatch_mode: str = "fresh",
    reused_existing: bool = False,
    agent_id=None,
    dispatch_reason=None,
    constraint_basis=None,
    review_mode=None,
    milestone_risk=None,
    isolation_level=None,
    now=None,
    roles_file=None,
) -> dict:
    """签发 brief 并原子写 `PhysGo/.physgo-briefs/<brief_id>.json`（失败零半写）。"""
    root_path = _project_root(root)
    try:
        key = plan_id.canonical(plan_key)
    except ValueError as exc:
        raise BriefError("brief_usage", str(exc)) from exc
    ttl = _validate_ttl(ttl_seconds)
    issued_dt = _coerce_now(now)
    expires_dt = issued_dt + timedelta(seconds=ttl)
    issued_at = _format_time(issued_dt)
    expires_at = _format_time(expires_dt)

    try:
        state = run_plan_ops.status(root_path, key)
    except run_plan_ops.RunPlanError as exc:
        raise BriefError("brief_plan_not_found", str(exc)) from exc
    except (OSError, ValueError) as exc:
        raise BriefError("brief_plan_not_found", f"run-plan resolve 失败: {exc}") from exc
    _assert_issue_state_ready(root_path, state, key)

    # build_projection 需要 state；先按策略校验（kind/criterion/approval）
    policy = derive_purpose_policy(
        key, purpose, role=role, task_mode=task_mode, criterion=criterion,
        dispatch_mode=dispatch_mode, reused_existing=reused_existing,
        agent_id=agent_id, dispatch_reason=dispatch_reason,
        constraint_basis=constraint_basis, review_mode=review_mode,
        milestone_risk=milestone_risk, isolation_level=isolation_level,
        state=state,
    )
    purpose_val = policy["purpose"]
    role_val = policy["role"]
    task_mode_val = policy["task_mode"]
    criterion_val = policy["criterion"]

    proj_info = build_projection(
        root_path, key, purpose_val, role_val, task_mode_val, criterion_val, state
    )
    leak_risk = proj_info["leak_risk"]
    if purpose_val == "blind" and leak_risk == "high":
        raise BriefError("brief_leak_detected", "blind 投影泄漏风险高（high）")

    projection = proj_info["projection"]
    projection_hash = sha256_text(canonical_json(projection))
    source_refs_digest = proj_info["source_refs_digest"]
    source_refs = proj_info["source_refs"]
    omitted = proj_info["omitted"]
    warnings = proj_info["warnings"]

    meta = {
        **policy,
        "phase": state.get("phase"),
        "template_version": BRIEF_TEMPLATE_VERSION,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "ttl_seconds": ttl,
    }
    prompt_text = render_brief_prompt(
        meta, projection, source_refs, omitted, warnings
    )
    if purpose_val == "blind":
        # 最终盲推 prompt 不得出现候选路径/答案种子（投影文本已自包含）。
        if _CANDIDATE_PATH_RE.search(prompt_text) or _STRONG_LEAK_RE.search(prompt_text):
            raise BriefError("brief_leak_detected", "blind prompt 命中路径/答案泄漏规则")
    prompt_bytes = len(prompt_text.encode("utf-8"))
    prompt_sha256 = sha256_text(prompt_text)
    roles_data = load_roles_file_for_submission(roles_file)
    submitted_bytes = expected_submission_bytes(meta, prompt_text, roles_data)
    expected_submitted_sha256 = sha256_bytes(submitted_bytes)
    expected_prompt_sha256 = prompt_sha256

    brief_id_seed = {
        "plan_key": key,
        "purpose": purpose_val,
        "role": role_val,
        "task_mode": task_mode_val,
        "criterion": criterion_val,
        "template_version": BRIEF_TEMPLATE_VERSION,
        "prompt_sha256": prompt_sha256,
        "projection_hash": projection_hash,
        "source_refs_digest": source_refs_digest,
        "issued_at": issued_at,
        "ttl_seconds": ttl,
    }
    brief_id = BRIEF_ID_PREFIX + sha256_text(canonical_json(brief_id_seed))[:23]
    if not BRIEF_ID_RE.match(brief_id):
        raise BriefError("brief_usage", f"生成的 brief_id 不合法: {brief_id}")

    record_body = {
        "schema_version": BRIEF_SCHEMA_VERSION,
        "protocol_version": BRIEF_PROTOCOL_VERSION,
        "brief_id": brief_id,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "ttl_seconds": ttl,
        "plan_key": key,
        "phase": state.get("phase"),
        "purpose": purpose_val,
        "criterion": criterion_val,
        "role": role_val,
        "task_mode": task_mode_val,
        "template_version": BRIEF_TEMPLATE_VERSION,
        "prompt_sha256": prompt_sha256,
        "prompt_bytes": prompt_bytes,
        "projection_hash": projection_hash,
        "source_refs_digest": source_refs_digest,
        "source_refs_redacted": source_refs,
        "omitted": omitted,
        "warnings": warnings,
        "dispatch_mode": policy["dispatch_mode"],
        "reused_existing": policy["reused_existing"],
        "agent_id": policy["agent_id"],
        "dispatch_reason": policy["dispatch_reason"],
        "constraint_basis": policy["constraint_basis"],
        "review_mode": policy["review_mode"],
        "milestone_risk": policy["milestone_risk"],
        "isolation_level": policy["isolation_level"],
        "leak_risk": leak_risk,
        "state_baseline": proj_info["state_baseline"],
        "approval_summary": proj_info["approval_summary"],
    }
    record_sha256 = sha256_text(canonical_json(record_body))
    record = {**record_body, "record_sha256": record_sha256}

    # 路径安全检查先行（symlink/越界在取锁/写前 fail-closed，零写）
    _check_brief_dir_safety(root_path, create=False)
    try:
        with tx_lock.project_lock(root_path):
            brief_dir = _check_brief_dir_safety(root_path, create=True)
            record_path = brief_dir / f"{brief_id}.json"
            if record_path.is_symlink():
                raise BriefError("brief_path_unsafe", "brief 记录不得是 symlink")
            if record_path.exists():
                raise BriefError("brief_id_collision",
                                 f"brief_id 已存在（不覆盖）：{brief_id}")
            if record_path.resolve().parent != brief_dir.resolve():
                raise BriefError("brief_path_unsafe", "brief 记录路径越界")
            text = canonical_json(record) + "\n"
            try:
                atomic_io.write_text_atomic(record_path, text, mode=0o600)
            except OSError as exc:
                raise BriefError("brief_path_unsafe",
                                 f"写 brief 记录失败: {exc}") from exc
            # 回读校验（JSON + record_sha256）；失败清理新文件，零半写残留
            try:
                raw_back = record_path.read_text(encoding="utf-8")
                back = json.loads(raw_back)
                if not isinstance(back, dict) or back.get("record_sha256") != record_sha256:
                    raise ValueError("record_sha256 readback mismatch")
                body = {k: v for k, v in back.items() if k != "record_sha256"}
                if sha256_text(canonical_json(body)) != record_sha256:
                    raise ValueError("record hash readback mismatch")
            except (OSError, ValueError) as exc:
                try:
                    record_path.unlink(missing_ok=True)
                except OSError:
                    pass
                raise BriefError("brief_record_corrupt",
                                 f"brief 记录回读校验失败: {exc}") from exc
    except BriefError:
        raise
    except (OSError, ValueError, tx_lock.TxLockTimeout) as exc:
        raise BriefError("brief_write_failed", f"brief 写入失败: {exc}") from exc

    return {
        "brief_id": brief_id,
        "prompt_text": prompt_text,
        "prompt_sha256": prompt_sha256,
        "prompt_bytes": prompt_bytes,
        "role": role_val,
        "task_mode": task_mode_val,
        "template_version": BRIEF_TEMPLATE_VERSION,
        "expected_prompt_sha256": expected_prompt_sha256,
        "expected_submitted_sha256": expected_submitted_sha256,
        "projection_hash": projection_hash,
        "source_refs_digest": source_refs_digest,
        "source_refs": source_refs,
        "omitted": omitted,
        "warnings": warnings,
        "dispatch_mode": policy["dispatch_mode"],
        "reused_existing": policy["reused_existing"],
        "agent_id": policy["agent_id"],
        "dispatch_reason": policy["dispatch_reason"],
        "constraint_basis": policy["constraint_basis"],
        "review_mode": policy["review_mode"],
        "milestone_risk": policy["milestone_risk"],
        "isolation_level": policy["isolation_level"],
        "leak_risk": leak_risk,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "ttl_seconds": ttl,
        "plan_key": key,
        "phase": state.get("phase"),
        "purpose": purpose_val,
        "criterion": criterion_val,
        "schema_version": BRIEF_SCHEMA_VERSION,
        "protocol_version": BRIEF_PROTOCOL_VERSION,
    }


# ── verify-brief（C1-2：只读、零写、零锁、不调慢 git） ────────────────────────

def _approval_view(items) -> list[dict]:
    view: list[dict] = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        approval = item.get("approval") if isinstance(item.get("approval"), dict) else {}
        view.append({
            "kind": item.get("kind"),
            "path": item.get("path"),
            "approved": bool(item.get("approved")),
            "status": approval.get("status"),
            "approved_by": approval.get("approved_by"),
            "approved_at": approval.get("approved_at"),
            "approval_quote": approval.get("approval_quote"),
            "approval_scope": approval.get("approval_scope"),
        })
    return sorted(view, key=lambda row: (str(row.get("kind")), str(row.get("path"))))


def _structural_view(items) -> list[dict]:
    view: list[dict] = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        view.append({
            "kind": item.get("kind"),
            "path": item.get("path"),
            "sha256": item.get("sha256"),
            "contract_sha256": item.get("contract_sha256"),
        })
    return sorted(view, key=lambda row: (str(row.get("kind")), str(row.get("path"))))


def _check_review_mode_for_verify(record: dict, final_close=None) -> None:
    review_mode = record.get("review_mode")
    if review_mode not in ("self", "reuse"):
        return
    if final_close is False:
        return
    if final_close is True:
        raise BriefError(
            "brief_review_mode_forbidden",
            f"最终收口/交付验收 review_mode={review_mode!r} 被拒（必须为 new）",
        )
    # CLI 无单独 final-close 标志：低风险中间里程碑显式记录原因/约束依据才允许
    # self/reuse；否则按最终收口 fail-closed（最终 fresh 不可省）。
    if not (
        record.get("milestone_risk") == "low"
        and isinstance(record.get("dispatch_reason"), str)
        and record.get("dispatch_reason").strip()
        and isinstance(record.get("constraint_basis"), str)
        and record.get("constraint_basis").strip()
    ):
        raise BriefError(
            "brief_review_mode_forbidden",
            f"review_mode={review_mode!r} 仅允许低风险中间里程碑并记录 "
            "dispatch_reason/constraint_basis；最终收口/交付验收必须 new",
        )


def validate_brief_against_current(
    root,
    record: dict,
    *,
    purpose,
    role,
    task_mode,
    template_version,
    criterion=None,
    route_provider=None,
    route_model=None,
    roles_file=None,
    final_close=None,
) -> dict:
    """按当前仓库基线重算记录投影/预期 prompt/最终提交字节；只读、零写。

    不改记录、不写 RUN-STATE、不取写锁、不调用 git。返回预期字节与摘要，
    供 `verify_brief` 与实际提交字节逐字节比对。
    """
    root_path = _project_root(root)
    if not isinstance(record, dict) or not record.get("plan_key"):
        raise BriefError("brief_record_corrupt", "brief 记录对象不可用")
    if purpose not in PURPOSES:
        raise BriefError("brief_purpose_role_mismatch",
                         f"未知 purpose={purpose!r}")
    if purpose != record.get("purpose"):
        raise BriefError("brief_conflict",
                         f"purpose={purpose!r} 与记录 {record.get('purpose')!r} 不一致")
    policy = PURPOSE_TABLE[purpose]
    if role not in policy["allowed_roles"] or role != record.get("role"):
        raise BriefError("brief_purpose_role_mismatch",
                         f"role={role!r} 与 purpose={purpose} / 记录不一致")
    if task_mode not in policy["task_modes"] or task_mode != record.get("task_mode"):
        raise BriefError("brief_task_mode_mismatch",
                         f"task_mode={task_mode!r} 与 purpose={purpose} / 记录不一致")
    if template_version != BRIEF_TEMPLATE_VERSION or template_version != record.get("template_version"):
        raise BriefError("brief_template_version_mismatch",
                         f"template_version={template_version!r} 与记录/冻结模板不一致")
    rec_criterion = record.get("criterion")
    if criterion is not None:
        crit = _normalize_criterion(criterion)
        if crit != rec_criterion:
            raise BriefError("brief_conflict",
                             f"criterion={crit!r} 与记录 {rec_criterion!r} 不一致")

    _check_review_mode_for_verify(record, final_close)

    plan_key = record.get("plan_key")
    try:
        state = run_plan_ops.status(root_path, plan_key, git_probe=False)
    except run_plan_ops.RunPlanError as exc:
        raise BriefError("brief_baseline_drift",
                         f"当前基线不可解析：{exc}") from exc
    except (OSError, ValueError) as exc:
        raise BriefError("brief_baseline_drift",
                         f"当前基线读取失败：{exc}") from exc

    baseline = record.get("state_baseline") if isinstance(record.get("state_baseline"), dict) else {}
    specialist = state.get("specialist") if isinstance(state.get("specialist"), dict) else {}
    current_items = specialist.get("items") or []
    old_items = baseline.get("specialist_items") or []

    # 批准变化优先于文件内容 hash 漂移（改 frontmatter 批准字段会同时改变文件 hash）
    if _approval_view(old_items) != _approval_view(current_items):
        raise BriefError("brief_approval_changed",
                         "专项计划批准状态/批准字段自签发起已变化")
    if bool(baseline.get("approved")) != bool(specialist.get("approved")):
        raise BriefError("brief_approval_changed",
                         "专项计划 approved 状态自签发起已变化")

    if not state.get("phase_dir") or not state.get("plan_file") or state.get("plan_section") is None:
        raise BriefError("brief_baseline_drift",
                         f"phase PLAN / {plan_key} 小节已不可解析/缺失：{state.get('errors')}")
    if (
        state.get("plan_file") != baseline.get("plan_file")
        or state.get("plan_sha256") != baseline.get("plan_sha256")
        or state.get("plan_section_sha256") != baseline.get("plan_section_sha256")
    ):
        raise BriefError("brief_baseline_drift",
                         "PLAN 文件或小节基线 hash 自签发起已变化")
    if _state_kind(state) != baseline.get("specialist_kind"):
        raise BriefError("brief_baseline_drift",
                         "专项计划 kind 自签发起已变化")
    if _structural_view(old_items) != _structural_view(current_items):
        raise BriefError("brief_baseline_drift",
                         "专项计划文件/契约 hash 自签发起已变化（定义/锚/候选或文件内容漂移）")
    if any("歧义" in str(err) for err in state.get("errors") or []) or state.get("archived"):
        raise BriefError("brief_baseline_drift",
                         "专项计划歧义或归档状态变化")
    if state.get("blocking") or state.get("ok") is False or state.get("drift"):
        raise BriefError(
            "brief_baseline_drift",
            f"当前 run-plan 基线漂移/阻塞：drift={state.get('drift')} errors={state.get('errors')}",
        )

    declared = _declared_criteria(state)
    if rec_criterion and declared and rec_criterion not in declared:
        raise BriefError("brief_criterion_undeclared",
                         f"criterion={rec_criterion!r} 已不在当前 PLAN 声明集 {declared}")
    kind = _state_kind(state)
    if kind is not None and kind in policy["criterion_required_for"] and not rec_criterion:
        raise BriefError("brief_criterion_undeclared",
                         f"kind={kind} 的记录缺少 criterion")

    try:
        proj_info = build_projection(
            root_path, plan_key, purpose, role, task_mode, rec_criterion, state
        )
    except BriefError as exc:
        raise BriefError("brief_baseline_drift",
                         f"当前投影无法重建（基线变化）：{exc}") from exc
    if proj_info.get("source_refs_digest") != record.get("source_refs_digest"):
        raise BriefError("brief_baseline_drift",
                         "source_refs_digest 自签发起已变化（来源/候选工件漂移）")
    projection = proj_info.get("projection") or {}
    projection_hash = sha256_text(canonical_json(projection))
    if projection_hash != record.get("projection_hash"):
        raise BriefError("brief_baseline_drift",
                         "projection_hash 自签发起已变化（定义/锚/来源投影漂移）")

    roles_data = load_roles_file_for_submission(roles_file)
    if route_provider is not None or route_model is not None:
        binding = next(
            (r for r in roles_data.get("roles") or [] if r.get("slot") == role),
            None,
        )
        if not isinstance(binding, dict):
            raise BriefError("brief_route_mismatch",
                             f"roles 文件缺少 slot={role!r} 绑定")
        if route_provider is not None and route_provider != binding.get("provider"):
            raise BriefError(
                "brief_route_mismatch",
                f"route_provider={route_provider!r} 与 roles 绑定 "
                f"{binding.get('provider')!r} 不一致",
            )
        if route_model is not None and route_model != binding.get("model"):
            raise BriefError(
                "brief_route_mismatch",
                f"route_model={route_model!r} 与 roles 绑定 "
                f"{binding.get('model')!r} 不一致",
            )

    meta = {
        "plan_key": record.get("plan_key"),
        "purpose": record.get("purpose"),
        "role": record.get("role"),
        "task_mode": record.get("task_mode"),
        "criterion": record.get("criterion"),
        "template_version": record.get("template_version"),
        "isolation_level": record.get("isolation_level"),
        "dispatch_mode": record.get("dispatch_mode"),
        "review_mode": record.get("review_mode"),
        "milestone_risk": record.get("milestone_risk"),
        "phase": record.get("phase"),
    }
    prompt_text = render_brief_prompt(
        meta, projection, proj_info.get("source_refs") or [],
        proj_info.get("omitted") or [], proj_info.get("warnings") or [],
    )
    expected_prompt_sha256 = sha256_text(prompt_text)
    if expected_prompt_sha256 != record.get("prompt_sha256"):
        raise BriefError("brief_baseline_drift",
                         "重算 expected prompt_sha256 与记录不一致")
    if len(prompt_text.encode("utf-8")) != record.get("prompt_bytes"):
        raise BriefError("brief_baseline_drift",
                         "重算 expected prompt_bytes 与记录不一致")
    expected_submission = expected_submission_bytes(meta, prompt_text, roles_data)
    expected_submitted_sha256 = sha256_bytes(expected_submission)
    return {
        "ok": True,
        "record": record,
        "state": state,
        "projection": projection,
        "projection_hash": projection_hash,
        "source_refs_digest": proj_info.get("source_refs_digest"),
        "expected_prompt_text": prompt_text,
        "expected_prompt_sha256": expected_prompt_sha256,
        "expected_submission_bytes": expected_submission,
        "expected_submitted_sha256": expected_submitted_sha256,
        "prompt_sha256": record.get("prompt_sha256"),
        "roles_data": roles_data,
    }


def _read_actual_prompt_bytes(prompt_file=None, prompt_bytes=None, stdin_bytes=None) -> bytes:
    data = stdin_bytes if stdin_bytes is not None else prompt_bytes
    if data is not None:
        if isinstance(data, bytes):
            return data
        if isinstance(data, bytearray):
            return bytes(data)
        if isinstance(data, str):
            return data.encode("utf-8")
        raise BriefError("brief_usage", "prompt bytes 必须是 bytes/str")
    if isinstance(prompt_file, (bytes, bytearray)):
        return bytes(prompt_file)
    if prompt_file is None:
        raise BriefError("brief_usage",
                         "verify-brief 需要实际提交 prompt 字节（--prompt-file 或 prompt_bytes）")
    if str(prompt_file) == "-":
        stream = getattr(sys.stdin, "buffer", sys.stdin)
        raw = stream.read()
        if isinstance(raw, str):
            return raw.encode("utf-8")
        if isinstance(raw, (bytes, bytearray)):
            return bytes(raw)
        raise BriefError("brief_usage", "stdin 不可读取 prompt 字节")
    try:
        return Path(prompt_file).read_bytes()
    except OSError as exc:
        raise BriefError("brief_usage",
                         f"prompt 文件不可读: {type(exc).__name__}: {exc}") from exc


def verify_brief(
    root,
    brief_id: str,
    *,
    purpose,
    role,
    task_mode,
    template_version,
    prompt_file=None,
    prompt_bytes=None,
    stdin_bytes=None,
    route_provider=None,
    route_model=None,
    roles_file=None,
    now=None,
    final_close=None,
) -> dict:
    """校验 brief 与实际提交字节（只读、零写、零锁、不调 git）；不匹配 fail-closed。"""
    started = time.monotonic()

    def _check_deadline(stage: str) -> None:
        # 内层 SLA ≤5s（插件外层 10s kill+reap 兜底）；只读同步实现，按阶段边界
        # 协作检查截止时间，超时 fail-closed 且绝不返回成功载荷。
        if time.monotonic() - started > VERIFY_TIMEOUT_SECONDS:
            raise BriefError(
                "brief_verify_timeout",
                f"verify-brief 内层超时（>{VERIFY_TIMEOUT_SECONDS}s，stage={stage}）；"
                "只读 fail-closed 拒绝，插件零投递/外层 10s 兜底",
            )

    _check_deadline("start")
    root_path = _project_root(root)
    _check_deadline("project_root")
    record = load_brief_record(root_path, brief_id, now=now)
    _check_deadline("load_brief_record")
    info = validate_brief_against_current(
        root_path, record,
        purpose=purpose, role=role, task_mode=task_mode,
        template_version=template_version, criterion=None,
        route_provider=route_provider, route_model=route_model,
        roles_file=roles_file, final_close=final_close,
    )
    _check_deadline("validate_brief_against_current")
    actual = _read_actual_prompt_bytes(prompt_file, prompt_bytes, stdin_bytes)
    _check_deadline("read_prompt_bytes")
    expected = info["expected_submission_bytes"]
    actual_sha = sha256_bytes(actual)
    expected_sha = info["expected_submitted_sha256"]
    if actual != expected:
        raise BriefError(
            "brief_prompt_hash_mismatch",
            f"实际提交字节与预期不一致：expected={expected_sha} "
            f"actual={actual_sha} bytes(expected={len(expected)}, actual={len(actual)})",
        )
    _check_deadline("compare")
    return {
        "schema_version": BRIEF_SCHEMA_VERSION,
        "protocol_version": BRIEF_PROTOCOL_VERSION,
        "ok": True,
        "brief_id": record.get("brief_id"),
        "expected_prompt_sha256": info["expected_prompt_sha256"],
        "expected_submitted_sha256": expected_sha,
        "submitted_prompt_sha256": actual_sha,
        "submitted_prompt_bytes": len(actual),
        "prompt_sha256": record.get("prompt_sha256"),
        "role": record.get("role"),
        "task_mode": record.get("task_mode"),
        "template_version": record.get("template_version"),
        "purpose": record.get("purpose"),
        "dispatch_mode": record.get("dispatch_mode"),
        "delivery_state": "submitted",
        "error_code": None,
    }
