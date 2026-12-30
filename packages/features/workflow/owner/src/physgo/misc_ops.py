"""杂项命令（P5 命令层）：timestamp / config / progress / suggest / health / help。

全部直读 PhysGo/ 文件，零官方依赖。
"""

from __future__ import annotations

import datetime
import json
import re
from pathlib import Path

from . import project_context as pc
from . import state_ops
from . import status_ops
from . import next_action as na

# P1-C00 canonical health --fix error codes (§2.6; P1-C14 implements protocol).
HEALTH_FIX_CONFIRMATION_STALE = "confirmation_stale"
HEALTH_FIX_BLOCKED = "fix_blocked"
HEALTH_FIX_ERRORS = (
    HEALTH_FIX_CONFIRMATION_STALE,
    HEALTH_FIX_BLOCKED,
    "E_WAL_PENDING",
)

PHYSGO_DIR = Path(__file__).resolve().parents[2]
CATALOG_PATH = PHYSGO_DIR / "registry" / "skill-catalog.json"

CONFIG_DEFAULTS = {
    "autonomy": "supervised",
    "commit_docs": True,
    "research_mode": "balanced",
    "parallelization": True,
}

# docs 交付文件 token 词典（WF-01：_snapshot 实扫；fixup §3.6）
_DELIVERABLE_PATTERNS = (
    re.compile(r"^literature-survey\.(tex|bib|pdf)$"),
    re.compile(r"^derivation-.*\.tex$"),
    re.compile(r"^analysis-.*\.md$"),
)


def timestamp(kind: str = "full") -> dict:
    now = datetime.datetime.now().astimezone()
    return {"full": now.isoformat(timespec="seconds"), "date": now.date().isoformat(),
            "iso": now.isoformat(timespec="seconds")}


def config_get(root: str | Path, key: str) -> dict:
    state = pc.read_state_json(root)
    value = state.get(key) if state else None
    if value is None:
        value = CONFIG_DEFAULTS.get(key)
    return {"key": key, "value": value}


def _snapshot(root: str | Path) -> dict:
    """组装 compute_next_action snapshot（规范 04 §2；字段名与其逐字一致）。

    只读磁盘/机器文件（state.json、phases 目录 .physgo-phase.json/.physgo-status.json、
    PLAN 文件存在性）；不扫 work/、不比 mtime（P7 机器权威）。
    """
    state_path = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    state_exists = state_path.is_file()
    state = None
    if state_exists:
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state_exists, state = False, None
    state_json_valid = state_exists and isinstance(state, dict)
    position = (state or {}).get("position") if isinstance(state, dict) else None
    position = position if isinstance(position, dict) else {}
    phases = pc.list_phases(root)
    phases_status = []
    for dir_name in phases:
        num = dir_name.split("-", 1)[0]
        padded = pc.phase_normalize(num)
        phase_dir = pc.physgo_dir(root).name + "/" + pc.PHASES_DIR_NAME + "/" + dir_name
        meta_status = status_ops.meta_file_status(root, num)
        meta = None if meta_status != "ok" else status_ops.read_phase_meta(root, num)
        meta_valid = meta_status == "ok" and meta is not None and \
            (meta.get("primary_type") in ("literature", "derivation", "computation",
                                          "general", None))
        plan_files = list((pc.physgo_dir(root) / pc.PHASES_DIR_NAME / dir_name).glob(
            f"{padded}-PLAN.md")) + list((pc.physgo_dir(root) / pc.PHASES_DIR_NAME / dir_name).glob(
            "PLAN.md"))
        status_valid = True
        status = None
        status_exists = (pc.physgo_dir(root) / pc.PHASES_DIR_NAME / dir_name /
                         status_ops.PHASE_STATUS_FILENAME).is_file()
        try:
            status = status_ops.read_phase_status(root, num)
        except status_ops.StatusError:
            status_valid = False
        entry = {
            "phase_dir": phase_dir,
            "phase_number": num,
            "padded_phase": padded,
            "phase_meta_exists": meta_status in ("ok", "invalid"),
            "phase_meta_valid": meta_valid and (meta or {}).get("primary_type") in (
                "literature", "derivation", "computation", "general", None),
            "phase_type": (meta or {}).get("primary_type"),
            "has_plans": bool(plan_files),
            "status_exists": status_exists,
            "status_valid": status_valid,
            "status": status,
            "phase_completed": False,
        }
        arch = pc.phase_archive_info(root, num)
        if arch is not None:
            entry["phase_archived"] = True
            entry["archived_notice"] = arch["archived_notice"]
            entry["archive_verification_status"] = arch["verification_status"]
        # ENG-1/ENG-4（v1.0.0）：逐 plan 收口就绪（读侧派生；health/progress/
        # suggest-next/close 预检共用同一失效判断，不写盘）。
        readiness = {}
        plans = status.get("plans") if isinstance(status, dict) else None
        if isinstance(plans, dict):
            for key, pentry in plans.items():
                if not isinstance(key, str) or not isinstance(pentry, dict):
                    continue
                try:
                    readiness[key] = status_ops.assessment_readiness(
                        root, num, key, pentry)
                except Exception as exc:  # 读侧派生异常 → fail-closed 视为不可收口
                    readiness[key] = {"ready": False, "state": "error",
                                      "details": [str(exc)]}
        entry["acceptance_readiness"] = readiness
        # Part 6 W3a: archive projection (additive only for archived phases;
        # old projects keep the exact legacy snapshot shape).
        try:
            from . import archive_readers
            proj = archive_readers.phase_projection(root, num)
        except Exception:  # noqa: BLE001 - read-only projection is fail-soft here
            proj = None
        if proj and proj.get("phase_archived"):
            entry["phase_archived"] = True
            entry["archive_ref"] = proj.get("archive_ref")
            entry["archive_state"] = proj.get("archive_state")
            entry["verification_status"] = proj.get("verification_status")
            entry["unaccepted_archive"] = proj.get("unaccepted_archive")
            entry["restore_hint"] = proj.get("restore_hint")
        # 0.9.8（P0-ENG-04）：内容闭环派生状态（先于 phase_completed 注入）
        try:
            from . import content_alignment

            entry["content_alignment_status"] = \
                content_alignment.check_phase(root, num).get("status")
        except Exception:
            entry["content_alignment_status"] = None
        entry["phase_completed"] = na.phase_completed(entry)
        if entry.get("phase_archived"):
            from . import archive_render as _ar
            entry["phase_completed"] = _ar.phase_completed_projection(
                status if isinstance(status, dict) else {},
                archive_state=entry.get("archive_state"))
        phases_status.append(entry)
    return {
        "state_exists": state_exists,
        "state_json_valid": state_json_valid,
        "state_md_diverged": _state_md_diverged(root),
        "phases": phases,
        "phases_status": phases_status,
        "position": {"current_phase": position.get("current_phase")},
        "docs_deliverables": _docs_deliverables(root, phases),
    }


