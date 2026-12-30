# PhysGo

**PhysGo — Your personal physics agent.**

[简体中文](README.md) · A terminal AI harness for physics research · Linux x86_64 / WSL2 · [npm](https://www.npmjs.com/package/physgo)

PhysGo is a terminal app for physics research. It keeps the discussion, analysis scripts and results in the same project. You can run a calculation over SSH, check the fit against a paper and update the figures in Overleaf without leaving the terminal.

For a finite-size fit, the project record can include the sizes you used, why you changed the cutoff and which script produced the plot.

[Install](#install) · [First project](#first-project) · [Research workflow](#research-workflow) · [Built-in skills](#built-in-skills) · [Research repository](#research-repository) · [Servers and Overleaf](#servers-and-overleaf) · [Commands and sidebar](#commands-and-sidebar) · [Subagents](#subagents) · [Context compaction](#context-compaction)

## Install

Run PhysGo from your project directory on Linux x86_64. On Windows, use a Linux distribution under WSL2.

```bash
npm install -g physgo
physgo
```

Requires Node.js 22.19+ (24 LTS recommended), Python 3.10+, Bash, Git, GNU coreutils, findutils, tar, gzip and flock. The managed shell also needs bubblewrap (`bwrap`) and user namespaces.

<details>
<summary>Check the installation, update or uninstall</summary>

The first launch unpacks the runtime. Settings and sessions live in `~/.local/share/physgo-agent/stable.npm/user/`.

- Check the version with `physgo --version` and the environment with `physgo doctor`.
- To update, exit with `/quit` and run `npm install -g physgo@latest`.
- `npm uninstall -g physgo` removes the command and leaves your profile and runtime cache in place.

</details>

## First project

Use `/login` to connect a provider and `/model` to select a model. To start a project, describe the problem in your own words.

> Set up a project here for my finite-size analysis. The fitted exponent shifts when I leave out the smallest lattice. Check the data in this folder before we run any more simulations.

PhysGo shows the proposed files for review and can initialize Git if needed. For an existing project, start in its root and ask where you left off. You can also paste a plot and discuss it without creating a project.

### Models and proxies

PhysGo uses Pi’s [`pi-ai`](packages/ai) library and ships its own model catalog. If you use an OpenAI Chat Completions proxy with Pi, enter the same endpoint and model ID in `/login custom`. Use `/login custom vision` for image input. Remote endpoints require HTTPS. Local servers can use a loopback address. PhysGo stores its login settings separately from Pi.

## Research workflow

For a fit that changes with the size cutoff, you might first check the normalization in both scripts. If the definitions differ, save the discrepancy and come back to the fit later. The dotted lines show a few of these detours.

```mermaid
flowchart TD
    A["/wf-resume-work<br/>Recover the open question"] --> B["/wf-brain-storm<br/>Explore explanations"]
    B --> C["/wf-discuss<br/>Choose a test"]
    B -.-> L["Read papers or derive a limit"]
    L -.-> C
    C --> D["/wf-plan<br/>Design a fit-window test"]
    D -->|After approval| E["/wf-run-plan<br/>Run the comparison"]
    E --> F["/wf-save-work<br/>Save findings and open questions"]
    C -.->|Keep the discussion only| F
    E -.-> R["Independent check"]
    R -.->|Unexpected result| C
    R -.->|Record the evidence| F
    classDef handoff fill:#123754,stroke:#56b4ef,color:#ffffff
    class A,F handoff
```

Each command works on its own. Use `/resume` or `/search keyword` for the original conversation, and `/wf-resume-work` for the project handoff.

Saving progress leaves acceptance open. Use `/state review` to check the evidence and confirm a plan or phase separately.

## Built-in skills

Describe the task in chat. Use `/skills` to browse the built-in methods and `/help` for commands.

| Skill | Example |
| --- | --- |
| `literature` | Find the fit range in the paper and check whether it changed between versions. |
| `derivation` | Repeat a derivation with periodic boundaries and identify the first term that changes. |
| `computation` | Compare a small system with an exact solution before running a size sweep. |
| `review` | Check whether the data rule out a finite-size correction. |
| `connectors` | Match queue entries to submission receipts before resubmitting a job. |
| `manuscript` | Add the fit range and uncertainty to a caption and compile the paper. |
| `project-state` | Record which observables are normalized per site and which per unit cell. |
| `run-plan` | Run an approved comparison within its compute budget. |
| `workflow` | Record a withdrawn fit, the reason for withdrawing it and the next test. |

## Research repository

PhysGo adds files as the project develops. Each phase has its own `work/` directory. Discussions and plans have independent numbering.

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

| Location | Contents |
| --- | --- |
| `state/state.json` | Structured state including project, current phase, selected findings, decisions, questions and tasks |
| `STATE.md`, `CONTEXT.md`, `ROADMAP.md` | Current overview, handoff and phase roadmap. Preserve managed block markers when editing |
| `project/main.tex` | Main LaTeX file, created when you start the manuscript |
| `phases/` | Discussions capture sources and disagreements. Plans describe goals, methods, completion criteria and review scope |
| `phases/01-energy/work/` | Phase-specific scripts, calculations, figures and checkpoints |
| `records/R1.json` | A project evidence record. Keep links to the original data, scripts and counterevidence |

Existing `PhysGo/state.json` repositories keep their compatible layout, including files such as `PhysGo/phases/01-energy/01-PLAN.md` and `01-DISCUSSION.md`. They can resume without migration. When both layouts are present, choose `physgo --layout native` or `--layout legacy` for this launch. Add `--workflow read` for read-only workflow inspection.

## Servers and Overleaf

### SSH

Use `/ssh` to check the OpenSSH aliases available in Linux or WSL2. The built-in status check runs `~/srvstatus.sh` on the remote host. Substitute your own alias for `cluster`.

> Check the queue on cluster and the last 30 lines of the log for each failed job. Hold off on resubmitting.

PhysGo can upload scripts, submit jobs and download results into the phase directory. Check the host, paths, command and any files at risk of being overwritten before approving.

### Overleaf

Sign in and bind the manuscript folder to a project with `/overleaf`. Enter credentials in the sign-in dialog only.

> Compare `project/main.tex` and the figures with Overleaf. Show me the files that would change before uploading.

PhysGo checks the remote version again before writing. If the two copies conflict, synchronization stops so you can resolve the differences.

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

Each subagent has its own conversation. When you delegate a task, you can choose how much of the main conversation it sees.

For example, a colleague reproducing a fit needs the original settings. An independent reviewer may spot a problem more easily without seeing your interpretation. You can ask Main to run both checks in parallel.

> Give the Worker the original formula, covariance matrix and exclusion rules (`brief`). Vary only the lower size cutoff and plot the fitted exponent against it.
>
> Start a fresh Reviewer with `clean`. Pass the raw data, observable definition and error estimates. Ask which points need checking, without giving the reviewer my interpretation.

Use `fork` when a Thinker needs the earlier steps of a derivation, including changes in notation. It carries over completed turns from the parent conversation. The current turn is excluded. Long transcripts and images add to the cost.

Only Main dispatches agents and collects their reports. A fresh conversation can still access shared files, including reports that reveal the expected answer. Specify the input files for an independent check. Workers can edit within their permissions, so assign separate outputs to parallel jobs.

<details>
<summary>Start, steer or stop an agent manually</summary>

```text
/subagent start reviewer Compare the fit windows with the plan and cite evidence paths
/subagent list
/subagent send reviewer-1 Check whether the error bars include covariance
/subagent stop reviewer-1
```

Replace `reviewer-1` with the actual alias from the list.

</details>

## Context compaction

Suppose the analysis script used the wrong normalization for `L = 8`. You withdrew the fit, but the raw measurement is still valid. Weeks later, a note saying “drop `L = 8`” would send the next analysis in the wrong direction.

To keep more of the physics discussion in context, start with older tool output. `/compaction card preview` lists candidates such as long run logs. After review, `/compaction card confirm` replaces them in context with short records linked to the originals. The current exchange and recent tool calls stay in place.

When the window fills, automatic compaction prepares a Working Checkpoint. It keeps track of assumptions, intermediate results, discarded approaches and open questions. Summaries can miss details. PhysGo can use `session_recall` to check the original correction in the current branch.

Use `/wf-save-work` to put that correction in the project record. Compaction alone leaves the project files unchanged.

<details>
<summary>Check usage and change compaction modes</summary>

- Inspect usage with `/context usage`, settings with `/compaction config status` and readiness with `/compaction preflight`.
- Switch to manual mode with `/compaction config mode manual`, compact with `/compact` and restore automation with `/compaction config mode auto`.

</details>

## Workspace permissions

PhysGo can edit ordinary workspace files directly. Keep important changes under version control. Review external writes and job submissions before approving. Use `/permissions` to inspect or revoke session grants.

`--offline` restricts network tools. It does not isolate the process from the network. A remote model can still receive context. Check your model, tools and permissions before using sensitive material.

## Independent distribution and privacy

PhysGo builds its Pi-derived kernel from this repository. No Pi installation or upstream service is required. Each release bundles its model catalog. The product has no upstream updater, Radius sign-in, session sharing or bug upload commands.

Use `/export session.html` or `/export session.jsonl` for a local copy in an authorized directory. Review exported research material before sharing it. MCP sign-in uses dynamic registration with your server or a configured client. Servers relying on upstream client metadata may need separate configuration.

## Components, acknowledgments and licenses

`packages/cli` assembles the host and terminal. `contracts` defines interfaces, `runtime` coordinates execution, `features` implements research, permissions and agents, and `ui` provides terminal components. The source includes the required Pi kernel packages and a pinned model catalog. The distribution includes `manifest.json` and `sbom.json`.

The research workflow draws on [Get Physics Done (GPD)](https://github.com/psi-oss/get-physics-done), particularly its approach to planning research and checking results.

Built on [Pi](https://github.com/earendil-works/pi). See [LICENSE](LICENSE), [licenses](licenses/) and [the Workflow engine notes](packages/features/workflow/owner/SOURCE.md) for component licenses and attribution.
