---
name: phy-save-work
description: Sole save point and main-chain closeout — patch state/STATE.md, append CONTEXT.md, and via a human-gated block record content-review attestation and close plans through close_plan/finalize_review_and_close (durable close WAL + append-only close_history), execute promote and controlled archive via Part6 physgo archive (read-only preview then user approval; no direct archive move), and clear session.dirty (expected_revision CAS). Use after a work stretch; divergence repair belongs to sync-state.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: true
allowed_tools:
- file_read
- file_write
- file_edit
- shell
- search_files
- find_files
- ask_user
requires:
  files:
  - PhysGo/state.json
  - PhysGo/STATE.md
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: allowed
    required_file_patterns:
    - PhysGo/state.json
    - PhysGo/STATE.md
```

<objective>
保存当前研究状态并增量更新累积式项目上下文（PhysGo/CONTEXT.md），经人工门完成本段工作的收口：state patch（position 最新焦点）+ CONTEXT 增量 + 完成判定（promote 移动先行 → assessment 重验 → phy-content-review 语义审查 attestation 绑定 close payload → close_plan 单一收口入口）+ promote 审核动作 + session.dirty 收口清除，让下个会话经 /phy:resume-work 从"工作历史 + 最新焦点 + 已拍板状态"完整恢复（主链收口点）。归档不混入 close WAL，经 Part6 受控 `physgo archive` 独立事务（plan → 用户确认 → apply）。
</objective>

<context>
$ARGUMENTS（可选：本段工作描述）+ 当前项目 PhysGo/state.json、PhysGo/STATE.md、PhysGo/CONTEXT.md，本轮涉及 phase 的 0X-PLAN.md（完成标准）与 phase 目录 `.physgo-status.json`（assessment/acceptance/session.dirty，经 status_ops 读取）。
</context>

## 定位（主链唯一收口）

- 会话闭环：**新会话 → /phy:resume-work 恢复（先 CONTEXT 历史再 position 最新焦点；会话起点置 session.dirty）→ 对话执行（类型模板纪律）→ /phy:save-work 收口 → 下个会话继续**。一段工作完成、上下文过长、即将切换会话，或每完成一步想同步时均可调用。
- save-work = **唯一保存入口 + acceptance 唯一写口（经 close_plan）+ content_review attestation 唯一写口 + promote 审核动作 + session.dirty 收口清除**（读 phase 目录 `.physgo-status.json`）。所有判定/写口动作都是 **AI 建议 → 用户拍板 → 执行**，未经确认不执行任何移动、删除、正式文件创建与 acceptance/attestation 写入。
- 关键性质：**不存在全量覆盖**——state 是 patch、CONTEXT 是 append/更新；只有"提升/promote"是 close 内移动（且经人工确认）；归档经 Part6 独立事务不混 close WAL。"未保存工作" = `.physgo-status.json` 的 `session.dirty` 显式判定，**不扫 work/、不比 mtime**。
- 相邻分工：/phy:sync-state 修 STATE.md↔state.json 分叉（Step 6 validate 报 diverged 时调用）；/phy:verify-work 等审查类 skill 只写 assessment（附证据的暂定评估），**不写 acceptance**；语义审查 /phy:content-review 产出 findings 与修正（只读消费第一层确定性检查）；**close 前必须 /phy:content-review 语义审查并落 phy-content-review attestation（绑定 close payload），attestation 由本 skill 经用户确认后写入**；轻量门 attestation（save-work-first-layer）仅用于不执行 close 的普通保存；拍板归本 skill 收口。
- **归档/边界（Part6/Part1 A4）**：自然语言归档经 Part6 受控 `physgo archive ...`（plan → 用户批准 → apply 独立事务，**不混 close WAL**）；不自动归档/不自动摘要；不调用旧归档移动写口（已冻结只读），不直接改归档树/旧 archived/legacy/removed 路径；保留 promote/close 内提升/SUMMARY；讨论登记与 raw 双入口按 D46/Part1 A4（`context_ops.append_discussion_entry`/`supersede_discussion_entry` + `write_authorized_discussion_raw`）；不直写 close 四文件/SERVERS.md/OVERLEAF.md 旧路径（写口均经 canonical 原语）。
- 命令面与载荷规范：`docs/design/engine-interface.md`（physgo 仓库内）。

环境变量（全文沿用）：

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
```

### run-plan 交付报告与 DEFICIENCIES

- `work/run/<NN-MM>/RUN-REPORT.md` 是**交付验收**报告（逐 C* + 证据 + 未决），不是项目 acceptance，也不是 assessment。save-work 可以读它来形成建议，但仍必须按本 skill 的 4a/4b 重验 assessment 与证据；不得把 `delivery.status=awaiting_acceptance` 当成用户拍板。
- `PhysGo/DEFICIENCIES.md` 只作为**未决索引**引用：建议块里列出仍为 `open` 的条目及其影响；关闭条件见 `docs/design/v1.0.0-addendum-1.md` §5.3。save-work 不代判、不静默关闭。
- 只有本 skill 经用户确认后写 acceptance/close_plan；run-plan 不写 acceptance。

