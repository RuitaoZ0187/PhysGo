---
name: physgo-overleaf
description: Check a project's Overleaf binding, compare remote changes on request, and guide confirmed manuscript transfers. Distinguish local history from live results.
---

# PhysGo Overleaf

Use the exposed Workflow tools. If unavailable, limit work to guidance and drafts. Never claim a binding, connection, transfer or approval without a matching result.

## Current project

- `/overleaf` manages the local binding and login. The user enters the 24-hex `projectId` and `overleaf_session2` through the two masked `/overleaf` prompts; the host stores the session only in the private profile file and never in the project, conversation or logs. Use the detected local manuscript folder. For missing or expired sign-in, ask the user to reopen /overleaf → Sign in (no rebind); after saving, the stored session is used directly for verification and transfers. Never request, read or relay the session value in chat. Never resolve a project by name and use no alternate transport.
- `workflow_read {"op":"inspect","payload":{"target":"connectors","connector":"overleaf","action":"status"}}` checks local settings and binding only. Even an available client leaves remote access unverified.
- When the user explicitly requests a remote comparison, change `action` to `diff`. This requests a remote snapshot for the bound project. Distinguish missing authentication, invalid or expired login, project access denied and network failure using the reported reason. An unavailable comparison leaves the remote state unknown.
- For authorized changes use `workflow_apply` with `op:"connector"` and `payload:{connector:"overleaf",action:...}`. Confirm `bind` or `unbind` locally. For `pull` or `push` show files, direction and conflicts before applying. Respect host approvals, preserve backups, verify readback and stop on uncertainty. Never automatically retry or overwrite a collaborator's changes. `revoke` removes push authorization without deleting files.

## Legacy local history

The legacy Python connector and its `overleaf_status` / `overleaf_preview_unbind` / `overleaf_unbind` tools are retired. Existing `PhysGo/overleaf.json`, `PhysGo/OVERLEAF.md` and backups remain untouched historical files; do not edit them through old tools. Use `/overleaf` and the connector actions above for current work.
