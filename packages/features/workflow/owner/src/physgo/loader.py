"""统一载荷面组装（loader.py）。

load(skill, cwd, phase) → dict 载荷。字段全部来自 PhysGo/ 文件直读（project_context），
零官方引擎依赖；按 skill 视图裁剪字段（engine-interface.md §5 / PHASE4 §4.1）。
"""

from __future__ import annotations

import base64
import binascii
import datetime
import hashlib
import json
import os
import re
from pathlib import Path

from . import __version__
from . import doc_ops
from . import next_action
from . import plan_parser
from . import project_context as pc
from . import state_v2_schema as s2
from . import status_ops


class LoaderError(Exception):
    """fail-closed 错误（非 PhysGo 项目根 / phase 歧义 / 未知视图）。"""

    def __init__(self, message: str = "", *, error_code: str | None = None,
                 details: dict | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.details = dict(details or {})

    def to_dict(self) -> dict:
        payload = {"schema_version": 1, "error": str(self)}
        if self.error_code:
            payload["error_code"] = self.error_code
        payload.update(self.details)
        return payload


E_LOADER_CURSOR_INVALID = "E_LOADER_CURSOR_INVALID"
E_LOADER_CURSOR_STALE = "E_LOADER_CURSOR_STALE"
E_LOADER_CURSOR_SCOPE_MISMATCH = "E_LOADER_CURSOR_SCOPE_MISMATCH"
E_LOADER_NOT_AUTHORIZED = "E_LOADER_NOT_AUTHORIZED"
E_LOADER_INDEX_COVERAGE_CONFLICT = "E_LOADER_INDEX_COVERAGE_CONFLICT"
LOADER_CURSOR_ERROR_CODES = (
    E_LOADER_CURSOR_INVALID,
    E_LOADER_CURSOR_STALE,
    E_LOADER_CURSOR_SCOPE_MISMATCH,
)
LOADER_ERROR_CODES = LOADER_CURSOR_ERROR_CODES + (
    E_LOADER_NOT_AUTHORIZED,
    E_LOADER_INDEX_COVERAGE_CONFLICT,
)
PROJECTION_VERSION = 1
DEFAULT_MAX_BYTES = 8192
CONTENT_AUTHORITY_SCOPES = ("content", "authorized_content", "full")


def canonical_json(obj) -> str:
    return s2.canonical_json(obj)


def canonical_bytes(obj) -> bytes:
    return s2.canonical_bytes(obj)


def canonical_sha256(obj) -> str:
    return s2.canonical_sha256(obj)


def _scope_authority(scope) -> str:
    if isinstance(scope, dict):
        value = scope.get("authority_scope", "base")
        return value if isinstance(value, str) and value else "base"
    if isinstance(scope, str) and scope:
        return scope
    return "base"


def _scope_allows_content(scope) -> bool:
    return _scope_authority(scope).lower() in CONTENT_AUTHORITY_SCOPES


def _scope_policy(scope) -> str:
    if isinstance(scope, dict):
        value = scope.get("policy_hash")
        if isinstance(value, str) and value:
            return value
    auth = _scope_authority(scope).lower()
    return "content-v1" if auth in CONTENT_AUTHORITY_SCOPES else "base-v1"


# ─── skill → 视图映射（A 型 10 个 + phase-op/project 视图） ──────────────────

_SKILL_VIEWS = {
    # 主链保留 skill（v0.8.0 批 3 原子切换后）
    "resume-work": "resume",
    "plan-phase": "phase",
    "verify-work": "phase",
    "sync-state": "sync",
    # phase 定位族
    "add-phase": "phase",
    "reset-phase": "phase",
    "show-phase": "phase",
    # v0.8.0 批 3：类型化 phase 落点 skill（07 矩阵 loader_view=phase；
    # 消费经校验的 phase_docs_dir/phase_work_dir/类型字段，规范 01 §10/08 §5）
    "literature-search": "phase",
    "literature-check": "phase",
    "literature-write": "phase",
    "deep-review": "phase",
    "citation-audit": "phase",
    "derivation-plan": "phase",
    "derivation-execute": "phase",
    "derivation-review": "phase",
    # 通用视图（skill 可按需调用）
    "phase-op": "phase",
    "project": "core",
    # 0.9.8：内容对齐审查（复用 phase 视图，不发明重复载荷）
    "content-review": "phase",
    # v1.0.0 P2：代码族（work/code/<dir_name>/）
    "code-plan": "phase",
    "code-execute": "phase",
    "code-review": "phase",
    # v1.0.0 tex 族：写作/审查/翻译用 project 载荷（core 视图），不发明重复视图
    "tex-write": "core",
    "tex-review": "core",
    "tex-translate": "core",
    # addendum-1：run-plan 用 phase 载荷（codex-consult 已于 1.0.1 删除）
    "run-plan": "phase",
}

# 载荷字段分组（视图 = 字段集合）
_CORE_FIELDS = (
    "schema_version",
    "loader_version",
    "skill",
    "project_root",
    "state_exists",
    "state_json_valid",
    "mode",
    "roadmap_exists",
    "project_name",
    "project_contract",
    "contract_gate_authoritative",
    "in_scope_items",
    "active_anchors",
    "position",
    "phases",
    "convention_lock",
    "intermediate_results",
    "continuation",
    "bindings",
)

_PHASE_FIELDS = (
    "phase_query",
    "phase_found",
    "phase_dir",
    "phase_number",
    "phase_name",
    "phase_slug",
    "padded_phase",
    "has_context",
    "has_plans",
    "plan_count",
    # v0.8.0 批 2 additive 字段（规范 01 §10 / 规范 08 §5；不改变既有字段名/语义/顺序）
    "phase_type",
    "phase_subtypes",
    "type_status",
    "phase_status",
    "phase_docs_dir",
    "phase_work_dir",
    # 0.9.0-b1：统一 PLAN parser 投影（additive）
    "plans_declared",
    "plan_parsed",
    # 0.9.2-b1（专项 A）：phase_id（additive；写口生成、resolve/refs 寻址层）
    "phase_id",
    # 0.9.6-b8：phase 完成单一真值（additive；引擎 next_action.phase_completed）
    "phase_completed",
    # 0.9.8（P0-ENG-04）：内容闭环派生状态（additive；aligned/divergent/none）
    "content_alignment_status",
    # v1.1.0 P1-C02 additive：DISCUSSION 有界字段 + 归档 stub（旧默认兼容）
    "has_discussion",
    "discussion_file",
    "discussion_count",
    "discussion_open_count",
    "discussion_recent",
    "discussion_omitted",
    "discussion_index_ref",
)

_RESUME_FIELDS = (
    "state_md_exists",
    "context_overview",
    "context_recent",
)

_SYNC_FIELDS = (
    "state_md_exists",
    "mirror_sync_pending",
)

_VIEW_FIELDS = {
    "core": _CORE_FIELDS,
    "phase": _CORE_FIELDS + _PHASE_FIELDS,
    "resume": _CORE_FIELDS + _RESUME_FIELDS + _PHASE_FIELDS,
    "sync": _CORE_FIELDS + _SYNC_FIELDS,
}


def list_views() -> list[str]:
    """可用的视图名（A 型 skill 名 + 通用 phase-op/project）。"""
    return sorted(set(_SKILL_VIEWS))


def view_for_skill(skill: str) -> str:
    key = skill[4:] if skill.startswith("phy-") else skill  # 兼容 phy- 前缀
    view = _SKILL_VIEWS.get(key)
    if view is None:
        raise LoaderError(
            f"unknown loader view for skill: {skill!r} (known: {', '.join(list_views())})"
        )
    return view


# ─── 载荷组装 ─────────────────────────────────────────────────────────────────


def _contract_fields(state: dict) -> dict:
    contract = state.get("project_contract")
    if not isinstance(contract, dict):
        contract = {}
    scope = contract.get("scope")
    if not isinstance(scope, dict):
        scope = {}
    in_scope = scope.get("in_scope")
    if not isinstance(in_scope, list):
        in_scope = []
    anchors = []
    references = contract.get("references")
    if isinstance(references, list):
        for ref in references:
            if isinstance(ref, dict) and ref.get("must_surface"):
                anchors.append({
                    "id": ref.get("id"),
                    "locator": ref.get("locator"),
                    "role": ref.get("role"),
                    "must_surface": True,
                })
    return {
        "project_contract": contract,
        "contract_gate_authoritative": bool(contract.get("schema_version")),
        "in_scope_items": in_scope,
        "active_anchors": anchors,
    }


def _as_dict(value, default=None) -> dict:
    return value if isinstance(value, dict) else (default if default is not None else {})


def _as_list(value, default=None) -> list:
    return value if isinstance(value, list) else (default if default is not None else [])


def _derived_position(root: Path, state: dict | None) -> dict:
    """0.9.8（§4.1）：position 派生字段——同名输出维持（存储字段停建/待迁移）。

    current_phase_name / total_phases / total_plans_in_phase / progress_percent
    由磁盘机器事实派生（存储值不再作为输出真值）。"""
    position = _as_dict(state.get("position")) if state else {}
    phases = pc.list_phases(root)
    total = len(phases)
    position["total_phases"] = total
    completed = 0
    current = position.get("current_phase")
    info = pc.find_phase(root, current) if isinstance(current, str) and current else None
    if info is None:
        position["current_phase_name"] = None
        position["total_plans_in_phase"] = None
    else:
        position["current_phase_name"] = info.get("phase_slug") or info.get("phase_name")
        declared = _plan_declared_fields(root, info).get("plans_declared") or []
        position["total_plans_in_phase"] = len(declared)
    for num in phases:
        try:
            status = status_ops.read_phase_status(root, num)
        except Exception:
            continue
        try:
            from . import next_action
            focus = {"status_exists": True, "status_valid": True, "status": status}
            if next_action.phase_completed(focus):
                completed += 1
        except Exception:
            continue
    position["progress_percent"] = round(completed * 100 / total) if total else 0
    return position


def _build_core(skill: str, root: Path, state: dict | None, state_json_status: str) -> dict:
    core = {
        "schema_version": 1,
        "loader_version": __version__,
        "skill": skill,
        "project_root": str(root),
        "state_exists": state_json_status != "missing",
        "state_json_valid": state_json_status == "ok",
        "mode": pc.project_mode(root),
        "roadmap_exists": pc.roadmap_exists(root),
        "project_name": pc.project_name(root, state),
        **(_contract_fields(state) if state else {
            "project_contract": {},
            "contract_gate_authoritative": False,
            "in_scope_items": [],
            "active_anchors": [],
        }),
        "position": _derived_position(root, state),
        "phases": pc.list_phases(root),
        "convention_lock": _as_dict(state.get("convention_lock")) if state else {},
        "intermediate_results": _as_list(state.get("intermediate_results")) if state else [],
        "continuation": _as_dict(state.get("continuation")) if state else {},
        "bindings": pc.project_bindings(root),
    }
    # Part 6 W3a: additive core archived_phases only when archive data exists.
    try:
        from . import archive_readers
        archived = archive_readers.core_archived_projection(root, state)
        state_has_archive = isinstance(state, dict) and isinstance(
            state.get("archived_phases"), dict) and bool(state.get("archived_phases"))
        any_phase_archived = False
        if not state_has_archive:
            for dir_name in pc.list_phases(root):
                num = dir_name.split("-", 1)[0]
                if archive_readers.is_phase_archived(root, num):
                    any_phase_archived = True
                    break
        if state_has_archive or any_phase_archived:
            core["archived_phases"] = archived
    except Exception:  # noqa: BLE001 - old projects unaffected on projection errors
        pass
    return core


def _phase_fields(root: Path, phase_query: str | None) -> dict:
    base = {
        "phase_query": phase_query,
        "phase_found": False,
        "phase_dir": None,
        "phase_number": None,
        "phase_name": None,
        "phase_slug": None,
        "padded_phase": None,
        "has_context": False,
        "has_plans": False,
        "plan_count": 0,
        # v0.8.0 批 2：phase_found=false 时新字段取缺省值（规范 01 §10）
        "phase_type": None,
        "phase_subtypes": [],
        "type_status": "missing",
        # 0.9.2-b1（专项 A）：phase_id additive（phase_found=false 缺省 None）
        "phase_id": None,
        "phase_status": None,
        # 0.9.6-b8：phase 完成单一真值（引擎 next_action.phase_completed，additive）
        "phase_completed": False,
        "phase_docs_dir": "",
        "phase_work_dir": "",
        # 0.9.0-b1：统一 PLAN parser 投影（additive；有 PLAN 文件时解析）
        "plans_declared": [],
        "plan_parsed": False,
        # 0.9.8（P0-ENG-04）：内容闭环派生状态（phase_found=false 缺省 None）
        "content_alignment_status": None,
        "has_discussion": False,
        "discussion_file": None,
        "discussion_count": 0,
        "discussion_open_count": 0,
        "discussion_recent": [],
        "discussion_omitted": 0,
        "discussion_index_ref": None,
    }
    if not phase_query:
        return base
    info = pc.find_phase(root, phase_query)
    if info is None:
        return base
    out = {
        "phase_query": phase_query,
        "phase_found": True,
        **info,
        **_phase_type_fields(root, phase_query),
        **_phase_status_field(root, phase_query),
        **_phase_subdir_fields(root, info),
        **_plan_declared_fields(root, info),
    }
    out.update(_discussion_fields(root, info))
    arch = pc.phase_archive_info(root, info.get("phase_number") or phase_query)
    if arch is not None:
        out["phase_archived"] = True
        out["archived_notice"] = arch["archived_notice"]
    try:
        from . import archive_readers
        proj = archive_readers.phase_projection(root, phase_query)
        if proj.get("phase_archived"):
            out.update({
                "phase_archived": True,
                "archive_ref": proj.get("archive_ref"),
                "archive_state": proj.get("archive_state"),
                "verification_label": proj.get("verification_label"),
                "restore_hint": proj.get("restore_hint"),
                "read_only": True,
                "write_allowed": False,
                "phase_completed": proj.get("phase_completed", False),
                "archive_discussion": proj.get("discussion"),
            })
    except Exception:  # noqa: BLE001 - additive read projection fail-soft
        pass
    return out


def _discussion_fields(root: Path, info: dict) -> dict:
    """P1-C02 bounded DISCUSSION derived fields (no raw read, fail-safe)."""
    base = {"has_discussion": False, "discussion_file": None,
            "discussion_count": 0, "discussion_open_count": 0,
            "discussion_recent": [], "discussion_omitted": 0,
            "discussion_index_ref": None}
    try:
        from . import context_ops
        num = info.get("phase_number")
        if not num:
            return base
        parsed = context_ops.parse_phase_discussion_index(root, str(num))
        if not parsed.get("exists"):
            return base
        entries = parsed.get("entries") or []
        recent = [{"discussion_id": e.get("discussion_id"),
                   "date": e.get("date"), "type": e.get("type"),
                   "status": e.get("status"), "summary": e.get("summary"),
                   "raw_pointer": e.get("raw_pointer")}
                  for e in entries[-5:]]
        ref = parsed.get("index_ref")
        return {"has_discussion": True, "discussion_file": ref,
                "discussion_count": int(parsed.get("count") or 0),
                "discussion_open_count": int(parsed.get("open_count") or 0),
                "discussion_recent": recent,
                "discussion_omitted": max(0, len(entries) - 5),
                "discussion_index_ref": ref}
    except Exception:
        return base


def _plan_declared_fields(root: Path, info: dict) -> dict:
    """0.9.0-b1：PLAN 统一解析投影 plans_declared / plan_parsed（fail-closed 缺省空）。"""
    if not info.get("has_plans"):
        return {"plans_declared": [], "plan_parsed": False}
    try:
        parsed = plan_parser.parse_phase_plan(root, info.get("phase_number"))
    except Exception:
        return {"plans_declared": [], "plan_parsed": False}
    return {"plans_declared": parsed.get("declared_plans") or [],
            "plan_parsed": bool(parsed.get("parsed"))}


def _phase_type_fields(root: Path, phase_query: str) -> dict:
    """类型元数据字段（规范 01 §10）：phase_type / phase_subtypes / type_status。

    type_status 派生三态恒在（规范 02 §4.2，定夺 D1）："ok"（文件合法且
    primary_type 非 null）/ "missing"（文件缺失或 primary_type null）/
    "invalid"（不可解析、schema_version 越界、primary_type 非法枚举）。
    经 status_ops.meta_file_status 与内容判断；任何读取异常不导致 load 失败（容错直读）。
    """
    try:
        file_status = status_ops.meta_file_status(root, phase_query)
        meta = status_ops.read_phase_meta(root, phase_query)
    except Exception:  # 容错直读：任何异常只影响新字段取值
        return {"phase_type": None, "phase_subtypes": [], "type_status": "invalid",
                "phase_id": None}  # 0.9.2-b1 additive
    if file_status != "ok" or meta is None:
        return {"phase_type": None, "phase_subtypes": [],
                "type_status": "missing" if file_status == "missing" else "invalid",
                "phase_id": None}  # 0.9.2-b1 additive
    primary = meta.get("primary_type")
    subtypes = meta.get("subtypes")
    if not isinstance(subtypes, list):
        subtypes = []
    pid = meta.get("phase_id")
    return {
        "phase_type": primary,
        "phase_subtypes": list(subtypes),
        "type_status": "ok" if primary is not None else "missing",
        # 0.9.2-b1（专项 A）：phase_id additive；缺省/非法形态 → None（容错直读）
        "phase_id": pid if isinstance(pid, str) and re.fullmatch(r"p-[0-9a-f]{8}", pid) else None,
    }


def _phase_status_field(root: Path, phase_query: str) -> dict:
    """phase_status（规范 01 §10）：read_phase_status 骨架/全量 + file_status 键；
    损坏（StatusError）→ null 降级（fail-closed 不返回可能失真的状态）。
    0.9.6-b8：同时暴露 phase_completed（引擎唯一完成真值，additive）。"""
    try:
        status = status_ops.read_phase_status(root, phase_query)
        file_status = status_ops.status_file_status(root, phase_query)
    except Exception:  # StatusError（损坏）/ 歧义等 → 降级 null
        return {"phase_status": None, "phase_completed": False,
                "content_alignment_status": None}
    if file_status != "ok":
        return {"phase_status": {**status, "file_status": file_status},
                "phase_completed": False, "content_alignment_status": None}
    # 单一完成真值：复用 next_action.phase_completed（不复制谓词逻辑）
    from . import next_action

    focus = {"status_exists": True, "status_valid": True, "status": status}
    # 0.9.8（P0-ENG-04）：内容闭环派生状态（检查异常 → None，不阻断投影）
    try:
        from . import content_alignment

        ca = content_alignment.check_phase(root, phase_query)
        ca_status = ca.get("status")
    except Exception:
        ca_status = None
    focus["content_alignment_status"] = ca_status
    try:
        completed = next_action.phase_completed(focus)
    except Exception:  # 容错直读：异常只影响新字段取值
        completed = False
    return {"phase_status": {**status, "file_status": file_status},
            "phase_completed": completed,
            "content_alignment_status": ca_status}


def _phase_subdir_fields(root: Path, info: dict) -> dict:
    """phase_docs_dir / phase_work_dir（规范 08 §5）：phase_dir 下受控子目录 docs/work。

    - 形态延续 phase_dir 先例：相对项目根字符串 "PhysGo/phases/<dir>/docs|work"；
    - 归属校验（§5.2）：解析后前缀包含于本 phase 目录才返回；逃逸（..）/符号链接
      出目录/异常 → 空串走缺省（任务指令 fail-soft；§5.3 的 LoaderError 由主会话定夺）；
    - 骨架缺失（手工建的旧 phase 无 docs/work）不阻断路径返回（§5.2 #4）。
    """
    out = {"phase_docs_dir": "", "phase_work_dir": ""}
    phase_rel = info.get("phase_dir")
    if not phase_rel:
        return out
    try:
        phase_abs = (Path(root) / phase_rel).resolve()
    except OSError:
        return out
    for key, sub in (("phase_docs_dir", "docs"), ("phase_work_dir", "work")):
        rel = f"{phase_rel}/{sub}"
        try:
            resolved = (Path(root) / rel).resolve()
        except OSError:
            continue
        if resolved == phase_abs or phase_abs in resolved.parents:
            out[key] = rel
    return out


def _context_fields(root: Path) -> dict:
    """resume 视图 context 字段（v2：累积式 CONTEXT.md 替代快照）。

    - context_overview: {exists(文件存在), path, modified(mtime ISO),
      overview_exists(总览区), overview_text(总览文本)}
    - context_recent: 各 phase 区块每个 plan 小节一条最近摘要
      [{phase, plan, title, completed, last_entry}]（phase 数字序）
    """
    path = pc.physgo_dir(root) / pc.CONTEXT_FILENAME
    modified = None
    if path.is_file():
        try:
            modified = datetime.datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds")
        except OSError:
            modified = None
    ov = pc.context_overview(root)
    return {
        "context_overview": {
            "exists": path.is_file(),
            "path": ov["path"],
            "modified": modified,
            "overview_exists": ov["exists"],
            "overview_text": ov["text"],
        },
        "context_recent": _context_recent(root),
    }


_PLAN_SECTION_RE = re.compile(r"^###\s+([0-9]+(?:\.[0-9]+)*)-([0-9]+)\s*(.*)$")
_PROMOTION_MARKER_RE = re.compile(
    r"^<!--\s*phy-promotion:\s*([0-9]+(?:\.[0-9]+)*-[0-9]{2}):[0-9a-f]{12}\s*-->$")


def _context_recent(root: Path) -> list[dict]:
    """各 phase 区块的最近工作摘要：每个 plan 小节取最后一条条目。

    v1.1.0（D3/INV-29，P1-C01）：completed 只复用
    ``next_action.plan_completed``（status 中 accepted_by_user 且非 stale；
    不要求 assessment pass；status 缺失/损坏/无法确定 → false）；promoted 只由
    项目 CONTEXT.md 中 ``context_ops.promote_plan`` 写入的确定式 marker
    ``<!-- phy-promotion: <plan_key>:<promotion_id> -->`` 识别（旧项目无
    marker → false；移除标题“已提升/完成”启发式）。旧输出形状兼容，additive
    ``promoted``。
    """
    from . import context_ops

    markers = context_ops.project_promotion_markers(root)
    status_cache: dict[str, dict] = {}
    recent: list[dict] = []
    for block in pc.context_phase_blocks(root):
        phase = block["phase"]
        plans_status = status_cache.get(phase)
        if plans_status is None:
            try:
                status = status_ops.read_phase_status(root, phase)
                raw_plans = status.get("plans") if isinstance(status, dict) else None
                plans_status = raw_plans if isinstance(raw_plans, dict) else {}
            except Exception:
                plans_status = {}
            status_cache[phase] = plans_status
        current: dict | None = None
        block_markers: list[str] = []
        before_len = len(recent)
        for raw in block["lines"]:
            line = raw.strip()
            marker = _PROMOTION_MARKER_RE.match(line)
            if marker is not None:
                block_markers.append(marker.group(1))
                continue
            m = _PLAN_SECTION_RE.match(line)
            if m:
                if current is not None:
                    recent.append(current)
                title = m.group(3).strip()
                plan_key = f"{m.group(1).zfill(2)}-{m.group(2).zfill(2)}"
                entry = plans_status.get(plan_key)
                completed = (bool(next_action.plan_completed(entry))
                             if isinstance(entry, dict) else False)
                current = {
                    "phase": phase,
                    "plan": plan_key,
                    "title": title,
                    "completed": completed,
                    "promoted": plan_key in markers,
                    "last_entry": None,
                }
                continue
            if current is not None and line.startswith("- "):
                current["last_entry"] = line[2:].strip()
        if current is not None:
            recent.append(current)
        # phase-level compression may leave only a deterministic marker line
        # （no ### plan heading）: still project promoted=True for that plan.
        if len(recent) == before_len:
            marker_plans = list(dict.fromkeys(
                block_markers
                + [k for k in markers if k.rsplit("-", 1)[0] == phase]))
            for marker_plan in marker_plans:
                entry = plans_status.get(marker_plan)
                recent.append({
                    "phase": phase,
                    "plan": marker_plan,
                    "title": "",
                    "completed": (bool(next_action.plan_completed(entry))
                                  if isinstance(entry, dict) else False),
                    "promoted": True,
                    "last_entry": None,
                })
    return recent


# ─── Part7 S5.1：读时派生摘要/导航索引/覆盖/source_hashes（无持久镜像） ─────


_PHASE_DIR_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)*)(?:-(.*))?$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_CURSOR_REQUIRED_FIELDS = (
    "v", "projection_version", "skill", "phase", "authority_scope",
    "policy_hash", "source_hashes_digest", "offset",
)
_CURSOR_ALLOWED_FIELDS = frozenset(_CURSOR_REQUIRED_FIELDS) | {"limit"}
_COMPACT_REQUIRED_FIELDS = (
    "projection_version", "schema_version", "loader_version", "skill",
    "project_root", "mode", "state_exists", "state_json_valid",
    "roadmap_exists", "project_name", "focus", "constraints", "handoff_ref",
    "dirty_and_pending", "bindings", "pending_todos", "next_action",
    "omitted", "source_hashes", "project_digest", "phase_index",
    "index_coverage", "bytes",
)