## 流程（6 步）

### Step 1：收集本轮工作要点 + 读状态面

以用户描述（$ARGUMENTS）为主，参考 `"$PHYSGO_BIN" state get` 现状（position.last_activity_desc / intermediate_results / decisions / open_questions / pending_todos）、PhysGo/CONTEXT.md 最近条目，以及本轮涉及 phase 的 `.physgo-status.json`。整理出：

- 本轮**实际工作**的 phase/plan（可能跨多个；position 最新焦点写这个值，不锚定计划）与每块工作：做了什么（1-3 句）+ 关键结论/数字 + 证据路径
- 成果（result add 候选）、关键决策（add-decision 候选）、新约定（convention set）、todos / open_questions 变化
- 每个涉及 phase 的现状：`session.dirty`（未保存工作标记）、各 plan 的 assessment（status/source/evidence/updated_at、stale？）与 acceptance（accepted_by_user/accepted_at、stale？）
- 是否有 plan 逼近/满足 0X-PLAN.md 完成标准（决定 Step 4 的建议项），是否有 work/candidates/ 候选稿与 work/reviews/ 审查报告进入本会话视野（promote 评估输入；本 skill 只处理**本会话内被明确提及/产生的候选**，不扫 work/）

- **质量复盘（仅在有返工信号时，不铺开）**：出现下列任一信号 → 做 5 问复盘，产出候选 deficiency（默认 `candidate`，**不自动写**）：
  - 用户说“重做/不对/不到位/没做对/这步不对”；
  - 同一 plan 的 assessment/review 连续 ≥2 次 `fail|inconclusive`；
  - 同一 `C*` 连续 ≥2 次 `fail`；
  - 本会话发生 reopen/reset，原因是返工/方向错。

  5 问：① 哪一步没达到预期？② 期望 vs 实际？③ 证据在哪？④ 归因初判（默认 `unknown`）？⑤ 要升级 PhysGo 的哪一面（`dispatch/roles/skill/preset/tool/model/env`）？
  候选条目**先展示、经用户确认**，再在 Step 3b 用 `physgo deficiency add` 追加；不自动写、不替用户改归因。

读取 `.physgo-status.json`（status_ops 直调，读口不抛错；缺失视同空状态骨架）：

```bash
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo import status_ops as so
root = pc.find_project_root(".") or Path.cwd()
# 对本轮涉及的每个 phase 读取 plans 的 assessment/acceptance + session
st = so.read_phase_status(root, phase="04")
print(st["plans"].get("04-01"))
print(st["session"])
PY
```

### Step 2：更新 state（patch，非覆盖）

```bash
ts=$("$PHYSGO_BIN" timestamp full)   # Last Activity 时间戳
# 最新焦点：position 写本轮实际工作的 phase/plan（跨多 phase 写最主要/最后一个焦点；跳跃历史由 CONTEXT.md 时间线还原，不由指针承担）
"$PHYSGO_BIN" state patch "Current Phase" "04" "Current Plan" "04-03" "Status" "Researching" "Last Activity" "$ts" "Last Activity Description" "本段工作一句话摘要"
```

- phase 号用补零格式（"04"，与 `"$PHYSGO_BIN" phase list` 输出一致）；phase 变更时补 patch `"Current Phase Name" "<名称>"`；phase 内 plan 数量变化时同步 `"Total Plans in Phase" "<N>"`。
- Status 只取合法值：Not started / Planning / Researching / Ready to execute / Executing / Paused / Phase complete — ready for verification / Verifying / Verified / Complete / Blocked / Ready to plan / Milestone complete。保存点不强制改 Paused，按当前研究阶段如实写。

成果/决策/约定/todos（本段实际发生才写；全部是增量，不覆盖历史）：

```bash
"$PHYSGO_BIN" result add --id <result_id> --description "……" [--equation <latex>] [--units <u>] [--validity <v>] [--phase <NN>] [--verified]   # 新增 intermediate_results（自动镜像 STATE.md）
"$PHYSGO_BIN" state add-decision --phase <NN> --summary "……" --rationale "……"   # 方法/方向取舍等关键决策
"$PHYSGO_BIN" convention set <key> <value>                                       # 新约定确立
"$PHYSGO_BIN" contract validate <file> && "$PHYSGO_BIN" state set-project-contract <file>   # contract 修订时（先校验后写）
"$PHYSGO_BIN" state patch "open_questions" '["问题1","问题2"]'                   # 整体替换 open_questions（写前 "$PHYSGO_BIN" state get 核对现值；自动镜像 STATE.md）
"$PHYSGO_BIN" state patch "pending_todos" '["todo 1","todo 2"]'                 # 整体替换 pending_todos（同上；等价显式命令：state set-open-questions / set-pending-todos）
```

会话续接（continuation.handoff 只写 state.json，STATE.md 不镜像）：

