---
name: physgo-phase
description: Thin guidance for PhysGo phase lifecycle operations using workflow_read/workflow_apply. Use when the user asks to inspect phase references/ids, add/insert/retarget/remove phases, sync a revised PLAN, or prepare a new phase. Resolve ambiguity first; writes require explicit permission and engine owner ops.
---

# PhysGo phase lifecycle (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

1. Read first: `workflow_read {op:"resume"}` / `phase` / `snapshot`;
   use `phase_resolve` for NN/phase_id lookup, `phase_refs` for reference/drift
   audit, and `phase_next_decimal` for the next decimal id when inserting.
   If target phase/type/description/ordering is ambiguous, ask the user first.
2. Get explicit user confirmation for any write, then use the matching owner op
   (permission ask per call; engine handles locks/WAL/validation):
   - add: `workflow_apply {op:"phase_add", description, phaseType, subtypes?}`
   - insert: `workflow_apply {op:"phase_insert", after, description, phaseType, subtypes?}`
   - retype: `workflow_apply {op:"phase_set_type", phase, phaseType, subtypes?}`
   - remove (recoverable recycle only, no force/purge):
     `workflow_apply {op:"phase_remove", phase}`
   - PLAN revision sync: `workflow_apply {op:"phase_sync_plan", phase}`
3. PLAN content is written only by model/file tools after explicit user
   approval, then synced; never write via shell bypassing the engine, never
   write acceptance/assessment through phase ops.
4. Re-read with `workflow_read {op:"phase", phase}` and report the result/errors;
   do not retry refused/blocked operations blindly.
6. For archived packages use the read-only tools `workflow_read
   {op:"archive_list"}` (optional `packageType`), `archive_show` (safe
   `packageId`), and `archive_verify` (`packageId`, optional `deep`). They
   never restore/modify archives; restoring remains owner-gated and not
   exposed here.
7. Crash/repair diagnostics are read-only previews:
   `phase_recover_preview` (WAL/marker recovery dry-run),
   `phase_assign_id_preview` (optional phase; phase_id backfill dry-run), and
   `phase_migrate_ghosts_preview` (requires phase; ghost migration dry-run).
   They never apply repairs; report their dry-run plan and ask the user before
   any separate owner repair path.
8. Phase repair writes are two-phase and fail-closed: after preview, show
   `preview_id`/plan and get explicit user confirmation, then call
   `workflow_apply {op:"phase_recover_apply"|"phase_assign_id_apply"|
   "phase_migrate_ghosts_apply", previewId, phase?}` (permission ask). A stale
   preview (`phase_repair_preview_mismatch`) or no-op (`phase_repair_nothing_to_apply`)
   is rejected before any write; never force repairs.