def build_snapshot(root: str | Path) -> dict:
    """公开 snapshot builder（P1-C01；`_snapshot` 兼容 alias）。"""
    return _snapshot(root)


def _state_md_diverged(root: str | Path) -> bool:
    """WF-01（fixup §3.6）：STATE.md ↔ state.json 分叉实值（state_ops 权威口径）。"""
    try:
        return bool(state_ops.state_validate(root).get("diverged"))
    except Exception:
        return False  # 结构损坏态由 1a fail-closed 承接，不在此误报


def _docs_deliverables(root: str | Path, phases: list[str]) -> list[dict]:
    """WF-01：实扫各 phase docs/ 交付文件（token 词典匹配文件名，递归一层内查找）。

    供 P8 全完成态 alternatives（tex_write）与 evidence 使用（规范 04 §8）。
    """
    out = []
    base = pc.physgo_dir(root)
    for dir_name in phases or []:
        num = dir_name.split("-", 1)[0]
        docs = base / pc.PHASES_DIR_NAME / dir_name / "docs"
        if not docs.is_dir():
            continue
        for f in sorted(docs.rglob("*")):
            if not f.is_file():
                continue
            name = f.name
            if any(p.match(name) for p in _DELIVERABLE_PATTERNS):
                out.append({"path": f"{base.name}/{pc.PHASES_DIR_NAME}/{dir_name}/docs/{name}",
                            "phase": num})
    return out


def _derive_type_status(entry: dict) -> str:
    """type_status 派生三态恒在（规范 01 §10）：loader 同源规则。

    ok = 文件合法且 primary_type 非 null；missing = 文件缺失或 primary_type null；
    invalid = 不可解析/schema_version 越界/primary_type 非法枚举。
    """
    if not entry["phase_meta_exists"]:
        return "missing"
    if not entry["phase_meta_valid"] or entry["phase_type"] not in (
            "literature", "derivation", "computation", "general"):
        return "missing" if entry["phase_type"] is None else "invalid"
    return "ok" if entry["phase_type"] else "missing"




def _nonfocus_notices(snapshot: dict, position: dict) -> list[dict]:
    """0.9-b5（fixup §4.5，F-1）：非焦点 phase 待办 notices[]——只呈现不改判定。

    扫描非焦点（≠ position.current_phase）phase 的 awaiting_acceptance / dirty，
    输出 {kind: "nonfocus_pending", phase, pending: [...], plans: [...]}；
    action_code/priority/evidence 一律不动（规范 04 焦点制判定权威不变）。
    """
    notices = []
    focus = (position or {}).get("current_phase")
    for e in snapshot.get("phases_status") or []:
        num = e.get("phase_number")
        if num is None or num == focus or e.get("status_exists") is not True                 or e.get("status_valid") is not True:
            continue
        if e.get("phase_archived") is True:
            notices.append({
                "kind": "archived_phase",
                "phase": pc.phase_normalize(str(num)),
                "phase_dir": e.get("phase_dir"),
                "archive_state": e.get("archive_state"),
                "restore_hint": e.get("restore_hint"),
                "requires_human": True,
                "write_allowed": False,
            })
            continue
        status = e.get("status") or {}
        plans = status.get("plans") if isinstance(status, dict) else None
        pending: list[str] = []
        plan_keys: list[str] = []
        if isinstance(status, dict) and isinstance(status.get("session"), dict)                 and status["session"].get("dirty") is True:
            pending.append("dirty")
        if isinstance(plans, dict):
            readiness = e.get("acceptance_readiness")
            readiness = readiness if isinstance(readiness, dict) else {}
            for key, entry in plans.items():
                if not isinstance(entry, dict):
                    continue
                state = (readiness.get(key) or {}).get("state")
                if state == "evidence_stale":
                    pending.append("evidence_stale")
                    plan_keys.append(key)
                elif na.closable_acceptance(entry, readiness.get(key)):
                    pending.append("awaiting_acceptance")
                    plan_keys.append(key)
                elif na.accepted(entry):
                    continue
                elif na.assessment_exists(entry):
                    pending.append("assessment_pending")
                    plan_keys.append(key)
        if pending:
            notices.append({"kind": "nonfocus_pending", "phase": num,
                            "phase_dir": e.get("phase_dir"),
                            "pending": sorted(set(pending)),
                            "plans": sorted(plan_keys)})
    return notices

def progress_json(root: str | Path) -> dict:
    """进度视图（v0.8.0 批 3 机器语义）：状态 + 机器判定 next_action（规范 04）。"""
    state = pc.read_state_json(root)
    position = state.get("position") if state else {}
    position = position if isinstance(position, dict) else {}
    snapshot = _snapshot(root)
    return {
        "mode": pc.project_mode(root),
        "position": position,
        "notices": _nonfocus_notices(snapshot, position),
        "phases": [{
            "dir": e["phase_dir"].rsplit("/", 1)[-1],
            "phase_number": e["phase_number"],
            "phase_type": e["phase_type"],
            "type_status": _derive_type_status(e),
            "has_plans": e["has_plans"],
            "phase_completed": e["phase_completed"],
            **({
                "phase_archived": True,
                "archive_ref": e.get("archive_ref"),
                "archive_state": e.get("archive_state"),
                "restore_hint": e.get("restore_hint"),
            } if e.get("phase_archived") is True else {}),
        } for e in snapshot["phases_status"]],
        "phase_count": len(snapshot["phases_status"]),
        "next_action": na.compute_next_action(snapshot),
    }


def suggest_next(root: str | Path) -> dict:
    """下一步建议（v0.8.0 批 3）：compute_next_action 机器判定 + 项目绑定 skill（catalog 校验）。"""
    state = pc.read_state_json(root)
    position = state.get("position") if state else {}
    position = position if isinstance(position, dict) else {}
    snapshot = _snapshot(root)
    bindings = pc.project_bindings(root)
    catalog_skills = []
    if CATALOG_PATH.is_file():
        try:
            catalog_skills = [s["name"] for s in
                              json.loads(CATALOG_PATH.read_text(encoding="utf-8"))["skills"]]
        except (OSError, ValueError, KeyError):
            catalog_skills = []
    return {
        "mode": pc.project_mode(root),
        "position": position,
        "notices": _nonfocus_notices(snapshot, position),
        "bindings": [b for b in bindings if b in catalog_skills],
        "next_action": na.compute_next_action(snapshot),
    }


