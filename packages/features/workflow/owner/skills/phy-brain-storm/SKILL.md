---
name: phy-brain-storm
description: Open-design discussion entry for ideas, directions, and option choices that no existing workflow owns. Runs a scaled quick/standard/deep discussion, writes DISCUSSION-YYYY-MM-DD.md (draft by default), and hands the decision to the matching plan skill. Does not implement, write code, create projects, or write PLANs.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: projectless
project_reentry_capable: false
allowed_tools:
- ask_user
- file_read
- file_write
- shell
- search_files
- find_files
- web_fetch
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-aware
    project_reentry_mode: disallowed
```

<objective>
把“还没有 workflow 认领”的想法、方向、方案选择做成一次有记录的开放设计讨论：先分类讨论档位，再一次一问收敛，产出决策记录（默认 draft），最后把决定交给对应 plan skill。讨论记录不是执行许可。
</objective>

## 边界（先判归属，不抢现有入口）

本 skill **只处理没有 workflow 认领的开放设计**。以下请求直接转对应 skill，不在本 skill 内实现：

| 请求形态 | 去处 |
|---|---|
| 规划 phase / 写 PLAN | `phy-plan-phase` |
| 写 tex / 手稿 / 报告 | `phy-tex-write` |
| 写综述 | `phy-literature-write` |
| 定代码契约 / 改代码 | `phy-code-plan` |
| 定推导路线 / 推导执行 | `phy-derivation-plan` / `phy-derivation-execute` |
| 项目生命周期 / 下一步 / 恢复现场 | `phy:suggest-next` / `phy:resume-work` |

硬规则：**不实现、不写代码、不建项目、不写 PLAN、不建 phase、不移动文件**。本 skill 的产物只有讨论记录与交接建议。

## Step 0 分类讨论档位（先说后做）

进入讨论前先判断并明说档位（用户可推翻；拿不准取重档，不降档）：

| 档位 | 特征 | 讨论形态 |
|---|---|---|
| `quick` | 单点选择、可逆、无接口变化 | 2–5 句方案 + 一次确认 |
| `standard` | 有明确边界的方案比较 | 对话内短设计 + 决策记录 |
| `deep` | 新方向/新子系统/接口变化/跨模块 | 分节设计 + 决策记录，再交 plan skill |

`quick` 不等于免批准：只是记录更短。档位是**讨论档**，不写进任何 brief/plan 的 `mode` 字段。

## Step 1 先读再问

- 先读用户点名的材料（现有 PLAN/SUMMARY、文献 notes、代码/手稿片段）；能推断的不问。
- 一次只问一个关键问题；给 2–4 个真实可执行的选项 + 取舍 + 推荐；允许“暂不决定”。
- 最多 3 轮调整；超过 → 总结分歧、给推荐、请用户拍板。
- 用户说“随便/你定” → 给一个默认 + 一句风险说明，再请确认；**不把沉默当同意**。

## Step 2 讨论框架（至少覆盖）

1. 问题：要解决什么、为什么现在做；
2. 非目标：明确不做什么；
3. 约束：文献/数据/接口/资源/时间；
4. 成功标准：什么算完成、什么算失败；
5. 选项：2–4 个，带证据/风险/成本；
6. 推荐：一个默认方案 + 理由；
7. 未决：deferred / 需要实验 / 需要用户拍板。

## Step 3 写讨论记录

确定落点（fail-closed，不猜路径）：

```bash
# 项目内且有活动 phase：优先 loader 受管 work 目录
if command -v physgo >/dev/null 2>&1; then
  PAYLOAD=$(physgo load project 2>/dev/null || true)
fi
# 从 PAYLOAD 取 phase_work_dir；为空 → 当前目录或用户指定路径
```

- 项目内且有活动 phase → 先用 `physgo load phase-op --compact`/项目 phase 视图解析活动 phase，再经 `context_ops` DISCUSSION owner 写 phase 根 `<NN>-DISCUSSION.md` 薄索引（`append_discussion_entry` 确定性 ID），raw 经 `write_authorized_discussion_raw` 写 `<phase_work_dir>/discussions/<date>[-suffix].md`，同日不覆盖；不得猜测/硬编码 phase_work_dir。
- **讨论 raw 与归档边界（Part6）**：讨论 raw 仍落 `work/discussions`（`<phase_work_dir>/discussions/`；经 `write_authorized_discussion_raw`），不由 Part6 自动迁移/重命名；phase 根 `<NN>-DISCUSSION.md` 薄索引/owner API 由 Part1 A4/Part7 S4 衔接；归档 phase 写讨论拒绝并提示 `E_PHASE_ARCHIVED`，不读/不写归档树（对齐 Part6 归档轻桩/N20）。
- 无 phase / 非项目 → 当前工作目录或用户指定路径；
- 同名文件已存在 → 追加序号（`-2`）或先读后合并，不覆盖用户记录。

模板：

```markdown
---
status: draft
date: YYYY-MM-DD
topic: <topic>
discussion_tier: quick | standard | deep
---

# DISCUSSION-YYYY-MM-DD — <topic>

## 问题 / 非目标
## 约束 / 成功标准
## 选项
| 选项 | 优点 | 代价/风险 | 证据 |
## 决定
- 选择：
- 理由：
- 放弃：
## Deferred / Open
## 下一步
- 交给哪个 skill / 哪个 plan：
```

- 默认 `status: draft`，**不要求** `approved_by/approved_at/approval_quote/approval_scope`。
- 只有把记录标成 `status: approved` 时，才必须写全四个批准字段；批准人只能是 `user`。
- 讨论记录不写入 `state.json`/`CONTEXT.md` 当已接受结论；需要收口时走 `phy-save-work`。

## Step 4 交接（讨论结束才算完成）

按决定选择唯一去处，并在记录“下一步”写明：

- 进入 phase 规划 → `phy-plan-phase`；
- 进入 tex 写作 → `phy-tex-write`；
- 进入代码契约 → `phy-code-plan`；
- 进入推导计划 → `phy-derivation-plan`；
- 继续讨论/暂不决定 → `continue_dialogue`。

**进入实现/交接前需要用户明确批准**（`human_gate`）；讨论记录本身不设写前批准门。用户批准的是意图/方案；批准后范围变化 → 重新确认，不夹带。

## 失败与停点

- 用户未回应 / 自主模式 → 停，报告 blocked；不假设同意、不先做后问。
- 讨论卡住 → 总结已定/未定/分歧点，给推荐，请用户拍板。
- 发现请求其实属于现有 workflow → 停，转对应 skill，不在本 skill 内继续实现。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 讨论真实性强制条款（防线2）

- 选项必须真实可执行：不设“假选项”凑数，不把已定方案包装成讨论。
- 证据与约束逐条可追溯；没有证据的断言标 `UNKNOWN` 或删除，不编造文献/数据/接口。
- 用户批准必须逐字或最小摘录记入 `approval_quote`；主代理只能代记，不能代批。
- 讨论记录默认 draft；未获批准不得据此开始实现、写 PLAN、改代码或移动文件。

## > Next Up

- 决定进入 phase 规划 → `/phy:plan-phase <N>`（phase 已存在时）或 `/phy:add-phase`
- 决定进入写作 → `/phy:tex-write`
- 决定进入代码契约 → `/phy:code-plan`
- 决定进入推导计划 → `/phy:derivation-plan`
- 暂不决定 / 需要更多讨论 → `continue_dialogue`
- 项目内后续动作不确定 → `/phy:suggest-next`
