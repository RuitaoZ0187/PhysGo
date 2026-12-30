---
name: phy-verify-work
description: Contract-level independent verification — derive check items from the project contract and PLAN completion criteria, draft evidence into work/reviews/<NN>-VERIFY-DRAFT.md, and write plans.<id>.assessment. Never writes acceptance or judges completion.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: false
allowed_tools:
- file_read
- ask_user
- shell
- find_files
- search_files
- file_edit
- file_write
requires:
  files:
  - PhysGo/state.json
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
    required_file_patterns:
    - PhysGo/state.json
```

## Review Contract

Review-contract YAML rules. Use this YAML. Closed schema; no extra keys. `review_contract` is the wrapper key; `schema_version` must be the integer `1`; Omit empty optional fields. `review_mode`, `required_state`, `preflight_checks`, `conditional_requirements[].when`, and scope-variant preflight fields must use the closed review-contract vocabularies; active YAML values below are authoritative. List fields when present: `required_outputs`, `required_evidence`, `blocking_conditions`, `preflight_checks`, `stage_artifacts`, `scope_variants`; `conditional_requirements[].preflight_checks` and `conditional_requirements[].blocking_preflight_checks` are lists of valid preflight-check values when present. Each `conditional_requirements[].when` value may appear at most once. List fields reject blank entries and duplicates. Each conditional requirement needs one non-empty field. `scope_variants[].scope`/`.activation` must be non-empty strings. `scope_variants[].relaxed_preflight_checks`/`.optional_preflight_checks` are lists of valid preflight-check values when present. Scope override fields `required_outputs_override`, `required_evidence_override`, `blocking_conditions_override` are lists when present. `relaxed_preflight_checks` make named checks non-blocking for that scope; `optional_preflight_checks` make missing inputs advisory. Non-empty scope override lists replace matching top-level lists. Each `scope_variants[].scope` may appear at most once. Each scope variant needs one non-empty override or preflight field. Runtime applies active scope variants additively.

```yaml
review_contract:
  schema_version: 1
  review_mode: review
  required_outputs:
  - PhysGo/phases/<NN>-<slug>/work/reviews/<NN>-VERIFY-DRAFT.md
  required_evidence:
  - roadmap
  - phase summaries
  - artifact files
  blocking_conditions:
  - missing project state
  - missing roadmap
  - missing phase artifacts
  - degraded review integrity
  preflight_checks:
  - command_context
  - project_state
  - roadmap
  - phase_lookup
  - phase_artifacts
  - phase_summaries
  - phase_proof_review
  scope_variants:
  - scope: free
    activation: roadmap_exists=false
    relaxed_preflight_checks:
    - roadmap
    blocking_conditions_override:
    - missing project state
    - missing phase artifacts
    - degraded review integrity
```

**mode 分流**：自由模式（`roadmap_exists=false`）无 ROADMAP 属正常，`missing roadmap` 阻塞条件与 `roadmap` preflight 检查不适用（由上方 `scope_variants[scope=free]` 表达）；标准模式保留全部检查。

<objective>
对 plan/phase 工作做**合同级独立核对**（防假完成：claims / deliverables / acceptance_tests / forbidden_proxies）：对照 0X-PLAN.md 完成标准与产物逐项核验，验证证据草稿落 `<phase_work_dir>/reviews/<NN>-VERIFY-DRAFT.md`，并把本轮核对结论写入 `.physgo-status.json` 的 `plans.<id>.assessment`（附 evidence，经 status_ops 写口）；**不判完成、不提升/归档、不写 acceptance**——判定与拍板归 /phy:save-work 收口。
</objective>

## 载荷获取（自研加载器，phase 视图）

Phase: $ARGUMENTS（可选）
- If provided: Verify specific phase (e.g., "4")
- If not provided: Check for active sessions or prompt for phase

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PHASE_ARG="${ARGUMENTS:-}"
PAYLOAD=$("$PHYSGO_BIN" load verify-work "$PHASE_ARG") || { echo "ERROR: physgo load verify-work failed"; exit 1; }
```

从载荷读取：`mode`、`phase_found`、`phase_dir`、`phase_number`、`padded_phase`、`has_plans`、`plan_count`、`roadmap_exists`、`project_contract`（claims/deliverables/acceptance_tests/forbidden_proxies/active_anchors）、`phase_type`/`phase_subtypes`/`type_status`（类型义务参考：derivation 型含量纲+极限核对、computation 型含收敛判据核对等）、`phase_status`（`.physgo-status.json`：现有 plans 的 assessment/acceptance——核对基线 + assessment 写入目标）、`phase_docs_dir`/`phase_work_dir`（受控路径：产物核对与草稿落点只使用这两个 token）。载荷规范见 `docs/design/engine-interface.md`（physgo 仓库内）。

