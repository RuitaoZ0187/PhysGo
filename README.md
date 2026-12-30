# PhysGo

**PhysGo — Your personal physics agent.**

[English](README.en.md) · 面向物理研究的终端 AI 工作环境（TUI harness） · Linux x86_64 / WSL2 · [npm](https://www.npmjs.com/package/physgo)

PhysGo 把研究记录、计算脚本和论文放在同一个项目里。你可以在终端里查文献、推公式，通过 SSH 提交计算作业，再把分析结果写进 LaTeX 稿件，同步到 Overleaf。

隔了几周再看一张拟合图，往往最难找的是当初选取数据的理由。用 PhysGo 保存进展时，可以把拟合区间、改动下限的原因和画图脚本的位置一起记下来。

[下载安装](#下载安装) · [开始一个项目](#开始一个项目) · [研究流程](#研究流程) · [内置技能](#内置技能) · [科研仓库](#科研仓库) · [服务器与 Overleaf](#服务器与-overleaf) · [命令与侧栏](#命令与侧栏) · [子代理](#子代理) · [上下文压缩](#上下文压缩)

## 下载安装

在项目目录打开终端。仅支持 Linux x86_64，Windows 用户可在 WSL2 的 Linux 环境里运行。

```bash
npm install -g physgo
physgo
```

需要 Node.js 22.19+（建议 24 LTS）、Python 3.10+、Bash、Git、GNU coreutils、findutils、tar、gzip 和 flock。受管 Shell 还需要 bubblewrap（`bwrap`）和用户命名空间。

<details>
<summary>检查安装、升级与卸载</summary>

首次启动时自动解压运行包。配置和会话保存在 `~/.local/share/physgo-agent/stable.npm/user/`。

- 查看版本用 `physgo --version`，检查环境用 `physgo doctor`。
- 升级前用 `/quit` 退出，再运行 `npm install -g physgo@latest`。
- `npm uninstall -g physgo` 卸载命令，保留用户配置、会话和运行缓存。

</details>

## 开始一个项目

第一次启动，用 `/login` 登录模型服务，`/model` 选模型。要建项目，直接说明研究问题。

> 在这里新建一个有限尺寸分析的项目。去掉最小的晶格尺寸后，拟合出来的指数变了。先看看目录里的数据，暂时不补算。

PhysGo 会列出准备创建的文件，确认后建好研究记录，必要时也会初始化 Git。已有项目从根目录启动，就能继续之前的工作。临时看张图、讨论一个公式，也可以不建项目。

### 模型和代理

PhysGo 使用 Pi 的 [`pi-ai`](packages/ai) 库，内置了本版支持的模型目录。在 Pi 里用过的 OpenAI Chat Completions 兼容代理，可以在 `/login custom` 里填同一套服务地址和模型 ID。需要读图时用 `/login custom vision`。远端地址须用 HTTPS，本地服务可用回环地址。PhysGo 和 Pi 分别保存登录配置。

## 研究流程

以拟合指数漂移为例。可以先查两版程序的归一化约定，发现定义不同就回到推导。当天来不及重算，也可以只保存讨论。图中虚线表示这些可选步骤。

```mermaid
flowchart TD
    A["/wf-resume-work<br/>恢复研究进度"] --> B["/wf-brain-storm<br/>提出几种解释"]
    B --> C["/wf-discuss<br/>讨论可行的检验"]
    B -.-> L["查文献或推导极限情形"]
    L -.-> C
    C --> D["/wf-plan<br/>设计拟合窗口对照"]
    D -->|批准后| E["/wf-run-plan<br/>执行对照计算"]
    E --> F["/wf-save-work<br/>保存结果与未决问题"]
    C -.->|只保存讨论| F
    E -.-> R["独立复核"]
    R -.->|出现反例| C
    R -.->|记录核验依据| F
    classDef handoff fill:#123754,stroke:#56b4ef,color:#ffffff
    class A,F handoff
```

这些命令可以单独用。查聊天原文用 `/resume` 或 `/search 关键词`，接着做项目用 `/wf-resume-work`。

保存进展不会自动通过验收。需要验收计划或阶段时，用 `/state review` 核对证据后单独确认。

## 内置技能

在对话里说要做什么即可。`/skills` 列出可用技能，`/help` 查看命令。

| Skill | 用例 |
| --- | --- |
| `literature` | 查原文的拟合区间，对照预印本和发表版的差异。 |
| `derivation` | 改用周期性边界条件，找出推导中第一个发生变化的项。 |
| `computation` | 用小系统的精确解校验程序，再做尺寸扫描。 |
| `review` | 检查现有数据能否排除有限尺寸修正。 |
| `connectors` | 补交作业前，按作业号核对队列和提交回执。 |
| `manuscript` | 在图注里补上拟合区间和误差，编译检查排版。 |
| `project-state` | 记下哪些量按格点归一化，哪些按原胞归一化。 |
| `run-plan` | 在批准的算力预算内执行对照计算。 |
| `workflow` | 记录撤回的拟合、撤回原因和下次要做的检验。 |

## 科研仓库

项目文件随研究进展逐步建立。每个阶段都有自己的 `work/` 目录，讨论和计划各自编号。

```text
my-study/
├── state/state.json
├── STATE.md
├── CONTEXT.md
├── ROADMAP.md
├── project/main.tex
├── phases/01-energy/
│   ├── 01-01-DISCUSS.md
│   ├── 01-01-PLAN.md
│   └── work/
└── records/R1.json
```

| 位置 | 应该在这里找什么 |
| --- | --- |
| `state/state.json` | 项目、当前阶段、精选结果、决定、问题与待办的结构化状态 |
| `STATE.md`、`CONTEXT.md`、`ROADMAP.md` | 当前研究概览、接续线索与阶段路线。编辑时保留受管区块标记 |
| `project/main.tex` | 论文的 LaTeX 主文件，建稿时生成 |
| `phases/` | 讨论保留依据和分歧，计划列出目标、方法、完成条件及复核范围 |
| `phases/01-energy/work/` | 当前阶段的计算脚本、拟合结果、图表和检查点 |
| `records/R1.json` | 项目级证据记录，保留原始数据、脚本和反证的出处 |

已有 `PhysGo/state.json` 的项目继续使用兼容布局，例如 `PhysGo/phases/01-energy/01-PLAN.md` 和 `01-DISCUSSION.md`。无需为了恢复工作先迁移。两种状态并存时，用 `physgo --layout native` 或 `--layout legacy` 明确选择本次入口。只检查项目可加 `--workflow read`。

## 服务器与 Overleaf

### SSH

`/ssh` 查看 Linux 或 WSL2 里的 OpenSSH 别名。内置巡检会调用服务器上的 `~/srvstatus.sh`。下面的 `cluster` 换成你自己的别名。

> 查一下 cluster 的队列。失败的作业各看最后 30 行日志，先别重提。

也可以让 PhysGo 上传脚本、提交作业，把结果下载到对应阶段的 `work/` 目录。确认前核对主机、路径、命令和可能被覆盖的文件。

### Overleaf

用 `/overleaf` 登录，绑定项目和本地稿件目录。凭据只在登录窗口输入。

> 把本地的 `project/main.tex` 和插图跟 Overleaf 对比一下。先列出要改动的文件，我确认后再上传。

上传或拉取前，PhysGo 会再检查一次远端版本。两边有冲突时暂停同步，解决冲突后再继续。

## 命令与侧栏

| 工作流 | 用法 |
| --- | --- |
| `/wf-health` | 只读检查项目状态、文档一致性、计划、证据引用和语义冲突。`--details` 展开报告。OK 仍可能有建议项，也不能证明物理结论正确 |
| `/wf-resume-work` | 找回上次的进展、限制和下一步选项。普通恢复不会主动巡检服务器 |
| `/wf-brain-storm` | 探索假设、文献和反例，不创建正式记录 |
| `/wf-discuss` | 整理讨论、来源与未决问题，预览后保存 |
| `/wf-plan` | 创建或修订计划，核对受影响的评审范围 |
| `/wf-run-plan` | 执行已批准的计划，记录过程与证据，停在待验收处 |
| `/wf-save-work` | 默认整理当前会话。`--select` 进入选择，`--selected` 处理勾选项，`--no-change` 确认无需记录科研变化，`--maintain` 发起记录维护 |

| 侧栏 | 操作 |
| --- | --- |
| **State** | `/state` 看已保存的内容。黄色表示当前会话待整理，红色表示有历史会话待整理。`S` 查看未保存会话，空格选择，`W` 准备保存，`I` 将无需保存的选区标为待确认。对科研条目按 `V` 切换结果视图，按 `@` 引用到主输入框 |
| **Chat** | `/chat` 打开侧问，`/chat new` 新开线程。Enter 插话，未赶上本轮的输入进入后续队列。`Alt+S` 引用，`Alt+X` 中断 |
| **Plan** | 查看当前任务及进度。用 `/todos` 检查任务，`/goal` 管理持续目标 |
| **Subagents** | 查看代理状态、详情与返回结果。`/subagent` 打开角色设置 |
| **Context** | `/context usage` 查看用量，`/context injections` 查看注入来源，`/context config` 调整显示。Next 为估算，Last 使用最近可用的实际用量 |

`/sidebar` 管理侧栏。`Ctrl+O` 展开或折叠过程，`/paste-image` 附加剪贴板图片。`/name 名称` 命名会话。`/search` 默认搜索当前目录，`/search --all 关键词` 将范围扩到当前档其他工作区。`/skills` 查看可用方法，输入 `/` 查看补全。

## 子代理

每个子代理都有自己的对话。派发任务时，可以决定它能看到多少前文。

复现拟合需要沿用上次的参数。独立复核时，则可以先不透露自己怀疑哪个点。下面两项任务可以同时派发。

> 让 Worker 用 `brief`，把原来的拟合公式、协方差矩阵和剔除条件给它。只改尺寸下限，画出拟合指数随下限的变化。
>
> 另开一个 Reviewer，用 `clean`，不带主对话记录。给它原始数据、观测量定义和误差估计方法，让它独立挑出值得复查的点。

如果是接着推公式，前面又换过几次符号，可以让 Thinker 用 `fork`。它会收到父对话中已经完成的各轮消息，当前这一轮除外。长对话和图片也会增加开销。

只有主对话能派发任务，结果交回主对话核对。各代理可以共享文件。独立复核时，注意已有报告可能透露预期答案。Worker 可在权限范围内改文件，并行计算时最好分开写结果。

<details>
<summary>手动启动、追问或停止子代理</summary>

```text
/subagent start reviewer 核对拟合窗口是否与计划一致，列出证据路径
/subagent list
/subagent send reviewer-1 补查误差条是否考虑了协方差
/subagent stop reviewer-1
```

将 `reviewer-1` 换成列表中的实际别名。

</details>

## 上下文压缩

假设分析脚本把 `L = 8` 的归一化算错了。要撤回的是那次拟合，原始测量值仍然可用。如果摘要只留下一句「去掉 `L = 8`」，下次拟合就会少用一个有效数据点。

为了尽量保留物理讨论，可以先精简早期的长日志等工具输出。用 `/compaction card preview` 查看哪些内容可以缩短，核对后用 `/compaction card confirm` 把它们换成带原文位置的简短记录。当前讨论和最近的工具调用会保留。

当模型窗口接近上限时，自动压缩会生成工作检查点（Working Checkpoint），分别记录假设、中间结论、弃用的路线及未决问题。摘要可能遗漏细节。需要核实撤回的原话时，PhysGo 可以用 `session_recall` 回查当前分支的记录。

压缩只影响当前上下文。要把这次更正写进项目记录，用 `/wf-save-work`。

<details>
<summary>检查用量与切换压缩模式</summary>

- `/context usage` 查看用量，`/compaction config status` 查看配置，`/compaction preflight` 检查准备情况。
- `/compaction config mode manual` 改为手动，`/compact` 主动压缩，`/compaction config mode auto` 恢复自动。

</details>

## 工作区权限

PhysGo 可以直接编辑工作区里的普通文件。重要改动建议用 Git 管理。向外部写入或提交作业前，请核对操作范围。`/permissions` 可以查看或撤销本次会话的授权。

`--offline` 限制联网工具，不能替代操作系统级断网。调用远程模型仍可能发送当前上下文。处理敏感资料前请核实所选模型、工具与权限。

## 独立发行与隐私

PhysGo 在本仓库编译随附的 Pi 派生内核，无需安装 Pi 或连接其服务。模型目录随版本提供。没有上游自动更新、Radius 登录、会话分享或错误上报入口。

需要留存对话时，可用 `/export session.html` 或 `/export session.jsonl` 写入允许的本地目录。导出文件可能包含研究内容，分享前请自行检查。MCP 登录使用所选服务器的动态注册或显式配置的客户端，依赖上游专属客户端元数据的服务需另行配置。

## 组件、致谢与许可

`packages/cli` 组装宿主和交互界面。`contracts` 定义接口，`runtime` 调度运行，`features` 提供科研、权限、代理等能力，`ui` 负责终端组件。仓库包含构建所需的 Pi 内核源码与固定模型目录。运行包另附 `manifest.json` 和 `sbom.json`。

PhysGo 的研究规划和结果核验流程受到 [Get Physics Done（GPD）](https://github.com/psi-oss/get-physics-done) 启发。

基于 [Pi](https://github.com/earendil-works/pi) 构建。上游许可和各组件归属见 [LICENSE](LICENSE)、[licenses](licenses/) 和 [Workflow 引擎说明](packages/features/workflow/owner/SOURCE.md)。
