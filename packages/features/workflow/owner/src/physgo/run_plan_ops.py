"""run_plan_ops — /phy-run-plan 的确定性启动门与运行记录（addendum-1 §4）。

只做机器可判定的事，不派发、不写项目状态：

- `resolve(root, plan_key)`：只认 phase `PLAN` 的 `NN-MM` 小节 + 可选的同名
  `CODE-PLAN.md` / `PHYSICS-BRIEF.md`；返回基线 hash、批准状态、歧义与错误。
- `init(root, plan_key)`：在 `<phase_work_dir>/run/<NN-MM>/RUN-STATE.json` 写基线；
  已存在时默认拒绝（续跑走 status，不覆盖）。
- `status(root, plan_key)`：重算基线并报漂移；返回 cursor/dispatches/checkpoints，
  **不读** `PhysGo/DEFICIENCIES.md`（它不是状态来源）。

路径规则见 docs/specs/08-artifact-paths-archiving.md §2.5/§2.6。
stdlib only；不做网络/子代理调用。
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
from datetime import datetime
from pathlib import Path

from . import section_ops
from . import approval
from . import plan_id
from . import plan_parser
from . import project_context as pc
from . import tx_lock
from . import wal_guard

SCHEMA_VERSION = 1
RUN_STATE_NAME = "RUN-STATE.json"
RUN_REPORT_NAME = "RUN-REPORT.md"

_CODE_PLAN = "CODE-PLAN.md"
_BRIEF_SUFFIX = "-PHYSICS-BRIEF.md"


class RunPlanError(ValueError):
    """输入/路径/状态不合法（调用方转 JSON error）。"""


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    return _sha256_bytes(path.read_bytes())


_CODE_STATUS_VALUES = {
    "pending", "in-progress", "in_progress", "done", "blocked",
    "review_pending", "not_started",
}
_SECTION_8_RE = re.compile(r"^##\s+8(?:[.\s]|$)")


def _code_plan_contract_sha256(path: Path) -> str:
    """CODE-PLAN 的契约 hash：忽略 §8 chunk 表的 status 列。

    chunk 状态是执行期允许变化的运行面（code-execute 只更新该列）；若把整文件
    hash 当契约基线，每次推进都会误报 specialist_changed（P5 实测）。
    只替换 §8 表行的最后一个非空单元格（status 列），其他字节保持不变。
    """
    lines = path.read_text(encoding="utf-8").splitlines()
    in_section = False
    status_column: int | None = None
    normalized: list[str] = []
    for line in lines:
        if line.startswith("## "):
            in_section = bool(_SECTION_8_RE.match(line.strip()))
            status_column = None
        if in_section and line.strip().startswith("|"):
            cells = line.split("|")
            if status_column is None:
                for idx, cell in enumerate(cells):
                    if cell.strip().lower() == "status":
                        status_column = idx
                        break
            if status_column is not None and status_column < len(cells):
                if cells[status_column].strip() in _CODE_STATUS_VALUES:
                    cells[status_column] = " status "
                line = "|".join(cells)
            else:
                # 无表头时退回“最后一个非空单元格”启发式，兼容旧格式。
                for idx in range(len(cells) - 2, 0, -1):
                    value = cells[idx].strip()
                    if value:
                        if value in _CODE_STATUS_VALUES:
                            cells[idx] = " status "
                        break
                line = "|".join(cells)
        normalized.append(line)
    return _sha256_bytes("\n".join(normalized).encode("utf-8"))


def _rel(root: Path, path: Path) -> str:
    try:
        return str(path.resolve().relative_to(root.resolve()))
    except (OSError, ValueError):
        return str(path)


def _phase_of(plan_key: str) -> str:
    return plan_key.rsplit("-", 1)[0]


def _plan_file(root: Path, phase_dir: Path, padded: str) -> Path | None:
    for name in (f"{padded}-PLAN.md", "PLAN.md"):
        candidate = phase_dir / name
        if candidate.is_file():
            return candidate
    return None


def _code_plans(phase_dir: Path, plan_key: str) -> list[Path]:
    code_dir = phase_dir / "work" / "code"
    if not code_dir.is_dir():
        return []
    found: list[Path] = []
    for directory in sorted(code_dir.iterdir()):
        if not directory.is_dir():
            continue
        if directory.name != plan_key and not directory.name.startswith(f"{plan_key}-"):
            continue
        plan = directory / _CODE_PLAN
        if plan.is_file():
            found.append(plan)
    return found


def _briefs(phase_dir: Path, plan_key: str) -> list[Path]:
    deriv_dir = phase_dir / "work" / "derivation"
    if not deriv_dir.is_dir():
        return []
    exact = deriv_dir / f"{plan_key}{_BRIEF_SUFFIX}"
    return [exact] if exact.is_file() else []


def _archived(root: Path, plan_key: str) -> list[Path]:
    archived = root / "PhysGo" / "archived"
    if not archived.is_dir():
        return []
    found: list[Path] = []
    for package in sorted(archived.iterdir()):
        if not package.is_dir():
            continue
        if package.name != plan_key and not package.name.startswith(f"{plan_key}-"):
            continue
        for pattern in (f"**/{_CODE_PLAN}", f"**/{plan_key}{_BRIEF_SUFFIX}"):
            found.extend(sorted(path for path in package.glob(pattern) if path.is_file()))
    return found


def _artifact(root: Path, path: Path, kind: str) -> dict:
    check = approval.check_approval_file(path, require_approved=True)
    return {
        "kind": kind,
        "path": _rel(root, path),
        "sha256": _sha256_file(path),
        "contract_sha256": (_code_plan_contract_sha256(path)
                            if kind == "code" else _sha256_file(path)),
        "approved": bool(check["ok"]),
        "approval_errors": list(check["errors"]),
        "approval": {
            key: check["fields"].get(key)
            for key in ("status", "approved_by", "approved_at", "approval_quote", "approval_scope")
        },
    }


def _git_baseline(root: Path) -> dict:
    def run(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            timeout=15,
        )

    try:
        head = run("rev-parse", "HEAD")
        if head.returncode != 0:
            return {"head": None, "dirty": None, "available": False}
        status = run("status", "--porcelain")
        return {
            "head": head.stdout.strip() or None,
            "dirty": bool(status.stdout.strip()) if status.returncode == 0 else None,
            "available": True,
        }
    except (OSError, subprocess.SubprocessError):
        return {"head": None, "dirty": None, "available": False}


def _base_payload(root: Path, plan_key: str) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "ok": False,
        "plan_key": plan_key,
        "phase": _phase_of(plan_key),
        "phase_dir": None,
        "plan_file": None,
        "plan_sha256": None,
        "plan_section_sha256": None,
        "plan_section": None,
        "specialist": {"kind": "none", "items": [], "approved": True, "mixed": False},
        "archived": [],
        "run_dir": None,
        "run_state": None,
        "run_report": None,
        "git": None,
        "warnings": [],
        "errors": [],
    }


def resolve(root: str | Path, plan_key: str, *, git_probe: bool = True) -> dict:
    """解析并校验一个 run-plan 的输入；不写盘。

    `git_probe=False` 为只读快路径（verify-brief 等避免慢 Git 探测）；默认 True
    保持既有输出与行为不变。
    """
    root_path = Path(root)
    try:
        key = plan_id.canonical(plan_key)
    except ValueError as exc:
        raise RunPlanError(str(exc)) from exc
    out = _base_payload(root_path, key)
    phase = _phase_of(key)
    info = pc.find_phase(root_path, phase)
    if info is None:
        out["errors"].append(f"phase {phase!r} 不存在")
        return out
    phase_dir = root_path / info["phase_dir"]
    out["phase_dir"] = info["phase_dir"]
    out["phase"] = info.get("phase_number") or phase

    plan_path = _plan_file(root_path, phase_dir, info.get("padded_phase") or phase)
    if plan_path is None:
        out["errors"].append(f"phase PLAN 缺失：{info['phase_dir']}/docs/")
        return out
    out["plan_file"] = _rel(root_path, plan_path)
    out["plan_sha256"] = _sha256_file(plan_path)

    parsed = plan_parser.parse_phase_plan(root_path, phase)
    if not parsed.get("parsed"):
        out["errors"].extend([f"PLAN 不可解析：{err}" for err in parsed.get("errors") or []])
        return out
    declared = parsed.get("declared_plans") or []
    if key not in declared:
        out["errors"].append(f"plan {key!r} 不在 PLAN 声明集 {declared} 内")
        return out
    section = next((item for item in parsed.get("plan_sections") or []
                    if item.get("id") == key), None)
    if section is None:
        out["errors"].append(f"PLAN 缺少 {key} 小节")
        return out
    out["plan_section_sha256"] = _sha256_bytes(section["canonical_text"].encode("utf-8"))
    out["plan_section"] = {
        "id": section["id"],
        "title": section.get("title") or "",
        "criteria": section.get("criteria") or [],
    }

    code = _code_plans(phase_dir, key)
    brief = _briefs(phase_dir, key)
    archived = _archived(root_path, key)
    out["archived"] = [_rel(root_path, path) for path in archived]

    items: list[dict] = []
    for path, kind in [(p, "code") for p in code] + [(p, "derivation") for p in brief]:
        items.append(_artifact(root_path, path, kind))
    mixed = bool(code) and bool(brief)
    out["specialist"] = {
        "kind": "mixed" if mixed else ("code" if code else ("derivation" if brief else "none")),
        "items": items,
        "approved": all(item["approved"] for item in items),
        "mixed": mixed,
    }
    if mixed:
        out["warnings"].append("mixed plan：同时存在 CODE-PLAN 与 PHYSICS-BRIEF；按 criterion 分派，串行写。")
    if len(code) > 1:
        out["errors"].append(
            "CODE-PLAN 歧义：同一 plan_key 命中多个 work/code 目录 "
            + str([_rel(root_path, p) for p in code])
        )
    if len(brief) > 1:
        out["errors"].append(
            "PHYSICS-BRIEF 歧义：同一 plan_key 命中多个 brief "
            + str([_rel(root_path, p) for p in brief])
        )
    if archived and not items:
        out["errors"].append(
            "plan 已归档关闭：work/ 内无专项计划，archived/ 有同 plan_key 工件 "
            f"{out['archived'][:3]}；重开需先走 phase reset/plan 修订，不得直接跑 run-plan。"
        )
    for item in items:
        if not item["approved"]:
            out["errors"].append(
                f"{item['kind']} 专项计划未批准（{item['path']}）："
                + "；".join(item["approval_errors"])
            )

    work_dir = phase_dir / "work"
    run_dir = work_dir / "run" / key
    out["run_dir"] = _rel(root_path, run_dir)
    state_path = run_dir / RUN_STATE_NAME
    out["run_state"] = _read_run_state(state_path)
    report_path = run_dir / RUN_REPORT_NAME
    out["run_report"] = _rel(root_path, report_path) if report_path.is_file() else None
    out["git"] = _git_baseline(root_path) if git_probe else {
        "head": None, "dirty": None, "available": False,
    }
    out["ok"] = not out["errors"]
    return out


def _read_run_state(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"_corrupt": True, "path": str(path)}
    if not isinstance(data, dict):
        return {"_corrupt": True, "path": str(path)}
    return data


def _run_state(root: Path, resolved: dict) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "plan_key": resolved["plan_key"],
        "phase": resolved["phase"],
        "created_at": _now(),
        "baseline": {
            "plan_file": resolved["plan_file"],
            "plan_sha256": resolved["plan_sha256"],
            "plan_section_sha256": resolved["plan_section_sha256"],
            "specialist": resolved["specialist"],
            "git_head": (resolved.get("git") or {}).get("head"),
            "git_dirty": (resolved.get("git") or {}).get("dirty"),
        },
        "cursor": {"kind": "plan" if resolved["specialist"]["kind"] == "none" else resolved["specialist"]["kind"],
                   "id": None, "state": "not_started"},
        "dispatches": [],
        "checkpoints": [],
        "delivery": {"status": "in_progress", "report": None},
    }


def init(root: str | Path, plan_key: str, *, force: bool = False) -> dict:
    """写 RUN-STATE.json；已存在默认拒绝。"""
    from . import archive_tx
    root_path = Path(root)
    resolved = resolve(root_path, plan_key)
    if not resolved["ok"]:
        return resolved
    try:
        archive_tx.assert_archive_write_allowed(root_path)
        phase_num = str(plan_key).split("-")[0]
        if archive_tx.phase_is_archived(root_path, phase_num):
            raise archive_tx.ArchiveTxError(
                "E_PHASE_ARCHIVED", "phase is archived (read-only)")
    except archive_tx.ArchiveTxError as exc:
        out = dict(resolved)
        out["ok"] = False
        out["error_code"] = exc.error_code
        out["error"] = exc.message
        out.setdefault("errors", []).append(exc.message)
        return out
    run_dir = root_path / resolved["run_dir"]
    state_path = run_dir / RUN_STATE_NAME
    try:
        with tx_lock.project_lock(root_path):
            archive_tx.assert_archive_write_allowed(root_path, state_path)
            wal_guard.assert_no_pending_wal(root_path, paths=[str(state_path)])
            wal_guard.assert_phase_writable(root_path, state_path)
            if state_path.exists() and not force:
                resolved["errors"].append(
                    f"运行记录已存在：{resolved['run_dir']}/{RUN_STATE_NAME}；"
                    "续跑用 status，重建需 --force"
                )
                resolved["ok"] = False
                return resolved
            run_dir.mkdir(parents=True, exist_ok=True)
            state = _run_state(root_path, resolved)
            rel = state_path.resolve().relative_to(root_path.resolve()).as_posix()
            section_ops.write_owner_bytes(
                root_path, relpath=rel,
                data=(json.dumps(state, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                operation="init_run_state", target="run_state", actor="run_plan_ops")
            resolved["run_state"] = state
            return resolved
    except archive_tx.ArchiveTxError as exc:
        out = dict(resolved)
        out["ok"] = False
        out["error_code"] = exc.error_code
        out["error"] = exc.message
        out.setdefault("errors", []).append(exc.message)
        return out
    except wal_guard.WalPendingError as exc:
        resolved["ok"] = False
        resolved["error_code"] = exc.error_code
        resolved["errors"].append(str(exc))
        return resolved
    except wal_guard.PhaseArchivedError as exc:
        resolved["ok"] = False
        resolved["error_code"] = exc.error_code
        resolved["errors"].append(str(exc))
        return resolved


def status(root: str | Path, plan_key: str, *, git_probe: bool = True) -> dict:
    """重算基线并报漂移；返回续跑面（不读 DEFICIENCIES.md）。

    `git_probe=False` 只读快路径（verify-brief 避免慢 Git 探测），默认 True 保持旧行为。
    """
    root_path = Path(root)
    resolved = resolve(root_path, plan_key, git_probe=git_probe)
    state = resolved.get("run_state")
    if state is None:
        resolved["errors"].append(
            f"运行记录缺失：{resolved['run_dir']}/{RUN_STATE_NAME}；先 init"
        )
        resolved["ok"] = False
        resolved["blocking"] = True
        return resolved
    if state.get("_corrupt"):
        resolved["errors"].append(
            f"运行记录不可解析：{resolved['run_dir']}/{RUN_STATE_NAME}"
        )
        resolved["ok"] = False
        resolved["blocking"] = True
        return resolved
    if state.get("plan_key") != resolved["plan_key"]:
        resolved["errors"].append(
            f"运行记录 plan_key={state.get('plan_key')!r} 与请求 {resolved['plan_key']!r} 不一致"
        )

    baseline = state.get("baseline") or {}
    drift: list[dict] = []
    warnings: list[str] = []
    if baseline.get("plan_sha256") != resolved["plan_sha256"]:
        drift.append({"kind": "plan_changed", "expected": baseline.get("plan_sha256"),
                      "actual": resolved["plan_sha256"]})
    if baseline.get("plan_section_sha256") != resolved["plan_section_sha256"]:
        drift.append({"kind": "plan_section_changed", "expected": baseline.get("plan_section_sha256"),
                      "actual": resolved["plan_section_sha256"]})
    old_specialist = baseline.get("specialist") or {}
    new_specialist = resolved["specialist"]
    old_items = {item.get("path"): item for item in (old_specialist.get("items") or [])}
    new_items = {item.get("path"): item for item in (new_specialist.get("items") or [])}
    if set(old_items) != set(new_items):
        drift.append({"kind": "specialist_changed", "expected": sorted(old_items),
                      "actual": sorted(new_items)})
    else:
        for path, item in new_items.items():
            old_contract = old_items[path].get("contract_sha256", old_items[path].get("sha256"))
            if old_contract != item.get("contract_sha256"):
                drift.append({"kind": "specialist_changed", "path": path,
                              "expected": old_contract,
                              "actual": item.get("contract_sha256")})
            if old_items[path].get("approved") != item.get("approved"):
                drift.append({"kind": "specialist_approval_changed", "path": path,
                              "expected": old_items[path].get("approved"),
                              "actual": item.get("approved")})
    old_git = baseline.get("git_head")
    new_git = (resolved.get("git") or {}).get("head")
    if old_git and new_git and old_git != new_git:
        warnings.append(f"git HEAD 漂移：{old_git} → {new_git}；受影响块需按新基线重验。")
    resolved["drift"] = drift
    resolved["warnings"].extend(warnings)
    resolved["blocking"] = bool(drift or resolved["errors"])
    resolved["ok"] = not resolved["blocking"]
    resolved["resume"] = {
        "cursor": state.get("cursor"),
        "checkpoints": len(state.get("checkpoints") or []),
        "last_valid_checkpoint": next(
            (item for item in reversed(state.get("checkpoints") or []) if item.get("valid")),
            None,
        ),
        "dispatches": state.get("dispatches") or [],
        "delivery": state.get("delivery"),
    }
    return resolved


# ── Part 3 C0-2：RUN-STATE.dispatches[] additive 字段校验（只读、无副作用） ──
#
# 校验只做确定性字段/枚举/一致性约束，不新增 deny/ask/强制上限，不写任何文件；
# 旧 RUN-STATE 条目（仅 {child_id, slot, task, state}）继续可读、不视为受管。
# 最终收口/交付验收的 review_mode 必须为 new（self/reuse 拒
# brief_review_mode_forbidden）；非最终 self/reuse 缺理由字段只产生 warning。

_DISPATCH_MODES = {"fresh", "fork", "continue"}
_FRESH_OR_CONTINUE_VALUES = {"fresh", "continue"}
_DISPATCH_ROLES = {"worker", "thinker", "reviewer"}
_DISPATCH_TASK_MODES = {"artifact", "evidence"}
_DISPATCH_REVIEW_MODES = {"new", "self", "reuse"}
_DISPATCH_MILESTONE_RISKS = {"high", "low"}
_DISPATCH_ISOLATION_LEVELS = {
    "standard", "fresh_context", "blind_projection_only", "read_only",
}
_DISPATCH_LEAK_RISKS = {"low", "medium", "high"}
_DISPATCH_PURPOSES = {"execute", "blind", "audit", "evidence"}
_DISPATCH_BRIEF_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


class DispatchValidationList(list):
    """`validate_dispatch_entry` 返回值：list 内容为 errors，附 `.warnings` 属性。

    保持 CODE-PLAN 的 `-> list[str]` 签名（调用方可直接遍历/判空），同时让
    `validate_run_state_dispatches` 无损取回不阻断的 warnings。
    """

    def __init__(self, errors=(), warnings=()):
        super().__init__(errors)
        self.errors = list(errors)
        self.warnings = list(warnings)


def _non_empty_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def validate_dispatch_entry(entry: dict, *, final_close: bool = False) -> list[str]:
    """校验单条 RUN-STATE.dispatches[] 记录；不写文件、不抛异常。

    返回 error 列表（空 = 通过）；非阻断 warning 挂在返回值的 `.warnings` 属性。
    旧条目（仅 child_id/slot/task/state）通过；未出现的 addtive 字段不强制。
    """
    errors: list[str] = []
    warnings: list[str] = []
    if not isinstance(entry, dict):
        return DispatchValidationList(["dispatch_entry_invalid"])

    # dispatch_mode / 旧 fresh_or_continue 兼容（同时存在须一致）
    dm = entry.get("dispatch_mode")
    if dm is not None:
        if not isinstance(dm, str) or dm not in _DISPATCH_MODES:
            errors.append("dispatch_mode_invalid")
    foc = entry.get("fresh_or_continue")
    if foc is not None:
        if not isinstance(foc, str) or foc not in _FRESH_OR_CONTINUE_VALUES:
            errors.append("fresh_or_continue_invalid")
    if dm is not None and foc is not None:
        expected_legacy = "fresh" if dm == "fresh" else ("continue" if dm == "continue" else None)
        if expected_legacy is None or foc != expected_legacy:
            errors.append("dispatch_mode_conflict")

    reused = entry.get("reused_existing")
    if reused is not None and not isinstance(reused, bool):
        errors.append("reused_existing_invalid")
    agent_id = entry.get("agent_id")
    if reused is True and not _non_empty_str(agent_id):
        errors.append("agent_id_required")
    if agent_id is not None and not _non_empty_str(agent_id):
        errors.append("agent_id_invalid")

    # purpose（若出现须为冻结枚举）
    purpose = entry.get("purpose")
    if purpose is not None and purpose not in _DISPATCH_PURPOSES:
        errors.append("purpose_invalid")

    # role/slot：旧条目可只有 slot；两者同时存在必须相等
    role = entry.get("role")
    slot = entry.get("slot")
    if role is not None and role not in _DISPATCH_ROLES:
        errors.append("role_invalid")
    if slot is not None and not _non_empty_str(slot):
        errors.append("slot_invalid")
    if role is not None and slot is not None and role != slot:
        errors.append("role_slot_mismatch")

    task_mode = entry.get("task_mode")
    if task_mode is not None and task_mode not in _DISPATCH_TASK_MODES:
        errors.append("task_mode_invalid")
    review_mode = entry.get("review_mode")
    if review_mode is not None and review_mode not in _DISPATCH_REVIEW_MODES:
        errors.append("review_mode_invalid")
    milestone_risk = entry.get("milestone_risk")
    if milestone_risk is not None and milestone_risk not in _DISPATCH_MILESTONE_RISKS:
        errors.append("milestone_risk_invalid")
    isolation_level = entry.get("isolation_level")
    if isolation_level is not None and isolation_level not in _DISPATCH_ISOLATION_LEVELS:
        errors.append("isolation_level_invalid")
    leak_risk = entry.get("leak_risk")
    if leak_risk is not None and leak_risk not in _DISPATCH_LEAK_RISKS:
        errors.append("leak_risk_invalid")

    brief_id = entry.get("brief_id")
    if brief_id is not None:
        if not isinstance(brief_id, str) or not _DISPATCH_BRIEF_ID_RE.match(brief_id):
            errors.append("brief_id_invalid")

    usage = entry.get("usage")
    if usage is not None and not isinstance(usage, dict):
        errors.append("usage_invalid")

    # 最终收口/交付验收：必须是全新 review（不得 self/reuse；缺失亦 fail-closed）
    if final_close and review_mode != "new":
        errors.append("brief_review_mode_forbidden")
    elif not final_close and review_mode in ("self", "reuse"):
        if not _non_empty_str(entry.get("dispatch_reason")):
            warnings.append("review_mode_missing_dispatch_reason")
        if not _non_empty_str(entry.get("constraint_basis")):
            warnings.append("review_mode_missing_constraint_basis")
    return DispatchValidationList(errors, warnings)


def validate_run_state_dispatches(state: dict, *, final_close: bool = False) -> dict:
    """聚合校验 RUN-STATE.dispatches[]；返回 `{warnings, errors}`（不写文件）。"""
    warnings: list[str] = []
    errors: list[str] = []
    if not isinstance(state, dict):
        return {"warnings": warnings, "errors": ["run_state_invalid"]}
    dispatches = state.get("dispatches", [])
    if dispatches is None:
        dispatches = []
    if not isinstance(dispatches, list):
        return {"warnings": warnings, "errors": ["dispatches_invalid"]}

    delivery = state.get("delivery")
    awaiting = isinstance(delivery, dict) and delivery.get("status") == "awaiting_acceptance"
    # delivery.status=awaiting_acceptance 表示进入最终交付验收：最后一条（最终收口）
    # 派发必须是 review_mode=new；更早的中间里程碑 self/reuse 仍仅 warning/正常。
    last_index = len(dispatches) - 1
    for idx, entry in enumerate(dispatches):
        entry_final = final_close or (awaiting and idx == last_index)
        result = validate_dispatch_entry(entry, final_close=entry_final)
        errors.extend(str(item) for item in result)
        warnings.extend(str(item) for item in getattr(result, "warnings", []))
    return {"warnings": warnings, "errors": errors}
