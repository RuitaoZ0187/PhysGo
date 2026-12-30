# Attribution and Localization Notes

Migrated headless core lives in `packages/features/permission/`. The legacy
`plugins/permission/` directory was a local, Linux-only, single-mode
(`workspace-write`) permission plugin for Pi 1.10.0; policy, path/secret/config,
bash analyzer and bwrap argv modules were ported to the contracts adapter with
the same upstream attribution recorded below (audit helpers are project-local). The legacy UI
choice-dialog, built-in tool wrappers and execution-time grant consumption were
not ported in this headless slice. The package includes small adapted
portions of two MIT licensed upstream packages. Full upstream license texts are
preserved verbatim in this `licenses/` directory.

## Upstream packages

| Package | Version | Tarball SHA-256 | License | Copyright |
|---|---|---|---|---|
| `@gotgenes/pi-permission-system` | 56.0.0 | `b7ec34d799372556607032b80b32b3560d6bfb1454f0d5ec8f20b6455c91b908` | MIT | Copyright (c) 2026 MasuRii and Christopher D. Lasher |
| `pi-permission-modes` | 2.7.2 | `ac13c63499a5641ebdfba006af4968dd93f5fd9eb710c2d371320426265c9321` | MIT | Copyright (c) 2026 Nico Merz |

Upstream repositories (as declared by their `package.json`):

- `@gotgenes/pi-permission-system`: `git+https://github.com/gotgenes/pi-packages.git`, directory `packages/pi-permission-system`
- `pi-permission-modes`: `git+https://github.com/wynainfo/pi-permission-modes.git`

License files:

- `licenses/gotgenes-pi-permission-system-MIT.txt` — verbatim copy of the upstream `LICENSE`
- `licenses/pi-permission-modes-MIT.txt` — verbatim copy of the upstream `LICENSE`

No upstream `node_modules`, WASM parsers, sandbox-runtime, configuration
schemas, rule engines, session grants, network proxies, Windows/macOS backends,
or unused source files are included.

## Actually adapted portions

Line numbers refer to the unpacked upstream package sources reviewed on
2026-12-22; local destination paths below are the legacy relative paths, now
ported under `packages/features/permission/` (e.g. `src/paths.ts` ->
`packages/features/permission/src/paths.ts`; `src/ui/*` and `src/tools.ts` were
not ported in the headless slice).

### From `@gotgenes/pi-permission-system@56.0.0`

| Upstream file:lines | Local destination | What was taken / changed |
|---|---|---|
| `src/path/canonicalize-path.ts:15-36` | `src/paths.ts` (`canonicalize`) | Longest-existing-prefix `realpath` plus non-existent tail. Linux-only; Windows flavors removed; added dangling-symlink following and hop bound from `pi-permission-modes/src/paths.ts`. |
| `src/path/expand-home.ts:31-61` | `src/paths.ts` (`splitHomePrefix`, `expandHomePath`) | `~`, `$HOME`, `${HOME}` prefix table with standalone/separator rule. Kept table semantics; removed unused helper exports. |
| `src/path/safe-system-paths.ts:8-21,32-33` | `src/policy.ts`, `src/paths.ts` | Safe device set (`/dev/null`, `/dev/{stdin,stdout,stderr}`) and discard-device-only distinction. |
| `src/path/path-containment.ts:12-24` | `src/paths.ts` (`isWithin`, `isPathOutsideWorkingDirectory`) | Pure containment geometry using `path.relative`; `..foo` is a child. |
| `src/path/path-normalizer.ts:49-132,188-240` | `src/paths.ts` | Tool-path resolution semantics (`@`, Unicode spaces, `~`, `file://`, relative paths) and containment helpers. Removed win32/MSYS, rule/approval-pattern dependencies, and path-flavor abstraction. |
| `src/path/protected-paths.ts:32-60` | `src/secrets.ts` | Lexical + canonical matching and directory-subtree matching concepts. Rewritten as a fixed minimal secret/session manifest without the upstream rule engine. |
| `src/access-intent/bash/command-effects.ts:36-113` | `src/bash-parse.ts` | Semantic reference for pure-read commands, redirection read/write effects, and unproven writes. Reimplemented with a dependency-free conservative lexer/parser (no tree-sitter). |
| `src/authority/permission-dialog.ts:271-470` | legacy only; not migrated (`src/ui/choice-dialog.ts` in old plugin) | Non-TUI `select`/`input` fallback semantics: dismissed dialog vs cancel, fail-closed on exceptions/timeout, and no approvals when no UI. Removed session/rule/save flows. |
| `src/authority/permission-prompt-component.ts:115-131,173-194,214-248` | legacy only; not migrated (`src/ui/choice-dialog.ts` in old plugin) | TUI `ctx.ui.custom` + fallback surface selection and single-settlement pattern. Rewritten for the fixed Allow/Deny/Other + Tab-note model. |
| `src/authority/permission-prompt-decision.ts:1-240` | legacy only; not migrated (`src/ui/choice-model.ts` in old plugin) | Pure reducer/state-machine design pattern only; no rule/session logic copied. |

