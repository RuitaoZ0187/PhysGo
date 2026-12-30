"""Part7 S4.3 只读 `HistoryPlanProvider`（无写口/无事务执行器）。

提供 Part6 冻结共享契约要求的两个只读方法：

- ``validate_history_plan(root, plan) -> list[errors]``
- ``compute_history_targets(root, plan) -> target spec``

本模块不实现归档事务执行器（`apply_history_transaction` 属 Part6 唯一引擎；
Stage1 只在 tests/lib 提供测试 stub），不写任何文件/日志/WAL/包。结构/哈希
纯校验在 `history_contract.py`；`history_plan_ops.py` 只读盘检查资格与目标。
"""
from __future__ import annotations

from pathlib import Path

from . import context_ops
from . import history_contract as hc
from . import state_v2_schema as s2


def _err(code: str, message: str, locator: str | None = None) -> dict:
    return {"error_code": code, "error": message, "locator": locator,
            "code": code, "message": message, "path": locator}


class HistoryPlanProvider:
    """Read-only history plan validator / target calculator (Part7 owner)."""

    def validate_history_plan(self, root, plan) -> list:
        errors: list[dict] = []
        structural = hc.validate_history_plan_envelope(plan)
        errors.extend(structural)
        if not isinstance(plan, dict):
            return errors
        payload = plan.get("history_plan_payload")
        if not isinstance(payload, dict):
            return errors
        plan_type = plan.get("plan_type")
        # target package must stay in history root; never phase/records
        target_package = plan.get("target_package")
        if isinstance(target_package, str) and target_package.startswith(
                ("phases/", "records/", "archive-store/")):
            errors.append(_err(hc.E_ARCHIVE_EVENT_FAMILY,
                               "history plan must target history package "
                               "(never phase/records/archive-store)",
                               "target_package"))
        # item roles family: history packages only history_* roles
        items = plan.get("items")
        if isinstance(items, list):
            for idx, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                role = item.get("role")
                if role not in ("history_context_segment", "history_entry"):
                    errors.append(_err(
                        hc.E_ARCHIVE_EVENT_FAMILY,
                        f"history plan item role {role!r} is outside "
                        "history family", f"items/{idx}/role"))
                archive_path = item.get("archive_path")
                if isinstance(archive_path, str) and (
                        archive_path.startswith(("files/phase/",
                                                 "files/active/",
                                                 "files/records/"))):
                    errors.append(_err(
                        hc.E_ARCHIVE_EVENT_FAMILY,
                        "history item archive_path targets another package "
                        "family", f"items/{idx}/archive_path"))
        target_bytes = plan.get("target_bytes")
        if isinstance(target_bytes, list):
            for idx, entry in enumerate(target_bytes):
                if not isinstance(entry, dict):
                    continue
                path = entry.get("path")
                if not isinstance(path, str) or not path:
                    continue
                parts = path.split("/")
                if path.startswith("/") or ".." in parts or "\\" in path:
                    errors.append(_err(hc.E_ARCHIVE_PLAN_INVALID,
                                       "unsafe target_bytes path",
                                       f"target_bytes/{idx}/path"))
                if path.startswith(("PhysGo/archived/phases/",
                                    "PhysGo/archived/records/")) \
                        or path.startswith("archive-store/"):
                    errors.append(_err(
                        hc.E_ARCHIVE_EVENT_FAMILY,
                        "history plan target_bytes must not append to "
                        "phase/records package", f"target_bytes/{idx}/path"))
        # summary binding: no unapproved fabricated summary; marker no-ring hash
        summary = payload.get("summary")
        if isinstance(summary, dict):
            provided = summary.get("provided")
            marker = summary.get("marker")
            body = summary.get("body")
            if provided is True:
                if not isinstance(body, str):
                    errors.append(_err(hc.E_ARCHIVE_PLAN_INVALID,
                                       "summary body must be string when provided",
                                       "history_plan_payload/summary/body"))
                if not isinstance(marker, dict):
                    errors.append(_err(hc.E_ARCHIVE_PLAN_INVALID,
                                       "summary marker required when summary provided",
                                       "history_plan_payload/summary/marker"))
                else:
                    marker_errors = hc.validate_archive_marker(
                        marker, body.encode("utf-8") if isinstance(body, str)
                        else b"")
                    for e in marker_errors:
                        errors.append(_err(e.get("error_code", hc.E_ARCHIVE_PLAN_INVALID),
                                           e.get("error", "invalid marker"),
                                           "history_plan_payload/summary/marker"))
                    if isinstance(body, str) and isinstance(marker, dict):
                        expected_marker = hc.build_archive_marker(
                            package=marker.get("package"),
                            manifest_sha256=marker.get("manifest_sha256"),
                            original_sha256=marker.get("original_sha256"),
                            archived_at=marker.get("archived_at"),
                            verification_status=marker.get("verification_status"),
                            body_bytes=body.encode("utf-8"))
                        if marker.get("summary_sha256") != \
                                expected_marker.get("summary_sha256"):
                            errors.append(_err(
                                hc.E_ARCHIVE_PLAN_INVALID,
                                "summary_sha256 does not match no-ring formula",
                                "history_plan_payload/summary/summary_sha256"))
                    if summary.get("summary_sha256") != marker.get("summary_sha256"):
                        errors.append(_err(
                            hc.E_ARCHIVE_PLAN_INVALID,
                            "summary_binding.summary_sha256 mismatch marker",
                            "history_plan_payload/summary/summary_sha256"))
                    if summary.get("original_sha256") != marker.get("original_sha256"):
                        errors.append(_err(
                            hc.E_ARCHIVE_PLAN_INVALID,
                            "summary_binding.original_sha256 mismatch marker",
                            "history_plan_payload/summary/original_sha256"))
            else:
                if marker is not None or summary.get("summary_sha256") is not None:
                    errors.append(_err(
                        hc.E_ARCHIVE_PLAN_INVALID,
                        "unprovided summary must not fabricate marker/summary_sha256",
                        "history_plan_payload/summary"))
        # eligibility re-check for history_apply selection (M05 preferred veto set)
        if plan_type == "history_apply" and root is not None:
            selection = payload.get("selection")
            check_selection = isinstance(selection, list) or (
                isinstance(selection, dict)
                and ("items" in selection or "history_kind" in selection))
            if check_selection:
                ev = context_ops._evaluate_compression_selection(root, selection)
                if ev.get("veto_reasons"):
                    for reason in ev["veto_reasons"]:
                        errors.append(_err(
                            "E_CONTEXT_COMPRESS_INELIGIBLE",
                            f"history compression selection ineligible: {reason}",
                            "history_plan_payload/selection"))
                if ev.get("history_kind") \
                        and ev.get("history_kind") != payload.get("history_kind"):
                    errors.append(_err(
                        hc.E_ARCHIVE_PLAN_INVALID,
                        "history_plan_payload.history_kind mismatch selection",
                        "history_plan_payload/history_kind"))
        return errors

    def compute_history_targets(self, root, plan) -> dict:
        if not isinstance(plan, dict):
            raise ValueError("plan must be an object")
        root_path = Path(root)
        target_bytes = plan.get("target_bytes")
        if not isinstance(target_bytes, list):
            raise ValueError("plan.target_bytes must be a list")
        targets: list[dict] = []
        active_expected: list[dict] = []
        seen_paths: set[str] = set()
        for idx, entry in enumerate(target_bytes):
            if not isinstance(entry, dict):
                continue
            rel = entry.get("path")
            if not isinstance(rel, str) or not rel.strip():
                raise ValueError(f"target_bytes[{idx}].path invalid")
            parts = rel.split("/")
            if rel.startswith("/") or ".." in parts or "\\" in rel:
                raise ValueError(f"unsafe target path: {rel!r}")
            if rel in seen_paths:
                continue
            seen_paths.add(rel)
            target_path = root_path / rel
            before_sha = None
            if target_path.is_file():
                try:
                    before_sha = s2.sha256_hex(target_path.read_bytes())
                except OSError:
                    before_sha = None
            item = {
                "path": rel,
                "sha256": entry.get("sha256"),
                "size": entry.get("size", 0),
                "before_sha256": before_sha,
            }
            targets.append(item)
            if not rel.startswith("PhysGo/archived/"):
                role = {
                    "PhysGo/CONTEXT.md": "project_context_domain",
                    "PhysGo/state.json": "state_file",
                    "PhysGo/STATE.md": "state_md",
                }.get(rel, "history_pointer")
                active_expected.append({
                    "path": rel,
                    "role": role,
                    "kind": "shared_domain",
                    "sha256": entry.get("sha256"),
                    "summary_sha256": None,
                    "marker": None,
                    "domain": None,
                    "active_after_sha256": None,
                    "reconstruct": None,
                })
        return {
            "schema_version": 1,
            "plan_sha256": plan.get("plan_sha256"),
            "package_type": plan.get("package_type"),
            "tx_kind": plan.get("tx_kind"),
            "target_package": plan.get("target_package"),
            "items": targets,
            "targets": targets,
            "active_expected": active_expected,
        }


