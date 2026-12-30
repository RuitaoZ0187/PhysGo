# PhysGo

**PhysGo — Your personal physics agent.**

**A terminal AI harness for physics research** · [简体中文](README.md) · [Download v0.1.0](https://github.com/RuitaoZ0187/PhysGo/releases/tag/v0.1.0)

**Linux only.** The 0.1.0 release targets Linux x86_64. On Windows, run it inside a Linux distribution under WSL2. PhysGo has a text user interface (TUI). There is no native Windows, macOS or graphical desktop build.

*Why did we exclude the smallest lattice size from the fit? Does that reason still hold with periodic boundaries?* PhysGo helps you pick up a physics problem weeks later, with the assumptions, rejected approaches and evidence behind the last decision.

You choose the question, the computing budget and when to change course. Start with a quick calculation or a paper. Record a discussion when it becomes worth revisiting. You can pause a plan, question its assumptions or ask for a report without saving anything.

**Bring your Pi models and gateways.** PhysGo uses [`pi-ai`](packages/ai), the model layer shared with Pi. Use `/login` to connect a provider and `/model` to choose a model from this release’s catalog. Already using an OpenAI Chat Completions-compatible proxy with Pi? Reuse its endpoint and model ID with `/login custom`. Use `/login custom vision` for models that accept images. PhysGo keeps its own credentials. Use HTTPS for remote gateways or a loopback address for a local server.

| Research task | What you can do in PhysGo |
| --- | --- |
| Literature and derivations | Find papers, trace a claim to its source and check units, boundary conditions and limiting cases. |
| Numerical work | Edit code, run jobs in the background, inspect logs and move inputs and results over SSH. |
| Independent checks | Give a reviewer the raw data without the main conversation’s interpretation. Let a second agent test another fit window. |
| Long investigations | Compact a long conversation around the physics, revisit earlier corrections and save selected findings and open questions across sessions. |
| Manuscripts | Edit LaTeX, check figures and citations, inspect a diff and sync the manuscript with Overleaf. |

[Install](#install) · [First study](#first-study) · [Research repository](#research-repository) · [Servers and Overleaf](#servers-and-overleaf) · [Commands and sidebar](#commands-and-sidebar) · [Subagents](#subagents) · [Context compaction](#context-compaction) · [Build from source](#build-from-source)

## Install

You need Linux x86_64, Node.js **22.19+** (24 LTS recommended), Python 3.10+, Bash, Git, GNU coreutils, findutils, tar, gzip and flock. The managed shell requires bubblewrap (`bwrap`) and working user namespaces. Configure your own model provider or local model.

### Install with npm

Use a user-writable npm prefix and check that the `physgo` command is free. This downloads the self-contained package from GitHub Releases.

```bash
npm install -g https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/physgo-0.1.0.tgz
physgo --version
physgo doctor
```

Run `physgo` in your project. Substitute `physgo` for `physgo-stable` in the examples below. The first launch unpacks the embedded runtime locally. npm keeps a separate profile at `~/.local/share/physgo-agent/stable.npm/user/`. Remove the command with `npm uninstall -g physgo`. User data and the runtime cache remain.

### Install from the Linux archive

Download the [Linux x86_64 archive](https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/PhysGo-0.1.0-linux-x86_64.tar.gz) and [SHA-256 checksum](https://github.com/RuitaoZ0187/PhysGo/releases/download/v0.1.0/PhysGo-0.1.0-linux-x86_64.tar.gz.sha256) into an empty directory. Alternatively, download and verify both in a Linux terminal.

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

Try the demo or install for the current user. No sudo is needed.

```bash
./runtime/launch --demo
# After leaving the demo
./runtime/manage install stable
export PATH="$HOME/.local/bin:$PATH"
physgo-stable doctor
```

Run `physgo-stable` in your research directory. To use the shorter command `physgo`, run `./runtime/manage claim stable` from the extracted directory if the name is free. Add the PATH setting to your shell startup file as needed.

Before upgrading, use `/quit` to exit all terminals on that channel and check background jobs. Run `./runtime/manage install stable` from the new archive. Use `./runtime/manage status stable` to inspect the installation, `./runtime/manage rollback stable` to switch back and `./runtime/manage uninstall stable` to remove the installed entry. Stable user data lives under `~/.local/share/physgo-agent/stable/user/`, separate from development and trial profiles.

## First study

1. Run `git init` in an empty directory, then `physgo-stable`. For an existing study, start in the project root. Configure a provider with `/login`, select a model with `/model` and type `/help` to see available commands.
2. To keep durable records, ask Main to “Initialize a native PhysGo project to investigate boundary effects in finite-size fits. Show the proposed files first.” Review the preview before confirming. Skip initialization for ordinary conversations.
3. Send the following messages one at a time. Discuss the method first, then approve a specific plan before executing it.

```text
/wf-brain-storm Which finite-size effects could make the critical exponent drift?
/wf-discuss Record two explanations and an observation that could falsify each.
/wf-plan Compare two fitting windows with existing data. Keep raw data and error estimates.
/wf-run-plan Execute only the approved plan. Include evidence against the hypothesis.
/wf-save-work Keep research progress, counterexamples and unresolved questions.
```

Next time, run `/wf-resume-work` in the same directory. Read the summary, choose a direction or stop there. Use `/resume` or `/search keyword` for the original discussion.

## Research repository

A native project grows as you work. Discussion and plan numbers are independent. An example layout follows.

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

| Location | Contents |
| --- | --- |
| `state/state.json` | Structured state including project, current phase, selected findings, decisions, questions and tasks |
| `STATE.md`, `CONTEXT.md`, `ROADMAP.md` | Current overview, handoff and phase roadmap. Preserve managed block markers when editing |
| `phases/` | Discussions capture sources and disagreements. Plans describe goals, methods, completion criteria and review scope |
| `phases/01-energy/work/` | Phase-specific scripts, calculations, figures and checkpoints |
| `records/R1.json` | A project evidence record. Keep links to the original data, scripts and counterevidence |

Existing `PhysGo/state.json` repositories keep their compatible layout, including files such as `PhysGo/phases/01-energy/01-PLAN.md` and `01-DISCUSSION.md`. They can resume without migration. When both layouts are present, choose `physgo-stable --layout native` or `--layout legacy` for this launch. Add `--workflow read` for read-only workflow inspection.

**Conversation, saving and acceptance are separate.** Sessions retain the exchange. Save Work records reviewed progress. Use `/state review` to choose a plan or phase, inspect evidence and confirm acceptance separately. A successful save does not validate a scientific claim.

## Servers and Overleaf

**Manage compute jobs over SSH.** Open `/ssh` to check OpenSSH aliases in Linux or WSL2. PhysGo can check queues and job status, transfer files and submit jobs. Hosts using the built-in status check need `~/srvstatus.sh`. Review the host, paths, command and overwrite risk before confirming a transfer or remote change. Replace `cluster` below with your own SSH alias.

> Check the queue on cluster and read the last 30 lines of the run log. Show me failed jobs. Do not resubmit them.

> Upload the script from phases/01-energy/work/ to cluster. Show the destination and submission command for review. When the job is done, download the results to that phase’s work directory.

**Upload a manuscript to Overleaf.** Use `/overleaf` to sign in and bind a project. Check the project ID and local manuscript folder. Keep credentials in the host sign-in screen. Ask for a diff before a push or pull. PhysGo checks the remote snapshot again before writing. A conflict stops synchronization until you resolve the differences.

> Compare main.tex and the figures with Overleaf. List files that would be added or overwritten. After I confirm, upload the manuscript and check the remote copy.

## Commands and sidebar

| Workflow | Purpose |
| --- | --- |
| `/wf-health` | Inspect state, mirrors, plans, evidence links and detectable semantic conflicts without writing. Add `--details` for the report. OK may include advisories and cannot certify the physics |
| `/wf-resume-work` | Restore the stopping point, constraints and possible directions. An ordinary resume does not poll servers |
| `/wf-brain-storm` | Explore hypotheses, sources and counterexamples without creating formal records |
| `/wf-discuss` | Draft a discussion with sources and open issues, then preview before recording |
| `/wf-plan` | Create or revise plans and review the affected scope |
| `/wf-run-plan` | Execute an approved plan, record evidence and stop for acceptance |
| `/wf-save-work` | Process the current session by default. `--select` opens selection, `--selected` uses checked work, `--no-change` confirms no research changes, `--maintain` starts record maintenance |

| Sidebar | Actions |
| --- | --- |
| **State** | `/state` shows saved work. Yellow indicates pending work in the current session and red indicates pending history. `S` lists unsaved sessions. Select with Space, then `W` to prepare a save or `I` to review ignoring the selection. On research entries, `V` changes result views and `@` quotes into Main |
| **Chat** | `/chat` opens a side conversation and `/chat new` starts a thread. Enter steers a running turn. Late input queues for follow-up. `Alt+S` quotes and `Alt+X` interrupts |
| **Plan** | Track current tasks and progress. Use `/todos` for tasks and `/goal` for a sustained goal |
| **Subagents** | Inspect status, details and results. Open role settings with `/subagent` |
| **Context** | `/context usage` shows usage, `/context injections` traces injected material and `/context config` controls display. Next is an estimate. Last uses reported usage when available |

Use `/sidebar` to manage the panel, `Ctrl+O` to toggle process details, `/paste-image` to attach an image and `/name title` to name a session. `/search` defaults to the current directory. `/search --all keyword` includes other workspaces in this profile. `/skills` lists methods. Type `/` for completions.

## Subagents

Main delegates work and checks the results. Chat is a separate conversation linked to Main. A Worker can edit within its permissions. A Thinker can compare derivations or methods. A Reviewer can check evidence independently. Only Main dispatches agents. Managed read-only tasks and independent reviews keep their own restrictions.

```text
/subagent start reviewer Compare the fit windows with the plan and cite evidence paths
/subagent list
/subagent send reviewer-1 Check whether the error bars include covariance
/subagent stop reviewer-1
```

Replace `reviewer-1` with the actual alias. Each subagent works in a separate conversation. Choose how much background to pass for each task.

| Context | What a new agent receives | Example |
| --- | --- | --- |
| `clean` | A self-contained assignment without the parent transcript | Refit the raw data without seeing Main’s preferred exponent. |
| `brief` | The assignment and a handoff written by Main | Vary the fit window using the same units, covariance matrix and exclusions. |
| `fork` | The completed turns of the parent conversation, excluding the turn in progress | Continue a derivation whose notation evolved over several turns. |

Agents can share workspace files. For an independent check, use a fresh agent and choose the inputs carefully. A report on disk may already reveal the expected answer. Keep concurrent writers on different files. Long histories and images make a fork more expensive.

## Context compaction

**A checkpoint for physics work.** As the model window fills, automatic mode assesses tool output and prepares a Working Checkpoint. It tracks the question and constraints, assumptions and intermediate results, rejected approaches, evidence, open questions and pointers to original messages or files.

Suppose a fit first included `L = 8`, then a normalization error led you to withdraw that fit. The distinction between the trial fit and the one you still use matters. Ask PhysGo to trace the correction back to your message and the run log. Its read-only `session_recall` tool can revisit eligible messages from the current branch even after compaction. Check numbers and units against the originals. Compaction does not change saved project state.

- Inspect settings with `/compaction config status` and readiness with `/compaction preflight`.
- Switch to manual mode with `/compaction config mode manual`, compact with `/compact` and restore automation with `/compaction config mode auto`.
- Use `/wf-save-work` for durable handoffs. Revisit history and evidence before updating uncertain claims.

## Workspace and connectors

Ordinary workspace edits can take effect directly. Keep important work under version control. Use `/permissions` to inspect or revoke session grants. Check targets, actions and scope before approving external writes, remote changes or job submissions. `/ssh` uses OpenSSH settings from the current environment, including Linux settings in WSL2. `/overleaf` manages sign-in and project binding. Check the local folder and remote diff first. Enter credentials only in host sign-in controls. Keep them out of conversations, project files and commits.

`--offline` restricts network tools. It does not isolate the process from the network. A remote model can still receive context. Check your model, tools and permissions before using sensitive material.

## Independent distribution and privacy

PhysGo builds its Pi-derived kernel from this repository. No Pi installation or upstream service is required. Each release bundles its model catalog. Get updates from this repository’s Releases page. The product has no upstream updater, Radius sign-in, session sharing or bug upload commands.

Use `/export session.html` or `/export session.jsonl` for a local copy in an authorized directory. Review exported research material before sharing it. MCP sign-in uses dynamic registration with your server or a configured client. Servers relying on upstream client metadata may need separate configuration.

## Build from source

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

`packages/cli` assembles the host and terminal. `contracts` defines interfaces, `runtime` coordinates execution, `features` implements research, permissions and agents, and `ui` provides terminal components. The source includes the required Pi kernel packages and a pinned model catalog. The distribution includes `manifest.json` and `sbom.json`.

Built on [Pi](https://github.com/earendil-works/pi). See [LICENSE](LICENSE), [licenses](licenses/) and [the Workflow engine notes](packages/features/workflow/owner/SOURCE.md) for component licenses and attribution.