# ─── Part7 S6.2：Part1 A5 canonical health/fix hooks + data providers ─────


_FIX_TOKEN_TTL_SECONDS = 600
_FIX_TOKEN_VERSION = 1
_HEALTH_CHECK_PROVIDERS: list = []
_PROVIDER_UNSAFE_KEYS = frozenset({
    "execute", "exec", "run", "callback", "callbacks", "command",
    "subprocess", "agent", "dispatch", "tool", "write", "write_fn",
    "write_callback", "shell", "eval", "invoke",
})


def register_health_checks(provider=None):
    """Register a read-only health check data provider (no callbacks/writes).

    Usable directly (``register_health_checks(fn)``) or as a decorator. The
    provider is called with ``root`` and may return a list of check dicts or a
    dict with ``checks``/``report_items``/``routing`` data only.
    """
    def _register(fn):
        if not callable(fn):
            raise ValueError("health check provider must be callable")
        if fn not in _HEALTH_CHECK_PROVIDERS:
            _HEALTH_CHECK_PROVIDERS.append(fn)
        return fn

    if provider is None:
        return _register
    return _register(provider)


def _provider_payload_unsafe(obj, path: str = "provider") -> str | None:
    if callable(obj):
        return f"{path}: callable/execution callback rejected"
    if isinstance(obj, dict):
        for key, value in obj.items():
            if str(key).lower() in _PROVIDER_UNSAFE_KEYS:
                return f"{path}.{key}: execution/write request rejected"
            bad = _provider_payload_unsafe(value, f"{path}.{key}")
            if bad:
                return bad
        return None
    if isinstance(obj, (list, tuple)):
        for idx, value in enumerate(obj):
            bad = _provider_payload_unsafe(value, f"{path}[{idx}]")
            if bad:
                return bad
        return None
    if isinstance(obj, (str, int, float, bool)) or obj is None:
        return None
    return f"{path}: non-data provider payload rejected"


def _collect_health_provider_data(root) -> tuple[list, list, list, list]:
    checks: list[dict] = []
    report_items: list[dict] = []
    routing: list[dict] = []
    errors: list[dict] = []
    for provider in tuple(_HEALTH_CHECK_PROVIDERS):
        try:
            payload = provider(root)
        except Exception as exc:  # noqa: BLE001
            errors.append({"check": "health provider",
                           "ok": False,
                           "detail": f"provider failed: {type(exc).__name__}: {exc}"})
            continue
        bad = _provider_payload_unsafe(payload)
        if bad is not None:
            errors.append({"check": "health provider",
                           "ok": False,
                           "detail": bad,
                           "error_code": "invalid_health_provider_payload"})
            continue
        if isinstance(payload, list):
            payload = {"checks": payload}
        if not isinstance(payload, dict):
            errors.append({"check": "health provider", "ok": False,
                           "detail": "provider returned non-data payload"})
            continue
        for c in payload.get("checks") or []:
            if isinstance(c, dict) and "check" in c:
                checks.append({"check": str(c["check"]),
                               "ok": bool(c.get("ok")),
                               "detail": c.get("detail", "")})
        for item in payload.get("report_items") or []:
            if isinstance(item, dict):
                report_items.append(item)
        for route in payload.get("routing") or []:
            if isinstance(route, dict):
                routing.append(route)
    return checks, report_items, routing, errors


