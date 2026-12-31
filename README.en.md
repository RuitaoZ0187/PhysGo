# PhysGo v0.1.2

**Your personal physics agent.**

[简体中文](README.md) · [User guide](REFERENCE.en.md) · [npm](https://www.npmjs.com/package/physgo) · [Version history](#version-history)

PhysGo is a terminal-based AI assistant for theoretical and computational physics, built on [Pi](https://github.com/earendil-works/pi).

You can use it to look up papers, work through derivations, write code, run simulations on a cluster and draft a manuscript. PhysGo supports multiple model providers, can delegate work to subagents and connects to remote machines over SSH. You can also sync a local LaTeX project with Overleaf.

A few months into a project, you may have a good reason to revisit an assumption you dropped early on. PhysGo keeps track of what you tried, why you changed course and which results still need checking. Those records stay with the project, so you can pick up where you left off in a new conversation or with a different model.

![PhysGo showing an Ising model calculation alongside the State sidebar. The two values differ at one temperature. The location of the peaks is still an open question.](images/physgo.en.png)

*PhysGo 0.1.0 running offline. The conversation is scripted. The numbers come from the exact enumeration [below](#reproduce-the-calculation).*

## Getting started

PhysGo runs on Linux x86_64, including WSL2 on Windows. You’ll need Node.js 22.19+ and Python 3.10+. The managed shell also requires `bwrap` and user namespaces. See the [full requirements](REFERENCE.en.md#setup).

```bash
npm install -g physgo
mkdir -p ~/physgo-work
physgo --cwd ~/physgo-work
```

Run `physgo` directly in any ordinary directory, empty or otherwise. No Git repository or PhysGo project is required. If your terminal opens in your home directory (`~`), use `--cwd` as shown above.

Workspaces cannot be your home directory (`~`), the filesystem root (`/`), or a path that overlaps a protected directory such as `~/.ssh`, `~/.config`, or the PhysGo data or installation directories.

On first launch, use `/login` to connect a model provider and `/model` to choose a model. For an OpenAI Chat Completions-compatible endpoint, use [`/login custom`](REFERENCE.en.md#models-and-proxies). If PhysGo won’t start, run `physgo doctor` in your shell.

You can ask about a paper or check a derivation without setting up a project. For a new research project, start PhysGo in an empty directory and ask it to set one up there. If you already have a project, see [supported layouts](REFERENCE.en.md#research-repository).

## The State sidebar

Open the sidebar with `/state`. In the example above, we’re looking at the susceptibility of the two-dimensional Ising model. What happens to the peak if we replace ⟨m⟩² with ⟨|m|⟩² in the fluctuation formula?

We’ve done the calculation for two lattice sizes, but at only one temperature. The two values differ. We can’t yet say whether the peak shifts.

| In State | In this project |
| --- | --- |
| Project | 2D Ising model, phase 01, magnetic response |
| Key Results | The two definitions give different values at T = 2.4. |
| Open Questions | Does the peak shift? |
| Pending Todos | Compare the two curves over a range of temperatures. |

Look under **Decisions** for the reasoning behind a change of plan and **Negative Results** for approaches you’ve already ruled out. **Human Reminders** holds notes you’ve left for the project. Expand **AI Understanding** to see how the model interprets your work and correct any misunderstandings.

Press Space to select entries, then `@` to bring them and their sources into the conversation. You can follow up with a question like this one.

> What do the two curves do at low temperatures? If one of them has no peak, does our comparison still make sense?

## Research workflow

Here’s one way to approach that question. If you only have time to talk it through, save the discussion and come back later. If you already have the data, go straight to the analysis.

```mermaid
flowchart TD
    A["/wf-resume-work<br/>Pick up where we left off"] --> B["/wf-brain-storm<br/>Explore possible explanations"]
    B --> C["/wf-discuss<br/>Record both definitions and the open question"]
    C -->|Ready to run a calculation| D["/wf-plan<br/>Draft a temperature sweep"]
    D -->|Approve the plan and authorize the run| E["/wf-run-plan<br/>Run the sweep and check the results"]
    E -->|New questions| C
    C -->|Stop after the discussion| F["/wf-save-work<br/>Save progress and open questions"]
    E -->|Record the findings| F
    F -. Next session .-> A
```

When you return, `/wf-resume-work` brings up open questions and unfinished tasks. The prompt below asks “Where would you like to pick up?” You can review the draft plan, pick a task or choose **暂不继续** to leave things as they are.

![The resume prompt in PhysGo 0.1.0. The temperature sweep is still a draft, and the task of comparing the two curves is highlighted.](images/resume.en.png)

Use the commands individually whenever they’re useful.

- **Exploring an idea.** Try `/wf-brain-storm` for possible explanations or counterexamples. Use `/wf-discuss` to save a discussion you want to come back to. For a side question, open `/chat`.
- **Planning a calculation.** Use `/wf-plan` to specify what to do and how you’ll know when it’s done. Once you’ve approved the plan and authorized execution, start it with `/wf-run-plan`. External actions may still require separate permission.
- **Wrapping up.** Use `/wf-save-work` to record progress. State flags earlier sessions you haven’t reviewed yet. Press `S` to see them, Space to select them and `W` to prepare the save.
- **Checking the project.** Run `/wf-health` at any time for a read-only consistency check of project records, documents and evidence references. You still need to check the physics.

**Saving progress and accepting the work are separate decisions.** A sweep might finish with too few points near the peak to locate it reliably. You can save the curves and note where you need a finer grid. Use `/state review` to examine the evidence before accepting a plan or phase.

## How a project is organized

A project can span several phases. Each phase has its own discussions and plans, with a `work/` directory for derivations, scripts, figures and results. Here’s the same Ising project, with the draft plan and the output of the calculation on the right.

![The Ising project directory alongside the draft temperature sweep and the output of exact.py.](images/repository.en.png)

### Project conventions

**Keep one source of truth for progress.** PhysGo stores project state in `state/state.json`. Read `STATE.md` for a snapshot of the current findings, `CONTEXT.md` for recent work and next steps, and `ROADMAP.md` for the phases of the project. PhysGo maintains these files. If you add notes by hand, keep them outside the managed sections.

**Keep discussions and plans separate.** In phase 01, `01-01-DISCUSS.md` is the first saved discussion and `01-01-PLAN.md` is the first plan. The two series are numbered independently. Cite the relevant discussion in the plan so you can trace the reasoning even after the plan changes.

**Make results traceable.** In the screenshot, `records/R1.json` points to the calculation and its output. To check a number, follow the references to `work/exact.py` and `work/chi.csv`. The boundary conditions, normalization and instructions for running the code are in `LOGIC-MEMORY.md`. The same principle applies to papers. Use your notes to find the passage, then check the claim against the version you’re citing.

**Explain corrections.** If the normalization in a plot was wrong, record which figure and conclusions were affected and whether the raw measurements are still usable. Keep alternative explanations open until you have grounds to rule them out.

### Reproduce the calculation

<details>
<summary>Run the exact enumeration on two small lattices</summary>

The [example script](examples/ising/exact.py) uses only the Python standard library. It enumerates every spin configuration of the ferromagnetic Ising model on a square lattice with periodic boundary conditions and no external field. We set J = k_B = 1 and T = 2.4. There are N = L² sites, and m = M/N is the magnetization per site.

Run the script from the root of this repository.

```bash
python3 examples/ising/exact.py
```

| L | Configurations | χ = N(⟨m²⟩ − ⟨m⟩²)/T | χ_abs = N(⟨m²⟩ − ⟨\|m\|⟩²)/T |
| --- | ---: | ---: | ---: |
| 3 | 512 | 2.878937 | 0.228095 |
| 4 | 65,536 | 4.675998 | 0.410978 |

Compare your results with the [reference output](examples/ising/chi.csv). Here χ is the zero-field linear response. The second quantity, χ_abs, measures fluctuations in the absolute magnetization. The temperature sweep in the screenshot is still a draft.

</details>

## When to use subagents

Most work can stay in the main conversation. Subagents are useful when you want an independent check or have several tasks that can run in parallel. Here’s one way to split up a task.

> Have a Worker organize the paper and its supplementary material. Ask a Thinker to carry our derivation through to the low-temperature limit. Give a Reviewer the code and ask them to check the normalization per site without telling them what I think went wrong.

You choose how much context each subagent gets. Use `brief` to pass along the background for a particular task, `fork` to include completed turns from the main conversation or `clean` to start fresh. Subagents may still have access to shared files, so consider what an earlier report might reveal before asking for an independent review. See [subagents](REFERENCE.en.md#subagents).

## Why I built PhysGo

When I first started using AI in my research, I spent some time with [Get Physics Done (GPD)](https://github.com/psi-oss/get-physics-done). Many of the early ideas for PhysGo came from that project.

As I tried it on my own research problems, I kept running into places where the workflow didn’t quite fit the way I worked. I started writing my own skills. I used them for over six months and reworked them several times along the way.

Most of the time, I’m working on my research. I keep a list of things that get in the way, and when I have a little time, I work through a batch of them. Then I go back to doing physics. That’s how many of the features in PhysGo came about.

Over time, I found myself coming back to one question. As I get to know a problem better, can my assistant get to know it better too?

I might use very different methods and computing environments for two projects I’m working on at the same time. Even within a single project, a result I got last week might overturn something I took for granted months ago. I want to keep a record of those changes. I’d also like my assistant to learn how I work, remember where we’ve gone wrong before and know which details matter for this particular problem.

That’s why I built a standalone agent harness on Pi. I wanted more control over what survives context compaction, how a project carries over from one session to the next and what each subagent gets to see. I’d reached the limits of what I could do with skills alone.

I’m happy to have help with literature searches, code, data analysis and revisions. When we’re talking about physics, though, I’d like a little more pushback. If I’ve made a mistake in a derivation, show me the step where it went wrong. If someone has already tried my idea, or published a result that runs counter to what I expect, bring me the paper. That’s a conversation worth having.

I want an assistant that knows my research well enough to talk physics with me. What to study, how to approach it and which conclusions to trust are still up to the researcher.

## Data and permissions

PhysGo can edit files in your workspace. If you use a remote model, your provider may receive the conversation and any material read into context. The `--offline` flag restricts network tools only. Before working with unpublished material, review [workspace permissions](REFERENCE.en.md#workspace-permissions) and [privacy notes](REFERENCE.en.md#independent-distribution-and-privacy).

[Commands and sidebar](REFERENCE.en.md#commands-and-sidebar) · [Built-in skills](REFERENCE.en.md#built-in-skills) · [Context compaction](REFERENCE.en.md#context-compaction) · [SSH and Overleaf](REFERENCE.en.md#servers-and-overleaf)

## Acknowledgments

PhysGo is built on [Pi](https://github.com/earendil-works/pi). [Get Physics Done](https://github.com/psi-oss/get-physics-done) inspired the original research workflow. See [components and licenses](REFERENCE.en.md#components-acknowledgments-and-licenses).

## Version history

- **[v0.1.2](https://github.com/RuitaoZ0187/PhysGo/releases/tag/v0.1.2)** · 2026-12-31 · Main agents and subagents use the same scientific environment settings. Background jobs report completion, and research skills load on demand.
- **[v0.1.1](https://github.com/RuitaoZ0187/PhysGo/releases/tag/v0.1.1)** · 2026-12-31 · Long Bash commands move to the background without restarting.
- **[v0.1.0](https://github.com/RuitaoZ0187/PhysGo/releases/tag/v0.1.0)** · 2026-12-30 · First standalone release with a terminal UI, research projects and session resumption.