```bash
"$PHYSGO_BIN" state record-session --stopped-at "Saved at $ts: <一句话>" --resume-file "PhysGo/CONTEXT.md"
```

resume_file 固定指向累积式 `PhysGo/CONTEXT.md`（恢复端先读 CONTEXT 工作历史再看 position 最新焦点）。

### Step 3：增量更新 CONTEXT.md（累积，永不覆盖）

CONTEXT 无 CLI 命令：skill 直读直写。**先读 `PhysGo/CONTEXT.md` 现状再写**。可复制模板：

```bash
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo.context_ops import append_context_entry, update_context_overview
root = pc.find_project_root(".") or Path.cwd()
# 每个本轮涉及的 phase/plan 区块追加一条（entry 不含日期前缀，引擎自动加 "- <日期>："）。
# entry = 干了什么（1-3 句）+ 关键结论/数字 + 证据路径；本段新增 result 时末尾附 "result: <id>"。
print(append_context_entry(root, phase="04", plan="04-03",
      entry="<本段工作 1-3 句>；关键结论/数字：<…>；证据：<路径>；result: <id>"))
# 总览 = 整个区体替换（3-5 行：当前焦点 + 上次活动 + 一句话项目现状 + 未完成主线），勿丢失未完成主线。
print(update_context_overview(root, text="当前焦点：Phase <NN> / plan <NN-MM>；上次活动：<ts>\n<一句话项目现状>\n未完成主线：<……>"))
PY
```

写入规则：

- 一个对话 focus 一个内容 → 对应 plan 区块追加一条；跨多个 phase/plan → 分别 append 各区块（**不做**"一对话一条目"的强制结构）。
- phase 节 / plan 小节不存在 → 引擎自动按数字序创建；plan 小节带"完成→已提升"标注时仍可定位追加（reopen 场景）。
- 本轮确认失败/废弃的工作 → **先不写**：进 Step 4 建议清单，用户确认后再 `add_error_entry`（一句话 + 归档包路径）。

### Step 3b：追加本轮确认的 deficiencies（append-only）

- 仅处理 Step 1 复盘/用户明确确认的候选；未确认、未拍板的条目不写。
- 逐条调用（不批量）：

```bash
"$PHYSGO_BIN" deficiency add --cwd <项目根> \
  --symptom "<症状>" --expected "<期望>" --actual "<实际>" \
  --evidence "<路径#行号 / 命令输出摘要 / session id>" \
  [--phase <NN> --plan <NN-MM>] [--impact "<影响>"] [--code <CODE>] \
  [--surface <dispatch|roles|skill|preset|tool|model|env>] [--repro "<复现>"] \
  --status candidate --source save-work --attribution unknown
```

- 用户当场确认“这是真问题”可 `--status open`；归因仍保持 `unknown`，由后续 reviewer/反事实重放改。
- 不批量、不改旧条目、不静默关闭、不把 `DEFICIENCIES.md` 当状态；resume 仍不读。

### Step 4：收口判定 → 单一收口入口 close_plan（人工门；close 前强制 phy-content-review）

判定依据 = `0X-PLAN.md` 完成标准 + `.physgo-status.json` 的 assessment/acceptance（AI 的附证据暂定评估 ≠ 拍板；**只有用户拍板才构成 acceptance**）。正常收口顺序（promote 移动先于审查）：
**promote 移动 → assessment 重验 → phy-content-review → close_plan**——promote 移动先完成，assessment/attestation/SUMMARY 全部引用最终稳定路径；归档经 Part6 独立事务（不混 close WAL）；close 后不存在手工改写 accepted SUMMARY 的正常路径。流程：

1. 读本轮涉及 phase 的 `0X-PLAN.md`（phase 目录根），对照完成标准逐条核对本轮证据（与 assessment 的 status/source/evidence 交叉印证；assessment 可作建议依据，不代行拍板）。
2. 对每个可拍板/可 promote 的 plan/候选输出**【收口建议】**块（格式见"审核划分与建议块"节；多 plan 完成时合并为一个块），含四类项：
   - **acceptance 拍板项**：AI 判定满足完成标准 → 建议收口；证据不足/有缺口 → 如实列出并建议暂缓（不写）；已有旧 acceptance 被新 assessment 置 stale 或 `stale:true` → 不再构成有效拍板，提示重新验证/拍板。**收口不变量（引擎强制）**：收口只接受当前可解析 PLAN 的声明 plan（`missing_plan` 拒写）且需非 stale pass assessment + 非空 evidence（`missing_assessment` 拒写）；证据不足/未满足 criterion → 不写 acceptance、只如实列缺口并暂缓（fail-closed）；强制拍板 override 新写语义已移除（返回 `override_removed`），历史 `acceptance.override` 仅只读兼容，不得作为新收口路径。
   - **promote 项**（docs 候选，规范 05）：候选稿 + 审查记录齐备（无审查记录不得建议 promote，fail-closed）→ 建议 promote；审查结论 fail/inconclusive → **不得建议 promote**，给出二选一：留 work/candidates/ 继续修订 / 交 Part6 `physgo archive` 独立归档（不在 close 内移动）。
   - **提升 + SUMMARY 小节项**：plan 拍板完成后的提升（CONTEXT 条目移入 0X-CONTEXT.md + 项目级指针压缩）与 SUMMARY 小节由 **close_plan** 在单一收口入口内完成（无需分步直调 promote_plan / write_plan_summary_section）。
   - **归档建议项（Part6 独立事务，不在 close 内移动）**：执行草稿/过时报告/失败尝试的归档需求另行交 Part6 `physgo archive`（plan → 用户确认 → apply）；close 不混归档 WAL、不自动归档/摘要。
