"""v0.8.0 规范 04 — compute_next_action 机器判定表（引擎纯函数，批 2）。

权威：docs/specs/04-next-action-decision-table.md（action_code
与八级判定行的唯一权威）。本模块只实现判定：
- 纯函数：同输入必同输出；不读盘、不写文件、无副作用（§1.1）；
  snapshot 由调用方（loader 批 2）组装，字段名与规范 04 §2 逐字一致；
- 基础谓词（§3，含 stale 语义 / vacuous false / session.dirty 显式 marker）
  模块内实现并导出，供 snapshot 组装方与 04 消费方复用；
- 优先级 1–8 首次命中即返回（§6/§7）；1a/1b/1c/1d fail-closed 停止，
  1d 附 degraded_focus（数字序首个未完成 phase）；P6 不引用已删 execute-phase
  （command 必须为空，§6.6）；
- state_md_diverged 与非焦点 phase 类型缺失为不阻断判定的报告项
  （§6.1/§8.2），以附加键 report_items 呈现（sync_state 建议落在 route 子码，
  §5.2；非焦点类型缺失成为焦点时由 P3 生效，§6.3）；
- P7 机器权威（§8）：判定输入全部来自 .physgo-status.json / .physgo-phase.json 投影，
  SUMMARY/CONTEXT/PLAN 仅作人读证据指针（P6 双指针）；
- ENG-4（v1.0.0）：awaiting_acceptance 只认**当前可收口的最终评估**（pass、非暂定、
  非 stale、reviewer 合法）；fail/inconclusive/缺证据 → P6 专项审查/补证入口，
  不混入 save_work（dirty 仍优先保存）。
"""

from __future__ import annotations

import json

from . import project_context as pc

SCHEMA_VERSION = 1

_ASSESSMENT_STATUSES = ("pass", "fail", "inconclusive")
# 与 status_ops._ASSESSMENT_REVIEWERS 同源（此处仅判定 snapshot，不写盘）。
_FINAL_REVIEWERS = ("phy-derivation-review", "phy-code-review")


class PositionDivergence(Exception):
    """position.current_phase 与磁盘 phases 目录分叉（规范 04 §6.1 行 1d）。

    compute_next_action 在 1d 行先行截获并返回 health + degraded_focus，
    不会抛此异常；供 resolve_focus 独立调用方 fail-closed。
    """


def _is_dict(value) -> bool:
    return isinstance(value, dict)


# ─── 基础谓词（§3；所有判定在 focus.status_exists AND status_valid 前提下才有定义）


def assessment_exists(plan_entry) -> bool:
    """§3：P[p].assessment 存在且 status ∈ {pass, fail, inconclusive}。"""
    if not _is_dict(plan_entry):
        return False
    assessment = plan_entry.get("assessment")
    return _is_dict(assessment) and assessment.get("status") in _ASSESSMENT_STATUSES


def accepted(plan_entry) -> bool:
    """§3：有效拍板 = accepted_by_user == true 且 stale != true（01 §5.1）。"""
    if not _is_dict(plan_entry):
        return False
    acceptance = plan_entry.get("acceptance")
    return (_is_dict(acceptance)
            and acceptance.get("accepted_by_user") is True
            and acceptance.get("stale") is not True)


def awaiting_acceptance(plan_entry) -> bool:
    """§3（ENG-4 v1.0.0 收紧）：只有**当前可收口的最终 assessment** 待拍板。

    成立 = assessment 存在且 status == pass（fail/inconclusive 不算待拍板，
    应路由专项审查/补证）+ 非 stale + 非 provisional + 显式最终评估的
    reviewed_by 合法 + 未有效拍板。旧式 pass assessment（无 provisional 字段）
    保守兼容为最终评估；readiness（证据版本/逐 criterion）由
    closable_acceptance 叠加。
    """
    if not _is_dict(plan_entry):
        return False
    assessment = plan_entry.get("assessment")
    if not (_is_dict(assessment)
            and assessment.get("status") == "pass"):
        return False
    if assessment.get("stale") is True:
        return False
    if assessment.get("provisional") is True:
        return False
    if assessment.get("provisional") is False \
            and assessment.get("reviewed_by") not in _FINAL_REVIEWERS:
        return False
    return not accepted(plan_entry)


def plan_completed(plan_entry) -> bool:
    """§3：plan_completed := accepted（有效拍板，含 stale 语义）。"""
    return accepted(plan_entry)


