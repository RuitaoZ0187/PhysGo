---
name: phy-derivation-plan
description: Use when a derivation needs its physics question, starting point, conventions, or route settled before algebra; produce an approved <NN-MM>-PHYSICS-BRIEF.md with load-bearing choices, preregistered branches, and blind-projection boundaries, and write no formal algebra or candidates. Excludes phase planning and open brainstorming.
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
Produce one user-approved `PHYSICS-BRIEF.md` for a derivation plan (`NN-MM`) before any algebra. The brief fixes the physics question, the real starting point, load-bearing choices, conventions, expected anchors, competing explanations, preregistered branches, the block-level route, and what must be withheld from a blind reviewer. It is execution detail for one plan, not a second phase PLAN.
</objective>

## 载荷与前置条件

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PAYLOAD=$("$PHYSGO_BIN" load derivation-plan "${ARGUMENTS:-}") || { echo "ERROR: physgo load derivation-plan failed"; exit 1; }
```

从载荷读取：`phase_found`、`phase_dir`、`padded_phase`、`phase_type`、`phase_subtypes`、`type_status`、`phase_docs_dir`、`phase_work_dir`、`plans_declared`、`plan_parsed`、`position`、`project_contract`、`convention_lock`、`phase_status`、`bindings`。

门（fail-closed）：
- `phase_found=false` 或 `phase_work_dir`/`phase_docs_dir` 为空 → 停下报错；不得推断 phase 路径或默认落点。
- `type_status != "ok"` → 报告类型缺失/损坏，经用户确认后路由 `physgo phase set-type <N> --type derivation [--subtype ...]`；不猜测类型、不写 brief。
- 类型适用按 [规范 03 §4.1](../../docs/specs/03-mixed-type-merge-rules.md)：`phase_type == "derivation"` **或** `"derivation" in phase_subtypes`（两者地位相同）。主类型决定正式交付形态；副类型只追加要求/证据，不改变 `docs/` 交付名。否则停下，路由 `/phy:plan-phase` 或用户；本 skill 不改 phase 类型。
- 副类型的合并要求（依赖/完成标准/证据并集）按规范 03 §4/§6 执行；本 skill 只补 derivation 能力的检查与证据，不裁剪主类型要求。
- plan key 必须归一为 canonical `NN-MM`（顶层补零、plan 两位）：用户显式参数 > `position.current_plan`（且已在 PLAN 声明）> 一次一问获取。key 不在 `plan_parsed` 的声明集内 → 停下，路由 `/phy:plan-phase`。传给 loader 的只是 phase 查询，`NN-MM` 仅作 plan key。
- 目标 brief 已存在 → 进入修订模式。先展示当前 `status`/`approval_scope` 与拟改内容；改动 scope 时旧批准失效。

## 输入与输出

- **输入**：目标/观测；文献与 notes（真实出发点、符号、基准）；phase PLAN 的 `NN-MM`、scope、验收标准；已知基准与适用范围；必要数据（只作对照，不当结论）；CONVENTIONS 约定锁；用户对物理图像/路线的确认。
- **输出**：唯一文件 `<phase_work_dir>/derivation/<NN-MM>-PHYSICS-BRIEF.md`；frontmatter 含五个批准字段；`quick` 为正文 3–5 行 minimal brief，`standard/deep` 为完整章节。
- **不输出**：正式代数、推导结果、`candidates/derivation-*.tex`、assessment、acceptance、SUMMARY/state 写入。`<phase_work_dir>` / `<phase_docs_dir>` 只取 loader 返回值，禁止写死。

## 档位（执行档）

- `quick`：单一目标、可逆、<30 分钟、无新约定。仍必须写 3–5 行 minimal brief 文件（含批准字段）；对话内批准不算 brief。
- `standard`：多块推导、新增符号/约定对照、或需与已知锚交叉核对。写完整 brief。
- `deep`：新机制、面向发表、不可逆数值断言或跨会话工作。完整 brief + 明确独立复核/盲推计划。

起草前在回复中说出档位。拿不准取重档；中途发现隐藏复杂度 → 停下说明并升档，不静默降档。

## 对齐确认（一次一问，最多 3 轮；非批准门）

1. 先读：phase PLAN、contract anchors、约定锁、文献 notes、既有 brief；能推断的不问。
2. 每次只问**一个**关键问题，给 2–4 个可执行选项 + 取舍 + 一条推荐；允许"暂不决定"并记入开放问题。
3. 最多 **3 轮**调整。仍未收敛 → 总结分歧、给推荐、请用户拍板；不得进入 execute。
4. 沉默、默认、自主模式或"你看着办"都不算同意；批准只认用户明确 yes。
5. 讨论至少覆盖：现象/问题与非目标；真实出发点 vs 事后叙事；承重选择；符号/约定对照；预期行为与已知锚；竞争解释；预注册分支与证伪；分块路线与物理检查点；最可能错在哪里。
6. 决定随讨论写入 brief；未决项进"开放问题"，不得用看似合理的猜测补齐。

## 批准门（硬门）

brief frontmatter 任何状态下都包含五个批准字段：

```yaml
---
brief_version: 1
plan: <NN-MM>
mode: quick | standard | deep
status: draft | approved
approved_by: ""            # approved 时只能是 user
approved_at: ""            # approved 时 ISO 8601，带时区
approval_quote: ""         # 用户明确同意时的原话，逐字或最小摘录
approval_scope: ""         # 批准的是哪一版/哪些块
---
```

规则：
- 只有用户明确同意才可写 `status: approved`；`approved_by` 必须恰为 `user`。
- **主代理只代记不代批**：主代理可以逐字记录用户的批准，不能自己给出批准；子代理不能批准。禁止先写 `approved` 再补问。
- 先展示 draft（或 diff），再请求批准；用户明确同意后才填 `approved_at` / `approval_quote` / `approval_scope`，并回读验证；quote/scope 用单行引号标量，含引号时转义。
- 批准的 scope/块发生变化 → 旧批准失效，重新确认；不得把新增内容夹带进旧 quote。
- `quick` 不免批准：正文 3–5 行的 minimal brief 必须落文件并含同样五个字段。只留在对话或 LOG 的"批准"无效——LOG 由 execute 创建，execute 启动前会因缺少 approved brief 而 blocked。
- 用户未拍板 → 保持 `status: draft` 并停；不写 assessment，不开始推导。

## Brief 章节（standard/deep）

```markdown
# <NN-MM> PHYSICS BRIEF — <topic>
> plan: <NN-MM> | mode: <quick|standard|deep> | status: <draft|approved>