3. 用户拍板：整块确认或逐项否决（"第 2 项不做"）。**未经确认不执行任何 acceptance 写入、提升、promote/移动、删除、新文件创建。**
4. 确认后逐项执行（每步检查引擎返回值，`{"written": false, "error": …}` → 按 error 修正，不吞错）：

   **4a. promote 移动先行（人工确认后先执行）**：见下方"promote 审核动作"；备份 → promote 移动**全部完成**后，才进入 4b。移动完成前不写 assessment/attestation。归档动作不在 close 内执行（Part6 独立事务）。

   **4b. assessment 重验（最终稳定路径，按 plan 归属分派）**：移动后必须以**promote 后/Part6 独立归档后的最终位置**重写 assessment（evidence/criteria 全用最终路径）；旧 assessment 已随路径变化 stale。写者按 plan 归属区分：
   - **普通 plan**（无专项工件、无 `provisional`/`reviewed_by`）：由 `/phy:verify-work` 以最终稳定位置重写 assessment。
   - **专项 plan**（`work/code/<NN-MM>[-<slug>]/CODE-PLAN.md`、`work/derivation/<NN-MM>-PHYSICS-BRIEF.md`，或经 Part6 独立归档后 `PhysGo/archived/<NN-MM>[-<slug>]/` 内的对应工件）：`/phy:verify-work` 只写独立验证报告（`work/reviews/<NN>-VERIFY-DRAFT.md`）并交回专项审查，**不写/不覆盖** assessment；由 `phy-code-review` / `phy-derivation-review` 更新最终 assessment（显式 `provisional + reviewed_by`）。写口以 `assessment_finality_locked` 拒绝通用核验的旧式写入，不要重试。

   **4b 归档交接（必须显式给路径，不得只写"用归档后位置"；仅当已按 Part6 独立 archive 事务归档时）**：promote 移动或 Part6 独立归档完成后，从实际落盘位置确定以下变量，并随交回简报传给专项审查：
   ```bash
   ARCHIVE_DIR="PhysGo/archived/<NN-MM>-<slug>/"
   # 代码族（以包内实际布局为准；整包移入时可能多一层目录）
   CODE_PLAN="$ARCHIVE_DIR/CODE-PLAN.md"
   # 同包 CODE-LOG.md / CODE-REVIEW.md 一并列出实际路径
   # 推导族
   BRIEF="$ARCHIVE_DIR/<NN-MM>-PHYSICS-BRIEF.md"
   # 同包 LOG/BLIND/AUDIT 与 candidates/derivation-*.tex 一并列出实际路径
   ```
   交回示例（`--archive` 接受归档包根或关键工件路径；简报里同时写明 phase / canonical plan key）：
   - `/phy:code-review <NN> --code --archive "$ARCHIVE_DIR"`（或 `--archive "$CODE_PLAN"`）
   - `/phy:derivation-review <NN> --mode audit --archive "$ARCHIVE_DIR"`（或 `--archive "$BRIEF"`）
   专项审查入口校验路径必须在 `PhysGo/archived/` 下且包名匹配 canonical plan key；校验失败 → blocked，不要改传 work/ 旧路径。审查写回**同一 plan**，evidence/criteria/SUMMARY 全部引用经 Part6 独立归档后的最终路径（不在 close 内移动归档树）。

   `_criteria_coverage_unmet` 与 evidence 验证都以磁盘实际路径为准——路径未同步 → close_plan 拒写（criteria_unmet / evidence_missing）。

   **4c. phy-content-review attestation（close 前强制，绑定 close payload 与冻结快照）**。讨论要点在 phase 根 `<NN>-DISCUSSION.md` 走 `context_ops` DISCUSSION owner（`append_discussion_entry`/`supersede_discussion_entry`），项目 CONTEXT 一行 `(phase,DISC-ID)` 指针；DISCUSSION 不是证据/批准，不写 state/status/close 文件。close 级 attestation 必须由 `/phy:content-review` 全量语义审查产出并经用户确认：`record_content_review(status="pass" 或 "pass_with_exemptions", reviewer="phy-content-review", summary_title=<与 close 一致>, summary_md=<最终 SUMMARY 正文>, entry=<最终 CONTEXT 条目>, scope=canonical_review_scope(root, phase, plan), findings/exemptions=<逐项覆盖>)`。attestation 绑定 close payload（plan 小节 + evidence + **summary_title** + **summary_md** + **entry** + **scope 文件内容**——scope = 语义审查实际读取范围：PhysGo/PROJECT.md、state.json、STATE.md、CONTEXT.md、phase PLAN 与存在的 phase CONTEXT/SUMMARY/ROADMAP/OVERLEAF/SERVERS，**scope 必须非空且逐项存在可读**）；任一字符/字节变化 → close_plan 报 `content_review_stale`。**save-work-first-layer 仅用于不执行 close 的普通保存**（health + load 首层无 findings → `record_content_review(status="pass", reviewer="save-work-first-layer")`，不带 summary_title/summary_md/scope）；其 attestation 不得用于 close（close 报 `content_review_lightweight`）。fail/inconclusive/blocked 永不 close；强制拍板 reason 新写语义已移除（close_plan 返回 `override_removed`）；证据/审查未通过时停止并交用户补充审查，不伪装通过。close 级 attestation 绑定冻结快照：先 `physgo content-review snapshot --phase ... --plan ... --payload ...` 生成确定性快照，再 `record_content_review(..., snapshot_id=<snapshot_id>)`；旧 attestation 缺快照字段/旧 close_payload 返回 `content_review_coverage_required`。

   **4d. 单一收口入口 close_plan**。逐 plan：

   ```bash
   PYTHONPATH="$SRC" python3 - <<'PY'
   from pathlib import Path
   from physgo import project_context as pc
   from physgo import status_ops as so
   root = pc.find_project_root(".") or Path.cwd()
   # 4c close 级 attestation（/phy:content-review 语义审查、用户确认后）：
   # summary_title/summary_md/entry 必须与下方 close_plan 逐字一致；scope =
   # canonical_review_scope（语义审查实际读取范围，绑定 close payload）
   summary_title = "<plan 名称> — 完成"
   summary_md = "- 结果：<…>\n- 证据：<最终路径>\n- 验证：<…>\n- 限制/未决：<…>"
   entry = "完成：<plan 结论>（人工确认）"
   print(so.record_content_review(root, phase="04", plan="04-01",
         status="pass", reviewer="phy-content-review",
         summary_title=summary_title, summary_md=summary_md, entry=entry,
         scope=so.canonical_review_scope(root, phase="04", plan="04-01")))
   # 有 findings：status="pass_with_exemptions"，findings=[{finding_id,check,detail}]，
   # exemptions=[{finding_id,reason}] 必须逐项一一覆盖。
   # 4d 单一收口入口（SUMMARY(+hash) + 提升 promotion + acceptance 一事务完成，
   #    durable close WAL 全程护航；summary_md 必须含 结果/证据/验证/限制或未决 四类）
   print(so.close_plan(root, phase="04", plan="04-01",
         summary_title=summary_title,
         summary_md=summary_md,
         entry=entry,
         evidence_paths=["PhysGo/archived/04-02-…/…"]))
   # 引擎返回 {"written": false, "error_code": …} → 按 error_code 修正（不吞错）：
   #   content_review_required / content_review_stale / content_review_lightweight /
   #   content_review_coverage_required / review_snapshot_stale → 重跑快照 + 4c；
   #   content_review_not_passed / content_review_exemptions_uncovered → 修
   #   findings/exemptions 或停止补充审查；
   #   override_removed → 强制拍板新写已移除，只能走正常审查/证据重验；
   #   evidence_legacy_requires_recheck / evidence_stale → 先重验并重写 assessment；
   #   E_WAL_PENDING / E_HISTORY_PROTECTED → 先 physgo phase recover --apply 精确恢复/停报；
   PY
   ```

   - close_plan（兼容 wrapper）→ `finalize_review_and_close` 内部顺序：CAS/legacy/evidence/coverage/旧标题 preflight（含 attestation/快照门与 `wal_guard.assert_no_pending_wal`）→ durable close WAL → SUMMARY(+hash，读回校验标题/hash/正文一致) → 提升 promotion → acceptance 与 `close_history[]` 提交 → 收缴 WAL → 快照标 `consumed`；失败按 WAL 精确恢复，重试幂等不重复 entry/close_id。**正常收口路径只允许 finalize_review_and_close/close_plan 一个引擎级入口**；`transact` 为受限内核（受保护字段差异 → `protected_field_violation`），`apply_acceptance` 仅内部/迁移 API，不得作为正常路径分步直调。
   - 崩溃恢复：close 中途崩溃 → `PhysGo/.physgo-close-wal-<stamp>.json` 残留、health 报 blocker（invalid）；`"$PHYSGO_BIN" phase recover`（dry-run 确认残留）→ `--apply` 精确回滚四文件后重试收口。
   - phase 定稿：phase 全部声明 plan 均已收口、用户确认 phase 收口 → `apply_phase_acceptance(root, phase="04", accepted=True)`（phase 级拍板；前置 = 全部声明 plan 有效 acceptance + 内容闭环 + 声明集/status/SUMMARY/promotion 双向集合相等）。
   - reopen：已提升 plan 重新开工 → 走 Step 3 追加条目；再次收口前重跑 4a-4c（旧 attestation 已随 PLAN/证据变化 stale）。