def closable_acceptance(plan_entry, readiness: dict | None = None) -> bool:
    """ENG-4（v1.0.0）：当前**可收口的最终评估**（待拍板）判定。

    在 awaiting_acceptance 之上收紧：status == pass；非 stale；非 provisional；
    显式最终评估的 reviewed_by 合法；snapshot 提供的 readiness（证据版本/逐
    criterion 覆盖/plan hash）必须 ready。暂定 inconclusive、fail、缺证据或证据
    失效一律 False——这些应路由专项审查/补证，而不是 save_work。
    旧式 assessment（无 provisional、readiness 缺省）仍兼容为可收口。
    """
    if not awaiting_acceptance(plan_entry):
        return False
    if _is_dict(readiness) and readiness.get("ready") is not True:
        return False
    return True


def plan_ids(focus) -> list:
    """§2.3：plan_ids(focus) = focus.status.plans 的键集合；status 缺失 → 空。"""
    if not _is_dict(focus):
        return []
    status = focus.get("status")
    plans = status.get("plans") if _is_dict(status) else None
    if not _is_dict(plans):
        return []
    return [key for key, entry in plans.items() if isinstance(key, str) and _is_dict(entry)]


def phase_accepted(status) -> bool:
    """§3：phase_acceptance 有效拍板（accepted_by_user == true 且 stale != true）。"""
    if not _is_dict(status):
        return False
    acceptance = status.get("phase_acceptance")
    return (_is_dict(acceptance)
            and acceptance.get("accepted_by_user") is True
            and acceptance.get("stale") is not True)


def session_dirty(focus) -> bool:
    """§3 说明 2：仅 status 有效且 session.dirty == true；缺失/非对象 → False。

    fail-closed 方向 = 不误报脏（不扫 work/、不比 mtime，§5.2）。
    """
    if not _is_dict(focus):
        return False
    if focus.get("status_exists") is not True or focus.get("status_valid") is not True:
        return False
    status = focus.get("status")
    session = status.get("session") if _is_dict(status) else None
    return _is_dict(session) and session.get("dirty") is True


def phase_completed(focus) -> bool:
    """§3：status 有效 + plans 非空对象 + ∀ p: accepted(p) + phase_accepted。

    空 plans = vacuous false（§3 说明 3：fail-closed，不把无执行记录的 phase
    误判为已完成）；status 缺失 → false（§3 说明 5：新 phase 正常态，非损坏）。
    0.9.8（P0-ENG-04）：content_alignment_status == "divergent" → false
    （完成 = 机器 acceptance + 内容闭环共同决定）。
    """
    if not _is_dict(focus):
        return False
    if focus.get("phase_archived") is True:
        from . import archive_render as _ar
        status = focus.get("status") if _is_dict(focus.get("status")) else {}
        return _ar.phase_completed_projection(
            status, archive_state=focus.get("archive_state"))
    if focus.get("status_exists") is not True or focus.get("status_valid") is not True:
        return False
    if focus.get("content_alignment_status") == "divergent":
        return False
    status = focus.get("status")
    plans = status.get("plans") if _is_dict(status) else None
    if not _is_dict(plans) or not plans:
        return False
    if not all(accepted(entry) for entry in plans.values()):
        return False
    return phase_accepted(status)


# ─── 焦点解析（§3.5 resolve_focus） ───────────────────────────────────────────


def _match_phase_dir(current: str, phases: list) -> str | None:
    """position.current_phase → 唯一匹配的 phase 目录（find_phase_dir 语义）。

    匹配 = phase_dir_number 相等（含十进制立即子目录解析）；歧义/无匹配 → None
    （歧义按 1d fail-closed 处理，不静默猜测）。
    """
    try:
        return pc.find_phase_dir(current, phases)
    except ValueError:
        return None


def _projection_for_dir(phases_status, dir_name: str) -> dict | None:
    basename = str(dir_name).replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    for entry in phases_status or []:
        if not _is_dict(entry):
            continue
        phase_dir = str(entry.get("phase_dir") or "").replace("\\", "/").rstrip("/")
        if phase_dir.rsplit("/", 1)[-1] == basename:
            return entry
    return None


