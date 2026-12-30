---
name: physgo-docs
description: Guide for PhysGo docs status and exact-diff document edits using workflow_read/workflow_apply. Use when the user asks to inspect living docs or edit an allowed living markdown doc. Requires preview then explicit approval; never edits protected/governed state.
---

# PhysGo docs (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

## Read / preview

- `workflow_read {op:"docs_status"}` — bounded docs audit summary.
- `workflow_read {op:"docs_preview", path, operationPath}` — exact-diff preview
  for an editable living doc (`PhysGo/<name>.md`) using a project-relative
  operation JSON file. Show the diff, classification, `preview_id` and
  `base_sha256` to the user.

## Apply

- After explicit user approval:
  `workflow_apply {op:"docs_apply", previewId, expectedSha256, approvalQuote, confirmedAt?}`.
  Preview ids are session-bound and one-time; CAS/WAL/backup/readback are engine
  owned. Re-preview on mismatch/stale; never auto-apply.

## Boundaries

- Protected/governed/owner-generated docs cannot be edited through this path.
- Do not write docs via shell or bypass the engine owner; clarify ambiguous
  target files or operation JSON before previewing.
