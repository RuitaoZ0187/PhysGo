# PhysGo

**PhysGo — Your personal physics agent.**

[简体中文](README.md) · A terminal AI harness for physics research · Linux x86_64 / WSL2 · [npm](https://www.npmjs.com/package/physgo)

> The exponent shifts when I drop the smallest lattice size. Why did we decide to keep that point?

Weeks later, you may remember the plot but forget which script changed the normalization or which fit you withdrew. Open the project in PhysGo and ask why you made that choice. Trace the discussion back to the script and raw data before spending another night of compute time.

**Give one agent a fresh look at the data and let another pick up at line ten of your derivation.** [Choose the context for each assignment](#subagents) so a reviewer can form an opinion before hearing yours. When logs start crowding out the physics, [compact older tool output first](#context-compaction) to make room for the assumptions and arguments that matter.

Stay in the terminal to look up a paper, edit the code or [submit a job over SSH](#servers-and-overleaf). While it runs, open Chat to work through a competing explanation. Once the evidence holds up, edit the LaTeX and sync your figures and manuscript with Overleaf. You decide when to change course.

[Install](#install) · [First study](#first-study) · [Research workflow](#research-workflow) · [Built-in skills](#built-in-skills) · [Research repository](#research-repository) · [Servers and Overleaf](#servers-and-overleaf) · [Commands and sidebar](#commands-and-sidebar) · [Subagents](#subagents) · [Context compaction](#context-compaction)

## Install

**Linux x86_64 only.** On Windows, use a Linux distribution under WSL2. You need Node.js **22.19+** (24 LTS recommended), Python 3.10+, Bash, Git, GNU coreutils, findutils, tar, gzip and flock. The managed shell requires bubblewrap (`bwrap`) and working user namespaces. Configure your own model provider or local model.

```bash
npm install -g physgo
physgo
```

Run these commands in your project directory. On first launch it unpacks the bundled runtime locally. The npm profile lives in `~/.local/share/physgo-agent/stable.npm/user/`. To upgrade, quit with `/quit` and run `npm install -g physgo@latest`. Removing the command with `npm uninstall -g physgo` preserves your profile and runtime cache. Check the version with `physgo --version` and the environment with `physgo doctor`.

## First study

Open a terminal in the folder where you want to work and run `physgo`. On your first visit, sign in with `/login` and choose a model with `/model`. Then tell PhysGo what you want to find out.

> Start a new project here. I want to understand why the fitted exponent changes when I drop the smallest lattice. Set up the research records, look through the data in this folder and suggest the simplest test we can run without new simulations.

PhysGo can handle project setup, including local Git initialization when needed. Review the proposed changes when prompted. If you already have a project, open it at the root and ask, “Where did we leave off? Show me the evidence behind the last fit.” For a quick question, paste a plot and ask about it without creating a project.

**Bring your Pi models and gateways.** PhysGo uses [`pi-ai`](packages/ai), the same model layer as Pi. Choose from the Pi models in this release’s catalog. For an OpenAI Chat Completions-compatible proxy, reuse its endpoint and model ID with `/login custom`. Use `/login custom vision` for models that accept images. Use HTTPS for remote gateways or a loopback address for a local server. PhysGo keeps its own credentials.

## Research workflow

**Does the exponent drift because of finite-size effects, or did the normalization change?** Start wherever the question takes you. The solid arrows show one path through a study. The dotted branches show where you might try a different method, revisit an assumption or stop for the day.

```mermaid
flowchart TD
    A["/wf-resume-work<br/>Recover the open question"] --> B["/wf-brain-storm<br/>Explore explanations"]
    B --> C["/wf-discuss<br/>What would distinguish them?"]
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

If the two scripts use different normalizations, pause the fit and return to the definition of the observable. You can save the discrepancy and both source locations now. Next time, `/wf-resume-work` gives you a place to start. Use `/resume` or `/search keyword` to revisit the conversation.

Saving and acceptance are separate. When you are ready to assess a plan or phase, use `/state review` and confirm after checking the evidence. Run `/wf-health` at any point to check project records.

## Built-in skills

Describe the check you want in ordinary language. Type `/skills` to see the available methods or `/help` for commands. These nine skills can work together on the same question.

| When you need to… | Skill | Try asking… |
| --- | --- | --- |
| Revisit a claim | `literature` | Which version of the paper gives this exponent? Find the fit range in the original text. |
| Reconcile two equations | `derivation` | Reproduce the derivation with our boundary conditions. Where do the two expressions first differ? |
| Test the code | `computation` | Run the smallest system with a known answer before sweeping the fit window. |
| Challenge the conclusion | `review` | What evidence would distinguish a normalization error from a finite-size correction? |
| Use a cluster | `connectors` | Check the queue and compare job IDs with the receipts before proposing a resubmission. |
| Write the result | `manuscript` | Revise the figure caption to state the size range and uncertainty. Check the LaTeX build. |
| Keep a project convention | `project-state` | Record whether the observable is per site or per unit cell. |
| Run an approved test | `run-plan` | Follow the approved budget. Flag any job whose submission status is uncertain. |
| Hand off the study | `workflow` | Save the failed fit, why we withdrew it and which test to run next. |

## Research repository

> Save why we withdrew that fit and link the original script. Keep the open question about the smallest size. Leave out the terminal tests.

PhysGo maintains the files as you work. Here is where to look if you want to inspect a native project. Discussion and plan numbers are independent.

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

Existing `PhysGo/state.json` repositories keep their compatible layout, including files such as `PhysGo/phases/01-energy/01-PLAN.md` and `01-DISCUSSION.md`. They can resume without migration. When both layouts are present, choose `physgo --layout native` or `--layout legacy` for this launch. Add `--workflow read` for read-only workflow inspection.

## Servers and Overleaf

### Check a run before resubmitting

> Check the queue on cluster and read the last 30 lines of the run log. Show me failed jobs. Do not resubmit them.

> Upload the script from phases/01-energy/work/ to cluster. Show the destination and submission command for review. When the job is done, download the results to that phase’s work directory.

Open `/ssh` to check OpenSSH aliases in Linux or WSL2. PhysGo can check queues and job status, transfer files and submit jobs. Hosts using the built-in status check need `~/srvstatus.sh`. Review the host, paths, command and overwrite risk before confirming a transfer or remote change. Replace `cluster` above with your own SSH alias.

### Send the revised figure to Overleaf

> Compare main.tex and the figures with Overleaf. List files that would be added or overwritten. After I confirm, upload the manuscript and check the remote copy.

Use `/overleaf` to sign in and bind a project. Check the project ID and local manuscript folder. Keep credentials in the host sign-in screen. Ask for a diff before a push or pull. PhysGo checks the remote snapshot again before writing. A conflict stops synchronization until you resolve the differences.

## Commands and sidebar

“Compare the two fits first. Leave the plan unchanged.” Give instructions like this at any point. The commands below are shortcuts for tasks you want to start explicitly.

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

**Who needs to know your hypothesis?** To reproduce a fit, a collaborator needs every detail of the original analysis. To spot something you missed, a reviewer might benefit from seeing the data first. PhysGo lets you choose what each agent brings into its own conversation. Try asking Main for two checks in parallel.

> Give a Worker a `brief` with the fit formula, covariance matrix and exclusion rules. Vary only the smallest size in the fit and plot the exponent against that cutoff.
>
> Start a fresh Reviewer with `clean`. Give it just the observable definition, raw data and error estimation method. Leave out my explanation. Ask which points deserve a closer look, then compare both reports.

With `clean`, the agent starts without the parent transcript. With `brief`, Main adds selected background. If your notation has changed three times over a dozen turns, use `fork` to let a Thinker continue the derivation. It inherits the completed turns of the parent conversation, excluding the turn in progress. Long histories and images add to the cost.

Only Main can dispatch agents. It brings the results back together. Agents may share files, so start a fresh reviewer and specify the inputs carefully. An existing report could give away the expected answer. Workers can edit within their permissions. Assign different files to concurrent writers. Managed read-only tasks and independent reviews keep their restrictions.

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

**A thousand lines of logs, one correction. Which changes the conclusion?**

> I withdrew the fit that used the wrong normalization. The `L = 8` data point itself is fine.

If the next summary says "exclude `L = 8`," every subsequent fit can go astray. PhysGo aims to keep the physics discussion intact for as long as possible. You can trim bulky older tool outputs first while keeping the current discussion and recent tool calls in view. Use `/compaction card preview` to see which old outputs could become short records with references to the originals. Apply the preview with `/compaction card confirm`.

As space gets tighter, automatic compaction prepares a Working Checkpoint. It separates assumptions and intermediate findings from discarded approaches and the reasons for dropping them. It also tracks open questions and pointers to the original messages. Summaries can miss a condition. Ask PhysGo to find the exact correction and check the units against the run log. The read-only `session_recall` tool can retrieve eligible messages from the current branch even after compaction.

Compaction affects the working context. To carry the correction into a future study session, record it with `/wf-save-work` and return with `/wf-resume-work`.

<details>
<summary>Check usage and change compaction modes</summary>

- Inspect usage with `/context usage`, settings with `/compaction config status` and readiness with `/compaction preflight`.
- Switch to manual mode with `/compaction config mode manual`, compact with `/compact` and restore automation with `/compaction config mode auto`.

</details>

## Workspace and connectors

Ordinary workspace edits can take effect directly. Keep important work under version control. Use `/permissions` to inspect or revoke session grants. Check targets, actions and scope before approving external writes, remote changes or job submissions. `/ssh` uses OpenSSH settings from the current environment, including Linux settings in WSL2. `/overleaf` manages sign-in and project binding. Check the local folder and remote diff first. Enter credentials only in host sign-in controls. Keep them out of conversations, project files and commits.

`--offline` restricts network tools. It does not isolate the process from the network. A remote model can still receive context. Check your model, tools and permissions before using sensitive material.

## Independent distribution and privacy

PhysGo builds its Pi-derived kernel from this repository. No Pi installation or upstream service is required. Each release bundles its model catalog. The product has no upstream updater, Radius sign-in, session sharing or bug upload commands.

Use `/export session.html` or `/export session.jsonl` for a local copy in an authorized directory. Review exported research material before sharing it. MCP sign-in uses dynamic registration with your server or a configured client. Servers relying on upstream client metadata may need separate configuration.

## Components, acknowledgments and licenses

`packages/cli` assembles the host and terminal. `contracts` defines interfaces, `runtime` coordinates execution, `features` implements research, permissions and agents, and `ui` provides terminal components. The source includes the required Pi kernel packages and a pinned model catalog. The distribution includes `manifest.json` and `sbom.json`.

The PhysGo research workflow was inspired by [Get Physics Done (GPD)](https://github.com/psi-oss/get-physics-done). Its approach to planning and verification helped shape how PhysGo connects a research question to the evidence behind a result.

Built on [Pi](https://github.com/earendil-works/pi). See [LICENSE](LICENSE), [licenses](licenses/) and [the Workflow engine notes](packages/features/workflow/owner/SOURCE.md) for component licenses and attribution.
