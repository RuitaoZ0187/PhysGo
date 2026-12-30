---
name: phy-literature-write
description: 综述前端；literature phase 调研输入与综述结构，通用写作/审查委托 writing-kit + phy-tex-write，3-gate 审查交 phy-deep-review --mode survey；只出候选，不写 docs、不直接 promote。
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
- shell
- ask_user
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: allowed
```

## 定位

文献调研链路的**综述前端**（literature 型 phase 交付环节）：读宿主 phase 的 `0X-PLAN.md`、`PhysGo/reference/` 文献库与检索报告，产出有叙事主线的综述候选 TeX/PDF。

只做 survey 特有前端：调研输入 → 结构 → candidate → promote 建议；通用写作/审查不重复——读 `$KIT/discipline.md`（`KIT` 见下节），按 `/phy:tex-write` 流程（intake → brief → 确认门 → 分节写作 → 自审），3-gate 交 `/phy:deep-review --mode survey`。

不写 `docs/`、不直接 promote、不写 assessment/acceptance；通用语言/排版问题交 `/phy:tex-review`。

## 主会话与子代理分工

- **主会话**：保留大纲、写作/确认门与交付验收；brief 未获用户批准前不分节写作。
- **worker**：核对断言与 notes 的原文锚点，整理"无法验证清单"与文献缺口。
- **thinker**：承担复杂章节的论证组织与候选稿起草，交回候选与证据表。
- **reviewer / eyes / codex**：reviewer 做内容复核，eyes 仅做视觉核对，codex 仅作第二意见证据；均不写 assessment/acceptance。

## 共享纪律

```bash
KIT=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root'] + '/docs/writing-kit')")
```

读 `$KIT/discipline.md`；brief 用 `$KIT/brief-template.md`（`status: approved` 后才分节写作）；自审用 `$KIT/checklists.md`。语言、AI 味、LaTeX 排版与证据规则以 kit 为准，本 skill 不重复。

## 载荷与宿主 phase

综述写作发生在 literature 型 phase 内（综述收口 plan）。用已有 loader phase 视图定位，不自行拼接 `PhysGo/phases/<NN>-*/…`：

```bash
# $ARGUMENTS 空 → 先询问用户
PAYLOAD=$(physgo load literature-write "$ARGUMENTS") || { echo "ERROR: physgo load literature-write failed"; exit 1; }
```

从载荷读 `phase_found`、`phase_dir`、`phase_type`、`type_status`、`phase_docs_dir`、`phase_work_dir`、`has_plans`：
`phase_found=false` → 报错并列出载荷 `phases`；`type_status=missing` → 先 `physgo phase set-type <N> --type literature`；`phase_type != literature` → 拒绝；`has_plans=false` → 先 `/phy:plan-phase <N>` 建 PLAN。

## 输入

- `{phase_dir}/<NN>-PLAN.md`：`## 调研方向`、`## 调研目标`、`## 争议点与我们的不同`；
- `PhysGo/reference/index.md` + `<key>/notes.md`：文献库（`phy-reference-add` 入库）；
- `{phase_work_dir}/literature/search/`：本 phase 检索报告（`phy-literature-search` 产出）。

任一输入缺失 → 报告并请用户补齐，不凭空写。

## 对齐确认（进入实现前，非批准门）

- 先分类并明说讨论档：`quick`（2–5 句方案）/`standard`（短设计+决策记录）/`deep`（分节设计+决策记录）；拿不准取重档，不降档。
- 一次只问一个关键问题，给 2–4 个真实选项 + 推荐；最多 3 轮调整，超过则总结分歧请用户拍板。
- **硬批准门**：用户明确同意前，不写正式产物、不实现、不移动文件；沉默/默认/自主模式都不算同意。
- 执行前必须落批准字段：`status: approved`、`approved_by: user`、`approved_at`、`approval_quote`、`approval_scope`；`quick` 也必须落 3–5 行 minimal 文件。
- 讨论记录默认 `status: draft`，不要求批准字段；需要记录时落 `<phase_work_dir>/discussions/DISCUSSION-YYYY-MM-DD.md`（有活动 phase）或用户指定路径。
- 没有 workflow 认领的开放设计 → 转 `phy-brain-storm`；本 skill 只处理自己认领的流程。

