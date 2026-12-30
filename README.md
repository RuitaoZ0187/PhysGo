# PhysGo

**PhysGo — Your personal physics agent.**

**面向物理科研的终端 AI 工作环境（TUI harness）** · [English](README.en.md) · [下载 v0.1.0](https://github.com/RuitaoZ0187/PhysGo/releases/tag/v0.1.0)

**仅适配 Linux。** 0.1.0 提供 Linux x86_64 包。Windows 用户可在 WSL2 的 Linux 发行版内运行。没有原生 Windows、macOS 或图形桌面版。

*上次拟合为什么去掉了最小的晶格尺寸？换成周期性边界后，这个理由还成立吗？* 几周后再打开课题，PhysGo 能帮你找回当时的假设、放弃的路线和判断依据。

你决定研究方向、算力预算和何时改道。可以从一篇论文或几行推导开始，值得回看的争论再落档。计划执行到一半，也可以随时停下、重查假设，或要求只汇报、先不保存。

**沿用 Pi 的模型和代理服务。** PhysGo 与 Pi 共用 [`pi-ai`](packages/ai) 模型接入层。用 `/login` 连接服务商，再用 `/model` 选择本版目录收录的 Pi 模型。已在 Pi 使用兼容 OpenAI Chat Completions 的代理？可在 `/login custom` 填入相同的服务地址和模型 ID，支持图片的模型可用 `/login custom vision`。远端代理使用 HTTPS，本地服务可用回环地址。PhysGo 独立保存登录配置。

| 科研任务 | 可以怎样用 PhysGo |
| --- | --- |
| 文献与推导 | 检索论文，追溯论断出处，核对量纲、边界条件和极限情形。 |
| 数值计算 | 修改代码，在后台运行计算，检查日志，通过 SSH 传输输入和结果。 |
| 独立复核 | 让复核者只看原始数据，先不透露主对话的判断，同时让另一个代理换窗口重做拟合。 |
| 长期研究 | 按物理问题整理长对话，回查更正和撤回，跨会话保存精选结果与未决问题。 |
| 论文写作 | 编辑 LaTeX，核对图表和引用，比较差异后同步稿件到 Overleaf。 |

[下载安装](#下载安装) · [第一次研究](#第一次研究) · [科研仓库](#科研仓库) · [服务器与 Overleaf](#服务器与-overleaf) · [命令与侧栏](#命令与侧栏) · [子代理](#子代理) · [上下文压缩](#上下文压缩) · [从源码构建](#从源码构建)

## 下载安装

需要 Linux x86_64、Node.js **22.19+**（建议 24 LTS）、Python 3.10+、Bash、Git、GNU coreutils、findutils、tar、gzip 和 flock。受管 Shell 需要可用的 bubblewrap（`bwrap`）和用户命名空间。模型服务或本地模型需自行配置。

### 用 npm 安装

使用当前用户可写的 npm 全局目录，先确认没有同名的 `physgo` 命令。下列命令直接从 GitHub Releases 安装完整运行包。

```bash
npm install -g https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/physgo-0.1.0.tgz
physgo --version
physgo doctor
```

在项目目录运行 `physgo` 即可。下文示例中的 `physgo-stable` 换成 `physgo`。首次启动会在本地解压内置运行包。npm 版使用独立档案 `~/.local/share/physgo-agent/stable.npm/user/`。用 `npm uninstall -g physgo` 卸载命令，保留用户数据和运行缓存。

### 下载 Linux 压缩包

直接下载 [Linux x86_64 运行包](https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/PhysGo-0.1.0-linux-x86_64.tar.gz) 和 [SHA-256 校验文件](https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/PhysGo-0.1.0-linux-x86_64.tar.gz.sha256)，放进同一空目录。也可在 Linux 终端一次完成下载与校验。

```bash
base=https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0
file=PhysGo-0.1.0-linux-x86_64.tar.gz
curl -fLO "$base/$file" &&
curl -fLO "$base/$file.sha256" &&
sha256sum -c "$file.sha256" &&
tar -xzf "$file" &&
cd 0.1.0 &&
./runtime/manage verify
```

先试用，或直接安装到当前用户。安装无需 sudo。

```bash
./runtime/launch --demo
# 退出后安装
./runtime/manage install stable
export PATH="$HOME/.local/bin:$PATH"
physgo-stable doctor
```

日常使用时在研究目录运行 `physgo-stable`。如果希望用 `physgo`，确认没有同名命令后，在解压目录运行 `./runtime/manage claim stable`。可将上面的 PATH 设置加入 Shell 启动文件。

升级时先用 `/quit` 退出该档所有终端，检查后台任务，再从新包运行 `./runtime/manage install stable`。在解压目录执行 `./runtime/manage status stable` 查看当前安装，`./runtime/manage rollback stable` 切回上一构建，`./runtime/manage uninstall stable` 移除安装入口。稳定档用户数据在 `~/.local/share/physgo-agent/stable/user/`，与开发档和试用档分开。

## 第一次研究

1. 在一个空目录里执行 `git init`，再执行 `physgo-stable`。已有研究仓库可直接从项目根目录启动。用 `/login` 配置服务，`/model` 选择模型，`/help` 查看当前可用命令。
2. 如果想建立项目记录，告诉主对话「请初始化一个原生 PhysGo 项目，研究边界条件对有限尺寸拟合的影响。先给我看将创建哪些文件。」核对预览后确认。普通对话可跳过这一步。
3. 例如，依次发送以下几条消息。先讨论方法，再批准要执行的具体计划。

```text
/wf-brain-storm 哪些有限尺寸效应可能让临界指数看起来漂移？
/wf-discuss 记录两种解释，写明各自可被什么观测推翻。
/wf-plan 用已有数据比较两个拟合窗口，保留原始数据和误差估计。
/wf-run-plan 只执行刚才批准的计划，报告不支持假设的结果。
/wf-save-work 只整理科研进展，保留反例和仍未解决的问题。
```

下次在同一目录执行 `/wf-resume-work`。阅读摘要并选择建议方向，或选「暂不继续」。想找回当时的逐句讨论，使用 `/resume` 或 `/search 关键词`。

## 科研仓库

一个原生项目可以包含以下内容。文件会按操作逐步出现。下例中的讨论号与计划号各自独立。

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

已有 `PhysGo/state.json` 的项目继续使用兼容布局，例如 `PhysGo/phases/01-energy/01-PLAN.md` 和 `01-DISCUSSION.md`。无需为了恢复工作先迁移。两种状态并存时，用 `physgo-stable --layout native` 或 `--layout legacy` 明确选择本次入口。只检查项目可加 `--workflow read`。

**对话、保存和验收是三件事。** 会话保留交流过程。Save Work 只将核对过的进展写入项目。验收另用 `/state review` 选择计划或阶段，检查证据后单独确认。保存成功不代表科研结论成立。

## 服务器与 Overleaf

**通过 SSH 管理计算任务。** 运行 `/ssh` 查看 Linux 或 WSL2 中的 OpenSSH 别名。可以巡检队列、查询作业状态、上传脚本、提交作业和下载结果。使用内置巡检时，服务器需提供 `~/srvstatus.sh`。传输或修改远端内容前，先核对主机、路径、命令和覆盖风险。把示例中的 `cluster` 换成自己的 SSH 别名。

> 检查 cluster 的队列，读取运行日志最后 30 行，列出失败的作业，先不要重提。

> 把 phases/01-energy/work/ 下的脚本上传到 cluster。先给我看目标路径和提交命令，确认后再执行。作业完成后，把结果下载到该阶段的 work 目录。

**上传论文到 Overleaf。** 运行 `/overleaf` 登录并绑定项目，核对项目 ID 和本地稿件目录。凭据只在宿主登录界面输入。上传或拉取前可先比较差异。写入前会再次核对远端版本，发现冲突时暂停同步，等你处理差异。

> 比较本地 main.tex 和插图与 Overleaf 的差异，列出将新增和覆盖的文件。我确认后再上传稿件，并回读核对远端版本。

## 命令与侧栏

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

Main 负责任务拆分、派发和交叉核实。Chat 是绑定主会话的独立对话。普通 Worker 可在授权范围内读写文件，Thinker 适合推导和方案比较，Reviewer 适合独立检查。只有 Main 可以派发，受管只读任务和独立审查保留各自限制。

```text
/subagent start reviewer 核对拟合窗口是否与计划一致，列出证据路径
/subagent list
/subagent send reviewer-1 补查误差条是否考虑了协方差
/subagent stop reviewer-1
```

将 `reviewer-1` 换成实际别名。每个子代理都有独立对话，派发时可以按任务决定带入多少背景。

| 上下文 | 新代理收到的材料 | 适合的任务 |
| --- | --- | --- |
| `clean` | 自足的任务说明，不继承父对话记录 | 独立重拟合原始数据，先不告诉它主对话偏好的指数。 |
| `brief` | 任务说明和主对话整理的必要背景 | 沿用单位、协方差矩阵和剔除条件，换一组拟合窗口。 |
| `fork` | 父对话中已经完成的轮次，不含正在进行的这一轮 | 接着一段多次调整过符号约定的推导往下算。 |

代理可以共享工作区文件。做独立复核时，建议新开代理并挑选输入材料，已有报告也可能透露预期答案。并行写入时尽量分开文件。长历史和图片会增加 `fork` 的开销。

## 上下文压缩

**为物理研究保留推导线索。** 模型窗口逐渐填满时，自动模式先评估工具输出的占用，再生成工作检查点（Working Checkpoint）。它分别整理研究目标与约束、假设与中间结论、弃用路线、证据、未决问题，以及指向消息和文件的原文位置。

例如，第一次拟合纳入了 `L = 8`，后来发现归一化有误，撤回了这版拟合。接着分析时，重要的是分清哪版试过、哪版仍有效。可以让 PhysGo 找回当时的更正和运行日志。只读工具 `session_recall` 能回查当前分支中已压缩的可用原文。关键数值和单位仍应核对原件。压缩不会改写已保存的科研状态。

- `/compaction config status` 查看配置，`/compaction preflight` 检查准备情况。
- `/compaction config mode manual` 改为手动，`/compact` 主动压缩，`/compaction config mode auto` 恢复自动。
- 需要持久交接时执行 `/wf-save-work`。有疑问时先查历史和证据，再更新结论。

## 工作区与连接器

工作区内的普通编辑可直接发生，建议使用 Git 管理重要改动。`/permissions` 查看或撤销本次授权。外部写入、远端修改与提交作业要核对实际目标、操作和范围。`/ssh` 查看当前环境的 OpenSSH 设置，WSL2 使用 Linux 侧配置。`/overleaf` 管理项目绑定和登录，先核对本地目录与远程差异。凭据只交给宿主登录界面，勿写入对话、项目文件或提交记录。

`--offline` 限制联网工具，不能替代操作系统级断网。调用远程模型仍可能发送当前上下文。处理敏感资料前请核实所选模型、工具与权限。

## 独立发行与隐私

PhysGo 在本仓库编译随附的 Pi 派生内核，无需安装 Pi 或连接其服务。模型目录随版本提供。升级请从本仓库的 Releases 下载。没有上游自动更新、Radius 登录、会话分享或错误上报入口。

需要留存对话时，可用 `/export session.html` 或 `/export session.jsonl` 写入允许的本地目录。导出文件可能包含研究内容，分享前请自行检查。MCP 登录使用所选服务器的动态注册或显式配置的客户端，依赖上游专属客户端元数据的服务需另行配置。

## 从源码构建

```bash
git clone --branch v0.1.0 --depth 1 https://github.com/RuitaoZ0187/PhysGo.git
cd PhysGo
npm ci --ignore-scripts
npm run build:product
npm run check
npm test
mkdir -p .tmp/0.1.0
bash scripts/stage-local.sh .tmp/0.1.0
.tmp/0.1.0/runtime/launch --demo
```

`packages/cli` 组装宿主和交互界面。`contracts` 定义接口，`runtime` 调度运行，`features` 提供科研、权限、代理等能力，`ui` 负责终端组件。仓库包含构建所需的 Pi 内核源码与固定模型目录。运行包另附 `manifest.json` 和 `sbom.json`。

基于 [Pi](https://github.com/earendil-works/pi) 构建。上游许可和各组件归属见 [LICENSE](LICENSE)、[licenses](licenses/) 和 [Workflow 引擎说明](packages/features/workflow/owner/SOURCE.md)。