PROVIDER = HistoryPlanProvider()


def validate_history_plan(root, plan) -> list:
    return PROVIDER.validate_history_plan(root, plan)


def compute_history_targets(root, plan) -> dict:
    return PROVIDER.compute_history_targets(root, plan)


def build_state_history_migration_plan(root, selection, **kwargs):
    """S7.1 read-only migration plan wrapper (delegates to context_ops)."""
    return context_ops.build_state_history_migration_plan(
        root, selection, **kwargs)


def resolve_archived_entry(root, entry_id=None, **kwargs):
    from . import state_ops
    return state_ops.resolve_archived_entry(root, entry_id, **kwargs)


def register_with_part6(registrar=None) -> dict:
    """Register this provider through the Part6 frozen hook when supplied.

    Production Stage1 does not import Part6 implementation; callers/tests may
    pass a registry module exposing ``register_history_provider(provider)``.
    """
    if registrar is None:
        return {"registered": False, "provider": PROVIDER,
                "note": "no Part6 registry supplied; provider remains "
                        "available for direct import/tests"}
    fn = getattr(registrar, "register_history_provider", None)
    if not callable(fn):
        return {"registered": False, "error_code": "E_HISTORY_PROVIDER_INVALID",
                "error": "registrar lacks register_history_provider"}
    try:
        fn(PROVIDER)
    except Exception as exc:  # noqa: BLE001
        return {"registered": False, "error_code": "E_HISTORY_PROVIDER_INVALID",
                "error": str(exc)}
    return {"registered": True, "provider": PROVIDER,
            "methods": ["validate_history_plan", "compute_history_targets"]}


