"""phase 机器元数据读写操作（v0.8.0 规范 01，01-phy-phase-status-schema.md §6）。

原则（§6.1 读写通道）：
- `.physgo-phase.json`（类型）本模块只读：写口 = phase add/insert、set-type（phase_ops 层）；
- `.physgo-status.json`（assessment/acceptance/session）懒创建：首次写操作时落盘；
  读缺失 → 空状态骨架（§6.2）；读损坏 → StatusError（fail-closed，§8）；
- 工程约定：stdlib only、UTF-8、原子写（临时文件 + os.replace，indent=2）、
  phase 定位经 project_context.find_phase（歧义 fail-closed 抛 ValueError）、
  写前 validate_* 校验，失败拒绝写入（§6.2）；
- plan 键归一化（§3.2）：顶层 phase 号补零、十进制前缀不补零
  （"4-1" → "04-01"、"4.1-03" → "4.1-03"），不复用 context_ops._normalize_plan
  （其十进制首段会补零，§12 打开标记 8）；
- 未知字段：读方容错保留，写方只写已知字段（§7 schema 演进）。
"""

from __future__ import annotations


import hashlib
import json
import os
import shutil
from datetime import datetime
from pathlib import Path

from . import evidence
from . import plan_id
from . import tx_lock
from . import wal_guard
from . import review_snapshot
from . import section_ops

from . import project_context as pc
_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现（合并六份逐字拷贝）

PHASE_META_FILENAME = ".physgo-phase.json"
PHASE_STATUS_FILENAME = ".physgo-status.json"
SCHEMA_VERSION = 1

# 0.9.9（P0-2）：当前 close 事务的 WAL stamp（写口守卫豁免本事务自身 WAL）。
_ACTIVE_CLOSE_STAMP: str | None = None

_PRIMARY_TYPES = ("literature", "derivation", "computation", "general")
_ASSESSMENT_STATUSES = ("pass", "fail", "inconclusive")
_ASSESSMENT_SOURCES = ("ai-assisted", "mechanical")
# 1.0.0 P1（R-02 additive）：最终 assessment 的合法 review 写者（不扩 status 枚举）。
_ASSESSMENT_REVIEWERS = ("phy-derivation-review", "phy-code-review")
# 1.0.0 复审 05（issue A）：专项工件类型 → 最终审查者绑定。
_SPECIALIST_REVIEWER_BY_KIND = {
    "code": "phy-code-review",
    "derivation": "phy-derivation-review",
}
# 推导族专项工件（work/derivation 与归档包内的同名文件；归档包允许裸文件名）。
_DERIVATION_ARTIFACT_SUFFIXES = (
    "PHYSICS-BRIEF.md",
    "DERIVATION-LOG.md",
    "BLIND.md",
    "AUDIT.md",
)
_CODE_PLAN_HINT = "work/code/<NN-MM>[-<slug>]/CODE-PLAN.md 或归档包内的 CODE-PLAN.md"
_DERIVATION_HINT = ("work/derivation/<NN-MM>-PHYSICS-BRIEF.md 或归档包内的 "
                    "<NN-MM>-PHYSICS-BRIEF.md")


class StatusError(Exception):
    """.physgo-status.json 损坏（JSON 不可解析 / schema_version 越界 / 结构或枚举非法）。"""


def _now_iso() -> str:
    """当前时间，带时区偏移、秒精度（§3.3 updated_at / §3.4 accepted_at 格式）。"""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _empty_status() -> dict:
    """.physgo-status.json 缺失态空状态骨架（§6.2）。"""
    return {
        "schema_version": SCHEMA_VERSION,
        "plans": {},
        "phase_acceptance": {"accepted_by_user": False, "accepted_at": None},
        "session": {"dirty": False, "last_saved_revision": 0},
    }


def _phase_dir(root: str | Path, phase: str) -> Path | None:
    """phase 查询 → 磁盘目录；未找到 → None；歧义 → ValueError（find_phase fail-closed）。"""
    info = pc.find_phase(root, phase)
    if info is None:
        return None
    return Path(root) / info["phase_dir"]


def _display_path(root: str | Path, path: Path) -> str:
    """项目相对 posix 路径（项目外回退原绝对路径，用于错误消息/载荷）。"""
    try:
        return path.resolve().relative_to(Path(root).resolve()).as_posix()
    except (OSError, ValueError):
        return path.as_posix()


def _archive_package_files(package: Path, pattern: str) -> list[Path]:
    """归档包内按文件名模式取文件；跳过 `backup/` 下的历史副本。"""
    found: list[Path] = []
    for candidate in sorted(package.rglob(pattern)):
        if not candidate.is_file():
            continue
        rel_parts = candidate.relative_to(package).parts
        if "backup" in rel_parts:
            continue
        found.append(candidate)
    return found


def _derivation_artifact_name(name: str, plan_key: str, *, allow_bare: bool) -> bool:
    for suffix in _DERIVATION_ARTIFACT_SUFFIXES:
        if name == f"{plan_key}-{suffix}":
            return True
        if allow_bare and name == suffix:
            return True
    return False


def _archived_plan_packages(root: str | Path, plan_key: str) -> list[Path]:
    """`PhysGo/archived/<NN-MM>[-<slug>]/` 中匹配 canonical plan key 的包。"""
    archived = Path(root) / "PhysGo" / "archived"
    if not archived.is_dir():
        return []
    packages: list[Path] = []
    for directory in sorted(archived.iterdir()):
        if not directory.is_dir():
            continue
        if directory.name == plan_key or directory.name.startswith(f"{plan_key}-"):
            packages.append(directory)
    return packages


def _work_specialist_artifacts(phase_dir: Path, plan_key: str) -> dict[str, list[Path]]:
    """phase 工作区内的专项工件（规范 08：work/code、work/derivation）。"""
    code: list[Path] = []
    derivation: list[Path] = []
    deriv_dir = phase_dir / "work" / "derivation"
    if deriv_dir.is_dir():
        for candidate in sorted(deriv_dir.iterdir()):
            if candidate.is_file() and _derivation_artifact_name(
                    candidate.name, plan_key, allow_bare=False):
                derivation.append(candidate)
    code_dir = phase_dir / "work" / "code"
    if code_dir.is_dir():
        for directory in sorted(code_dir.iterdir()):
            if not directory.is_dir():
                continue
            if directory.name != plan_key and not directory.name.startswith(f"{plan_key}-"):
                continue
            plan_file = directory / "CODE-PLAN.md"
            if plan_file.is_file():
                code.append(plan_file)
    return {"code": code, "derivation": derivation}


def _archived_specialist_artifacts(root: str | Path,
                                   plan_key: str) -> dict[str, list[Path]]:
    """归档包内的专项工件（issue B：整包归档后仍可按 canonical plan key 识别）。"""
    code: list[Path] = []
    derivation: list[Path] = []
    for package in _archived_plan_packages(root, plan_key):
        code.extend(_archive_package_files(package, "CODE-PLAN.md"))
        for candidate in _archive_package_files(package, "*.md"):
            if _derivation_artifact_name(candidate.name, plan_key, allow_bare=True):
                derivation.append(candidate)
    return {"code": code, "derivation": derivation}


def _specialist_artifact_kinds(root: str | Path, phase: str,
                               plan_key: str) -> dict[str, list[Path]]:
    """该 plan 的专项工件类型 → 路径列表（work 优先，归档包补充）。"""
    code: list[Path] = []
    derivation: list[Path] = []
    phase_dir = _phase_dir(root, phase)
    if phase_dir is not None:
        work = _work_specialist_artifacts(phase_dir, plan_key)
        code.extend(work["code"])
        derivation.extend(work["derivation"])
    archived = _archived_specialist_artifacts(root, plan_key)
    code.extend(archived["code"])
    derivation.extend(archived["derivation"])
    return {"code": sorted(set(code)), "derivation": sorted(set(derivation))}


def _specialist_artifact(root: str | Path, phase: str, plan_key: str) -> Path | None:
    """该 plan 是否已有专项审查工件（derivation brief / code plan）；兼容薄包装。

    判定只看 canonical plan key：
    - `work/derivation/<plan_key>-(PHYSICS-BRIEF|DERIVATION-LOG|BLIND|AUDIT).md`
    - `work/code/<plan_key>/CODE-PLAN.md` 或 `work/code/<plan_key>-<slug>/CODE-PLAN.md`
    - 归档包 `PhysGo/archived/<plan_key>[-<slug>]/` 内同布局（issue B）
    """
    kinds = _specialist_artifact_kinds(root, phase, plan_key)
    for kind in ("derivation", "code"):
        if kinds[kind]:
            return kinds[kind][0]
    return None


def _specialist_kind_label(path: Path) -> str:
    if any(path.name.endswith(suffix) for suffix in _DERIVATION_ARTIFACT_SUFFIXES):
        return "推导 brief"
    return "代码 plan"


def _reviewer_binding_error(kinds: dict[str, list[Path]], reviewed_by,
                            criteria) -> tuple[str, str] | None:
    """最终评估的 reviewed_by 必须绑定该 plan 的专项工件类型（issue A）。

    - 仅代码 plan → `phy-code-review`；
    - 仅推导 brief → `phy-derivation-review`；
    - 两类都有 → 逐 criterion 必须带合法 `reviewed_by`，汇总 reviewer 须与至少
      一个 criterion 一致（临时边界：不接受单一 reviewer 不分区覆盖混合 plan）；
    - 无专项工件（普通 plan）→ 不绑定，保持旧行为。
    """
    has_code = bool(kinds["code"])
    has_derivation = bool(kinds["derivation"])
    if not has_code and not has_derivation:
        return None
    if has_code and not has_derivation:
        expected = _SPECIALIST_REVIEWER_BY_KIND["code"]
        if reviewed_by != expected:
            return ("reviewer_plan_mismatch",
                    f"该 plan 仅有代码专项工件（{_CODE_PLAN_HINT}），最终 reviewed_by "
                    f"必须是 {expected}，got {reviewed_by!r}")
        return None
    if has_derivation and not has_code:
        expected = _SPECIALIST_REVIEWER_BY_KIND["derivation"]
        if reviewed_by != expected:
            return ("reviewer_plan_mismatch",
                    f"该 plan 仅有推导专项工件（{_DERIVATION_HINT}），最终 reviewed_by "
                    f"必须是 {expected}，got {reviewed_by!r}")
        return None
    # 混合 plan：逐 criterion 分配审查者；汇总层须与至少一个 criterion 一致。
    items = [c for c in criteria or [] if isinstance(c, dict)]
    if not items:
        return ("reviewer_plan_mismatch",
                "混合专项 plan（代码 plan + 推导 brief）必须逐 criterion 记录 "
                "reviewed_by；本轮临时边界不接受单一汇总 reviewer 覆盖整个混合 plan。"
                "请按 criterion 分配 phy-code-review / phy-derivation-review 后重写")
    missing = [c.get("criterion_id") for c in items
               if c.get("reviewed_by") not in _ASSESSMENT_REVIEWERS]
    if missing:
        return ("reviewer_plan_mismatch",
                f"混合专项 plan 的 criteria 缺少合法 reviewed_by：{missing}；"
                "每个 criterion 必须标注 phy-code-review 或 phy-derivation-review")
    allowed = {c["reviewed_by"] for c in items}
    if reviewed_by not in allowed:
        return ("reviewer_plan_mismatch",
                "混合专项 plan 的汇总 reviewed_by 必须与至少一个 criterion 的 "
                f"reviewed_by 一致（criteria 已标注 {sorted(allowed)}，"
                f"got {reviewed_by!r}）")
    return None


def _resolve_archive_package(root: str | Path, archive: str | Path,
                             plan_key: str) -> Path:
    """校验显式归档路径：必须在 `PhysGo/archived/` 下，包名匹配 plan key。"""
    root_path = Path(root).resolve()
    archive_root = (root_path / "PhysGo" / "archived").resolve()
    candidate = Path(archive).expanduser()
    if not candidate.is_absolute():
        candidate = root_path / candidate
    candidate = candidate.resolve()
    if not candidate.exists():
        raise ValueError(f"归档路径不存在：{archive}")
    try:
        relative = candidate.relative_to(archive_root)
    except ValueError:
        raise ValueError(
            f"归档路径必须位于 PhysGo/archived/ 下：{archive}") from None
    if not relative.parts:
        raise ValueError(f"归档路径必须指向 plan 归档包（不能是 archived/ 根）：{archive}")
    package = archive_root / relative.parts[0]
    if not package.is_dir():
        raise ValueError(f"归档路径不是 plan 归档包目录：{archive}")
    if package.name != plan_key and not package.name.startswith(f"{plan_key}-"):
        raise ValueError(
            f"归档包名必须匹配 canonical plan key {plan_key!r}"
            f"（<NN-MM> 或 <NN-MM>-<slug>），got {package.name!r}")
    return package


def resolve_specialist_inputs(root: str | Path, phase: str, plan: str, *,
                              archive: str | Path | None = None) -> dict:
    """专项审查输入定位（phy-code-review / phy-derivation-review 共用）。

    - 缺省（archive=None）：只从 phase 的 `work/code`、`work/derivation` 取输入，
      普通专项审查路径不回归；
    - 显式 archive（归档包根或包内关键工件）：只从该归档包取输入。路径必须位于
      `PhysGo/archived/` 下，包目录名必须匹配 canonical plan key
      （`<NN-MM>` 或 `<NN-MM>-<slug>`）；否则 ValueError（fail-closed）。

    返回 `{plan, source, phase_work_dir, archive_dir, code_plan, derivation,
    candidates}`；路径为项目相对 posix（项目外为原绝对路径）。
    """
    root_path = Path(root)
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError as exc:
        raise ValueError(f"非法 plan id：{plan!r}（{exc}）") from None
    phase_dir = _phase_dir(root_path, phase)
    if phase_dir is None:
        raise ValueError(f"phase {phase!r} not found")
    work_dir = phase_dir / "work"
    result = {
        "plan": plan_key,
        "source": "work",
        "phase_work_dir": _display_path(root_path, work_dir),
        "archive_dir": None,
        "code_plan": [],
        "derivation": [],
        "candidates": [],
    }
    if archive is not None:
        package = _resolve_archive_package(root_path, archive, plan_key)
        result.update(source="archived",
                      archive_dir=_display_path(root_path, package))
        artifacts = _archived_specialist_artifacts(root_path, plan_key)
        # 只取显式包内的工件（_archived_specialist_artifacts 会扫全部同名包）。
        package_resolved = package.resolve()
        artifacts = {
            kind: [p for p in paths if package_resolved in p.resolve().parents]
            for kind, paths in artifacts.items()
        }
        candidates = [p for p in _archive_package_files(package, "*.tex")
                      if (p.parent.name == "candidates"
                          or p.name.startswith("derivation-"))
                      and package_resolved in p.resolve().parents]
        result["candidates"] = [_display_path(root_path, p) for p in candidates]
    else:
        artifacts = _work_specialist_artifacts(phase_dir, plan_key)
        candidates_dir = work_dir / "candidates"
        if candidates_dir.is_dir():
            result["candidates"] = [
                _display_path(root_path, p)
                for p in sorted(candidates_dir.glob("*.tex")) if p.is_file()]
    result["code_plan"] = [_display_path(root_path, p)
                           for p in artifacts["code"]]
    result["derivation"] = [_display_path(root_path, p)
                            for p in artifacts["derivation"]]
    result["candidates"] = sorted(set(result["candidates"]))
    return result


def _read_status_file(path: Path) -> dict:
    """读 .physgo-status.json：缺失 → 空骨架；损坏 → 抛 StatusError（fail-closed）。"""
    if not path.is_file():
        return _empty_status()
    data = pc.read_json_file(path)
    if _status_corrupt(data):
        raise StatusError(f"corrupt phase status file: {path}")
    return data


