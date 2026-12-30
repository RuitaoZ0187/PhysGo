"""content_alignment — 内容事实闭环确定性检查（P0-ENG-04，审计 §2.4 一层，0.9.8）。

"完成"必须可追溯：PLAN criterion → assessment → 真实 evidence → accepted
SUMMARY → CONTEXT promotion → user acceptance。本模块把这条链的确定性部分
实现为纯读盘检查；health 与 next_action 是其接线消费方。

检查口径（fail-closed）：
- 无已记录工作 → status="none"（新 phase 常态，不报错）。工作记录信号
  （任一即算，纯确定性文件/状态事实）：status.plans 有条目；phase_acceptance
  已接受；项目 CONTEXT 有该 phase 节；phase CONTEXT 文件存在；任一 *-PLAN.md
  文件存在；0.8 前逐 plan SUMMARY（NN-MM-SUMMARY.md）存在；
- 有工作记录而 PLAN 缺失/不可解析 → plan_parseable blocker（B4.5：0.8 前
  执行型 PLAN 的 phase 明确 invalid，迁移完成才恢复——健康信号非 report）；
- 存在已接受（accepted & 非 stale）plan → 严格闭环：
  C2/C3 逐 criterion 覆盖 + evidence 可验证；C4 SUMMARY 小节（四类信息 +
  plan-section hash 绑定）；C5 promotion 双向；C9 status.plan_hash 与当前
  PLAN 小节一致；C10 未声明/orphan 内容；
- 待拍板（有 assessment 无 acceptance）→ 不检查（开放状态）；
- B4.5（审计 §2.4-10 反向比较，0.9.9 P0-4 升 blocker）：项目 CONTEXT/phase
  CONTEXT/SUMMARY/status.plans 出现的 plan 键 ∉ 声明集 → undeclared_plan_sections
  blocker（ghost 键与完成互斥；项目 CONTEXT 该键小节含历史豁免标记词
  migrated/withdrawn/correction/已迁移/撤回/纠正，或键已在 status.orphaned_plans
  隔离时降 report 观察）；PLAN 不可解析时并入 plan_parseable blocker。

C7（STATE 五区/标签）与 C8（contract 闭合）由 state_validate / contract_validate
承担（B6/B7 收紧），health 接线处并入——本模块不复制其实现。

纯读盘、零写、不吞结构损坏（异常向上抛，由调用方 fail-closed 兜底）。
"""

from __future__ import annotations

import re
from pathlib import Path

from . import plan_id
from . import plan_parser
from . import project_context as pc
from . import status_ops
from . import evidence

_SUMMARY_HASH_RE = re.compile(r"^\s*>\s*phy-plan-section-hash:\s*([0-9a-f]{64})\s*$")
_PROMO_MARKER_RE = re.compile(r"^<!-- phy-promotion: ([0-9]+(?:\.[0-9]+)*-[0-9]{2}):[0-9a-f]{12} -->$")
_FOUR_CLASSES = ("结果", "证据", "验证", "限制", "未决")
# B4.5：CONTEXT/SUMMARY 中 plan 小节键（##/### NN-MM 标题行；仅 1-2 位数字段，
# 排除 "2026-09" 日期形态；归一化失败按原文报告）
_PLAN_KEY_HEADING_RE = re.compile(r"^#{2,3}\s+(\d{1,2}(?:\.\d+)*\s*-\s*\d{1,2})(?:\s|$)")
# 0.8 前逐 plan SUMMARY（NN-MM-SUMMARY.md）；phase 级 NN-SUMMARY.md 不在此列
# （其幽灵小节由 health 的 summary_divergence 报告承担）
_LEGACY_PER_PLAN_SUMMARY_RE = re.compile(r"^\d{1,2}(?:\.\d+)*-\d{1,2}-SUMMARY\.md$")
# 任意层级标题行（ghost 小节豁免判定边界：标题行起至下一标题行止）
_ANY_HEADING_RE = re.compile(r"^#{1,6}\s+\S")
# P0-4（0.9.9）：项目 CONTEXT 历史豁免标记词（case-insensitive；该键小节含其一
# → undeclared_plan_sections 降 report 观察，不阻断完成）
_GHOST_EXEMPT_WORDS = ("migrated", "withdrawn", "correction", "已迁移", "撤回", "纠正")

ALIGNED = "aligned"
DIVERGENT = "divergent"
NONE = "none"


