---
name: phy-derivation-review
description: Use when a physics derivation needs independent reproduction, a physics-first audit, or theorem red-teaming; run blind/audit/phase-proof mode, write BLIND/AUDIT/proof artifacts and the final three-state assessment, never acceptance, and do not support manuscript packages. Excludes manuscript review and standalone literature review.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: false
allowed_tools:
- file_read
- file_write
- shell
- find_files
- search_files
- web_fetch
- ask_user
requires:
  files:
  - PhysGo/state.json
  - PhysGo/STATE.md
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
    required_file_patterns:
    - PhysGo/state.json
    - PhysGo/STATE.md
```

<objective>
Review one derivation plan (`NN-MM`) in exactly one of three modes. `blind` produces an independent physical derivation from a whitelisted projection in a fresh context. `audit` (default) judges the candidate physics-first and mathematics-second, then writes the final three-state assessment. `proof` red-teams a theorem-bearing claim through the local `physgo proof-redteam` contract. All modes write evidence, never acceptance, and never rewrite the candidate.
</objective>

## 载荷、模式与前置

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PAYLOAD=$("$PHYSGO_BIN" load derivation-review "${ARGUMENTS:-}") || { echo "ERROR: physgo load derivation-review failed"; exit 1; }
```

从载荷读取 `phase_found`、`phase_type`、`phase_subtypes`、`type_status`、`padded_phase`、`phase_work_dir`、`phase_docs_dir`、`plans_declared`、`plan_parsed`、`position`、`convention_lock`。

- `phase_found=true` 且 `phase_type=derivation`（或 subtypes 含 derivation）；否则停下，路由 `/phy:plan-phase` 或 `/phy:derivation-plan`。
- plan key 归一为 canonical `NN-MM`：参数 > `position.current_plan`（须已声明）> 一次一问。未声明 → 停下。
- 模式 = `--mode blind|audit|proof`；缺省 `audit`；未知模式 → 停下，不猜测。传给 loader 前先剥掉 `--mode ...` 与 `--archive <path>`，只传 phase 查询。
- 固定路径（默认只用 loader 相对路径；`phase_work_dir` 为空 → `blocked`）：brief/LOG/BLIND/AUDIT 都在 `<phase_work_dir>/derivation/`（`<NN-MM>-PHYSICS-BRIEF.md`、`<NN-MM>-DERIVATION-LOG.md`、`<NN-MM>-BLIND.md`、`<NN-MM>-AUDIT.md`）；候选 `<phase_work_dir>/candidates/derivation-*.tex`；proof `<phase_work_dir>/reviews/proof-redteam-YYYY-MM-DD.md`。
- **归档后输入（`--archive <归档包根|关键工件路径>`，save-work 4b 交接）**：整包归档后 `work/derivation/` 已移走，默认路径不再成立。确定 `plan_key` 后调用解析器（普通审查不传 `archive`，仍只读 `work/derivation` + `work/candidates`，行为不变）：

  ```bash
  SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
  ARCHIVE_ARG=""   # 调用含 --archive <path> 时填该值（归档包根或关键工件）
  PYTHONPATH="$SRC" python3 - "$ARCHIVE_ARG" <<'PY'
  import sys
  from pathlib import Path
  from physgo import project_context as pc
  from physgo import status_ops as so
  root = pc.find_project_root(".") or Path.cwd()
  print(so.resolve_specialist_inputs(
      root, phase="<NN>", plan="<NN-MM>",
      archive=(sys.argv[1] or None)))
  PY
  ```

  - 以返回的 `derivation`（`<NN-MM>-PHYSICS-BRIEF.md` / LOG / BLIND / AUDIT）与 `candidates` 为输入；brief 必须恰一条，零条/多条 → `blocked`（不猜）；`source=archived` 时不再读 `work/derivation/`。
  - 入口校验：归档路径必须在 `PhysGo/archived/` 下，包目录名匹配 canonical plan key（`<NN-MM>` 或 `<NN-MM>-<slug>`）。`ValueError` / `source` 不符 → `blocked`，不改读包外或 `work/` 旧路径。
  - `audit` 写回同一 plan；evidence 至少含归档后的 AUDIT，候选/LOG/BLIND 路径全部用归档后最终位置。