def resolve_focus(snapshot: dict) -> dict | None:
    """§3.5：position 匹配 → 该 phase 投影；分叉 → 抛 PositionDivergence（1d）；
    current_phase 空 → 数字序首个未完成 phase；全完成 → 首个 phase（P8 路径）。
    """
    phases = snapshot.get("phases") or []
    phases_status = snapshot.get("phases_status") or []
    position = snapshot.get("position")
    position = position if _is_dict(position) else {}
    current = position.get("current_phase")
    if current:
        matched = _match_phase_dir(pc.phase_normalize(str(current)), phases)
        if matched is None:
            raise PositionDivergence(
                f"position.current_phase {current!r} matches no phase directory"
            )
        projection = _projection_for_dir(phases_status, matched)
        if projection is not None:
            return projection
        raise ValueError(
            f"inconsistent snapshot: phase {matched!r} in phases but absent from phases_status"
        )
    non_archived = [x for x in phases_status
                    if _is_dict(x) and x.get("phase_archived") is not True]
    incomplete = [x for x in non_archived if x.get("phase_completed") is not True]
    if incomplete:
        return incomplete[0]
    if non_archived:
        return non_archived[0]
    return None


# ─── 输出组装（§7 输出 schema；键序与 §7 示例一致） ────────────────────────────


def _quote_key(key: str) -> str:
    """evidence 锚键：非字母数字加双引号（§4 JSON 锚规则）。"""
    return key if key.isalnum() else json.dumps(key, ensure_ascii=False)


def _continue_evidence(focus) -> list:
    """P6 双指针（§6.6）：未有效拍板条目 → status 指针 + PLAN 人读验证点；
    全部已拍板（phase_acceptance 未过）→ phase_acceptance 指针；
    plans 空/无条目 → 分叉指针（§8.2；status 缺失 → 存在性指针无锚，§4）。
    """
    dir_ = focus.get("phase_dir")
    padded = focus.get("padded_phase") or ""
    ids = plan_ids(focus)
    evidence = []
    for plan_id in ids:
        if not accepted(focus["status"]["plans"][plan_id]):
            evidence.append(f"{dir_}/.physgo-status.json#plans.{_quote_key(plan_id)}")
            evidence.append(f"{dir_}/{padded}-PLAN.md#{plan_id}")
    if evidence:
        return evidence
    if ids:
        return [f"{dir_}/.physgo-status.json#phase_acceptance"]
    if focus.get("status_exists") is True:
        return [f"{dir_}/.physgo-status.json#plans"]
    return [f"{dir_}/.physgo-status.json"]


def _report_items(snapshot: dict, focus_dir=None) -> list:
    """§6.1/§8.2 不阻断判定的报告项（呈现层并列提示用）：
    state_md_diverged → route=sync_state 建议；非焦点 phase 类型缺失 →
    health 报告项（成为焦点时由 P3 生效，§6.3）。

    ENG-1（v1.0.0）：旧 assessment 无证据摘要（legacy_needs_recheck）→
    route=verify_work 提示重验；非焦点 phase 的已验收证据失效（evidence_stale）→
    route=content_review 报告项（焦点由 P6a 截获，不重复）。
    """
    items = []
    if snapshot.get("state_md_diverged") is True:
        items.append({"route": "sync_state", "evidence": ["PhysGo/STATE.md"]})
    for entry in snapshot.get("phases_status") or []:
        if not _is_dict(entry):
            continue
        readiness = entry.get("acceptance_readiness")
        readiness = readiness if _is_dict(readiness) else {}
        legacy = sorted(p for p, r in readiness.items()
                        if _is_dict(r) and r.get("state") == "legacy_needs_recheck")
        if legacy:
            items.append({"route": "verify_work", "check": "evidence_needs_recheck",
                          "phase_dir": entry.get("phase_dir"), "plans": legacy,
                          "evidence": [f"{entry.get('phase_dir')}/.physgo-status.json"]})
        if entry.get("phase_dir") == focus_dir:
            continue
        if entry.get("phase_type") is None:
            items.append({"route": "health_report", "check": "phase_type_missing",
                          "phase_dir": entry.get("phase_dir"),
                          "evidence": [f"{entry.get('phase_dir')}/"]})
        stale = sorted(p for p, r in readiness.items()
                       if _is_dict(r) and r.get("state") == "evidence_stale")
        if stale:
            items.append({"route": "content_review", "check": "evidence_stale",
                          "phase_dir": entry.get("phase_dir"), "plans": stale,
                          "evidence": [f"{entry.get('phase_dir')}/.physgo-status.json"]})
    return items


def _supplement_skill(focus) -> str:
    """ENG-4：暂定/失败/缺证据的专项审查或补证入口（按 phase 主类型）。"""
    ptype = focus.get("phase_type") if _is_dict(focus) else None
    if ptype == "derivation":
        return "phy-derivation-review"
    if ptype == "computation":
        return "phy-code-review"
    return "phy-verify-work"


