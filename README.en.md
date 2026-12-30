# PhysGo

**PhysGo — Your personal physics agent.**

[简体中文](README.md) · [Command reference](REFERENCE.en.md) · [npm](https://www.npmjs.com/package/physgo)

PhysGo is a terminal AI harness for physics research. You can work through a derivation, run a simulation over SSH and edit a paper in the same project. When you come back to a figure weeks later, the notes can tell you which script produced it and why you chose that fit range.

## Getting started

Run these commands in your project folder on Linux x86_64 or WSL2. You’ll need Node.js 22.19+ and Python 3.10+. See the [full requirements](REFERENCE.en.md#setup).

```bash
npm install -g physgo
physgo
```

Use `/login` to connect a provider and `/model` to pick a model. PhysGo uses Pi’s [`pi-ai`](packages/ai) library. If you already use an OpenAI Chat Completions proxy with Pi, use `/login custom` with the same endpoint and model ID.

To start a project, just ask.

> Set up a project here. My fitted exponent changes when I leave out the smallest lattice. Can we check why using the data we already have?

PhysGo can set up the files and initialize Git. For a quick calculation or a question about a plot, you can skip project setup.

## Working through a fit

You can choose what each subagent sees. For example, give a Worker the original fitting procedure (`brief`) and ask it to vary the size cutoff. Have a fresh Reviewer examine the same data without the conversation that led to your hypothesis (`clean`). If a Thinker needs the whole derivation, pass the completed turns with `fork`.

Long runs produce a lot of logs. You can compact older tool output first to keep the physics discussion in view. A correction like “the fit was wrong, the data at `L = 8` are fine” matters when you repeat the analysis. If the summary is unclear, ask PhysGo to look up the original message.

Use any part of this workflow. If you only have time to discuss the discrepancy, save that discussion and pick it up later.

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

## Built-in skills

Ask in plain language. The built-in skills cover literature searches, derivations, numerical work, independent checks and LaTeX editing. Use `/ssh` to check cluster access and `/overleaf` to connect a manuscript. You can review the proposed job submission or manuscript changes before confirming.

See [all nine skills with examples](REFERENCE.en.md#built-in-skills) or type `/skills`.

## Project files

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

Each phase has its own `work/` directory for scripts and results. The manuscript lives in `project/main.tex`. Use `/wf-save-work` to record progress and `/wf-resume-work` to continue next time. Accepting a plan or phase is a separate decision.

[Commands and sidebar](REFERENCE.en.md#commands-and-sidebar) · [Workspace permissions](REFERENCE.en.md#workspace-permissions) · [License](LICENSE)

Built on [Pi](https://github.com/earendil-works/pi). [Get Physics Done (GPD)](https://github.com/psi-oss/get-physics-done) inspired the research workflow.