def build_t4_project_plan_template() -> dict:
    """Read-only T4 per-project migration plan template (never executes)."""
    return {
        "schema_version": 1,
        "template_id": "part7-t4-legacy-migration-v1",
        "read_only": True,
        "writes_performed": False,
        "requires_user_approval": True,
        "per_project_approval": True,
        "auto_migration_allowed": False,
        "global_migration_allowed": False,
        "status": "PLAN_ONLY_NOT_RUN",
        "steps": [
            {"id": "inventory", "action": "read-only T4 inventory",
             "writes": False},
            {"id": "approve", "action": "explicit per-project user approval "
             "with by/at/quote", "writes": False},
            {"id": "snapshot", "action": "capture source snapshot bytes/hash",
             "writes": False},
            {"id": "plan", "action": "build approved legacy_migrations plan",
             "writes": False},
            {"id": "apply", "action": "append legacy_migrations carrier via "
             "owner shared primitive (approved only)", "writes": True,
             "requires_part6_or_owner_approval": True},
            {"id": "restore_drill", "action": "restore/verify drill on "
             "synthetic copy", "writes": False},
            {"id": "verify", "action": "verify old evidence/acceptance/"
             "close_history preserved", "writes": False},
        ],
        "required_evidence": [
            "source_snapshot_sha256", "plan_sha256", "approval{by,at,quote}",
            "migration_id", "preserved old fields/evidence/acceptance"],
        "forbidden": ["auto migration", "global approval", "force bypass",
                      "delete old evidence/acceptance/close_history",
                      "physical compression"],
        "handoff": "actual migration requires per-project T4 approval + "
                   "snapshot/restore drill + owner/Part6 safety chain",
    }


def t4_project_plan_template() -> dict:
    return build_t4_project_plan_template()