def _canonical_json(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"))


def _sha256_text(text: str) -> str:
    import hashlib
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _fix_token_payload(plan: dict) -> dict:
    import time
    return {
        "v": _FIX_TOKEN_VERSION,
        "target": "PhysGo/STATE.md",
        "kind": "state_mirror",
        "owner": "state_ops",
        "before_sha256": plan["before_sha256"],
        "proposed_after_sha256": plan["proposed_after_sha256"],
        "state_sha256": plan["state_sha256"],
        "expires_at": int(time.time()) + _FIX_TOKEN_TTL_SECONDS,
    }


def _fix_token_sign(payload: dict) -> str:
    return _sha256_text(_canonical_json(payload) + "|physgo-health-fix-v1")


def _fix_token_encode(payload: dict) -> str:
    import base64
    doc = dict(payload)
    doc["sig"] = _fix_token_sign(payload)
    raw = _canonical_json(doc).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _fix_token_decode(token: str) -> tuple[dict | None, str | None]:
    import base64
    import time
    if not isinstance(token, str) or not token \
            or any(c.isspace() for c in token):
        return None, "confirmation_stale"
    try:
        pad = "=" * (-len(token) % 4)
        doc = json.loads(base64.urlsafe_b64decode(token + pad).decode("utf-8"))
    except Exception:  # noqa: BLE001
        return None, "confirmation_stale"
    if not isinstance(doc, dict) or doc.get("v") != _FIX_TOKEN_VERSION:
        return None, "confirmation_stale"
    sig = doc.get("sig")
    payload = {k: v for k, v in doc.items() if k != "sig"}
    if not isinstance(sig, str) or sig != _fix_token_sign(payload):
        return None, "confirmation_stale"
    exp = payload.get("expires_at")
    if not isinstance(exp, int) or time.time() > exp:
        return None, "confirmation_stale"
    if payload.get("target") != "PhysGo/STATE.md" \
            or payload.get("kind") != "state_mirror" \
            or payload.get("owner") != "state_ops":
        return None, "confirmation_stale"
    return payload, None


def _proposed_mirror(root: str | Path) -> dict:
    """Pure read-only proposal via state_rebuild_mirror(proposal_only=True)."""
    try:
        proposal = state_ops.state_rebuild_mirror(root, proposal_only=True)
    except Exception as exc:  # noqa: BLE001
        return {"error_code": getattr(exc, "error_code", None)
                or HEALTH_FIX_BLOCKED,
                "error": f"{type(exc).__name__}: {exc}"}
    return {
        "before_sha256": proposal.get("before_sha256"),
        "proposed_after_sha256": proposal.get("proposed_after_sha256"),
        "state_sha256": proposal.get("state_sha256"),
        "changed": bool(proposal.get("changed")),
    }


def _health_fix_preview(root: str | Path) -> dict:
    if pc.state_json_status(root) != "ok":
        return {"error_code": HEALTH_FIX_BLOCKED,
                "error": "state.json missing/invalid; no deterministic owner fix",
                "fix_plan": [], "confirmation_token": None}
    try:
        validation = state_ops.state_validate(root)
    except Exception as exc:  # noqa: BLE001
        return {"error_code": HEALTH_FIX_BLOCKED, "error": str(exc),
                "fix_plan": [], "confirmation_token": None}
    issues = list(validation.get("issues") or [])
    if validation.get("legacy_mode"):
        hard_issues = [
            i for i in issues
            if "STATE.md missing" in i
            or (("state.json" in i or "position." in i) and "STATE.md" not in i)
        ]
    else:
        # fail-closed: any non-legacy structural/validation issue (schema/ID/
        # current_synthesis/provider...) blocks --fix before a token is issued;
        # STATE.md mirror-region issues remain repairable by state_rebuild_mirror.
        def _mirror_issue(text: str) -> bool:
            return text.startswith("STATE.md ") \
                or text.startswith("PhysGo/STATE.md ")
        hard_issues = [i for i in issues if not _mirror_issue(i)]
        try:
            provider = state_ops.part7_health_checks(root)
            hard_issues.extend(
                f"provider check failed: {c.get('check')}: {c.get('detail')}"
                for c in (provider.get("checks") or [])
                if isinstance(c, dict) and c.get("ok") is False)
        except Exception as exc:  # noqa: BLE001
            hard_issues.append(f"provider health check failed: {exc}")
    if hard_issues:
        return {"error_code": HEALTH_FIX_BLOCKED,
                "error": "state_validate issues require manual/semantic route: "
                         + "; ".join(hard_issues[:3]),
                "fix_plan": [], "confirmation_token": None}
    proposed = _proposed_mirror(root)
    if proposed.get("error_code"):
        return {"fix_plan": [], "confirmation_token": None, **proposed}
    if not proposed.get("changed") \
            or proposed["before_sha256"] == proposed["proposed_after_sha256"]:
        return {"fix_plan": [], "confirmation_token": None}
    plan = {
        "target": "PhysGo/STATE.md", "relpath": "PhysGo/STATE.md",
        "kind": "state_mirror", "owner": "state_ops",
        "before_sha256": proposed["before_sha256"],
        "proposed_after_sha256": proposed["proposed_after_sha256"],
        "state_sha256": proposed["state_sha256"],
    }
    payload = _fix_token_payload(plan)
    plan_out = dict(plan)
    plan_out["expires_at"] = payload["expires_at"]
    return {"fix_plan": [plan_out],
            "confirmation_token": _fix_token_encode(payload)}


def _health_fix_revalidate(root_path: Path, payload: dict) -> dict | None:
    """Read-only lock-internal/pre-lock revalidation for health confirm."""
    try:
        state_ops._raise_owner_barrier(root_path, ["PhysGo/STATE.md"])
        state_ops._check_owner_phase(root_path, ["PhysGo/STATE.md"])
    except Exception as exc:  # noqa: BLE001
        return {"ok": False,
                "error_code": getattr(exc, "error_code", None)
                or "E_WAL_PENDING",
                "error": str(exc)}
    proposed = _proposed_mirror(root_path)
    if proposed.get("error_code"):
        return {"ok": False, "error_code": HEALTH_FIX_BLOCKED,
                "error": proposed.get("error", HEALTH_FIX_BLOCKED)}
    try:
        validation = state_ops.state_validate(root_path)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error_code": HEALTH_FIX_BLOCKED,
                "error": str(exc)}
    blocking_issues = [
        i for i in (validation.get("issues") or [])
        if not (i.startswith("STATE.md ")
                or i.startswith("PhysGo/STATE.md "))]
    if not validation.get("legacy_mode") and blocking_issues:
        return {"ok": False, "error_code": HEALTH_FIX_BLOCKED,
                "error": "state structural issues appeared before confirm; "
                         "zero write: " + "; ".join(blocking_issues[:3])}
    if proposed["before_sha256"] != payload["before_sha256"] \
            or proposed["proposed_after_sha256"] \
            != payload["proposed_after_sha256"] \
            or proposed["state_sha256"] != payload["state_sha256"]:
        return {"ok": False,
                "error_code": HEALTH_FIX_CONFIRMATION_STALE,
                "error": "before/state/plan hashes changed since token"}
    return None


def _health_fix_apply(root: str | Path, token: str) -> dict:
    from . import tx_lock
    root_path = Path(root).resolve()
    payload, err = _fix_token_decode(token)
    if err or payload is None:
        return {"ok": False, "error_code": HEALTH_FIX_CONFIRMATION_STALE,
                "error": "confirmation token invalid/expired/tampered; zero write"}
    # Read-only pre-lock revalidation: deterministic rejects avoid creating a
    # lock file at all; the lock-internal recheck below still guards TOCTOU.
    pre = _health_fix_revalidate(root_path, payload)
    if pre is not None:
        return pre
    try:
        with tx_lock.project_lock(root_path):
            locked = _health_fix_revalidate(root_path, payload)
            if locked is not None:
                return locked
            md = root_path / "PhysGo" / "STATE.md"
            original = md.read_bytes() if md.is_file() else b""
            try:
                res = state_ops.state_rebuild_mirror(root_path, apply=True)
            except Exception as exc:  # noqa: BLE001
                code = getattr(exc, "error_code", None) or HEALTH_FIX_BLOCKED
                return {"ok": False, "error_code": code, "error": str(exc)}
            after = md.read_bytes() if md.is_file() else b""
            after_sha = _sha256_text(after.decode("utf-8"))
            if after_sha != payload["proposed_after_sha256"]:
                return {"ok": False, "error_code": HEALTH_FIX_BLOCKED,
                        "error": "readback mismatch after state rebuild"}
            backup_path = None
            log_path = root_path / "PhysGo" / ".physgo-tmp" / "write-log.jsonl"
            log_entry = None
            try:
                entries = [json.loads(ln) for ln in
                           log_path.read_text(encoding="utf-8").splitlines()
                           if ln.strip()] if log_path.is_file() else []
                if entries:
                    log_entry = entries[-1]
                    backup_val = log_entry.get("backup")
                    backup_path = (backup_val.get("path")
                                   if isinstance(backup_val, dict) else backup_val)
            except (OSError, ValueError):
                log_entry = None
            # Real canonical section_ops exposes the operation-log primitive;
            # append the canonical state_rebuild_mirror entry (test stubs may
            # omit the private helper and already log the owner write).
            try:
                from . import section_ops
                append_log = getattr(section_ops, "_append_operation_log", None)
                if callable(append_log) and backup_path:
                    entry = {
                        "at": datetime.datetime.now().astimezone().isoformat(
                            timespec="seconds"),
                        "target": "state_md", "relpath": "PhysGo/STATE.md",
                        "section": "state_mirror",
                        "before_sha256": payload["before_sha256"],
                        "after_sha256": after_sha,
                        "backup": str(backup_path),
                        "actor": "physgo health --fix",
                        "plan_id": None,
                        "operation": "state_rebuild_mirror",
                        "result": "ok",
                    }
                    log_path, entry_sha = append_log(root_path, entry)
                    log_entry = {**entry, "entry_sha256": entry_sha}
            except Exception:  # noqa: BLE001
                pass
            if backup_path is None:
                return {"ok": False, "error_code": HEALTH_FIX_BLOCKED,
                        "error": "missing canonical backup after state rebuild"}
            if original is None:
                original = b""
            return {
                "ok": True, "written": True, "fix_applied": True,
                "target": "PhysGo/STATE.md",
                "before_sha256": payload["before_sha256"],
                "after_sha256": after_sha,
                "backup": {"path": backup_path} if backup_path else None,
                "log": {"path": str(log_path), "entry": log_entry}
                if log_entry else None,
                "readback": {"ok": True, "sha256": after_sha},
                "state_rebuild": res,
            }
    except (ValueError, OSError) as exc:
        return {"ok": False, "error_code": HEALTH_FIX_BLOCKED, "error": str(exc)}