## 流程

1. **读输入**：PLAN 的方向/关键词/时间窗/争议点；文献库 `index.md` 与 `notes.md`；检索报告。
2. **intake + brief + 确认门**：按 `/phy:tex-write` 通用流程写 brief（读者、一句话论点、证据表、术语表、大纲）；综述结构固定为 **问题背景 → 已有方法/结果 → 争议点 → 我们的位置/不同 → 开放问题**（对应 PLAN 的「争议点与我们的不同」）。大纲与论点经用户确认后才动笔。
3. **分节写作**：每节一个 job；证据从文献库取（`notes.md` 为入口、`main.tex`/`main.pdf` 为锚），明示与项目的关联，争议处给对立文献。
4. **生成候选**：`{phase_work_dir}/candidates/literature-survey.tex` + `literature-survey.bib`（统一候选位 `work/candidates/`）；bib key 从 `PhysGo/reference/index.md` 取，不新造；候选名与 docs 目标同名（promote = 移动不改名）。
5. **编译并汇报**（候选目录内；xelatex/bibtex 已装）：
   ```bash
   cd {phase_work_dir}/candidates
   xelatex -interaction=nonstopmode literature-survey.tex
   bibtex literature-survey
   xelatex -interaction=nonstopmode literature-survey.tex
   xelatex -interaction=nonstopmode literature-survey.tex
   ```
   要求 0 errors，残留 warning 逐条说明；产物 `literature-survey.{tex,bib,pdf}` 保持候选态。汇报候选位置、编译结果与无法追溯原文的断言清单，建议进入 3-gate 审查。

## 引用纪律

- 所有引用来自文献库，key 从 `PhysGo/reference/index.md` 取；未入库文献先走 `/phy:reference-add`。
- 有争议的解读标为观点并给出对立文献，不抹平（呼应 PLAN 的争议点字段）。

## 审查与 promote

- 审查 handoff：`/phy:deep-review --mode survey <候选路径>` 跑 3-gate；审查报告由它落 `{phase_work_dir}/reviews/`，assessment 也由它写；本 skill 不写 assessment/acceptance，也不复制 deep-review 判据。
- Gate 2 引文审计：全量委托 `/phy:citation-audit <候选路径>`；内容断言存疑再委托 `/phy:reference-review`。
- promote：用户接受后 `/phy:save-work` 收口【promote 建议】，拍板后移至 `{phase_docs_dir}/literature-survey.{tex,bib,pdf}`（同名先备份再替换）并补 SUMMARY 证据段。`docs/` 不直接编辑，修改回候选再 promote。

## 真实性强制条款（防线1）

- 凡无法从 index.md/notes.md 追溯到原文（main.tex/main.pdf）的引用，必须列入"无法验证清单"并在交付时报告；禁止静默删除或改写后照用。
- notes.md 是 AI 摘要，不是论文本身；综述中所有数值/结论断言必须最终锚到 main.tex/main.pdf 的节/式/表位置，只有 notes.md 转述而无原文位置的断言一律标"待原文核验"。

## > Next Up

- 审候选（3-gate）：`/phy:deep-review --mode survey {phase_work_dir}/candidates/literature-survey.tex`
- Gate 2 全量引文审计：`/phy:citation-audit {phase_work_dir}/candidates/literature-survey.tex`
- 补文献缺口：`/phy:reference-add <key>`，回本 skill 修订候选
- 审查通过、用户接受后收口：`/phy:save-work`
- 下一步路由：`physgo suggest-next`