## 1. 现象与问题
要解释/预测什么、为什么值得做、可观测含义、边界与非目标。
## 2. 真实出发点
文献真正相信的起点是什么；哪些是事后叙事包装；标 working / inherited / inferred。
## 3. 承重选择
| choice | 类型（load-bearing/contributing/decoration/not established） | 依据 | 去掉会怎样 |
没有对照就写 not established，不得猜成 load-bearing。
## 4. 记号与约定对照
| 源 | 符号 | 含义/单位 | 约定 | 我们的符号 | 转换/冲突 |
保留文献原符号；不静默归一；冲突必须显式列出。
## 5. 预期行为与已知锚
| 预期/锚 | 来源 | 适用范围 | 用途（对照/极限/排除） |
## 6. 竞争解释
列出竞争机制/解释，以及当前路线为何更可信、什么证据会改变判断。
## 7. 预注册分支与证伪
| 分支 | 触发条件 | 预期 | 若成立说明 | 若不成立说明 |
执行前写定；不得在结果出来后改写为"本来预期"。
## 8. 推导路线与物理检查点
- 块 1：回答什么物理问题；检查点/微例子/极限/量级计划。
- 块 2：……
不写逐步数学清单；承重选择变化 → 停，回本 brief 并重新批准。

**盲推投影边界（blind projection boundary）**
- 可投影：§1 问题/目标、§4 约定与符号、§5 已知锚及适用范围、边界条件与外部约束。
- 不得投影：§3 承重选择及"去掉会怎样"、§7 预注册分支/证伪、§8 路线/顺序/检查点、候选稿、LOG、AUDIT、前序对话与任何承重取舍结论。
- 明确写出本 plan 的 `project_scope` 与 `withheld` 清单；review 的 blind 模式只按此投影。
## 9. 档位、风险与开放问题
档位理由；最可能错在哪里（符号/因子/拓扑/对称因子/测度/非交换极限/归一化/边界项）；开放问题；与 phase PLAN 的 CONFLICT（若有）。
```

`quick` 的 minimal brief（frontmatter 之后正文 3–5 行）：

```markdown
## 问题与目标
<一句话：回答什么物理问题，终点是什么>
## 路线与检查
<1–2 行：起点/关键选择/路线；至少一个已知锚或极限>
## 停止条件
<什么结果算 no-go，何时回用户>
```

## 与 phase PLAN 的关系

- phase PLAN 仍是 scope、交付与验收的权威；brief 固定执行层的物理内容。
- brief 需要改 scope/验收 → 在 §9 写 `CONFLICT: <与 PLAN 哪条冲突>` 并停；路由 `/phy:plan-phase` 或用户。禁止静默改 scope，禁止造第二份 PLAN。
- 产物叫 BRIEF。不要复述 phase 边界，不要写逐 plan 完成标准，不要把它写成执行清单。

## 写盘与回读

1. 仅在缺失时创建 `<phase_work_dir>/derivation/`。
2. 写 `<NN-MM>-PHYSICS-BRIEF.md.tmp`，再原子 `mv` 到正式名；不直接覆盖已批准的 brief。
3. 回读文件并验证：frontmatter 可解析；`plan` 等于 canonical `NN-MM`；`mode` 只有一个值；五个批准字段俱在；§3/§4/§5/§7/§8 非空；§8 同时列 `project_scope` 与 `withheld`。
4. 获得批准后在同一文件原地更新字段并回读；报告路径、档位、状态与批准字段。任一检查失败 → 保留 draft，报告失败项，不报完成。

## 写盘前自检

- 每个承重选择都有类型、依据、"去掉会怎样"；每个已知锚都有来源、适用范围、用途。
- 每个预注册分支可证伪，且写在执行之前；盲推投影明确列出可给与不得给的内容（承重选择/分支/路线/候选/前序对话全部扣留）。
- 没有正式代数、没有候选稿、没有 assessment。
- 当前状态对应的批准字段完整；approved 的 scope 明确；与 phase PLAN 的冲突已标 `CONFLICT`，没有静默解决。

## 禁止事项

- 不推导、不做代数变形到结果（不写正式代数）、不写 `candidates/derivation-*.tex`，也不把 brief 写成第二份 PLAN 或逐步骤执行清单。
- 不代用户批准、不从沉默推断同意、不让子代理批准。
- 不编造文献锚、符号、约定或数据；找不到就写 UNKNOWN/deferred 并问。
- 不写 loader 之外的路径；不碰 `state.json`、SUMMARY、docs。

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

- 用户批准 brief 后：`/phy:derivation-execute <phase 号|NN-MM>` 按块执行
- 需要独立盲推：`/phy:derivation-review <phase 号|NN-MM> --mode blind`（fresh context，只给投影）
- phase 范围/验收冲突：回 `/phy:plan-phase` 或用户裁决，不改写 brief 冒充一致
- 讨论未收敛或需用户补充约束：`continue_dialogue`；一段工作收口：`/phy:save-work`；项目状态兜底：`phy:suggest-next`