def health_check(root: str | Path, *, fix: bool = False,
                 confirm: str | None = None) -> dict:
    """Canonical two-phase health check (read-only unless confirm token valid).

    fix=False/confirm=None: read-only checks + report_items + routing[]; zero
    write/no lock. fix=True/confirm=None: returns fix_plan[] + confirmation_token
    (zero write). fix=True/confirm=TOKEN: lock + WAL barrier + same-owner
    `state_ops.state_rebuild_mirror` only + shared primitive backup/readback/log.
    """
    if fix:
        from . import archive_tx
        try:
            archive_tx.assert_archive_write_allowed(
                root, pc.physgo_dir(root) / pc.STATE_MD_FILENAME)
        except archive_tx.ArchiveTxError as exc:
            return {
                "valid": False,
                "checks": [{
                    "check": "archive WAL/read-only barrier",
                    "ok": False,
                    "detail": exc.message,
                }],
                "report_items": [],
                "error_code": exc.error_code,
                "error": exc.message,
            }
    checks = []
    report_items: list[dict] = []
    routing: list[dict] = []
    legacy_mode = False
    status = pc.state_json_status(root)
    checks.append({"check": "state.json", "ok": status == "ok",
                   "detail": status})
    fix_outcome: dict = {}
    if status == "ok":
        validation = state_ops.state_validate(root)
        legacy_mode = bool(validation.get("legacy_mode"))
        if legacy_mode:
            checks.append({"check": "state↔STATE.md 一致性", "ok": True,
                           "detail": "legacy report-only (no auto rewrite)"})
            checks.append({"check": "state 结构校验 (state_validate)",
                           "ok": True,
                           "detail": "legacy report-only (no auto rewrite)"})
            for d in validation.get("divergences") or []:
                report_items.append({
                    "check": "part7_legacy_state_mirror",
                    "detail": f"legacy STATE.md divergence (report-only): {d}",
                    "evidence": ["PhysGo/STATE.md"],
                    "legacy_report_only": True,
                })
            for issue in validation.get("issues") or []:
                report_items.append({
                    "check": "part7_legacy_state_validate",
                    "detail": f"legacy compatibility issue (report-only): {issue}",
                    "evidence": ["PhysGo/state.json"],
                    "legacy_report_only": True,
                })
        else:
            checks.append({"check": "state↔STATE.md 一致性",
                           "ok": not validation["divergences"],
                           "detail": validation["divergences"] or "一致"})
            checks.append({"check": "state 结构校验 (state_validate)",
                           "ok": not validation["issues"],
                           "detail": validation["issues"] or "结构合法"})
            if validation["divergences"]:
                routing.append({
                    "kind": "deterministic_owner", "route": "sync-state",
                    "target": "PhysGo/STATE.md", "owner": "state_ops",
                    "items": list(validation["divergences"]),
                    "next_step": "physgo state rebuild-mirror（只读确认后）",
                })
    if legacy_mode and not pc.state_md_exists(root):
        checks.append({"check": "STATE.md", "ok": True,
                       "detail": "legacy missing (report-only; no auto rewrite)"})
        report_items.append({
            "check": "part7_legacy_state_md",
            "detail": "legacy project missing STATE.md (report-only)",
            "evidence": ["PhysGo/STATE.md"],
            "legacy_report_only": True,
        })
    else:
        checks.append({"check": "STATE.md", "ok": pc.state_md_exists(root),
                       "detail": "存在" if pc.state_md_exists(root) else "缺失"})
    mode = pc.project_mode(root)
    if mode == "standard" and not pc.roadmap_exists(root):
        checks.append({"check": "ROADMAP.md", "ok": False,
                       "detail": "标准模式缺 ROADMAP"})
    elif mode == "standard":
        checks.append({"check": "ROADMAP.md", "ok": True, "detail": "存在"})
    else:
        checks.append({"check": "ROADMAP.md", "ok": True,
                       "detail": "自由模式不需要"})

    phases_dir = pc.physgo_dir(root) / pc.PHASES_DIR_NAME
    for dir_name in sorted(pc.list_phases(root) or []):
        num = dir_name.split("-", 1)[0]
        meta_status = status_ops.meta_file_status(root, num)
        meta_detail = {"ok": "存在",
                       "missing": "缺失（类型待补录：physgo phase set-type）",
                       "invalid": "损坏/非法枚举（schema_version/primary_type/subtypes）"}[meta_status]
        checks.append({"check": f"phase {num} 类型元数据 (.physgo-phase.json)",
                       "ok": meta_status == "ok", "detail": meta_detail})
        status_status = status_ops.status_file_status(root, num)
        if status_status == "invalid":
            checks.append({"check": f"phase {num} 状态文件 (.physgo-status.json)",
                           "ok": False,
                           "detail": "损坏/结构非法（fail-closed）"})
        if meta_status == "ok":
            report_items.extend(_plan_declaration_reports(
                root, num, dir_name, phases_dir / dir_name))
            report_items.extend(_summary_divergence_reports(
                root, num, dir_name, phases_dir / dir_name))
        report_items.extend(_plan_keys_declared_reports(
            root, num, dir_name, phases_dir / dir_name))
    residue = _phase_tx_residue_reports(root)
    if residue:
        report_items.extend(residue)
    checks.extend(_close_wal_health_checks(root))
    try:
        wal_hits = state_ops._fallback_wal_pending(root)
    except Exception as exc:  # noqa: BLE001
        wal_hits = []
        checks.append({"check": "WAL pending barrier", "ok": False,
                       "detail": f"WAL scan failed: {type(exc).__name__}: {exc}"})
    if wal_hits:
        checks.append({
            "check": "WAL pending barrier",
            "ok": False,
            "detail": "E_WAL_PENDING: " + "; ".join(
                f"{h['kind']} WAL {'corrupt' if h.get('corrupt') else 'pending'}: "
                f"{h['path']}" for h in wal_hits[:5]),
        })
    try:
        from . import content_alignment
        ca = content_alignment.check_project(root)
        divergent = {ph: r for ph, r in (ca.get("phases") or {}).items()
                     if r.get("status") == "divergent"}
        if divergent:
            detail = "; ".join(
                f"phase {ph}: {r['findings'][0]['detail']}"
                for ph, r in sorted(divergent.items()) if r.get("findings"))
            if legacy_mode:
                checks.append({"check": "内容闭环 (content alignment)",
                               "ok": True,
                               "detail": "legacy report-only: "
                                         + (detail or "存在内容分叉")})
                report_items.append({
                    "check": "part7_legacy_content_alignment",
                    "detail": detail or "legacy content alignment divergence",
                    "evidence": ["PhysGo/state.json"],
                    "legacy_report_only": True,
                })
            else:
                checks.append({"check": "内容闭环 (content alignment)",
                               "ok": False, "detail": detail or "存在内容分叉"})
        else:
            checks.append({"check": "内容闭环 (content alignment)",
                           "ok": True, "detail": "aligned"})
        for r in (ca.get("phases") or {}).values():
            for f in r.get("findings") or []:
                if f.get("level") != "blocker":
                    report_items.append({"check": f.get("check"),
                                         "detail": f.get("detail"),
                                         "evidence": f.get("evidence") or []})
    except Exception as exc:  # noqa: BLE001
        checks.append({"check": "内容闭环 (content alignment)", "ok": False,
                       "detail": f"检查异常：{exc}"})
    if not legacy_mode:
        try:
            semantic_items = []
            for ph, r in sorted((ca.get("phases") or {}).items()):
                for finding in r.get("findings") or []:
                    semantic_items.append({
                        "phase": ph, "check": finding.get("check"),
                        "level": finding.get("level"),
                        "detail": finding.get("detail"),
                    })
            if semantic_items:
                routing.append({
                    "kind": "semantic", "route": "content-review",
                    "target": "phy-content-review",
                    "owner": "phy-content-review",
                    "items": semantic_items,
                    "next_step": "内容审查只读复核（report-only；不自动改）",
                })
        except Exception:  # noqa: BLE001
            pass

    # Part7 canonical registered deterministic read-only checks (data only)
    p_checks, p_reports, p_routing, p_errors = \
        _collect_health_provider_data(root)
    checks.extend(p_checks)
    checks.extend(p_errors)
    report_items.extend(p_reports)
    routing.extend(p_routing)

    # Part 6 W3b: archive package/pointer/state health checks (read-only,
    # never auto-fix/archive/summarize; --fix only delegates legacy state fix).
    try:
        from . import archive_readers
        arc = archive_readers.archive_health_checks(root)
        checks.extend(arc.get("checks") or [])
        report_items.extend(arc.get("report_items") or [])
    except Exception as exc:  # noqa: BLE001 - health fail-closed
        checks.append({
            "check": "archive health checks",
            "ok": False,
            "detail": f"archive health check failed: {exc}",
        })
    ok = all(c["ok"] for c in checks)
    result = {"mode": mode, "valid": ok, "checks": checks}
    if report_items:
        result["report_items"] = report_items

    # docs audit read-only summary (Part1 A5 canonical surface)
    try:
        from . import doc_ops
        ds = doc_ops.docs_status(root)
        result["docs_summary"] = ds
        summary = ds.get("summary") or {}
        if summary.get("unknowns") or summary.get("unchecked"):
            routing.append({
                "kind": "other", "route": "report-only", "target": "docs",
                "owner": "doc_ops",
                "items": [{"check": "docs_unknowns",
                           "unknowns": summary.get("unknowns", 0),
                           "unchecked": summary.get("unchecked", 0)}],
                "next_step": "人工核对 docs audit unchecked/unknowns（只读报告）",
            })
    except Exception as exc:  # noqa: BLE001
        result["docs_summary"] = {"ok": False, "error": str(exc)}

    for item in report_items:
        check = str(item.get("check") or "report")
        if item.get("legacy_report_only") is True:
            kind, route, owner = "other", "report-only", "state_ops"
            next_step = "legacy 只报告；不自动迁移/不改写，需逐项目 T4 批准"
        elif check in ("plan_declaration", "summary_divergence",
                       "plan_keys_declared", "part7_archive_pointer"):
            kind, route, owner = "deterministic_owner", "sync-state", "state_ops"
            next_step = "physgo state rebuild-mirror / phase sync-plan（只读确认后）"
        elif check in ("content_alignment", "promotion", "evidence_stale",
                       "part7_current_synthesis"):
            kind, route, owner = "semantic", "content-review", "phy-content-review"
            next_step = "内容审查只读复核（report-only；不自动改）"
        elif check in ("phase_tx_residue", "wal_pending", "close_wal"):
            kind, route, owner = "deterministic_owner", "sync-state", "phase_ops"
            next_step = "physgo phase recover（dry-run 确认后 --apply）"
        elif check == "part7_state_schema":
            kind, route, owner = "deterministic_owner", "sync-state", "state_ops"
            next_step = "修复 state.json 结构后 state rebuild-mirror"
        else:
            kind, route, owner = "other", "report-only", "owner"
            next_step = "人工核对（report-only）"
        routing.append({
            "kind": kind, "route": route,
            "target": item.get("phase_dir") or item.get("path") or "project",
            "owner": owner, "items": [item], "next_step": next_step,
        })
    # canonicalize provider routing entries (data only)
    clean_routing = []
    for entry in routing:
        if not isinstance(entry, dict):
            continue
        kind = entry.get("kind")
        route = entry.get("route")
        if kind not in ("deterministic_owner", "semantic", "owner",
                        "part2_minimal", "other"):
            kind = "other"
        if route not in ("sync-state", "content-review", "owner",
                         "part2_minimal", "report-only", "other"):
            route = "report-only"
        target = entry.get("target", "project")
        owner = entry.get("owner", "owner")
        if kind == "semantic" and route == "content-review":
            target = "phy-content-review"
            owner = "phy-content-review"
        clean_routing.append({
            "kind": kind, "route": route,
            "target": target,
            "owner": owner,
            "items": list(entry.get("items") or []),
            "next_step": entry.get("next_step", ""),
        })
    result["routing"] = clean_routing

    if fix and confirm is None:
        preview = _health_fix_preview(root)
        result["fix_plan"] = preview.get("fix_plan", [])
        result["confirmation_token"] = preview.get("confirmation_token")
        if preview.get("error_code"):
            result["error_code"] = preview["error_code"]
            result["error"] = preview.get("error", "")
            result["valid"] = False
    if confirm is not None and not fix:
        result["valid"] = False
        result["error_code"] = HEALTH_FIX_CONFIRMATION_STALE
        result["error"] = "--confirm requires --fix; zero write"
    elif confirm is not None:
        fix_outcome = _health_fix_apply(root, confirm)
        if fix_outcome.get("ok"):
            try:
                validation_after = state_ops.state_validate(root)
                for chk in checks:
                    if chk.get("check") == "state↔STATE.md 一致性":
                        chk["ok"] = not validation_after["divergences"]
                        chk["detail"] = validation_after["divergences"] or "一致"
                    elif chk.get("check") == "state 结构校验 (state_validate)":
                        chk["ok"] = not validation_after["issues"]
                        chk["detail"] = validation_after["issues"] or "结构合法"
                    elif chk.get("check") == "STATE.md":
                        chk["ok"] = pc.state_md_exists(root)
                        chk["detail"] = ("存在" if chk["ok"] else "缺失")
                result["valid"] = all(c["ok"] for c in checks)
            except Exception:  # noqa: BLE001
                result["valid"] = False
            result["remaining_failing_checks"] = [
                c for c in checks if not c.get("ok")]
            result["fix_applied"] = True
            result["fix_result"] = fix_outcome
        else:
            result["valid"] = False
            result["error_code"] = fix_outcome.get(
                "error_code", HEALTH_FIX_BLOCKED)
            result["error"] = fix_outcome.get("error", "fix blocked")
            result["fix_result"] = fix_outcome
    return result