def _read_json_structural(path: Path):
    """Read a structural JSON container and let callers project whitelist fields.

    M06 container-read boundary: `.physgo-phase.json`, `.physgo-status.json`
    and `state.json` are single-file structural containers, so the container
    bytes are parsed as a whole JSON document and immediately reduced by the
    field-whitelist projectors (`_project_phase_meta`, `_project_phase_status`,
    `_project_state_structural`). Content field values (notes, review
    findings, narrative/synthesis bodies) are never hashed, emitted, cached,
    paginated or persisted; unauthorized content files (PLAN/SUMMARY/CONTEXT/
    DISCUSSION/work) are never opened/read/stat/hashed in structure scope.
    """
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _read_state_structural_with_status(root: Path) -> tuple[dict | None, str]:
    """Single-read state.json loader for structure scope (M06).

    Returns (projected_state, status) with status in missing/ok/invalid using
    the same container bytes exactly once; avoids the separate
    ``pc.state_json_status`` second whole-file read.
    """
    path = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    if not path.is_file():
        return None, "missing"
    raw = _read_json_structural(path)
    if not isinstance(raw, dict):
        return None, "invalid"
    return _project_state_structural(raw), "ok"


_PHASE_META_STRUCT_KEYS = (
    "schema_version", "primary_type", "subtypes", "phase_id", "archived",
    "archive_ref",
)
_ACCEPTANCE_STRUCT_KEYS = (
    "accepted_by_user", "accepted_at", "stale", "close_id", "result_id",
    "result_version", "evidence_target_sha256", "acceptance_sha256",
    "override", "baseline_sha256",
)
_ASSESSMENT_STRUCT_KEYS = (
    "status", "source", "stale", "provisional", "reviewed_by",
    "updated_at", "evidence",
)
_SESSION_STRUCT_KEYS = ("dirty", "last_saved_revision", "revision")


