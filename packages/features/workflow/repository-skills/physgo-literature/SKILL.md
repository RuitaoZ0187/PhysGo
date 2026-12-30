---
name: physgo-literature
description: Thin literature research/writing guidance for PhysGo projects. Use when planning or executing literature search, source checking, citation/reference work, or literature phase writing. Domain judgment stays here; state, gates, and owner writes stay in PhysGo workflow tools.
---

# PhysGo literature work (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

1. Resolve the target project/phase/plan from `workflow_read` (`resume`,
   `phase`, `review_preflight`, `run_plan`). If ambiguous, ask the user — do not
   guess phase or plan type.
2. Use `/wf-plan` to draft a literature phase PLAN (scope, search strategy,
   inclusion/exclusion, evidence standard, deliverables) and get explicit user
   approval before writing files and calling `phase_sync_plan`.
3. During execution use `workflow_read` and `workflow_apply` for run-plan
   state/briefs/dispatches/checkpoints; never maintain a parallel state store.
4. Literature judgment remains model/user work: verify claims against actual
   sources, record uncertainty and missing sources honestly, never fabricate
   citations, DOIs, results, or file paths.
   Existing `PhysGo/reference/` libraries can be located read-only without
   creating a second library; quick questions read only the relevant source
   and locator; update `notes.md` selectively (preserve handwritten text,
   version/read-depth, notes are not evidence) only when the user asks.
5. Save/close only through `/wf-save-work` or owner ops after real work and
   confirmation; never write acceptance/close state directly.