def build_t4_readiness_inventory(root) -> dict:
    """Read-only T4 legacy inventory/compatibility report (zero writes)."""
    from . import project_context as _pc
    from . import state_v2_schema as _s2
    root_path = Path(root)
    physgo = _pc.physgo_dir(root_path)
    state = _pc.read_state_json(root_path)
    state_status = _pc.state_json_status(root_path)
    items: list[dict] = []
    legacy_paths: list[str] = []
    version = None
    mode = "invalid"
    legacy_mode = False
    if isinstance(state, dict):
        version, mode, _issues = _s2.read_state_schema_version(state)
        legacy_mode = mode in ("legacy", "v1")
        items.append({
            "kind": "state_schema", "present": True,
            "state_schema_version": version, "mode": mode,
            "legacy_migrations_entries": len(
                ((state.get("legacy_migrations") or {}).get("entries") or [])
                if isinstance(state.get("legacy_migrations"), dict) else []),
            "history_index_entries": len(
                ((state.get("history_index") or {}).get("entries") or [])
                if isinstance(state.get("history_index"), dict) else []),
            "archived_phases": len(state.get("archived_phases") or {})
            if isinstance(state.get("archived_phases"), dict) else 0,
        })
    else:
        items.append({"kind": "state_schema", "present": False,
                      "state_status": state_status})
    # Recognized legacy/unmanaged/removed/raw/archive pointers (metadata only)
    for rel, kind in (
            ("PhysGo/raw", "legacy_raw"),
            ("PhysGo/archived/removed", "legacy_removed"),
            ("PhysGo/archived/records", "archive_records"),
            ("PhysGo/archived/history", "archive_history"),
            ("PhysGo/archived/phases", "archive_phases")):
        p = root_path / rel
        if p.exists():
            items.append({"kind": kind, "path": rel, "present": True,
                          "read_only": True})
            if kind in ("legacy_raw", "legacy_removed"):
                legacy_paths.append(rel)
        else:
            items.append({"kind": kind, "path": rel, "present": False})
    # Old CONTEXT legacy entries / old SUMMARY / old status evidence
    ctx = physgo / _pc.CONTEXT_FILENAME
    if ctx.is_file():
        try:
            lines = _pc.read_context_file(root_path) or []
            items.append({
                "kind": "context_legacy",
                "path": f"PhysGo/{_pc.CONTEXT_FILENAME}",
                "lines": len(lines), "read_only": True,
            })
        except Exception:  # noqa: BLE001
            pass
    legacy_flags: list[str] = []
    if legacy_mode or version in (None, 1):
        legacy_flags.append("state_schema_legacy")
    if legacy_paths:
        legacy_flags.extend(legacy_paths)
    if isinstance(state, dict) and "legacy_migrations" in state:
        legacy_flags.append("legacy_migrations_carrier_present")
    for dir_name in _pc.list_phases(root_path) or []:
        num = dir_name.split("-", 1)[0]
        try:
            from . import status_ops
            st = status_ops.read_phase_status(root_path, num)
        except Exception:  # noqa: BLE001
            continue
        for key, entry in (st.get("plans") or {}).items() \
                if isinstance(st.get("plans"), dict) else []:
            if not isinstance(entry, dict):
                continue
            acc = entry.get("acceptance")
            if isinstance(acc, dict) and (acc.get("stale") is True
                                          or acc.get("override") is True):
                items.append({
                    "kind": "legacy_acceptance",
                    "phase": num, "plan": key,
                    "stale": acc.get("stale"),
                    "override": acc.get("override"),
                    "read_only": True,
                    "report_only": True,
                })
                legacy_flags.append(f"legacy_acceptance:{num}/{key}")
    t4_required = bool(legacy_flags)
    return {
        "schema_version": 1,
        "read_only": True,
        "writes_performed": False,
        "auto_migration_allowed": False,
        "project_mode": _pc.project_mode(root_path),
        "state_json_status": state_status,
        "state_schema_version": version,
        "legacy_mode": bool(legacy_mode),
        "legacy_flags": sorted(set(legacy_flags)),
        "t4_required": t4_required,
        "t4_status": "PLAN_ONLY_NOT_RUN" if t4_required else "NO_LEGACY_ACTION",
        "stop_report": bool(t4_required),
        "note": "old legacy/unmanaged/removed/raw/archives are read-only; "
                "no automatic validation migration/rewrite; per-project T4 "
                "approval + snapshot/restore drill required",
        "items": items,
    }


def t4_readiness_inventory(root) -> dict:
    return build_t4_readiness_inventory(root)


__all__ = ["HistoryPlanProvider", "PROVIDER", "validate_history_plan",
           "compute_history_targets", "build_state_history_migration_plan",
           "resolve_archived_entry", "register_with_part6",
           "build_t4_project_plan_template", "t4_project_plan_template",
           "build_t4_readiness_inventory", "t4_readiness_inventory"]