def _copy_structural(value):
    if isinstance(value, (dict, list)):
        return json.loads(json.dumps(value, ensure_ascii=False))
    return value


def _project_phase_meta(meta) -> dict | None:
    """Field whitelist for .physgo-phase.json (M06 structure scope)."""
    if not isinstance(meta, dict):
        return None
    out = {}
    for key in _PHASE_META_STRUCT_KEYS:
        if key in meta:
            out[key] = _copy_structural(meta[key])
    return out


def _project_phase_status(status) -> dict | None:
    """Field whitelist for .physgo-status.json (drops content fields).

    Only structural status/acceptance/session/archive fields are retained;
    content fields (assessment notes, content_review findings/details, etc.)
    are never projected, hashed, cached or paginated in structural scope.
    """
    if not isinstance(status, dict):
        return None
    out: dict = {}
    if "schema_version" in status:
        out["schema_version"] = status.get("schema_version")
    if "archived" in status:
        out["archived"] = status.get("archived")
    if "archive" in status:
        archive = status.get("archive")
        if isinstance(archive, dict):
            out["archive"] = {
                "archive_ref": _copy_structural(archive.get("archive_ref")),
            }
        else:
            out["archive"] = archive
    plans = status.get("plans")
    if isinstance(plans, dict):
        projected_plans: dict = {}
        for key, entry in plans.items():
            if not isinstance(entry, dict):
                projected_plans[key] = entry
                continue
            projected: dict = {}
            acc = entry.get("acceptance")
            if isinstance(acc, dict):
                projected["acceptance"] = {
                    k: _copy_structural(acc[k])
                    for k in _ACCEPTANCE_STRUCT_KEYS if k in acc}
            asm = entry.get("assessment")
            if isinstance(asm, dict):
                projected["assessment"] = {
                    k: _copy_structural(asm[k])
                    for k in _ASSESSMENT_STRUCT_KEYS if k in asm}
            projected_plans[key] = projected
        out["plans"] = projected_plans
    else:
        out["plans"] = plans
    pa = status.get("phase_acceptance")
    if isinstance(pa, dict):
        out["phase_acceptance"] = {
            k: _copy_structural(pa[k])
            for k in _ACCEPTANCE_STRUCT_KEYS if k in pa}
    else:
        out["phase_acceptance"] = pa
    session = status.get("session")
    if isinstance(session, dict):
        out["session"] = {
            k: _copy_structural(session[k])
            for k in _SESSION_STRUCT_KEYS if k in session}
    else:
        out["session"] = session
    return out


def _project_evidence_refs_struct(refs):
    if not isinstance(refs, list):
        return refs
    out = []
    for ref in refs:
        if not isinstance(ref, dict):
            out.append(ref)
            continue
        out.append({k: _copy_structural(ref[k]) for k in (
            "kind", "locator", "anchor", "phase", "plan", "archive_ref")
            if k in ref})
    return out


def _project_current_synthesis_struct(synth):
    if not isinstance(synth, dict):
        return synth
    out: dict = {}
    for key in ("schema_version", "updated_at", "updated_by"):
        if key in synth:
            out[key] = synth.get(key)
    method = synth.get("method")
    if isinstance(method, dict):
        projected = {k: _copy_structural(method[k]) for k in (
            "entry_id", "status", "date", "decision_ref") if k in method}
        if "evidence_refs" in method:
            projected["evidence_refs"] = _project_evidence_refs_struct(
                method.get("evidence_refs"))
        out["method"] = projected
    elif method is not None:
        out["method"] = method
    for field in ("code", "data"):
        rows = synth.get(field)
        if isinstance(rows, list):
            projected_rows = []
            for row in rows:
                if not isinstance(row, dict):
                    projected_rows.append(row)
                    continue
                projected = {k: _copy_structural(row[k]) for k in (
                    "entry_id", "kind", "locator", "status",
                    "evidence_status") if k in row}
                if "evidence_refs" in row:
                    projected["evidence_refs"] = _project_evidence_refs_struct(
                        row.get("evidence_refs"))
                projected_rows.append(projected)
            out[field] = projected_rows
        elif rows is not None:
            out[field] = rows
    for field in ("selected_results", "active_decisions",
                  "limits_and_unresolved", "negative_results"):
        rows = synth.get(field)
        if not isinstance(rows, list):
            if field in synth:
                out[field] = rows
            continue
        projected_rows = []
        for row in rows:
            if not isinstance(row, dict):
                projected_rows.append(row)
                continue
            if field == "selected_results":
                keys = ("result_id", "claim_kind", "uncertainty_status",
                        "evidence_status", "status", "acceptance_ref")
                ref_field = "evidence_refs"
            elif field == "active_decisions":
                keys = ("decision_id", "phase", "status", "date",
                        "discussion_ref")
                ref_field = "evidence_refs"
            elif field == "limits_and_unresolved":
                keys = ("entry_id", "status")
                ref_field = "refs"
            else:
                keys = ("entry_id", "status", "ref")
                ref_field = None
            projected = {k: _copy_structural(row[k]) for k in keys
                         if k in row}
            if ref_field and ref_field in row:
                projected[ref_field] = _project_evidence_refs_struct(
                    row.get(ref_field))
            projected_rows.append(projected)
        out[field] = projected_rows
    return out


def _project_state_structural(state):
    """Field whitelist for state.json in structural scope (M06)."""
    if not isinstance(state, dict):
        return state
    out: dict = {}
    for key in (
            "_version", "state_schema_version", "state_revision",
            "position", "project_contract", "convention_lock",
            "continuation", "pending_todos", "open_questions",
            "archived_phases", "legacy_migrations", "mirror_sync_pending",
            "history_index"):
        if key in state:
            out[key] = _copy_structural(state[key])
    results = state.get("intermediate_results")
    if isinstance(results, list):
        out["intermediate_results"] = [
            ({k: _copy_structural(r[k]) for k in ("id", "phase")
              if k in r} if isinstance(r, dict) else r)
            for r in results]
    elif "intermediate_results" in state:
        out["intermediate_results"] = results
    decisions = state.get("decisions")
    if isinstance(decisions, list):
        out["decisions"] = [
            ({k: _copy_structural(d[k]) for k in ("entry_id", "phase")
              if k in d} if isinstance(d, dict) else d)
            for d in decisions]
    elif "decisions" in state:
        out["decisions"] = decisions
    if "current_synthesis" in state:
        out["current_synthesis"] = _project_current_synthesis_struct(
            state.get("current_synthesis"))
    return out


def _read_phase_meta_structural(path: Path) -> dict | None:
    return _project_phase_meta(_read_json_structural(path))


def _read_phase_status_structural(path: Path) -> dict | None:
    return _project_phase_status(_read_json_structural(path))


def _sha_phase_structural(path: Path, kind: str, *,
                          content_allowed: bool) -> str:
    if content_allowed:
        return _sha_file_or_marker(path, content_allowed=True)
    if not path.is_file():
        return "missing"
    raw = _read_json_structural(path)
    if raw is None:
        return "invalid"
    projected = _project_phase_meta(raw) if kind == "meta" \
        else _project_phase_status(raw)
    return canonical_sha256(projected)


def _sha_file_or_marker(path: Path, *, content_allowed: bool,
                        missing: str = "missing") -> str:
    if not content_allowed:
        return "not_authorized"
    try:
        if not path.is_file():
            return missing
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return missing


def _phase_dir_names(root: Path) -> list[str]:
    return pc.list_phases(root)


def _phase_dir_parts(dir_name: str) -> tuple[str, str | None] | None:
    m = _PHASE_DIR_RE.match(dir_name)
    if not m:
        return None
    num = pc.phase_normalize(m.group(1))
    slug = m.group(2) or None
    return num, slug