**4a 参考实现：promote 审核动作**（docs 候选晋升；**同名先备份再替换**，顺序不可颠倒；在 4c/4d 之前执行）：

```bash
# 备份位 = <phase_work_dir>/backup/<时间戳>/（保留相对文件名；时间戳形如 2026-09-02T22-00-00）
ts=$(date +%Y-%m-%dT%H-%M-%S)
WORKDIR="PhysGo/phases/04-<slug>/work"
# 1) docs 已存在同名 → 先备份再替换（每个将被替换的文件都备份）
mkdir -p "$WORKDIR/backup/$ts/"
[ -f "$WORKDIR/../docs/literature-survey.tex" ] && mv "$WORKDIR/../docs/literature-survey.tex" "$WORKDIR/backup/$ts/"
# 2) promote：mv 候选 → docs/（同名，不重命名；pdf 编译产物同移）
mv "$WORKDIR/candidates/literature-survey.tex" "$WORKDIR/candidates/literature-survey.bib" "$WORKDIR/../docs/"
# 3) 4b 按 plan 归属以移动后位置重验 assessment；4c attestation 与 SUMMARY 直接引用最终路径（无 close 后改写）
```

- promote 前置：候选 + 审查记录（work/reviews/）齐备且用户拍板；review 失败 → 候选留 work/candidates/ 修订，或出 Part6 `physgo archive` 建议（独立事务，不在 close 执行），**不得 promote**。
- accepted docs 后续修改一律回 `work/candidates/` 出新候选再 promote，**不直接编辑 docs**（推翻性修改仍需人工门）。
- promote（或经 Part6 独立归档）后的证据路径即为最终路径：4b 的 assessment 与 4c 的 attestation/SUMMARY 全部直接引用稳定位置；归档不在 close 内执行（Part6 独立事务，不混 close WAL）；close 后不得手工改写 accepted SUMMARY（无此正常路径）。

