---
name: physgo-server
description: Guide for PhysGo server/remote plan review using workflow_read and workflow_apply. Use when the user asks about server status, server plans, uploads, remote-modify, jobs, or server action approval. Distinguish local records from user-requested live checks.
---

# PhysGo server (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

Use only exposed operations. The following server_* operations concern the project ledger.
For current SSH availability use `workflow_read {op:"inspect",payload:{target:"connectors",connector:"ssh"}}`.
This checks local settings only. `portAvailable` says nothing about a connection.
`targets` lists static entries only. Online sessions default to the current terminal's OpenSSH aliases (inside WSL when running there). Resolve only the requested alias. Honor offline mode, explicit disablement, static targets and isolated profiles. Writes and job submissions need explicit confirmation of the planned action.
For a live check explicitly requested by the user, add `action:"srvstatus"` and `alias` to the payload.
Use `/ssh` to inspect local settings and `/reload` after changes. Never bypass the connector.

## Read

- `workflow_read {op:"server_status", bundleId?}` — ledger, bundles, plans,
  unaccounted actions, `procedural_boundary`.
- `workflow_read {op:"server_check", bundleId}` — deterministic read-only
  validation of an approved bundle.
- `workflow_read {op:"server_plan", serverPlanRequest:{...}}` — local plan
  preview for the 10 engine primitives (`upload`, `download`, `remote-modify`,
  `control-edit`, `delete-quarantine`, `restore`, `backup`, `job-submit`,
  `job-stop`, `job-cancel`). `payload_root`/`local` must be safe
  project-relative paths. Show `plan_id`, `op`, `server`, `target_root`,
  `argv`/commands, `backup`, `warnings` and limits to the user.

## Write

- Only after explicit user approval of the exact shown plan:
  `workflow_apply {op:"server_approve", expectedPlanSha256, approvalQuote}`.
  `approvalQuote` records the user's words; never invent approval.
- Do not expose or invoke `server run`, arbitrary ssh/scp, or model-built
  command arguments. A ledger approval alone does not execute a remote action.

## Safety

- Clarify ambiguous target/server/operation before planning.
- High-risk plans (`delete-quarantine`, `job-*`) still require explicit user
  acknowledgement; procedural boundary is not OS-level isolation.
- Never guess hashes, approval, or plan contents; re-preview if the plan
  expired or changed.