def _phase_structural_row(root: Path, dir_name: str,
                          state: dict | None) -> tuple[dict | None, dict | None, str | None]:
    parts = _phase_dir_parts(dir_name)
    if parts is None:
        return None, None, dir_name
    num, slug = parts
    pdir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / dir_name
    meta = _read_phase_meta_structural(pdir / ".physgo-phase.json")
    status = _read_phase_status_structural(pdir / ".physgo-status.json")
    meta_valid = isinstance(meta, dict)
    status_valid = isinstance(status, dict)
    archived_ref = None
    archived_phases = state.get("archived_phases") if isinstance(state, dict) else None
    if isinstance(archived_phases, dict):
        for key, rec in archived_phases.items():
            if pc.phase_normalize(str(key)) == num and isinstance(rec, dict):
                if isinstance(rec.get("archive_ref"), dict):
                    archived_ref = json.loads(json.dumps(rec["archive_ref"]))
                break
    meta_archived = meta_valid and (
        meta.get("archived") is True or bool(meta.get("archive_ref"))
        or meta.get("archived") not in (None, False))
    status_archived = status_valid and (
        status.get("archived") is True or bool(status.get("archive")))
    archived = bool(archived_ref or meta_archived or status_archived)
    if archived_ref is None:
        if meta_valid and isinstance(meta.get("archive_ref"), dict):
            archived_ref = json.loads(json.dumps(meta["archive_ref"]))
        elif status_valid and isinstance(status.get("archive"), dict):
            ar = status["archive"].get("archive_ref")
            if isinstance(ar, dict):
                archived_ref = json.loads(json.dumps(ar))
    plans = []
    if status_valid and isinstance(status.get("plans"), dict):
        plans = sorted(k for k in status["plans"] if isinstance(k, str))
    state_value = "unknown"
    if archived:
        state_value = "archived"
    elif status_valid:
        pa = status.get("phase_acceptance")
        plan_entries = status.get("plans") if isinstance(status.get("plans"), dict) else {}
        accepted_all = bool(plan_entries) and all(
            isinstance(e, dict) and isinstance(e.get("acceptance"), dict)
            and e["acceptance"].get("accepted_by_user") is True
            and e["acceptance"].get("stale") is not True
            for e in plan_entries.values())
        phase_acc = isinstance(pa, dict) \
            and pa.get("accepted_by_user") is True \
            and pa.get("stale") is not True
        if accepted_all and phase_acc:
            state_value = "completed"
        else:
            session = status.get("session") if isinstance(status.get("session"), dict) else {}
            if session.get("dirty") is True or plan_entries:
                state_value = "in_progress"
            else:
                state_value = "planned"
    rel_dir = f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{dir_name}"
    names: list[str] = []
    try:
        names = sorted(os.listdir(pdir))
    except OSError:
        names = []
    padded = num
    entry = {
        "id": num,
        "dir": rel_dir,
        "title": slug or dir_name,
        "title_availability": "structure_only",
        "state": state_value,
        "archived": bool(archived),
        "archive_ref": archived_ref,
        "plans": plans,
        "one_line": None,
        "one_line_availability": "not_authorized",
        "phase_number": num,
        "padded_phase": padded,
        "phase_slug": slug,
        "phase_name": slug,
        "phase_dir": rel_dir,
        "drilldown": {
            "title": f"{rel_dir}/{padded}-PLAN.md",
            "one_line": f"{rel_dir}/{padded}-SUMMARY.md",
            "plan": f"{rel_dir}/{padded}-PLAN.md",
            "context": f"{rel_dir}/{padded}-CONTEXT.md",
        },
    }
    return entry, {
        "meta": meta, "status": status, "meta_valid": meta_valid,
        "status_valid": status_valid, "names": names, "slug": slug,
        "padded": padded, "pdir": pdir, "dir_name": dir_name,
    }, None


def build_phase_index(root: str | Path, state: dict | None,
                      scope: str | dict | None = None) -> dict:
    root_path = Path(root)
    entries: list[dict] = []
    unknown: list[str] = []
    content_allowed = _scope_allows_content(scope)
    for dir_name in _phase_dir_names(root_path):
        entry, meta_info, bad = _phase_structural_row(root_path, dir_name, state)
        if bad is not None or entry is None:
            unknown.append(dir_name)
            continue
        if not meta_info["meta_valid"] and not meta_info["status_valid"]:
            unknown.append(dir_name)
        if content_allowed:
            pdir = meta_info["pdir"]
            padded = meta_info["padded"]
            plan_name = f"{padded}-PLAN.md"
            summary_name = f"{padded}-SUMMARY.md"
            names = meta_info["names"]
            if plan_name in names or "PLAN.md" in names:
                pf = pdir / (plan_name if plan_name in names else "PLAN.md")
                text = pc.read_text_file(pf)
                if text:
                    for line in text.splitlines():
                        s = line.strip()
                        if s.startswith("#"):
                            title = s.lstrip("#").strip()
                            if title:
                                entry["title"] = title
                                entry["title_availability"] = "checked"
                            break
            if summary_name in names or "SUMMARY.md" in names:
                sf = pdir / (summary_name if summary_name in names
                             else "SUMMARY.md")
                text = pc.read_text_file(sf)
                if text:
                    for line in text.splitlines():
                        s = line.strip()
                        if s and not s.startswith("#"):
                            entry["one_line"] = s[:240]
                            entry["one_line_availability"] = "checked"
                            break
        entries.append(entry)
    coverage = {
        "complete_for": ["phase_index"],
        "paged": {},
        "omitted": [],
        "unregistered_unknown": sorted(set(unknown)),
    }
    return {"entries": entries, "coverage": coverage}


def build_timeline_index(root: str | Path, state: dict | None = None,
                         scope: str | dict | None = None,
                         *, offset: int = 0, limit: int | None = None) -> dict:
    root_path = Path(root)
    content_allowed = _scope_allows_content(scope)
    drilldown = f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"
    if not content_allowed:
        coverage = {
            "complete_for": [],
            "paged": {"timeline_index": {"available": False, "total": 0}} ,
            "omitted": [{"index": "timeline_index",
                         "reason": "not_authorized", "count": None,
                         "drilldown": drilldown}],
            "unregistered_unknown": [],
        }
        return {"entries": [], "coverage": coverage,
                "availability": "not_authorized", "drilldown": drilldown}
    try:
        from . import context_ops
        lines = pc.read_context_file(root_path)
        if lines is None:
            lines = []
        parsed = context_ops.parse_context_events(lines)
        entries = []
        for ev in parsed["events"]:
            marker = ev["marker"]
            entries.append({
                "event_id": marker.get("event_id"),
                "kind": marker.get("kind"),
                "date": marker.get("date"),
                "phase": marker.get("phase"),
                "plan": marker.get("plan"),
                "refs": list(marker.get("refs") or []),
                "source": drilldown,
                "status": marker.get("status"),
                "source_line": ev.get("line_number"),
            })
        total = len(entries)
        end = total if limit is None else min(total, offset + limit)
        sliced = entries[offset:end]
        coverage = {
            "complete_for": ["timeline_index"],
            "paged": {"timeline_index": {
                "total": total, "returned": len(sliced),
                "offset": offset, "limit": limit,
                "has_more": end < total}},
            "omitted": ([{"index": "timeline_index", "reason": "paged",
                          "count": total - end, "drilldown": drilldown}]
                        if end < total else []),
            "unregistered_unknown": [],
        }
        return {"entries": sliced, "coverage": coverage,
                "availability": "checked"}
    except Exception:  # noqa: BLE001 - malformed CONTEXT fails closed as unknown
        coverage = {
            "complete_for": [], "paged": {"timeline_index": {"available": False}},
            "omitted": [{"index": "timeline_index", "reason": "unknown",
                         "count": None, "drilldown": drilldown}],
            "unregistered_unknown": [drilldown],
        }
        return {"entries": [], "coverage": coverage, "availability": "unknown",
                "drilldown": drilldown}


def _current_synthesis_structural(state: dict | None) -> dict:
    synth = state.get("current_synthesis") if isinstance(state, dict) else None
    if not isinstance(synth, dict):
        return {"present": False, "updated_at": None,
                "method": {"status": None}, "counts": {},
                "selected_result_ids": [], "limits_open_count": 0,
                "evidence_status_counts": {
                    k: 0 for k in s2.EVIDENCE_STATUS_ENUM},
                "availability": "missing"}
    count_fields = ("code", "data", "selected_results", "active_decisions",
                    "limits_and_unresolved", "negative_results")
    counts = {}
    for field in count_fields:
        rows = synth.get(field)
        counts[field] = len(rows) if isinstance(rows, list) else 0
    counts["method"] = 1 if isinstance(synth.get("method"), dict) else 0
    selected_ids = []
    evidence_counts = {k: 0 for k in s2.EVIDENCE_STATUS_ENUM}
    for row in synth.get("selected_results") or []:
        if not isinstance(row, dict):
            continue
        if isinstance(row.get("result_id"), str):
            selected_ids.append(row["result_id"])
        ev = row.get("evidence_status")
        if isinstance(ev, str) and ev in evidence_counts:
            evidence_counts[ev] += 1
    limits_open = 0
    limits = synth.get("limits_and_unresolved")
    if isinstance(limits, list):
        limits_open = sum(1 for row in limits
                          if isinstance(row, dict) and row.get("status") == "open")
    method = synth.get("method") if isinstance(synth.get("method"), dict) else {}
    return {
        "present": True,
        "updated_at": synth.get("updated_at"),
        "method": {"status": method.get("status")},
        "counts": counts,
        "selected_result_ids": selected_ids,
        "limits_open_count": limits_open,
        "evidence_status_counts": evidence_counts,
        "availability": "structure_only",
        "content_availability": "not_authorized",
    }


def build_pointer_index(root: str | Path, state: dict | None = None,
                        scope: str | dict | None = None,
                        *, offset: int = 0, limit: int | None = None) -> dict:
    root_path = Path(root)
    entries: list[dict] = []
    if isinstance(state, dict):
        synth = state.get("current_synthesis")
        if isinstance(synth, dict):
            for field in ("selected_results",):
                rows = synth.get(field) or []
                if isinstance(rows, list):
                    for idx, row in enumerate(rows):
                        if not isinstance(row, dict):
                            continue
                        ar = row.get("acceptance_ref") \
                            if isinstance(row.get("acceptance_ref"), dict) else {}
                        if isinstance(row.get("result_id"), str):
                            entries.append({
                                "kind": "result",
                                "locator": row["result_id"],
                                "phase": ar.get("phase"),
                                "plan": ar.get("plan"),
                                "evidence_status":
                                    row.get("evidence_status", "unknown"),
                                "availability": "structure_only",
                                "drilldown":
                                    f"PhysGo/state.json#/current_synthesis/{field}/{idx}",
                            })
                        if isinstance(row.get("acceptance_ref"), dict):
                            entries.append({
                                "kind": "acceptance_ref",
                                "locator": ar.get("close_id"),
                                "phase": ar.get("phase"),
                                "plan": ar.get("plan"),
                                "evidence_status": row.get(
                                    "evidence_status", "unknown"),
                                "availability": "structure_only",
                                "drilldown":
                                    f"PhysGo/phases/{ar.get('phase')}/.physgo-status.json#plans.{ar.get('plan')}.acceptance",
                            })
            for field in ("method", "code", "data", "selected_results",
                          "active_decisions", "limits_and_unresolved",
                          "negative_results"):
                value = synth.get(field)
                rows = value if isinstance(value, list) else (
                    [value] if isinstance(value, dict) else [])
                for idx, row in enumerate(rows):
                    if not isinstance(row, dict):
                        continue
                    refs = row.get("evidence_refs")
                    if not isinstance(refs, list):
                        refs = row.get("refs") if isinstance(row.get("refs"), list) else []
                    ev_status = row.get("evidence_status")
                    for ridx, ref in enumerate(refs):
                        if not isinstance(ref, dict):
                            continue
                        entries.append({
                            "kind": "evidence_ref",
                            "locator": ref.get("locator"),
                            "phase": ref.get("phase"),
                            "plan": ref.get("plan"),
                            "evidence_status": ev_status or "unknown",
                            "availability": "structure_only",
                            "drilldown":
                                f"PhysGo/state.json#/current_synthesis/{field}/{idx}/evidence_refs/{ridx}",
                        })
            neg = synth.get("negative_results")
            if isinstance(neg, list):
                for idx, row in enumerate(neg):
                    if isinstance(row, dict) and row.get("ref") is not None:
                        ref = row.get("ref")
                        loc = ref.get("locator") if isinstance(ref, dict) else str(ref)
                        entries.append({
                            "kind": "negative_ref",
                            "locator": loc,
                            "phase": None, "plan": None,
                            "evidence_status": "unknown",
                            "availability": "structure_only",
                            "drilldown":
                                f"PhysGo/state.json#/current_synthesis/negative_results/{idx}/ref",
                        })
    # phase status assessment evidence pointers (structural status file only)
    for dir_name in _phase_dir_names(root_path):
        parts = _phase_dir_parts(dir_name)
        if parts is None:
            continue
        num, _slug = parts
        status = _read_phase_status_structural(
            pc.physgo_dir(root_path) / pc.PHASES_DIR_NAME / dir_name
            / ".physgo-status.json")
        if not isinstance(status, dict):
            continue
        plans = status.get("plans")
        if not isinstance(plans, dict):
            continue
        for plan_key, plan_entry in plans.items():
            if not isinstance(plan_entry, dict):
                continue
            assessment = plan_entry.get("assessment")
            if not isinstance(assessment, dict):
                continue
            evidence = assessment.get("evidence")
            if not isinstance(evidence, list):
                continue
            for ev in evidence:
                if isinstance(ev, str) and ev:
                    entries.append({
                        "kind": "assessment_evidence",
                        "locator": ev,
                        "phase": num,
                        "plan": plan_key,
                        "evidence_status": "current",
                        "availability": "structure_only",
                        "drilldown":
                            f"PhysGo/phases/{dir_name}/.physgo-status.json#plans.{plan_key}.assessment.evidence",
                    })
    total = len(entries)
    end = total if limit is None else min(total, offset + limit)
    sliced = entries[offset:end]
    coverage = {
        "complete_for": ["pointer_index"],
        "paged": {"pointer_index": {
            "total": total, "returned": len(sliced),
            "offset": offset, "limit": limit, "has_more": end < total}},
        "omitted": ([{"index": "pointer_index", "reason": "paged",
                      "count": total - end}]
                    if end < total else []),
        "unregistered_unknown": [],
    }
    return {"entries": sliced, "coverage": coverage}


