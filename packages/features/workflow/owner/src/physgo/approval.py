"""Approval gate for plan/brief frontmatter (v1.0.0 design §1.1).

Single deterministic implementation shared by derivation/code/peer entry gates:

    status: draft | approved
    approved_by: user              # only user; agents never self-approve
    approved_at: ISO-8601 timestamp
    approval_quote: <user's words>
    approval_scope: <what was approved>

`status: draft` is legal without approval fields; `status: approved` requires all
four fields. A file without frontmatter is treated as draft/invalid for execution.
"""

from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path

STATUSES = ("draft", "approved")
REQUIRED_WHEN_APPROVED = ("approved_by", "approved_at", "approval_quote", "approval_scope")


def parse_frontmatter(text: str) -> dict:
    """Parse a minimal YAML-ish frontmatter block (scalars only, quoted or plain)."""
    m = re.match(r"^---\s*\n(.*?)\n---\s*(?:\n|$)", text, re.S)
    if not m:
        return {}
    fields: dict = {}
    key = None
    for line in m.group(1).splitlines():
        hit = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$", line)
        if hit:
            key = hit.group(1)
            value = hit.group(2).strip()
            fields[key] = _unquote(value)
        elif key and line[:1] in (" ", "\t"):
            fields[key] = (fields.get(key, "") + " " + line.strip()).strip()
    return fields


def _unquote(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
        return value[1:-1]
    return value


def _iso_datetime(value: str) -> bool:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return "T" in value and parsed.tzinfo is not None


def approval_errors(fields: dict, *, require_approved: bool = True) -> list[str]:
    """Return deterministic errors for the approval contract (empty = pass)."""
    errors: list[str] = []
    status = (fields.get("status") or "").strip()
    if status not in STATUSES:
        errors.append("status must be draft or approved")
    if status == "approved":
        for key in REQUIRED_WHEN_APPROVED:
            if not (fields.get(key) or "").strip():
                errors.append(f"{key} is required when status=approved")
        if (fields.get("approved_by") or "").strip() not in ("", "user"):
            errors.append("approved_by must be user (agents cannot self-approve)")
        approved_at = (fields.get("approved_at") or "").strip()
        if approved_at and not _iso_datetime(approved_at):
            errors.append("approved_at must be an ISO-8601 timestamp with timezone")
    elif require_approved:
        errors.append("status is not approved")
    return errors


def check_approval_file(path: str | Path, *, require_approved: bool = True) -> dict:
    """Read a plan/brief and return {ok, errors, fields}. Missing file = error."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        return {"ok": False, "errors": [f"cannot read {path}: {exc}"], "fields": {}}
    fields = parse_frontmatter(text)
    errors = approval_errors(fields, require_approved=require_approved)
    return {"ok": not errors, "errors": errors, "fields": fields}
