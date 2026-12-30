---
name: physgo-git
description: Guide for scoped PhysGo git pre-check and commit using workflow_read/workflow_apply. Use when the user asks to commit specific project files. Never runs arbitrary git commands or commits unrelated/staged changes.
---

# PhysGo git (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

## Check

- `workflow_read {op:"git_pre_check", files:[...]}` — verify project-relative
  files exist/tracked and inspect uncommitted status. Report missing paths and
  unrelated changes to the user.

## Commit

- After explicit user approval and confirmation of the exact file list:
  `workflow_apply {op:"git_commit", message, files:[...]}`.
- The engine runs `git add -- <files>` + `git commit --only -- <files>` and
  verifies the committed set equals the requested set. Do not include unrelated
  files; do not use shell git to bypass this gate.
- Ambiguous scope or failed checks: stop and ask; never force/amend/reset.
