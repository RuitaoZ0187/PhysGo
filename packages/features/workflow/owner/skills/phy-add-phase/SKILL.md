---
name: phy-add-phase
description: Add or insert a research phase with typed metadata — delegates to physgo phase add/insert (docs/+work/ skeleton plus .physgo-phase.json type write). Use when the main chain needs a new phase; plan-phase and reset-phase own planning and deletion.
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
- ask_user
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
```

<objective>
添加 / 紧急插入 phase：先经对话确认 phase 类型（`--type` 必填，可加 `--subtype` 混型），再委托 `physgo phase add / insert` 创建目录骨架（`docs/` + `work/`，不写 PHASE.md）并写入 `.physgo-phase.json` 类型元数据（标准模式同步 ROADMAP 条目，自由模式平铺编号），随后经 `physgo state` 记录决策与最近活动，最后引导 `/phy:plan-phase`。本 skill 不写 PLAN、不做删除/修订。
</objective>

## 定位

- 主链下游：`/phy:new-project` 之后、`/phy:plan-phase` 之前；机器判定 `add_phase`（项目无 phase）的入口。
- 模式分流（载荷 `mode`）：标准模式 = ROADMAP.md 驱动（引擎加条目；roadmap 缺失属损坏态，报错退出）；自由模式 = 平铺 phase 列表（无 ROADMAP，`roadmap_exists=false` 属正常）。
- **类型必填（0.8）**：新 phase 必须带类型——引擎 `phase add/insert` 的 `--type` 为必填（缺参 fail-closed 拒绝，不创建任何文件）；主类型 ∈ {`literature`（文献调研）/ `derivation`（公式推导）/ `computation`（数据代码）/ `general`（显式选择的通用类型，覆盖写作/诠释等不成型任务）}；`--subtype` 可重复传入（去重、按固定枚举序规范化、不得等于主类型），表示混合类型附加要求（如 derivation 主 + computation 副）。类型由用户拍板，**不得猜测或自动推断**；旧 phase 缺类型用 `physgo phase set-type` 补录（见 reset-phase / health），不经本 skill。
- 典型映射（引导用户选题材时参考）：formalism 类推导 → derivation；数值验证类 → computation；写作 / 诠释类 → general；文献调研 → literature。
- 十进制插入（`insert`）：中途发现的紧急工作插到既有整数 phase 之后（72.1、72.2…），保留规划顺序、不重编号；已完成 phase 的修订替代走 `/phy:reset-phase` 的 reopen 链，不建十进制副本。

## 对齐确认（进入实现前，非批准门）

- 先分类并明说讨论档：`quick`（2–5 句方案）/`standard`（短设计+决策记录）/`deep`（分节设计+决策记录）；拿不准取重档，不降档。
- 一次只问一个关键问题，给 2–4 个真实选项 + 推荐；最多 3 轮调整，超过则总结分歧请用户拍板。
- **硬批准门**：用户明确同意前，不写正式产物、不实现、不移动文件；沉默/默认/自主模式都不算同意。
- 执行前必须落批准字段：`status: approved`、`approved_by: user`、`approved_at`、`approval_quote`、`approval_scope`；`quick` 也必须落 3–5 行 minimal 文件。
- 讨论记录默认 `status: draft`，不要求批准字段；需要记录时落 `<phase_work_dir>/discussions/DISCUSSION-YYYY-MM-DD.md`（有活动 phase）或用户指定路径。
- 没有 workflow 认领的开放设计 → 转 `phy-brain-storm`；本 skill 只处理自己认领的流程。

## 流程

1. **解析参数**：首个参数为整数 = 十进制插入语义（`phy:add-phase 72 <描述>` → after=72）；否则 = 追加到末尾。描述缺失 → usage 错误退出。
   ```
   Usage: phy:add-phase <description>            # 追加
          phy:add-phase <after> <description>    # 在 phase <after> 之后插入
   ```
2. **类型确认（对话，不可跳过）**：呈现四类语义与示例，请用户指定 `--type`；用户提出多类要求时确认主类型 + `--subtype` 组合。未获类型拍板不得执行引擎命令。
3. **载荷获取**（项目根或其子目录内运行）：
   ```bash
   PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
   PAYLOAD=$("$PHYSGO_BIN" load project) || { echo "ERROR: physgo load project failed"; exit 1; }
   ```
   取 `mode` / `roadmap_exists` / `phases`。`mode=standard` 且 `roadmap_exists=false` → 报错（标准模式缺 ROADMAP 属损坏态，建议 `/phy:health`）退出；`mode=free` 时无 ROADMAP 正常。插入语义另取：
   ```bash
   PAYLOAD_AFTER=$("$PHYSGO_BIN" load phase-op "$after") || { echo "ERROR: physgo load phase-op $after failed"; exit 1; }
   ```
   取 `phase_found` / `phase_dir` / `phase_number` / `phase_name`（`phase_found=false` → 报错并列出载荷 `phases`）。
4. **执行（全委托引擎，不手工 mkdir / 不手工改 ROADMAP / 不直编 state.json）**：
   ```bash
   # 追加
   RESULT=$("$PHYSGO_BIN" phase add "<描述>" --type <T> [--subtype <S>]...)
   # 插入（标准与自由模式同命令；引擎计算十进制号/平铺编号并处理 ROADMAP 条目）
   RESULT=$("$PHYSGO_BIN" phase insert "<after>" "<描述>" --type <T> [--subtype <S>]...)
   ```
   失败（exit≠0，输出含 error）→ 如实报告后退出，不继续。
5. **产物校验（引擎漂移 fail loud）**：解析结果 `phase_number` / `padded` / `name` / `slug` / `directory` / `roadmap_updated`，然后：
   ```bash
   N=$(printf '%s' "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin)['phase_number'])")
   DIR=$(printf '%s' "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin)['directory'])")
   ls -d "${DIR}/docs" "${DIR}/work" >/dev/null || { echo "ERROR: phase skeleton incomplete (docs/work missing): ${DIR}"; exit 1; }
   test -f "${DIR}/.physgo-phase.json" || { echo "ERROR: .physgo-phase.json missing: ${DIR}"; exit 1; }
   ```
   读 `${DIR}/.physgo-phase.json` 核对 `primary_type` 与用户拍板一致（schema_version=1；不一致 = 引擎漂移，报错）。
6. **state 记录**（经 physgo 命令保持 STATE.md + state.json 同步，不直接编辑 STATE.md）：
   ```bash
   "$PHYSGO_BIN" state add-decision --phase "${N}" --summary "Added Phase ${N}: <描述>" --rationale "Extends the project with a new typed phase"
   "$PHYSGO_BIN" state update "Last Activity" "$(date +%Y-%m-%d)"
   ```
   插入语义的 summary 写明 "Inserted Phase ${N} after Phase ${after}: <描述>"。
7. **完成呈现**（结尾指向下一步）：phase 头（N + 类型 + 目录）→ 骨架说明（docs/ + work/ + .physgo-phase.json；PLAN 未生成）→ ROADMAP 更新状态（标准模式）→ Next Up。

## 纪律

- `--type` 必填：未获用户类型拍板不执行引擎命令；不做类型猜测/推断。
- 全程委托 `physgo phase add/insert`：不手工创建目录、不手工改 ROADMAP、不直接编辑 state.json / STATE.md。
- 只建骨架：不写 PHASE.md / 0X-PLAN.md（规划 = `/phy:plan-phase <N>`）；docs 语义不变（正式交付经候选 → promote，见 save-work）。
- 插入不重编号既有 phase；十进制插入后提示检查后续整数 phase 依赖是否仍成立。
- 失败（引擎 error / 骨架缺失 / 元数据不一致）必须如实报告，不得继续或报完成。
- commit 由用户决定（本 skill 不做 git 提交）。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 规划新 phase：`/phy:plan-phase <N>`（产出 0X-PLAN.md；规划不归本 skill）
- 十进制插入后：核对被插入位置之后的整数 phase 依赖是否仍成立（可用 `/phy:show-phase` 复查）
- phase 删除/修订（含旧 phase 缺类型补录）：走 `/phy:reset-phase` reopen 链，不经本 skill
- 一段工作收口：`/phy:save-work`（决策与最近活动已记录）；项目状态兜底：`phy:suggest-next`