def compute_next_action(snapshot: dict) -> dict:
    """§7 判定总装：优先级 1–8 首次命中即返回（行序见 §6）。

    Returns:
        §7 输出 schema：schema_version/priority/action_code/route/target_phase/
        requires_human/command/skill/evidence/alternatives；1d 附 degraded_focus；
        报告项非空时附 report_items（附加键，不改变判定）。
    """
    phases = snapshot.get("phases") or []
    phases_status = snapshot.get("phases_status") or []
    position = snapshot.get("position")
    position = position if _is_dict(position) else {}

    def action(priority, code, *, route=None, target_phase=None, requires_human,
               command=None, skill=None, evidence=None, alternatives=None,
               focus_dir=None, extra=None):
        result = {
            "schema_version": SCHEMA_VERSION,
            "priority": priority,
            "action_code": code,
            "route": route,
            "target_phase": target_phase,
            "requires_human": requires_human,
            "command": command,
            "skill": skill,
            "evidence": evidence or [],
            "alternatives": alternatives or [],
        }
        if extra:
            result.update(extra)
        report = _report_items(snapshot, focus_dir=focus_dir)
        if report:
            result["report_items"] = report
        return result

    # 1a：state.json 为权威，缺失/损坏 fail-closed 停止（不路由 sync_state，§6.1）
    if snapshot.get("state_exists") is not True or snapshot.get("state_json_valid") is not True:
        return action(1, "health", route="health_report", requires_human=True,
                      command="physgo health", skill="phy-health",
                      evidence=["PhysGo/state.json"])

    # 1b：任一 phase 类型权威损坏 → 全项目判定不可信（P7/P8 依赖全量 status）
    broken_meta = [x for x in phases_status if _is_dict(x)
                   and x.get("phase_meta_exists") is True
                   and x.get("phase_meta_valid") is not True]
    if broken_meta:
        return action(1, "health", route="health_report", requires_human=True,
                      command="physgo health", skill="phy-health",
                      evidence=[f"{x['phase_dir']}/.physgo-phase.json" for x in broken_meta])

    # 1c：任一 phase 状态权威损坏 → 仅报告不自动修
    broken_status = [x for x in phases_status if _is_dict(x)
                     and x.get("status_exists") is True
                     and x.get("status_valid") is not True]
    if broken_status:
        return action(1, "health", route="health_report", requires_human=True,
                      command="physgo health", skill="phy-health",
                      evidence=[f"{x['phase_dir']}/.physgo-status.json" for x in broken_status])

    # 2：无 phase（目录缺失视同"无 phase"，保守延续 loader 容错语义，§6.2）
    if not phases:
        return action(2, "add_phase", requires_human=True,
                      command="physgo phase add", evidence=["PhysGo/phases/"])

    # Part 6 W3a: read-only archived focus / all-archived notices.
    try:
        from . import archive_readers as _ar_readers
        archive_view = _ar_readers.next_action_archived_projection(None, snapshot)
    except Exception:  # noqa: BLE001
        archive_view = {}
    if archive_view.get("all_phases_archived") and not position.get("current_phase"):
        notice = archive_view.get("archive_notice") or {
            "kind": "all_phases_archived",
            "phase": None,
            "restore_hint": "physgo archive phase plan --op restore --phase NN",
            "requires_human": True,
            "write_allowed": False,
        }
        return action(
            2, "all_phases_archived", route="archive_restore",
            target_phase=None, requires_human=True,
            command=notice.get("restore_hint"), skill=None,
            evidence=["PhysGo/archived/"],
            extra={
                "archive_notice": notice,
                "all_phases_archived": True,
                "write_allowed": False,
                "position": position,
            })

    # 1d：position 分叉（phases 非空前提下；fail-closed + degraded_focus 建议）
    current = position.get("current_phase")
    if current and _match_phase_dir(pc.phase_normalize(str(current)), phases) is None:
        incomplete = [x for x in phases_status
                      if _is_dict(x) and x.get("phase_completed") is not True]
        degraded = incomplete[0] if incomplete else (phases_status[0] if phases_status else None)
        return action(1, "health", route="health_report", requires_human=True,
                      command="physgo health", skill="phy-health",
                      evidence=["PhysGo/state.json#position.current_phase", "PhysGo/phases/"],
                      extra={"degraded_focus": degraded})

    focus = resolve_focus(snapshot)
    if focus is None:
        raise ValueError("inconsistent snapshot: phases non-empty but no phase projection")
    focus_dir = focus.get("phase_dir")
    if focus.get("phase_archived") is True:
        state = focus.get("archive_state")
        if state == "unaccepted":
            kind = "archived_unaccepted"
            action_code = "archived_unaccepted"
            priority = 2
        elif state == "unverified":
            kind = "archived_unverified"
            action_code = "archived_unverified"
            priority = 2
        else:
            kind = "archived_focus"
            action_code = "archived_focus"
            priority = 2
        phase_num = focus.get("padded_phase") or focus.get("phase_number")
        notice = {
            "kind": kind,
            "phase": phase_num,
            "archive_ref": focus.get("archive_ref"),
            "archive_state": state,
            "restore_hint": (
                focus.get("restore_hint")
                or f"physgo archive phase plan --op restore --phase {phase_num}"),
            "requires_human": True,
            "write_allowed": False,
        }
        return action(
            priority, action_code, route="archive_restore",
            target_phase=phase_num, requires_human=True,
            command=notice["restore_hint"], skill=None,
            evidence=[f"{focus_dir}/.physgo-phase.json"],
            focus_dir=focus_dir,
            extra={
                "archive_notice": notice,
                "phase_archived": True,
                "archive_ref": focus.get("archive_ref"),
                "archive_state": state,
                "verification_label": focus.get("verification_label"),
                "write_allowed": False,
                "position": position,
            })

    # 3：焦点 phase 类型缺失（type_status == "missing"）；非焦点缺失为报告项（§6.3）
    if focus.get("phase_meta_exists") is not True or focus.get("phase_type") is None:
        evidence = ([f"{focus_dir}/"]
                    if focus.get("phase_meta_exists") is not True
                    else [f"{focus_dir}/.physgo-phase.json#primary_type"])
        return action(3, "set_phase_type", target_phase=focus.get("phase_number"),
                      requires_human=True, command="physgo phase set-type",
                      evidence=evidence, focus_dir=focus_dir)

    # 4：焦点 phase 无 0X-PLAN.md（command 可空；skill phy-plan-phase）
    if focus.get("has_plans") is not True:
        evidence = [f"{focus_dir}/"]
        if focus.get("phase_meta_exists") is True and focus.get("phase_type") is not None:
            evidence.append(f"{focus_dir}/.physgo-phase.json#primary_type")
        return action(4, "plan_phase", target_phase=focus.get("phase_number"),
                      requires_human=True, skill="phy-plan-phase",
                      evidence=evidence, focus_dir=focus_dir)

    # 5：session.dirty 或存在待拍板条目（route: dirty/awaiting_acceptance/both）
    dirty = session_dirty(focus)
    status = focus.get("status") if _is_dict(focus.get("status")) else {}
    plans = status.get("plans") if _is_dict(status.get("plans")) else {}
    readiness = focus.get("acceptance_readiness")
    readiness = readiness if _is_dict(readiness) else {}
    pending = [p for p in plan_ids(focus)
               if closable_acceptance(plans.get(p), readiness.get(p))]
    # ENG-4（v1.0.0）：有 assessment 但尚不可收口（暂定/失败/inconclusive/缺证据/
    # 证据版本失效）→ 先走专项审查或补证，不得混入 save_work/awaiting_acceptance。
    needs_review = [p for p in plan_ids(focus)
                    if p not in pending
                    and assessment_exists(plans.get(p))
                    and not accepted(plans.get(p))]
    if dirty:
        route = "both" if pending else "dirty"
        evidence = [f"{focus_dir}/.physgo-status.json#session.dirty"]
        for p in pending:
            evidence.append(f"{focus_dir}/.physgo-status.json#plans.{_quote_key(p)}.assessment")
            assessment = plans[p].get("assessment")
            if _is_dict(assessment):
                for item in assessment.get("evidence") or []:
                    if isinstance(item, str):
                        evidence.append(item)
        return action(5, "save_work", route=route, target_phase=focus.get("phase_number"),
                      requires_human=True, skill="phy-save-work",
                      evidence=evidence, focus_dir=focus_dir)
    if needs_review:
        states = {p: (readiness.get(p) or {}).get("state", "assessment_not_closable")
                  for p in needs_review}
        evidence = [f"{focus_dir}/.physgo-status.json#plans.{_quote_key(p)}.assessment"
                    for p in needs_review]
        for p in needs_review:
            assessment = plans[p].get("assessment")
            if _is_dict(assessment):
                for item in assessment.get("evidence") or []:
                    if isinstance(item, str):
                        evidence.append(item)
            detail = (readiness.get(p) or {}).get("details") or []
            evidence.extend(d for d in detail if isinstance(d, str))
        return action(6, "continue_dialogue", target_phase=focus.get("phase_number"),
                      requires_human=True, skill=_supplement_skill(focus),
                      evidence=evidence, focus_dir=focus_dir,
                      extra={"plans_needing_review": needs_review,
                             "assessment_states": states,
                             "plans_ready_for_acceptance": pending})
    if pending:
        evidence = []
        for p in pending:
            evidence.append(f"{focus_dir}/.physgo-status.json#plans.{_quote_key(p)}.assessment")
            assessment = plans[p].get("assessment")
            if _is_dict(assessment):
                for item in assessment.get("evidence") or []:
                    if isinstance(item, str):
                        evidence.append(item)
        return action(5, "save_work", route="awaiting_acceptance",
                      target_phase=focus.get("phase_number"),
                      requires_human=True, skill="phy-save-work",
                      evidence=evidence, focus_dir=focus_dir)

    # 6a（0.9.8 P0-ENG-04）：内容分叉优先路由 content-review（机器 acceptance 已具备
    # 但内容闭环缺失）；不能继续给 next phase / all complete（P7/P8 之前截获）。
    # ENG-1：证据版本失效时 route=evidence_recheck + recheck_plans，提示受影响 plan 重验。
    if focus.get("content_alignment_status") == "divergent":
        evidence = [f"{focus_dir}/.physgo-status.json#content_alignment"]
        padded = focus.get("padded_phase") or ""
        for p, entry in (status.get("plans") or {}).items():
            if not _is_dict(entry):
                continue
            acc = entry.get("acceptance")
            if _is_dict(acc) and acc.get("accepted_by_user") is True:
                evidence.append(f"{focus_dir}/{padded}-SUMMARY.md#{p}")
                evidence.append(f"{focus_dir}/{padded}-CONTEXT.md#{p}")
        recheck = sorted(p for p, r in readiness.items()
                         if _is_dict(r) and r.get("state") == "evidence_stale")
        extra = {"recheck_plans": recheck} if recheck else None
        if recheck:
            for p in recheck:
                detail = (readiness.get(p) or {}).get("details") or []
                evidence.extend(f"recheck:{p}: {d}" for d in detail if isinstance(d, str))
        return action(6, "content_review", route=("evidence_recheck" if recheck else None),
                      target_phase=focus.get("phase_number"),
                      requires_human=True, skill="phy-content-review",
                      evidence=evidence, focus_dir=focus_dir, extra=extra)

    # 6：焦点 phase 未完成（在 P5 不触发之后）；command 必须为空（不伪装 execute-phase）
    if focus.get("phase_completed") is not True:
        return action(6, "continue_dialogue", target_phase=focus.get("phase_number"),
                      requires_human=True, evidence=_continue_evidence(focus),
                      focus_dir=focus_dir)

    # 7：焦点完成 + 存在未完成 phase；target = 数字序首个未完成 phase
    incomplete = [x for x in phases_status
                  if _is_dict(x) and x.get("phase_completed") is not True]
    if incomplete:
        target = incomplete[0]
        return action(7, "next_phase", target_phase=target.get("phase_number"),
                      requires_human=True,
                      evidence=[f"{focus_dir}/.physgo-status.json#phase_acceptance",
                                f"{target.get('phase_dir')}/.physgo-status.json"],
                      focus_dir=focus_dir)

    # 8：全部完成 → show_phase（主码，只读恒可用）+ tex_write 候选（docs 交付存在时）
    evidence = []
    for x in phases_status:
        if not _is_dict(x):
            continue
        evidence.append(f"{x['phase_dir']}/{x.get('padded_phase') or ''}-SUMMARY.md")
        evidence.append(f"{x['phase_dir']}/.physgo-status.json#phase_acceptance")
    alternatives = []
    deliverables = snapshot.get("docs_deliverables") or []
    if deliverables:
        alternatives = ["tex_write"]
        for d in deliverables:
            if _is_dict(d) and d.get("path"):
                evidence.append(d["path"])
    return action(8, "show_phase", requires_human=False, skill="phy-show-phase",
                  evidence=evidence, alternatives=alternatives, focus_dir=focus_dir)