## 验证流程

1. **phase 定位**：`phase_found=false` → 报错（未找到 phase），列出载荷 `phases` 供用户选择；`has_plans=false` → 提示先 `/phy:plan-phase <N>` 建 PLAN（无完成标准则无合同核对对象），报 blocked。输出目标 = `<phase_work_dir>/reviews/<NN>-VERIFY-DRAFT.md`（如 `PhysGo/phases/<NN>-<slug>/work/reviews/<NN>-VERIFY-DRAFT.md`；work/ 临时区免审核）。
2. **检查清单**：结合 phase 类型/领域与合同派生检查项，列出本 phase 应做的验证检查项；若宿主/用户额外提供只读验证模板，可按需参考，缺失时仅按通用验证清单与本 skill 的类型义务降级，不臆造要求；再按 `phase_type` 叠加类型义务（derivation：量纲+极限核验、红队对象核对；computation：收敛/拟合判据核对、执行纪律检查点；literature：调研目标达成与 3-gate/引文审计结论核对——由对应审查 skill 出报告，本 skill 引用其结论与路径，不代做）。
3. **合同检查项生成**：读载荷 `project_contract`（claims / deliverables / acceptance_tests / forbidden proxies），逐条派生可核对的检查项，与 PLAN 完成标准逐条对应（claim ↔ 大目标/小目标 ↔ 完成标准 ↔ 产物）。
4. **合同核对（只读核对纪律）**：对每个检查项，对照对象 = **0X-PLAN.md 完成标准 + 0X-SUMMARY.md 已有小节 + 产物文件 + `.physgo-status.json` 现有 assessment/acceptance**：
   - claim 与 0X-PLAN.md 条目及 0X-SUMMARY.md 已有小节声明是否一致（逐字段）
   - acceptance_tests 逐项对照 0X-PLAN.md 完成标准核对（防假完成核心）
   - 交付物是否实际存在且可读（经 `phase_docs_dir`/外部工作区引用路径定位）
   - 有无触碰 forbidden proxies（如"无拟合质量图即报 N_G"）
   - 完成标准条目逐一核对：PLAN 完成标准逐条有对应证据才算该 plan 通过候选
   辅助命令：`physgo contract alignment-summary`（claim-deliverable 对齐投影；**须在 PhysGo 项目根目录运行**；项目外运行不报错，返回 `{"exists":false,"claims":[]}` + exit 0，属正常降级）。
5. **输出验证证据草稿**：`<phase_work_dir>/reviews/<NN>-VERIFY-DRAFT.md`——每检查项 通过/缺口 + 证据路径 + 结论（通过 / 有缺口需修复 / 失败），并注明检查清单来源（如宿主/用户提供的验证模板 + contract 派生检查项 + 类型义务）。草稿按"可并入证据小节"的 bullet 组织（检查项 → 结果 → 证据路径）；末尾必须有 `## 未检查范围（What this review did not check）` 节，逐条写"本轮没读/没验的对象 + 原因 + 风险"；确实全覆盖时写"无"并给覆盖依据，不得留空。**正式证据小节由 /phy:save-work 在 plan 完成拍板时并入 0X-SUMMARY.md**（write_plan_summary_section 的 section_md 证据部分），本 skill 不写 0X-SUMMARY.md、不做提升/归档。逃生口：若 CLI/文件路径有缺口，如实记录（fail-closed，不得伪造通过），在草稿标注缺口并给出建议路径。
6. **写 assessment（不写 acceptance）**：对本轮核对的每个 plan（覆盖核对的 plan 集合），先按下方写前检查判定写者：普通 plan 把核对结论写入 `.physgo-status.json`；专项 plan 不写，改为交回专项审查。写口与字段规则见 `docs/work-kit/assessment-write.md`（canonical 块；status/source/evidence/provisional/reviewed_by/criteria/undeclared_plan 规则）。本 skill 的调用参数：

   - **写前检查（专项 plan 不写）**：先读载荷 `phase_status` 中该 plan 的现有 assessment，并检查 phase 的专项工件：`work/derivation/<NN-MM>-PHYSICS-BRIEF.md`、`work/code/<NN-MM>[-<slug>]/CODE-PLAN.md`，以及已整包归档的 `PhysGo/archived/<NN-MM>[-<slug>]/` 中的同名工件。若已有 `provisional`（true/false）、非空 `reviewed_by`，**或**存在上述专项工件（即使尚无 assessment），本 skill **不写 assessment**——在 `<NN>-VERIFY-DRAFT.md` 单列「新发现/交回项」，按现有 `reviewed_by`/plan 类型路由到对应专项审查（`phy-code-review` → `/phy:code-review`；`phy-derivation-review` → `/phy:derivation-review`），由专项审查更新最终 assessment；写口会以 `assessment_finality_locked` 拒绝旧式写入，不要重试。普通 plan（无字段、无专项工件）继续按下列规则写。
   - `phase="<NN>"`、`plan="<NN>-<MM>"` 必须取自已核对载荷 `plans_declared`（typo/未声明键 → `undeclared_plan` 拒写，不猜不改）；
   - `status` = 草稿结论（全部检查通过 `pass` / 存在失败项 `fail` / 缺口未决 `inconclusive`）；`source` 默认 `ai-assisted`，纯机械执行取 `mechanical`；
   - 不传 `provisional`/`reviewed_by`（本 skill 写旧式兼容 assessment，不是最终 review 写者；仅用于普通 plan）。
   - `evidence` 元素用 phase 目录相对路径（`work/reviews/<NN>-VERIFY-DRAFT.md`）或锚点（`0X-SUMMARY.md#NN-MM`）/result id；草稿路径必须真实存在。
   - 返回值 `{"written": false, "error": …}`（phase 找不到 / 枚举非法 / evidence 空 / 文件损坏 / `assessment_finality_locked`）→ 按 error 修正后重写，不吞错；`assessment_finality_locked` 按上条改为交回专项审查，不重试旧式写。
   - **写者规则**：本 skill 只写 assessment（`status`/`source`/`evidence`/`updated_at` 由写口生成），**不得写 acceptance 任何字段**；若该 plan 已有用户拍板（accepted_by_user=true），新 assessment 写入会自动把旧 acceptance 标 `stale: true`（保留历史值不撤销）——在结论里提示用户重新拍板。专项 plan 因不写 assessment，不会改动其 acceptance。
   - 草稿有缺口/失败项时 assessment 如实写 `fail`/`inconclusive`（与草稿结论一致，不得标 pass）。