def _plan_declaration_reports(root, num, dir_name, phase_dir) -> list[dict]:
    """PLAN 声明行与 .physgo-phase.json 不一致 → 报告项（0.9-b1 起统一走 plan_parser）。"""
    meta = status_ops.read_phase_meta(root, num)
    if meta is None or not meta.get("primary_type"):
        return []
    padded = pc.phase_normalize(num)
    plan_path = phase_dir / f"{padded}-PLAN.md"
    if not plan_path.is_file():
        return []
    from .plan_parser import parse_phase_plan

    parsed = parse_phase_plan(root, num)
    declared = parsed.get("type_decl", {}).get("primary_type")
    if parsed.get("parsed") and declared is not None \
            and parsed.get("declaration_consistent") is False:
        return [{"check": "plan_declaration", "phase_dir": f"PhysGo/phases/{dir_name}",
                 "detail": f"PLAN 声明 primary_type={declared!r} ≠ .physgo-phase.json "
                           f"primary_type={meta.get('primary_type')!r}",
                 "evidence": [f"PhysGo/phases/{dir_name}/{padded}-PLAN.md",
                              f"PhysGo/phases/{dir_name}/.physgo-phase.json#primary_type"]}]
    return []


def _summary_divergence_reports(root, num, dir_name, phase_dir) -> list[dict]:
    """SUMMARY ↔ .physgo-status.json 分叉（机器权威，只报告；fixup §3.7）：
    方向 1 = SUMMARY 小节对应 plan 在 status 无登记；方向 2 = 已拍板 plan 缺 SUMMARY 小节。"""
    reports = []
    padded = pc.phase_normalize(num)
    summary_path = phase_dir / f"{padded}{pc.SUMMARY_SUFFIX}"
    if not summary_path.is_file():
        return []
    status_file = phase_dir / status_ops.PHASE_STATUS_FILENAME
    if not status_file.is_file():
        return []
    try:
        status = status_ops.read_phase_status(root, num)
        summary_text = summary_path.read_text(encoding="utf-8", errors="ignore")
    except (status_ops.StatusError, OSError):
        return []
    plan_keys = status.get("plans") or {}
    sections = set()
    for m in re.finditer(r"^##\s+([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)", summary_text, re.M):
        sections.add(f"{pc.phase_normalize(m.group(1))}-{int(m.group(2)):02d}")
    for key in sorted(sections - set(plan_keys)):
        reports.append({"check": "summary_divergence", "phase_dir": f"PhysGo/phases/{dir_name}",
                        "detail": f"SUMMARY 含未登记 plan 小节 {key}（.physgo-status.json 无该键）",
                        "evidence": [f"PhysGo/phases/{dir_name}/{padded}-SUMMARY.md#{key}",
                                     f"PhysGo/phases/{dir_name}/.physgo-status.json#plans"]})
    accepted_keys = sorted(k for k, e in plan_keys.items()
                           if isinstance(e, dict) and e.get("acceptance")
                           and e["acceptance"].get("accepted_by_user") is True
                           and e["acceptance"].get("stale") is not True)
    for key in accepted_keys:
        if key not in sections:
            reports.append({"check": "summary_divergence", "phase_dir": f"PhysGo/phases/{dir_name}",
                            "detail": f"机器已拍板 {key} 但 SUMMARY 缺小节（镜像未跟上）",
                            "evidence": [f"PhysGo/phases/{dir_name}/.physgo-status.json#plans.{key}.acceptance"]})
    return reports