**归档（Part6 独立事务；不在 close 内混合）**：

- 自然语言归档（执行草稿/过时报告/失败尝试/候选修订版）经 Part6 受控 `physgo archive ...`：plan → 用户确认 → apply 独立事务；**不混 close WAL**；不自动归档/不自动摘要；旧归档移动写口已冻结（只读预览，返回 `E_ARCHIVE_MOVER_FROZEN`，零移动/零删/零写），本 skill 不调用旧写口、不直接改归档树/旧 archived/legacy/removed 路径。
- 归档对象边界：只归档文档/工作记录；数值数据/脚本在外工作目录（如 `~/<project-work>/`），由 LOGIC-MEMORY.md 管理，**不进 PhysGo/archived/**。
- 归档后 context 补一句话 + 路径（`add_error_entry` 或 Step 3 普通条目），evidence 路径以 Part6 `moved[].dest` 为最终路径；不手工改写已归档树。
- 失败路径：plan 被判定废弃/方向错误 → 工作条目移入"错误尝试索引"（`add_error_entry`：一句话 + 归档包路径）；正式区块是否需要移除属用户确认块内动作，不借本 skill 自动删。

### Step 5：更新 SERVERS.md / OVERLEAF.md（涉及时才动；canonical D37 自动安全写）

- **SERVERS.md**：本会话涉及服务器动作（上传/提交/完成/取消/启停决策）时，从会话上下文提取并经用户确认的实测/决策变化，形成建议 diff；更新**只经 canonical D37 共享原语** `section_ops.preview_change`/`apply_change`（`physgo server update-md --section topology|recent-compute|change-summary --from <file|->` 同源）与 `wal_guard.assert_no_pending_wal(root, allow_archive_tx=None)` 自动安全写落盘；日志 `PhysGo/.physgo-tmp/write-log.jsonl`、备份 `PhysGo/.physgo-tmp/backups/<opid>/...`。受管节 `topology`/`recent-compute`/`change-summary`；手写节 `notes-risks`/`todo`/`archive-index`/`other-projects` 与未知节逐字保留；旧标题别名 `服务器拓扑`/`最近项目状态` 只读兼容；缺新节仅 append；不整文件覆盖/不手工重写；解析失败/冲突/失败停报；不写非 canonical 运行态根、不建第二写模块/日志。
- **OVERLEAF.md**：本会话涉及 Overleaf 动作（`bind`/`unbind`/`login`/`status`/`list`/`pull`/`push` 预览+`--confirm-preview`；旧写同步契约已移除/拒绝）时，从会话提取实际结果；`OVERLEAF.md` 非 living 文档，更新**只经 canonical `section_ops.preview_change`/`apply_change`**（+ `wal_guard.assert_no_pending_wal`）；未知/手写节逐字保留、缺节仅 append、20 行最近同步窗口溢出 append-only 到归档 managed marker（`<!-- physgo:overleaf-archive:start/end -->`；不丢旧行）；不整文件重写/不手工编辑；结构失败停报；保留 pending WAL/崩溃 journal 行为（`E_OVERLEAF_WAL_PENDING` / `E_OVERLEAF_RECOVERY_REQUIRED`）；同步动作本身由 `physgo overleaf` 记录，此处补人工备注/待办。
- **旧 server 入口**：旧 `server record`/旧 approval 写入口已只读拒绝 `E_SERVER_B_LITE_READONLY`（迁移到 `physgo server plan/approve/run`）；旧 `server check`/`server status` 只读保留但 `executable=false`/`execution_allowed=false`/`redeemable=false`，旧审批/旧记录永不兑换新许可；旧手写/未知段与 3 个未入账目录不补录不删除。
- **只记录会话中实际发生并经用户确认的动作**；状态数字以实测或用户确认为准，不凭印象填写。本会话未涉及 → 跳过本步。

### Step 6：收口（clear_dirty + validate）+ 输出保存摘要

收口清除（本轮涉及且 dirty 的 phase；与 last_saved_revision+1 同事务）：

```bash
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo import status_ops as so
root = pc.find_project_root(".") or Path.cwd()
st = so.read_phase_status(root, phase="04")
if st["session"].get("dirty"):
    print(so.clear_dirty(root, phase="04", expected_revision=<锁内读取的 session.revision>))   # {"written": true, "dirty": false, "blockers": [], "last_saved_revision": N}
PY
"$PHYSGO_BIN" state validate && ls -l PhysGo/CONTEXT.md   # 结构/分叉检测 + CONTEXT 增量已写
```

- 收口纪律：**未写 acceptance 判定 / 未执行的拍板项不算收口完成**——只对用户确认过的项执行。**dirty 语义**：`dirty` 只表示"本轮 state/CONTEXT 尚未可靠持久化"——state patch + CONTEXT 增量 + validate 通过即收 dirty；未拍板/暂缓/否决由 `awaiting_acceptance`/todo 表达，不占 dirty。收口调用 `clear_dirty(root, phase, *, expected_revision=<锁内读取的 session.revision>)`（必填 kw-only CAS；陈旧 `revision_conflict`，损坏/经营 blocker/pending WAL 保持 dirty 并返回 `E_WAL_PENDING`/`blocker_present`；legacy/历史只 report-only 不阻断）。
- validate 输出 `valid` / `diverged` / `issues`：diverged=true（STATE.md↔state.json 分叉）或 valid=false → 先 /phy:sync-state 修复再输出。
- 摘要列出：state 已更新项（position 最新焦点、成果/决策/todos）；CONTEXT.md 增量条目清单（phase/plan → 条目）；收口执行结果（attestation 轻量门 / close_plan 收口 / promote）或【收口建议】待确认项；归档需求仅列 Part6 独立 `physgo archive` 建议（不在 close 执行）；**兜底提醒**（对照本轮上下文 + Step 1 读得的 status，不扫 work/、不比 mtime）：
  - "N 个 plan 已完成未归档"——对照 CONTEXT.md 中"完成→已提升"指针与 `ls PhysGo/archived/` 已有包，缺包则列出（N>0 时给出对应 Part6 归档建议，不自动移动）；
  - "存在待拍板项"——awaiting_acceptance 的 plan（assessment 在、无有效 acceptance）与 stale 后待重新拍板的 acceptance；
  - 会话起点 dirty 的 phase 收口情况。
  - **本轮 deficiency**：新增 N 条（D-…）或“无记录”；并给 `open` 未处理条数（只作未决索引，不代判、不静默关闭）。
  - **焦点提示**：收口 phase ≠ `position.current_phase`（如跳跃工作后收口 01 而焦点在 03）→ 输出提示行"焦点仍在 <N>；进度/suggest-next 的 notices 已列出本 phase 待办，收口后建议同步焦点（save-work 收口会更新焦点）"。
- 项目在 git 仓库且按现状惯例做原子提交时：`"$PHYSGO_BIN" git commit "save-work: <一句话>" --files <实际变更文件清单>`（收窄清单；沿用现状纪律）。无此惯例的项目跳过。

## 审核划分与建议块纪律

审核划分（本 skill 所有写操作对照此表）：

| 操作 | 审核要求 |
|---|---|
| acceptance / phase_acceptance 写入（`.physgo-status.json`，经 close_plan / apply_phase_acceptance） | ✅ 审核（AI 建议 → 用户拍板后经 status_ops 写） |
| content_review attestation 写入（record_content_review） | ✅ 审核（close 前 = phy-content-review 语义审查经用户确认后写，绑定 close payload；save-work-first-layer 仅普通保存） |
| promote 移动 / 提升（close_plan 事务内） | ✅ 审核（save-work 拍板） |
| Part6 归档（work/ → archived/；不在 close 执行） | 🚫 非本 skill/close 写口：交 Part6 受控 `physgo archive` 独立事务（plan → 用户确认 → apply），不混 close WAL；旧 mover 冻结仅只读 |
| 删除文件 | ✅ 审核（且只在用户明确要求时） |
| docs 直接编辑（任何内容修改，含追加小节） | 🚫 禁止——一律回 work/candidates/ 出新候选再 promote |
| 新文件创建：正式目录（PhysGo/ 根 + phase 根）不新增游离 md；新 md → `docs/` 或 `work/`，或先建议（内容+位置）后创建 | ✅ 审核（白名单制） |
| CONTEXT append / state patch / STATE.md 镜像 | ❌ 免审核（常规记录） |
| SUMMARY 小节写入（close_plan 收口事务内） | ❌ 免审核（用户已拍板收口） |
| 0X-PLAN.md 修订（活文档）/ work/ 内任意操作 / git 原子提交 | ❌ 免审核（work/ 为临时区；git 沿用现状纪律） |

执行纪律：

- **procedural 边界（诚实声明）**：本 skill 的写口/审核门/共享原语（`status_ops`/`section_ops`/`wal_guard` 等）只在 AI 经受管入口时约束，**不是硬门/OS 级隔离、不防恶意 AI**；AI 有本机 shell/文件权限可直接绕过，同 uid 可伪造批准/日志/证据；不声称已拦截直接文件编辑或手工脚本（示例 等手工脚本不属门对象）；写入/备份/日志仍经 canonical 原语，未验证/边界项标 procedural。
1. **建议先行**：所有需审核操作，AI 必须先输出建议块（操作清单 + 理由 + 依据：PLAN 完成标准条目 / assessment evidence / 审查记录路径），用户审核后才执行；未经审核不得写 acceptance、不得移动/删除/创建正式文件。
2. 建议块格式（acceptance/promote/提升 与 Part6 归档建议合并为一个块，避免频繁打断；归档仅出建议交 Part6 独立事务，不在 close 执行）：

   ```markdown
   【收口建议】
   - plan 04-02 完成判定（依据 04-PLAN.md 完成标准；verify-work assessment=pass，证据 work/reviews/…）：
     收口：promote 移动先行 → assessment 重验（最终路径）→ phy-content-review attestation（绑定 close payload）→ close_plan → 用户确认；归档需求另列 Part6 `physgo archive`（不混 close WAL）
   - 候选 work/candidates/literature-survey.{tex,bib}（审查 pass，报告 work/reviews/…）：
     promote：同名先备份 → docs/（先行）；4b/4c 直接引用 docs/ 最终路径
   - plan 04-01 证据不足：建议 acceptance 暂缓（不写），缺口：<……>
   ```

3. 审核粒度：**整块确认 + 可逐项否决**（"第 2 项不做"）。

双区结构原则（文档区 ↔ 工作区分界）：

- 文档区 `PhysGo/` 只存**引用路径**（PLAN 工作路径、CONTEXT 条目、SUMMARY 证据），不存放、不复制工作区文件本体（避免双份失同步）。
- 工作区（外部工作目录）的代码/数据/运行产物/LOGIC-MEMORY.md 留在原地，由 phy-logic-memory 纪律管理。
- 数值数据/脚本不进 `PhysGo/archived/`。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 完成报告强制条款（防线3）

- state validate 失败（valid=false 或 diverged=true 未修复）或 PhysGo/CONTEXT.md 增量未写盘时，禁止输出"保存完成"；先修复，修复不成功必须报 physgo_return.status=failed 并给出原始报错。
- acceptance 写入 / promote / 提升 / 删除 / 新文件创建未获用户确认即执行，或确认后执行但引擎返回 `{"written": false, "error": …}` 未处理的，不得报告 completed，必须显式说明；归档不在 close 执行，若交 Part6 须按 Part6 plan → 用户确认 → apply 独立确认。
- 不得跳过 Step 2（state patch）/ Step 3（CONTEXT 增量）/ Step 6（收口 + validate）声称保存成功；跳过任一步必须显式标 blocked 并说明。
- 本 skill 只写 acceptance（save-work 唯一写口）；assessment 由审查类 skill 写，save-work 不代写。
- physgo_return.status 用词：state 与 CONTEXT 均写盘、validate 通过、收口项（acceptance/promote/提升）均执行或已由用户明确暂缓，才可 completed；归档由 Part6 独立事务确认后另计，不属于本 close 收口项；部分写盘用 checkpoint，受阻用 blocked。

## > Next Up

- 若留有【收口建议】待确认项：待用户拍板后按 Step 4 模板执行（promote 移动先行 → assessment 重验 → 快照 + phy-content-review attestation 绑定 close payload → finalize_review_and_close/close_plan → clear_dirty(expected_revision)；归档需求另行交 Part6 受控 `physgo archive` 独立事务，不在 close 执行、不混 close WAL）。close 崩溃残留 → `physgo phase recover`（dry-run）→ `--apply` 精确恢复后重试。
- 下个会话：`/phy:resume-work`（读 `PhysGo/CONTEXT.md` + position 最新焦点）。
- 继续本会话工作：直接对话继续（当前 plan 未完成项），随后再次保存。
- 备选：`phy:suggest-next` 获取项目化下一步建议。
