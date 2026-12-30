# PhysGo

**PhysGo — Your personal physics agent.**

[English](README.en.md) · [使用参考](REFERENCE.md) · [npm](https://www.npmjs.com/package/physgo)

PhysGo 是一个在终端里用的物理研究助手（TUI harness）。从推公式、上集群跑计算到写论文，都可以在同一个项目里做。比如过了几周再看一张图，还能翻到当时用的脚本，以及为什么选了这个拟合区间。

## 开始使用

仅支持 Linux x86_64，Windows 用户可以用 WSL2。需要 Node.js 22.19+ 和 Python 3.10+，其他依赖见[运行环境](REFERENCE.md#运行环境)。在项目目录里运行下面两条命令。

```bash
npm install -g physgo
physgo
```

第一次使用，先用 `/login` 登录，再用 `/model` 选模型。PhysGo 和 Pi 用的是同一个模型库 [`pi-ai`](packages/ai)。如果你在 Pi 里用的是兼容 OpenAI Chat Completions 的代理，打开 `/login custom`，填原来的地址和模型 ID 就行。

选好模型后，直接告诉 PhysGo 你想研究什么。

> 在这里新建一个项目。去掉最小的晶格尺寸后，拟合出来的指数变了。先用手头的数据查一下原因，暂时不补算。

PhysGo 会准备项目文件，必要时也会初始化 Git。临时看张图、推几行公式，可以不建项目。

## 拿一次拟合举例

复现拟合时，得把上次用的公式、参数和剔除条件说清楚。找人独立复核时，你可能想先听听对方的判断。

派发子代理时，这两件事可以分开做。让 Worker 带着上次的拟合条件（`brief`）重算，只改尺寸下限。同时另开一个 Reviewer（`clean`），给它原始数据，先不告诉它你怀疑哪个点。如果要接着前面十几轮的推导往下算，可以用 `fork` 把已完成的对话交给 Thinker。

计算日志很容易占满上下文。可以优先压缩早期的工具输出，尽量保留物理讨论。比如「这次撤回的是拟合，`L = 8` 的原始数据还能用」，这句话直接关系到下次怎么选点。摘要里没写清楚，可以让 PhysGo 翻回原话核对。

下面是一次研究可能走的流程。已有数据就从分析开始，今天只讨论到一半也可以先存下来。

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

## 内置技能

查论文、核对推导、检查程序、复核结果、改 LaTeX 稿件，直接说要做什么就行。用 `/ssh` 查看集群连接配置，用 `/overleaf` 绑定稿件。提交作业或上传论文前，可以先核对命令和文件改动。

输入 `/skills` 查看可用技能，或看[九个内置 Skill 的用例](REFERENCE.md#内置技能)。

## 项目目录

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

每个阶段的脚本和计算结果放在各自的 `work/` 下，论文主文件是 `project/main.tex`。用 `/wf-save-work` 保存进展，下次用 `/wf-resume-work` 接着做。计划和阶段的验收需要单独确认。

[命令与侧栏](REFERENCE.md#命令与侧栏) · [工作区权限](REFERENCE.md#工作区权限) · [许可](LICENSE)

PhysGo 基于 [Pi](https://github.com/earendil-works/pi) 开发，科研工作流受到 [Get Physics Done（GPD）](https://github.com/psi-oss/get-physics-done) 启发。