def _finding(check: str, level: str, detail: str, plan: str | None = None,
             evidence: list | None = None) -> dict:
    return {"check": check, "level": level, "detail": detail,
            "plan": plan, "evidence": evidence or []}


def _declared(root: str | Path, phase: str) -> tuple[dict, list[str]]:
    """(parse_phase_plan 结果, declared 列表)。"""
    parsed = plan_parser.parse_phase_plan(root, phase)
    return parsed, parsed.get("declared_plans") or []


def check_plan(root: str | Path, phase: str, plan_key: str, entry: dict) -> list[dict]:
    """单 plan 内容闭环检查（C2/C3/C4/C5/C9；未接受 → 返回 []）。"""
    acceptance = entry.get("acceptance")
    if not (isinstance(acceptance, dict)
            and acceptance.get("accepted_by_user") is True
            and acceptance.get("stale") is not True):
        return []  # 未拍板/已失效 → 开放状态，不检查闭环
    findings: list[dict] = []
    parsed, declared = _declared(root, phase)
    if not parsed.get("parsed"):
        return [_finding("plan_declaration", "blocker",
                         f"PLAN 缺失/不可解析，{plan_key} 的接受状态无法验证绑定",
                         plan_key, ["PhysGo/phases/…/PLAN.md"])]
    info = pc.find_phase(root, phase)
    if info is None:
        return [_finding("phase", "blocker", f"phase {phase!r} 不存在", plan_key)]
    phase_dir = Path(root) / info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(phase)

    # C9：status.plan_hash 与当前 PLAN 小节 hash 一致（改 PLAN 未 sync → 分叉）
    section_hash = status_ops.plan_section_hash(root, phase, plan_key)
    stored = entry.get("plan_hash")
    if stored is None or section_hash is None or stored != section_hash:
        findings.append(_finding("plan_hash_binding", "blocker",
                                 f"{plan_key}: status.plan_hash 与当前 PLAN 小节不一致"
                                 f"（PLAN 修订后未重新 sync/拍板）",
                                 plan_key, [f"{info['phase_dir']}/.physgo-status.json"]))
    # ENG-1（v1.0.0）：已验收 plan 的证据版本绑定——写入时记录摘要，读侧比对。
    # 原地改写/删除 → blocker（needs_recheck）；旧记录无摘要 → report（needs_recheck，
    # 不静默通过）；URL 只有格式可解析 → report（external_evidence_unverified）。
    version = evidence.compare_assessment(entry.get("assessment"), root)
    if version["state"] == "stale":
        stale_paths = [p for p in (version.get("changed") or []) +
                       (version.get("missing") or []) if isinstance(p, str)]
        findings.append(_finding(
            "evidence_binding", "blocker",
            f"{plan_key}: 已验收证据版本失效（内容改写/删除/结构变化）——"
            f"历史 acceptance 保留但标 needs_recheck，需重验后重写 assessment 并重拍板"
            + (f"；{'；'.join(version.get('details') or [])[:240]}"
               if version.get("details") else ""),
            plan_key, stale_paths))
    elif version["state"] == "legacy":
        findings.append(_finding(
            "evidence_binding", "report",
            f"{plan_key}: 旧 assessment 无 evidence_versions（无证据摘要）——"
            f"needs_recheck：重验后写入摘要，不得静默视为已核验",
            plan_key, [f"{info['phase_dir']}/.physgo-status.json#plans.{plan_key}.assessment"]))
    if version.get("unverified"):
        findings.append(_finding(
            "external_evidence_unverified", "report",
            f"{plan_key}: 外部/未绑定证据只有格式可解析，未经获取/核验："
            f"{version['unverified']}（严格收口不把纯 URL 视为 verified）",
            plan_key, [e for e in version["unverified"] if isinstance(e, str)]))
    # C2/C3：逐 criterion 覆盖 + evidence 可验证
    unmet = status_ops._criteria_coverage_unmet(root, phase, plan_key, entry)
    for u in unmet:
        findings.append(_finding("criterion_coverage", "blocker",
                                 f"{plan_key}: criterion {u['criterion_id']} {u['issue']}",
                                 plan_key, [f"{info['phase_dir']}/.physgo-status.json"]))
    # C4：SUMMARY 恰一个小节 + 四类信息 + hash 绑定
    summary_path = phase_dir / f"{padded}{pc.SUMMARY_SUFFIX}"
    summary_lines = summary_path.read_text(encoding="utf-8", errors="replace").splitlines() \
        if summary_path.is_file() else None
    if summary_lines is None:
        findings.append(_finding("summary_section", "blocker",
                                 f"{plan_key}: 缺 SUMMARY 小节（文件不存在）",
                                 plan_key, [f"{info['phase_dir']}/{padded}{pc.SUMMARY_SUFFIX}"]))
    else:
        plan_headings = [i for i, ln in enumerate(summary_lines)
                         if re.match(rf"^##\s+{re.escape(plan_key)}\b", ln.strip())]
        if len(plan_headings) != 1:
            findings.append(_finding("summary_section", "blocker",
                                     f"{plan_key}: SUMMARY 小节数 {len(plan_headings)} ≠ 1",
                                     plan_key, [str(summary_path)]))
        else:
            start = plan_headings[0]
            body = summary_lines[start + 1:]
            body = body[:next((i for i, ln in enumerate(body)
                               if re.match(r"^##\s+\S", ln.strip())), len(body))]
            text = "\n".join(body)
            missing_classes = [c for c in ("结果", "证据", "验证")
                               if c not in text] + \
                              ([] if ("限制" in text or "未决" in text) else ["限制/未决"])
            if missing_classes:
                findings.append(_finding("summary_section", "blocker",
                                         f"{plan_key}: SUMMARY 缺信息类 {missing_classes}",
                                         plan_key, [str(summary_path)]))
            hash_line = next((ln for ln in body if _SUMMARY_HASH_RE.match(ln)), None)
            m = _SUMMARY_HASH_RE.match(hash_line) if hash_line else None
            if section_hash is None or m is None or m.group(1) != section_hash:
                findings.append(_finding("summary_hash", "blocker",
                                         f"{plan_key}: SUMMARY 缺/错 plan-section hash 绑定",
                                         plan_key, [str(summary_path)]))
    # C5：promotion 双向（phase CONTEXT marker + 项目 CONTEXT 指针/标注）
    phase_ctx_path = phase_dir / f"{padded}-CONTEXT.md"
    phase_ok = False
    if phase_ctx_path.is_file():
        for ln in phase_ctx_path.read_text(encoding="utf-8", errors="replace").splitlines():
            m = _PROMO_MARKER_RE.match(ln.strip())
            if m and m.group(1) == plan_key:
                phase_ok = True
                break
    project_lines = pc.read_context_file(root) or []
    # 兼容项目 CONTEXT 确定式 promotion marker 与旧指针标题（只读兼容）
    project_marker_ok = False
    for ln in project_lines:
        pm = _PROMO_MARKER_RE.match(ln.strip())
        if pm and _canonical_plan_key(pm.group(1)) == plan_key:
            project_marker_ok = True
            break
    project_ok = project_marker_ok or any(
        re.search(rf"\b{re.escape(plan_key)}\b", ln) for ln in project_lines)
    if not phase_ok:
        findings.append(_finding("promotion", "blocker",
                                 f"{plan_key}: 缺 phase CONTEXT promotion marker",
                                 plan_key, [str(phase_ctx_path)]))
    if not project_ok:
        findings.append(_finding("promotion", "blocker",
                                 f"{plan_key}: 项目 CONTEXT 无该 plan 指针/标注",
                                 plan_key, [f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}"]))
    return findings


def _canonical_plan_key(raw: str) -> str:
    """plan 键规范化；失败按原文报告（与 B4.5 既有口径一致）。"""
    try:
        return plan_id.canonical(raw)
    except ValueError:
        return raw


def _ghost_section_lines(lines: list[str], idx: int) -> list[str]:
    """标题行 idx 起至下一标题行止（含标题行自身）——项目 CONTEXT 豁免判定小节范围。"""
    section = [lines[idx]]
    i = idx + 1
    while i < len(lines):
        if _ANY_HEADING_RE.match(lines[i].strip()):
            break
        section.append(lines[i])
        i += 1
    return section


def _section_exempt(section_lines: list[str]) -> bool:
    """小节含任一历史豁免标记词（case-insensitive）→ True。"""
    text = "\n".join(section_lines).lower()
    return any(w.lower() in text for w in _GHOST_EXEMPT_WORDS)


def _merge_ghost(acc: dict[str, dict], key: str, where: str, level: str) -> None:
    """同键合并：evidence 去重累加、level 取最严（report < blocker）。"""
    finding = acc.get(key)
    if finding is None:
        acc[key] = _finding("undeclared_plan_sections", level, "", key, [where])
        return
    if where not in finding["evidence"]:
        finding["evidence"].append(where)
    if finding["level"] == "report" and level == "blocker":
        finding["level"] = "blocker"


def _ghost_detail(finding: dict, declared_set: set[str]) -> str:
    """按合并后的最终 level 生成文案（evidence 多源并述）。"""
    key = finding["plan"]
    where = "、".join(finding["evidence"])
    head = f"{where} 检出未声明 plan 键 {key}（∉ 声明集 {sorted(declared_set)}）"
    if finding["level"] == "blocker":
        return (head + "——0.9.9 起 ghost 键为 blocker，与 phase 完成互斥："
                "请核对/迁移或删除（项目 CONTEXT 历史条目可加豁免标记词"
                "migrated/withdrawn/correction/已迁移/撤回/纠正 降 report）")
    return (head + "；小节含历史豁免标记（migrated/withdrawn/correction/"
            "已迁移/撤回/纠正，或键已在 status.orphaned_plans 隔离）"
            "→ report 级观察，不阻断完成")


def _undeclared_plan_section_findings(root: str | Path, info: dict, padded: str,
                                      declared: list[str],
                                      status_keys: list[str] | None = None,
                                      orphaned_keys: list[str] | None = None) -> list[dict]:
    """P0-4（0.9.9，审计 §2.4-10 反向比较，fail-closed）：项目 CONTEXT / phase
    CONTEXT / SUMMARY / status.plans 中出现的 plan 键 ∉ 声明集 →
    undeclared_plan_sections blocker（ghost 键与完成互斥；health invalid +
    路由 content-review）。

    历史豁免仅限项目 CONTEXT：该键小节（标题行起至下一标题行止，含标题行自身）
    含豁免标记词，或键已在 status.orphaned_plans 隔离（引擎级 migrated 记录，
    等同标记词）→ 降 report 观察。同键多处出现时取最严 level、evidence 合并。
    PLAN 不可解析时本函数不被调用——由 plan_parseable blocker 承担。"""
    declared_set = set(declared)
    orphaned_set = set(orphaned_keys or [])
    sources: list[tuple[str, bool, list[str]]] = []
    for b in pc.context_phase_blocks(root):
        if b["phase"] == padded:
            sources.append((f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}#Phase {b['phase']}",
                            True, b["lines"]))
            break
    phase_dir = Path(root) / info["phase_dir"]
    ctx_path = phase_dir / f"{padded}{pc.CONTEXT_SUFFIX}"
    sum_path = phase_dir / f"{padded}{pc.SUMMARY_SUFFIX}"
    for path, label in ((ctx_path, f"{info['phase_dir']}/{ctx_path.name}"),
                        (sum_path, f"{info['phase_dir']}/{sum_path.name}")):
        if not path.is_file():
            continue
        try:
            sources.append((label, False, path.read_text(encoding="utf-8",
                                                          errors="replace").splitlines()))
        except OSError:
            continue
    acc: dict[str, dict] = {}
    for where, allow_exempt, lines in sources:
        for i, ln in enumerate(lines):
            m = _PLAN_KEY_HEADING_RE.match(ln.strip())
            if m is None:
                continue
            key = _canonical_plan_key(m.group(1))
            if key in declared_set:
                continue
            level = "blocker"
            if allow_exempt and (key in orphaned_set
                                 or _section_exempt(_ghost_section_lines(lines, i))):
                level = "report"
            _merge_ghost(acc, key, where, level)
    for raw_key in status_keys or []:
        key = _canonical_plan_key(raw_key) if isinstance(raw_key, str) else str(raw_key)
        if key in declared_set:
            continue
        _merge_ghost(acc, key, f"{info['phase_dir']}/.physgo-status.json", "blocker")
    findings = list(acc.values())
    for finding in findings:
        finding["detail"] = _ghost_detail(finding, declared_set)
    return findings


def _phase_has_work_records(root: str | Path, info: dict, status: dict,
                            recorded: bool, padded: str) -> bool:
    """B4.5 工作记录信号（任一即算；纯确定性文件/状态事实，不猜语义）：
    status.plans 有条目 / phase_acceptance 已接受 / 项目 CONTEXT 有该 phase 节 /
    phase CONTEXT 文件存在 / 任一 *-PLAN.md 文件（写了 PLAN 就必须可解析，
    fail-closed）/ 0.8 前逐 plan SUMMARY（NN-MM-SUMMARY.md）。全部缺失 =
    新 phase 常态（不报错）。"""
    if recorded:
        return True
    acc = status.get("phase_acceptance")
    if isinstance(acc, dict) and acc.get("accepted_by_user") is True:
        return True
    if any(b["phase"] == padded for b in pc.context_phase_blocks(root)):
        return True
    phase_dir = Path(root) / info["phase_dir"]
    if (phase_dir / f"{padded}{pc.CONTEXT_SUFFIX}").is_file():
        return True
    try:
        names = [f.name for f in phase_dir.iterdir() if f.is_file()]
    except OSError:
        names = []
    if any(n.endswith("-PLAN.md") for n in names):
        return True
    return any(_LEGACY_PER_PLAN_SUMMARY_RE.match(n) for n in names)


def check_phase(root: str | Path, phase: str) -> dict:
    """单 phase 内容闭环。返回 {status, findings, plans}。"""
    findings: list[dict] = []
    info = pc.find_phase(root, phase)
    if info is None:
        return {"status": NONE, "findings": [], "plans": {}}
    # Part 6 W3a: archived phases are verified from the frozen archive snapshot;
    # live stub content checks must not produce false divergence/stale.
    try:
        from . import archive_readers as _archive_readers
        if _archive_readers.is_phase_archived(root, phase):
            return {"status": NONE, "archived": True, "findings": [], "plans": {}}
    except Exception:  # noqa: BLE001
        pass
    try:
        status = status_ops.read_phase_status(root, phase)
    except status_ops.StatusError:
        return {"status": DIVERGENT,
                "findings": [_finding("status_file", "blocker", "phase 状态文件损坏")],
                "plans": {}}
    plans = status.get("plans") if isinstance(status.get("plans"), dict) else {}
    recorded = False
    per_plan: dict = {}
    for plan_key, entry in plans.items():
        if not isinstance(entry, dict):
            continue
        recorded = True
        pf = check_plan(root, phase, plan_key, entry)
        per_plan[plan_key] = pf
        findings.extend(pf)
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    # B4.5 plan_parseable：有工作记录（见 _phase_has_work_records）而 PLAN 缺失/
    # 不可解析 → blocker（无记录 phase 是新 phase 常态，不报）
    if not _phase_has_work_records(root, info, status, recorded, padded):
        return {"status": NONE, "findings": [], "plans": {}}
    parsed, declared = _declared(root, phase)
    if not parsed.get("parsed"):
        status_keys = sorted(plans)
        detail = (f"phase 有工作记录但 PLAN 缺失/不可解析"
                  f"（{'; '.join(parsed.get('errors') or [])[:160]}）——0.9.8 内容闭环"
                  f"无法验证绑定，PLAN 迁移后才恢复")
        if status_keys:
            detail += f"；status.plans 键 {status_keys} 亦无法与声明集比对"
        findings.append(_finding(
            "plan_parseable", "blocker", detail, None,
            [parsed.get("file") or f"{info['phase_dir']}/{padded}-PLAN.md"]))
        return {"status": DIVERGENT, "findings": findings, "plans": per_plan}
    orphaned = status.get("orphaned_plans")
    orphaned_keys = list(orphaned) if isinstance(orphaned, dict) else []
    findings.extend(_undeclared_plan_section_findings(root, info, padded, declared,
                                                      list(plans), orphaned_keys))
    blockers = [f for f in findings if f["level"] == "blocker"]
    # C6：phase 已定稿 → 全部声明 plan 必须闭环（0.9.9 P0-4：ghost 键本身即
    # blocker；仅项目 CONTEXT 历史豁免小节降 report 观察、不升级为 blocker）
    phase_acc = status.get("phase_acceptance")
    if isinstance(phase_acc, dict) and phase_acc.get("accepted_by_user") is True \
            and phase_acc.get("stale") is not True:
        if blockers:
            findings.append(_finding("phase_acceptance", "blocker",
                                     "phase 已定稿但 plan 内容未闭环", None))
    blockers = [f for f in findings if f["level"] == "blocker"]
    return {"status": DIVERGENT if blockers else ALIGNED, "findings": findings,
            "plans": per_plan}


def _summary_section_keys(path: Path) -> set[str]:
    """phase 级 NN-SUMMARY.md 的 `## NN-MM` 小节键集（仅二级标题；无文件/不可读 → 空集）。"""
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines() \
            if path.is_file() else []
    except OSError:
        return set()
    keys: set[str] = set()
    for ln in lines:
        stripped = ln.strip()
        if stripped.startswith("###"):  # 小节正文内的三级标题不构成 plan 小节
            continue
        m = _PLAN_KEY_HEADING_RE.match(stripped)
        if m is not None:
            keys.add(_canonical_plan_key(m.group(1)))
    return keys


def _promoted_keys(path: Path) -> set[str]:
    """phase 级 NN-CONTEXT.md 的 promotion marker 捕获键集（无文件/不可读 → 空集）。"""
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines() \
            if path.is_file() else []
    except OSError:
        return set()
    keys: set[str] = set()
    for ln in lines:
        m = _PROMO_MARKER_RE.match(ln.strip())
        if m is not None:
            keys.add(_canonical_plan_key(m.group(1)))
    return keys


def check_phase_sets(root: str | Path, phase: str) -> dict:
    """P0-4（0.9.9）四集合双向比对 helper：声明集 == status.plans 键集 ==
    SUMMARY 小节集 == promotion 集（apply_phase_acceptance 的接线消费方）。

    返回 {"ok", "declared", "status_keys", "summary_sections", "promoted_keys",
    "missing_in_declared", "extra_outside_declared"}：
    - declared = parse_phase_plan 的 declared_plans（list；PLAN 不可解析 →
      ok=False、其余字段全空）；
    - status_keys = read_phase_status plans 键集；
    - summary_sections = phase 级 NN-SUMMARY.md 的 `## NN-MM` 标题键集；
    - promoted_keys = phase 级 NN-CONTEXT.md 的 _PROMO_MARKER_RE 捕获键集；
    - ok = 四集合完全相等；
    - missing_in_declared = 其余三集合并 ∖ declared（存在但未声明的 ghost 键）；
    - extra_outside_declared = declared ∖ 其余三集合并（声明了但缺 status/
      SUMMARY/promotion 支撑的键）。
    纯读盘零写；status 文件损坏 → StatusError 向上抛（fail-closed）。"""
    parsed = plan_parser.parse_phase_plan(root, phase)
    if not parsed.get("parsed"):
        return {"ok": False, "declared": [], "status_keys": set(),
                "summary_sections": set(), "promoted_keys": set(),
                "missing_in_declared": set(), "extra_outside_declared": set()}
    info = pc.find_phase(root, phase)
    if info is None:  # parse 成功则不应发生；防御兜底与不可解析同口径
        return {"ok": False, "declared": [], "status_keys": set(),
                "summary_sections": set(), "promoted_keys": set(),
                "missing_in_declared": set(), "extra_outside_declared": set()}
    declared = list(parsed.get("declared_plans") or [])
    status = status_ops.read_phase_status(root, phase)
    plans = status.get("plans") if isinstance(status.get("plans"), dict) else {}
    status_keys = set(plans)
    phase_dir = Path(root) / info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    summary_sections = _summary_section_keys(phase_dir / f"{padded}{pc.SUMMARY_SUFFIX}")
    promoted_keys = _promoted_keys(phase_dir / f"{padded}{pc.CONTEXT_SUFFIX}")
    declared_set = set(declared)
    outside_union = status_keys | summary_sections | promoted_keys
    ok = declared_set == status_keys == summary_sections == promoted_keys
    return {"ok": ok, "declared": declared, "status_keys": status_keys,
            "summary_sections": summary_sections, "promoted_keys": promoted_keys,
            "missing_in_declared": outside_union - declared_set,
            "extra_outside_declared": declared_set - outside_union}


def check_project(root: str | Path) -> dict:
    """全项目内容闭环聚合。返回 {status, findings, phases}。"""
    phases: dict = {}
    all_findings: list[dict] = []
    for dir_name in sorted(pc.list_phases(root) or []):
        num = dir_name.split("-", 1)[0]
        r = check_phase(root, num)
        phases[num] = r
        all_findings.extend(r["findings"])
    blockers = [f for f in all_findings if f["level"] == "blocker"]
    return {"status": DIVERGENT if blockers else ALIGNED,
            "findings": all_findings, "phases": phases}