def _plan_keys_declared_reports(root, num, dir_name, phase_dir) -> list[dict]:
    """status.plans 含 PLAN 未声明键（存量 ghost，0.9.5-b3 B10）：只报告不改。

    ghost 影响：next_action.phase_completed 遍历全部 plans.values()，
    未 accepted 的 ghost 会卡死 phase 完成判定；assessment 写口已禁新 ghost
    （undeclared_plan），本检查负责把存量暴露出来（人工核对/迁移处理）。
    """
    status_file = phase_dir / status_ops.PHASE_STATUS_FILENAME
    if not status_file.is_file():
        return []
    try:
        status = status_ops.read_phase_status(root, num)
    except status_ops.StatusError:
        return []
    plans = status.get("plans") or {}
    if not isinstance(plans, dict) or not plans:
        return []
    from .plan_parser import parse_phase_plan

    parsed = parse_phase_plan(root, num)
    if not parsed.get("parsed"):
        return []
    declared = set(parsed.get("declared_plans") or [])
    if not declared:
        return []  # 旧式叙事 PLAN（无 NN-MM 小节）→ 不做声明比对
    padded = pc.phase_normalize(num)
    reports = []
    for key in sorted(set(plans) - declared):
        reports.append({"check": "plan_keys_declared",
                        "phase_dir": f"PhysGo/phases/{dir_name}",
                        "detail": f"status.plans 含 PLAN 未声明键 {key}"
                                  f"（存量 ghost；新 ghost 已被 assessment 写口拒绝，"
                                  f"旧 ghost 会阻塞 phase 完成判定——请核对/清理）",
                        "evidence": [f"PhysGo/phases/{dir_name}/.physgo-status.json#plans.{key}",
                                     f"PhysGo/phases/{dir_name}/{padded}-PLAN.md"]})
    return reports