含关键公式/推导的核对：必须包含逐式量纲检查 + 每个关键公式至少一个极限/特例核验；推导链逐段核对每步依据；必要时派审察者子代理（`subagent_reviewer`）独立复核——派发规则见 dispatch-spec §3.1（顶层默认免审批；codex 手动闸除外），复核记录附证据路径（防线条款）。派发规则与简报契约见 `docs/design/dispatch-spec.md`（physgo 仓库内）。

**D29 复核/复用边界**：最终/关键独立复核必须开全新独立 `reviewer`（fresh，不得复用/续谈替代）；盲审/audit/peer-review fresh seats 不复用；仅同一工作的修订/追问/补证/闭环可复用已有本地角色 reviewer，并记录理由/`dispatch_mode` 等；用户并行/覆盖软默认或与硬约束冲突时**显式报告 + 安全替代/请求确认**；不新增 deny/ask/上限，不改变验证写权与 acceptance 边界。
7. **焦点核对**：`physgo progress json` 的 `position.current_phase` ≠ 当前核对 phase → 提示用户：先 `/phy:save-work` 收口当前段、或经收口流程确认对焦后继续（机器焦点只由 save-work/phase add 更新，本 skill 不静默改；progress/suggest-next 的 notices 会列出非焦点待办，判定仍以焦点为准）。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 验证真实性强制条款（防线2+3）

- 凡 phase 含关键公式，验证必须包含：逐式量纲检查 + 每个关键公式至少一个极限/特例核验；未做不得在验证证据草稿标通过。
- 推导链必须逐段核对每步依据（定义/定理/近似及成立条件）；无依据步骤记为缺口，不得概括为"整体合理"。
- 推导结论不得以"看起来对"通过；必须独立复核或派 verifier 子代理，复核记录附证据路径。
- 逐项核对符号/丢项清单：符号、系数、指数、正负号、上下标、丢项、积分限、收敛条件；缺失项在验证证据草稿单独列出。
- **assessment 纪律**：本 skill 不写 acceptance（任何字段）；assessment 写入失败（written=false 未修复）不得报 completed；草稿有失败项时 assessment 不得写 pass。
- physgo_return.status 必须与验证证据草稿及 assessment 结论一致：全部检查通过才 completed；存在待修复缺口用 checkpoint；被缺产物/坏状态卡住用 blocked；检查失败用 failed。禁止在草稿有失败项时返回 completed。

## > Next Up

- plan 完成拍板：`/phy:save-work`——读 `work/reviews/<NN>-VERIFY-DRAFT.md` 与 assessment，拍板 acceptance 时把草稿内容并入 0X-SUMMARY.md 证据小节（与提升/归档/promote 同一人工门）
- 草稿存在"有缺口需修复"项：先回到对话按 PLAN 当前 plan 条目补工作/补产物（主链 = resume → 对话执行 → save-work），缺口闭合后再重跑 `/phy:verify-work` 复核
- 备选：`phy:suggest-next` 获取项目化下一步建议