### From `pi-permission-modes@2.7.2`

| Upstream file:lines | Local destination | What was taken / changed |
|---|---|---|
| `src/paths.ts:58-160` | `src/paths.ts` | `normalizeToolPath` (`@`, Unicode spaces, `~`, `file://`), dangling-symlink canonicalization, `isWithin`/`isOutside` and `relInside` geometry. Removed protected-path lists, sandbox profiles, Windows branches, and session-block helpers. |
| `src/heuristics.ts:64-156` | `src/bash-parse.ts` | Token normalization concepts and `sed`/`awk`/`perl`/`ruby` script-argument filtering (`pathArgs` semantics). Removed Windows path heuristics and prompt-reason heuristics. |
| `src/bash-parse.ts:86-234,293-348,380-412,493-520` | `src/bash-parse.ts` | Command/redirection extraction, shell `-c`/`eval`/heredoc recursion, wrapper unwrapping (`env`, `nice`, `timeout`, `xargs`, `find -exec`, `fd -x`), and bounded recursion semantics. Reimplemented without tree-sitter/WASM using a small shell tokenizer and conservative analyzer. |
| `src/bash-enforce.ts:59-109` | `src/approval.ts`, `src/policy.ts` | Ask/deny wording concepts. Approval request message text remains in `buildApprovalMessage`; execution-time approval flow is not migrated. Removed the upstream "approved ⇒ run unsandboxed" path; approved bash always stays inside bwrap with exact per-target rw binds. |
| `src/approvals.ts:119-154` | `src/approval.ts` | Approval prompt wording only (`buildApprovalMessage`); denial text, execution-time grant store, session approvals, blocked-path session rules, forever grants, and deny-and-block side effects are not migrated. |
| `src/sandbox.ts:119-186,255-300,326-360,568-586` | `src/sandbox.ts` | Spawn supervision, timeout/abort, process-group kill, and output-streaming ideas. Replaced `@anthropic-ai/sandbox-runtime` with a fixed direct `/usr/bin/bwrap` argv (`shell: false`); removed Seatbelt/Windows, background shells, network proxy/allowlists, and unsandboxed approvals. |
| `src/schema.ts:1-120`, `src/resolve.ts:47-60,123-134` | `src/policy.ts` | Three-state allow/ask/deny and most-restrictive-first concepts only. No configurable modes/presets. |

### Local previous implementation (not third-party)

The following local files from the legacy staging `policy-src/physgo-runtime/`
directory were consulted as internal reference only (no third-party license
obligation):

- `sandbox/bwrap.ts:25-42` — sanitized `PATH` entry filtering idea
- `sandbox/bwrap.ts:82-148` — `--ro-bind / /`, `--dev /dev`, `--unshare-pid --proc /proc`, `--unshare-ipc`, `--new-session`, `--die-with-parent`, rw binds, secret masks last, `--clearenv` + explicit environment skeleton. Removed `--unshare-net`, `--tmpfs /tmp` (replaced with host rw bind of `/tmp` + `os.tmpdir()`), PhysGo protected roots, and whole-`~/.pi` write denial.
- `policy/secrets.ts:20-123` — fixed secret list and mask shapes. Extended per `PLAN.md §5`; removed whole-`~/.pi` protection.
- `policy/approval.ts:37-93` — approval prompt wording only (`buildApprovalMessage` remains); request-hash/grant store and UI flow were not migrated.

## Modifications summary

- Linux-only: no macOS Seatbelt, Windows/PowerShell, MSYS/Win32 path translations.
- Single fixed `workspace-write` mode; no presets, session grants, persistent rules, auto-approve, or bypass switch.
- Read is allowed for ordinary files everywhere except a minimal fixed secret/session list; `~/.pi` ordinary config/extension sources are readable and writes go through one-time approval.
- Network is not isolated; no proxy, domain allowlist, or `--unshare-net`.
- `bash` runs only through `/usr/bin/bwrap` with a fixed argv (`shell: false`); sandbox probe/layout failure refuses execution with no raw-shell fallback.
- v1 uses a dependency-free conservative bash analyzer; its effects decide early approval UX only. The OS sandbox is the enforcement boundary for bash writes.
- Legacy approval dialog was fixed to **Allow / Deny / Other** with Tab note support; only explicit `allow` yielded a single-call grant. This UI/execution flow is not part of the headless migration.
- Legacy shared UI modules (`src/ui/choice-model.ts`, `src/ui/choice-dialog.ts`, `src/ui/index.ts`) were not migrated; reusable dialog behavior will move through runtime contracts/UI in a later slice.