def _archive_package_from_manifest(path: Path) -> tuple[dict | None, str | None]:
    data = _read_json_structural(path)
    if not isinstance(data, dict) or not isinstance(data.get("manifest_core"), dict):
        return None, str(path)
    core = data["manifest_core"]
    package = core.get("package")
    package_type = core.get("package_type")
    verification = core.get("verification_status")
    archived_at = core.get("created_at")
    if not isinstance(package, str) or not isinstance(package_type, str) \
            or verification not in ("verified", "unverified") \
            or not isinstance(archived_at, str) or not archived_at:
        return None, str(path)
    ref = {
        "schema_version": 1,
        "package": package,
        "package_type": package_type,
        "manifest_sha256": canonical_sha256(core),
        "archived_at": archived_at,
        "verification_status": verification,
    }
    if isinstance(core.get("original_sha256"), str):
        ref["original_sha256"] = core["original_sha256"]
    if core.get("unaccepted_archive") is True:
        ref["unaccepted_archive"] = True
    if s2.validate_archive_ref(ref):
        return None, str(path)
    return {
        "package": package,
        "package_type": package_type,
        "verification_status": verification,
        "archive_ref": ref,
    }, None


def build_archive_index(root: str | Path, state: dict | None = None,
                        scope: str | dict | None = None,
                        *, offset: int = 0, limit: int | None = None) -> dict:
    root_path = Path(root)
    by_pkg: dict[str, dict] = {}
    unknown: list[str] = []
    if isinstance(state, dict):
        archived = state.get("archived_phases")
        if isinstance(archived, dict):
            for phase_key, rec in archived.items():
                if not isinstance(rec, dict):
                    continue
                ref = rec.get("archive_ref")
                if isinstance(ref, dict) and not s2.validate_archive_ref(ref):
                    pkg = ref.get("package")
                    if isinstance(pkg, str):
                        by_pkg[pkg] = {
                            "package": pkg,
                            "package_type": ref.get("package_type"),
                            "verification_status": ref.get("verification_status"),
                            "archive_ref": json.loads(json.dumps(ref)),
                            "phase": pc.phase_normalize(str(phase_key)),
                        }
        hi = state.get("history_index")
        if isinstance(hi, dict) and isinstance(hi.get("entries"), list):
            for entry in hi["entries"]:
                if not isinstance(entry, dict):
                    continue
                ref = entry.get("archive_ref")
                if isinstance(ref, dict) and not s2.validate_archive_ref(ref):
                    pkg = ref.get("package")
                    if isinstance(pkg, str) and pkg not in by_pkg:
                        by_pkg[pkg] = {
                            "package": pkg,
                            "package_type": ref.get("package_type"),
                            "verification_status": ref.get("verification_status"),
                            "archive_ref": json.loads(json.dumps(ref)),
                        }
    archived_root = pc.physgo_dir(root_path) / "archived"
    for family in ("history", "records", "phases"):
        fam_dir = archived_root / family
        try:
            children = sorted(os.listdir(fam_dir))
        except OSError:
            continue
        for child in children:
            if child.startswith("."):
                continue
            manifest = fam_dir / child / "MANIFEST.json"
            if not manifest.is_file():
                continue
            rec, bad = _archive_package_from_manifest(manifest)
            if bad is not None:
                unknown.append(bad)
                continue
            pkg = rec["package"]
            if pkg in by_pkg and by_pkg[pkg].get("archive_ref") != rec["archive_ref"]:
                unknown.append(f"conflict:{pkg}")
                continue
            by_pkg[pkg] = rec
    entries = [by_pkg[k] for k in sorted(by_pkg)]
    total = len(entries)
    end = total if limit is None else min(total, offset + limit)
    sliced = entries[offset:end]
    coverage = {
        "complete_for": ["archive_index"],
        "paged": {"archive_index": {
            "total": total, "returned": len(sliced),
            "offset": offset, "limit": limit, "has_more": end < total}},
        "omitted": ([{"index": "archive_index", "reason": "paged",
                      "count": total - end}] if end < total else []),
        "unregistered_unknown": sorted(set(unknown)),
    }
    return {"entries": sliced, "coverage": coverage}


def _state_structure_projection(state: dict | None) -> dict:
    if not isinstance(state, dict):
        return {"present": False}
    pos = state.get("position") if isinstance(state.get("position"), dict) else {}
    contract = state.get("project_contract") if isinstance(state.get("project_contract"), dict) else {}
    scope = contract.get("scope") if isinstance(contract.get("scope"), dict) else {}
    anchors = []
    for ref in contract.get("references") or []:
        if isinstance(ref, dict) and ref.get("must_surface"):
            anchors.append({"id": ref.get("id"), "locator": ref.get("locator"),
                            "role": ref.get("role"), "must_surface": True})
    pr = state.get("project_reference") if isinstance(state.get("project_reference"), dict) else {}
    cont = state.get("continuation") if isinstance(state.get("continuation"), dict) else {}
    handoff = cont.get("handoff") if isinstance(cont.get("handoff"), dict) else {}
    results = state.get("intermediate_results") if isinstance(state.get("intermediate_results"), list) else []
    decisions = state.get("decisions") if isinstance(state.get("decisions"), list) else []
    events = state.get("context_events") if isinstance(state.get("context_events"), list) else []
    hist = state.get("history_index") if isinstance(state.get("history_index"), dict) else {}
    archived = state.get("archived_phases") if isinstance(state.get("archived_phases"), dict) else {}
    return {
        "present": True,
        "state_schema_version": state.get("state_schema_version"),
        "_version": state.get("_version"),
        "project_name": pr.get("project_name"),
        "position": pos,
        "in_scope_items": scope.get("in_scope") if isinstance(scope.get("in_scope"), list) else [],
        "active_anchors": anchors,
        "convention_lock": state.get("convention_lock") if isinstance(state.get("convention_lock"), dict) else {},
        "handoff_ref": {"resume_file": handoff.get("resume_file"),
                        "stopped_at": handoff.get("stopped_at")},
        "pending_todos": state.get("pending_todos") if isinstance(state.get("pending_todos"), list) else [],
        "open_questions_count": len(state.get("open_questions") or [])
        if isinstance(state.get("open_questions"), list) else 0,
        "intermediate_results": {
            "count": len(results),
            "ids": [r.get("id") for r in results if isinstance(r, dict)],
        },
        "decisions": {
            "count": len(decisions),
            "entry_ids": [d.get("entry_id") for d in decisions if isinstance(d, dict)],
            "phases": [d.get("phase") for d in decisions if isinstance(d, dict)],
        },
        "context_events_count": len(events),
        "current_synthesis": _current_synthesis_structural(state),
        "history_index": {
            "count": len(hist.get("entries") or []) if isinstance(hist.get("entries"), list) else 0,
            "archive_packages": sorted({
                e.get("archive_ref", {}).get("package")
                for e in (hist.get("entries") or [])
                if isinstance(e, dict) and isinstance(e.get("archive_ref"), dict)
                and isinstance(e["archive_ref"].get("package"), str)}),
        },
        "archived_phases": sorted(
            pc.phase_normalize(str(k)) for k in archived.keys()),
    }


def compute_source_hashes(root: str | Path, state: dict | None = None,
                          scope: str | dict | None = None) -> dict:
    root_path = Path(root)
    physgo = pc.physgo_dir(root_path)
    content_allowed = _scope_allows_content(scope)
    hashes: dict[str, str] = {}
    # governed registry docs (read-time derived; not persisted mirrors)
    for name in (pc.PROJECT_FILENAME, pc.ROADMAP_FILENAME,
                 pc.CONVENTIONS_FILENAME):
        rel = f"{pc.PROJECT_DIR_NAME}/{name}"
        path = physgo / name
        hashes[rel] = _sha_file_or_marker(path, content_allowed=True)
    # state.json: structure scope hashes only structural projection (never
    # unauthorized content-field hashes); content scope hashes raw bytes.
    state_path = physgo / pc.STATE_JSON_FILENAME
    if content_allowed:
        hashes[f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}"] = \
            _sha_file_or_marker(state_path, content_allowed=True)
    else:
        hashes[f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}"] = \
            canonical_sha256(_state_structure_projection(state))
    for name in (pc.STATE_MD_FILENAME, pc.CONTEXT_FILENAME):
        rel = f"{pc.PROJECT_DIR_NAME}/{name}"
        hashes[rel] = _sha_file_or_marker(physgo / name,
                                          content_allowed=content_allowed)
    for dir_name in _phase_dir_names(root_path):
        parts = _phase_dir_parts(dir_name)
        if parts is None:
            continue
        num, _slug = parts
        rel_dir = f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{dir_name}"
        pdir = physgo / pc.PHASES_DIR_NAME / dir_name
        for name, kind in ((".physgo-phase.json", "meta"),
                           (".physgo-status.json", "status")):
            hashes[f"{rel_dir}/{name}"] = _sha_phase_structural(
                pdir / name, kind, content_allowed=content_allowed)
        try:
            names = sorted(os.listdir(pdir))
        except OSError:
            names = []
        for name in names:
            if not (name.endswith(("-PLAN.md", "-SUMMARY.md", "-CONTEXT.md",
                                   "-DISCUSSION.md"))
                    or name in ("PLAN.md", "SUMMARY.md", "CONTEXT.md",
                                "DISCUSSION.md")):
                continue
            hashes[f"{rel_dir}/{name}"] = _sha_file_or_marker(
                pdir / name, content_allowed=content_allowed)
    # archive manifests/head/log (structural archive metadata)
    archived_root = physgo / "archived"
    for family in ("history", "records", "phases"):
        fam_dir = archived_root / family
        try:
            children = sorted(os.listdir(fam_dir))
        except OSError:
            continue
        for child in children:
            if child.startswith("."):
                continue
            mf = fam_dir / child / "MANIFEST.json"
            if mf.is_file():
                hashes[f"{pc.PROJECT_DIR_NAME}/archived/{family}/{child}/MANIFEST.json"] = \
                    _sha_file_or_marker(mf, content_allowed=True)
    for name in ("ARCHIVE-LOG.jsonl", ".physgo-archive-head.json"):
        p = archived_root / name
        if p.is_file():
            hashes[f"{pc.PROJECT_DIR_NAME}/archived/{name}"] = \
                _sha_file_or_marker(p, content_allowed=True)
    return hashes