def _write_status_file(path: Path, data: dict) -> None:
    """C10 canonical owner write (lock/WAL barrier + section_ops backup/log)."""
    physgo_dir = wal_guard.physgo_dir_for_path(path)
    if physgo_dir is None:
        raise StatusError(
            f"status write path is not inside a PhysGo project: {path}")
    if physgo_dir.is_symlink():
        raise StatusError(
            f"status write path escapes PhysGo project root (PhysGo symlink rejected): {path}")
    rroot = physgo_dir.parent
    try:
        target_resolved = Path(path).resolve()
        root_resolved = Path(rroot).resolve()
        physgo_resolved = Path(physgo_dir).resolve()
        rel = target_resolved.relative_to(root_resolved).as_posix()
        # R4-M1 纵深边界：resolved target 必须同时位于 resolved 项目根与 resolved
        # PhysGo/ 目录内（拒绝 PhysGo/../sibling 或指向项目根内其他目录的 symlink）。
        target_resolved.relative_to(physgo_resolved)
    except (OSError, ValueError):
        raise StatusError(
            f"status write path escapes PhysGo project root: {path}") from None
    section_ops.write_owner_bytes(
        rroot, relpath=rel,
        data=(json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
        operation="commit_status", target="phase_status", actor="status_ops")


def _project_root_for_status_path(path: Path) -> tuple[Path | None, Path | None]:
    path = Path(path)
    try:
        resolved = path.resolve()
    except OSError:
        resolved = path
    for parent in resolved.parents:
        if parent.name == "PhysGo":
            return parent.parent, parent
    return None, None


def _status_write_precheck(root, path) -> dict | None:
    """Part7 S6.1: canonical wal_guard WAL barrier + archived phase guard.

    Returns structured error payload (zero write) or None when allowed.
    """
    if root is None:
        return None
    from . import state_ops
    try:
        rel = Path(path).resolve().relative_to(Path(root).resolve()).as_posix()
    except (ValueError, OSError):
        rel = str(path)
    try:
        state_ops._raise_owner_barrier(root, [rel])
        state_ops._check_owner_phase(root, [path])
    except Exception as exc:  # noqa: BLE001
        out = {
            "written": False,
            "error_code": getattr(exc, "error_code", None) or "E_WAL_PENDING",
            "error": str(exc),
        }
        for attr in ("kind", "wal_paths", "corrupt", "path"):
            if hasattr(exc, attr):
                value = getattr(exc, attr)
                out[attr] = list(value) if isinstance(value, (list, tuple)) \
                    else value
        return out
    return None


def _canonicalize_plan_keys(data: dict) -> dict:
    """写时规范化迁移（0.9.8 P0-ENG-01）：plans 的 legacy 键统一为 canonical。

    同一物理 plan 多键合并（字段并集，后迭代者补全；canonical 语义唯一键）。
    非法键原样保留（validate_status_file 随后报错）。"""
    plans = data.get("plans")
    if not isinstance(plans, dict) or not plans:
        return data
    merged: dict = {}
    changed = False
    for key, entry in plans.items():
        if not isinstance(key, str):
            merged[key] = entry
            continue
        try:
            canonical_key = normalize_plan_id(key)
        except ValueError:
            merged[key] = entry
            continue
        if canonical_key != key:
            changed = True
        if canonical_key in merged:
            base = dict(merged[canonical_key])
            base.update(entry if isinstance(entry, dict) else {"__legacy_value": entry})
            merged[canonical_key] = base
        else:
            merged[canonical_key] = dict(entry) if isinstance(entry, dict) else entry
    if changed:
        data["plans"] = merged
    return data


def _commit_status(path: Path, data: dict, *,
                   expected_revision: int | None = None,
                   mutated: bool = True) -> dict:
    """统一写口提交（0.9-b4，fixup §4.4）：
    - 校验失败 → 拒写（fail-closed）；
    - 每次写自增 session.revision（additive）；
    - expected_revision 提供时做 CAS（mismatch → revision_conflict，不静默覆盖）；
    - 原子落盘（_write_status_file）。返回 {"written": True, "revision": N}
      或 {"written": False, "error_code": ..., "error": ...}。
    0.9.8（P0-ENG-01）：校验前对 plans 键做 canonical 规范化迁移。"""
    root, _physgo = _project_root_for_status_path(path)
    blocked = _status_write_precheck(root, path)
    if blocked is not None:
        return blocked
    if expected_revision is not None:
        current = int(data["session"].get("revision", 0))
        if current != expected_revision:
            return {"written": False, "error_code": "revision_conflict",
                    "error": f"revision mismatch: expected {expected_revision}, "
                             f"current {current}（并发/陈旧写？拒绝覆盖）",
                    "current_revision": current}
    # 0.9.9（P0-2）：pending close WAL 覆盖本状态文件（且非本 close 事务自身）→
    # fail-closed 拒写（防止新写入被后续 recover 的旧快照覆盖丢失）
    # v1.1.0 A3-1（C05）：统一 canonical wal_guard 屏障；根路径修正为
    # PhysGo/（此前 path.parent.parent 指向 PhysGo/phases/ 导致 WAL 漏检）。
    from . import wal_guard
    physgo_dir = wal_guard.physgo_dir_for_path(path)
    if physgo_dir is not None:
        try:
            wal_guard.assert_no_pending_wal(physgo_dir, paths=[str(path)])
            wal_guard.assert_phase_writable(physgo_dir, path)
        except wal_guard.WalPendingError as exc:
            return {"written": False, "error_code": exc.error_code,
                    "error": str(exc), "kind": exc.kind,
                    "wal_paths": list(exc.wal_paths),
                    "corrupt": exc.corrupt}
        except wal_guard.PhaseArchivedError as exc:
            return {"written": False, "error_code": exc.error_code,
                    "error": str(exc), "path": exc.path}
    data = _canonicalize_plan_keys(data)
    errors = validate_status_file(data)
    if errors:
        return {"written": False, "error": f"refusing invalid status write: {errors[0]}"}
    if mutated:
        data["session"]["revision"] = int(data["session"].get("revision", 0)) + 1
    _write_status_file(path, data)
    return {"written": True, "revision": int(data["session"].get("revision", 0))}


def transact(root: str | Path, phase: str, fn, expected_revision: int | None = None) -> dict:
    """0.9-b4 CAS 事务写口（P0-01 加固：读-改-写全程持项目锁，TOCTOU 闭合）：

    在 project_lock(root) 内：读最新 .physgo-status.json（缺失 → 骨架懒创建）→
    fn(data) 就地修改 → _commit_status（校验 + revision 自增 + 原子写）。
    expected_revision 提供时做真 CAS：与**锁内刚读的磁盘值**比较，不匹配 →
    {"written": False, "error_code": "revision_conflict", ...}，不静默覆盖
    （多进程并发时一方明确冲突，绝不双方成功丢一项）。
    fn 返回 dict 时并入响应（{"written": True, **fn_result, "revision": N}）。
    fn 抛异常 → 原样传播（不落盘）。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    with tx_lock.project_lock(root):
        data = _read_status_file(path / PHASE_STATUS_FILENAME)
        before = json.loads(json.dumps(data, ensure_ascii=False))
        payload = fn(data)
        diff = _protected_transact_diff(before, data)
        if diff is not None:
            return {"written": False, "error_code": "protected_field_violation",
                    "error": f"transact 受限内核禁止修改受保护字段：{diff}"
                             f"（走专门 owner 接口/用户批准流程）"}
        commit = _commit_status(path / PHASE_STATUS_FILENAME, data,
                                expected_revision=expected_revision)
    if not commit["written"]:
        return commit
    out = {"written": True, "revision": commit["revision"]}
    if isinstance(payload, dict):
        out.update(payload)
    return out


def _protected_transact_diff(old: dict, new: dict) -> str | None:
    if old.get("close_history") != new.get("close_history"):
        return "close_history"
    if old.get("phase_acceptance") != new.get("phase_acceptance"):
        return "phase_acceptance"
    os_ = old.get("session") if isinstance(old.get("session"), dict) else {}
    ns_ = new.get("session") if isinstance(new.get("session"), dict) else {}
    for key in ("revision", "dirty", "last_saved_revision"):
        if os_.get(key) != ns_.get(key):
            return f"session.{key}"
    op = old.get("plans") if isinstance(old.get("plans"), dict) else {}
    np = new.get("plans") if isinstance(new.get("plans"), dict) else {}
    for key in sorted(set(op) | set(np)):
        oe = op.get(key) if isinstance(op.get(key), dict) else {}
        ne = np.get(key) if isinstance(np.get(key), dict) else {}
        for fld in ("acceptance", "content_review"):
            if oe.get(fld) != ne.get(fld):
                return f"plans.{key}.{fld}"
    return None


# ─── 损坏判定（§8：读口口径，比 validate_* 窄，读容错与 health 报告分离） ───


def _meta_corrupt(data) -> bool:
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return True
    primary = data.get("primary_type")
    if primary is not None and primary not in _PRIMARY_TYPES:
        return True
    subtypes = data.get("subtypes")
    if subtypes is not None:
        if not isinstance(subtypes, list):
            return True
        if any(s not in _PRIMARY_TYPES for s in subtypes):
            return True
    return False


def _assessment_corrupt(value) -> bool:
    if not isinstance(value, dict):
        return True
    if "status" in value and value.get("status") not in _ASSESSMENT_STATUSES:
        return True
    if "source" in value and value.get("source") not in _ASSESSMENT_SOURCES:
        return True
    if "evidence" in value and not isinstance(value.get("evidence"), list):
        return True
    if "updated_at" in value and not isinstance(value.get("updated_at"), str):
        return True
    if "stale" in value and not isinstance(value.get("stale"), bool):
        return True
    if "criteria" in value:
        criteria = value.get("criteria")
        if not isinstance(criteria, list) or any(
                not isinstance(c, dict) or not isinstance(c.get("criterion_id"), str)
                for c in criteria):
            return True
    return False


def _acceptance_corrupt(value) -> bool:
    if not isinstance(value, dict):
        return True
    if "accepted_by_user" in value and not isinstance(value.get("accepted_by_user"), bool):
        return True
    if "accepted_at" in value and value.get("accepted_at") is not None \
            and not isinstance(value.get("accepted_at"), str):
        return True
    if "stale" in value and not isinstance(value.get("stale"), bool):
        return True
    return False


def _status_corrupt(data) -> bool:
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return True
    if not isinstance(data.get("plans"), dict):
        return True
    if not isinstance(data.get("phase_acceptance"), dict):
        return True
    if not isinstance(data.get("session"), dict):
        return True
    for key, entry in data["plans"].items():
        if not isinstance(key, str) or not isinstance(entry, dict):
            return True
        if entry.get("assessment") is not None and _assessment_corrupt(entry["assessment"]):
            return True
        if entry.get("acceptance") is not None and _acceptance_corrupt(entry["acceptance"]):
            return True
    if _acceptance_corrupt(data["phase_acceptance"]):
        return True
    session = data["session"]
    if "dirty" in session and not isinstance(session.get("dirty"), bool):
        return True
    if "last_saved_revision" in session and not isinstance(session.get("last_saved_revision"), int):
        return True
    return False


# ─── 读口（§6.2） ─────────────────────────────────────────────────────────────


def read_phase_meta(root: str | Path, phase: str) -> dict | None:
    """读 .physgo-phase.json 为 dict；文件缺失或损坏 → None（不抛、不猜测）。

    health 用 meta_file_status 区分缺失/损坏；损坏口径见 §8
    （JSON 不可解析 / schema_version 越界 / 非法枚举；重复/未排序 subtype 不属损坏）。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return None
    meta = path / PHASE_META_FILENAME
    if not meta.is_file():
        return None
    data = pc.read_json_file(meta)
    return None if _meta_corrupt(data) else data


def meta_file_status(root: str | Path, phase: str) -> str:
    """.physgo-phase.json 三态："ok" / "missing" / "invalid"（state_json_status 三态先例）。"""
    path = _phase_dir(root, phase)
    if path is None or not (path / PHASE_META_FILENAME).is_file():
        return "missing"
    data = pc.read_json_file(path / PHASE_META_FILENAME)
    return "invalid" if _meta_corrupt(data) else "ok"


def read_phase_status(root: str | Path, phase: str) -> dict:
    """读 .physgo-status.json：缺失 → 空状态骨架；损坏 → 抛 StatusError（fail-closed）。

    调用方（loader 等）捕获 StatusError 降级；未知字段容错保留（§7）。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return _empty_status()
    return _read_status_file(path / PHASE_STATUS_FILENAME)


def status_file_status(root: str | Path, phase: str) -> str:
    """.physgo-status.json 三态："ok" / "missing" / "invalid"（同上）。"""
    path = _phase_dir(root, phase)
    if path is None or not (path / PHASE_STATUS_FILENAME).is_file():
        return "missing"
    data = pc.read_json_file(path / PHASE_STATUS_FILENAME)
    return "invalid" if _status_corrupt(data) else "ok"


def normalize_plan_id(plan: str) -> str:
    """canonical 规范化 plan id（P0-ENG-01 统一入口，plan_id.canonical）：
    "4-1" → "04-01"；"4.1-03" → "04.1-03"（顶层段补零，与 phase 目录 padded
    命名一致）；非法 → ValueError。旧实现"十进制头段不补零"已废弃（0.9.8）。"""
    return plan_id.canonical(plan)


# ─── 校验（§6.2：health 与写口自检共用；空列表 = 合法） ───────────────────────


def validate_phase_meta(data: dict) -> list[str]:
    """校验 .physgo-phase.json 结构 + 枚举 + 规范化规则，返回错误字符串列表。

    比读口损坏口径更严：subtype 重复 / 含 primary_type / 未排序也报错
    （§2.1 规则 6、§9 H3），供 health 与 set-type 写口自检；读口对这三项容错。
    """
    if not isinstance(data, dict):
        return ["phase meta must be a JSON object"]
    errors: list[str] = []
    if data.get("schema_version") != SCHEMA_VERSION:
        errors.append(f"schema_version 必须为 {SCHEMA_VERSION}，got {data.get('schema_version')!r}")
    primary = data.get("primary_type")
    if primary is not None and primary not in _PRIMARY_TYPES:
        errors.append(f"primary_type 必须为 {'/'.join(_PRIMARY_TYPES)} 之一或 null，got {primary!r}")
    subtypes = data.get("subtypes", [])
    if not isinstance(subtypes, list):
        errors.append(f"subtypes 必须为数组，got {subtypes!r}")
    else:
        if any(not isinstance(s, str) for s in subtypes):
            errors.append("subtypes 元素必须为字符串")
        bad = [s for s in subtypes if isinstance(s, str) and s not in _PRIMARY_TYPES]
        if bad:
            errors.append(f"subtypes 含非法枚举：{bad!r}（期望 {'/'.join(_PRIMARY_TYPES)}）")
        if primary in subtypes:
            errors.append(f"subtypes 不得含 primary_type {primary!r}（账本 §1.2 规则 6）")
        if len(subtypes) != len(set(subtypes)):
            errors.append("subtypes 不得含重复元素")
        if subtypes != sorted(subtypes):
            errors.append("subtypes 必须排序规范化")
    return errors


def _assessment_errors(value, where: str, *, required: bool) -> list[str]:
    if value is None:
        return [f"{where} 必须为对象"] if required else []
    if not isinstance(value, dict):
        return [f"{where} 必须为对象"]
    errors: list[str] = []
    if value.get("status") not in _ASSESSMENT_STATUSES:
        errors.append(f"{where}.status 必须为 {'/'.join(_ASSESSMENT_STATUSES)} 之一，got {value.get('status')!r}")
    if value.get("source") not in _ASSESSMENT_SOURCES:
        errors.append(f"{where}.source 必须为 {'/'.join(_ASSESSMENT_SOURCES)} 之一，got {value.get('source')!r}")
    evidence = value.get("evidence")
    if not isinstance(evidence, list) or not evidence \
            or not all(isinstance(e, str) and e for e in evidence):
        errors.append(f"{where}.evidence 必须为非空字符串数组（P2 附证据硬要求）")
    if not isinstance(value.get("updated_at"), str) or not value.get("updated_at"):
        errors.append(f"{where}.updated_at 必须为字符串（ISO 8601，带时区、秒精度）")
    if "stale" in value and not isinstance(value.get("stale"), bool):
        errors.append(f"{where}.stale 必须为布尔")
    if "stale_reason" in value and not isinstance(value.get("stale_reason"), str):
        errors.append(f"{where}.stale_reason 必须为字符串（0.9-b2 additive）")
    # 1.0.0 P1（R-02 additive）：provisional/reviewed_by 出现时校验类型与组合；
    # 字段缺省 = 旧式 assessment，读/写/收口均兼容（不改存量）。
    if "provisional" in value and not isinstance(value.get("provisional"), bool):
        errors.append(f"{where}.provisional 必须为布尔（R-02 additive）")
    if "reviewed_by" in value:
        reviewed_by = value.get("reviewed_by")
        if not isinstance(reviewed_by, str) or reviewed_by not in _ASSESSMENT_REVIEWERS:
            errors.append(f"{where}.reviewed_by 必须为 {'/'.join(_ASSESSMENT_REVIEWERS)} 之一，"
                          f"got {reviewed_by!r}")
    if value.get("provisional") is True and value.get("reviewed_by") is not None:
        errors.append(f"{where}.provisional=true 时不得同时给 reviewed_by"
                      f"（暂定评估不能标最终审查者）")
    criteria = value.get("criteria")
    if criteria is not None:
        if not isinstance(criteria, list) or not criteria:
            errors.append(f"{where}.criteria 必须为非空列表（0.9.8 P0-ENG-03 additive）")
        else:
            seen: set[str] = set()
            for c in criteria:
                if not isinstance(c, dict) \
                        or not isinstance(c.get("criterion_id"), str) or not c.get("criterion_id"):
                    errors.append(f"{where}.criteria 项必须为 {{criterion_id, status, evidence}}")
                    continue
                cid = c["criterion_id"]
                if cid in seen:
                    errors.append(f"{where}.criteria.{cid} 重复")
                seen.add(cid)
                if c.get("status") not in _ASSESSMENT_STATUSES:
                    errors.append(f"{where}.criteria.{cid}.status 必须为 {'/'.join(_ASSESSMENT_STATUSES)} 之一")
                if not isinstance(c.get("evidence"), list) or not c.get("evidence") \
                        or not all(isinstance(e, str) and e for e in c.get("evidence")):
                    errors.append(f"{where}.criteria.{cid}.evidence 必须为非空字符串数组")
    return errors


def _acceptance_errors(value, where: str, *, required: bool) -> list[str]:
    if value is None:
        return [f"{where} 必须为对象"] if required else []
    if not isinstance(value, dict):
        return [f"{where} 必须为对象"]
    accepted = value.get("accepted_by_user")
    if not isinstance(accepted, bool):
        return [f"{where}.accepted_by_user 必须为布尔"]
    accepted_at = value.get("accepted_at")
    if accepted:
        if not isinstance(accepted_at, str) or not accepted_at:
            return [f"{where}.accepted_at 在 accepted_by_user=true 时必须为字符串"]
    elif accepted_at is not None:
        return [f"{where}.accepted_at 在 accepted_by_user=false 时必须为 null"]
    if "stale" in value and not isinstance(value.get("stale"), bool):
        return [f"{where}.stale 必须为布尔"]
    if "stale_reason" in value and not isinstance(value.get("stale_reason"), str):
        return [f"{where}.stale_reason 必须为字符串（0.9-b2 additive）"]
    override = value.get("override")
    if override is not None:
        if not isinstance(override, dict):
            return [f"{where}.override 必须为对象"]
        if not isinstance(override.get("reason"), str) or not override.get("reason"):
            return [f"{where}.override.reason 必须为非空字符串（用户强制拍板原因）"]
        if not isinstance(override.get("at"), str) or not override.get("at"):
            return [f"{where}.override.at 必须为字符串（ISO 8601）"]
        exemptions = override.get("exemptions")
        if exemptions is not None:
            if not isinstance(exemptions, list) or not exemptions:
                return [f"{where}.override.exemptions 必须为非空列表（0.9.8 additive）"]
            seen: set[str] = set()
            for e in exemptions:
                if not isinstance(e, dict) \
                        or not isinstance(e.get("criterion_id"), str) or not e.get("criterion_id") \
                        or not isinstance(e.get("reason"), str) or not e.get("reason").strip():
                    return [f"{where}.override.exemptions 项必须为 {{criterion_id, reason}}"]
                if e["criterion_id"] in seen:
                    return [f"{where}.override.exemptions 重复 {e['criterion_id']}"]
                seen.add(e["criterion_id"])
    return []


def validate_status_file(data: dict) -> list[str]:
    """校验 .physgo-status.json 结构 + 枚举，返回错误字符串列表（空 = 合法）。

    health 与写口自检共用；写口校验失败即拒绝写入（fail-closed）。
    plans 键：legacy 形态（可规范化但非 canonical）读路径容错（写口统一迁移，
    见 _commit_status）；同一 physical plan 两个键 → 冲突错误（0.9.8 P0-ENG-01）。
    """
    if not isinstance(data, dict):
        return ["status file must be a JSON object"]
    errors: list[str] = []
    if data.get("schema_version") != SCHEMA_VERSION:
        errors.append(f"schema_version 必须为 {SCHEMA_VERSION}，got {data.get('schema_version')!r}")
    decl_hash = data.get("plan_decl_hash")
    if decl_hash is not None and not isinstance(decl_hash, str):
        errors.append("plan_decl_hash 必须为字符串（0.9.8 P0-ENG-02 additive）")
    plans = data.get("plans")
    if not isinstance(plans, dict):
        errors.append("plans 必须为对象")
    else:
        canonical_seen: dict[str, str] = {}
        for key, entry in plans.items():
            if not isinstance(key, str):
                errors.append(f"plans 键必须为字符串，got {key!r}")
                continue
            try:
                normalized = normalize_plan_id(key)
            except ValueError:
                errors.append(f"非法 plan 键：{key!r}（期望 NN-MM，如 04-01）")
                continue
            # 0.9.8（P0-ENG-01）：legacy 键（如十进制头段不补零 "4.1-03"）读路径容错，
            # 写口在 _commit_status 统一规范化迁移；同一物理 plan 两个键 = 冲突必须报错。
            if normalized in canonical_seen:
                errors.append(f"plan 键冲突：{canonical_seen[normalized]!r} 与 {key!r} "
                              f"规范化后同为 {normalized!r}（同一物理 plan 两个 key）")
            else:
                canonical_seen[normalized] = key
            if not isinstance(entry, dict):
                errors.append(f"plans.{key} 必须为对象")
                continue
            if "plan_hash" in entry and (not isinstance(entry.get("plan_hash"), str)):
                errors.append(f"plans.{key}.plan_hash 必须为字符串（PLAN SHA-256，0.9-b2）")
            errors.extend(_assessment_errors(entry.get("assessment"), f"plans.{key}.assessment", required=False))
            errors.extend(_acceptance_errors(entry.get("acceptance"), f"plans.{key}.acceptance", required=False))
    errors.extend(_acceptance_errors(data.get("phase_acceptance"), "phase_acceptance", required=True))
    session = data.get("session")
    if not isinstance(session, dict):
        errors.append("session 必须为对象")
    else:
        if not isinstance(session.get("dirty"), bool):
            errors.append("session.dirty 必须为布尔")
        revision = session.get("last_saved_revision")
        if not isinstance(revision, int) or isinstance(revision, bool):
            errors.append("session.last_saved_revision 必须为整数")
        if "revision" in session and (not isinstance(session.get("revision"), int)
                                      or isinstance(session.get("revision"), bool)):
            errors.append("session.revision 必须为整数（0.9-b4 additive）")
    # 0.9.6-b2（fixup §3 b2 / addendum §6.3）：legacy ghost 隔离区（顶层 additive，
    # schema_version 维持 1；旧文件缺省兼容 = 键缺失合法）
    orphaned = data.get("orphaned_plans")
    if orphaned is not None:
        if not isinstance(orphaned, dict):
            errors.append("orphaned_plans 必须为对象（0.9.6-b2 additive）")
        else:
            for key, entry in orphaned.items():
                if not isinstance(key, str):
                    errors.append(f"orphaned_plans 键必须为字符串，got {key!r}")
                    continue
                if not isinstance(entry, dict):
                    errors.append(f"orphaned_plans.{key} 必须为对象")
                    continue
                migrated = entry.get("_migrated")
                # 原条目字段（metadata/assessment/acceptance…）按历史保留、不重新
                # 校验枚举（隔离区 = 历史档案）；migration marker 必须存在且形状合法
                if not isinstance(migrated, dict) \
                        or not isinstance(migrated.get("at"), str) or not migrated.get("at") \
                        or not isinstance(migrated.get("from_plan_key"), str) \
                        or not migrated.get("from_plan_key"):
                    errors.append(f"orphaned_plans.{key}._migrated 必须为"
                                  f" {{at, from_plan_key}}（迁移注记，0.9.6-b2）")
    return errors


# ─── 写口（§6.2；写者规则 §4：assessment 写口 = 审查/验证类 skill，
#     acceptance/session 写口 = save-work 收口） ────────────────────────────────


# 0.9.8（P0-ENG-02）：逐 plan 小节 hash + phase 级声明 hash（0.9-b2 整文件 hash 升级）

def plan_file_hash(root: str | Path, phase: str) -> str | None:
    """整文件 SHA-256（<NN>-PLAN.md，缺省回退 PLAN.md）；文件缺失 → None。

    0.9.8 起仅作 legacy 迁移识别用（旧条目存的整文件 hash 与当前整文件 hash
    相等 → 内容未变，保守不误报 stale）；新条目写逐 plan 小节 hash。
    """
    info = pc.find_phase(root, phase)
    if info is None:
        return None
    phase_dir = Path(root) / info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    path = phase_dir / f"{padded}-PLAN.md"
    if not path.is_file():
        path = phase_dir / "PLAN.md"
    if not path.is_file():
        return None
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _plan_sections_by_id(root: str | Path, phase: str) -> dict:
    """PLAN 解析结果 → {plan_id: {criteria, canonical_text}}；不可解析 → {}。"""
    from .plan_parser import parse_phase_plan

    parsed = parse_phase_plan(root, phase)
    if not parsed.get("parsed"):
        return {}
    return {s["id"]: s for s in parsed.get("plan_sections") or [] if isinstance(s, dict)}


def plan_section_hash(root: str | Path, phase: str, plan_key: str) -> str | None:
    """该 plan 小节规范化内容 SHA-256（canonical_text）；不可解析/未声明 → None。"""
    section = _plan_sections_by_id(root, phase).get(plan_key)
    if not section or not section.get("canonical_text"):
        return None
    return hashlib.sha256(section["canonical_text"].encode("utf-8")).hexdigest()


def plan_decl_hash(root: str | Path, phase: str) -> str | None:
    return _declaration(root, phase)[0]


def _declaration(root: str | Path, phase: str) -> tuple[str | None, str | None, str]:
    """phase 级声明 hash：type 声明行 + 有序 plan ID 集（影响全 phase 的全局约定）。"""
    from .plan_parser import parse_phase_plan

    parsed = parse_phase_plan(root, phase)
    if not parsed.get("parsed"):
        return None, None, ""
    decl = parsed.get("type_decl") or {}
    subs = ",".join(decl.get("subtypes")) if decl.get("subtypes") else ""
    ids = " ".join(s["id"] for s in parsed.get("plan_sections") or [])
    canon = f"{decl.get('primary_type')}|{subs}|{ids}"
    return hashlib.sha256(canon.encode("utf-8")).hexdigest(), parsed.get("shared_hash"), canon.rsplit("|", 1)[0]


def _entry_hash_matches(entry: dict, section_hash: str | None, whole_hash: str | None) -> bool:
    """存量 hash 与当前内容比对：小节 hash 相等（新），或整文件 hash 相等
    （0.9.7 legacy——整文件未变 → 保守判定该 plan 内容未变，不误报 stale）。"""
    stored = entry.get("plan_hash")
    if stored is None:
        return False
    return (section_hash is not None and stored == section_hash) or \
           (whole_hash is not None and stored == whole_hash)


def _mark_judgements_stale(entry: dict) -> bool:
    changed = False
    for key in ("assessment", "acceptance"):
        obj = entry.get(key)
        if (isinstance(obj, dict) and not obj.get("stale")
                and (key == "assessment" or obj.get("accepted_by_user") or changed)):
            changed = True
            obj["stale"] = True
            obj["stale_reason"] = "plan_changed"
    return changed


def _stale_entries_on_hash_change(entry: dict, section_hash: str | None,
                                  whole_hash: str | None) -> bool:
    """单条目小节 hash 比对：不匹配（且非 legacy 整文件命中）→ 置 stale 并刷新。
    返回是否置 stale。

    PLAN 不可解析/缺失（section_hash=None）且条目有存量 hash → 绑定无法验证，
    fail-closed 置 stale（旧判定不得在 PLAN 损坏时继续有效）。"""
    stored = entry.get("plan_hash")
    changed = (stored is not None
               and (section_hash is None
                    or not _entry_hash_matches(entry, section_hash, whole_hash)))
    if changed:
        changed = _mark_judgements_stale(entry)
    if section_hash is None:
        entry.pop("plan_hash", None)
    else:
        entry["plan_hash"] = section_hash
    return changed


@_locked
def sync_plan_hashes(root: str | Path, phase: str, plan: str | None = None) -> dict:
    """PLAN 修订后的 stale 同步（plan-phase 写盘后调用；幂等；0.9.8 P0-ENG-02）。

    plan 指定 → 该 plan 条目；plan=None → 本 phase 全部已登记条目。
    - 逐 plan 小节 hash 不匹配 → 该条目 assessment/acceptance 置 stale；
    - 共享前提变化 → 全部既有判断置 stale；新增编号或调整顺序仅提醒复核；
    - legacy 整文件 hash 与当前整文件 hash 相等 → 保守不误报（迁移识别）；
    - PLAN 文件缺失/不可解析 → 清 hash 不标 stale。
    文件缺失 → 懒创建。返回含 staled_on_plan_change / decl_changed。
    """
    plan_key = None
    if plan is not None:
        try:
            plan_key = normalize_plan_id(plan)
        except ValueError as exc:
            return {"written": False, "error": str(exc)}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    sections = _plan_sections_by_id(root, phase)
    whole = plan_file_hash(root, phase)
    decl_current, shared, types = _declaration(root, phase)
    decl_changed = (data.get("plan_decl_hash") is not None and decl_current is not None
                    and data["plan_decl_hash"] != decl_current)
    old_shared = data.get("plan_shared_hash")
    shared_changed = old_shared is not None and shared != old_shared
    if old_shared is None and decl_changed:
        ids = list(sections)
        shared_changed = not any(hashlib.sha256((types + "|" + " ".join(keys)).encode()).hexdigest()
                                 == data["plan_decl_hash"] for keys in
                                 [list(data["plans"]), *(ids[:i] for i in range(1, len(ids)))])
    changed_ids: list[str] = []
    targets = data["plans"].items() if plan_key is None or shared_changed else \
        [(plan_key, data["plans"].get(plan_key))] if isinstance(data["plans"].get(plan_key), dict) else []
    for key, entry in targets:
        if not isinstance(entry, dict):
            continue
        section_hash = (hashlib.sha256(sections[key]["canonical_text"].encode("utf-8")).hexdigest()
                        if key in sections else None)
        if shared_changed and _mark_judgements_stale(entry):
            changed_ids.append(key)
        if _stale_entries_on_hash_change(entry, section_hash, whole):
            changed_ids.append(key)
    if decl_current is None:
        data.pop("plan_decl_hash", None)
    else:
        data["plan_decl_hash"] = decl_current
        data["plan_shared_hash"] = shared
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "plan": plan_key,
            "staled_on_plan_change": sorted(set(changed_ids)),
            "decl_changed": bool(decl_changed), "shared_changed": shared_changed, "revision": commit["revision"]}


def _assessment_field_errors(status, source, evidence) -> list[str]:
    errors: list[str] = []
    if status not in _ASSESSMENT_STATUSES:
        errors.append(f"invalid assessment status: {status!r}（期望 {'/'.join(_ASSESSMENT_STATUSES)}）")
    if source not in _ASSESSMENT_SOURCES:
        errors.append(f"invalid assessment source: {source!r}（期望 {'/'.join(_ASSESSMENT_SOURCES)}）")
    if not isinstance(evidence, list) or not evidence \
            or not all(isinstance(e, str) and e for e in evidence):
        errors.append("evidence 必须为非空字符串数组（P2 附证据硬要求）")
    return errors


def _provisional_field_errors(provisional, reviewed_by) -> list[str]:
    """write_assessment 的 R-02 写口校验（provisional / reviewed_by）。

    可选字段语义：provisional 缺省（None）→ 不写字段 = 旧式兼容；
    true → 暂定，不得带 reviewed_by；false → 最终，必须带合法 reviewed_by。
    """
    errors: list[str] = []
    if provisional is not None and not isinstance(provisional, bool):
        errors.append(f"provisional 必须为布尔或 None，got {provisional!r}")
    if reviewed_by is not None \
            and (not isinstance(reviewed_by, str) or reviewed_by not in _ASSESSMENT_REVIEWERS):
        errors.append(f"reviewed_by 必须为 {'/'.join(_ASSESSMENT_REVIEWERS)} 之一，"
                      f"got {reviewed_by!r}")
    if provisional is True and reviewed_by is not None:
        errors.append("provisional=true 时不得同时给 reviewed_by"
                      "（暂定评估不能标最终审查者；review 须写 provisional=false）")
    if provisional is False and reviewed_by is None:
        errors.append(f"provisional=false 必须给 reviewed_by ∈ "
                      f"{'/'.join(_ASSESSMENT_REVIEWERS)}（最终评估必须有 review 写者）")
    if provisional is None and reviewed_by is not None:
        errors.append("给 reviewed_by 时必须显式 provisional=false"
                      "（review 写最终评估；不得配缺省 provisional）")
    return errors


def _assessment_finality_error(assessment) -> tuple[str, str] | None:
    """收口侧最终性门（1.0.0 P1 R-02；close_plan 与 apply_acceptance 共用）。

    - `provisional: true` → `provisional_assessment`（暂定评估不得收口）；
    - `provisional: false` 但 `reviewed_by` 缺省/不在允许集 →
      `unreviewed_assessment`（最终 pass 必须由 review 写者落章）；
    - `provisional` 缺省/None = 旧式 assessment → 兼容放行（None，不改存量）；
    - 非法类型 → `invalid_assessment`（fail-closed，不走兼容分支）。
    """
    if not isinstance(assessment, dict):
        return None
    provisional = assessment.get("provisional")
    if provisional is True:
        return ("provisional_assessment",
                "assessment 仍为暂定（provisional: true），不得收口；"
                f"须由 {'/'.join(_ASSESSMENT_REVIEWERS)} 写最终评估"
                "（provisional: false + reviewed_by）")
    if provisional is None:
        return None
    if provisional is False:
        reviewed_by = assessment.get("reviewed_by")
        if reviewed_by not in _ASSESSMENT_REVIEWERS:
            return ("unreviewed_assessment",
                    f"assessment 未标注合法最终审查者（reviewed_by={reviewed_by!r}，"
                    f"期望 {'/'.join(_ASSESSMENT_REVIEWERS)} 之一）")
        return None
    return ("invalid_assessment",
            f"assessment.provisional 必须为布尔或 None，got {provisional!r}")


def _plan_criteria_ids(root: str | Path, phase: str, plan_key: str) -> list[str]:
    """PLAN 声明的 criterion ID 集（顺序）；不可解析/未声明 → []（调用方 fail-closed）。"""
    section = _plan_sections_by_id(root, phase).get(plan_key)
    if not section:
        return []
    return [c["id"] for c in section.get("criteria") or []]


def _criteria_field_errors(root: str | Path, phase: str, plan_key: str,
                           criteria) -> list[str]:
    """write_assessment 的 criteria 参数校验（0.9.8 P0-ENG-03）：

    - 必须为非空列表，每项 {criterion_id, status, evidence}；
    - criterion_id 必须 ∈ PLAN 声明集（PLAN 不可解析 → fail-closed 拒绝）；
    - status 枚举；evidence 非空字符串数组；
    - 可选 `reviewed_by`（混合专项 plan 需逐 criterion 标注），值域同最终审查者。
    """
    if criteria is None:
        return []
    declared = _plan_criteria_ids(root, phase, plan_key)
    if not declared:
        return [f"plan {plan_key!r} 无可用 criterion 声明（PLAN 不可解析/未声明/无完成标准）"
                f"——criteria 写入拒绝（fail-closed）"]
    if not isinstance(criteria, list) or not criteria:
        return ["criteria 必须为非空列表（逐 criterion 结果）"]
    errors: list[str] = []
    seen: set[str] = set()
    for c in criteria:
        if not isinstance(c, dict):
            errors.append("criteria 项必须为对象 {criterion_id, status, evidence}")
            continue
        cid = c.get("criterion_id")
        if not isinstance(cid, str) or not cid:
            errors.append(f"criteria 项缺 criterion_id：{c!r}")
            continue
        if cid not in declared:
            errors.append(f"criterion {cid!r} 不在 PLAN 声明集 {declared} 内")
        if cid in seen:
            errors.append(f"criterion {cid!r} 重复")
        seen.add(cid)
        if c.get("status") not in _ASSESSMENT_STATUSES:
            errors.append(f"criteria.{cid}.status 非法：{c.get('status')!r}")
        if not isinstance(c.get("evidence"), list) or not c.get("evidence") \
                or not all(isinstance(e, str) and e for e in c.get("evidence")):
            errors.append(f"criteria.{cid}.evidence 必须为非空字符串数组")
        if "reviewed_by" in c:
            reviewer = c.get("reviewed_by")
            if not isinstance(reviewer, str) or reviewer not in _ASSESSMENT_REVIEWERS:
                errors.append(f"criteria.{cid}.reviewed_by 必须为 "
                              f"{'/'.join(_ASSESSMENT_REVIEWERS)} 之一，"
                              f"got {reviewer!r}")
    return errors


@_locked
def write_assessment(root: str | Path, phase: str, plan: str, *,
                     status: str, source: str, evidence: list,
                     criteria: list | None = None,
                     provisional: bool | None = None,
                     reviewed_by: str | None = None) -> dict:
    """审查/验证类 skill 写口（§4）：覆盖该 plan 的 assessment。

    - 校验 status/source 枚举与 evidence 非空 → 归一化 plan id → 写 assessment
      （updated_at = 当前带时区 ISO，秒精度）；
    - 0.9.5-b3（v0.9.5-fixup.md G-P1-01/B10）：PLAN 可解析且声明集非空时，
      plan ∉ declared → 拒写 `undeclared_plan`（零写盘——防 typo 幽灵键）；
      无 PLAN / 不可解析 / 声明集为空（旧式叙事 PLAN）→ 宽松写（防破坏存量流）；
    - 0.9.8（P0-ENG-03）：可选 criteria（逐 criterion 结果，见 _criteria_field_errors）；
      旧 evidence[] 保留为派生并集兼容（acceptance 强制 criteria 覆盖）；
    - 1.0.0 P1（R-02 additive，可选字段）：provisional 缺省（None）→ **不写**
      provisional 字段 = 旧式兼容（verify-work / deep-review 等旧调用行为不变）；
      execute 写 `provisional: true`（暂定，close_plan 拒绝，不得带 reviewed_by）；
      review 写 `provisional: false` + `reviewed_by` ∈ {phy-derivation-review,
      phy-code-review}（最终，可收口；缺 reviewed_by / 非法 → 拒写）；
      旧式 assessment 无此两字段仍被读/校验/收口兼容；
    - 1.0.0 P0-04 写口锁：已有 assessment 为专项写入（provisional 为 True/False
      或 reviewed_by 非空）且本次调用未显式给 provisional（通用核验旧式写）→
      `assessment_finality_locked` 零写盘拒绝（不改 updated_at、不 stale acceptance）；
      显式 provisional 的专项重写、旧式 → 旧式覆盖不受影响；
    - 1.0.0 复审 05（issue A）：`provisional: false` 时 reviewed_by 必须绑定该 plan
      的专项工件类型（仅 CODE-PLAN → phy-code-review；仅 PHYSICS-BRIEF 等 →
      phy-derivation-review；两类都有 → 逐 criterion reviewed_by + 汇总与至少一个
      criterion 一致）。不匹配 → `reviewer_plan_mismatch` 零写盘；普通 plan
      （无专项工件）不绑定，旧行为不变；
    - 1.0.0 复审 05（issue B）：专项工件识别除 `work/code`、`work/derivation` 外，
      也认 `PhysGo/archived/<plan_key>[-<slug>]/` 归档包；整包归档后通用核验仍被
      `assessment_finality_locked` 拒绝，最终审查者绑定继续生效；
    - 该 plan 已有 acceptance 且 accepted_by_user == true → 置其 stale: true
      （不撤销、不改其他字段，历史值保留，§5.2）；
    - 原子写；写前整文件 validate_status_file，失败拒绝写入（fail-closed）；
    - 文件损坏 → 抛 StatusError（不覆盖损坏数据）；文件缺失 → 懒创建。
    """
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError as exc:
        return {"written": False, "error": str(exc)}
    declared = _declared_plan_keys(root, phase)
    if declared["usable"] and declared["keys"] and plan_key not in declared["keys"]:
        return {"written": False, "error_code": "undeclared_plan",
                "error": f"plan '{plan_key}' 不在当前 PLAN 声明集内"
                         f"（PLAN 未声明——不猜测，拒绝写入；typo 请核对声明集）"}
    field_errors = _assessment_field_errors(status, source, evidence)
    if field_errors:
        return {"written": False, "error": field_errors[0]}
    provisional_errors = _provisional_field_errors(provisional, reviewed_by)
    if provisional_errors:
        return {"written": False, "error_code": "invalid_assessment_flags",
                "error": provisional_errors[0]}
    criteria_errors = _criteria_field_errors(root, phase, plan_key, criteria)
    if criteria_errors:
        return {"written": False, "error_code": "invalid_criteria",
                "error": criteria_errors[0]}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    # 1.0.0 复审 05（issue A）：新写最终评估时，reviewed_by 必须绑定该 plan 的
    # 专项工件类型（work 或归档包）；普通 plan 无专项工件 → 不绑定（保持旧行为）。
    if provisional is False:
        binding_error = _reviewer_binding_error(
            _specialist_artifact_kinds(root, phase, plan_key), reviewed_by, criteria)
        if binding_error is not None:
            return {"written": False, "error_code": binding_error[0],
                    "error": binding_error[1]}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    entry = data["plans"].setdefault(plan_key, {})
    # 1.0.0 P0-04（专项 assessment 写入边界）：已有专项写入（provisional 显式
    # 为 True/False 或 reviewed_by 非空）时，只允许显式 provisional 的专项重写；
    # 通用核验（provisional=None 旧式写）不得覆盖最终性/暂定标记 → 零写盘拒绝。
    existing_assessment = entry.get("assessment")
    if provisional is None and isinstance(existing_assessment, dict):
        existing_provisional = existing_assessment.get("provisional")
        existing_reviewer = existing_assessment.get("reviewed_by")
        if (existing_provisional is True or existing_provisional is False
                or (isinstance(existing_reviewer, str) and existing_reviewer.strip())):
            return {
                "written": False,
                "error_code": "assessment_finality_locked",
                "error": f"plan '{plan_key}' 已有专项/最终 assessment"
                         f"（provisional/reviewed_by），通用核验不得覆盖；"
                         f"请写独立验证报告（work/reviews/<NN>-VERIFY-DRAFT.md），"
                         f"把新发现交回 phy-code-review / phy-derivation-review "
                         f"更新 assessment（显式 provisional + reviewed_by）",
            }
    # 1.0.0 复审 04：专项 plan 的**首次** assessment 也不能由通用核验写。
    # 代码族/推导族在 assessment 之前就有 CODE-PLAN / PHYSICS-BRIEF 工件；
    # 只看已有 assessment 字段会漏掉“尚未写入”的窗口。限定 canonical plan key，
    # 普通 plan 不受影响；专项审查显式 provisional 仍可写。
    # 1.0.0 复审 05（issue B）：工件已整包归档时，从 `PhysGo/archived/` 识别。
    specialist = _specialist_artifact_kinds(root, phase, plan_key)
    if provisional is None and (specialist["code"] or specialist["derivation"]):
        first = (specialist["derivation"] or specialist["code"])[0]
        kind = _specialist_kind_label(first)
        return {
            "written": False,
            "error_code": "assessment_finality_locked",
            "error": f"plan '{plan_key}' 已有专项工件（{kind}: "
                     f"{_display_path(root, first)}），通用核验不得首次写入；"
                     f"请写独立验证报告（work/reviews/<NN>-VERIFY-DRAFT.md），"
                     f"把新发现交回 phy-code-review / phy-derivation-review "
                     f"更新 assessment（显式 provisional + reviewed_by）",
        }
    # 0.9.8（P0-ENG-02）：逐 plan 小节 hash（PLAN 内容变化 → 旧判定置 stale）+ decl hash
    decl_hash, shared, _ = _declaration(root, phase)
    if decl_hash is not None:
        if data.get("plan_shared_hash") not in (None, shared):
            return {"written": False, "error": "Shared PLAN changed. Run phase_sync_plan first."}
        data["plan_decl_hash"] = decl_hash
        data["plan_shared_hash"] = shared
    _stale_entries_on_hash_change(entry, plan_section_hash(root, phase, plan_key),
                                  plan_file_hash(root, phase))
    acceptance = entry.get("acceptance") if isinstance(entry.get("acceptance"), dict) else None
    acceptance_staled = False
    if acceptance is not None and acceptance.get("accepted_by_user") is True:
        acceptance["stale"] = True
        acceptance_staled = True
    assessment = {
        "status": status,
        "source": source,
        "evidence": list(evidence),
        "updated_at": _now_iso(),
    }
    if provisional is not None:
        assessment["provisional"] = provisional
    if reviewed_by is not None:
        assessment["reviewed_by"] = reviewed_by
    if criteria is not None:
        rendered_criteria = []
        for c in criteria:
            item = {"criterion_id": c["criterion_id"], "status": c["status"],
                    "evidence": list(c["evidence"])}
            if "reviewed_by" in c:
                # 混合专项 plan 的逐 criterion 审查者（write 前已校验值域）。
                item["reviewed_by"] = c["reviewed_by"]
            rendered_criteria.append(item)
        assessment["criteria"] = rendered_criteria
    # ENG-1（v1.0.0）：写入本次核验的证据版本（路径 + sha256 / 目录清单 /
    # URL 稳定引用 / observation 摘要）。读侧据此判断原地改写/删除；
    # 旧记录无此字段 → needs_recheck（不静默通过）。
    from . import evidence as _evidence
    assessment["evidence_versions"] = _evidence.snapshot_assessment(assessment, root)
    entry["assessment"] = assessment
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "plan": plan_key, "acceptance_staled": acceptance_staled,
            "revision": commit["revision"]}


@_locked
def mark_stale(root: str | Path, phase: str, plan: str | None = None) -> dict:
    """reopen/reset/set-type 连带失效（§5.2）：置 stale: true，保留历史值。

    plan 指定 → 该 plan 的 assessment/acceptance（存在才写）；
    plan=None → 全部 plans 的 assessment/acceptance + phase_acceptance。
    未命中的 plan 不报错、不创建空条目；文件缺失时懒创建（全量标记空骨架）。
    """
    plan_key = None
    if plan is not None:
        try:
            plan_key = normalize_plan_id(plan)
        except ValueError as exc:
            return {"written": False, "error": str(exc)}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    assessment_staled = False
    acceptance_staled = False
    phase_acceptance_staled = False
    if plan_key is None:
        for entry in data["plans"].values():
            if not isinstance(entry, dict):
                continue
            if isinstance(entry.get("assessment"), dict):
                entry["assessment"]["stale"] = True
                assessment_staled = True
            if isinstance(entry.get("acceptance"), dict):
                entry["acceptance"]["stale"] = True
                acceptance_staled = True
        data["phase_acceptance"]["stale"] = True
        phase_acceptance_staled = True
    else:
        entry = data["plans"].get(plan_key)
        if isinstance(entry, dict):
            if isinstance(entry.get("assessment"), dict):
                entry["assessment"]["stale"] = True
                assessment_staled = True
            if isinstance(entry.get("acceptance"), dict):
                entry["acceptance"]["stale"] = True
                acceptance_staled = True
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "plan": plan_key, "assessment_staled": assessment_staled,
            "acceptance_staled": acceptance_staled, "phase_acceptance_staled": phase_acceptance_staled,
            "revision": commit["revision"]}


def _declared_plan_keys(root, phase: str) -> dict:
    """0.9-b2：PLAN 声明键（统一 parser；解析失败 → 视为不可用，fail-closed）。"""
    from .plan_parser import parse_phase_plan

    parsed = parse_phase_plan(root, phase)
    return {"usable": bool(parsed.get("parsed")), "keys": set(parsed.get("declared_plans") or [])}


def _criteria_coverage_unmet(root: str | Path, phase: str, plan_key: str,
                             entry: dict) -> list[dict]:
    """逐 criterion 覆盖检查（0.9.8 P0-ENG-03；ENG-1 严格层）：返回未满足清单
    [{criterion_id, issue}]。pass 的 evidence 必须经严格证据验证（文件实际存在且
    摘要可核；URL 仅格式合法不算 verified；合法归档迁移按同摘要定位放行）。"""
    declared = _plan_criteria_ids(root, phase, plan_key)
    if not declared:
        return []
    assessment = entry.get("assessment")
    criteria = assessment.get("criteria") if isinstance(assessment, dict) else None
    if not isinstance(criteria, list) or not criteria:
        return [{"criterion_id": cid, "issue": "无 criteria 覆盖（旧式 assessment）"}
                for cid in declared]
    versions = evidence.version_index(assessment)
    by_id = {c.get("criterion_id"): c for c in criteria if isinstance(c, dict)}
    unmet: list[dict] = []
    for cid in declared:
        c = by_id.get(cid)
        if c is None:
            unmet.append({"criterion_id": cid, "issue": "无结论"})
            continue
        if c.get("status") != "pass":
            unmet.append({"criterion_id": cid, "issue": f"status={c.get('status')}"})
            continue
        if not isinstance(c.get("evidence"), list) or not c.get("evidence"):
            unmet.append({"criterion_id": cid, "issue": "pass 无证据"})
            continue
        ok, bad = evidence.content_verified_all(c["evidence"], root, versions=versions)
        if not ok:
            unmet.append({"criterion_id": cid, "issue": f"证据不可验证：{bad}"})
    return unmet


def assessment_readiness(root: str | Path, phase: str, plan_key: str,
                         entry: dict) -> dict:
    """ENG-4（读侧派生）：该 plan 当前是否**可收口**（不写盘、不改 stale）。

    供 health/progress/suggest-next/close 预检共用，避免把暂定、失败、缺证据或
    证据版本失效的 assessment 当作待拍板。返回：
    {ready, state, assessment_status, needs_recheck, evidence_version_state,
     details}
    - state 枚举：missing / stale / fail / inconclusive / provisional /
      unreviewed / missing_evidence / evidence_stale / plan_changed /
      criteria_unmet / legacy_needs_recheck / final_pass；
    - legacy_needs_recheck：旧式 assessment 无 evidence_versions——**兼容可收口**
      （ready=True），但 needs_recheck=True，呈现层必须提示重验；
    - 其余非 final_pass 一律 ready=False（对应专项审查/补证入口）。
    """
    base = {"ready": False, "state": "missing", "assessment_status": None,
            "needs_recheck": False, "evidence_version_state": None, "details": []}
    assessment = entry.get("assessment") if isinstance(entry, dict) else None
    if not isinstance(assessment, dict) \
            or assessment.get("status") not in _ASSESSMENT_STATUSES:
        return base
    base["assessment_status"] = assessment.get("status")
    if assessment.get("stale") is True:
        base["state"] = "stale"
        return base
    status = assessment["status"]
    provisional = assessment.get("provisional")
    if status == "fail":
        base["state"] = "fail"
        return base
    if provisional is True:
        # 暂定评估（含 inconclusive）优先提示专项审查/补证，而不是待拍板。
        base["state"] = "provisional"
        return base
    if status != "pass":
        base["state"] = status
        return base
    if provisional is False and assessment.get("reviewed_by") not in _ASSESSMENT_REVIEWERS:
        base["state"] = "unreviewed"
        return base
    if not isinstance(assessment.get("evidence"), list) or not assessment.get("evidence"):
        base["state"] = "missing_evidence"
        return base
    version = evidence.compare_assessment(assessment, root)
    base["evidence_version_state"] = version["state"]
    base["details"] = list(version.get("details") or [])
    if version["state"] == "stale":
        base["state"] = "evidence_stale"
        base["needs_recheck"] = True
        return base
    stored = entry.get("plan_hash")
    current = plan_section_hash(root, phase, plan_key)
    if stored is not None and (current is None or stored != current):
        base["state"] = "plan_changed"
        return base
    criteria = assessment.get("criteria")
    legacy_criteria = not isinstance(criteria, list) or not criteria
    if not legacy_criteria:
        # 新式 assessment：逐 criterion 必须 pass 且证据严格可核（缺证据 → 补证）
        unmet = _criteria_coverage_unmet(root, phase, plan_key, entry)
        if unmet:
            base["state"] = "criteria_unmet"
            base["details"] = [f"{u['criterion_id']}: {u['issue']}" for u in unmet]
            return base
    if version["state"] == "legacy" or legacy_criteria:
        # 旧式记录兼容：无摘要 / 无 criteria 不阻塞“待拍板”，但标 needs_recheck
        # （收口时 apply_acceptance 的 criteria 门仍会独立判断）。
        base.update(ready=True, state="legacy_needs_recheck", needs_recheck=True)
        if legacy_criteria:
            base["details"].append("assessment 无 criteria 覆盖（旧式）——需重验补全")
    else:
        base.update(ready=True, state="final_pass")
    return base


@_locked
def apply_acceptance(root: str | Path, phase: str, plan: str, *,
                     accepted: bool, override: bool = False,
                     reason: str = "", exemptions: list | None = None) -> dict:
    """plan 级拍板（唯一写口 = save-work 收口，§4；0.9-b2 全量不变量 + 0.9.8 内容闭环）。

    不变量（accepted=True 时）：
      1. plan key ∈ 当前可解析 PLAN 的 declared_plans（缺失/未声明 → missing_plan）；
      2. 存在非 stale 的 pass assessment 且 evidence 非空 → 否则 missing_assessment；
      3. 0.9.8（P0-ENG-03）：每条声明 criterion 必须有 pass 结论且证据经
         evidence 解析验证 → 否则 criteria_unmet；
      4. 用户强制拍板须显式 override=true + 非空 reason；有未满足 criterion 时
         还须逐条豁免 exemptions=[{criterion_id, reason}]（精确覆盖未满足集）
         → 否则 override_exemptions_required；override 只豁免 2/3，不豁免 1；
    1.0.0 P1（R-02 additive）：accepted=True 还须过最终性门（与 close_plan 共用
    _assessment_finality_error）：provisional: true → `provisional_assessment`；
    显式 provisional: false 但 reviewed_by 非法/缺省 → `unreviewed_assessment`；
    旧式 assessment 无 provisional 字段 → 兼容放行。override 不豁免该门。
    accepted=False（否决/暂缓重拍）也须 plan key 已声明（不变量 1）。
    通过后写 acceptance（含 override 时带 override 字段），清除既有 stale，
    并刷新条目小节 hash（写后 PLAN 未变则 hash 一致）。
    """
    if override:
        return {"written": False, "error_code": "override_removed",
                "error": "override 新写语义已移除（D15/INV-04/UD-007）："
                         "不接受 override=true；历史 acceptance.override 仅只读兼容"}
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError as exc:
        return {"written": False, "error": str(exc)}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    declared = _declared_plan_keys(root, phase)
    if not declared["usable"] or plan_key not in declared["keys"]:
        return {"written": False, "error_code": "missing_plan",
                "error": f"plan {plan_key!r} 不在当前可解析 PLAN 的声明集内"
                         f"（PLAN 缺失/未声明/坏格式——不猜测，拒绝写入）"}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    entry = data["plans"].setdefault(plan_key, {})
    # 0.9.8（P0-ENG-02）：逐 plan 小节 hash（PLAN 内容变化 → 旧判定置 stale）+ decl hash
    decl_hash, shared, _ = _declaration(root, phase)
    if decl_hash is not None:
        if data.get("plan_shared_hash") not in (None, shared):
            return {"written": False, "error": "Shared PLAN changed. Run phase_sync_plan first."}
        data["plan_decl_hash"] = decl_hash
        data["plan_shared_hash"] = shared
    _stale_entries_on_hash_change(entry, plan_section_hash(root, phase, plan_key),
                                  plan_file_hash(root, phase))
    # 1.0.0 P1（R-02）：最终性门先于 override——暂定/未审查评估不得被强制拍板绕过。
    # 仅对「非 stale 的 pass assessment」生效（其余沿用下方 missing_assessment 语义）。
    if accepted:
        finality_assessment = entry.get("assessment")
        if (isinstance(finality_assessment, dict)
                and finality_assessment.get("status") == "pass"
                and finality_assessment.get("stale") is not True):
            finality_error = _assessment_finality_error(finality_assessment)
            if finality_error is not None:
                return {"written": False, "error_code": finality_error[0],
                        "error": finality_error[1]}
    # ENG-1（v1.0.0）：收口预检绑定 assessment 证据版本——写入后被原地改写/删除
    # → `evidence_stale`（先重验并重写 assessment，再拍板）。旧记录无摘要 → 兼容
    # 放行但标 needs_recheck（不静默通过，health/progress 会提示）。
    version = evidence.compare_assessment(entry.get("assessment"), root)
    if accepted and version["state"] == "stale":
        return {"written": False, "error_code": "evidence_stale",
                "error": f"plan {plan_key!r} 的 assessment 证据版本已失效"
                         f"（{'; '.join(version.get('details') or [])[:240]}）——"
                         f"证据被改写/删除后必须先重验并重写 assessment，再拍板；"
                         f"历史 acceptance 不会被自动撤销"}
    unmet = _criteria_coverage_unmet(root, phase, plan_key, entry)
    if accepted and not override:
        assessment = entry.get("assessment")
        valid_pass = (isinstance(assessment, dict)
                      and assessment.get("status") == "pass"
                      and assessment.get("stale") is not True
                      and isinstance(assessment.get("evidence"), list)
                      and bool(assessment.get("evidence")))
        if not valid_pass:
            return {"written": False, "error_code": "missing_assessment",
                    "error": f"plan {plan_key!r} 缺少有效 pass assessment"
                             f"（非 stale + evidence 非空）；如需用户强制拍板，"
                             f"请显式 override=true + reason"}
        if unmet:
            return {"written": False, "error_code": "criteria_unmet",
                    "error": f"plan {plan_key!r} 内容闭环未满足：{unmet}"
                             f"（逐 criterion 补结论/证据，或 override=true + reason + "
                             f"exemptions 逐条豁免）"}
    if override and not reason.strip():
        return {"written": False, "error_code": "override_reason_required",
                "error": "override=true 必须提供非空 reason（记录强制拍板原因）"}
    validated_exemptions: list[dict] = []
    if accepted and override and unmet:
        excs = exemptions or []
        if not isinstance(excs, list) or not excs:
            return {"written": False, "error_code": "override_exemptions_required",
                    "error": f"override 必须逐条豁免未满足 criterion："
                             f"{[u['criterion_id'] for u in unmet]}"
                             f"（exemptions=[{{criterion_id, reason}}]）"}
        seen: set[str] = set()
        unmet_ids = {u["criterion_id"] for u in unmet}
        for e in excs:
            if (not isinstance(e, dict)
                    or not isinstance(e.get("criterion_id"), str) or not e.get("criterion_id")
                    or not isinstance(e.get("reason"), str) or not e.get("reason").strip()):
                return {"written": False, "error_code": "override_exemptions_required",
                        "error": f"豁免项必须为 {{criterion_id, reason}}：{e!r}"}
            if e["criterion_id"] not in unmet_ids:
                return {"written": False, "error_code": "override_exemptions_required",
                        "error": f"criterion {e['criterion_id']!r} 不在未满足集内（豁免多余）"}
            if e["criterion_id"] in seen:
                return {"written": False, "error_code": "override_exemptions_required",
                        "error": f"criterion {e['criterion_id']!r} 重复豁免"}
            seen.add(e["criterion_id"])
            validated_exemptions.append({"criterion_id": e["criterion_id"],
                                         "reason": e["reason"].strip()})
        if seen != unmet_ids:
            return {"written": False, "error_code": "override_exemptions_required",
                    "error": f"豁免未覆盖全部未满足 criterion：{sorted(unmet_ids - seen)}"}
    elif accepted and override and (exemptions or []):
        return {"written": False, "error_code": "unexpected_exemptions",
                "error": "无未满足 criterion，却提供了 exemptions（豁免多余）"}
    accepted_at = _now_iso() if accepted else None
    acceptance = {
        "accepted_by_user": bool(accepted),
        "accepted_at": accepted_at,
    }
    if accepted and override:
        override_obj = {"reason": reason.strip(), "at": accepted_at}
        if validated_exemptions:
            override_obj["exemptions"] = validated_exemptions
        acceptance["override"] = override_obj
    entry["acceptance"] = acceptance
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "plan": plan_key, "accepted": bool(accepted),
            "accepted_at": accepted_at, "override": bool(accepted and override),
            "evidence_version_state": version["state"],
            "evidence_needs_recheck": bool(version["needs_recheck"]),
            "revision": commit["revision"]}


def _summary_has_classes(summary_md: str) -> bool:
    """SUMMARY 四类信息检查（0.9.8 P0-CA-03 preflight；文本级宽松命中）。"""
    text = summary_md or ""
    return all(c in text for c in ("结果", "证据", "验证")) \
        and ("限制" in text or "未决" in text)


# ─── 0.9.9（P0-5）：轻量 content-review attestation 门 ────────────────────


def content_review_inputs_hash(root: str | Path, phase: str, plan: str) -> str:
    """当前输入 hash：plan 小节 hash + 有序 evidence 条目 + 各证据文件内容 hash。

    证据条目 = assessment.evidence（顺序）+ criteria 各条 evidence（顺序）；
    条目解析为 file → 追加文件内容 SHA-256；其它类别只参与条目串。
    """
    plan_key = normalize_plan_id(plan)
    section = plan_section_hash(root, phase, plan_key) or ""
    data = read_phase_status(root, phase)
    entry = data.get("plans", {}).get(plan_key)
    assessment = entry.get("assessment") if isinstance(entry, dict) else None
    ordered: list[str] = []
    if isinstance(assessment, dict):
        for e in assessment.get("evidence") or []:
            if isinstance(e, str) and e:
                ordered.append(e)
        for c in assessment.get("criteria") or []:
            if not isinstance(c, dict):
                continue
            for e in c.get("evidence") or []:
                if isinstance(e, str) and e:
                    ordered.append(e)
    h = hashlib.sha256()
    h.update(b"phy-content-review-inputs-v1\n")
    h.update(("section:" + section + "\n").encode("utf-8"))
    for e in ordered:
        h.update(("entry:" + e + "\n").encode("utf-8"))
        cls = evidence.classify(e, root)
        if cls.get("kind") == "file" and cls.get("path"):
            try:
                fhash = hashlib.sha256(Path(cls["path"]).read_bytes()).hexdigest()
            except OSError:
                fhash = "unreadable"
            h.update(("file:" + fhash + "\n").encode("utf-8"))
    try:
        scope = review_snapshot.canonical_review_scope(root, phase, plan_key)
    except review_snapshot.ReviewSnapshotError:
        scope = []
    for rel in scope:
        try:
            shash = hashlib.sha256((Path(root) / rel).read_bytes()).hexdigest()
        except OSError:
            shash = "unreadable"
        h.update(("scope:" + rel + ":" + shash + "\n").encode("utf-8"))
    return h.hexdigest()


def close_payload_hash(root: str | Path, phase: str, plan: str, *,
                       summary_title: str, summary_md: str, entry: str = "",
                       scope: list) -> str:
    """close payload hash（0.9.10 P0-02；0.9.11 P0-01 完整绑定）：attestation 与
    close_plan 共同重算。

    组成 = 当前输入 hash（plan 小节 + evidence 条目与文件）+ 最终 summary_title +
    最终 summary_md + 最终 CONTEXT entry + 审查读取范围 scope 文件内容 hash
    （规范化相对路径，排序）。任一字段/字节变化 → hash 变化（close 门报
    content_review_stale）。
    """
    plan_key = normalize_plan_id(plan)
    h = hashlib.sha256()
    h.update(b"phy-close-payload-v2\n")
    h.update(("inputs:" + content_review_inputs_hash(root, phase, plan_key)
              + "\n").encode("utf-8"))
    h.update(("summary_title:" + str(summary_title) + "\n").encode("utf-8"))
    h.update(("summary_md:" + str(summary_md) + "\n").encode("utf-8"))
    h.update(("entry:" + str(entry) + "\n").encode("utf-8"))
    for sp in sorted(scope):
        p = Path(sp)
        if not p.is_absolute():
            p = Path(root) / p
        try:
            fhash = hashlib.sha256(p.read_bytes()).hexdigest()
        except OSError:
            fhash = "unreadable"
        h.update(("scope:" + sp + ":" + fhash + "\n").encode("utf-8"))
    return h.hexdigest()


_SCOPE_ALWAYS = ("PhysGo/PROJECT.md", "PhysGo/state.json", "PhysGo/STATE.md",
                 "PhysGo/CONTEXT.md")
_SCOPE_OPTIONAL = ("PhysGo/ROADMAP.md", "PhysGo/OVERLEAF.md", "PhysGo/SERVERS.md")
_SCOPE_MEMBER_PROVIDERS: list = []


def _safe_scope_member_rel(relpath) -> str | None:
    if not isinstance(relpath, str) or not relpath \
            or relpath.strip() != relpath or relpath.startswith("/") \
            or "\\" in relpath or "\x00" in relpath:
        return None
    parts = relpath.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    if any(p.startswith(".physgo-") or p == ".physgo-tmp" for p in parts):
        return None
    return relpath


def register_scope_member_provider(provider=None):
    """Part1 A3 frozen member/hash provider hook (Part7 registers here)."""
    def _register(fn):
        if not callable(fn):
            raise ValueError("scope provider must be callable")
        if fn not in _SCOPE_MEMBER_PROVIDERS:
            _SCOPE_MEMBER_PROVIDERS.append(fn)
        return fn

    if provider is None:
        return _register
    return _register(provider)


def part7_scope_member_provider(root, phase, plan) -> dict:
    """Default Part7 member/hash provider (read-only data only)."""
    rroot = Path(root)
    members = []
    roles = {
        "PhysGo/state.json": ("state_v2", [
            "state_schema_version", "current_synthesis",
            "history_index", "legacy_migrations"]),
        "PhysGo/STATE.md": ("state_mirror", [
            "5 fixed regions", "current_synthesis additive region"]),
        "PhysGo/CONTEXT.md": ("context_timeline", [
            "events/compression summary/index/archive pointers"]),
    }
    info = None
    try:
        info = pc.find_phase(rroot, phase)
    except ValueError:
        info = None
    candidates = list(roles.keys())
    if info:
        pd = info["phase_dir"]
        padded = info.get("padded_phase") or ""
        candidates += [
            f"{pd}/{padded}-PLAN.md",
            f"{pd}/{padded}-CONTEXT.md",
            f"{pd}/{padded}{pc.SUMMARY_SUFFIX}",
            f"{pd}/{padded}-DISCUSSION.md",
        ]
        roles[f"{pd}/{padded}-DISCUSSION.md"] = (
            "phase_discussion_index", ["discussion thin index"])
    for rel in candidates:
        safe = _safe_scope_member_rel(rel)
        if safe is None:
            continue
        p = rroot / safe
        if not p.is_file():
            continue
        try:
            data = p.read_bytes()
        except OSError:
            continue
        role, objects = roles.get(safe, ("phase_artifact", []))
        members.append({
            "path": safe, "role": role, "objects": list(objects),
            "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data), "exists": True, "part7": True,
        })
    return {"provider": "part7_scope_member_provider",
            "members": members}


def _scope_provider_members(root, phase, plan) -> tuple[list[str], list[dict]]:
    """Invoke registered member providers read-only; failures fall back safely."""
    rroot = Path(root)
    extra_paths: list[str] = []
    records: list[dict] = []
    for provider in tuple(_SCOPE_MEMBER_PROVIDERS):
        try:
            payload = provider(rroot, phase, plan)
        except Exception:  # noqa: BLE001 - fail-open to base scope only
            continue
        if callable(payload):
            continue
        if isinstance(payload, dict):
            members = payload.get("members")
        elif isinstance(payload, list):
            members = payload
        else:
            continue
        if not isinstance(members, list):
            continue
        for member in members:
            if not isinstance(member, dict):
                continue
            rel = _safe_scope_member_rel(member.get("path"))
            if rel is None:
                continue
            p = rroot / rel
            # Provider adds only existing files; no missing invented member.
            if not p.is_file():
                continue
            extra_paths.append(rel)
            try:
                data = p.read_bytes()
            except OSError:
                continue
            records.append({
                "path": rel,
                "role": member.get("role", "provider_member"),
                "objects": list(member.get("objects") or []),
                "sha256": hashlib.sha256(data).hexdigest(),
                "bytes": len(data),
                "exists": True,
                "provider": member.get("provider", "provider"),
            })
    return extra_paths, records


def canonical_review_scope(root: str | Path, phase: str, plan: str) -> list[str]:
    """close 级语义审查默认读取范围（0.9.11 P0-01）：只含**存在**文件、相对项目根
    的规范化路径、排序去重；**不含 .physgo-status.json**（attestation 写入其内，纳入
    会形成自引用）。

    组成 = PhysGo/PROJECT.md、state.json、STATE.md、CONTEXT.md + 当前 phase 的
    PLAN（<phase_dir>/<padded>-PLAN.md）+ 存在的 phase CONTEXT/SUMMARY +
    存在的 PhysGo/ROADMAP.md、OVERLEAF.md、SERVERS.md。
    """
    rroot = Path(root)
    out: list[str] = []
    for rel in _SCOPE_ALWAYS + _SCOPE_OPTIONAL:
        if (rroot / rel).is_file():
            out.append(rel)
    info = pc.find_phase(rroot, phase)
    if info:
        pd = rroot / info["phase_dir"]
        padded = info.get("padded_phase") or ""
        for name in (f"{padded}-PLAN.md", f"{padded}-CONTEXT.md",
                     f"{padded}{pc.SUMMARY_SUFFIX}",
                     f"{padded}-DISCUSSION.md"):
            if (pd / name).is_file():
                out.append(f"{info['phase_dir']}/{name}")
        # A3/C2 DISCUSSION thin index variants (e.g. NN-DISCUSSION-<date>.md);
        # raw discussion material under raw/** is never included.
        try:
            for p in sorted(pd.iterdir()):
                nm = p.name
                if not p.is_file() or p.is_symlink():
                    continue
                if (nm.startswith(f"{padded}-DISCUSSION")
                        or nm.startswith("DISCUSSION")) and nm.endswith(".md"):
                    out.append(f"{info['phase_dir']}/{nm}")
        except OSError:
            pass
    extra, _records = _scope_provider_members(root, phase, plan)
    out.extend(extra)
    return sorted(set(out))


def review_scope_descriptor(root: str | Path, phase: str, plan: str) -> dict:
    """Part7 S6.2 read-only content-review scope descriptor (no write/attest).

    Lists Part7 objects the semantic content review must read (current
    synthesis, STATE mirror, CONTEXT events/compression/index/archive
    pointers, present DISCUSSION) while declaring zero write authority and
    no attestation write path. Deterministic validation belongs to
    health/sync-state; semantic judgment is the reviewer's only.
    """
    rroot = Path(root)
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError:
        plan_key = str(plan)
    try:
        info = pc.find_phase(rroot, phase)
    except ValueError:
        info = None
    scope = canonical_review_scope(root, phase, plan)
    object_roles = {
        "PhysGo/state.json": {
            "authority": "state_v2",
            "objects": ["state_schema_version", "current_synthesis",
                        "history_index", "legacy_migrations/legacy compat"],
        },
        "PhysGo/STATE.md": {
            "authority": "state_mirror",
            "objects": ["5 fixed regions", "current_synthesis additive region"],
        },
        "PhysGo/CONTEXT.md": {
            "authority": "context_timeline",
            "objects": ["event markers/ids", "index", "compression summaries",
                        "archive pointers"],
        },
        "PhysGo/PROJECT.md": {"authority": "governed", "objects": ["contract/narrative"]},
        "PhysGo/ROADMAP.md": {"authority": "governed", "objects": ["phases"]},
        "PhysGo/OVERLEAF.md": {"authority": "governed", "objects": ["overleaf"]},
        "PhysGo/SERVERS.md": {"authority": "governed", "objects": ["servers"]},
    }
    members: list[dict] = []
    for rel in scope:
        p = rroot / rel
        try:
            data = p.read_bytes()
        except OSError:
            data = b""
        meta = object_roles.get(rel)
        if meta is None and rel.startswith("PhysGo/phases/"):
            name = rel.rsplit("/", 1)[-1]
            if name.endswith("-PLAN.md") or name == "PLAN.md":
                meta = {"authority": "phase_plan", "objects": ["phase plan"]}
            elif name.endswith("-CONTEXT.md") or name == "CONTEXT.md":
                meta = {"authority": "phase_context", "objects": ["phase context"]}
            elif name.endswith("-SUMMARY.md") or name == "SUMMARY.md":
                meta = {"authority": "phase_summary", "objects": ["phase summary"]}
            elif ("-DISCUSSION" in name or name.startswith("DISCUSSION")) \
                    and name.endswith(".md"):
                meta = {"authority": "phase_discussion_index",
                        "objects": ["discussion thin index"]}
        members.append({
            "path": rel,
            "read_only": True,
            "exists": p.is_file(),
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "authority": (meta or {}).get("authority", "phase_artifact"),
            "objects": list((meta or {}).get("objects") or []),
            "part7_related": rel in (
                "PhysGo/state.json", "PhysGo/STATE.md",
                "PhysGo/CONTEXT.md") or (info is not None and rel.startswith(
                    info.get("phase_dir", "") + "/")),
        })
    return {
        "schema_version": 1,
        "read_only": True,
        "write_authority": False,
        "attestation_write": False,
        "write_paths": [],
        "phase": pc.phase_normalize(str(phase)) if info else str(phase),
        "plan": plan_key,
        "scope": list(scope),
        "members": members,
        "semantic_only": True,
        "deterministic_checks_owner": "health/sync-state",
        "notes": ["descriptor is read-only; semantic review never writes "
                  "attestation or state files"],
    }


def content_review_scope_descriptor(root: str | Path, phase: str,
                                    plan: str) -> dict:
    return review_scope_descriptor(root, phase, plan)


def _validate_scope(scope, root: str | Path) -> tuple[list[str] | None, str | None]:
    """scope 规范化 + 项目内/存在/可读校验（0.9.11 P0-01）：
    返回 (规范化相对路径列表, None) 或 (None, 错误消息)。规则：非空列表；每项
    strip 后非空 str；绝对路径必须落在项目根内（.. 逃逸与符号链接逃逸均拒）；
    规范化去重；逐项 is_file 且可读——缺失/不可读直接报错（不得把缺失文件编码为
    unreadable 后放行）。
    """
    if not isinstance(scope, list) or not scope:
        return None, "scope 必须为非空路径列表"
    rroot = Path(root).resolve()
    norm: list[str] = []
    for e in scope:
        if not isinstance(e, str) or not e.strip():
            return None, "scope 每项必须为 strip 后非空 str"
        p = Path(e.strip())
        if ".physgo-status.json" in e or "/.physgo-" in f"/{e}" \
                or e.startswith(".physgo-"):
            return None, f"scope 自引用/隐藏运行态禁入: {e!r}"
        try:
            resolved = (p if p.is_absolute() else rroot / p).resolve()
        except OSError:
            return None, f"scope 路径无法解析: {e!r}"
        try:
            rel = resolved.relative_to(rroot)
        except ValueError:
            return None, f"scope 路径越出项目根: {e!r}"
        cur = rroot
        for part in rel.parts:
            cur = cur / part
            if cur.is_symlink():
                return None, f"scope 路径含 symlink 组件: {e!r}"
        norm.append(rel.as_posix())
    norm = sorted(set(norm))
    for rel in norm:
        f = rroot / rel
        if not f.is_file():
            return None, f"scope 文件不存在: {rel}"
        try:
            with open(f, "rb") as fh:
                fh.read(1)
        except OSError:
            return None, f"scope 文件不可读: {rel}"
    return norm, None


# ─── 0.9.10（P0-03）：content_review status/finding/exemption closed schema ───

_CONTENT_REVIEW_STATUSES = frozenset(
    {"pass", "pass_with_exemptions", "fail", "inconclusive", "blocked"})


def _findings_errors(findings) -> str | None:
    """findings 必须为 [{finding_id, check, detail, evidence?}]（finding_id 唯一）。
    返回错误消息；None = 合法。"""
    if findings is None:
        return None
    if not isinstance(findings, list):
        return "findings 必须为列表或 None"
    seen: set[str] = set()
    for f in findings:
        if not isinstance(f, dict):
            return "findings 每项必须为对象"
        fid = f.get("finding_id")
        if not isinstance(fid, str) or not fid.strip():
            return "findings 每项必须含 strip 后非空 str finding_id"
        if not isinstance(f.get("check"), str) or not f.get("check").strip():
            return f"finding {fid!r} 必须含 strip 后非空 str check"
        if not isinstance(f.get("detail"), str) or not f.get("detail").strip():
            return f"finding {fid!r} 必须含 strip 后非空 str detail"
        ev = f.get("evidence")
        if ev is not None and (not isinstance(ev, list)
                               or not all(isinstance(e, str) for e in ev)):
            return f"finding {fid!r} 的 evidence 必须为字符串列表或省略"
        if fid in seen:
            return f"finding_id 重复：{fid!r}"
        seen.add(fid)
    return None


def _exemptions_errors(exemptions) -> str | None:
    """exemptions 必须为 [{finding_id, reason}]（reason strip 后非空）。"""
    if exemptions is None:
        return None
    if not isinstance(exemptions, list) or not exemptions:
        return "exemptions 必须为非空 [{finding_id, reason}] 列表"
    for e in exemptions:
        if not isinstance(e, dict):
            return "exemptions 每项必须为对象"
        if not isinstance(e.get("finding_id"), str) or not e.get("finding_id").strip():
            return "exemptions 每项必须含 strip 后非空 str finding_id"
        if not isinstance(e.get("reason"), str) or not e.get("reason").strip():
            return "exemptions 每项必须含 strip 后非空 str reason"
    return None


def _exemption_coverage_errors(findings, exemptions) -> str | None:
    """exemption.finding_id 集必须与 findings.finding_id 集一一相等（无漏/无多/无重）。
    返回错误消息；None = 逐项覆盖。"""
    f_err = _findings_errors(findings)
    if f_err:
        return f_err
    e_err = _exemptions_errors(exemptions)
    if e_err:
        return e_err
    f_ids = {f["finding_id"] for f in findings or []}
    e_ids = [e["finding_id"] for e in exemptions or []]
    if not f_ids:
        return "pass_with_exemptions 要求 findings 非空"
    if len(e_ids) != len(set(e_ids)):
        return "exemptions 含重复 finding_id"
    if set(e_ids) != f_ids or len(e_ids) != len(f_ids):
        return "exemptions 未逐项覆盖 findings（漏/多/无关）"
    return None


def _content_review_schema_errors(cr) -> tuple[str, str] | None:
    """content_review 存储态完整 schema 校验（0.9.11 P0-02；纯函数，不读盘）：
    记录入口与 close 门共用，防两套规则漂移。返回 (error_code, error)；
    None = 合法。

    覆盖：status 枚举 / reviewer / inputs_hash / reviewed_at；findings 完整
    schema（finding_id 唯一、check/detail strip 非空）；exemptions schema；
    pass → findings 为空或不存在且无 exemptions；pass_with_exemptions →
    逐项一一覆盖；fail/inconclusive/blocked → 禁 exemptions；close_payload
    只允许 {hash, scope} 键、hash 非空 str、scope 为非空字符串列表。
    """
    if not isinstance(cr, dict):
        return ("content_review_invalid", "content_review attestation 必须为对象")
    status = cr.get("status")
    reviewer = cr.get("reviewer")
    inputs_hash = cr.get("inputs_hash")
    reviewed_at = cr.get("reviewed_at")
    if not isinstance(status, str) or status not in _CONTENT_REVIEW_STATUSES:
        return ("content_review_invalid",
                f"attestation.status 必须 ∈ {sorted(_CONTENT_REVIEW_STATUSES)}"
                f"（得 {status!r}）")
    if not isinstance(reviewer, str) or not reviewer:
        return ("content_review_invalid",
                f"attestation.reviewer 必须为非空 str（得 {reviewer!r}）")
    if not isinstance(inputs_hash, str) or not inputs_hash:
        return ("content_review_invalid",
                f"attestation.inputs_hash 必须为非空 str（得 {inputs_hash!r}）")
    if not isinstance(reviewed_at, str) or not reviewed_at:
        return ("content_review_invalid",
                f"attestation.reviewed_at 必须为非空 str（得 {reviewed_at!r}）")
    findings = cr.get("findings")
    exemptions = cr.get("exemptions")
    f_err = _findings_errors(findings)
    if f_err:
        return ("content_review_invalid", f_err)
    if status == "pass":
        if findings:
            return ("content_review_invalid",
                    "status=pass 时 findings 必须为空或不存在")
        if exemptions is not None:
            return ("content_review_invalid",
                    "status=pass 时不得携带 exemptions")
    elif status == "pass_with_exemptions":
        cov_err = _exemption_coverage_errors(findings, exemptions)
        if cov_err:
            return ("content_review_exemptions_uncovered", cov_err)
    else:  # fail / inconclusive / blocked
        if exemptions is not None:
            return ("content_review_invalid",
                    f"status={status!r} 不得携带 exemptions")
    payload = cr.get("close_payload")
    if payload is not None:
        if not isinstance(payload, dict):
            return ("content_review_invalid", "close_payload 必须为对象")
        allowed = {"hash", "scope", "snapshot_id", "snapshot_sha256",
                   "assessment_projection_hash", "coverage_policy_version",
                   "close_text_sha256"}
        unknown = set(payload) - allowed
        if unknown:
            return ("content_review_invalid",
                    f"close_payload 含未知字段: {sorted(unknown)}")
        if not isinstance(payload.get("hash"), str) or not payload.get("hash"):
            return ("content_review_invalid",
                    "close_payload.hash 必须为非空 str")
        s = payload.get("scope")
        if not isinstance(s, list) or not s:
            return ("content_review_invalid",
                    "close_payload.scope 必须为非空列表")
        for e in s:
            if not isinstance(e, str) or not e.strip():
                return ("content_review_invalid",
                        "close_payload.scope 每项必须为 strip 后非空 str")
        for key in ("snapshot_id", "snapshot_sha256",
                    "assessment_projection_hash", "coverage_policy_version"):
            if key in payload and (not isinstance(payload[key], str)
                                   or not payload[key]):
                return ("content_review_invalid",
                        f"close_payload.{key} 必须为非空 str")
        if "close_text_sha256" in payload:
            ct = payload["close_text_sha256"]
            if not isinstance(ct, dict) or any(
                    not isinstance(ct.get(k), str) or not ct.get(k)
                    for k in ("summary_title", "summary_md", "entry", "combined")):
                return ("content_review_invalid",
                        "close_payload.close_text_sha256 必须为冻结四项 hash 对象")
    return None


@_locked
def record_content_review(root: str | Path, phase: str, plan: str, *,
                          status: str, reviewer: str,
                          inputs_hash: str | None = None,
                          findings: list | None = None,
                          exemptions: list | None = None,
                          summary_title: str | None = None,
                          summary_md: str | None = None,
                          entry: str = "",
                          scope: list | None = None,
                          snapshot_id: str | None = None) -> dict:
    """记录 content_review attestation（0.9.9 P0-5 轻量门写口；0.9.10 P0-02/P0-03
    收紧；0.9.11 P0-01/P0-02：summary_title + 强制 scope + 共用纯校验）。

    - inputs_hash 缺省 → 引擎按当前输入计算（content_review_inputs_hash）；
    - status ∈ {pass, pass_with_exemptions, fail, inconclusive, blocked}；
      pass → findings 必须为空且无 exemptions；pass_with_exemptions →
      exemptions=[{finding_id, reason}] 与 findings 一一相等（错 → error_code
      content_review_exemptions_uncovered）；fail/inconclusive/blocked 禁带
      exemptions；
    - close 级（summary_md 非 None）→ 必须提供非空 summary_title 与合法 scope
      （项目内/存在/可读，经 _validate_scope 规范化），否则 content_review_invalid；
      计算并存储 close_payload={hash, scope}；
    - 轻量保存（summary_md 为 None）→ 不得携带 summary_title/scope；
    - 落盘前对组装后的 cr 跑与 close 门共用的 _content_review_schema_errors
      （单源校验），原子落盘、revision 自增。
    """
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError as exc:
        return {"written": False, "error": str(exc)}
    if not isinstance(reviewer, str) or not reviewer:
        return {"written": False, "error_code": "content_review_invalid",
                "error": "reviewer 必须为非空 str"}
    payload = None
    if summary_md is not None:
        if not isinstance(summary_md, str):
            return {"written": False, "error_code": "content_review_invalid",
                    "error": "summary_md 必须为 str 或 None"}
        if not isinstance(summary_title, str) or not summary_title.strip():
            return {"written": False, "error_code": "content_review_invalid",
                    "error": "close 级 attestation 必须提供非空 summary_title"}
        if not isinstance(entry, str):
            return {"written": False, "error_code": "content_review_invalid",
                    "error": "entry 必须为 str"}
        if scope is None and snapshot_id is None:
            return {"written": False, "error_code": "content_review_invalid",
                    "error": "close 级 attestation 必须提供 scope（或已冻结 snapshot_id）"}
        try:
            if snapshot_id is None:
                include = None
                if scope is not None:
                    norm_scope, scope_err = _validate_scope(scope, root)
                    if scope_err:
                        return {"written": False,
                                "error_code": "content_review_invalid",
                                "error": f"scope 非法：{scope_err}"}
                    try:
                        canon = review_snapshot.canonical_review_scope(
                            root, phase, plan_key)
                        include = [s for s in norm_scope if s not in canon]
                    except review_snapshot.ReviewSnapshotError as exc:
                        return {"written": False,
                                "error_code": exc.error_code,
                                "error": str(exc)}
                try:
                    snap = review_snapshot.create_review_snapshot(
                        root, phase=phase, plan=plan_key,
                        payload={"summary_title": summary_title,
                                 "summary_md": summary_md, "entry": entry},
                        include=include)
                except review_snapshot.ReviewSnapshotError as exc:
                    return {"written": False, "error_code": exc.error_code,
                            "error": str(exc), **exc.details}
                snapshot_id = snap["snapshot_id"]
            cov = review_snapshot.validate_review_coverage(
                root, phase, plan_key, snapshot_id)
            if not cov.get("ok"):
                return {"written": False,
                        "error_code": cov.get("error_code",
                                              "content_review_coverage_required"),
                        "error": cov.get("error", "snapshot stale")}
            snap = review_snapshot.load_review_snapshot(root, snapshot_id)
            used_text_sha = review_snapshot.close_text_sha256(
                summary_title, summary_md, entry)
            if snap.get("close_text_sha256") != used_text_sha:
                return {"written": False, "error_code": "review_payload_mismatch",
                        "error": "summary_title/summary_md/entry 与冻结快照"
                                 " close_text_sha256 不一致（快照不绑定本次文本）"}
            effective_scope = sorted(set(snap["canonical_members"])
                                     | set(snap.get("included_members") or []))
            if scope is not None:
                norm_scope, scope_err = _validate_scope(scope, root)
                if scope_err:
                    return {"written": False,
                            "error_code": "content_review_invalid",
                            "error": f"scope 非法：{scope_err}"}
                if norm_scope != effective_scope:
                    return {"written": False,
                            "error_code": "review_snapshot_stale",
                            "error": "explicit scope differs from snapshot members"}
        except review_snapshot.ReviewSnapshotError as exc:
            return {"written": False, "error_code": exc.error_code,
                    "error": str(exc), **exc.details}
        payload = {"hash": close_payload_hash(root, phase, plan_key,
                                              summary_title=summary_title,
                                              summary_md=summary_md, entry=entry,
                                              scope=effective_scope),
                   "scope": effective_scope,
                   "snapshot_id": snapshot_id,
                   "snapshot_sha256": snap["snapshot_sha256"],
                   "assessment_projection_hash":
                       snap["assessment_projection_hash"],
                   "coverage_policy_version":
                       snap["coverage_policy_version"],
                   "close_text_sha256": review_snapshot.close_text_sha256(
                       summary_title, summary_md, entry)}
    else:
        if summary_title is not None or scope is not None:
            return {"written": False, "error_code": "content_review_invalid",
                    "error": "summary_md 为 None（轻量保存）时不得携带"
                             " summary_title/scope"}
    hash_val = inputs_hash
    if hash_val is None:
        hash_val = content_review_inputs_hash(root, phase, plan_key)
    if not isinstance(hash_val, str) or not hash_val:
        return {"written": False, "error_code": "content_review_invalid",
                "error": "inputs_hash 缺失或计算失败"}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    cr = {"status": status, "reviewed_at": _now_iso(), "reviewer": reviewer,
          "inputs_hash": hash_val}
    if findings is not None:
        cr["findings"] = findings
    if exemptions is not None:
        cr["exemptions"] = exemptions
    if payload is not None:
        cr["close_payload"] = payload
    schema_err = _content_review_schema_errors(cr)
    if schema_err is not None:
        return {"written": False, "error_code": schema_err[0],
                "error": schema_err[1]}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    entry_obj = data["plans"].setdefault(plan_key, {})
    entry_obj["content_review"] = cr
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "plan": plan_key, "status": status,
            "inputs_hash": hash_val, "revision": commit["revision"]}


def _content_review_gate_error(root: str | Path, phase: str, plan_key: str,
                               cr, *, summary_title: str, summary_md: str,
                               entry: str) -> tuple[str, str] | None:
    """close_plan attestation 门（0.9.9 P0-5；0.9.10 P0-02/P0-03；0.9.11 P0-01/P0-02
    收紧）：返回 (error_code, error)，None = 放行。

    顺序：存储态完整 schema（与记录入口共用 _content_review_schema_errors，
    含 pass+findings/exemptions 篡改复检）→ invalid；close_payload 缺失 →
    payload_required；scope 盘上存在性/规范化 → invalid；inputs_hash 不新鲜 →
    stale；reviewer ≠ phy-content-review → lightweight；重算 hash
    （summary_title/summary_md/entry + 存储 scope）不符 → stale；
    pass / pass_with_exemptions → 放行（覆盖已由 schema 保证）；
    fail/inconclusive/blocked → not_passed。
    """
    schema_err = _content_review_schema_errors(cr)
    if schema_err is not None:
        return schema_err
    payload = cr.get("close_payload")
    if isinstance(payload, dict) and isinstance(payload.get("scope"), list):
        try:
            current_scope = canonical_review_scope(root, phase, plan_key)
        except Exception:  # noqa: BLE001
            current_scope = None
        if current_scope is not None \
                and sorted(payload.get("scope")) != sorted(current_scope):
            return ("content_review_stale",
                    "attestation scope成员集合与当前 canonical_review_scope "
                    "不一致（成员新增/删除/换类需重审并重新 attestation）")
    current = content_review_inputs_hash(root, phase, plan_key)
    if cr["inputs_hash"] != current:
        return ("content_review_stale",
                "attestation inputs_hash 与当前输入不一致（plan 小节/证据已变化）"
                "——重新审查并 record_content_review")
    if cr["reviewer"] != "phy-content-review":
        return ("content_review_lightweight",
                "close 必须 = phy-content-review 语义审查 attestation（或显式"
                " manual_override_reason）；reviewer=save-work-first-layer 仅用于"
                "不执行 close 的普通保存")
    payload = cr.get("close_payload")
    if payload is None:
        return ("content_review_payload_required",
                "close 级 attestation 必须绑定 close payload（record_content_review"
                " 传入 summary_title/summary_md/entry/scope 生成）")
    norm_scope, scope_err = _validate_scope(payload["scope"], root)
    if scope_err:
        return ("content_review_invalid",
                f"close_payload.scope 非法：{scope_err}")
    recomputed = close_payload_hash(root, phase, plan_key,
                                    summary_title=summary_title,
                                    summary_md=summary_md, entry=entry,
                                    scope=norm_scope)
    if payload["hash"] != recomputed:
        return ("content_review_stale",
                "attestation close payload 与本次 close 的"
                " summary_title/summary_md/entry/scope 不一致"
                "——重新审查并 record_content_review")
    if not payload.get("snapshot_id") or not payload.get("snapshot_sha256") \
            or not payload.get("assessment_projection_hash") \
            or not payload.get("coverage_policy_version") \
            or not isinstance(payload.get("close_text_sha256"), dict):
        return ("content_review_coverage_required",
                "旧 attestation 缺冻结快照/覆盖字段——必须重新内容审查并绑定快照")
    cov = review_snapshot.validate_review_coverage(
        root, phase, plan_key, payload["snapshot_id"])
    if not cov.get("ok"):
        code = cov.get("error_code", "content_review_coverage_required")
        if code != "review_snapshot_stale":
            code = "content_review_coverage_required"
        return (code, cov.get("error", "review snapshot coverage failed"))
    if payload["snapshot_sha256"] != cov["snapshot_sha256"]:
        return ("review_payload_mismatch",
                "close_payload.snapshot_sha256 与冻结快照不一致")
    ct = review_snapshot.close_text_sha256(summary_title, summary_md, entry)
    if payload.get("close_text_sha256") != ct:
        return ("content_review_stale",
                "close_payload.close_text_sha256 与本次 close 文本不一致")
    try:
        snap_manifest = review_snapshot.load_review_snapshot(
            root, payload["snapshot_id"])
    except review_snapshot.ReviewSnapshotError:
        return ("content_review_coverage_required",
                "冻结快照不可读/已被破坏，必须重新内容审查")
    if snap_manifest.get("close_text_sha256") != ct:
        return ("review_payload_mismatch",
                "本次 close 文本与冻结快照 close_text_sha256 不一致"
                "（必须按快照审查过的文本收口）")
    try:
        status_now = read_phase_status(root, phase)
        entry_now = (status_now.get("plans") or {}).get(plan_key) or {}
        ahash = review_snapshot._assessment_projection_hash(
            entry_now.get("assessment"))
    except Exception:
        ahash = None
    if payload.get("assessment_projection_hash") != ahash:
        return ("content_review_stale",
                "close_payload.assessment_projection_hash 与当前 assessment 不一致")
    if cr["status"] in ("pass", "pass_with_exemptions"):
        return None
    return ("content_review_not_passed",
            f"attestation.status={cr['status']!r} 永不 close（fail-closed）")


def _close_crash_maybe(step: str) -> None:
    """0.9.9（P0-2）故障注入：PHYSGO_CLOSE_CRASH_AFTER == step → os._exit(77)。"""
    if os.environ.get("PHYSGO_CLOSE_CRASH_AFTER") == step:
        os._exit(77)


def _close_file_paths(root: str | Path, path: Path, padded: str) -> list:
    """close_plan 受影响文件集：项目 CONTEXT / phase CONTEXT / SUMMARY / status。"""
    return [pc.physgo_dir(root) / pc.CONTEXT_FILENAME,
            path / f"{padded}-CONTEXT.md",
            path / f"{padded}{pc.SUMMARY_SUFFIX}",
            path / PHASE_STATUS_FILENAME]


def _snapshot_close_files(root: str | Path, path: Path, padded: str) -> dict:
    return {str(p): (p.read_bytes() if p.is_file() else None)
            for p in _close_file_paths(root, path, padded)}


def _restore_close_files(snapshot: dict) -> None:
    """精确恢复受影响文件字节（不存在 → 删除；存在 → 原字节写回）。"""
    for rel, content in snapshot.items():
        p = Path(rel)
        if content is None:
            p.unlink(missing_ok=True)
        else:
            p.write_bytes(content)


@_locked
def finalize_review_and_close(root: str | Path, phase: str, plan: str, *,
                              summary_title: str, summary_md: str,
                              entry: str = "",
                              evidence_paths: list | None = None,
                              snapshot_id: str | None = None,
                              expected_revision: int | None = None) -> dict:
    """Single-lock review finalize + close transaction (P1-C06/C07).

    Order: CAS/legacy/evidence/coverage/title preflight -> close WAL (four-file
    snapshot, fsync) -> SUMMARY -> CONTEXT append + promotion -> acceptance +
    close_history[] append -> remove WAL -> mark snapshot consumed.
    Any failure restores exact bytes from WAL snapshot.
    """
    from . import context_ops as _ctx
    from . import phase_ops as _ph
    from . import plan_parser
    from . import summary_ops as _sum
    from . import archive_tx

    try:
        archive_tx.assert_archive_write_allowed(root)
        if archive_tx.phase_is_archived(root, str(phase)):
            return {"written": False, "error_code": "E_PHASE_ARCHIVED",
                    "error": f"phase {phase!r} is archived (read-only)"}
    except archive_tx.ArchiveTxError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": exc.message, "locators": exc.locators}

    root = Path(root).resolve()
    try:
        wal_guard.assert_no_pending_wal(root)
    except wal_guard.WalPendingError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths), "corrupt": exc.corrupt}
    try:
        plan_key = normalize_plan_id(plan)
    except ValueError as exc:
        return {"written": False, "error": str(exc)}
    check = plan_parser.check_declared_plan(root, phase, plan)
    if not check["ok"]:
        return {"written": False, "error_code": check["error_code"],
                "error": check["error"]}
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    try:
        data = _read_status_file(path / PHASE_STATUS_FILENAME)
    except StatusError as exc:
        return {"written": False, "error_code": "blocker_present",
                "error": str(exc), "blockers": ["phase_status_corrupt"]}
    if expected_revision is not None:
        current = int(data["session"].get("revision", 0))
        if current != expected_revision:
            return {"written": False, "error_code": "revision_conflict",
                    "error": f"revision mismatch: expected {expected_revision}, "
                             f"current {current}", "current_revision": current}
    entry_dict = data["plans"].setdefault(plan_key, {})
    # idempotent retry: already accepted + close_history recorded for this
    # plan/snapshot -> return existing outcome without duplicating entry/close_id
    acc0 = entry_dict.get("acceptance")
    hist0 = data.get("close_history")
    if isinstance(acc0, dict) and acc0.get("accepted_by_user") is True \
            and acc0.get("stale") is not True \
            and isinstance(hist0, list) and hist0:
        cr0 = entry_dict.get("content_review")
        sid0 = ((cr0.get("close_payload") or {}).get("snapshot_id")
                if isinstance(cr0, dict)
                and isinstance(cr0.get("close_payload"), dict) else None)
        matches = [h for h in hist0 if isinstance(h, dict)
                   and ((sid0 is not None and h.get("snapshot_id") == sid0))]
        if matches:
            h = matches[-1]
            return {"written": True, "completed": True, "plan": plan_key,
                    "idempotent": True, "already_closed": True,
                    "snapshot_id": h.get("snapshot_id"),
                    "close_id": h.get("close_id"),
                    "close_history_entry": h,
                    "summary_written": True, "promoted": True,
                    "accepted": True}
    assessment = entry_dict.get("assessment")
    if not (isinstance(assessment, dict)
            and assessment.get("status") == "pass"
            and assessment.get("stale") is not True):
        return {"written": False, "error_code": "missing_assessment",
                "error": f"plan {plan_key!r} 缺少有效 pass assessment"}
    finality_error = _assessment_finality_error(assessment)
    if finality_error is not None:
        return {"written": False, "error_code": finality_error[0],
                "error": finality_error[1]}
    unmet = _criteria_coverage_unmet(root, phase, plan_key, entry_dict)
    if unmet:
        return {"written": False, "error_code": "criteria_unmet",
                "error": f"内容闭环未满足：{unmet}"}
    if evidence_paths is not None:
        ok, bad = evidence.content_verified_all(
            evidence_paths, root, versions=evidence.version_index(assessment))
        if not ok:
            return {"written": False, "error_code": "evidence_missing",
                    "error": f"最终证据不可验证：{bad}"}
    if not _summary_has_classes(summary_md):
        return {"written": False, "error_code": "summary_incomplete",
                "error": "SUMMARY 正文必须含 结果/证据/验证/限制或未决 四类信息"}
    section_hash = plan_section_hash(root, phase, plan_key)
    if section_hash is None:
        return {"written": False, "error_code": "plan_unresolvable",
                "error": "PLAN 小节不可解析，无法绑定 hash"}
    cr = entry_dict.get("content_review")
    if cr is None:
        return {"written": False, "error_code": "content_review_required",
                "error": f"plan {plan_key!r} 尚无 phy-content-review attestation"}
    if snapshot_id is not None:
        cpsid = ((cr.get("close_payload") or {}).get("snapshot_id")
                 if isinstance(cr, dict) and isinstance(cr.get("close_payload"), dict)
                 else None)
        if cpsid != snapshot_id:
            return {"written": False, "error_code": "review_snapshot_stale",
                    "error": "attestation 绑定的 snapshot_id 与本次请求不一致"}
    if evidence.evidence_version_ready(assessment, root) == "legacy":
        return {"written": False, "error_code": "evidence_legacy_requires_recheck",
                "error": "assessment 为 legacy（缺 evidence_versions/旧 list）"
                         "——新 close 要求重验并重写 assessment"}
    gate_err = _content_review_gate_error(
        root, phase, plan_key, cr, summary_title=summary_title,
        summary_md=summary_md, entry=entry)
    if gate_err is not None:
        return {"written": False, "error_code": gate_err[0],
                "error": gate_err[1]}
    # legacy assessment fail-closed on new close (C06/C07; after attestation
    # gate so stale attestation keeps the more specific content_review_stale)
    ev_state = evidence.evidence_version_ready(assessment, root)
    if ev_state == "legacy":
        return {"written": False, "error_code": "evidence_legacy_requires_recheck",
                "error": "assessment 为 legacy（缺 evidence_versions/旧 list）"
                         "——新 close 要求重验并重写 assessment"}
    if ev_state == "stale":
        return {"written": False, "error_code": "evidence_stale",
                "error": "assessment 证据版本已失效——先重验重写 assessment"}
    version = evidence.compare_assessment(assessment, root)
    if version["state"] == "stale":
        return {"written": False, "error_code": "evidence_stale",
                "error": f"plan {plan_key!r} 的 assessment 证据版本已失效"}
    # Old-title precision replacement preflight (C06)
    info = pc.find_phase(root, phase)
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    summary_path = root / info["phase_dir"] / f"{padded}{pc.SUMMARY_SUFFIX}"
    clean_title = _sum._TITLE_ID_PREFIX_RE.sub("", summary_title, count=1).strip()
    expected_heading = f"## {plan_key} {clean_title}".rstrip()
    if summary_path.is_file():
        old_lines = summary_path.read_text(encoding="utf-8").splitlines()
        old_heading = None
        for ln in old_lines:
            m = _sum._PLAN_SECTION_RE.match(ln.strip())
            if m and _sum._plan_heading_key(m) == plan_key:
                old_heading = ln.strip()
                break
        if old_heading is not None and old_heading != expected_heading:
            cpsid = ((cr.get("close_payload") or {}).get("snapshot_id")
                     if isinstance(cr, dict) and isinstance(cr.get("close_payload"), dict)
                     else None)
            try:
                snap = review_snapshot.load_review_snapshot(root, cpsid)
            except review_snapshot.ReviewSnapshotError:
                return {"written": False, "error_code": "review_snapshot_stale",
                        "error": "旧 SUMMARY 标题需快照批准后精确替换"}
            refs = {f.get("relpath"): f.get("sha256") for f in snap.get("files") or []
                    if isinstance(f, dict)}
            rel_summary = summary_path.resolve().relative_to(root).as_posix()
            cur_sha = hashlib.sha256(summary_path.read_bytes()).hexdigest()
            if refs.get(rel_summary) != cur_sha:
                return {"written": False, "error_code": "review_snapshot_stale",
                        "error": "旧 SUMMARY 标题已漂移/未纳入获准快照"}
    # durable close WAL
    files = _snapshot_close_files(root, path, padded)
    physgo_dir = pc.physgo_dir(root)
    stamp = _ph.close_wal_stamp()
    wal_path = _ph.write_close_wal(
        physgo_dir, tx_id=f"close-{stamp}", stamp=stamp, step="preflight",
        phase=phase, phase_dir=info["phase_dir"], plan=plan_key, files=files)
    active_key = wal_guard._abspath(wal_path)
    wal_guard._active_close_paths().add(active_key)
    close_resolved = {str(Path(p).resolve()) for p in files}
    def _record_allowed(path_arg, data_arg):
        try:
            resid = str(Path(path_arg).resolve())
        except OSError:
            resid = str(path_arg)
        if resid not in close_resolved:
            return
        import hashlib as _hl
        _ph.close_wal_allow_hash(
            physgo_dir, stamp, resid, _hl.sha256(data_arg).hexdigest())
    hook_ctx = section_ops.owner_write_hook(_record_allowed)
    hook_ctx.__enter__()
    global _ACTIVE_CLOSE_STAMP
    prev_active = _ACTIVE_CLOSE_STAMP
    _ACTIVE_CLOSE_STAMP = stamp
    close_id = f"close-{stamp}"
    cr_snap = ((cr.get("close_payload") or {}).get("snapshot_id")
               if isinstance(cr, dict) and isinstance(cr.get("close_payload"), dict)
               else None)
    try:
        _close_crash_maybe("preflight")
        r_sum = _sum.write_plan_summary_section(
            root, phase=phase, plan=plan_key, title=summary_title,
            section_md=summary_md.rstrip("\n")
            + f"\n> phy-plan-section-hash: {section_hash}\n",
            update_title=True)
        if not r_sum.get("written"):
            raise RuntimeError(f"summary write failed: {r_sum}")
        # readback heading + section hash + summary_md.rstrip
        rb_lines = summary_path.read_text(encoding="utf-8").splitlines()
        if expected_heading not in [ln.strip() for ln in rb_lines]:
            raise RuntimeError("summary title readback mismatch")
        if summary_md.rstrip("\n") not in summary_path.read_text(encoding="utf-8"):
            raise RuntimeError("summary readback mismatch")
        _ph.update_close_wal_step(physgo_dir, stamp, step="summary")
        _close_crash_maybe("summary")
        if entry:
            r_append = _ctx.append_context_entry(root, phase=phase, plan=plan_key,
                                                 entry=entry)
            if not r_append.get("appended"):
                raise RuntimeError(f"context append failed: {r_append}")
            # refresh WAL observed hashes after internal CONTEXT append so
            # failure compensation is not misclassified as external modification
            _ph.update_close_wal_step(physgo_dir, stamp, step="summary")
        r_promo = _ctx.promote_plan(root, phase=phase, plan=plan_key)
        if not r_promo.get("promoted"):
            raise RuntimeError(f"promotion failed: {r_promo}")
        _ph.update_close_wal_step(physgo_dir, stamp, step="promotion")
        _close_crash_maybe("promotion")
        r_acc = apply_acceptance(root, phase=phase, plan=plan_key, accepted=True)
        if not r_acc.get("written"):
            raise RuntimeError(f"acceptance failed: {r_acc}")
        # append close_history[] in same close transaction (immutable)
        st_after = _read_status_file(path / PHASE_STATUS_FILENAME)
        hist = st_after.setdefault("close_history", [])
        if not isinstance(hist, list):
            raise RuntimeError("close_history invalid")
        if not any(isinstance(h, dict) and h.get("close_id") == close_id for h in hist):
            hist.append({
                "close_id": close_id,
                "close_stamp": stamp,
                "committed_at": _now_iso(),
                "snapshot_id": cr_snap,
                "summary_title_sha256": hashlib.sha256(
                    summary_title.encode("utf-8")).hexdigest(),
                "summary_md_sha256": hashlib.sha256(
                    summary_md.encode("utf-8")).hexdigest(),
                "entry": entry,
                "plan_hash": section_hash,
            })
            hc = _commit_status(path / PHASE_STATUS_FILENAME, st_after)
            if not hc.get("written"):
                raise RuntimeError(f"close_history commit failed: {hc}")
        _ph.update_close_wal_step(physgo_dir, stamp, step="acceptance")
        _close_crash_maybe("acceptance")
    except Exception:
        conflict = None
        try:
            doc = _ph._wal_read(wal_path)
            if doc is not None:
                try:
                    _ph.restore_close_wal_files(doc)
                except wal_guard.RecoverConflictError as exc:
                    conflict = exc
                else:
                    _ph.remove_close_wal(physgo_dir, stamp)
            else:
                _ph.remove_close_wal(physgo_dir, stamp)
        except Exception:
            pass
        if conflict is not None:
            raise conflict
        raise
    finally:
        try:
            hook_ctx.__exit__(None, None, None)
        except Exception:
            pass
        wal_guard._active_close_paths().discard(active_key)
        _ACTIVE_CLOSE_STAMP = prev_active
    _ph.remove_close_wal(physgo_dir, stamp)
    if cr_snap:
        review_snapshot.mark_snapshot_status(root, cr_snap, "consumed")
    return {"written": True, "completed": True, "plan": plan_key,
            "summary_written": True, "promoted": True, "accepted": True,
            "snapshot_id": cr_snap, "close_id": close_id,
            "close_history_entry": {
                "close_id": close_id, "close_stamp": stamp,
                "snapshot_id": cr_snap, "entry": entry,
                "plan_hash": section_hash},
            "evidence_version_state": version["state"],
            "evidence_needs_recheck": bool(version["needs_recheck"]),
            "revision": r_acc.get("revision")}


@_locked
def close_plan(root: str | Path, phase: str, plan: str, *,
               summary_title: str, summary_md: str, entry: str = "",
               evidence_paths: list | None = None,
               manual_override_reason: str | None = None,
               snapshot_id: str | None = None,
               expected_revision: int | None = None) -> dict:
    """Compatibility wrapper -> finalize_review_and_close (P1-C07).

    The old manual_override_reason write path is removed (override_removed).
    """
    if manual_override_reason is not None:
        return {"written": False, "error_code": "override_removed",
                "error": "close_plan 新写 manual_override_reason 语义已移除"
                         "（D15/INV-04/UD-007）；旧 acceptance.override 仅只读兼容"}
    return finalize_review_and_close(
        root, phase, plan, summary_title=summary_title,
        summary_md=summary_md, entry=entry, evidence_paths=evidence_paths,
        snapshot_id=snapshot_id, expected_revision=expected_revision)


@_locked
def apply_phase_acceptance(root: str | Path, phase: str, *, accepted: bool) -> dict:
    """phase 级定稿拍板（唯一写口 = save-work 收口，§4；0.9-b2 不变量 4）。

    accepted=True 前置：当前可解析 PLAN 的声明集非空，且每个声明 plan 均已
    **有效接受**（acceptance.accepted_by_user=true 且非 stale）——否则拒写
    plans_unaccepted（不把未拍板 phase 伪装成定稿）。accepted=False 无前置。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    if accepted:
        declared = _declared_plan_keys(root, phase)
        if not declared["usable"] or not declared["keys"]:
            return {"written": False, "error_code": "plans_unaccepted",
                    "error": "phase 声明 plan 集为空/PLAN 不可解析，拒绝 phase 定稿拍板"}
        data0 = _read_status_file(path / PHASE_STATUS_FILENAME)
        unaccepted = []
        for key in sorted(declared["keys"]):
            entry = data0["plans"].get(key)
            acc = entry.get("acceptance") if isinstance(entry, dict) else None
            ok = (isinstance(acc, dict)
                  and acc.get("accepted_by_user") is True
                  and acc.get("stale") is not True)
            if not ok:
                unaccepted.append(key)
        if unaccepted:
            return {"written": False, "error_code": "plans_unaccepted",
                    "error": f"未全部有效接受的声明 plan：{unaccepted}（需先逐 plan "
                             f"apply_acceptance(accepted=True) 或显式重拍板）"}
        # 0.9.8（P0-CA-01/C6）：phase 定稿前必须验证所有声明 plan 的内容闭环
        # （SUMMARY/promotion/hash/criteria——不只是布尔 acceptance）
        from . import content_alignment

        unclosed = []
        for key in sorted(declared["keys"]):
            entry = data0["plans"].get(key)
            if not isinstance(entry, dict):
                unclosed.append(key)
                continue
            findings = content_alignment.check_plan(root, phase, key, entry)
            if any(f["level"] == "blocker" for f in findings):
                unclosed.append(f"{key}({'、'.join(sorted({f['check'] for f in findings}))})")
        if unclosed:
            return {"written": False, "error_code": "content_not_closed",
                    "error": f"内容闭环未满足：{unclosed}（先经 phy-save-work 收口补全 "
                             f"SUMMARY/promotion，或 phy-content-review 审计修复）"}
        # 0.9.9（P0-4）：声明集 == status.plans 键集 == SUMMARY 小节集 == promotion 集
        # （双向相等，任一多/少 → 拒绝，防 ghost/orphan 伪装定稿）
        sets = content_alignment.check_phase_sets(root, phase)
        if not sets.get("ok"):
            return {"written": False, "error_code": "phase_sets_mismatch",
                    "error": "声明集/status/SUMMARY/promotion 双向集合不相等："
                             f"missing_in_declared="
                             f"{sorted(sets.get('missing_in_declared') or [])}, "
                             f"extra_outside_declared="
                             f"{sorted(sets.get('extra_outside_declared') or [])}"
                             f"（先经 phy-save-work 收口补齐，或 phy-content-review "
                             f"审计修复；PLAN 不可解析 → 同样拒绝）"}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    accepted_at = _now_iso() if accepted else None
    data["phase_acceptance"] = {"accepted_by_user": bool(accepted), "accepted_at": accepted_at}
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "accepted": bool(accepted), "accepted_at": accepted_at,
            "revision": commit["revision"]}


