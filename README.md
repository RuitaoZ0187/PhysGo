# PhysGo

**PhysGo — Your personal physics agent.**

[English](README.en.md) · 面向物理研究的终端 AI 工作环境（TUI harness） · Linux x86_64 / WSL2 · [npm](https://www.npmjs.com/package/physgo)

> 去掉最小的晶格尺寸，拟合指数就变了。上次我们为什么决定保留这个点？

几周后重开课题，你可能还记得最后那张图，却忘了哪一版程序改过归一化、哪一次拟合已经撤回。把这个问题交给 PhysGo，让它沿着讨论记录找回脚本和原始数据，再决定要不要补算。

**你可以让另一个代理从头算一遍，也可以让它从推导的第十行接手。** [派发子代理时选择上下文](#子代理)，让复核者先看数据，暂时不告诉它你期待的答案。长日志开始挤占窗口时，[优先精简旧工具输出](#上下文压缩)，尽量把空间留给假设、推导和争论。

在同一个终端里，你可以查论文、改代码、让计算在后台运行，或者通过 [SSH 提交作业](#服务器与-overleaf)。等结果时，打开 Chat 试试另一种解释。等证据足够，再把图和结论写进 LaTeX，同步到 Overleaf。研究走到哪一步、要不要改道，由你决定。

[下载安装](#下载安装) · [第一次研究](#第一次研究) · [研究流程](#研究流程) · [内置技能](#内置技能) · [科研仓库](#科研仓库) · [服务器与 Overleaf](#服务器与-overleaf) · [命令与侧栏](#命令与侧栏) · [子代理](#子代理) · [上下文压缩](#上下文压缩)

## 下载安装

**仅支持 Linux x86_64。** Windows 用户可在 WSL2 的 Linux 发行版内运行。需要 Node.js **22.19+**（建议 24 LTS）、Python 3.10+、Bash、Git、GNU coreutils、findutils、tar、gzip 和 flock。受管 Shell 需要可用的 bubblewrap（`bwrap`）和用户命名空间。模型服务或本地模型需自行配置。

```bash
npm install -g physgo
physgo
```

在研究目录执行以上命令。首次启动会在本地解压内置运行包，用户档案保存在 `~/.local/share/physgo-agent/stable.npm/user/`。升级前用 `/quit` 退出，再运行 `npm install -g physgo@latest`。用 `npm uninstall -g physgo` 卸载命令，保留用户档案和运行缓存。用 `physgo --version` 查看版本，`physgo doctor` 检查环境。

## 第一次研究

在准备做研究的目录里打开终端，运行 `physgo`。首次使用时，用 `/login` 登录服务商、`/model` 选好模型。接下来直接告诉 PhysGo 你想做什么。

> 在这里帮我新建一个研究项目。我想弄清楚为什么去掉最小的晶格尺寸后，拟合指数就变了。帮我建好研究记录，看看目录里已有的数据，先找一个不用补算就能做的检验。

PhysGo 可以帮你建立项目目录和记录，需要时也能初始化本地 Git。出现预览时，核对后确认即可。已有项目就在根目录启动，直接问「上次做到哪了？帮我找回最后那版拟合的依据」。只想讨论一张图，贴上来就能问。

**沿用你在 Pi 里熟悉的模型和代理。** PhysGo 与 Pi 共用 [`pi-ai`](packages/ai) 模型接入层，可以直接选用本版收录的 Pi 模型。如果你的代理兼容 OpenAI Chat Completions，用 `/login custom` 填入相同的服务地址和模型 ID。支持图片的模型可用 `/login custom vision`。远端代理使用 HTTPS，本地服务可用回环地址。PhysGo 独立保存登录配置。

## 研究流程

**指数漂移，究竟是有限尺寸效应，还是两版程序的归一化不同？** 你可以从手头最有把握的地方开始。实线是一条常见路线，虚线是研究中随时可能出现的岔路。

```mermaid
flowchart TD
    A["/wf-resume-work<br/>找回上次的疑问"] --> B["/wf-brain-storm<br/>提出几种解释"]
    B --> C["/wf-discuss<br/>怎样区分这些解释？"]
    B -.-> L["查文献或推导极限情形"]
    L -.-> C
    C --> D["/wf-plan<br/>设计拟合窗口对照"]
    D -->|批准后| E["/wf-run-plan<br/>执行对照计算"]
    E --> F["/wf-save-work<br/>保存结果与未决问题"]
    C -.->|今天只留讨论| F
    E -.-> R["独立复核"]
    R -.->|出现反例| C
    R -.->|记录核验依据| F
    classDef handoff fill:#123754,stroke:#56b4ef,color:#ffffff
    class A,F handoff
```

假如复核时发现两版程序用的归一化不同，就先停下拟合，回头核对观测量定义。今天只把分歧和两处源码位置存下来也有价值。下次用 `/wf-resume-work` 接着查，想看当时的原话可用 `/resume` 或 `/search 关键词`。

保存和验收彼此独立。需要验收计划或阶段时，用 `/state review` 核对证据后单独确认。研究途中随时可以用 `/wf-health` 检查项目记录。

## 内置技能

直接说你想核对什么，也可以用 `/skills` 查看可用方法、用 `/help` 查看命令。下面九个 Skill 可以围绕同一个问题配合使用。

| 什么时候用 | Skill | 可以这样问 |
| --- | --- | --- |
| 追溯论文结论 | `literature` | 这个指数出自哪一版论文？帮我找到原文用的拟合区间。 |
| 对照两套推导 | `derivation` | 换成我们的边界条件重推一遍，两式从哪一步开始不同？ |
| 检查计算程序 | `computation` | 先用有精确解的小系统校验程序，再逐步改变拟合窗口。 |
| 质疑结论 | `review` | 现有证据能区分归一化错误和有限尺寸修正吗？还缺哪项检验？ |
| 使用计算集群 | `connectors` | 查一下队列，对照作业回执再判断哪些需要重提。 |
| 写进论文 | `manuscript` | 在图注中写清尺寸范围和误差，编译检查排版。 |
| 留下项目约定 | `project-state` | 记下这个量是按格点还是按原胞归一化。 |
| 执行已批准的计划 | `run-plan` | 按批准的预算跑对照，标出提交状态不明的作业。 |
| 交接研究进展 | `workflow` | 把失败的拟合、撤回原因和下一步要做的检验一起存下来。 |

## 科研仓库

> 帮我把撤回这版拟合的原因记下来，附上原始脚本的位置。最小尺寸能不能用，先留作未决问题。测试终端的那段就别存了。

目录和记录由 PhysGo 随研究进展逐步建立。想亲自核对时，可以按这张原生项目目录图查找。讨论和计划各自编号。

```text
my-study/
├── state/state.json
├── STATE.md
├── CONTEXT.md
├── ROADMAP.md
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
| `phases/` | 讨论保留依据和分歧，计划列出目标、方法、完成条件及复核范围 |
| `phases/01-energy/work/` | 当前阶段的计算脚本、拟合结果、图表和检查点 |
| `records/R1.json` | 项目级证据记录，保留原始数据、脚本和反证的出处 |

已有 `PhysGo/state.json` 的项目继续使用兼容布局，例如 `PhysGo/phases/01-energy/01-PLAN.md` 和 `01-DISCUSSION.md`。无需为了恢复工作先迁移。两种状态并存时，用 `physgo --layout native` 或 `--layout legacy` 明确选择本次入口。只检查项目可加 `--workflow read`。

## 服务器与 Overleaf

### 先查作业，再决定要不要重提

> 检查 cluster 的队列，读取运行日志最后 30 行，列出失败的作业，先不要重提。

> 把 phases/01-energy/work/ 下的脚本上传到 cluster。先给我看目标路径和提交命令，确认后再执行。作业完成后，把结果下载到该阶段的 work 目录。

运行 `/ssh` 查看 Linux 或 WSL2 中的 OpenSSH 别名。可以巡检队列、查询作业状态、上传脚本、提交作业和下载结果。使用内置巡检时，服务器需提供 `~/srvstatus.sh`。传输或修改远端内容前，先核对主机、路径、命令和覆盖风险。把示例中的 `cluster` 换成自己的 SSH 别名。

### 把修订后的图和稿件上传到 Overleaf

> 比较本地 main.tex 和插图与 Overleaf 的差异，列出将新增和覆盖的文件。我确认后再上传稿件，并回读核对远端版本。

运行 `/overleaf` 登录并绑定项目，核对项目 ID 和本地稿件目录。凭据只在宿主登录界面输入。上传或拉取前可先比较差异。写入前会再次核对远端版本，发现冲突时暂停同步，等你处理差异。

## 命令与侧栏

「先比较这两版拟合，暂时别动计划。」研究中途也可以这样改方向。想直接调用某项操作时，再查下面的快捷命令。

| 工作流 | 用法 |
| --- | --- |
| `/wf-health` | 只读检查状态、镜像、计划、证据关联与可识别的语义冲突。`--details` 展开报告。OK 仍可能有建议项，也不能证明物理结论正确 |
| `/wf-resume-work` | 恢复停点，列出限制和可选方向。普通恢复不会主动巡检服务器 |
| `/wf-brain-storm` | 探索假设、文献和反例，不创建正式记录 |
| `/wf-discuss` | 整理讨论、来源与未决问题，预览后落档 |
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

**同一份数据，谁需要知道你的猜想？** 要找出指数漂移的原因，你希望负责复现的人知道每个拟合细节，又希望复核者能提出你没想到的解释。PhysGo 让你为每个子代理单独选择上下文。试着让主对话同时派出两位助手。

> 让 Worker 用 `brief`，带上拟合公式、协方差矩阵和上次的剔除条件，只改变最小尺寸，画出指数随窗口的变化。
>
> 另开一个 Reviewer，用 `clean`。只给它观测量定义、原始数据和误差估计方法，先别提我的解释。请它独立判断哪些点值得复查，再把两份结果放在一起比较。

`clean` 不带父对话记录，`brief` 只补充主对话整理的背景。如果你们已经推了十几轮，中途又换过符号，可以让 Thinker 用 `fork` 接着推。它会带入父对话已完成的轮次，当前进行中的这一轮除外。长历史和图片也会增加开销。

只有主对话能派发任务，结果也交回主对话核对。代理可能共享文件，已有报告也会透露预期答案。独立复核时请新开代理，指定要看的材料。Worker 在授权范围内可以编辑文件，并行时宜分开写。只读任务和独立审查各有权限边界。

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

**一千行日志和一句更正，哪一条会改变结论？**

> 刚才撤回的是归一化有误的那版拟合。`L = 8` 这个数据点本身没有问题。

如果几轮之后只剩「剔除 `L = 8`」，后面的分析就会走偏。PhysGo 希望尽量保全物理讨论。可以优先精简较早的大段工具输出，保留当前讨论和最近的工具调用。想先看看哪些旧日志可以缩成带出处的短记录，用 `/compaction card preview`，核对后用 `/compaction card confirm`。

当上下文空间仍然不足时，自动压缩会准备工作检查点（Working Checkpoint），把假设、中间结论、弃用的路线和理由分开记录，并留下未决问题和原文位置。摘要仍可能遗漏条件。你可以问「找回当时撤回拟合的原话，对照日志检查单位」，让只读工具 `session_recall` 回查当前分支中已压缩的可用记录。

压缩只整理当前上下文。想让下次研究也能找到这条更正，用 `/wf-save-work` 保存，再用 `/wf-resume-work` 接续。

<details>
<summary>检查用量与切换压缩模式</summary>

- `/context usage` 查看用量，`/compaction config status` 查看配置，`/compaction preflight` 检查准备情况。
- `/compaction config mode manual` 改为手动，`/compact` 主动压缩，`/compaction config mode auto` 恢复自动。

</details>

## 工作区与连接器

工作区内的普通编辑可直接发生，建议使用 Git 管理重要改动。`/permissions` 查看或撤销本次授权。外部写入、远端修改与提交作业要核对实际目标、操作和范围。`/ssh` 查看当前环境的 OpenSSH 设置，WSL2 使用 Linux 侧配置。`/overleaf` 管理项目绑定和登录，先核对本地目录与远程差异。凭据只交给宿主登录界面，勿写入对话、项目文件或提交记录。

`--offline` 限制联网工具，不能替代操作系统级断网。调用远程模型仍可能发送当前上下文。处理敏感资料前请核实所选模型、工具与权限。

## 独立发行与隐私

PhysGo 在本仓库编译随附的 Pi 派生内核，无需安装 Pi 或连接其服务。模型目录随版本提供。没有上游自动更新、Radius 登录、会话分享或错误上报入口。

需要留存对话时，可用 `/export session.html` 或 `/export session.jsonl` 写入允许的本地目录。导出文件可能包含研究内容，分享前请自行检查。MCP 登录使用所选服务器的动态注册或显式配置的客户端，依赖上游专属客户端元数据的服务需另行配置。

## 组件、致谢与许可

`packages/cli` 组装宿主和交互界面。`contracts` 定义接口，`runtime` 调度运行，`features` 提供科研、权限、代理等能力，`ui` 负责终端组件。仓库包含构建所需的 Pi 内核源码与固定模型目录。运行包另附 `manifest.json` 和 `sbom.json`。

PhysGo 的科研工作流受到 [Get Physics Done（GPD）](https://github.com/psi-oss/get-physics-done) 启发。感谢 GPD 团队在研究规划与结果核验方面的探索，让我们开始思考如何把物理问题、研究过程和原始证据联系起来。

基于 [Pi](https://github.com/earendil-works/pi) 构建。上游许可和各组件归属见 [LICENSE](LICENSE)、[licenses](licenses/) 和 [Workflow 引擎说明](packages/features/workflow/owner/SOURCE.md)。
