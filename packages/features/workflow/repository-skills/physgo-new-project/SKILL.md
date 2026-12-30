---
name: physgo-new-project
description: Guide for creating a new PhysGo project using workflow_apply project_init, and maintaining the engine-managed .gitignore block via project_ignore_preview/project_ensure_ignore. Use when the user asks to start or initialize a new PhysGo project or ensure ignores. Requires explicit user details (goal, name, mode) and a safe empty directory; never overwrites existing projects.
---

# PhysGo new project (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

1. Ask for and confirm the project goal/name and mode (`free` or `standard`)
   when not explicit; **do not guess**.
   - `standard`: research workflow with managed phases/roadmap/project area.
   - `free`: lightweight/free-form project without managed PLAN/brief chain.
2. Choose an explicit safe relative target directory inside the workspace
   (`dir`) that is absent or an empty directory; never target an existing
   project or parent directory.
3. After explicit user confirmation call
   `workflow_apply {op:"project_init", dir, name, mode, git?}` (permission ask).
   `git` defaults true; set false only if the user requests it.
4. Verify the created skeleton with `workflow_read {op:"snapshot"}` (using the
   new project directory as workspace), then report the created files and next
   step (`/wf-plan` / `/wf-discuss`). Do not create PLAN/state content directly;
   the engine owner writes the skeleton, and later saves go through owner ops.
5. To add/refresh the engine-managed PhysGo block in an existing project's
   `.gitignore`, first call `workflow_read {op:"project_ignore_preview"}` and
   show the diff/previewId to the user; after explicit confirmation call
   `workflow_apply {op:"project_ensure_ignore", previewId}` (permission ask).
   Never overwrite user `.gitignore` lines; a stale previewId is rejected and
   requires a fresh preview.