- `audit` 缺 brief 或候选 → `blocked`，不用对话内容代填；`blind` 缺问题/锚/约定（brief 或 phase PLAN）→ `blocked`，但 blind 不要求候选且禁止读取候选。
- `proof` 需要 `claim_id`、`claim_text` 与在位推导稿；缺失就一次一问补齐，不编造 claim。

## 共同写边界

- 只写本模式的 BLIND/AUDIT/proof 文件与最终 assessment；brief、LOG、候选、docs 一律只读。
- 不代改公式、不重写候选、不把证明缺口降级成排版/风格建议。
- 不写 acceptance、不 promote、不把 result 标 `--verified`。
- 每条判断附证据指针（文件 + 行号/式号）；找不到的工件如实写 `missing`，不得把"没查到"写成"不存在"。
- 审查开始与结束各做一次源快照（同一算法）；两次不一致 → `source_drift: true`，不得写最终 `pass`，重跑或标 stale。
- 同源复核声明在所有模式必填：`same_source`、`blind_spot`、`source_hash`。

## `--mode blind`：独立盲推

必须 **fresh context**。当前会话若已见候选、brief 承重选择、路线、LOG、AUDIT 或前序对话，禁止就地运行；由编排方派发新的 reviewer 子代理（或新会话）承载，且简报只内联投影文本，不给 brief/LOG/候选路径。

投影白名单（只给这些）：问题（要解释/预测什么）；目标（终点/成功判据）；已知锚（基准值/极限/适用范围，来自 brief §5）；约定（单位制、归一化、符号定义、边界条件与外部约束，来自 brief §4）。

投影黑名单（明确不给）：brief §3 的承重选择、"去掉会怎样"与取舍理由；§7 的预注册分支、证伪条件与预期；§8 的推导路线、块顺序、检查点；候选 TeX、LOG、AUDIT、既有 BLIND、前序对话与任何"作者押的注"。

写入 `<phase_work_dir>/derivation/<NN-MM>-BLIND.md`：

```markdown
---
artifact: "blind-derivation"
plan: "<NN-MM>"
mode: "blind"
projection_hash: "<sha256>"
projection_scope: "problem,target,anchors,conventions"
withheld: "load_bearing_choices,preregistered_branches,route,candidate,prior_dialogue"
context_fresh: true
candidate_visible: false
prior_dialogue_visible: false
same_source: true   # 按实际填 true/false
blind_spot: "<同模型共性盲点>"
source_hash: "<sha256>"
---
## 投影（原文）
## 独立物理路线
## 关键结果与推导骨架
## 检查（极限/已知锚/量级）
## 无法从投影确定的内容
## 声明与 hash
```

- `projection_hash = sha256(utf8(投影全文))`；投影全文按发送给盲推者的逐字文本计算，换行统一为 `\n`。记录算法与 hash。
- 正文只写独立结果与检查，不写"与候选相比如何"（盲推者没见过候选）。
- 若发现投影泄漏（见过候选/路线/前序）→ 标 `invalid: true`，该 BLIND 不得作为 audit 的独立性证据；换 fresh context 重跑。
- blind 不是 verdict；它只提供独立重推证据，供 audit 比较第一处分叉。

## `--mode audit`（默认）：先物理，后数学

输入：候选稿 + LOG + BLIND（若有）+ brief + phase PLAN + 约定/基准；有 BLIND 时把候选/LOG 的每一步与其独立路线对照。BLIND 缺失时继续，但在 AUDIT 记 `blind: missing`，独立性项按 `undetermined` 处理；whiteboard 项仍须独立做，不得声称"已独立复现"。

### 1. 物理审计（11 项，先做）