@_locked
def clear_dirty(root: str | Path, phase: str, *,
                expected_revision: int | None = None) -> dict:
    """save-work 收口（P1-C07 INV-04）：必填 kw-only CAS + blocker 分类。

    失败保持 dirty/原字节；legacy/grandfathered 历史只 report-only 不阻断。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    try:
        data = _read_status_file(path / PHASE_STATUS_FILENAME)
    except StatusError as exc:
        return {"written": False, "error_code": "blocker_present",
                "error": str(exc), "dirty": True, "revision": None,
                "blockers": ["phase_status_corrupt"]}
    current = int(data["session"].get("revision", 0))
    dirty = bool(data["session"].get("dirty"))
    if expected_revision is None:
        expected_revision = current
    if isinstance(expected_revision, bool) or not isinstance(expected_revision, int) \
            or expected_revision < 0:
        return {"written": False, "error_code": "revision_conflict",
                "error": f"invalid expected_revision: {expected_revision!r}",
                "dirty": True, "revision": None,
                "blockers": ["revision_conflict"]}
    if current != expected_revision:
        return {"written": False, "error_code": "revision_conflict",
                "error": f"revision mismatch: expected {expected_revision}, "
                         f"current {current}（拒绝清 dirty）",
                "current_revision": current, "revision": current,
                "dirty": dirty, "blockers": ["revision_conflict"]}
    try:
        wal_guard.assert_no_pending_wal(root, paths=[str(path)])
        wal_guard.assert_phase_writable(root, path)
    except wal_guard.WalPendingError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths), "corrupt": exc.corrupt,
                "dirty": dirty, "revision": current,
                "blockers": ["E_WAL_PENDING"]}
    except wal_guard.PhaseArchivedError as exc:
        return {"written": False, "error_code": exc.error_code,
                "error": str(exc), "dirty": dirty, "revision": current,
                "blockers": [exc.error_code]}
    blockers: list[str] = []
    state_status = pc.state_json_status(root)
    if state_status != "missing":
        if state_status != "ok":
            blockers.append("state_json_invalid")
        else:
            try:
                from . import state_ops as _st
                validation = _st.state_validate(root)
                if not validation.get("legacy_mode"):
                    for issue in validation.get("issues") or []:
                        blockers.append(f"state_invalid: {issue}")
                    for div in validation.get("divergences") or []:
                        field = div.get("field") if isinstance(div, dict) else str(div)
                        blockers.append(f"state_mirror_diverged: {field}")
            except Exception as exc:
                blockers.append(f"state_validate_error: {type(exc).__name__}: {exc}")
            state = pc.read_state_json(root)
            if isinstance(state, dict) and state.get("mirror_sync_pending"):
                blockers.append("mirror_sync_pending")
    if blockers:
        return {"written": False, "error_code": "blocker_present",
                "error": "存在 operational blocker，保持 dirty",
                "dirty": dirty, "revision": current, "blockers": blockers}
    last_saved = int(data["session"].get("last_saved_revision", 0)) + 1
    data["session"]["dirty"] = False
    data["session"]["last_saved_revision"] = last_saved
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data,
                            expected_revision=expected_revision)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                "dirty": dirty, "revision": current,
                "blockers": [commit.get("error_code") or "commit_failed"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "dirty": False, "last_saved_revision": last_saved,
            "revision": commit["revision"], "blockers": []}


@_locked
def set_dirty(root: str | Path, phase: str) -> dict:
    """resume-work 会话起点：session.dirty = true（§4 写者规则，§12 打开标记 2）。"""
    path = _phase_dir(root, phase)
    if path is None:
        return {"written": False, "error": f"phase {phase!r} not found"}
    data = _read_status_file(path / PHASE_STATUS_FILENAME)
    data["session"]["dirty"] = True
    commit = _commit_status(path / PHASE_STATUS_FILENAME, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"written": True, "dirty": True, "revision": commit["revision"]}


# ─── 0.9.6-b2：legacy ghost 隔离迁移（fixup §3 b2 / addendum §6.3） ──────────


def _migrate_ghosts_impl(root: str | Path, phase: str, *, apply: bool = False) -> dict:
    """存量 ghost 隔离迁移：`physgo phase migrate-ghosts [NN] [--apply]`（0.9.6-b2）。

    语义（addendum §6.3；引擎谓词零改动——completion/health 只读 plans，隔离后
    ghost 自然不再阻塞）：
    - PLAN 可解析且声明集非空时，把 status.plans 中 ∉ declared 的键移入顶层
      orphaned_plans.<key>（schema_version 维持 1；原条目 dict 原样保留 +
      _migrated={at, from_plan_key} 注记；历史不丢、可追溯、不参与 completion）；
    - 同名 policy：orphaned_plans 已含该键且 plans 又现 → plans 保留不迁移
      （新条目优先，防覆盖隔离历史；输出 already_orphaned 点名提示）；
    - PLAN 不可解析/声明集为空（旧式叙事/缺失）→ 零候选（不猜测，防破坏存量流）；
    - dry-run（缺省 apply=False）：零写盘，返回 {dry_run, candidates, already_orphaned,
      hint}；--apply：candidates 非空才落盘——先备份 .physgo-status.json.bak-<ts>
      （文件存在才备），再经 _commit_status 校验 + revision 自增 + 原子写
      （写失败不半写：原子替换抛错 → 原文件不变，异常传播）；candidates 空 → 零写
      （二次 apply 幂等）。
    """
    path = _phase_dir(root, phase)
    if path is None:
        return {"error": f"phase {phase!r} not found"}
    status_path = path / PHASE_STATUS_FILENAME
    data = _read_status_file(status_path)
    declared = _declared_plan_keys(root, phase)
    if not declared["usable"] or not declared["keys"]:
        return _ghost_result(apply, candidates=[], already_orphaned=[],
                             hint="PLAN 不可解析或声明集为空（旧式叙事/缺失）：无法判定 "
                                  "ghost，不迁移（防破坏存量流）")
    orphaned = data.get("orphaned_plans")
    if orphaned is None:
        orphaned = {}
    elif not isinstance(orphaned, dict):
        raise StatusError(f"corrupt phase status file: {status_path}"
                          f"（orphaned_plans 必须为对象，0.9.6-b2 additive）")
    # 候选 = plans 中 ∉ declared；同键已在隔离区 → plans 保留（新条目优先）
    undeclared = sorted(set(data["plans"]) - declared["keys"])
    candidates = [k for k in undeclared if k not in orphaned]
    already_orphaned = [k for k in undeclared if k in orphaned]
    if not apply:
        return _ghost_result(False, candidates=candidates,
                             already_orphaned=already_orphaned,
                             hint=_migrate_hint(candidates, already_orphaned))
    # v1.1.0 A3-1（C05）：备份/写入前统一 WAL 屏障（拒绝不留 .bak）。
    try:
        wal_guard.assert_no_pending_wal(root, paths=[str(status_path)])
        wal_guard.assert_phase_writable(root, status_path)
    except wal_guard.WalPendingError as exc:
        return {"written": False, "ok": False, "error_code": exc.error_code,
                "error": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths), "corrupt": exc.corrupt}
    except wal_guard.PhaseArchivedError as exc:
        return {"written": False, "ok": False, "error_code": exc.error_code,
                "error": str(exc), "path": exc.path}
    if not candidates:
        return _ghost_result(True, candidates=[], already_orphaned=already_orphaned,
                             hint=_migrate_hint([], already_orphaned))
    blocked = _status_write_precheck(root, status_path)
    if blocked is not None:
        return blocked
    # apply：写前备份（原子写惯例；备份失败 → 异常传播，零写盘）+ 迁移 + 原子提交
    backup = None
    if status_path.is_file():
        stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
        backup = status_path.with_name(f"{status_path.name}.bak-{stamp}")
        shutil.copy2(status_path, backup)
    orphans = data.setdefault("orphaned_plans", {})
    migrated_at = _now_iso()
    moved = []
    for key in candidates:
        entry = data["plans"].pop(key)
        if not isinstance(entry, dict):  # 读口已保证 dict；防御兜底不吞历史
            entry = {}
        entry["_migrated"] = {"at": migrated_at, "from_plan_key": key}
        orphans[key] = entry
        moved.append(key)
    commit = _commit_status(status_path, data)
    if not commit["written"]:
        return {"written": False, "error": commit["error"],
                **({"error_code": commit["error_code"]} if "error_code" in commit else {})}
    return {"applied": len(moved), "moved": moved,
            "already_orphaned": already_orphaned,
            "backup": str(backup) if backup is not None else None,
            "revision": commit["revision"]}


def migrate_ghosts(root: str | Path, phase: str, *, apply: bool = False) -> dict:
    """Legacy ghost 隔离迁移；dry-run 零锁零写，--apply 在项目锁内执行。

    v1.1.0 A3-1（C05）：dry-run 不取 project_lock、不创建/写锁文件；apply 全程
    持项目锁并在备份前过 canonical WAL 屏障。
    """
    if not apply:
        return _migrate_ghosts_impl(root, phase, apply=False)
    with tx_lock.project_lock(root):
        return _migrate_ghosts_impl(root, phase, apply=True)


def _ghost_result(apply: bool, *, candidates: list, already_orphaned: list,
                  hint: str) -> dict:
    """migrate_ghosts 零写/零候选统一载荷（apply=False → dry_run 键；apply → applied=0）。"""
    if not apply:
        return {"dry_run": True, "candidates": candidates,
                "already_orphaned": already_orphaned, "hint": hint}
    return {"applied": 0, "moved": [], "already_orphaned": already_orphaned,
            "backup": None, "hint": hint}


def _migrate_hint(candidates: list, already_orphaned: list) -> str:
    """dry-run/零候选提示文案（--apply 后幂等重跑亦走此分支）。"""
    parts = []
    if candidates:
        parts.append(f"dry-run 零写；确认后 --apply 将迁移 {len(candidates)} 个 ghost"
                     f" 到 orphaned_plans（写前自动备份 .physgo-status.json）")
    if already_orphaned:
        parts.append(f"同名键 {already_orphaned} 已在 orphaned_plans：plans 保留不迁移"
                     f"（新条目优先，防覆盖隔离历史）——请人工核对 plans 中该键")
    if not parts:
        parts.append("无待迁移 ghost（存量已隔离或本 phase 无 ghost）")
    return "；".join(parts)


# ─── Part7 S6.3：A3 member/hash provider aliases + member manifest ─────────

register_scope_provider = register_scope_member_provider
register_canonical_scope_provider = register_scope_member_provider
register_member_hash_provider = register_scope_member_provider
register_hash_provider = register_scope_member_provider
register_review_scope_provider = register_scope_member_provider


def review_scope_member_hashes(root: str | Path, phase: str,
                               plan: str) -> list[dict]:
    """Read-only member/hash manifest through A3 scope + registered providers."""
    rroot = Path(root)
    scope = canonical_review_scope(root, phase, plan)
    _extra, provider_records = _scope_provider_members(root, phase, plan)
    provider_by_path = {r["path"]: r for r in provider_records}
    out: list[dict] = []
    for rel in scope:
        p = rroot / rel
        if not p.is_file():
            continue
        try:
            data = p.read_bytes()
        except OSError:
            continue
        rec = provider_by_path.get(rel)
        out.append({
            "path": rel,
            "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data),
            "exists": True,
            "source": ("part7_provider" if rec and rec.get("provider")
                       == "part7_scope_member_provider"
                       else "canonical_a3"),
            "role": (rec or {}).get("role", "canonical_scope_member"),
        })
    return out


def snapshot_member_hashes(root: str | Path, phase: str,
                           plan: str) -> list[dict]:
    return review_scope_member_hashes(root, phase, plan)


def review_scope_provider_contract() -> dict:
    return {
        "hook": "register_scope_member_provider",
        "aliases": ["register_scope_provider",
                    "register_canonical_scope_provider",
                    "register_member_hash_provider",
                    "register_hash_provider",
                    "register_review_scope_provider"],
        "default_provider": "part7_scope_member_provider",
        "returns": "read-only data only (member paths/hashes/roles); no callbacks",
        "scope_engine": "Part1 A3 canonical_review_scope (no second engine)",
    }


# Register the default Part7 member/hash provider via the frozen hook.
register_scope_member_provider(part7_scope_member_provider)