def _structural_snapshot(root: Path, state: dict | None) -> dict:
    from . import next_action as na
    phases = _phase_dir_names(root)
    phases_status = []
    for dir_name in phases:
        entry, meta_info, bad = _phase_structural_row(root, dir_name, state)
        if entry is None or meta_info is None:
            continue
        meta = meta_info["meta"]
        status = meta_info["status"]
        meta_valid = meta_info["meta_valid"] and (
            isinstance(meta, dict) and meta.get("schema_version") == 1
            and meta.get("primary_type") in
            ("literature", "derivation", "computation", "general", None))
        status_valid = meta_info["status_valid"] and (
            isinstance(status, dict) and status.get("schema_version") == 1
            and isinstance(status.get("plans"), dict)
            and isinstance(status.get("session"), dict))
        row = {
            "phase_dir": entry["dir"],
            "phase_number": entry["phase_number"],
            "padded_phase": entry["padded_phase"],
            "phase_meta_exists": meta is not None,
            "phase_meta_valid": bool(meta_valid),
            "phase_type": (meta or {}).get("primary_type") if isinstance(meta, dict) else None,
            "has_plans": any(n.endswith(("-PLAN.md",)) or n == "PLAN.md"
                             for n in meta_info["names"]),
            "status_exists": status is not None,
            "status_valid": bool(status_valid),
            "status": status if status_valid else None,
            "phase_completed": False,
            "acceptance_readiness": {},
            "content_alignment_status": None,
            "phase_archived": bool(entry.get("archived")),
        }
        try:
            row["phase_completed"] = bool(na.phase_completed(row))
        except Exception:  # noqa: BLE001
            row["phase_completed"] = False
        if row.get("phase_archived"):
            try:
                arch_info = pc.phase_archive_info(root, dir_name)
            except Exception:  # noqa: BLE001
                arch_info = None
            if isinstance(arch_info, dict):
                notice = arch_info.get("archived_notice") or {}
                vs = arch_info.get("verification_status")
                row["archived_notice"] = notice
                row["archive_ref"] = arch_info.get("archive_ref")
                row["archive_state"] = vs
                row["verification_label"] = f"archived {vs}" if vs else None
                row["restore_hint"] = notice.get("restore_hint")
        phases_status.append(row)
    position = state.get("position") if isinstance(state, dict) else None
    position = position if isinstance(position, dict) else {}
    return {
        "state_exists": isinstance(state, dict),
        "state_json_valid": isinstance(state, dict),
        "state_md_diverged": False,
        "phases": phases,
        "phases_status": phases_status,
        "position": {"current_phase": position.get("current_phase")},
        "docs_deliverables": [],
    }


def _compact_focus_from_snapshot(snapshot: dict, state: dict | None) -> tuple[dict, dict | None]:
    from . import next_action as na
    position = state.get("position") if isinstance(state, dict) else None
    position = position if isinstance(position, dict) else {}
    proj = None
    try:
        proj = na.resolve_focus(snapshot)
    except Exception:  # noqa: BLE001
        proj = None
    focus = {
        "phase": proj.get("phase_number") if isinstance(proj, dict) else None,
        "phase_dir": proj.get("phase_dir") if isinstance(proj, dict) else None,
        "current_phase": position.get("current_phase"),
        "current_plan": position.get("current_plan"),
        "status": position.get("status"),
        "phase_archived": False,
    }
    if isinstance(proj, dict):
        pd = proj.get("phase_dir")
        for row in snapshot.get("phases_status") or []:
            if isinstance(row, dict) and row.get("phase_dir") == pd:
                # archived marker derived structurally from phase meta/status
                focus["phase_archived"] = bool(row.get("phase_archived"))
                if row.get("phase_archived"):
                    for key in ("archived_notice", "archive_ref", "archive_state",
                                "verification_label", "restore_hint"):
                        if row.get(key) is not None:
                            focus[key] = row.get(key)
                break
    return focus, proj


def _dirty_and_pending_structural(proj: dict | None,
                                  state: dict | None) -> dict:
    from . import next_action as na
    dirty = bool(isinstance(proj, dict)
                 and na.session_dirty(proj))
    status = proj.get("status") if isinstance(proj, dict) else None
    plans = status.get("plans") if isinstance(status, dict) else None
    plans = plans if isinstance(plans, dict) else {}
    pending = []
    for key in sorted(plans):
        entry = plans.get(key)
        if isinstance(entry, dict) and na.awaiting_acceptance(entry):
            pending.append(key)
    return {"dirty": dirty, "awaiting_acceptance": bool(pending),
            "pending_plan_ids": pending, "legacy_report_only": False}


def build_project_digest(root: str | Path, state: dict | None,
                         phase: str | None = None, scope=None) -> dict:
    root_path = Path(root)
    state = state if isinstance(state, dict) else None
    content_allowed = _scope_allows_content(scope)
    version, mode, _issues = s2.read_state_schema_version(state) \
        if state is not None else (None, "invalid", [])
    legacy_mode = mode == "legacy"
    position = state.get("position") if state and isinstance(state.get("position"), dict) else {}
    snapshot = _structural_snapshot(root_path, state)
    focus, _proj = _compact_focus_from_snapshot(snapshot, state)
    synth_summary = _current_synthesis_structural(state)
    if not synth_summary["present"]:
        synth_summary["availability"] = "legacy" if legacy_mode else "missing"
    synth_summary["drilldown"] = "PhysGo/state.json#/current_synthesis"
    current_synth = synth_summary
    if content_allowed:
        current_synth = dict(current_synth)
        current_synth["content_availability"] = "checked"
    results = state.get("intermediate_results") if state and isinstance(state.get("intermediate_results"), list) else []
    decisions = state.get("decisions") if state and isinstance(state.get("decisions"), list) else []
    open_q = state.get("open_questions") if state and isinstance(state.get("open_questions"), list) else []
    todos = state.get("pending_todos") if state and isinstance(state.get("pending_todos"), list) else []
    phases = build_phase_index(root_path, state, scope)
    archives = build_archive_index(root_path, state, scope)
    recent_event: dict
    if content_allowed:
        tl = build_timeline_index(root_path, state, scope)
        events = tl.get("entries") or []
        if events:
            latest = sorted(events, key=lambda e: (str(e.get("date") or ""),
                                                    str(e.get("event_id") or "")))[-1]
            recent_event = {
                "availability": "derived",
                "event_id": latest.get("event_id"),
                "date": latest.get("date"),
                "kind": latest.get("kind"),
                "status": latest.get("status"),
                "phase": latest.get("phase"),
                "plan": latest.get("plan"),
            }
        else:
            recent_event = {"availability": "unknown", "event_id": None,
                            "drilldown": "PhysGo/CONTEXT.md"}
    else:
        recent_event = {"availability": "not_authorized", "event_id": None,
                        "drilldown": "PhysGo/CONTEXT.md"}
    try:
        registry_view = doc_ops.derive_registry_view(root_path, state or {})
        registry = {
            "availability": "derived",
            "entries": [{
                "id": e.get("id"), "path": e.get("path"),
                "role": e.get("role"), "exists": e.get("exists"),
                "source_hash": e.get("source_hash"),
            } for e in registry_view.get("entries") or []],
            "source_hashes": registry_view.get("source_hashes") or {},
            "unknown": registry_view.get("unknown") or [],
        }
    except Exception:  # noqa: BLE001
        registry = {"availability": "unknown", "entries": [],
                    "source_hashes": {}, "unknown": ["registry"]}
    return {
        "project_name": pc.project_name(root_path, state),
        "mode": pc.project_mode(root_path),
        "state_schema_version": version,
        "state_schema_legacy_mode": bool(legacy_mode),
        "position": {
            "current_phase": position.get("current_phase"),
            "current_plan": position.get("current_plan"),
            "status": position.get("status"),
            "last_activity": position.get("last_activity"),
        },
        "focus": focus,
        "current_synthesis": current_synth,
        "counts": {
            "phases": len(phases.get("entries") or []),
            "plans": sum(len(p.get("plans") or [])
                         for p in phases.get("entries") or []),
            "intermediate_results": len(results),
            "decisions": len(decisions),
            "open_questions": len(open_q),
            "pending_todos": len(todos),
            "archived_packages": len(archives.get("entries") or []),
        },
        "recent_event": recent_event,
        "archive_summary": {
            "availability": "derived",
            "archived_phases": len((state or {}).get("archived_phases") or {})
            if isinstance((state or {}).get("archived_phases"), dict) else 0,
            "history_index_entries": len((state or {}).get("history_index", {}).get("entries") or [])
            if isinstance((state or {}).get("history_index"), dict) and
            isinstance((state or {}).get("history_index", {}).get("entries"), list) else 0,
            "archived_packages": len(archives.get("entries") or []),
        },
        "authority_registry": registry,
    }


def validate_index_coverage(index_name: str, obj: dict) -> list[dict]:
    """Detect coverage declarations conflicting with actual entries/counts."""
    conflicts: list[dict] = []
    if not isinstance(obj, dict):
        return [{"index": index_name, "error": "index object must be dict"}]
    entries = obj.get("entries")
    if entries is not None and not isinstance(entries, list):
        conflicts.append({"index": index_name,
                          "error": "entries must be a list"})
        entries = []
    entries = entries or []
    cov = obj.get("coverage")
    if not isinstance(cov, dict):
        return conflicts + [{"index": index_name,
                             "error": "coverage must be an object"}]
    complete = cov.get("complete_for") or []
    if not isinstance(complete, list):
        conflicts.append({"index": index_name,
                          "error": "complete_for must be a list"})
        complete = []
    paged = cov.get("paged")
    paged = paged if isinstance(paged, dict) else {}
    meta = paged.get(index_name)
    meta = meta if isinstance(meta, dict) else {}
    omitted = cov.get("omitted") or []
    if not isinstance(omitted, list):
        conflicts.append({"index": index_name,
                          "error": "omitted must be a list"})
        omitted = []
    own_omitted = [o for o in omitted if isinstance(o, dict)
                   and o.get("index") == index_name]
    reasons = {o.get("reason") for o in own_omitted}
    if index_name in complete and (reasons & {
            "not_authorized", "unknown", "budget_omitted"}):
        conflicts.append({
            "index": index_name,
            "error": "coverage claims complete_for while omitting "
                     f"entries ({sorted(reasons)})"})
    total = meta.get("total")
    if isinstance(total, int) and not isinstance(total, bool):
        if total < len(entries):
            conflicts.append({
                "index": index_name,
                "error": f"paged total {total} < returned entries "
                         f"{len(entries)}"})
        returned = meta.get("returned")
        if isinstance(returned, int) and not isinstance(returned, bool) \
                and returned != len(entries):
            conflicts.append({
                "index": index_name,
                "error": f"paged returned {returned} != entries "
                         f"{len(entries)}"})
        if own_omitted:
            counts = [o.get("count") for o in own_omitted]
            bad_counts = any(not isinstance(c, int) or isinstance(c, bool)
                             or c < 0 for c in counts)
            if bad_counts and any(o.get("reason") == "paged"
                                  for o in own_omitted):
                conflicts.append({
                    "index": index_name,
                    "error": "omitted count must be non-negative int"})
            elif not bad_counts:
                offset = meta.get("offset", 0)
                if not isinstance(offset, int) or isinstance(offset, bool) \
                        or offset < 0:
                    offset = 0
                if offset + len(entries) + sum(counts) != total:
                    conflicts.append({
                        "index": index_name,
                        "error": f"paged total {total} != offset {offset} + "
                                 f"returned {len(entries)} + omitted "
                                 f"{sum(counts)}"})
    elif meta.get("available") is False and entries:
        conflicts.append({
            "index": index_name,
            "error": "paged available=false but entries non-empty"})
    return conflicts