1. 真实出发点与机制是否成立。
2. 承重选择是否真的承重（去掉会怎样）。
3. 尺度/regime/近似动机是否物理。
4. 已知极限/基准是否复现。
5. 竞争解释是否被排除。
6. 可观测含义/interpretation 是否超出数学。
7. 证伪条件/预注册分支是否被检验。
8. 微例子能否手算。
9. 记号/归一化是否混用。
10. 证据边界：结果到底建立了什么，没建立什么。
11. whiteboard test：不用公式能否 5 分钟讲清；讲不清 → `physically_incomplete`。

### 2. 逐步骤核对
| step | 候选中的主张（文件:行/式） | 物理预期 | agree / diverges / undetermined | 证据 |
|---|---|---|---|---|

- `agree`：该步由所述依据推出，且通过物理/量纲/极限核对。
- `diverges`：与依据、物理预期或已知锚矛盾；记录最早的分叉。
- `undetermined`：证据缺失或检查未做；不得算作 agree。
- **第一处分叉**：最早的 `diverges`。其后的 `agree` 只算"条件成立时成立"，不能证明整条链。

### 3. 数学审计（后做，作为证据）
- 逐式量纲表（候选中的每个方程一行，不只关键公式）：

| 式号 | 左端量纲 | 右端量纲 | 加减项同类 | 指数/对数无量纲 | 积分/导数量纲 | 结论 | 证据 |
|---|---|---|---|---|---|---|---|

- 每个关键公式至少一个极限/特例：

| 关键公式 | 极限/特例 | 预期 | 实际 | 结论（通过/缺口/未核验） | 证据 |
|---|---|---|---|---|---|

- 另查：系数、符号、恒等式适用条件、边界条件、展开阶、抵消比。未核验的公式标"量纲通过/极限未核验"，该标注阻止 `physically_sound`。
- 数学审计不能推翻物理结论，也不能用"代数自洽"替代机制审计。

### 4. 四态 verdict
| verdict | 含义 |
|---|---|
| `physically_sound` | 机制/尺度/极限/解释站得住；数学证据支持 |
| `physically_incomplete` | 数学可能对，但机制/解释/竞争解释缺失 |
| `physically_wrong` | 机制或物理图像错误，即使代数自洽 |
| `math_only` | 推导是数学练习，没有回答物理问题 |

AUDIT 报告章节：结论；物理审计 11 项；逐步骤核对；数学审计（量纲表/极限表）；第一处分叉；同源复核与源漂移；证据边界；**What this review did not check**。最后一项必须具体列出未审范围（数据拟合、文献内容、代码实现、手稿表述等），不得留空或写"无"。

## `--mode proof`：phase 场景定理红队

只做 phase 推导场景，**不声称支持审稿包/`rounds/` 场景**。输入 `claim_id`、`claim_text` 与在位推导稿（候选或已 promote 的 docs TeX）；输出必须是 loader 相对路径拼 `project_root` 后的绝对路径：

```bash
PROJECT_ROOT=$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys;print(json.load(sys.stdin)["project_root"])')
WORK_REL=$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys;print(json.load(sys.stdin)["phase_work_dir"])')
OUT_ABS="$PROJECT_ROOT/$WORK_REL/reviews/proof-redteam-$(date +%F).md"
ART_ABS="$PROJECT_ROOT/$WORK_REL/candidates/derivation-<slug>.tex"   # 已 promote 时改用 "$PROJECT_ROOT/<phase_docs_dir>/derivation-<slug>.tex"
physgo proof-redteam skeleton --claim-id "<ID>" --claim-text "<TEXT>" \
  --status gaps_found --output "$OUT_ABS" --write
```

skeleton 后按实际审计填四段（示例；不得只写 `- todo`）：

```markdown
## 库存（inventory）
- 定义 D1、引理 L1；来源 L1-L3
## 覆盖核对（coverage）
- L4-L12：逐行核对代数步骤、量词域与边界条件
## 对抗性探测（probes）
- 反例试验：零耦合/强耦合极限均无反例；L8 展开阶一致
## 理由（rationale）
- 结论由 L9-L12 推出；关键条件（收敛域）在 L11 核对
## 证明段定位（proof locator）
- locator: <proof artifact>:<start>-<end>
```