def _phase_tx_residue_reports(root) -> list[dict]:
    """0.9.6-b5：遗留 WAL/purge marker 检出（只报告，不自动修）。"""
    try:
        from . import phase_ops
        residue = phase_ops.phase_tx_residue(root)
    except Exception as exc:
        # 复核 P2-3：扫描自身异常 → fail-closed 报告（静默报零残留 = 假健康）
        return [{"check": "phase_tx_residue",
                 "detail": f"残留扫描失败（fail-closed）：{type(exc).__name__}: {exc}",
                 "evidence": []}]
    if not residue:
        return []
    kinds = {"wal": "WAL journal", "close_wal": "close WAL journal",
             "purge_marker": "purge cleanup marker",
             "purge_staging": "purge 暂存目录", "renumber_staging": "重编号暂存目录"}
    detail = "; ".join(f"{kinds.get(r['kind'], r['kind'])} {r['path']}"
                       for r in residue[:5])
    if len(residue) > 5:
        detail += f" …共 {len(residue)} 项"
    return [{"check": "phase_tx_residue",
             "detail": f"遗留 {len(residue)} 项事务残留（崩溃未收敛）：{detail}"
                       "——收敛：先 physgo phase recover（dry-run 确认残留），"
                       "再 physgo phase recover --apply",
             "evidence": [r["path"] for r in residue[:5]]}]


def _close_wal_health_checks(root: str | Path) -> list[dict]:
    """v1.1.0 A3-1（C05）：pending close/phase/archive WAL → blocker（invalid）。"""
    try:
        from . import wal_guard
        scan = getattr(wal_guard, "_scan_pending_wal", None)
        if callable(scan):
            records = scan(root, kinds=("close", "phase", "archive"))
        else:
            records = state_ops._fallback_wal_pending(root)
    except Exception as exc:
        return [{"check": "WAL 残留扫描", "ok": False,
                 "detail": f"残留扫描失败（fail-closed）："
                           f"{type(exc).__name__}: {exc}"}]
    if not records:
        return []
    detail = "; ".join(
        f"{r['kind']} WAL {'corrupt/不可读' if r['corrupt'] else 'pending'}: "
        f"{r['path']}" for r in records[:5])
    if len(records) > 5:
        detail += f" …共 {len(records)} 项"
    return [{"check": "pending WAL (close/phase/archive)", "ok": False,
             "detail": f"未收敛 WAL（E_WAL_PENDING）：{detail}"
                       "；写入口将 fail-closed 零字节"}]


def _auto_fix_divergences(root: str | Path, divergences: list[dict]) -> None:
    """以 state.json 为权威修复 STATE.md 镜像分叉（0.9.6-b4 单一实现源）。

    委托 state rebuild-mirror（apply 收敛五机器区：CP 标量行投影 + 四列表区
    有序收敛；占位清理；legacy 行不动）——旧实现只修 CP 标量行，列表区
    （Decisions/IR/OQ/PT）分叉无法由 health --fix 收敛。
    """
    state_ops.state_rebuild_mirror(root, apply=True)


def help_index(*, all_: bool = False, command: str | None = None) -> dict:
    commands = {
        "load": "载荷加载（A 型 skill 统一载荷面）",
        "list": "列出可用视图",
        "paths": "安装路径 JSON（全局命令，规范 10 §A）",
        "project": "项目骨架（init：双模式，new-project 本地版）",
        "state": "state.json/STATE.md 读写（get/patch/update/add-decision/set-open-questions/set-pending-todos/record-session/validate/rebuild-mirror/set-project-contract）",
        "phase": "phase 生命周期（add/insert/remove/list/next-decimal/resolve/refs/assign-id/migrate-ghosts/recover；v0.8.0 + set-type；add/insert 支持 --type/--subtype）",
        "contract": "contract 校验与对齐（validate/alignment-summary）",
        "convention": "约定读写（list/set/vocabulary）",
        "result": "中间结果（add/show/search/persist）",
        "roadmap": "ROADMAP 解析（analyze）",
        "summary-extract": "SUMMARY frontmatter 提取",
        "git": "git 提交（commit/pre-check）",
        "proof-redteam": "红队审计骨架/终审/校验（skeleton/finalize/validate）",
        "review": "审稿包确定性校验（status/validate；--json/--response）",
        "run-plan": "编排启动门/运行记录（resolve/init/status；只认 phase PLAN + 可选同名 CODE-PLAN/PHYSICS-BRIEF）",
        "server": ("服务器操作门（plan/approve/run/update-md/check/status；"
                   "旧 record 机械只读拒绝；纯本地，无 exec/compact；"
                   "procedural 边界：仅受管入口约束，非 OS 级隔离/硬门）"),
        "config": "配置读取（get）",
        "progress": "进度视图（json）",
        "suggest-next": "下一步建议",
        "health": "项目体检（[--fix]）",
        "archive": "受控归档事务（plan/phase plan/history plan/apply/verify/list/show/recover；禁词参数拒绝）",
        "timestamp": "时间戳（full/date）",
        "help": "本索引",
    }
    if command:
        return {"command": command, "description": commands.get(command)}
    return {"commands": commands if all_ else dict(list(commands.items())[:8]),
            "note": "使用 physgo help --all 查看全部" if not all_ else None}


# Part7 S6.2: register deterministic read-only Part7 health checks via A5 hook.
register_health_checks(state_ops.part7_health_checks)