def _compute_index_coverage(*, phase_index: dict, timeline_index: dict,
                            pointer_index: dict, archive_index: dict,
                            omitted_extra: list[dict] | None = None) -> dict:
    conflicts: list[dict] = []
    for name, obj in (("phase_index", phase_index),
                      ("timeline_index", timeline_index),
                      ("pointer_index", pointer_index),
                      ("archive_index", archive_index)):
        conflicts.extend(validate_index_coverage(name, obj))
    if conflicts:
        raise LoaderError(
            "index coverage declaration conflicts with actual entries",
            error_code=E_LOADER_INDEX_COVERAGE_CONFLICT,
            details={"conflicts": conflicts})
    complete: list[str] = []
    paged: dict = {}
    omitted: list[dict] = []
    unknown: list[str] = []
    for name, obj in (("phase_index", phase_index),
                      ("timeline_index", timeline_index),
                      ("pointer_index", pointer_index),
                      ("archive_index", archive_index)):
        cov = obj.get("coverage") if isinstance(obj, dict) else {}
        cov = cov if isinstance(cov, dict) else {}
        for item in cov.get("complete_for") or []:
            if item not in complete:
                complete.append(item)
        if isinstance(cov.get("paged"), dict):
            paged.update(cov["paged"])
        for item in cov.get("omitted") or []:
            if isinstance(item, dict):
                omitted.append(item)
        for item in cov.get("unregistered_unknown") or []:
            if item not in unknown:
                unknown.append(item)
    for item in omitted_extra or []:
        omitted.append(item)
    return {"complete_for": complete, "paged": paged, "omitted": omitted,
            "unregistered_unknown": sorted(unknown)}


def build_cursor(source_hashes: dict, authority_scope: str = "base",
                 policy_hash: str | None = None, page: dict | None = None,
                 *, skill: str = "", phase: str | None = None,
                 projection_version: int = PROJECTION_VERSION) -> str:
    page = page if isinstance(page, dict) else {}
    auth = page.get("authority_scope", authority_scope or "base")
    policy = page.get("policy_hash", policy_hash)
    if not isinstance(policy, str) or not policy:
        policy = _scope_policy({"authority_scope": auth})
    doc = {
        "v": 1,
        "projection_version": projection_version,
        "skill": page.get("skill", skill or "project"),
        "phase": page["phase"] if "phase" in page else phase,
        "authority_scope": auth,
        "policy_hash": policy,
        "source_hashes_digest": canonical_sha256(source_hashes),
        "offset": int(page.get("offset", 0)),
    }
    if page.get("limit") is not None:
        doc["limit"] = int(page["limit"])
    raw = canonical_json(doc).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(token: str) -> dict:
    if not isinstance(token, str) or not token \
            or any(ch.isspace() for ch in token):
        raise LoaderError("invalid cursor token",
                          error_code=E_LOADER_CURSOR_INVALID)
    pad = "=" * (-len(token) % 4)
    try:
        raw = base64.b64decode(token + pad, altchars=b"-_", validate=True)
        doc = json.loads(raw.decode("utf-8"))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise LoaderError("malformed cursor base64/json",
                          error_code=E_LOADER_CURSOR_INVALID) from None
    if not isinstance(doc, dict):
        raise LoaderError("cursor must be a JSON object",
                          error_code=E_LOADER_CURSOR_INVALID)
    if raw != canonical_bytes(doc):
        raise LoaderError("cursor envelope is not canonical JSON",
                          error_code=E_LOADER_CURSOR_INVALID)
    if set(doc) - _CURSOR_ALLOWED_FIELDS:
        raise LoaderError("cursor contains unknown fields",
                          error_code=E_LOADER_CURSOR_INVALID)
    for key in _CURSOR_REQUIRED_FIELDS:
        if key not in doc:
            raise LoaderError(f"cursor missing required field {key}",
                              error_code=E_LOADER_CURSOR_INVALID)
    if type(doc["v"]) is not int or doc["v"] != 1:
        raise LoaderError("cursor.v must be 1",
                          error_code=E_LOADER_CURSOR_INVALID)
    if type(doc["projection_version"]) is not int \
            or doc["projection_version"] != PROJECTION_VERSION:
        raise LoaderError("cursor.projection_version must be 1",
                          error_code=E_LOADER_CURSOR_INVALID)
    if not isinstance(doc["skill"], str) or not doc["skill"]:
        raise LoaderError("cursor.skill invalid",
                          error_code=E_LOADER_CURSOR_INVALID)
    if not (doc["phase"] is None or isinstance(doc["phase"], str)):
        raise LoaderError("cursor.phase must be string or null",
                          error_code=E_LOADER_CURSOR_INVALID)
    for key in ("authority_scope", "policy_hash"):
        if not isinstance(doc[key], str) or not doc[key]:
            raise LoaderError(f"cursor.{key} invalid",
                              error_code=E_LOADER_CURSOR_INVALID)
    if not isinstance(doc["source_hashes_digest"], str) \
            or not _HEX64_RE.match(doc["source_hashes_digest"]):
        raise LoaderError("cursor.source_hashes_digest invalid",
                          error_code=E_LOADER_CURSOR_INVALID)
    if type(doc["offset"]) is not int or doc["offset"] < 0:
        raise LoaderError("cursor.offset invalid",
                          error_code=E_LOADER_CURSOR_INVALID)
    if "limit" in doc and (type(doc["limit"]) is not int or doc["limit"] <= 0):
        raise LoaderError("cursor.limit invalid",
                          error_code=E_LOADER_CURSOR_INVALID)
    return doc


def validate_cursor(token: str, current_source_hashes: dict, scope=None,
                    *, skill: str | None = None, phase=None,
                    authority_scope: str | None = None,
                    policy_hash: str | None = None,
                    projection_version: int = PROJECTION_VERSION) -> dict:
    doc = _decode_cursor(token)
    if isinstance(scope, dict):
        exp_skill = scope.get("skill", skill)
        exp_phase = scope["phase"] if "phase" in scope else phase
        exp_auth = scope.get("authority_scope",
                             authority_scope if authority_scope is not None else "base")
        exp_policy = scope.get("policy_hash", policy_hash)
        exp_proj = scope.get("projection_version", projection_version)
    else:
        exp_skill = skill
        exp_phase = phase
        exp_auth = scope if isinstance(scope, str) and scope else (
            authority_scope if authority_scope is not None else "base")
        exp_policy = policy_hash
        exp_proj = projection_version
    if exp_policy is None or not isinstance(exp_policy, str):
        exp_policy = _scope_policy({"authority_scope": exp_auth})
    if doc["projection_version"] != exp_proj:
        raise LoaderError("cursor projection_version mismatch",
                          error_code=E_LOADER_CURSOR_SCOPE_MISMATCH)
    scope_ok = (
        (exp_skill is None or doc["skill"] == exp_skill)
        and doc["phase"] == exp_phase
        and doc["authority_scope"] == exp_auth
        and doc["policy_hash"] == exp_policy
    )
    if not scope_ok:
        raise LoaderError(
            "cursor scope mismatch (skill/phase/authority_scope/policy_hash)",
            error_code=E_LOADER_CURSOR_SCOPE_MISMATCH)
    if doc["source_hashes_digest"] != canonical_sha256(
            current_source_hashes if isinstance(current_source_hashes, dict) else {}):
        raise LoaderError(
            "cursor stale: source_hashes_digest changed",
            error_code=E_LOADER_CURSOR_STALE)
    return doc


def paginate_index(index, offset: int = 0, limit: int | None = None,
                   *, source_hashes: dict | None = None, skill: str = "",
                   phase: str | None = None,
                   authority_scope: str = "base",
                   policy_hash: str | None = None,
                   projection_version: int = PROJECTION_VERSION,
                   index_name: str = "index") -> dict:
    if isinstance(index, dict):
        items = index.get("entries")
        items = list(items) if isinstance(items, list) else []
    elif isinstance(index, list):
        items = list(index)
    else:
        items = []
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise LoaderError("invalid pagination offset",
                          error_code=E_LOADER_CURSOR_INVALID)
    if limit is not None and (isinstance(limit, bool)
                              or not isinstance(limit, int) or limit <= 0):
        raise LoaderError("invalid pagination limit",
                          error_code=E_LOADER_CURSOR_INVALID)
    total = len(items)
    end = total if limit is None else min(total, offset + limit)
    sliced = items[offset:end]
    remaining = max(total - end, 0)
    cursor = None
    if remaining > 0 and isinstance(source_hashes, dict):
        cursor = build_cursor(
            source_hashes, authority_scope, policy_hash,
            {"offset": end, "limit": limit, "skill": skill,
             "phase": phase})
    omitted = {
        "count": remaining,
        "reason": "paged" if remaining > 0 else "none",
        "total": total,
        "offset": offset,
        "limit": limit,
        "index": index_name,
    }
    return {"items": sliced, "cursor": cursor, "omitted": omitted}


def _compact_phase_payload(root: Path, phase: str | None,
                           *, content_allowed: bool = False) -> dict:
    base = {
        "phase_query": phase, "phase_found": False, "phase_dir": None,
        "phase_number": None, "phase_name": None, "phase_slug": None,
        "padded_phase": None, "phase_type": None,
        "phase_completed": False, "phase_docs_dir": "", "phase_work_dir": "",
        "has_discussion": False, "discussion_file": None,
        "discussion_count": 0, "discussion_open_count": 0,
        "discussion_recent": [], "discussion_omitted": 0,
        "discussion_index_ref": None,
    }
    if not phase:
        return base
    dirs = _phase_dir_names(root)
    try:
        match_dir = pc.find_phase_dir(phase, dirs)
    except ValueError as exc:
        raise LoaderError(f"phase resolution failed: {exc}") from exc
    if match_dir is None:
        return base
    parts = _phase_dir_parts(match_dir)
    if parts is None:
        return base
    num, slug = parts
    pdir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / match_dir
    meta = _read_phase_meta_structural(pdir / ".physgo-phase.json")
    status = _read_phase_status_structural(pdir / ".physgo-status.json")
    type_status = "missing"
    primary = None
    if isinstance(meta, dict):
        primary = meta.get("primary_type")
        type_status = "ok" if primary is not None else "missing"
    elif (pdir / ".physgo-phase.json").exists():
        type_status = "invalid"
    row = {
        "phase_dir": f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{match_dir}",
        "phase_number": num, "padded_phase": num, "status_exists": True,
        "status_valid": isinstance(status, dict), "status": status,
        "phase_meta_exists": isinstance(meta, dict),
        "phase_meta_valid": isinstance(meta, dict),
        "phase_type": primary, "content_alignment_status": None,
    }
    try:
        from . import next_action as na
        completed = bool(na.phase_completed(row))
    except Exception:  # noqa: BLE001
        completed = False
    rel = f"{pc.PROJECT_DIR_NAME}/{pc.PHASES_DIR_NAME}/{match_dir}"
    out = {
        **{key: base[key] for key in (
            "has_discussion", "discussion_file", "discussion_count",
            "discussion_open_count", "discussion_recent",
            "discussion_omitted", "discussion_index_ref")},
        "phase_query": phase,
        "phase_found": True,
        "phase_dir": rel,
        "phase_number": num,
        "phase_name": slug,
        "phase_slug": slug,
        "padded_phase": num,
        "phase_type": primary,
        "phase_type_status": type_status,
        "phase_completed": completed,
        "phase_docs_dir": f"{rel}/docs",
        "phase_work_dir": f"{rel}/work",
    }
    if content_allowed:
        out.update(_discussion_fields(root, {"phase_number": num}))
    return out