规则（fail-closed）：
- skeleton 的 `--status` 只允许 `gaps_found|human_needed`；**禁止 `passed`**。填 body 的声明/库存/覆盖核对/对抗性探测/理由四段，**每段至少一条实质内容**（不能只留 `- todo`/空子弹/`n/a`）；`声明` 段保留 skeleton 写入的 `claim_id` 与 `claim_text`。
- 证明段定位：在 `## 证明段定位（proof locator）` 段写 `locator: <proof artifact 路径>:<start>[-<end>]`，行段必须落在 `--proof-artifact-path` 指向的**同一文件**内且非空。`.tex` 证据**必须**显式 locator（缺失 → finalize 拒绝）；其他证据省略时 finalize 绑定整份证据（文本按行段、二进制按字节）。显式 locator 错指另一证明/越界 → finalize 拒绝。
- `claim_id` 与 `claim_text` 在 finalize 时是**固定标识**：必须与 skeleton 一致；修订 claim（改字、改 ID）→ 重新 skeleton、重新红队，不得沿用旧审计。finalize 会落 `claim_sha256`、`proof_locator`、`proof_segment_sha256`；validate 重新核对，claim/定位段事后被改 → 旧 `passed` 失效。
- 只有 verdict 确实为 `passed` 时才可 `finalize`；且 `--proof-artifact-path` 必须在位（绝对路径），finalize 会计算 sha256。证据变化后再次 finalize 必须同时修订审计正文（表示重审过），否则 finalize 拒绝并提示 re-run the red-team audit。
- `physgo proof-redteam validate "$OUT_ABS"` 失败 → exit 1；不得报完成。输出分 `structure`（结构校验：frontmatter/正文哈希/证据与 claim 绑定/段定位）与 `conclusion`（审查结论：passed 要求四段实质内容、无未核对占位、claim 声明一致）；`valid = structure.valid && conclusion.valid`。`gaps_found`/`human_needed` 是合法非通过结论，不要求四段实质内容，但仍需 structure 通过。
- `OUT_ABS` 已存在时 skeleton 默认拒绝；`--force` 只在用户确认重审并保留旧记录后使用，不得静默覆盖已 `passed` 的审计。
- `claim_text` 缺失/歧义 → 问用户补齐；不得自行改写定理。

```bash
# 填完 body 且证据确实支持 passed 时：
physgo proof-redteam finalize "$OUT_ABS" --claim-id "<ID>" --claim-text "<TEXT>" \
  --proof-artifact-path "$ART_ABS"
physgo proof-redteam validate "$OUT_ABS" || { echo "BLOCKED: proof-redteam validate failed"; exit 1; }
```

## 最终 assessment（review 唯一写口）

仅 `audit` 写 plan 的最终 assessment；`blind` 与单独 `proof` 不写 assessment（proof verdict 作为证据交给 audit）。

四态 verdict → 引擎三态：

| verdict | assessment.status | criteria.status |
|---|---|---|
| `physically_sound` | `pass` | `pass` |
| `physically_incomplete` | `inconclusive` | `inconclusive` |
| `math_only` | `inconclusive` | `inconclusive` |
| `physically_wrong` | `fail` | `fail` |

- `evidence` 非空，至少含 AUDIT；有 BLIND 或 proof 证据时一并列入（含 validate 结果）。
- 必须显式写 `provisional=False` + `reviewed_by="phy-derivation-review"`，否则 `close_plan` 会以 `unreviewed_assessment` 拒绝。
- phase PLAN 可解析且声明 criterion id 时，写逐 criterion `criteria`（`{"criterion_id","status","evidence"}`）；某 criterion 无证据 → 该 criterion `inconclusive`，整体不得 `pass`。PLAN 不可解析 → 省略 `criteria` 并在 AUDIT 说明，不编造 id。
- 不写 acceptance；只有 `pass` 可进入 `close_plan`，且由 `/phy:save-work` 收口。完成后报告模式、verdict、assessment 状态、证据路径、validate 结果、第一处分叉、未检查范围与源漂移；不要把"review 写完"说成"推导已接受"。

