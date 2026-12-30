---
name: physgo-review
description: Thin guidance for PhysGo content review, proof-redteam audit, peer-review package validation, and phase acceptance. Use when checking review readiness, recording attestations/snapshots, validating proof/review artifacts, or asking user for phase acceptance. Domain review judgment stays model/user; workflow state/writes go through workflow_read/workflow_apply with explicit approval.
---

# PhysGo review / proof / acceptance (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

## Read-only checks

- `workflow_read {op:"review_preflight", phase, plan?}` — machine preflight only
  (`semanticReview` is always `not_evaluated`; do not claim it is semantic review).
- `workflow_read {op:"review_snapshot", snapshotId}` — immutable snapshot metadata
  + current coverage; `coverage.ok=false` means stale/scope changed.
- `workflow_read {op:"proof_validate", path}` — deterministic proof-redteam audit
  validation (read-only; `valid/status/errors`).
- `workflow_read {op:"review_status"|"review_validate", path, response?}` —
  review package (round/staging) read-only status/validation.

## Controlled writes (permission-gated)

- Freeze snapshot: `workflow_apply {op:"content_review_snapshot",
  phase, plan, summaryTitle, summaryMd, entry?, include?}` before close-level
  attestation; reuse the exact same text with `content_review_record` + snapshotId.
- Record attestation only after real semantic review and user confirmation:
  `workflow_apply {op:"content_review_record", phase, plan, status, reviewer, ...}`;
  never fabricate `pass`/exemptions.
- Proof writes: `proof_skeleton` (gaps_found|human_needed only, output must not
  exist) → user fills real audit sections/locator via approved file edits →
  `proof_finalize` binds claim/evidence hash and marks passed; validate after.
- Phase acceptance: only after explicit user confirmation call
  `workflow_apply {op:"phase_acceptance", phase, accepted, approvalQuote}`;
  `accepted=true` still requires all declared plans validly accepted/closed.
- Close/save goes through `/wf-save-work` / save_content; never write acceptance
  or close payloads directly, and never skip human approval.