def _compact_build_payload(*, skill: str, root: Path, state: dict | None,
                           status: str, phase: str | None,
                           phase_payload: dict | None, max_bytes: int,
                           cursor: str | None,
                           authority_scope: str, policy_hash: str) -> dict:
    from . import misc_ops
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) \
            or max_bytes <= 0:
        raise LoaderError(f"invalid max_bytes: {max_bytes!r}",
                          error_code="invalid_max_bytes",
                          details={"max_bytes": max_bytes})
    content_allowed = _scope_allows_content(authority_scope)
    if content_allowed:
        snap_fn = getattr(misc_ops, "build_snapshot", None) \
            or getattr(misc_ops, "_snapshot", None)
        try:
            snapshot = snap_fn(root) if callable(snap_fn) else _structural_snapshot(root, state)
        except Exception:  # noqa: BLE001
            snapshot = _structural_snapshot(root, state)
    else:
        snapshot = _structural_snapshot(root, state)
    focus, proj = _compact_focus_from_snapshot(snapshot, state)
    position = state.get("position") if isinstance(state, dict) else None
    position = position if isinstance(position, dict) else {}
    cf = _contract_fields(state) if isinstance(state, dict) else {
        "in_scope_items": [], "active_anchors": []}
    constraints = {"in_scope_items": list(cf.get("in_scope_items") or []),
                   "active_anchors": list(cf.get("active_anchors") or [])}
    continuation = state.get("continuation") if isinstance(state, dict) else None
    handoff = continuation.get("handoff") if isinstance(continuation, dict) else None
    handoff = handoff if isinstance(handoff, dict) else {}
    handoff_ref = {"resume_file": handoff.get("resume_file"),
                   "stopped_at": handoff.get("stopped_at")}
    pending_todos = list(_as_list(state.get("pending_todos")) if state else [])
    results = _as_list(state.get("intermediate_results")) if state else []
    omitted: dict = {
        "project_contract": True,
        "intermediate_results": {"count": len(results)},
        "plan_parsed": True,
    }
    if not content_allowed:
        omitted["current_synthesis_content"] = {
            "omitted": True, "reason": "not_authorized",
            "drilldown": "PhysGo/state.json#/current_synthesis"}
        omitted["context_events"] = {
            "omitted": True, "reason": "not_authorized",
            "drilldown": "PhysGo/CONTEXT.md"}
        omitted["summary_bodies"] = {
            "omitted": True, "reason": "not_authorized"}
        omitted["plan_bodies"] = {
            "omitted": True, "reason": "not_authorized"}
    source_hashes = compute_source_hashes(root, state, authority_scope)
    offset = 0
    limit: int | None = None
    if cursor is not None:
        doc = validate_cursor(
            cursor, source_hashes,
            {"skill": skill, "phase": phase,
             "authority_scope": authority_scope,
             "policy_hash": policy_hash,
             "projection_version": PROJECTION_VERSION})
        offset = doc["offset"]
        limit = doc.get("limit")
    from . import next_action as na
    project_digest = build_project_digest(root, state, phase,
                                          authority_scope)
    phase_index_all = build_phase_index(root, state, authority_scope)
    timeline_all = build_timeline_index(root, state, authority_scope,
                                        offset=offset, limit=limit)
    pointer_all = build_pointer_index(root, state, authority_scope,
                                      offset=offset, limit=limit)
    archive_all = build_archive_index(root, state, authority_scope,
                                      offset=offset, limit=limit)
    # optional Part1 refs (activity/title content only in authorized scope)
    if content_allowed:
        activity_entries = [
            {"phase": r.get("phase"), "plan": r.get("plan"),
             "title": r.get("title"), "completed": bool(r.get("completed")),
             "promoted": bool(r.get("promoted"))}
            for r in _context_recent(root)]
    else:
        activity_entries = []
    if content_allowed:
        result_entries = [
            {"id": r.get("id"), "phase": r.get("phase"),
             "description": r.get("description")}
            for r in results if isinstance(r, dict)]
    else:
        result_entries = [
            {"id": r.get("id"), "phase": r.get("phase"),
             "description": None, "availability": "structure_only"}
            for r in results if isinstance(r, dict)]
    activity_page = paginate_index(
        activity_entries, offset, limit, source_hashes=source_hashes,
        skill=skill, phase=phase, authority_scope=authority_scope,
        policy_hash=policy_hash, index_name="activity_refs")
    results_page = paginate_index(
        result_entries, offset, limit, source_hashes=source_hashes,
        skill=skill, phase=phase, authority_scope=authority_scope,
        policy_hash=policy_hash, index_name="relevant_result_refs")
    index_coverage = _compute_index_coverage(
        phase_index=phase_index_all, timeline_index=timeline_all,
        pointer_index=pointer_all, archive_index=archive_all)
    if not content_allowed:
        omitted["activity_refs"] = {
            "omitted": True, "reason": "not_authorized",
            "drilldown": "PhysGo/CONTEXT.md"}
    payload = {
        "projection_version": PROJECTION_VERSION,
        "schema_version": 1,
        "loader_version": __version__,
        "skill": skill,
        "project_root": str(root),
        "mode": pc.project_mode(root),
        "state_exists": status != "missing",
        "state_json_valid": status == "ok",
        "roadmap_exists": pc.roadmap_exists(root),
        "project_name": pc.project_name(root, state),
        "state_schema_version": project_digest.get("state_schema_version"),
        "focus": focus,
        "constraints": constraints,
        "handoff_ref": handoff_ref,
        "dirty_and_pending": _dirty_and_pending_structural(proj, state),
        "bindings": pc.project_bindings(root),
        "pending_todos": pending_todos,
        "next_action": na.compute_next_action(snapshot),
        "omitted": omitted,
        "source_hashes": source_hashes,
        "project_digest": project_digest,
        "phase_index": phase_index_all,
        "timeline_index": timeline_all,
        "pointer_index": pointer_all,
        "archive_index": archive_all,
        "index_coverage": index_coverage,
        "activity_refs": activity_page["items"],
        "relevant_result_refs": results_page["items"],
    }
    if phase is not None:
        payload["phase"] = phase_payload or _compact_phase_payload(
            root, phase, content_allowed=content_allowed)
    if activity_page["cursor"] or results_page["cursor"]:
        payload["next_cursor"] = activity_page["cursor"] or results_page["cursor"]
    # paged list omissions (explicit count/reason)
    def _coverage_total(obj: dict, index_name: str) -> int:
        cov = obj.get("coverage") if isinstance(obj, dict) else {}
        cov = cov if isinstance(cov, dict) else {}
        paged = cov.get("paged") if isinstance(cov.get("paged"), dict) else {}
        meta = paged.get(index_name) if isinstance(paged.get(index_name), dict) else {}
        if isinstance(meta.get("total"), int):
            return meta["total"]
        return len(obj.get("entries") or []) if isinstance(obj, dict) else 0

    for name, page, total in (
            ("activity_refs", activity_page, len(activity_entries)),
            ("relevant_result_refs", results_page, len(result_entries)),
            ("timeline_index", timeline_all,
             _coverage_total(timeline_all, "timeline_index")),
            ("pointer_index", pointer_all,
             _coverage_total(pointer_all, "pointer_index")),
            ("archive_index", archive_all,
             _coverage_total(archive_all, "archive_index"))):
        if limit is not None:
            remaining = max(total - (offset + len(
                page["items"] if isinstance(page, dict) and "items" in page
                else page.get("entries") or [])), 0)
            if remaining > 0:
                payload["omitted"][name] = {
                    "omitted": True, "reason": "paged", "count": remaining,
                    "total": total, "offset": offset, "limit": limit}
    if limit is not None:
        any_remaining = any(
            isinstance(payload.get("omitted", {}).get(name), dict)
            and payload["omitted"][name].get("reason") == "paged"
            for name in ("activity_refs", "relevant_result_refs",
                         "timeline_index", "pointer_index", "archive_index"))
        if any_remaining:
            payload["next_cursor"] = build_cursor(
                source_hashes, authority_scope, policy_hash,
                {"offset": offset + limit, "limit": limit, "skill": skill,
                 "phase": phase})
        else:
            payload.pop("next_cursor", None)

    def _bytes_of(obj: dict) -> int:
        return len(canonical_bytes(
            {k: v for k, v in obj.items() if k != "bytes"}))

    size = _bytes_of(payload)
    budget_omitted: list[str] = []
    if size > max_bytes:
        # two-level budget: drop optional/paged indexes first, never required
        for key in ("activity_refs", "relevant_result_refs",
                    "timeline_index", "pointer_index", "archive_index"):
            if key not in payload:
                continue
            val = payload.pop(key)
            count = len(val.get("entries") or []) if isinstance(val, dict) \
                else len(val) if isinstance(val, list) else 0
            payload["omitted"][key] = {
                "omitted": True, "reason": "budget_omitted", "count": count}
            budget_omitted.append(key)
            payload["index_coverage"]["omitted"].append(
                {"index": key, "reason": "budget_omitted"})
            size = _bytes_of(payload)
            if size <= max_bytes:
                break
    if budget_omitted:
        payload.pop("next_cursor", None)
    if size > max_bytes:
        required_kinds = list(_COMPACT_REQUIRED_FIELDS)
        if phase is not None:
            required_kinds.append("phase")
        raise LoaderError(
            f"compact payload exceeds budget: {size} > {max_bytes}",
            error_code="required_overflow",
            details={"bytes": size, "limit": max_bytes,
                     "required_kinds": required_kinds})
    payload["bytes"] = size
    return payload


def load(skill: str, cwd: str | Path = ".", phase: str | None = None,
         compact: bool = False, max_bytes: int = DEFAULT_MAX_BYTES,
         cursor: str | None = None, authority_scope: str | None = None,
         policy_hash: str | None = None,
         structure_only: bool | None = None) -> dict:
    """组装 skill 载荷（视图裁剪后）。

    Raises:
        LoaderError: 非 PhysGo 项目根 / 未知视图 / phase 歧义（fail-closed）。
    """
    view = view_for_skill(skill)
    root = pc.find_project_root(cwd)
    if root is None:
        raise LoaderError(
            f"not a PhysGo project root: {Path(cwd).resolve()} "
            f"(no {pc.PROJECT_DIR_NAME}/ directory found in cwd or any parent)"
        )

    scope = authority_scope
    if scope is None:
        if structure_only is True:
            scope = "structure"
        elif structure_only is False:
            scope = "content"
        else:
            scope = "base"
    if not isinstance(scope, str) or not scope.strip():
        raise LoaderError("authority_scope must be a non-empty string",
                          error_code="invalid_authority_scope")
    scope = scope.strip()
    if structure_only is True and _scope_allows_content(scope):
        raise LoaderError(
            "conflicting loader scope flags: structure_only=True with "
            "content authority_scope",
            error_code=E_LOADER_NOT_AUTHORIZED,
            details={"authority_scope": scope,
                     "structure_only": structure_only})
    if structure_only is False and not _scope_allows_content(scope):
        raise LoaderError(
            "conflicting loader scope flags: structure_only=False with "
            "non-content authority_scope",
            error_code=E_LOADER_NOT_AUTHORIZED,
            details={"authority_scope": scope,
                     "structure_only": structure_only})
    policy = policy_hash or _scope_policy({"authority_scope": scope})
    explicit_scope = authority_scope is not None or structure_only is not None
    if not compact and explicit_scope and not _scope_allows_content(scope):
        raise LoaderError(
            "non-compact load does not support structure scope "
            "(use --compact; unauthorized content is fail-closed)",
            error_code=E_LOADER_NOT_AUTHORIZED,
            details={"authority_scope": scope, "structure_only": structure_only})
    if compact and not _scope_allows_content(scope):
        state, status = _read_state_structural_with_status(root)
    else:
        state = pc.read_state_json(root)
        status = pc.state_json_status(root)
    if compact:
        phase_payload = _compact_phase_payload(
            root, phase, content_allowed=_scope_allows_content(scope)) \
            if phase is not None else None
        return _compact_build_payload(
            skill=skill, root=root, state=state, status=status,
            phase=phase, phase_payload=phase_payload,
            max_bytes=max_bytes, cursor=cursor,
            authority_scope=scope, policy_hash=policy)
    try:
        phase_payload = _phase_fields(root, phase)
    except ValueError as exc:  # phase 歧义（fail-closed，对齐官方 PhaseAmbiguityError）
        raise LoaderError(f"phase resolution failed: {exc}") from exc
    full = {
        **_build_core(skill, root, state, status),
        **phase_payload,
        **({"state_md_exists": pc.state_md_exists(root),
            **_context_fields(root)} if "resume" == view else {}),
        **({"state_md_exists": pc.state_md_exists(root),
            # 0.9.6-b4 additive：镜像写口失败标记 → sync-state 先 rebuild-mirror
            "mirror_sync_pending": bool(state and state.get("mirror_sync_pending"))}
           if view == "sync" else {}),
    }
    fields = list(_VIEW_FIELDS[view])
    for extra in ("phase_archived", "archive_ref", "archive_state",
                  "verification_label", "restore_hint", "read_only",
                  "write_allowed", "archive_discussion", "archived_phases",
                  "archived_notice"):
        if extra in full and extra not in fields:
            fields.append(extra)
    return {field: full[field] for field in fields if field in full}