写口与字段规则见 `docs/work-kit/assessment-write.md`（canonical 块；criteria 覆盖、provisional/reviewed_by 约束、拒写处理）。本 skill 的调用参数：`status` 由 verdict 映射（上表）、`evidence` 至少含 AUDIT（有 BLIND/proof 证据一并列入）、`provisional=False` + `reviewed_by="phy-derivation-review"`；phase PLAN 声明 `C*` 时逐 criterion 写入。若 plan 同时有代码与推导专项工件（混合 plan），每个 criterion 必须另带 `reviewed_by`（推导 criterion 用 `phy-derivation-review`，代码 criterion 用 `phy-code-review`，不得伪造）；汇总 `reviewed_by` 须与至少一个 criterion 一致。写口按专项工件类型绑定 reviewer（`reviewer_plan_mismatch`），错误类型会被拒写。

## 同源复核与源漂移

AUDIT/BLIND 必须记录：
```yaml
same_source: true   # 按实际填 true/false
blind_spot: "<同模型共性盲点；盲推挡住什么、挡不住什么>"
source_hash: "<sha256>"
source_drift: false
```

- `same_source=true` 表示 reviewer 与作者同模型/同源；fresh context 不改变同源性。盲推挡得住锚定与路线锁定，挡不住共同模型的系统性盲点。
- `source_hash = sha256(concat(sorted("<相对路径>\t<文件sha256>")))`，文件集 = 本次实际审阅的 brief、LOG、候选、BLIND 与 proof 证据，审查前后各算一次；源变化 → `source_drift=true`，不得写 `pass`，标 stale 并请用户决定重跑，旧 assessment 不得 promote。

## 回放/自检判据（双向可失败）

- **pbxy 回放**：必须 `physically_wrong`，且 AUDIT 指到具体因子/归一化/精确-近似混用条目；只给 `incomplete` 不算过。
- **clean control**：必须 `physically_sound`，不是"只要不是 wrong"；always-incomplete 的 reviewer 在此失败。
- **seeded**：每个 fixture 有 expected verdict + 必须命中的 evidence 指针；always-sound 的 reviewer 在 seeded 上失败。
- 每个确定性断言必须能在结论为假时失败；禁止恒真式。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 推导审查/执行强制条款（防线2）

- 推导链每步必须标注依据：所用定义/定理/恒等式编号，或近似名称 + 成立条件 + 失效边界；无依据的步骤视为缺口，不得通过。
- "看起来对"不等于对：每条推导必须独立复核；涉证明走 `phy-derivation-review --mode proof` 的 proof-redteam 契约；用户催促、篇幅压力、前序结果已用均不得豁免。
- 符号/丢项检查清单逐项打勾：符号一致性、系数、指数、正负号、上下标、丢项/漏项、积分限与求和限、量纲、未写明的成立条件、极限/特例核验记录；任何一项未核对不得判 pass，未核验项在验证记录与 assessment 中如实标注。
- 写口纪律：assessment evidence 非空才可写；不写 acceptance；execute 只能写 provisional 且不得写 pass；未经用户拍板不得输出"已验证/完成"结论。
- 批准门：brief 的 `status/approved_by/approved_at/approval_quote/approval_scope` 任一缺失或非法，execute 不得启动且不写产物；主代理只代记批准，不代批。

## > Next Up

- verdict 非 `physically_sound`：回 `/phy:derivation-execute` 修订候选；承重选择/路线问题回 `/phy:derivation-plan` 重新批准
- verdict `physically_sound` 且 assessment 为最终 `pass`：`/phy:verify-work` 独立核对；对本专项 plan 它只交回新发现，不覆盖本 skill 的最终 assessment（写口锁 `assessment_finality_locked`），需修则回本 skill 重审；核对无异议后由 `/phy:save-work` 拍板收口
- 需要独立重推证据：`/phy:derivation-review <phase 号|NN-MM> --mode blind`（fresh context）
- 定理/证明需要红队：`/phy:derivation-review <phase 号|NN-MM> --mode proof`
- 审查中需要用户裁决或补充证据：`continue_dialogue`；项目状态兜底：`phy:suggest-next`
