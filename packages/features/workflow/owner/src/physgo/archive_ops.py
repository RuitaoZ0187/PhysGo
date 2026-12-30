"""archive_ops — legacy plan 级归档 dry-run/precheck 与只读分类（v1.1.0）。

旧 v1.0.1 的 plan mover 已冻结：`plan_archive(apply=True)` 在任何移动前返回
`E_ARCHIVE_MOVER_FROZEN`，零写/零移动/零删源；`apply=False` 只读 dry-run/预检
保留。新的唯一归档写入口是 Part 6 `physgo archive plan/apply` 事务。

同时提供旧归档根只读分类/元数据入口（legacy/unmanaged、旧 plan 包、removed、
新命名空间、隐藏运行态），全部不递归、不跟随 symlink、不改字节。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tempfile
import copy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from . import archive_contract
from . import archive_render
from . import plan_id
from . import project_context as pc
from . import status_ops
from . import tx_lock

_TARGET_ARCHIVE = ("PhysGo", "archived")
_SLUG_RE = re.compile(r"[^a-z0-9]+")

# P1-C00 frozen error code for retired archive mover apply path (P1-C12 enforces).
E_ARCHIVE_MOVER_FROZEN = "E_ARCHIVE_MOVER_FROZEN"

# v1.1.0 Part 1 A4（C12）：records canonical 保护集常量（只读契约；records 执行/
# 负例由 Part 6 W1/W5/N8/N16 实现）。覆盖项目级 canonical/governed/owner 文件、
# Overleaf 配置/回执/备份、非隐藏 state.json.lock/bak、close 四文件、phases/**。
RECORDS_CANONICAL_PROTECTED_PATHS = (
    # project-level governed / owner docs
    "PhysGo/PROJECT.md",
    "PhysGo/ROADMAP.md",
    "PhysGo/CONVENTIONS.md",
    "PhysGo/SERVER-ACTION.md",
    "PhysGo/DEFICIENCIES.md",
    "PhysGo/SERVERS.md",
    "PhysGo/OVERLEAF.md",
    # Overleaf config / receipts / backup (overleaf_ops constants)
    "PhysGo/overleaf.json",
    "PhysGo/OVERLEAF/**",
    # runtime canonical state + non-hidden lock/backup
    "PhysGo/state.json",
    "PhysGo/STATE.md",
    "PhysGo/state.json.lock",
    "PhysGo/state.json.bak",
    # close four files / phases canonical tree
    "PhysGo/CONTEXT.md",
    "PhysGo/phases/*/*-CONTEXT.md",
    "PhysGo/phases/*/*-SUMMARY.md",
    "PhysGo/phases/*/.physgo-status.json",
    "PhysGo/phases/**",
    # protected/excluded namespaces from Part 6 records contract
    "PhysGo/review/**",
    "PhysGo/server-actions/**",
    "PhysGo/project/**",
    "PhysGo/reference/**",
    "PhysGo/archived/**",
    "PhysGo/.physgo-*",
    "PhysGo/.physgo-*/**",
)
RECORDS_CLOSE_FOUR_PATTERNS = (
    "PhysGo/CONTEXT.md",
    "PhysGo/phases/*/*-CONTEXT.md",
    "PhysGo/phases/*/*-SUMMARY.md",
    "PhysGo/phases/*/.physgo-status.json",
)
RECORDS_OVERLEAF_PROTECTED_PATHS = (
    "PhysGo/overleaf.json",
    "PhysGo/OVERLEAF/**",
)


def _records_preflight_sources(items: list[tuple[Path, str]]) -> dict | None:
    """递归源预检：拒绝 symlink/特殊文件/硬链接引用/越界（fail-closed）。"""
    for src, dest_rel in items:
        try:
            src_res = src.resolve()
        except OSError as exc:
            return {"ok": False, "error": "E_UNSAFE_PATH",
                    "detail": f"源路径不可解析：{src}: {exc}"}
        if src.is_symlink():
            return {"ok": False, "error": "E_UNSAFE_PATH",
                    "detail": f"递归源含 symlink（拒绝）：{src} -> {dest_rel}"}
        if not (src.is_dir() or src.is_file()):
            return {"ok": False, "error": "E_UNSAFE_PATH",
                    "detail": f"递归源含特殊文件（拒绝）：{src}"}
        candidates = [src]
        if src.is_dir():
            try:
                candidates.extend(sorted(src.rglob("*")))
            except OSError as exc:
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"递归枚举失败：{src}: {exc}"}
        for path in candidates:
            if path.is_symlink():
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"递归源含 symlink（拒绝）：{path}"}
            try:
                st = path.lstat()
            except OSError as exc:
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"lstat 失败：{path}: {exc}"}
            if stat.S_ISDIR(st.st_mode):
                continue
            if not stat.S_ISREG(st.st_mode):
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"递归源含特殊文件（拒绝）：{path}"}
            if st.st_nlink > 1:
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"递归源含硬链接引用（拒绝）：{path}"}
            try:
                path.resolve().relative_to(src_res)
            except (OSError, ValueError):
                return {"ok": False, "error": "E_UNSAFE_PATH",
                        "detail": f"递归源引用越界：{path}"}
    return None


def _slugify(value: str) -> str:
    return _SLUG_RE.sub("-", value.strip().lower()).strip("-") or "plan"


def _archive_root(root: Path) -> Path:
    physgo = root / "PhysGo"
    if physgo.is_symlink():
        raise ValueError("PhysGo/ 不能是 symlink")
    archived = physgo / "archived"
    if archived.is_symlink():
        raise ValueError("PhysGo/archived/ 不能是 symlink")
    return archived


def _select(work: Path, key: str) -> list[tuple[Path, str]]:
    """返回 `(src, dest_rel)`；dest_rel 在归档包内保留 code/derivation/run/reviews/candidates 分区。"""
    items: list[tuple[Path, str]] = []

    code_dir = work / "code"
    if code_dir.is_dir():
        for path in sorted(code_dir.iterdir()):
            if path.is_dir() and (path.name == key or path.name.startswith(f"{key}-")):
                items.append((path, f"code/{path.name}"))

    derivation = work / "derivation"
    if derivation.is_dir():
        for path in sorted(derivation.glob(f"{key}-*.md")):
            if path.is_file():
                items.append((path, f"derivation/{path.name}"))

    run_dir = work / "run" / key
    if run_dir.is_dir():
        items.append((run_dir, f"run/{key}"))

    for sub in ("reviews", "candidates"):
        directory = work / sub
        if not directory.is_dir():
            continue
        for path in sorted(directory.iterdir()):
            if path.is_file() and (path.name.startswith(f"{key}-")
                                   or path.name.startswith(f"{key}_")):
                items.append((path, f"{sub}/{path.name}"))
    return items


def _kept(work: Path, selected: set[Path]) -> list[str]:
    """未被本 plan 选中的工作区条目（用于 dry-run 展示；不参与移动）。"""
    kept: list[str] = []
    for sub in ("code", "derivation", "run", "reviews", "candidates"):
        directory = work / sub
        if not directory.is_dir():
            continue
        for path in sorted(directory.iterdir()):
            if path not in selected:
                kept.append(path.relative_to(work).as_posix())
    return kept


def plan_archive(root: str | Path, phase: str, plan: str, *,
                 apply: bool = False, slug: str | None = None,
                 require_completed: bool = True) -> dict:
    """旧 plan 级归档选择/移动（v1.1.0 C12 已冻结写口；Part 6 唯一归档写入口）。

    - `apply=False`：只读预览 `moved`/`kept`（校验完成/stale/递归源预检；
      目标包已存在 → `E_TARGET_EXISTS`；零写盘）；
    - `apply=True`：旧 mover 已冻结退役，恒返回 `E_ARCHIVE_MOVER_FROZEN`
      （零移动/零删/零写；唯一新归档写入口为 Part 6 受控 `physgo archive`）。
    """
    def _frozen(**extra: object) -> dict:
        result = {
            "ok": False,
            "error": archive_contract.E_ARCHIVE_MOVER_FROZEN,
            "error_code": archive_contract.E_ARCHIVE_MOVER_FROZEN,
            "detail": "旧 archive_ops.plan_archive(apply=True) 已冻结退役（零移动/零删/零写）；"
                      "请使用 Part 6 受控事务入口 `physgo archive ...`（plan → 用户批准 → apply）",
            "hint": "旧只读预览（apply=False）保留；新归档写路径仅 Part 6 `physgo archive`（受控 plan/approve/apply）。",
            "frozen": True,
        }
        result.update(extra)
        return result

    root_path = pc.find_project_root(root)
    if root_path is None:
        if apply:
            return _frozen()
        return {"ok": False, "error": "E_NOT_PROJECT",
                "detail": f"{Path(root).resolve()} 不在 PhysGo 项目内"}
    try:
        key = plan_id.canonical(plan)
    except ValueError as exc:
        if apply:
            return _frozen()
        return {"ok": False, "error": "E_PLAN_ID", "detail": str(exc)}
    try:
        info = pc.find_phase(root_path, phase)
    except ValueError as exc:
        if apply:
            return _frozen()
        return {"ok": False, "error": "E_PHASE_AMBIGUOUS", "detail": str(exc)}
    if info is None:
        if apply:
            return _frozen()
        return {"ok": False, "error": "E_PHASE_NOT_FOUND",
                "detail": f"phase {phase!r} 不存在"}
    if require_completed:
        try:
            status = status_ops.read_phase_status(root_path, phase)
        except status_ops.StatusError as exc:
            return {"ok": False, "error": "E_STATUS_CORRUPT", "detail": str(exc)}
        plan_entry = (status.get("plans") or {}).get(key) or {}
        assessment = plan_entry.get("assessment") or {}
        acceptance = plan_entry.get("acceptance") or {}
        final_pass = (
            assessment.get("status") == "pass"
            and not assessment.get("provisional")
            and not assessment.get("stale")
        )
        # v1.1.0 C12：stale acceptance 不再视为完成（只认 accepted_by_user 且
        # stale 不为 True；“stale 缺省”按非 stale 兼容旧记录）。
        valid_acceptance = (
            acceptance.get("accepted_by_user") is True
            and acceptance.get("stale") is not True
        )
        if not final_pass and not valid_acceptance:
            stale_acceptance = (
                isinstance(acceptance, dict)
                and acceptance.get("stale") is True
            )
            if apply and not stale_acceptance:
                return _frozen(plan=key)
            return {"ok": False, "error": "E_PLAN_NOT_COMPLETED",
                    "detail": f"{key} 未完成（assessment 非最终 pass（provisional/stale 不算）且无 acceptance）；拒绝归档在研 plan",
                    "plan": key}
    phase_dir = root_path / info["phase_dir"]
    work = phase_dir / "work"
    items = _select(work, key)
    selected = {src for src, _ in items}
    kept = _kept(work, selected)
    if not items:
        if apply:
            return _frozen(plan=key, kept=kept)
        return {"ok": False, "error": "E_NOTHING_TO_ARCHIVE",
                "detail": f"work/ 下没有属于 {key} 的 code/derivation/run/reviews/candidates",
                "plan": key, "kept": kept}

    suffix = f"-{_slugify(slug)}" if slug else ""
    try:
        archived_root = _archive_root(root_path)
    except ValueError as exc:
        return {"ok": False, "error": "E_UNSAFE_PATH", "detail": str(exc)}
    target = archived_root / f"{key}{suffix}"
    if target.is_symlink():
        return {"ok": False, "error": "E_UNSAFE_TARGET",
                "detail": f"归档包路径是 symlink: {target}"}
    target_rel = target.relative_to(root_path).as_posix()
    moved = [{"src": src.relative_to(work).as_posix(), "dest": dest_rel}
             for src, dest_rel in items]
    # recursive source preflight（dry-run/apply 均 fail-closed；零移动零写）
    preflight_err = _records_preflight_sources(items)
    if preflight_err is not None:
        preflight_err.update({"plan": key, "dry_run": not apply,
                              "target": target_rel})
        return preflight_err
    payload = {
        "ok": True,
        "plan": key,
        "phase": info.get("phase_number", phase),
        "target": target_rel,
        "dry_run": True,
        "apply_frozen": True,
        "write_disabled": True,
        "frozen_error_code": archive_contract.E_ARCHIVE_MOVER_FROZEN,
        "moved": moved,
        "kept": kept,
    }
    # 旧写口 apply 冻结（D16/D40/INV-06/20；唯一新入口=Part 6 `physgo archive`）
    if apply:
        return _frozen(plan=key, target=target_rel, dry_run=False)
    if target.exists():
        return {"ok": False, "error": "E_TARGET_EXISTS",
                "detail": f"归档包已存在，拒绝合并: {target_rel}",
                "plan": key, "target": target_rel}
    # dry-run zero write preview only
    return payload


def hidden_ignore_names() -> list[str]:
    """Canonical hidden ignore names (Part1 A3 `ensure-ignore` is the owner)."""
    return archive_contract.hidden_ignore_names()


def classify_archive_root_entries(root: str | Path, *, cap: int | None = None) -> dict:
    """Top-level metadata-only classification of `PhysGo/archived/` entries."""
    return archive_contract.classify_archive_root_entries(root, cap=cap)


def list_legacy_archive_metadata(root: str | Path, cap: int | None = None) -> dict:
    """List legacy/unmanaged/old-plan/removed archive entries without recursion."""
    return archive_contract.list_legacy_archive_metadata(root, cap)


# ---------------------------------------------------------------------------
# Shared helpers for records/history packages (W1b/W4c)
# ---------------------------------------------------------------------------


class _ArchiveOpError(Exception):
    def __init__(self, error_code: str, message: str,
                 locators: list[str] | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.locators = list(locators or [])


def _err_result(error_code: str, message: str,
                locators: list[str] | None = None, **extra) -> dict:
    locs = list(locators or [])
    result = {
        "ok": False,
        "error_code": error_code,
        "error": error_code,
        "message": message,
        "detail": message,
        "locators": locs,
        "errors": [{
            "error_code": error_code,
            "error": message,
            "locator": locs[0] if locs else None,
            "locators": locs,
        }],
    }
    result.update(extra)
    return result


def _err(error_code: str, message: str,
         locators: list[str] | None = None) -> dict:
    locs = list(locators or [])
    return {
        "error_code": error_code,
        "error": message,
        "locator": locs[0] if locs else None,
        "locators": locs,
    }


def _errors_result(errors: list[dict], default_code: str,
                   **extra) -> dict:
    if not errors:
        return _err_result(default_code, "validation failed", **extra)
    first = errors[0]
    code = first.get("error_code") or default_code
    locs = list(first.get("locators") or [])
    if not locs and first.get("locator"):
        locs = [first["locator"]]
    result = _err_result(code, first.get("error") or "validation failed", locs, **extra)
    result["errors"] = list(errors)
    return result


def _project_root(root: str | Path) -> Path | None:
    path = Path(root)
    if path.name == "PhysGo" and path.is_dir():
        return path.parent
    if (path / "PhysGo").is_dir():
        return path
    found = pc.find_project_root(path)
    return Path(found) if found is not None else None


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _fsync_dir(path: Path) -> None:
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _atomic_write_bytes(path: Path, data: bytes, mode: int = 0o644) -> None:
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".physgo-tmp-", dir=str(parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
        _fsync_dir(parent)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _copy_stream_verify(src: Path, dst: Path, expected_sha: str,
                        expected_size: int, *, mode: int | None = None,
                        mtime_ns: int | None = None) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".physgo-tmp-", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    digest = hashlib.sha256()
    size = 0
    try:
        with open(src, "rb") as reader, os.fdopen(fd, "wb") as writer:
            for chunk in iter(lambda: reader.read(1024 * 1024), b""):
                writer.write(chunk)
                digest.update(chunk)
                size += len(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        if size != expected_size or digest.hexdigest() != expected_sha:
            raise _ArchiveOpError(
                archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "copied bytes do not match planned sha256/size",
                [str(dst)],
            )
        if mode is not None:
            os.chmod(tmp_path, mode)
        if mtime_ns is not None:
            os.utime(tmp_path, ns=(mtime_ns, mtime_ns))
        os.replace(tmp_path, dst)
        _fsync_dir(dst.parent)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _remove_tree(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink() or not path.is_dir():
        try:
            path.unlink()
        except OSError:
            pass
        return
    try:
        for child in os.scandir(path):
            _remove_tree(Path(child.path))
        os.rmdir(path)
    except OSError:
        pass


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _file_sha_or_none(path: Path) -> str | None:
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    try:
        return archive_contract.sha256_file(path)
    except OSError:
        return None


def _base_snapshot(root: Path) -> dict:
    physgo = root / "PhysGo"
    archived = physgo / "archived"
    return {
        "state_json_sha256": _file_sha_or_none(physgo / "state.json"),
        "archive_log_sha256": _file_sha_or_none(archived / "ARCHIVE-LOG.jsonl"),
        "archive_head_sha256": _file_sha_or_none(
            archived / ".physgo-archive-head.json"),
    }


def _assert_no_pending_wal(root: Path) -> dict | None:
    try:
        from . import wal_guard
    except Exception:  # noqa: BLE001 - Stage1 fallback before Part 1 merge
        physgo = root / "PhysGo"
        pending: list[str] = []
        if physgo.is_dir():
            for pattern in (
                ".physgo-close-wal-*.json",
                ".physgo-renumber-*.json",
                ".physgo-purge-pending-*.json",
                ".physgo-archive-wal-*.json",
            ):
                pending.extend(
                    path.relative_to(physgo.parent).as_posix()
                    for path in sorted(physgo.glob(pattern))
                )
        if pending:
            return _err_result(
                archive_contract.E_WAL_PENDING,
                "pending WAL blocks archive write",
                sorted(pending),
            )
        return None
    fn = getattr(wal_guard, "assert_no_pending_wal", None)
    if not callable(fn):
        return _err_result(
            archive_contract.E_ARCHIVE_WAL_CORRUPT,
            "canonical wal_guard.assert_no_pending_wal unavailable",
        )
    try:
        fn(root)
    except Exception as exc:  # noqa: BLE001 - fail closed
        code = getattr(exc, "error_code", None)
        if code != archive_contract.E_WAL_PENDING:
            text = str(exc)
            code = (
                archive_contract.E_WAL_PENDING
                if "wal" in text.lower()
                else archive_contract.E_ARCHIVE_WAL_CORRUPT
            )
        paths = list(getattr(exc, "wal_paths", []) or [])
        return _err_result(code, str(exc) or "pending WAL blocks archive write", paths)
    return None


def _normalize_package_name(root: Path, package: Any) -> tuple[str | None, dict | None]:
    if not isinstance(package, (str, Path)):
        return None, _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID, "package must be string path")
    raw = str(package)
    if not raw or "\x00" in raw or "\\" in raw:
        return None, _err_result(
            archive_contract.E_ARCHIVE_PATH_ESCAPE, "invalid package path")
    raw = raw.rstrip("/")
    if raw.startswith("PhysGo/archived/"):
        raw = raw[len("PhysGo/archived/"):]
    elif raw.startswith("archived/"):
        raw = raw[len("archived/"):]
    elif raw.startswith("PhysGo/"):
        return None, _err_result(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            "package path is outside PhysGo/archived")
    if "/" not in raw:
        archived = root / "PhysGo" / "archived"
        for namespace in ("records", "phases", "history"):
            if (archived / namespace / raw).exists():
                raw = f"{namespace}/{raw}"
                break
    ok, reason = archive_contract._safe_rel(raw)
    if not ok:
        return None, _err_result(
            archive_contract.E_ARCHIVE_PATH_ESCAPE,
            f"invalid package path: {reason}", [str(package)])
    return raw, None


def _normalize_source_paths(root: Path, packages: Any) -> tuple[list[str] | None, dict | None]:
    if isinstance(packages, (str, Path)):
        raw_list = [packages]
    elif isinstance(packages, (list, tuple)):
        raw_list = list(packages)
    else:
        return None, _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "packages must be a nonempty list of paths")
    if not raw_list:
        return None, _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "packages must be a nonempty list of paths")
    root_abs = Path(os.path.abspath(str(root)))
    normalized: list[str] = []
    for item in raw_list:
        if not isinstance(item, (str, Path)):
            return None, _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "package path must be string")
        raw = str(item)
        if not raw or "\x00" in raw or "\\" in raw:
            return None, _err_result(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                "malformed source path", [raw])
        candidate = Path(raw)
        if candidate.is_absolute():
            try:
                rel = Path(os.path.abspath(str(candidate))).relative_to(root_abs).as_posix()
            except ValueError:
                return None, _err_result(
                    archive_contract.E_ARCHIVE_PATH_ESCAPE,
                    "source path escapes project root", [raw])
        else:
            parts = raw.split("/")
            if any(part == ".." for part in parts):
                return None, _err_result(
                    archive_contract.E_ARCHIVE_PATH_ESCAPE,
                    "source path contains dotdot segment", [raw])
            rel = raw.rstrip("/")
            if rel.startswith("./"):
                rel = rel[2:]
        ok, reason = archive_contract._safe_rel(rel)
        if not ok:
            return None, _err_result(
                archive_contract.E_ARCHIVE_PATH_ESCAPE,
                f"invalid source path: {reason}", [str(item)])
        normalized.append(rel)
    if len(set(normalized)) != len(normalized):
        return None, _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "duplicate source package paths rejected", sorted(normalized))
    normalized.sort()
    return normalized, None


def _load_proof_object(root: Path, proof: Any) -> tuple[dict | None, str | None]:
    if proof is None:
        return None, "missing"
    if isinstance(proof, Mapping):
        return dict(proof), None
    if not isinstance(proof, (str, Path)):
        return None, "invalid_proof_type"
    path = Path(proof)
    if not path.is_absolute():
        path = root / path
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return None, "unreadable"
    try:
        obj = json.loads(raw)
    except (ValueError, TypeError):
        return None, "invalid_json"
    if not isinstance(obj, dict):
        return None, "invalid_json"
    return obj, None


def inspect_tracked_proof(root: str | Path, paths: Any, proof: Any) -> dict:
    """Inspect a trusted tracked-proof JSON (no git commands are executed)."""
    root_path = _project_root(root) or Path(root)
    if isinstance(paths, (str, Path)):
        selected_raw = [str(paths)]
    elif isinstance(paths, (list, tuple, set)):
        selected_raw = [str(item) for item in paths]
    else:
        return {
            "ok": False,
            "reason": "invalid_paths",
            "digest": None,
            "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
            "tracked_overlap": [],
        }
    selected: list[str] = []
    for raw in selected_raw:
        ok, reason = archive_contract._safe_rel(raw)
        if not ok:
            return {
                "ok": False,
                "reason": f"invalid_path:{reason}",
                "digest": None,
                "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                "tracked_overlap": [],
            }
        selected.append(raw)
    proof_obj, problem = _load_proof_object(root_path, proof)
    if problem is not None or proof_obj is None:
        return {
            "ok": False,
            "reason": problem or "missing",
            "digest": None,
            "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
            "tracked_overlap": [],
        }
    digest = archive_contract.sha256_canonical(proof_obj)
    paths_value = None
    for key in ("tracked_paths", "paths", "tracked", "tracked_files", "files"):
        if key in proof_obj:
            paths_value = proof_obj.get(key)
            break
    source = proof_obj.get("source")
    if not isinstance(paths_value, list) or any(
            not isinstance(item, str) for item in paths_value):
        return {
            "ok": False,
            "reason": "invalid_paths",
            "digest": digest,
            "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
            "tracked_overlap": [],
        }
    if not isinstance(source, str) or not source.strip():
        return {
            "ok": False,
            "reason": "missing_source",
            "digest": digest,
            "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
            "tracked_overlap": [],
        }
    tracked: list[str] = []
    for item in paths_value:
        ok, reason = archive_contract._safe_rel(item)
        if not ok:
            return {
                "ok": False,
                "reason": f"invalid_tracked_path:{reason}",
                "digest": digest,
                "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                "tracked_overlap": [],
            }
        tracked.append(item)
    overlap: list[str] = []
    for sel in selected:
        for tr in tracked:
            if sel == tr or sel.startswith(tr + "/") or tr.startswith(sel + "/"):
                overlap.append(tr)
    overlap = sorted(set(overlap))
    if overlap:
        return {
            "ok": False,
            "reason": "tracked_source",
            "digest": digest,
            "error_code": archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
            "tracked_overlap": overlap,
            "source": source,
            "head": proof_obj.get("head"),
            "tree": proof_obj.get("tree"),
        }
    return {
        "ok": True,
        "reason": "proven_untracked",
        "digest": digest,
        "error_code": None,
        "tracked_overlap": [],
        "source": source,
        "head": proof_obj.get("head"),
        "tree": proof_obj.get("tree"),
    }


def _collect_file_item(root: Path, rel: str, limits: Any,
                       large_items: list[str]) -> tuple[dict | None, dict | None]:
    protected = archive_contract.is_protected_path(root, rel, mode="records")
    if not protected["ok"]:
        return None, _err_result(
            protected.get("error_code") or archive_contract.E_ARCHIVE_PATH_ESCAPE,
            protected.get("error") or "invalid source path", [rel])
    if protected["protected"]:
        return None, _err_result(
            archive_contract.E_ARCHIVE_PROTECTED_PATH,
            f"protected path selected: {protected.get('reason')}", [rel])
    check = archive_contract.check_source_path(root, rel, limits)
    if not check["ok"]:
        return None, _err_result(
            check.get("error_code") or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            check.get("error") or "source path rejected",
            check.get("locators") or [rel])
    if check["kind"] != "file":
        return None, _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            "--dir is required to select a directory", [rel])
    try:
        sha = archive_contract.sha256_file(root / rel)
    except OSError as exc:
        return None, _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            f"cannot read source file: {exc}", [rel])
    if check.get("requires_confirmation"):
        large_items.append(rel)
    return {
        "role": "record",
        "kind": "file",
        "original_path": rel,
        "archive_path": f"files/{rel}",
        "sha256": sha,
        "size": int(check["size"]),
        "mode": int(check["mode"]),
        "mtime_ns": int(check["mtime_ns"]),
    }, None


def _walk_records_dir(root: Path, start_rel: str,
                      limits: Any) -> tuple[list[str], list[str], list[dict]]:
    protected_hits: list[str] = []
    errors: list[dict] = []
    files: list[str] = []
    start = archive_contract.is_protected_path(root, start_rel, mode="records")
    if not start["ok"]:
        return [], [], [{
            "error_code": start.get("error_code") or archive_contract.E_ARCHIVE_PATH_ESCAPE,
            "error": start.get("error") or "invalid path",
            "locators": [start_rel],
        }]
    if start["protected"]:
        return [], [start_rel], []
    stack = [start_rel]
    while stack:
        rel = stack.pop()
        try:
            with os.scandir(root / rel) as iterator:
                entries = sorted(list(iterator), key=lambda entry: entry.name)
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                "error": f"cannot scan directory: {exc}",
                "locators": [rel],
            })
            continue
        for entry in entries:
            child = f"{rel}/{entry.name}"
            if entry.is_symlink():
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                    "error": "symlink inside selected directory rejected",
                    "locators": [child],
                })
                continue
            protected = archive_contract.is_protected_path(root, child, mode="records")
            if not protected["ok"]:
                errors.append({
                    "error_code": protected.get("error_code") or archive_contract.E_ARCHIVE_PATH_ESCAPE,
                    "error": protected.get("error") or "invalid path",
                    "locators": [child],
                })
                continue
            if protected["protected"]:
                protected_hits.append(child)
                continue
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as exc:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                    "error": f"cannot stat entry: {exc}",
                    "locators": [child],
                })
                continue
            if stat.S_ISDIR(st.st_mode):
                stack.append(child)
            elif stat.S_ISREG(st.st_mode):
                files.append(child)
            else:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SPECIAL_FILE,
                    "error": "special file inside selected directory rejected",
                    "locators": [child],
                })
    return sorted(files), protected_hits, errors


def collect_records_sources(root: str | Path, packages: Any, *,
                            mode: str = "snapshot", dir_mode: bool = False,
                            limits: Any = None) -> dict:
    """Collect regular-file sources for a records package (read-only)."""
    del mode
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "not a PhysGo project")
    normalized, err = _normalize_source_paths(root_path, packages)
    if err is not None:
        return err
    assert normalized is not None
    file_rels: list[str] = []
    protected_hits: list[str] = []
    errors: list[dict] = []
    for rel in normalized:
        is_dir = (root_path / rel).is_dir() and not (root_path / rel).is_symlink()
        if is_dir:
            if not dir_mode:
                return _err_result(
                    archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
                    "directory source requires --dir",
                    [rel])
            if os.path.lexists(root_path / rel) and (root_path / rel).is_symlink():
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                    "error": "symlink source rejected",
                    "locators": [rel],
                })
                continue
            found, protected, walk_errors = _walk_records_dir(root_path, rel, limits)
            file_rels.extend(found)
            protected_hits.extend(protected)
            errors.extend(walk_errors)
        else:
            if dir_mode:
                return _err_result(
                    archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
                    "--dir applies only to directory sources",
                    [rel])
            file_rels.append(rel)
    if protected_hits:
        return _err_result(
            archive_contract.E_ARCHIVE_PROTECTED_PATH,
            "selected sources contain protected paths",
            sorted(set(protected_hits)))
    if errors:
        return _errors_result(errors, errors[0]["error_code"])
    if len(file_rels) != len(set(file_rels)):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "duplicate source paths selected")
    file_rels = sorted(set(file_rels))
    if not file_rels:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "no regular files selected")
    max_items = int(getattr(limits, "max_items_per_package",
                            archive_contract.MAX_ITEMS_PER_PACKAGE)
                    if not isinstance(limits, Mapping)
                    else limits.get("max_items_per_package",
                                    archive_contract.MAX_ITEMS_PER_PACKAGE))
    max_bytes = int(getattr(limits, "max_package_bytes",
                            archive_contract.MAX_PACKAGE_BYTES)
                    if not isinstance(limits, Mapping)
                    else limits.get("max_package_bytes",
                                    archive_contract.MAX_PACKAGE_BYTES))
    if len(file_rels) > max_items:
        return _err_result(
            archive_contract.E_ARCHIVE_LIMIT,
            "source item count exceeds max_items_per_package",
            [str(len(file_rels))])
    large_items: list[str] = []
    items: list[dict] = []
    total_bytes = 0
    for rel in file_rels:
        item, item_err = _collect_file_item(root_path, rel, limits, large_items)
        if item_err is not None:
            if item_err.get("error_code") == archive_contract.E_ARCHIVE_PROTECTED_PATH:
                protected_hits.extend(item_err.get("locators") or [rel])
                continue
            return item_err
        assert item is not None
        total_bytes += item["size"]
        if total_bytes > max_bytes:
            return _err_result(
                archive_contract.E_ARCHIVE_LIMIT,
                "total source bytes exceed max_package_bytes",
                [rel])
        items.append(item)
    if protected_hits:
        return _err_result(
            archive_contract.E_ARCHIVE_PROTECTED_PATH,
            "selected sources contain protected paths",
            sorted(set(protected_hits)))
    items.sort(key=lambda item: (item["role"], item["archive_path"]))
    for index, item in enumerate(items, start=1):
        item["id"] = archive_contract.make_item_id(index)
    return {
        "ok": True,
        "items": items,
        "source_paths": [item["original_path"] for item in items],
        "total_bytes": total_bytes,
        "large_items": sorted(large_items),
        "requires_confirmation": bool(large_items),
        "packages": normalized,
        "dir_mode": bool(dir_mode),
    }


def _target_records_package(root: Path, packages: list[str]) -> str:
    date = datetime.now().strftime("%Y-%m-%d")
    base = Path(packages[0]).stem if packages else "records"
    slug = _slugify(base)[:40].strip("-") or "records"
    return f"records/{date}-{slug}"


def plan_records(root: str | Path, packages: Any, *, mode: str,
                 reason: str, dir_mode: bool = False,
                 tracked_proof: Any = None, limits: Any = None) -> dict:
    """Build a records move/snapshot plan (read-only; zero file writes)."""
    if mode not in ("move", "snapshot"):
        return _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            "records requires exactly one of --move|--snapshot")
    if not isinstance(reason, str) or not reason.strip():
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "records plan requires nonempty --reason")
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
            "not a PhysGo project")
    archived = root_path / "PhysGo" / "archived"
    if archived.is_symlink():
        return _err_result(
            archive_contract.E_ARCHIVE_SYMLINK,
            "PhysGo/archived is a symlink")
    collected = collect_records_sources(
        root_path, packages, mode=mode, dir_mode=bool(dir_mode), limits=limits)
    if not collected.get("ok"):
        return collected
    items = collected["items"]
    source_paths = collected["source_paths"]
    normalized_packages = collected["packages"]
    target_package = _target_records_package(root_path, normalized_packages)
    target_dir = archived / target_package
    if os.path.lexists(target_dir):
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
            "target records package already exists",
            [target_package])
    if mode == "move":
        proof_info = inspect_tracked_proof(root_path, source_paths, tracked_proof)
        if not proof_info.get("ok"):
            locs = list(proof_info.get("tracked_overlap") or source_paths)
            return _err_result(
                archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                f"records --move requires trusted tracked proof: {proof_info.get('reason')}",
                locs,
                tracked_proof=proof_info,
            )
    else:
        if tracked_proof is not None:
            proof_info = inspect_tracked_proof(root_path, source_paths, tracked_proof)
        else:
            proof_info = {
                "ok": True,
                "reason": "not_required_for_snapshot",
                "digest": None,
                "error_code": None,
                "tracked_overlap": [],
            }
    now = _now_iso()
    plan_type = "records_move" if mode == "move" else "records_snapshot"
    base = _base_snapshot(root_path)
    target_bytes = [{
        "path": item["archive_path"],
        "sha256": item["sha256"],
        "size": item["size"],
    } for item in items]
    preflight = {
        "ok": True,
        "mode": mode,
        "dir_mode": bool(dir_mode),
        "protection_checked": True,
        "protected_hits": [],
        "tracked_proof_ok": bool(proof_info.get("ok")),
        "tracked_proof_digest": proof_info.get("digest"),
        "tracked_proof_reason": proof_info.get("reason"),
        "requires_confirmation": bool(collected["requires_confirmation"]),
        "large_items": list(collected["large_items"]),
        "total_bytes": collected["total_bytes"],
        "item_count": len(items),
    }
    staging_seed = archive_contract.sha256_canonical({
        "target_package": target_package,
        "items": items,
        "mode": mode,
        "created_at": now,
    })
    plan = {
        "ok": True,
        "schema_version": 1,
        "plan_type": plan_type,
        "package_type": "records",
        "tx_kind": "records_apply",
        "mode": mode,
        "reason": reason,
        "packages": normalized_packages,
        "dir_mode": bool(dir_mode),
        "created_at": now,
        "base": base,
        "preflight": preflight,
        "target_package": target_package,
        "items": items,
        "target_bytes": target_bytes,
        "summary_plan": {
            "mode": mode,
            "reason": reason,
            "packages": normalized_packages,
            "item_count": len(items),
        },
        "tracked_proof": proof_info,
        "tracked_proof_digest": proof_info.get("digest"),
        "staging_ref": f".staging-{staging_seed[:16]}",
    }
    plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
    envelope_errors = archive_contract.validate_plan_envelope(plan)
    if envelope_errors:
        return _errors_result(envelope_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    return plan


def _read_log_events(root: Path) -> tuple[list[dict], dict | None, list[dict]]:
    archived = root / "PhysGo" / "archived"
    log_path = archived / "ARCHIVE-LOG.jsonl"
    head_path = archived / ".physgo-archive-head.json"
    if not log_path.exists():
        if head_path.exists():
            return [], None, [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "ARCHIVE-HEAD exists without ARCHIVE-LOG",
                "locators": [str(head_path.relative_to(root))],
            }]
        return [], None, []
    if log_path.is_symlink():
        return [], None, [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "ARCHIVE-LOG is a symlink",
            "locators": [str(log_path.relative_to(root))],
        }]
    try:
        raw = log_path.read_bytes()
    except OSError as exc:
        return [], None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"cannot read ARCHIVE-LOG: {exc}",
            "locators": ["PhysGo/archived/ARCHIVE-LOG.jsonl"],
        }]
    if raw and not raw.endswith(b"\n"):
        return [], None, [{
            "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
            "error": "ARCHIVE-LOG tail line is not newline terminated",
            "locators": ["PhysGo/archived/ARCHIVE-LOG.jsonl"],
        }]
    events: list[dict] = []
    prev: dict | None = None
    for index, line in enumerate(raw.splitlines(), start=1):
        if not line.strip():
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
                "error": "blank line in ARCHIVE-LOG",
                "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
            }]
        try:
            event = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
                "error": f"invalid JSON line in ARCHIVE-LOG: {exc}",
                "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
            }]
        if not isinstance(event, dict):
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_LOG_TORN_TAIL,
                "error": "ARCHIVE-LOG line is not a JSON object",
                "locators": [f"ARCHIVE-LOG.jsonl:{index}"],
            }]
        base_seq = prev["seq"] if prev else 0
        base_head = prev["event_sha256"] if prev else None
        errors = archive_contract.validate_archive_log_event(
            event, prev=prev,
            expected_base={"seq": base_seq, "event_sha256": base_head})
        if errors:
            for err in errors:
                if err.get("locator"):
                    err["locator"] = f"line:{index}/{err['locator']}"
                err.setdefault("locators", []).append(f"line:{index}")
            return events, None, errors
        events.append(event)
        prev = event
    head = None
    if head_path.exists():
        if head_path.is_symlink():
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "ARCHIVE-HEAD is a symlink",
                "locators": ["PhysGo/archived/.physgo-archive-head.json"],
            }]
        try:
            head = json.loads(head_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": f"ARCHIVE-HEAD invalid: {exc}",
                "locators": ["PhysGo/archived/.physgo-archive-head.json"],
            }]
        if (not isinstance(head, Mapping)
                or head.get("schema_version") != 1
                or not _is_int(head.get("seq"))
                or not isinstance(head.get("event_sha256"), str)):
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "ARCHIVE-HEAD schema invalid",
                "locators": ["PhysGo/archived/.physgo-archive-head.json"],
            }]
        last = events[-1] if events else None
        if (last is None or head.get("seq") != last["seq"]
                or head.get("event_sha256") != last["event_sha256"]):
            return events, None, [{
                "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
                "error": "ARCHIVE-HEAD does not match last committed event",
                "locators": ["PhysGo/archived/.physgo-archive-head.json"],
            }]
    elif events:
        return events, None, [{
            "error_code": archive_contract.E_ARCHIVE_HEAD_MISMATCH,
            "error": "ARCHIVE-HEAD missing for nonempty ARCHIVE-LOG",
            "locators": ["PhysGo/archived/.physgo-archive-head.json"],
        }]
    return events, head, []


def _build_manifest_core(package: str, package_type: str, reason: str,
                         items: list[dict], *, phase: Any = None,
                         phase_index: Any = None,
                         verification_status: str = "verified",
                         unverifiable_reason: str | None = None,
                         unaccepted_archive: bool = False) -> dict:
    try:
        from . import __version__ as version
    except Exception:  # noqa: BLE001
        version = "1.1.0"
    return {
        "schema_version": 1,
        "package": package,
        "package_type": package_type,
        "created_at": _now_iso(),
        "tool": {"name": "physgo", "version": str(version)},
        "reason": reason,
        "phase": phase,
        "phase_index": phase_index,
        "verification_status": verification_status,
        "unverifiable_reason": unverifiable_reason,
        "available_verification_snapshots": [],
        "unaccepted_archive": bool(unaccepted_archive),
        "items": [dict(item) for item in items],
        "state": "committed",
    }


def _load_plan_argument(root: Path, plan: Any) -> tuple[dict | None, dict | None]:
    if isinstance(plan, Mapping):
        return dict(plan), None
    if isinstance(plan, (str, Path)):
        path = Path(plan)
        if not path.is_absolute():
            path = root / path
        try:
            obj = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return None, _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                f"cannot load plan file: {exc}", [str(plan)])
        if not isinstance(obj, dict):
            return None, _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "plan file must contain a JSON object", [str(plan)])
        return obj, None
    return None, _err_result(
        archive_contract.E_ARCHIVE_PLAN_INVALID,
        "plan must be an object or plan file path")


def _validate_plan_approval(plan: dict, approval: Any) -> tuple[dict | None, dict | None]:
    errs = archive_contract.validate_approval(approval)
    if errs:
        return None, _errors_result(
            errs, archive_contract.E_ARCHIVE_APPROVAL_MISSING)
    assert isinstance(approval, Mapping)
    if approval.get("plan_sha256") != plan.get("plan_sha256"):
        return None, _err_result(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval plan_sha256 does not match plan",
            ["approval/plan_sha256"])
    return {
        "plan_sha256": approval["plan_sha256"],
        "quote": approval["quote"],
        "approved_at": approval["approved_at"],
    }, None


def _event_items_summary(items: list[dict]) -> list[dict]:
    return [{
        "id": item["id"],
        "role": item["role"],
        "original_path": item["original_path"],
        "archive_path": item["archive_path"],
        "sha256": item["sha256"],
        "size": item["size"],
    } for item in items]


def _prune_empty_dirs(path: Path) -> None:
    if path.is_symlink() or not path.is_dir():
        return
    try:
        with os.scandir(path) as iterator:
            children = list(iterator)
    except OSError:
        return
    for child in children:
        if not child.is_symlink() and child.is_dir(follow_symlinks=False):
            _prune_empty_dirs(Path(child.path))
    try:
        with os.scandir(path) as iterator:
            empty = next(iterator, None) is None
        if empty:
            os.rmdir(path)
    except (OSError, StopIteration):
        pass


def apply_records_plan(root: str | Path, plan: Any, approval: Any) -> dict:
    """Apply an approved records move/snapshot plan under project lock."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    plan_obj, plan_err = _load_plan_argument(root_path, plan)
    if plan_err is not None:
        return plan_err
    assert plan_obj is not None
    if plan_obj.get("plan_type") == "records_restore":
        return restore_records(root_path, plan_obj, approval)
    envelope_errors = archive_contract.validate_plan_envelope(plan_obj)
    if envelope_errors:
        return _errors_result(
            envelope_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    plan_type = plan_obj.get("plan_type")
    if plan_type not in ("records_move", "records_snapshot"):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "apply_records_plan requires records_move|records_snapshot plan")
    expected_mode = "move" if plan_type == "records_move" else "snapshot"
    if plan_obj.get("mode", expected_mode) != expected_mode:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "plan mode does not match plan_type")
    approval_obj, approval_err = _validate_plan_approval(plan_obj, approval)
    if approval_err is not None:
        return approval_err
    assert approval_obj is not None
    target_package = plan_obj["target_package"]
    archived = root_path / "PhysGo" / "archived"
    if archived.is_symlink():
        return _err_result(
            archive_contract.E_ARCHIVE_SYMLINK,
            "PhysGo/archived is a symlink", [target_package])
    if os.path.lexists(archived / target_package):
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
            "target records package already exists", [target_package])
    if expected_mode == "move":
        proof_info = plan_obj.get("tracked_proof") or {}
        if not proof_info.get("ok"):
            return _err_result(
                archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                "records --move plan lacks valid tracked proof",
                list(proof_info.get("tracked_overlap") or [target_package]))
    items = plan_obj["items"]
    try:
        with tx_lock.project_lock(root_path):
            pending = _assert_no_pending_wal(root_path)
            if pending is not None:
                return pending
            if _base_snapshot(root_path) != plan_obj.get("base"):
                return _err_result(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "base state changed since records plan was created",
                    [target_package])
            if os.path.lexists(archived / target_package):
                return _err_result(
                    archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
                    "target records package already exists", [target_package])
            for item in items:
                rel = item["original_path"]
                protected = archive_contract.is_protected_path(
                    root_path, rel, mode="records")
                if not protected.get("ok"):
                    return _err_result(
                        protected.get("error_code")
                        or archive_contract.E_ARCHIVE_PATH_ESCAPE,
                        protected.get("error") or "invalid records source path",
                        [rel])
                if protected.get("protected"):
                    return _err_result(
                        archive_contract.E_ARCHIVE_PROTECTED_PATH,
                        f"protected records path rejected: "
                        f"{protected.get('reason')}", [rel])
                check = archive_contract.check_source_path(root_path, rel)
                if not check.get("ok"):
                    return _err_result(
                        check.get("error_code")
                        or archive_contract.E_ARCHIVE_NOT_ELIGIBLE,
                        check.get("error") or "records source path rejected",
                        list(check.get("locators") or [rel]))
                if check.get("kind") != "file":
                    return _err_result(
                        archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
                        "records plan item must be a regular file", [rel])
                src = root_path / rel
                if src.is_symlink():
                    return _err_result(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "source became a symlink since plan", [rel])
                if not src.is_file():
                    return _err_result(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "source missing since plan", [rel])
                if archive_contract.sha256_file(src) != item["sha256"]:
                    return _err_result(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "source content changed since plan", [rel])
                st = os.lstat(src)
                if int(st.st_size) != int(item["size"]):
                    return _err_result(
                        archive_contract.E_ARCHIVE_PLAN_STALE,
                        "source size changed since plan", [rel])
            from . import archive_tx
            log_state = archive_tx.verify_log_chain(root_path)
            if not log_state.get("ok") or log_state.get("torn_tail"):
                first = (log_state.get("errors") or [{}])[0]
                return _err_result(
                    log_state.get("error_code")
                    or archive_contract.E_ARCHIVE_LOG_CHAIN,
                    first.get("error") or "ARCHIVE-LOG invalid",
                    first.get("locators") or [])
            log_events = log_state.get("events") or []
            base_log_seq = len(log_events)
            base_log_head = (
                log_events[-1]["event_sha256"] if log_events else None)
            core = _build_manifest_core(
                target_package, "records", plan_obj.get("reason") or "",
                items)
            active_expected = {"schema_version": 1, "items": []}
            envelope = {
                "manifest_core": core,
                "active_expected": active_expected,
                "approval": approval_obj,
            }
            env_errors = archive_contract.validate_manifest_envelope(envelope)
            if env_errors:
                return _errors_result(
                    env_errors,
                    archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
            manifest_bytes = archive_contract.canonical_json(envelope)
            core_sha = archive_contract.sha256_canonical(core)
            file_sha = archive_contract.sha256_bytes(manifest_bytes)
            ae_sha = archive_contract.sha256_canonical(active_expected)
            event_fields = {
                "seq": base_log_seq + 1,
                "prev_event_sha256": base_log_head,
                "event_sha256": None,
                "ts": _now_iso(),
                "event_type": "records_apply",
                "tx_kind": "records_apply",
                "tx_id": f"records-{expected_mode}-{plan_obj['plan_sha256'][:12]}",
                "plan_sha256": plan_obj["plan_sha256"],
                "approval": dict(approval_obj),
                "package": target_package,
                "package_type": "records",
                "manifest_core_sha256": core_sha,
                "manifest_file_sha256": file_sha,
                "active_expected_sha256": ae_sha,
                "base_log_seq": base_log_seq,
                "base_log_head_sha256": base_log_head,
                "phase": None,
                "verification_status": core["verification_status"],
                "unaccepted_archive": False,
                "items_summary": _event_items_summary(items),
                "original_paths": sorted(
                    {item["original_path"] for item in items}),
                "state": "committed",
            }
            event_fields["event_sha256"] = archive_contract.compute_event_sha256(
                event_fields)
            staging_dir: Path | None = None
            archived.mkdir(parents=True, exist_ok=True)
            tx = None
            try:
                tx = archive_tx.begin_transaction(
                    root_path, plan_obj, "records", "records_apply",
                    target_package, approval=approval_obj,
                    expected_event=event_fields, target_bytes=[])
                staging_dir = Path(tempfile.mkdtemp(
                    prefix=".staging-", dir=str(archived)))
                for item in items:
                    _copy_stream_verify(
                        root_path / item["original_path"],
                        staging_dir / item["archive_path"],
                        item["sha256"], item["size"],
                        mode=item["mode"], mtime_ns=item["mtime_ns"],
                    )
                _atomic_write_bytes(
                    staging_dir / "MANIFEST.json", manifest_bytes, 0o644)
                _fsync_dir(staging_dir)
                archive_tx.atomic_publish_package(
                    tx, staging_dir.relative_to(root_path).as_posix())
                staging_dir = None
                # R5: read back published records package/MANIFEST/item bytes
                # before log commit, finalize, or source deletion.
                env_v, raw_v, read_v_errs = _read_package_manifest(
                    root_path, target_package)
                if read_v_errs or env_v is None or raw_v != manifest_bytes:
                    first = (read_v_errs or [{}])[0]
                    raise _ArchiveOpError(
                        first.get("error_code")
                        or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                        first.get("error")
                        or "published records MANIFEST readback mismatch",
                        list(first.get("locators") or [target_package]))
                pkg_verified = _verify_manifest_package(
                    root_path, target_package, "records", deep=True,
                    require_commit_event=False)
                if not pkg_verified.get("ok"):
                    first = (pkg_verified.get("errors") or [{}])[0]
                    raise _ArchiveOpError(
                        first.get("error_code")
                        or pkg_verified.get("error_code")
                        or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                        first.get("error")
                        or pkg_verified.get("error")
                        or "published records package verification failed",
                        list(first.get("locators")
                             or pkg_verified.get("locators") or [target_package]))
                event = archive_tx.append_log_event(tx)
                anchor = archive_tx.update_head_anchor(tx)
                source_deleted: list[str] = []
                if expected_mode == "move":
                    cleanup = archive_tx.cleanup_committed_records_sources(
                        root_path, crash_hook=False, wal_doc=tx.wal_document())
                    source_deleted = list(cleanup.get("deleted") or [])
                    if cleanup.get("errors"):
                        first_err = cleanup["errors"][0]
                        retained = sorted(
                            item["original_path"] for item in items
                            if os.path.lexists(root_path / item["original_path"]))
                        res_err = _err_result(
                            first_err.get("error_code")
                            or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                            first_err.get("error")
                            or "committed records source cleanup failed",
                            list(first_err.get("locators") or []))
                        res_err.update({
                            "mode": expected_mode,
                            "package": target_package,
                            "source_deleted": source_deleted,
                            "source_skipped": retained,
                            "source_retained": True,
                            "cleanup_errors": cleanup["errors"],
                            "wal_retained": tx is not None and tx.wal_path.exists(),
                        })
                        if tx is not None:
                            tx.close()
                        tx = None
                        return res_err
                    if plan_obj.get("dir_mode"):
                        for pkg in plan_obj.get("packages") or []:
                            _prune_empty_dirs(root_path / pkg)
                archive_tx.finalize_transaction(tx)
                tx = None
            except archive_tx.ArchiveCrashInjected:
                if tx is not None:
                    tx.close()
                raise
            except (archive_tx.ArchiveTxError, _ArchiveOpError, OSError) as exc:
                if staging_dir is not None:
                    _remove_tree(staging_dir)
                if tx is not None and tx.active and not tx.committed:
                    try:
                        archive_tx.rollback_from_wal(
                            root_path, tx.wal_document(), remove_wal=True, tx=tx)
                    except Exception:  # noqa: BLE001
                        pass
                    tx.close()
                elif tx is not None:
                    tx.close()
                wal_retained = bool(
                    tx is not None and tx.wal_path.exists())
                if isinstance(exc, archive_tx.ArchiveTxError):
                    return _err_result(
                        exc.error_code, exc.message, exc.locators,
                        wal_retained=wal_retained)
                if isinstance(exc, _ArchiveOpError):
                    return _err_result(
                        exc.error_code, exc.message, exc.locators,
                        wal_retained=wal_retained)
                return _err_result(
                    archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                    f"records apply IO error: {exc}", [target_package],
                    wal_retained=wal_retained)
            source_deleted = locals().get("source_deleted", [])
            source_skipped: list[str] = []
            return {
                "ok": True,
                "plan_type": plan_type,
                "plan_sha256": plan_obj["plan_sha256"],
                "mode": expected_mode,
                "package": target_package,
                "target_package": target_package,
                "approval": approval_obj,
                "manifest_core_sha256": core_sha,
                "manifest_file_sha256": file_sha,
                "active_expected_sha256": ae_sha,
                "seq": event["seq"],
                "event_sha256": event["event_sha256"],
                "event_type": event["event_type"],
                "event": event,
                "anchor": anchor,
                "items": len(items),
                "source_deleted": source_deleted,
                "source_skipped": source_skipped,
                "source_retained": expected_mode == "snapshot",
            }
    except tx_lock.TxLockTimeout as exc:
        return _err_result(
            archive_contract.E_WAL_PENDING, str(exc), [target_package])
    except ValueError as exc:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, str(exc))


def _read_package_manifest(root: Path, package: str) -> tuple[dict | None, bytes | None, list[dict]]:
    package_dir = root / "PhysGo" / "archived" / package
    if package_dir.is_symlink():
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "package directory is a symlink",
            "locators": [package],
        }]
    if not package_dir.is_dir():
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "package directory not found",
            "locators": [package],
        }]
    manifest_path = package_dir / "MANIFEST.json"
    try:
        st = os.lstat(manifest_path)
    except OSError:
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": "MANIFEST.json missing",
            "locators": [f"{package}/MANIFEST.json"],
        }]
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_SYMLINK,
            "error": "MANIFEST.json is not a regular file",
            "locators": [f"{package}/MANIFEST.json"],
        }]
    try:
        raw = manifest_path.read_bytes()
        envelope = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return None, None, [{
            "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "error": f"MANIFEST.json unreadable/invalid: {exc}",
            "locators": [f"{package}/MANIFEST.json"],
        }]
    return envelope, raw, []


def _package_relative_lstat(package_dir: Path, rel: str) -> os.stat_result:
    current = package_dir
    for part in rel.split("/"):
        current = current / part
        st = os.lstat(current)
        if stat.S_ISLNK(st.st_mode):
            raise _ArchiveOpError(
                archive_contract.E_ARCHIVE_SYMLINK,
                "symlink component inside package rejected",
                [rel])
    return os.lstat(current)


def _active_expected_domain_errors(root: Path, expected_type: str,
                                   envelope: Mapping[str, Any], *,
                                   base_summary: str | None = None) -> list[dict]:
    """Validate base active_expected path/domain/protection and sha binding."""
    errors: list[dict] = []
    core = envelope.get("manifest_core") or {}
    ae = envelope.get("active_expected") or {}
    items = ae.get("items") if isinstance(ae, Mapping) else []
    if not isinstance(items, list):
        return errors
    mode = expected_type if expected_type in ("history", "phase") else "records"
    history_paths = (
        "PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md")
    history_roles = (
        "history_pointer", "history_index_marker", "state_file",
        "state_md", "project_context_domain")
    phase_obj = core.get("phase") if isinstance(core.get("phase"), Mapping) else {}
    phase_dir = phase_obj.get("dir_name") or ""
    active_by_path: dict[str, Mapping] = {}
    for it in core.get("items") or []:
        if isinstance(it, Mapping) and it.get("role") == "active":
            active_by_path[str(it.get("original_path"))] = it
    for index, item in enumerate(items):
        if not isinstance(item, Mapping):
            continue
        path = item.get("path")
        role = item.get("role")
        kind = item.get("kind")
        loc = f"active_expected/items/{index}"
        protected = archive_contract.is_protected_path(
            root, path, mode=mode)
        phase_meta_paths = {
            f"PhysGo/phases/{phase_dir}/.physgo-phase.json",
            f"PhysGo/phases/{phase_dir}/.physgo-status.json",
        } if phase_dir else set()
        protected_ok = (
            expected_type == "phase"
            and isinstance(path, str)
            and path in phase_meta_paths)
        if protected.get("protected") and not protected_ok:
            errors.append({
                "error_code": protected.get("error_code")
                or archive_contract.E_ARCHIVE_PROTECTED_PATH,
                "error": "active_expected target path is protected or "
                         "outside allowed root",
                "locators": [str(path)],
            })
            continue
        if expected_type == "history":
            if path not in history_paths or role not in history_roles:
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
                    "error": "history active_expected target outside shared "
                             "allowed domain (state.json/STATE.md/CONTEXT.md)",
                    "locators": [str(path)],
                })
            if role == "history_index_marker":
                if base_summary is not None and \
                        item.get("summary_sha256") != base_summary:
                    errors.append({
                        "error_code":
                            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "history_index_marker summary must equal "
                                 "deterministic base summary",
                        "locators": [f"{loc}/summary_sha256"],
                    })
        elif expected_type == "phase":
            allowed_phase = (
                f"PhysGo/phases/{phase_dir}/" if phase_dir else None)
            if not ((allowed_phase and str(path).startswith(allowed_phase))
                    or path in history_paths):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_PROTECTED_PATH,
                    "error": "phase active_expected target outside phase/"
                             "shared controlled target domain",
                    "locators": [str(path)],
                })
        if kind == "derived_view" and item.get("sha256") is not None:
            active_item = active_by_path.get(str(path))
            if not isinstance(active_item, Mapping):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "derived_view target sha256 has no immutable "
                             "MANIFEST active target bytes",
                    "locators": [f"{loc}/sha256"],
                })
            elif active_item.get("sha256") != item.get("sha256"):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "derived_view target sha256 does not match "
                             "immutable MANIFEST active item bytes",
                    "locators": [f"{loc}/sha256"],
                })
    return errors


def _verify_manifest_package(root: Path, package: str,
                             expected_type: str, deep: bool = False,
                             require_commit_event: bool = True) -> dict:
    envelope, raw, read_errors = _read_package_manifest(root, package)
    if read_errors:
        return _errors_result(read_errors, archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                              package=package, package_type=expected_type)
    assert envelope is not None and raw is not None
    env_errors = archive_contract.validate_manifest_envelope(envelope)
    if env_errors:
        return _errors_result(env_errors, archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                              package=package, package_type=expected_type)
    core = envelope["manifest_core"]
    if core.get("package_type") != expected_type:
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            f"package_type mismatch: expected {expected_type}",
            [package], package=package, package_type=core.get("package_type"))
    if core.get("package") != package:
        return _err_result(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "manifest package path mismatch", [package],
            package=package, package_type=expected_type)
    if expected_type == "records" and core.get("verification_status") != "verified":
        return _err_result(
            archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
            "records package verification_status must be verified",
            ["manifest_core/verification_status"],
            package=package, package_type=expected_type)
    package_dir = root / "PhysGo" / "archived" / package
    items = core["items"]
    errors: list[dict] = []
    for index, item in enumerate(items):
        archive_rel = item["archive_path"]
        try:
            st = _package_relative_lstat(package_dir, archive_rel)
        except FileNotFoundError:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "manifest item file missing",
                "locators": [archive_rel],
            })
            continue
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot stat manifest item: {exc}",
                "locators": [archive_rel],
            })
            continue
        except _ArchiveOpError as exc:
            errors.append({
                "error_code": exc.error_code,
                "error": exc.message,
                "locators": exc.locators or [archive_rel],
            })
            continue
        if not stat.S_ISREG(st.st_mode):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "manifest item is not a regular file",
                "locators": [archive_rel],
            })
            continue
        if int(st.st_size) != int(item["size"]):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "manifest item size mismatch",
                "locators": [archive_rel],
            })
            continue
        try:
            sha = archive_contract.sha256_file(package_dir / archive_rel)
        except OSError as exc:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": f"cannot hash manifest item: {exc}",
                "locators": [archive_rel],
            })
            continue
        if sha != item["sha256"]:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "manifest item sha256 mismatch",
                "locators": [archive_rel],
            })
    deep_actual_paths: list[str] = []
    if deep:
        expected_paths = {"MANIFEST.json"} | {
            item["archive_path"] for item in items}
        for dirpath, dirnames, filenames in os.walk(package_dir, followlinks=False):
            base = Path(dirpath)
            for dirname in dirnames:
                child = base / dirname
                if child.is_symlink():
                    errors.append({
                        "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                        "error": "symlink directory inside package",
                        "locators": [child.relative_to(package_dir).as_posix()],
                    })
            for filename in filenames:
                child = base / filename
                rel = child.relative_to(package_dir).as_posix()
                deep_actual_paths.append(rel)
                if child.is_symlink():
                    errors.append({
                        "error_code": archive_contract.E_ARCHIVE_SYMLINK,
                        "error": "symlink file inside package",
                        "locators": [rel],
                    })
        del expected_paths
    if errors:
        return _errors_result(errors, errors[0]["error_code"],
                              package=package, package_type=expected_type)
    manifest_core_sha = archive_contract.sha256_canonical(core)
    manifest_file_sha = archive_contract.sha256_bytes(raw)
    active_expected_sha = archive_contract.sha256_canonical(
        envelope["active_expected"])
    if not require_commit_event:
        if deep:
            expected_paths = {"MANIFEST.json"} | {
                item["archive_path"] for item in items}
            for extra in sorted(set(deep_actual_paths) - expected_paths):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES,
                    "error": "unlisted file inside package",
                    "locators": [extra],
                })
        if errors:
            return _errors_result(errors, errors[0]["error_code"],
                                  package=package, package_type=expected_type)
        return {
            "ok": True,
            "package": package,
            "package_type": expected_type,
            "manifest_core_sha256": manifest_core_sha,
            "manifest_file_sha256": manifest_file_sha,
            "active_expected_sha256": active_expected_sha,
            "errors": [],
        }
    events, _head, log_errors = _read_log_events(root)
    if log_errors:
        return _errors_result(log_errors, log_errors[0]["error_code"],
                              package=package, package_type=expected_type)
    family = archive_contract.EVENT_FAMILIES[expected_type]
    package_events = [
        event for event in events if event.get("package") == package]
    foreign = [
        event for event in package_events if event.get("event_type") not in family]
    if foreign:
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "cross-family/package event found in ARCHIVE-LOG",
            [package])
    if not package_events:
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "package has no family commit event in ARCHIVE-LOG",
            [package])
    apply_type = {
        "records": "records_apply",
        "history": "history_apply",
        "phase": "archive_apply",
    }.get(expected_type, "archive_apply")
    if package_events[0].get("event_type") != apply_type:
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "first package event must be the family apply event",
            [package])
    lifecycle = "committed"
    for index, event in enumerate(package_events):
        event_type = event.get("event_type")
        if index > 0 and event_type == apply_type:
            return _err_result(
                archive_contract.E_ARCHIVE_EVENT_FAMILY,
                "duplicate apply event for package", [package])
        if lifecycle == "restored":
            return _err_result(
                archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
                "event appended after restored terminal package", [package])
        if event_type.endswith("_restore"):
            lifecycle = "restored"
        elif event_type.endswith("_resummarize"):
            lifecycle = "resummarized"
        elif event_type.endswith("_apply"):
            lifecycle = "committed"
        if event.get("manifest_core_sha256") != manifest_core_sha:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "event manifest_core_sha256 mismatch",
                "locators": [f"seq:{event.get('seq')}"],
            })
        if event.get("manifest_file_sha256") != manifest_file_sha:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "event manifest_file_sha256 mismatch",
                "locators": [f"seq:{event.get('seq')}"],
            })
        if event.get("active_expected_sha256") not in (
                active_expected_sha,) and not (
                event_type.endswith("_resummarize")
                and isinstance(event.get("resummarize_overlay"), Mapping)
                and event.get("active_expected_sha256")
                == archive_contract.sha256_canonical(
                    event["resummarize_overlay"].get("active_expected", {}))):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "event active_expected_sha256 mismatch",
                "locators": [f"seq:{event.get('seq')}"],
            })
        if event.get("verification_status") != core.get("verification_status"):
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "event verification_status mismatch",
                "locators": [f"seq:{event.get('seq')}"],
            })
    from . import archive_render as _ar
    effective_ae, latest_overlay = _ar.effective_active_expected(
        envelope, package_events)
    resum_events = [
        e for e in package_events
        if e.get("event_type") in ("archive_resummarize",
                                   "history_resummarize")]
    base_items = list((envelope.get("active_expected") or {}).get("items") or [])
    base_summary: str | None = None
    if expected_type == "history":
        base_summary = archive_contract.sha256_canonical({
            "history_package": package,
            "manifest_core_sha256": manifest_core_sha,
        })
    errors.extend(_active_expected_domain_errors(
        root, expected_type, envelope, base_summary=base_summary))
    allowed_snapshot_rels: set[str] = set()
    if resum_events:
        first_resum = resum_events[0]
        first_overlay = first_resum.get("resummarize_overlay") or {}
        if expected_type == "phase":
            summary_item = next((
                it for it in base_items
                if isinstance(it, Mapping)
                and it.get("role") == "phase_summary"), None)
            if not isinstance(summary_item, Mapping) or not \
                    archive_contract._is_hex64(summary_item.get("summary_sha256")):
                errors.append({
                    "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                    "error": "phase resummarize requires base active_expected "
                             "phase_summary marker summary_sha256",
                    "locators": ["active_expected"],
                })
            else:
                base_summary = summary_item.get("summary_sha256")
        else:
            if base_summary is None:
                base_summary = archive_contract.sha256_canonical({
                    "history_package": package,
                    "manifest_core_sha256": manifest_core_sha,
                })
        if base_summary is not None and \
                first_overlay.get("old_summary_sha256") != base_summary:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "first resummarize old_summary_sha256 must equal base "
                         "active no-ring summary_sha256",
                "locators": [f"seq:{first_resum.get('seq')}"],
            })
        overlay_base = {
            "package": package,
            "package_type": expected_type,
            "event_seq": max(0, int(first_resum.get("seq") or 1) - 1),
            "summary_sha256": (base_summary if base_summary is not None
                               else first_overlay.get("old_summary_sha256")),
            "overlay_sha256": None,
        }
        overlay_errors = _ar.validate_overlay_chain(
            overlay_base, resum_events,
            base_active_expected=envelope.get("active_expected"),
            root=root)
        errors.extend(overlay_errors)
    from . import archive_tx as _atx_verify
    snap_errors, allowed_snapshot_rels, _snap_bytes = \
        _atx_verify.validate_resummarize_snapshots(
            root, package, envelope, package_events,
            base_summary=base_summary)
    errors.extend(snap_errors)
    if deep:
        expected_paths = {"MANIFEST.json"} | {
            item["archive_path"] for item in items} | allowed_snapshot_rels
        extra = sorted(set(deep_actual_paths) - expected_paths)
        for rel in extra:
            errors.append({
                "error_code": archive_contract.E_ARCHIVE_EXTRA_FILES,
                "error": "unlisted file inside package",
                "locators": [rel],
            })
    if lifecycle != "restored":
        ae_errors = _ar.validate_active_expected_against_actual(
            root, effective_ae,
            overlay=None, lifecycle=lifecycle)
        errors.extend(ae_errors)
        if expected_type == "phase":
            phase = core.get("phase") or {}
            dir_name = phase.get("dir_name") or f"{phase.get('number')}-phase"
            for rel, kind in (
                    (f"PhysGo/phases/{dir_name}/.physgo-phase.json", "meta"),
                    (f"PhysGo/phases/{dir_name}/.physgo-status.json", "status")):
                target_path = root / rel
                if not target_path.is_file() or target_path.is_symlink():
                    continue
                try:
                    obj = json.loads(target_path.read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    errors.append({
                        "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": f"phase {kind} unreadable: {exc}",
                        "locators": [rel],
                    })
                    continue
                if not isinstance(obj, Mapping):
                    continue
                ref = (obj.get("archive_ref") if kind == "meta"
                       else (obj.get("archive") or {}).get("ref")
                       if isinstance(obj.get("archive"), Mapping)
                       else obj.get("archive_ref"))
                if kind == "meta" and obj.get("archived") is True and not isinstance(ref, Mapping):
                    errors.append({
                        "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                        "error": "archived phase meta missing archive_ref",
                        "locators": [rel],
                    })
                if isinstance(ref, Mapping):
                    ref_errors = archive_contract.validate_archive_ref(ref)
                    if ref_errors:
                        errors.extend(ref_errors)
                    elif (ref.get("package") != package
                          or ref.get("package_type") != "phase"
                          or ref.get("manifest_sha256") != manifest_core_sha):
                        errors.append({
                            "error_code": archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                            "error": "phase archive_ref pointer does not bind "
                                     "this package/manifest_core_sha256",
                            "locators": [rel],
                        })
    if errors:
        return _errors_result(errors, errors[0]["error_code"],
                              package=package, package_type=expected_type)
    return {
        "ok": True,
        "package": package,
        "package_type": expected_type,
        "lifecycle": lifecycle,
        "verification_status": core["verification_status"],
        "unaccepted_archive": core["unaccepted_archive"],
        "manifest_core_sha256": manifest_core_sha,
        "manifest_file_sha256": manifest_file_sha,
        "active_expected_sha256": active_expected_sha,
        "approval": dict(envelope["approval"]),
        "items": len(items),
        "items_verified": len(items),
        "events": [{
            "seq": event["seq"],
            "event_type": event["event_type"],
            "state": event["state"],
            "event_sha256": event["event_sha256"],
        } for event in package_events],
        "deep": bool(deep),
        "errors": [],
    }


def verify_records(root: str | Path, package: Any,
                   deep: bool = False) -> dict:
    """Verify a records package (manifest/items/approval/family log)."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    norm, err = _normalize_package_name(root_path, package)
    if err is not None:
        return err
    assert norm is not None
    if not norm.startswith("records/"):
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "verify_records requires a records/ package", [norm])
    return _verify_manifest_package(root_path, norm, "records", deep=deep)


def history_verify_package(root: str | Path, package: Any,
                           deep: bool = False) -> dict:
    """Verify a history package using only history_* family events."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    norm, err = _normalize_package_name(root_path, package)
    if err is not None:
        return err
    assert norm is not None
    if not norm.startswith("history/"):
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "history_verify_package requires a history/ package", [norm])
    return _verify_manifest_package(root_path, norm, "history", deep=deep)


def history_restore(root: str | Path, plan: Any, approval: Any = None) -> dict:
    """Execute history restore via the single archive WAL executor."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if isinstance(plan, Mapping) and plan.get("package_type") not in (
            None, "history"):
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "history_restore requires a history plan")
    from . import archive_tx
    return archive_tx.apply_history_transaction(root_path, plan, approval)


def history_resummarize(root: str | Path, plan: Any,
                        approval: Any = None) -> dict:
    """Execute history resummarize via the single archive WAL executor."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if isinstance(plan, Mapping) and plan.get("package_type") not in (
            None, "history"):
        return _err_result(
            archive_contract.E_ARCHIVE_EVENT_FAMILY,
            "history_resummarize requires a history plan")
    from . import archive_tx
    return archive_tx.apply_history_transaction(root_path, plan, approval)


def verify_package(root: str | Path, package: Any,
                   deep: bool = False) -> dict:
    """Branch package verification by manifest package_type (records/history)."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    norm, err = _normalize_package_name(root_path, package)
    if err is not None:
        return err
    assert norm is not None
    envelope, _raw, read_errors = _read_package_manifest(root_path, norm)
    if read_errors:
        return _errors_result(
            read_errors, archive_contract.E_ARCHIVE_PACKAGE_CORRUPT, package=norm)
    assert envelope is not None
    core = envelope.get("manifest_core") if isinstance(envelope, Mapping) else None
    package_type = core.get("package_type") if isinstance(core, Mapping) else None
    if package_type == "records":
        return verify_records(root_path, norm, deep=deep)
    if package_type == "history":
        return history_verify_package(root_path, norm, deep=deep)
    if package_type == "phase":
        return _verify_manifest_package(root_path, norm, "phase", deep=deep)
    return _err_result(
        archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
        f"verify_package does not handle package_type={package_type!r}", [norm])


def restore_records_plan(root: str | Path, packages: Any, *,
                         reason: str, merge: bool = False) -> dict:
    """Build a records restore plan (read-only; conflicts fail closed)."""
    if merge:
        return _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            "records restore does not support --merge")
    if not isinstance(reason, str) or not reason.strip():
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "records restore plan requires nonempty --reason")
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    normalized, err = _normalize_source_paths(root_path, packages)
    if err is not None:
        return err
    assert normalized is not None
    for pkg in normalized:
        if not pkg.startswith("records/"):
            return _err_result(
                archive_contract.E_ARCHIVE_EVENT_FAMILY,
                "restore_records_plan requires records/ packages", [pkg])
    normalized = sorted(normalized)
    restore_sources: list[dict] = []
    target_status: dict[str, str] = {}
    conflicts: list[str] = []
    seen_paths: set[str] = set()
    for pkg in normalized:
        verified = _verify_manifest_package(root_path, pkg, "records")
        if not verified.get("ok"):
            return verified
        envelope, raw, _read_errors = _read_package_manifest(root_path, pkg)
        assert envelope is not None and raw is not None
        for item in envelope["manifest_core"]["items"]:
            orig = item["original_path"]
            if orig in seen_paths:
                return _err_result(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "duplicate original_path across restore packages", [orig])
            seen_paths.add(orig)
            target = root_path / orig
            if os.path.lexists(target):
                try:
                    st = os.lstat(target)
                except OSError:
                    conflicts.append(orig)
                    continue
                if (not stat.S_ISREG(st.st_mode)
                        or int(st.st_size) != int(item["size"])
                        or archive_contract.sha256_file(target) != item["sha256"]):
                    conflicts.append(orig)
                else:
                    target_status[orig] = "same"
            else:
                target_status[orig] = "missing"
            restore_sources.append({
                "package": pkg,
                "original_path": orig,
                "archive_path": item["archive_path"],
                "sha256": item["sha256"],
                "size": item["size"],
                "mode": item["mode"],
                "mtime_ns": item["mtime_ns"],
            })
    if conflicts:
        return _err_result(
            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
            "target paths conflict with archived records bytes",
            sorted(conflicts))
    restore_sources.sort(key=lambda entry: ("record", entry["original_path"]))
    plan_items = []
    for index, entry in enumerate(restore_sources, start=1):
        plan_items.append({
            "id": archive_contract.make_item_id(index),
            "role": "record",
            "kind": "file",
            "original_path": entry["original_path"],
            "archive_path": f"files/{entry['original_path']}",
            "sha256": entry["sha256"],
            "size": entry["size"],
            "mode": entry["mode"],
            "mtime_ns": entry["mtime_ns"],
        })
    now = _now_iso()
    staging_seed = archive_contract.sha256_canonical({
        "packages": normalized,
        "restore_sources": restore_sources,
        "reason": reason,
        "created_at": now,
    })
    plan = {
        "ok": True,
        "schema_version": 1,
        "plan_type": "records_restore",
        "package_type": "records",
        "tx_kind": "records_restore",
        "mode": "restore",
        "reason": reason,
        "packages": normalized,
        "merge": False,
        "created_at": now,
        "base": _base_snapshot(root_path),
        "preflight": {
            "ok": True,
            "mode": "restore",
            "merge": False,
            "packages": normalized,
            "targets": target_status,
            "conflicts": [],
            "idempotent": all(status == "same" for status in target_status.values()),
        },
        "target_package": normalized[0],
        "restore_sources": restore_sources,
        "items": plan_items,
        "target_bytes": [{
            "path": entry["original_path"],
            "sha256": entry["sha256"],
            "size": entry["size"],
        } for entry in restore_sources],
        "summary_plan": {
            "mode": "restore",
            "reason": reason,
            "packages": normalized,
            "item_count": len(restore_sources),
        },
        "staging_ref": f".staging-{staging_seed[:16]}",
    }
    plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
    envelope_errors = archive_contract.validate_plan_envelope(plan)
    if envelope_errors:
        return _errors_result(
            envelope_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    return plan


def _package_lifecycle_from_events(events: list[dict], package: str) -> str | None:
    latest = None
    for event in events:
        if event.get("package") == package:
            latest = event.get("state")
    return latest


def restore_records(root: str | Path, plan: Any, approval: Any) -> dict:
    """Apply an approved records restore plan (idempotent/conflict fail-closed)."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    plan_obj, plan_err = _load_plan_argument(root_path, plan)
    if plan_err is not None:
        return plan_err
    assert plan_obj is not None
    envelope_errors = archive_contract.validate_plan_envelope(plan_obj)
    if envelope_errors:
        return _errors_result(
            envelope_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    if plan_obj.get("plan_type") != "records_restore":
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "restore_records requires records_restore plan")
    approval_obj, approval_err = _validate_plan_approval(plan_obj, approval)
    if approval_err is not None:
        return approval_err
    assert approval_obj is not None
    packages = list(plan_obj.get("packages") or [])
    if not packages:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "records restore plan has no packages")
    restore_sources = list(plan_obj.get("restore_sources") or [])
    if not restore_sources:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "records restore plan has no restore_sources")
    try:
        with tx_lock.project_lock(root_path):
            pending = _assert_no_pending_wal(root_path)
            if pending is not None:
                return pending
            manifests: dict[str, dict] = {}
            lifecycles: dict[str, str] = {}
            events, _head, log_errors = _read_log_events(root_path)
            if log_errors:
                return _errors_result(log_errors, log_errors[0]["error_code"])
            for pkg in packages:
                verified = _verify_manifest_package(root_path, pkg, "records")
                if not verified.get("ok"):
                    return verified
                envelope, raw, read_errors = _read_package_manifest(root_path, pkg)
                if read_errors or envelope is None or raw is None:
                    return _errors_result(
                        read_errors, archive_contract.E_ARCHIVE_PACKAGE_CORRUPT)
                manifests[pkg] = {
                    "envelope": envelope,
                    "raw": raw,
                    "manifest_core_sha256": archive_contract.sha256_canonical(
                        envelope["manifest_core"]),
                    "manifest_file_sha256": archive_contract.sha256_bytes(raw),
                    "active_expected_sha256": archive_contract.sha256_canonical(
                        envelope["active_expected"]),
                }
                lifecycle = _package_lifecycle_from_events(events, pkg)
                if lifecycle is None:
                    return _err_result(
                        archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                        "package missing lifecycle event", [pkg])
                lifecycles[pkg] = lifecycle
            expected_sources: list[dict] = []
            seen_expected: set[str] = set()
            for pkg in sorted(packages):
                envelope = manifests[pkg]["envelope"]
                for item in envelope["manifest_core"]["items"]:
                    orig = item["original_path"]
                    if orig in seen_expected:
                        return _err_result(
                            archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                            "duplicate original_path across restore packages",
                            [orig])
                    seen_expected.add(orig)
                    expected_sources.append({
                        "package": pkg,
                        "original_path": orig,
                        "archive_path": item["archive_path"],
                        "sha256": item["sha256"],
                        "size": item["size"],
                        "mode": item["mode"],
                        "mtime_ns": item["mtime_ns"],
                    })
            source_keys = (
                "package", "original_path", "archive_path",
                "sha256", "size", "mode", "mtime_ns")
            plan_source_rows = []
            for entry in restore_sources:
                if not isinstance(entry, Mapping):
                    return _err_result(
                        archive_contract.E_ARCHIVE_PLAN_INVALID,
                        "records restore_sources entry invalid")
                plan_source_rows.append({key: entry.get(key)
                                         for key in source_keys})
            expected_sig = sorted(
                expected_sources,
                key=lambda row: (str(row.get("package")),
                                 str(row.get("original_path"))))
            plan_sig = sorted(
                plan_source_rows,
                key=lambda row: (str(row.get("package")),
                                 str(row.get("original_path"))))
            if plan_sig != expected_sig:
                return _err_result(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "records restore preflight restore_sources do not match "
                    "package manifests",
                    [str(entry.get("original_path"))
                     for entry in plan_source_rows][:5])
            conflicts: list[str] = []
            to_write: list[dict] = []
            already_same: list[str] = []
            for entry in restore_sources:
                target = root_path / entry["original_path"]
                pkg = entry["package"]
                if os.path.lexists(target):
                    try:
                        st = os.lstat(target)
                    except OSError:
                        conflicts.append(entry["original_path"])
                        continue
                    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                        conflicts.append(entry["original_path"])
                        continue
                    if int(st.st_size) != int(entry["size"]) or archive_contract.sha256_file(
                            target) != entry["sha256"]:
                        conflicts.append(entry["original_path"])
                        continue
                    if lifecycles.get(pkg) == "restored":
                        already_same.append(entry["original_path"])
                    else:
                        already_same.append(entry["original_path"])
                else:
                    if lifecycles.get(pkg) == "restored":
                        conflicts.append(entry["original_path"])
                    else:
                        to_write.append(entry)
            if conflicts:
                return _err_result(
                    archive_contract.E_ARCHIVE_RESTORE_CONFLICT,
                    "restore targets changed or conflict with archived bytes",
                    sorted(set(conflicts)))
            pending_packages = [
                pkg for pkg in packages if lifecycles.get(pkg) != "restored"]
            if not pending_packages and not to_write:
                return {
                    "ok": True,
                    "noop": True,
                    "plan_sha256": plan_obj["plan_sha256"],
                    "plan_type": "records_restore",
                    "packages": packages,
                    "restored": [],
                    "skipped": sorted(already_same),
                    "events": [],
                }
            if _base_snapshot(root_path) != plan_obj.get("base"):
                return _err_result(
                    archive_contract.E_ARCHIVE_PLAN_STALE,
                    "base state changed since restore plan was created",
                    [str(plan_obj.get("target_package"))])
            from . import archive_tx
            appended_events: list[dict] = []
            for pkg in pending_packages:
                meta = manifests[pkg]
                envelope = meta["envelope"]
                core = envelope["manifest_core"]
                items = core["items"]
                log_state = archive_tx.verify_log_chain(root_path)
                if not log_state.get("ok") or log_state.get("torn_tail"):
                    first = (log_state.get("errors") or [{}])[0]
                    return _err_result(
                        log_state.get("error_code")
                        or archive_contract.E_ARCHIVE_LOG_CHAIN,
                        first.get("error") or "ARCHIVE-LOG invalid",
                        first.get("locators") or [])
                log_events = log_state.get("events") or []
                base_log_seq = len(log_events)
                base_log_head = (
                    log_events[-1]["event_sha256"] if log_events else None)
                event_fields = {
                    "seq": base_log_seq + 1,
                    "prev_event_sha256": base_log_head,
                    "event_sha256": None,
                    "ts": _now_iso(),
                    "event_type": "records_restore",
                    "tx_kind": "records_restore",
                    "tx_id": f"records-restore-{plan_obj['plan_sha256'][:12]}-{pkg}",
                    "plan_sha256": plan_obj["plan_sha256"],
                    "approval": dict(approval_obj),
                    "package": pkg,
                    "package_type": "records",
                    "manifest_core_sha256": meta["manifest_core_sha256"],
                    "manifest_file_sha256": meta["manifest_file_sha256"],
                    "active_expected_sha256": meta["active_expected_sha256"],
                    "base_log_seq": base_log_seq,
                    "base_log_head_sha256": base_log_head,
                    "phase": None,
                    "verification_status": core["verification_status"],
                    "unaccepted_archive": False,
                    "items_summary": _event_items_summary(items),
                    "original_paths": sorted(
                        {item["original_path"] for item in items}),
                    "state": "restored",
                }
                event_fields["event_sha256"] = archive_contract.compute_event_sha256(
                    event_fields)
                pkg_writes = [entry for entry in to_write
                              if entry["package"] == pkg]
                tx = None
                try:
                    tx = archive_tx.begin_transaction(
                        root_path, plan_obj, "records", "records_restore",
                        pkg, approval=approval_obj,
                        expected_event=event_fields, target_bytes=[])
                    if pkg_writes:
                        specs = []
                        for entry in pkg_writes:
                            src_rel = (
                                f"PhysGo/archived/{pkg}/{entry['archive_path']}")
                            specs.append({
                                "path": entry["original_path"],
                                "source_path": src_rel,
                                "sha256": entry["sha256"],
                                "mode": entry.get("mode"),
                                "mtime_ns": entry.get("mtime_ns"),
                            })
                        archive_tx.stage_target_bytes(tx, specs)
                        archive_tx.write_active_target_bytes(tx)
                    event = archive_tx.append_log_event(tx)
                    anchor = archive_tx.update_head_anchor(tx)
                    archive_tx.finalize_transaction(tx)
                    tx = None
                except archive_tx.ArchiveCrashInjected:
                    if tx is not None:
                        tx.close()
                    raise
                except archive_tx.ArchiveTxError as exc:
                    if tx is not None and tx.active and not tx.committed:
                        try:
                            archive_tx.rollback_from_wal(
                                root_path, tx.wal_document(),
                                remove_wal=True, tx=tx)
                        except Exception:  # noqa: BLE001
                            pass
                    if tx is not None:
                        tx.close()
                    return _err_result(exc.error_code, exc.message, exc.locators)
                appended_events.append({
                    "package": pkg,
                    "seq": event["seq"],
                    "event_sha256": event["event_sha256"],
                    "event_type": event["event_type"],
                    "anchor": anchor,
                })
            return {
                "ok": True,
                "noop": False,
                "plan_sha256": plan_obj["plan_sha256"],
                "plan_type": "records_restore",
                "packages": packages,
                "restored": [entry["original_path"] for entry in to_write],
                "skipped": sorted(already_same),
                "events": appended_events,
            }
    except tx_lock.TxLockTimeout as exc:
        return _err_result(archive_contract.E_WAL_PENDING, str(exc))
    except ValueError as exc:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, str(exc))


def _package_metadata(root: Path, package: str) -> dict:
    envelope, raw, read_errors = _read_package_manifest(root, package)
    entry: dict = {
        "package": package,
        "package_type": package.split("/", 1)[0] if "/" in package else None,
        "manifest_ok": False,
        "errors": [],
    }
    if read_errors:
        entry["errors"] = read_errors
        entry["error_code"] = read_errors[0].get("error_code")
        return entry
    assert envelope is not None and raw is not None
    env_errors = archive_contract.validate_manifest_envelope(envelope)
    if env_errors:
        entry["errors"] = env_errors
        entry["error_code"] = env_errors[0].get("error_code")
        return entry
    core = envelope["manifest_core"]
    entry.update({
        "manifest_ok": True,
        "package_type": core["package_type"],
        "created_at": core["created_at"],
        "reason": core["reason"],
        "verification_status": core["verification_status"],
        "unaccepted_archive": core["unaccepted_archive"],
        "item_count": len(core["items"]),
        "manifest_core_sha256": archive_contract.sha256_canonical(core),
        "manifest_file_sha256": archive_contract.sha256_bytes(raw),
        "state": core["state"],
        "approval": dict(envelope["approval"]),
        "phase": core.get("phase"),
    })
    events, _head, log_errors = _read_log_events(root)
    if log_errors:
        entry["log_ok"] = False
        entry["log_errors"] = log_errors
        entry["lifecycle"] = core["state"]
    else:
        entry["log_ok"] = True
        package_events = [
            event for event in events if event.get("package") == package]
        entry["lifecycle"] = (
            package_events[-1].get("state") if package_events else core["state"])
    return entry


def list_archive(root: str | Path, package_type: str | None = None) -> dict:
    """Read-only metadata listing (no recursion into legacy; no writes/locks)."""
    if package_type not in (None, "phase", "records", "history"):
        return _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            f"unsupported package_type: {package_type!r}")
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    scanned = classify_archive_root_entries(root_path)
    if not scanned.get("ok"):
        return _err_result(
            scanned.get("error_code") or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            scanned.get("error") or "cannot scan archive root",
            scanned.get("locators") or [])
    archived = root_path / "PhysGo" / "archived"
    entries: list[dict] = []
    for top in scanned.get("entries", []):
        kind = top.get("kind")
        if kind in ("legacy_unmanaged", "old_plan_package", "removed"):
            if package_type is None:
                entry = dict(top)
                entry["kind"] = kind
                entry["lifecycle"] = None
                entries.append(entry)
            continue
        if kind not in ("new_records", "new_phase", "new_history"):
            continue
        namespace = {
            "new_records": ("records", "records"),
            "new_phase": ("phases", "phase"),
            "new_history": ("history", "history"),
        }[kind]
        ns_dir_name, ns_type = namespace
        if package_type is not None and ns_type != package_type:
            continue
        ns_dir = archived / ns_dir_name
        if not ns_dir.is_dir() or ns_dir.is_symlink():
            continue
        try:
            with os.scandir(ns_dir) as iterator:
                children = sorted(list(iterator), key=lambda e: e.name)
        except OSError:
            continue
        for child in children:
            if child.is_symlink():
                continue
            rel = f"{ns_dir_name}/{child.name}"
            classified = archive_contract.classify_archived_path(root_path, rel)
            if not classified.get("ok") or not classified.get("is_package"):
                if package_type is None and classified.get("kind") in (
                        "legacy_unmanaged", "old_plan_package", "removed"):
                    entries.append(classified)
                continue
            if classified.get("kind") != kind:
                continue
            meta = _package_metadata(root_path, rel)
            meta["kind"] = kind
            meta["read_only"] = False
            meta["legacy"] = False
            entries.append(meta)
    entries.sort(key=lambda entry: (entry.get("package_type") or "",
                                    entry.get("package") or entry.get("path") or ""))
    counts: dict[str, int] = {}
    for entry in entries:
        key = entry.get("package_type") or entry.get("kind") or "unknown"
        counts[key] = counts.get(key, 0) + 1
    return {
        "ok": True,
        "package_type": package_type,
        "entries": entries,
        "count": len(entries),
        "counts": counts,
        "truncated": bool(scanned.get("truncated")),
        "scan_cap": scanned.get("scan_cap"),
    }


def show_package(root: str | Path, pkg_or_plan: Any) -> dict:
    """Read-only show metadata for a package, legacy entry, or plan object."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    plan_obj: dict | None = None
    target = pkg_or_plan
    if isinstance(pkg_or_plan, Mapping):
        plan_obj = dict(pkg_or_plan)
    elif isinstance(pkg_or_plan, (str, Path)):
        raw = str(pkg_or_plan)
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = root_path / candidate
        if candidate.is_file() and not candidate.is_symlink():
            try:
                loaded = json.loads(candidate.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                loaded = None
            if isinstance(loaded, dict) and (
                    "plan_sha256" in loaded or "plan_type" in loaded):
                plan_obj = loaded
        if plan_obj is None:
            target = raw
    else:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "show_package requires package path, plan dict, or plan file")
    if plan_obj is not None:
        plan_target = plan_obj.get("target_package")
        if not isinstance(plan_target, str):
            return _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "plan target_package missing")
        package_dir = root_path / "PhysGo" / "archived" / plan_target
        plan_meta = {
            "kind": "plan",
            "plan_type": plan_obj.get("plan_type"),
            "package_type": plan_obj.get("package_type"),
            "target_package": plan_target,
            "plan_sha256": plan_obj.get("plan_sha256"),
            "reason": plan_obj.get("reason"),
            "mode": plan_obj.get("mode"),
            "item_count": len(plan_obj.get("items") or []),
            "preflight": plan_obj.get("preflight"),
        }
        if not package_dir.is_dir() or package_dir.is_symlink():
            return {"ok": True, "exists": False, **plan_meta}
        shown = show_package(root_path, plan_target)
        if shown.get("ok"):
            shown = dict(shown)
            shown["plan"] = plan_meta
            shown["plan_sha256"] = plan_obj.get("plan_sha256")
            return shown
        return shown
    if not isinstance(target, str):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "package path must be string")
    raw_target = target
    if raw_target.startswith("PhysGo/archived/") or raw_target.startswith("archived/"):
        classified = archive_contract.classify_archived_path(root_path, raw_target)
        norm = (classified.get("package") or classified.get("path")
                or raw_target)
    elif "/" not in raw_target and not (root_path / "PhysGo" / "archived" / raw_target).exists():
        norm, norm_err = _normalize_package_name(root_path, raw_target)
        if norm_err is not None:
            return norm_err
        assert norm is not None
        classified = archive_contract.classify_archived_path(root_path, norm)
    else:
        norm, norm_err = _normalize_package_name(root_path, raw_target)
        if norm_err is not None:
            return norm_err
        assert norm is not None
        classified = archive_contract.classify_archived_path(root_path, norm)
    if not classified.get("ok"):
        return _err_result(
            classified.get("error_code") or archive_contract.E_ARCHIVE_PATH_ESCAPE,
            classified.get("error") or "invalid package path",
            classified.get("locators") or [raw_target])
    if classified.get("kind") in ("legacy_unmanaged", "old_plan_package",
                                  "removed", "hidden", "archive_log"):
        return {
            "ok": True,
            "kind": classified["kind"],
            **classified,
        }
    if not classified.get("is_package"):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "show_package requires a package path (not namespace root)",
            [classified.get("path") or raw_target])
    package = classified["package"]
    if not (root_path / "PhysGo" / "archived" / package).is_dir():
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "package not found", [package])
    meta = _package_metadata(root_path, package)
    envelope, raw, read_errors = _read_package_manifest(root_path, package)
    result = {
        "ok": True,
        "kind": classified["kind"],
        **meta,
    }
    if envelope is not None and raw is not None and not read_errors:
        result.update({
            "manifest_core": envelope.get("manifest_core"),
            "active_expected": envelope.get("active_expected"),
            "approval": envelope.get("approval"),
            "items": envelope.get("manifest_core", {}).get("items", []),
        })
        events, _head, _log_errors = _read_log_events(root_path)
        result["events"] = [event for event in events
                            if event.get("package") == package]
    return result


# W4c shared history contract re-exports / provider hook (see archive_tx.py)
def validate_history_plan_envelope(plan: Any, provider: Any = None, *,
                                   root: Any = None) -> list[dict]:
    return archive_contract.validate_history_plan_envelope(
        plan, provider, root=root)


HistoryPlanProvider = archive_contract.HistoryPlanProvider
HISTORY_PLAN_OP_MAP = archive_contract.HISTORY_PLAN_OP_MAP


def history_plan_type_for_op(op: Any) -> str | None:
    return archive_contract.history_plan_type_for_op(op)


# ---------------------------------------------------------------------------
# W5: unified archive CLI entry helpers
# ---------------------------------------------------------------------------


def _phase_bundle_from_root(root: Path, *, phase: str, plans: Any,
                            unaccepted_archive: bool, package: str,
                            reason: str, archived_at: str,
                            approval_summary: Any = None) -> dict:
    collected = archive_render.collect_phase_sources(
        root, phase, plans=plans,
        unaccepted_archive=unaccepted_archive)
    if not collected.get("ok"):
        return collected
    collected = copy.deepcopy(collected)
    collected["archived_at"] = archived_at
    # State-entry level manifest metadata (N15/design §2.4) recorded before
    # manifest_core hashing so archive_ref/marker bind the complete items.
    state_entry_data: dict[str, bytes] = {}
    state_path = root / "PhysGo" / "state.json"
    selected_state = None
    if state_path.is_file() and not state_path.is_symlink():
        try:
            state_obj = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return {
                "ok": False,
                "error_code": archive_contract.E_ARCHIVE_PLAN_INVALID,
                "error": f"state.json unreadable: {exc}",
                "message": f"state.json unreadable: {exc}",
                "locators": ["PhysGo/state.json"],
            }
        selected_state = archive_render.select_state_entries(state_obj, phase)
        if not selected_state.get("ok"):
            return {
                "ok": False,
                "error_code": selected_state.get("error_code")
                or archive_contract.E_ARCHIVE_PLAN_INVALID,
                "error": selected_state.get("error") or "state selection failed",
                "message": selected_state.get("error") or "state selection failed",
                "locators": list(selected_state.get("locators") or []),
                "errors": selected_state.get("errors") or [],
            }
    virtual_items: list[dict] = []
    if selected_state is not None:
        state_mtime_ns = int(os.lstat(state_path).st_mtime_ns)
        for list_name in ("decisions", "intermediate_results"):
            for sel in selected_state["selected"].get(list_name, []):
                entry = sel["entry"]
                entry_bytes = archive_contract.canonical_json(entry)
                entry_sha = hashlib.sha256(entry_bytes).hexdigest()
                entry_id = sel["entry_id"]
                safe_eid = re.sub(r"[^A-Za-z0-9._-]+", "-", entry_id) or entry_sha[:12]
                filename_id = entry_id if safe_eid == entry_id else entry_sha[:12]
                archive_rel = (
                    f"files/entries/{list_name}/{sel['original_index']}"
                    f"-{filename_id}.json")
                state_entry_data[archive_rel] = entry_bytes
                virtual_items.append({
                    "role": "history_entry", "kind": "file",
                    "original_path": (
                        f"PhysGo/state.json#/{list_name}/"
                        f"{sel['original_index']}"),
                    "archive_path": archive_rel,
                    "sha256": entry_sha, "size": len(entry_bytes),
                    "mode": 0o644, "mtime_ns": state_mtime_ns,
                    "original_entry_index": int(sel["original_index"]),
                    "original_entry_sha256": entry_sha,
                    "entry_id": entry_id,
                })
    if virtual_items:
        all_items = list(collected["items"]) + virtual_items
        all_items.sort(key=lambda item: (item["role"], item["archive_path"]))
        for index, item in enumerate(all_items, start=1):
            item["id"] = archive_contract.make_item_id(index)
        collected["items"] = all_items
    try:
        core = archive_render.build_phase_manifest_core(
            collected, package=package, reason=reason, created_at=archived_at)
    except ValueError as exc:
        return {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_PLAN_INVALID,
            "error": str(exc), "message": str(exc), "locators": [],
        }
    items = core["items"]
    status_sha = None
    for item in items:
        if item.get("original_path") == (
                f"{collected['phase_dir']}/.physgo-status.json"):
            status_sha = item.get("sha256")
            break
    active_bytes: dict[str, bytes] = {}
    for rel in ("PhysGo/state.json", "PhysGo/STATE.md", "PhysGo/CONTEXT.md"):
        p = root / rel
        if p.is_file() and not p.is_symlink():
            active_bytes[rel] = p.read_bytes()
    raw_paths = sorted({
        item["original_path"] for item in items
        if item.get("role") == "phase"
        and item["original_path"].startswith(
            f"{collected['phase_dir']}/work/discussions/")})
    originals = {
        "phase": collected["phase"],
        "phase_dir_name": collected["phase_dir_name"],
        "meta": collected.get("meta") or {},
        "status": collected.get("status") or {},
        "status_sha256": status_sha,
        "texts": collected.get("original_texts") or {},
        "discussion_text": (collected.get("original_texts") or {}).get(
            f"{collected['phase']}-DISCUSSION.md"),
        "raw_paths": raw_paths,
        "active_bytes": active_bytes,
        "items": items,
    }
    try:
        bundle = archive_render.build_phase_apply_bundle(
            originals, package=package, core=core,
            approval_summary=approval_summary)
    except ValueError as exc:
        return {
            "ok": False,
            "error_code": archive_contract.E_ARCHIVE_PLAN_INVALID,
            "error": str(exc), "message": str(exc), "locators": [],
        }
    return {
        "ok": True,
        "collected": collected,
        "core": core,
        "bundle": bundle,
        "items": items,
        "state_entry_data": state_entry_data,
    }


def _phase_target_bytes_meta(bundle: Mapping[str, Any]) -> list[dict]:
    meta = []
    for rel in sorted((bundle.get("targets") or {}).keys()):
        t = bundle["targets"][rel]
        entry = {
            "path": rel,
            "sha256": t["sha256"],
            "size": t["size"],
            "mode": t.get("mode"),
        }
        if t.get("mtime_ns") is not None:
            entry["mtime_ns"] = t["mtime_ns"]
        meta.append(entry)
    return meta


def apply_phase_apply_plan(root: str | Path, plan: Mapping[str, Any],
                           approval: Any) -> dict:
    """Execute a phase archive_apply plan under the unified archive WAL."""
    from . import archive_tx
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if not isinstance(plan, Mapping):
        return _err_result(archive_contract.E_ARCHIVE_PLAN_INVALID,
                           "plan must be object")
    plan_errors = archive_contract.validate_plan_envelope(plan)
    if plan_errors:
        return _errors_result(plan_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    if plan.get("plan_type") != "archive_apply" or \
            plan.get("package_type") != "phase" or \
            plan.get("tx_kind") != "archive_apply":
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "phase apply requires archive_apply phase plan")
    approval_errors = archive_contract.validate_approval(approval)
    if approval_errors:
        return _errors_result(
            approval_errors,
            approval_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_APPROVAL_MISSING)
    if approval.get("plan_sha256") != plan.get("plan_sha256"):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval plan_sha256 does not match plan")
    package = plan.get("target_package")
    preflight = plan.get("preflight") if isinstance(
        plan.get("preflight"), Mapping) else {}
    phase = preflight.get("phase") or plan.get("phase")
    if not isinstance(phase, str) or not phase:
        return _err_result(archive_contract.E_ARCHIVE_PLAN_INVALID,
                           "plan phase required")
    if archive_tx.phase_is_archived(root_path, phase):
        return _err_result(
            archive_contract.E_PHASE_ARCHIVED,
            f"phase {phase} is already archived", [phase])
    if (root_path / "PhysGo" / "archived" / package).exists():
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
            "target phase package already exists", [package])
    log_state = archive_tx.verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return _err_result(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    events = log_state.get("events") or []
    base_now = {
        "log_seq": len(events),
        "log_head_sha256": events[-1]["event_sha256"] if events else None,
    }
    plan_base = plan.get("base") or {}
    if plan_base and (
            plan_base.get("log_seq") != base_now["log_seq"]
            or plan_base.get("log_head_sha256")
            != base_now["log_head_sha256"]):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "ARCHIVE-LOG head changed since plan", [package])
    archived_at = preflight.get("archived_at") or plan.get("created_at")
    rebuilt = _phase_bundle_from_root(
        root_path, phase=phase, plans=preflight.get("plans"),
        unaccepted_archive=bool(preflight.get("unaccepted_archive")),
        package=package, reason=plan.get("reason") or "phase archive",
        archived_at=archived_at)
    if not rebuilt.get("ok"):
        return rebuilt
    core = rebuilt["core"]
    bundle = rebuilt["bundle"]
    items = core["items"]
    planned_core = preflight.get("manifest_core")
    if planned_core is not None and \
            archive_contract.sha256_canonical(core) != \
            archive_contract.sha256_canonical(planned_core):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "phase sources changed since plan (manifest_core differs)",
            [phase])
    if archive_contract.sha256_canonical(bundle["active_expected"]) != \
            archive_contract.sha256_canonical(
                preflight.get("active_expected") or {}):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "phase active targets changed since plan", [phase])
    planned_files = {
        entry.get("path"): entry.get("sha256")
        for entry in (plan.get("target_bytes") or [])
        if isinstance(entry, Mapping)}
    actual_files = {t["path"]: t["sha256"]
                    for t in bundle["targets"].values()}
    if planned_files != actual_files:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "phase target_bytes changed since plan", [phase])
    phase_dir_actual = rebuilt["collected"]["phase_dir"]
    actual_delete = sorted({
        item["original_path"] for item in items
        if item.get("role") == "phase"
        and (item["original_path"].startswith(phase_dir_actual + "/docs/")
             or item["original_path"].startswith(phase_dir_actual + "/work/"))})
    planned_delete = list(preflight.get("delete_sources") or [])
    if actual_delete != planned_delete:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "phase delete-source list changed since plan", [phase])
    proof_obj = plan.get("tracked_proof")
    proof_digest = None
    if actual_delete:
        if not isinstance(proof_obj, Mapping):
            return _err_result(
                archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                "phase apply deletes docs/work sources but plan has no "
                "tracked proof", actual_delete)
        proof_info = inspect_tracked_proof(
            root_path, actual_delete, proof_obj)
        if not proof_info.get("ok"):
            return _err_result(
                archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                "phase tracked proof rejected at apply: "
                f"{proof_info.get('reason')}",
                list(proof_info.get("tracked_overlap") or actual_delete),
                tracked_proof=proof_info)
        proof_digest = proof_info.get("digest")
        if preflight.get("tracked_proof_digest") and \
                proof_digest != preflight.get("tracked_proof_digest"):
            return _err_result(
                archive_contract.E_ARCHIVE_PLAN_STALE,
                "tracked proof digest changed since plan", actual_delete)
    approval_obj = {
        "plan_sha256": approval["plan_sha256"],
        "quote": approval["quote"],
        "approved_at": approval["approved_at"],
    }
    envelope = {
        "manifest_core": core,
        "active_expected": bundle["active_expected"],
        "approval": approval_obj,
    }
    env_errors = archive_contract.validate_manifest_envelope(envelope)
    if env_errors:
        return _errors_result(
            env_errors, env_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
    manifest_bytes = archive_contract.canonical_json(envelope)
    core_sha = archive_contract.sha256_canonical(core)
    file_sha = hashlib.sha256(manifest_bytes).hexdigest()
    ae_sha = archive_contract.sha256_canonical(bundle["active_expected"])
    event_fields = {
        "event_type": "archive_apply",
        "tx_kind": "archive_apply",
        "package": package,
        "package_type": "phase",
        "phase": phase,
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
        "active_expected_sha256": ae_sha,
        "verification_status": core["verification_status"],
        "unaccepted_archive": bool(core["unaccepted_archive"]),
        "items_summary": _event_items_summary(items),
        "original_paths": sorted({
            item["original_path"] for item in items}),
        "state": "committed",
    }
    tx = None
    source_move_list = [{
        "path": item["original_path"],
        "sha256": item["sha256"],
        "size": item["size"],
    } for item in items
        if item.get("role") == "phase"
        and item["original_path"] in set(actual_delete)]
    try:
        tx = archive_tx.begin_transaction(
            root_path, plan, "phase", "archive_apply", package,
            approval=approval_obj, expected_event=event_fields,
            source_move_list=source_move_list)
        story = [{
            "path": t["path"], "data": t["data"],
            "mode": t.get("mode"), "mtime_ns": t.get("mtime_ns"),
        } for t in bundle["targets"].values()]
        archive_tx.stage_target_bytes(tx, story)
        # Build immutable package staging after WAL pending fsync.
        staging = tx.staging_dir / "package"
        if staging.exists():
            archive_tx._remove_tree(staging)
        staging.mkdir(parents=True, exist_ok=True)
        for item in items:
            dst = staging / item["archive_path"]
            if item.get("role") == "history_entry":
                data = rebuilt.get("state_entry_data", {}).get(
                    item["archive_path"])
                if not isinstance(data, (bytes, bytearray)):
                    raise archive_tx.ArchiveTxError(
                        archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                        "state entry archive bytes missing",
                        [item["archive_path"]])
                if hashlib.sha256(bytes(data)).hexdigest() != item["sha256"]:
                    raise archive_tx.ArchiveTxError(
                        archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                        "state entry archive sha256 mismatch",
                        [item["archive_path"]])
                archive_tx._atomic_write_bytes(
                    dst, bytes(data), int(item.get("mode") or 0o644))
                continue
            src = root_path / item["original_path"]
            archive_tx.copy_stream_verify(
                src, dst, expected_sha256=item["sha256"],
                expected_size=item["size"], mode=item.get("mode"),
                mtime_ns=item.get("mtime_ns"))
        archive_tx._atomic_write_bytes(
            staging / "MANIFEST.json", manifest_bytes, 0o644)
        archive_tx.atomic_publish_package(tx, staging)
        archive_tx.write_active_target_bytes(tx)
        event = archive_tx.append_log_event(tx)
        anchor = archive_tx.update_head_anchor(tx)
    except archive_tx.ArchiveCrashInjected:
        raise
    except archive_tx.ArchiveTxError as exc:
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    archive_tx.rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _err_result(
            exc.error_code, exc.message, exc.locators,
            wal_retained=wal_retained)
    except Exception as exc:  # noqa: BLE001
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    archive_tx.rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            f"phase apply failed: {type(exc).__name__}: {exc}",
            wal_retained=wal_retained)
    # Commit point passed: clean heavy phase docs/work originals (never
    # before active readback/event/anchor commit) after re-verifying hashes.
    # The WAL stays pending until cleanup finishes so recover can replay the
    # source-remove window half-way through deletion.
    cleanup_errors: list[dict] = []
    try:
        cleanup = archive_tx.cleanup_committed_sources(
            root_path, source_move_list, crash_hook=True)
        deleted = cleanup["deleted"]
        cleanup_errors = list(cleanup["errors"])
        if cleanup_errors:
            # Committed apply cleanup is incomplete (source changed/unsafe):
            # keep the pending WAL for recover/audit, never silently finalize.
            try:
                tx.close()
            finally:
                tx = None
            first = cleanup_errors[0]
            return {
                "ok": False,
                "error_code": first.get("error_code")
                or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH,
                "error": "phase apply committed but source cleanup incomplete; "
                         "WAL retained for recover/audit",
                "message": "phase apply committed but source cleanup incomplete; "
                           "WAL retained for recover/audit",
                "detail": first.get("error") or "",
                "locators": list(first.get("locators") or []),
                "errors": cleanup_errors,
                "cleanup_pending": True,
                "cleanup_errors": cleanup_errors,
                "wal_retained": True,
                "plan_sha256": plan["plan_sha256"],
                "plan_type": "archive_apply",
                "package": package,
                "lifecycle": "committed",
                "phase": phase,
                "events": [{
                    "package": package, "seq": event["seq"],
                    "event_sha256": event["event_sha256"],
                    "event_type": event["event_type"], "anchor": anchor,
                }],
                "written": sorted(actual_files),
                "deleted_sources": deleted,
                "verification_status": core["verification_status"],
                "unaccepted_archive": bool(core["unaccepted_archive"]),
                "manifest_core_sha256": core_sha,
                "manifest_file_sha256": file_sha,
            }
        try:
            archive_tx.finalize_transaction(tx)
            tx = None
        except archive_tx.ArchiveTxError as exc:
            cleanup_errors.append({
                "error_code": exc.error_code,
                "error": exc.message,
                "locators": list(exc.locators),
            })
            wal_still_present = bool(
                tx is not None and tx.wal_path.exists())
            if tx is not None:
                tx.close()
                tx = None
            first = cleanup_errors[0]
            return {
                "ok": False,
                "error_code": first.get("error_code")
                or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                "error": "phase apply committed but cleanup finalize failed; "
                         "WAL may remain pending for recover/audit",
                "errors": cleanup_errors,
                "cleanup_pending": True,
                "cleanup_errors": cleanup_errors,
                "wal_retained": wal_still_present,
                "plan_sha256": plan["plan_sha256"],
                "plan_type": "archive_apply",
                "package": package,
                "lifecycle": "committed",
                "phase": phase,
                "events": [{
                    "package": package, "seq": event["seq"],
                    "event_sha256": event["event_sha256"],
                    "event_type": event["event_type"], "anchor": anchor,
                }],
                "written": sorted(actual_files),
                "deleted_sources": deleted,
                "verification_status": core["verification_status"],
                "unaccepted_archive": bool(core["unaccepted_archive"]),
                "manifest_core_sha256": core_sha,
                "manifest_file_sha256": file_sha,
            }
    except archive_tx.ArchiveCrashInjected:
        raise
    return {
        "ok": True,
        "plan_sha256": plan["plan_sha256"],
        "plan_type": "archive_apply",
        "package": package,
        "lifecycle": "committed",
        "phase": phase,
        "events": [{
            "package": package, "seq": event["seq"],
            "event_sha256": event["event_sha256"],
            "event_type": event["event_type"], "anchor": anchor,
        }],
        "written": sorted(actual_files),
        "deleted_sources": deleted,
        "cleanup_errors": cleanup_errors,
        "verification_status": core["verification_status"],
        "unaccepted_archive": bool(core["unaccepted_archive"]),
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
    }


def _phase_resummarize_target(root: Path, package: str, envelope: dict,
                             phase: str, dir_name: str, reason: str,
                             previous_summary_sha256: str) -> dict:
    from . import archive_render
    core = envelope["manifest_core"]
    ref = archive_render.phase_archive_ref(core, package)
    pkg_dir = root / "PhysGo" / "archived" / package
    summary_rel = f"files/phase/{dir_name}/{phase}-SUMMARY.md"
    summary_path = pkg_dir / summary_rel
    original_text = (summary_path.read_text(encoding="utf-8")
                     if summary_path.is_file() else f"# Phase {phase} Summary\n")
    plan_ids = list((core.get("phase_index") or {}).get("declared_plans") or [])
    stub = archive_render.render_resummarized_summary_stub(
        original_text, package=package,
        manifest_sha256=ref["manifest_sha256"],
        archived_at=ref["archived_at"],
        verification_status=core["verification_status"],
        plan_ids=plan_ids, phase_number=phase, reason=reason,
        previous_summary_sha256=previous_summary_sha256)
    rel = f"PhysGo/phases/{dir_name}/{phase}-SUMMARY.md"
    return {
        "rel": rel,
        "data": stub["content"].encode("utf-8"),
        "marker": stub["marker"],
        "summary_sha256": stub["summary_sha256"],
        "sha256": hashlib.sha256(stub["content"].encode("utf-8")).hexdigest(),
        "stub": stub,
    }


def apply_phase_resummarize_plan(root: str | Path, plan: Mapping[str, Any],
                                 approval: Any) -> dict:
    """Execute phase archive_resummarize (new approval/overlay, no MANIFEST write)."""
    from . import archive_tx
    from . import archive_render
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if not isinstance(plan, Mapping):
        return _err_result(archive_contract.E_ARCHIVE_PLAN_INVALID,
                           "plan must be object")
    plan_errors = archive_contract.validate_plan_envelope(plan)
    if plan_errors:
        return _errors_result(plan_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    if plan.get("plan_type") != "archive_resummarize" or \
            plan.get("package_type") != "phase" or \
            plan.get("tx_kind") != "archive_resummarize":
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "phase resummarize requires archive_resummarize phase plan")
    approval_errors = archive_contract.validate_approval(approval)
    if approval_errors:
        return _errors_result(
            approval_errors,
            approval_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_APPROVAL_MISSING)
    if approval.get("plan_sha256") != plan.get("plan_sha256"):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_HASH_MISMATCH,
            "approval plan_sha256 does not match plan")
    package = plan.get("target_package")
    preflight = plan.get("preflight") if isinstance(
        plan.get("preflight"), Mapping) else {}
    phase = preflight.get("phase") or plan.get("phase")
    verified = verify_package(root_path, package)
    if not verified.get("ok"):
        return _err_result(
            verified.get("error_code") or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            verified.get("error") or "package verify failed", [package])
    if verified.get("lifecycle") == "restored":
        return _err_result(
            archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
            "restored package is terminal; re-archive a new package", [package])
    envelope, raw, read_errors = _read_package_manifest(root_path, package)
    if read_errors or envelope is None or raw is None:
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            "MANIFEST unreadable", [package])
    core = envelope["manifest_core"]
    dir_name = core["phase"]["dir_name"]
    log_state = archive_tx.verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return _err_result(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    events = log_state.get("events") or []
    plan_base = plan.get("base") or {}
    if plan_base.get("log_seq") != len(events) or \
            plan_base.get("log_head_sha256") != (
                events[-1]["event_sha256"] if events else None):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "ARCHIVE-LOG head changed since resummarize plan", [package])
    pkg_events = [e for e in events if e.get("package") == package]
    previous_resum = [e for e in pkg_events
                      if e.get("event_type") == "archive_resummarize"]
    old_summary = preflight.get("old_summary_sha256")
    base_ae_apply, _overs = archive_render.effective_active_expected(
        envelope, pkg_events)
    summary_ae_item = next((
        item for item in base_ae_apply.get("items") or []
        if isinstance(item, Mapping)
        and item.get("role") == "phase_summary"), None)
    active_summary_path = (
        root_path / "PhysGo" / "phases" / dir_name
        / f"{phase}-SUMMARY.md")
    active_marker_summary = None
    if active_summary_path.is_file() and not active_summary_path.is_symlink():
        parsed_marker = archive_contract.parse_marker(
            active_summary_path.read_bytes())
        if parsed_marker.get("ok"):
            active_marker_summary = (parsed_marker.get("marker") or {}).get(
                "summary_sha256")
    if previous_resum:
        expected_old = previous_resum[-1].get("summary_sha256")
        parent_seq = previous_resum[-1].get("seq")
        parent_overlay_sha = archive_contract.sha256_canonical(
            previous_resum[-1].get("resummarize_overlay") or {})
    else:
        expected_old = (summary_ae_item.get("summary_sha256")
                        if isinstance(summary_ae_item, Mapping) else None)
        if not archive_contract._is_hex64(expected_old):
            expected_old = active_marker_summary
        parent_seq = pkg_events[-1].get("seq") if pkg_events else 0
        parent_overlay_sha = None
    if active_marker_summary is not None and expected_old is not None \
            and active_marker_summary != expected_old:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "active SUMMARY marker no longer matches previous summary",
            [str(active_summary_path.relative_to(root_path))])
    if old_summary != expected_old:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "old_summary_sha256 no longer matches latest summary", [package])
    target = _phase_resummarize_target(
        root_path, package, envelope, phase, dir_name,
        plan.get("reason") or "phase resummarize",
        previous_summary_sha256=old_summary)
    planned = {
        e.get("path"): e.get("sha256") for e in plan.get("target_bytes") or []
        if isinstance(e, Mapping)}
    if planned.get(target["rel"]) != target["sha256"]:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "resummarize target bytes changed since plan", [target["rel"]])
    new_ae = preflight.get("new_active_expected")
    if not isinstance(new_ae, Mapping):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "resummarize plan missing new_active_expected")
    ae_errors = archive_contract.validate_active_expected(new_ae)
    if ae_errors:
        return _errors_result(
            ae_errors,
            ae_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
    target_writes = [{
        "path": target["rel"], "data": target["data"],
        "sha256": target["sha256"], "size": len(target["data"]),
    }]
    backing_errors = archive_tx._resummarize_overlay_backing_errors(
        base_ae_apply, new_ae, target_writes, package_type="phase")
    if backing_errors:
        return _errors_result(
            backing_errors,
            backing_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
    seq = len(events) + 1
    plan_for_overlay = {
        "package_type": "phase",
        "parent_event_seq": parent_seq,
        "parent_overlay_sha256": parent_overlay_sha,
        "expected_event_seq": seq,
        "summary_sha256": target["summary_sha256"],
        "phase_index_active_summary_sha256": None,
    }
    try:
        overlay = archive_render.build_resummarize_overlay(
            {"seq": parent_seq, "overlay_sha256": parent_overlay_sha},
            plan_for_overlay, old_summary, new_ae, approval)
    except ValueError as exc:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID, str(exc))
    phase_ae_actual_errors = \
        archive_render.validate_active_expected_against_actual(
            root_path, base_ae_apply, overlay=overlay,
            lifecycle="resummarized",
            virtual_files={target["rel"]: bytes(target["data"])})
    if phase_ae_actual_errors:
        return _errors_result(
            phase_ae_actual_errors,
            phase_ae_actual_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
    ae_sha = archive_contract.sha256_canonical(new_ae)
    core_sha = archive_contract.sha256_canonical(core)
    file_sha = hashlib.sha256(raw).hexdigest()
    event_fields = {
        "event_type": "archive_resummarize",
        "tx_kind": "archive_resummarize",
        "package": package,
        "package_type": "phase",
        "phase": phase,
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
        "active_expected_sha256": ae_sha,
        "verification_status": core["verification_status"],
        "unaccepted_archive": bool(core["unaccepted_archive"]),
        "items_summary": _event_items_summary(core["items"]),
        "original_paths": sorted({
            item["original_path"] for item in core["items"]}),
        "state": "resummarized",
        "old_summary_sha256": old_summary,
        "summary_sha256": target["summary_sha256"],
        "resummarize_overlay": overlay,
    }
    tx = None
    try:
        tx = archive_tx.begin_transaction(
            root_path, plan, "phase", "archive_resummarize", package,
            approval=approval, expected_event=event_fields)
        archive_tx.write_resummarize_snapshot(
            root_path, package, tx.expected_log_event,
            [{"path": target["rel"], "data": target["data"]}], tx=tx)
        archive_tx.stage_target_bytes(tx, [{
            "path": target["rel"], "data": target["data"],
            "mode": 0o644, "mtime_ns": None,
        }])
        archive_tx.write_active_target_bytes(tx)
        event = archive_tx.append_log_event(tx)
        anchor = archive_tx.update_head_anchor(tx)
        archive_tx.finalize_transaction(tx)
        tx = None
    except archive_tx.ArchiveCrashInjected:
        raise
    except archive_tx.ArchiveTxError as exc:
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    archive_tx.rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _err_result(
            exc.error_code, exc.message, exc.locators,
            wal_retained=wal_retained)
    except OSError as exc:
        if tx is not None:
            if tx.active and not tx.committed:
                try:
                    archive_tx.rollback_from_wal(
                        root_path, tx.wal_document(), remove_wal=True, tx=tx)
                except Exception:  # noqa: BLE001
                    pass
            wal_retained = bool(tx.wal_path.exists())
            tx.close()
        else:
            wal_retained = False
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            f"phase resummarize IO error: {exc}",
            wal_retained=wal_retained)
    return {
        "ok": True,
        "plan_sha256": plan["plan_sha256"],
        "plan_type": "archive_resummarize",
        "package": package,
        "lifecycle": "resummarized",
        "phase": phase,
        "events": [{
            "package": package, "seq": event["seq"],
            "event_sha256": event["event_sha256"],
            "event_type": event["event_type"], "anchor": anchor,
        }],
        "written": [target["rel"]],
        "old_summary_sha256": old_summary,
        "summary_sha256": target["summary_sha256"],
        "manifest_unchanged": True,
        "manifest_core_sha256": core_sha,
        "manifest_file_sha256": file_sha,
    }


def archive_phase_plan(root: str | Path, *, op: str, phase: str,
                       plans: Any = None, slug: str | None = None,
                       reason: str = "", merge: bool = False,
                       unaccepted_archive: bool = False,
                       approval_summary: Any = None,
                       tracked_proof: Any = None) -> dict:
    """Generate a phase apply/restore/resummarize plan (read-only, no writes)."""
    from . import archive_readers
    from . import archive_render
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    if op not in ("apply", "restore", "resummarize"):
        return _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            f"unsupported phase plan op: {op!r}")
    if op == "restore":
        proj = archive_readers.phase_projection(root_path, phase)
        ref = proj.get("archive_ref")
        package = ref.get("package") if isinstance(ref, Mapping) else None
        if not isinstance(package, str) or not package:
            return _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "phase has no archive package to restore", [str(phase)])
        from . import archive_tx
        return archive_tx.create_restore_plan(
            root_path, [package], reason=reason or "phase restore",
            merge=merge)
    if op == "apply":
        trial = archive_render.collect_phase_sources(
            root_path, phase, plans=plans,
            unaccepted_archive=unaccepted_archive)
        if not trial.get("ok"):
            return trial
        date = datetime.now().strftime("%Y-%m-%d")
        phase_num = trial["phase"]
        default_slug = trial["phase_dir_name"]
        if default_slug.startswith(phase_num + "-"):
            default_slug = default_slug[len(phase_num) + 1:]
        slug_value = _slugify(slug or default_slug or "phase")[:64] or "phase"
        target_package = f"phases/{date}-{phase_num}-{slug_value}"
        if (root_path / "PhysGo" / "archived" / target_package).exists():
            return _err_result(
                archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
                "target phase package already exists", [target_package])
        reason_text = reason or "phase archive"
        phase_rel = trial["phase_dir"]
        state_file = root_path / "PhysGo" / "state.json"
        if state_file.is_file() and not state_file.is_symlink():
            try:
                state_obj = json.loads(
                    state_file.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                return _err_result(
                    archive_contract.E_ARCHIVE_PLAN_INVALID,
                    f"state.json unreadable: {exc}", ["PhysGo/state.json"])
            pre_sel = archive_render.select_state_entries(state_obj, phase)
            if not pre_sel.get("ok"):
                return _err_result(
                    pre_sel.get("error_code")
                    or archive_contract.E_ARCHIVE_PLAN_INVALID,
                    pre_sel.get("error") or "state selection failed",
                    list(pre_sel.get("locators") or []),
                    errors=pre_sel.get("errors") or [])
        delete_sources = sorted({
            item["original_path"] for item in trial["items"]
            if item.get("role") == "phase"
            and (item["original_path"].startswith(phase_rel + "/docs/")
                 or item["original_path"].startswith(phase_rel + "/work/"))})
        proof_obj = None
        proof_info = {
            "ok": True, "reason": "no_source_deletion",
            "digest": None, "tracked_overlap": [], "error_code": None,
        }
        if delete_sources:
            proof_info = inspect_tracked_proof(
                root_path, delete_sources, tracked_proof)
            if not proof_info.get("ok"):
                return _err_result(
                    archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                    "phase archive deletes docs/work sources and requires "
                    "trusted tracked proof: "
                    f"{proof_info.get('reason')}",
                    list(proof_info.get("tracked_overlap") or delete_sources),
                    tracked_proof=proof_info)
            proof_obj, proof_problem = _load_proof_object(
                root_path, tracked_proof)
            if proof_problem is not None or proof_obj is None:
                return _err_result(
                    archive_contract.E_ARCHIVE_TRACKED_UNPROVEN,
                    f"tracked proof unreadable: {proof_problem or 'missing'}",
                    delete_sources)
        from . import archive_tx
        log_state = archive_tx.verify_log_chain(root_path)
        if not log_state.get("ok"):
            first = (log_state.get("errors") or [{}])[0]
            return _err_result(
                log_state.get("error_code")
                or archive_contract.E_ARCHIVE_LOG_CHAIN,
                first.get("error") or "ARCHIVE-LOG invalid",
                first.get("locators") or [])
        events = log_state.get("events") or []
        base = {
            "log_seq": len(events),
            "log_head_sha256": events[-1]["event_sha256"] if events else None,
        }
        now = _now_iso()
        rebuilt = _phase_bundle_from_root(
            root_path, phase=phase, plans=plans,
            unaccepted_archive=unaccepted_archive,
            package=target_package, reason=reason_text, archived_at=now,
            approval_summary=approval_summary)
        if not rebuilt.get("ok"):
            return rebuilt
        collected = rebuilt["collected"]
        core = rebuilt["core"]
        bundle = rebuilt["bundle"]
        seed = archive_contract.sha256_canonical({
            "target_package": target_package, "items": collected["items"],
            "reason": reason_text, "created_at": now})
        plan = {
            "ok": True,
            "schema_version": 1,
            "plan_type": "archive_apply",
            "package_type": "phase",
            "tx_kind": "archive_apply",
            "mode": "apply",
            "reason": reason_text,
            "phase": phase_num,
            "packages": [collected["phase_dir"]],
            "created_at": now,
            "base": base,
            "preflight": {
                "ok": True,
                "phase": phase_num,
                "phase_dir": collected["phase_dir"],
                "phase_dir_name": collected["phase_dir_name"],
                "plans": list(collected.get("plans") or []),
                "archived_at": now,
                "delete_sources": delete_sources,
                "tracked_proof_ok": bool(proof_info.get("ok")),
                "tracked_proof_digest": proof_info.get("digest"),
                "tracked_proof_reason": proof_info.get("reason"),
                "verification_status": core["verification_status"],
                "unaccepted_archive": core["unaccepted_archive"],
                "phase_index": core["phase_index"],
                "active_expected": bundle["active_expected"],
                "manifest_core": core,
                "requires_confirmation": bool(
                    collected.get("requires_confirmation")),
                "large_items": collected.get("large_items") or [],
            },
            "target_package": target_package,
            "items": collected["items"],
            "target_bytes": _phase_target_bytes_meta(bundle),
            "summary_plan": {
                "mode": "apply", "reason": reason_text,
                "phase": phase_num, "item_count": len(collected["items"]),
            },
            "staging_ref": f".staging-{seed[:16]}",
        }
        if proof_obj is not None:
            plan["tracked_proof"] = proof_obj
        plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
        errors = archive_contract.validate_plan_envelope(plan)
        if errors:
            return _errors_result(
                errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
        return plan
    # resummarize
    proj = archive_readers.phase_projection(root_path, phase)
    ref = proj.get("archive_ref")
    package = ref.get("package") if isinstance(ref, Mapping) else None
    if not isinstance(package, str) or not package:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            "phase has no archive package to resummarize", [str(phase)])
    verified = verify_package(root_path, package)
    if not verified.get("ok"):
        return _err_result(
            verified.get("error_code") or archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
            verified.get("error") or "package verify failed", [package])
    if verified.get("lifecycle") == "restored":
        return _err_result(
            archive_contract.E_ARCHIVE_RESTORED_TERMINAL,
            "restored package is terminal; re-archive a new package", [package])
    envelope, raw, read_errors = _read_package_manifest(root_path, package)
    if read_errors or envelope is None or raw is None:
        return _errors_result(
            read_errors or [_err(archive_contract.E_ARCHIVE_PACKAGE_CORRUPT,
                                 "MANIFEST unreadable")],
            archive_contract.E_ARCHIVE_PACKAGE_CORRUPT)
    core = envelope["manifest_core"]
    from . import archive_tx
    log_state = archive_tx.verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return _err_result(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    events = log_state.get("events") or []
    now = _now_iso()
    reason_text = reason or "phase resummarize"
    phase_num = core.get("phase", {}).get("number")
    dir_name = core.get("phase", {}).get("dir_name") or f"{phase_num}-phase"
    pkg_events = [e for e in events if e.get("package") == package]
    previous_resum = [e for e in pkg_events
                      if e.get("event_type") == "archive_resummarize"]
    base_ae, _overlay = archive_render.effective_active_expected(
        envelope, pkg_events)
    summary_ae_item = next((
        item for item in base_ae.get("items") or []
        if isinstance(item, Mapping)
        and item.get("role") == "phase_summary"), None)
    active_summary_path = (
        root_path / "PhysGo" / "phases" / dir_name
        / f"{phase_num}-SUMMARY.md")
    active_marker_summary = None
    if active_summary_path.is_file() and not active_summary_path.is_symlink():
        parsed_marker = archive_contract.parse_marker(
            active_summary_path.read_bytes())
        if parsed_marker.get("ok"):
            active_marker_summary = (parsed_marker.get("marker") or {}).get(
                "summary_sha256")
    if previous_resum:
        old_summary = previous_resum[-1].get("summary_sha256")
    else:
        old_summary = (summary_ae_item.get("summary_sha256")
                       if isinstance(summary_ae_item, Mapping) else None)
        if not archive_contract._is_hex64(old_summary):
            old_summary = active_marker_summary
        if not archive_contract._is_hex64(old_summary):
            return _err_result(
                archive_contract.E_ARCHIVE_PLAN_INVALID,
                "cannot resolve previous no-ring summary_sha256 for resummarize",
                [package])
    if active_marker_summary is not None and \
            active_marker_summary != old_summary:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "active SUMMARY marker summary_sha256 does not match previous "
            "summary baseline",
            [str(active_summary_path.relative_to(root_path))])
    if isinstance(summary_ae_item, Mapping) and \
            summary_ae_item.get("summary_sha256") not in (None, old_summary):
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_STALE,
            "active_expected phase_summary summary_sha256 mismatch", [package])
    target = _phase_resummarize_target(
        root_path, package, envelope, phase_num, dir_name,
        reason_text, previous_summary_sha256=old_summary)
    new_items: list[dict] = []
    replaced = False
    for item in base_ae.get("items") or []:
        if isinstance(item, Mapping) and item.get("role") == "phase_summary":
            new_items.append({
                "path": target["rel"], "role": "phase_summary",
                "kind": "exact_stub", "sha256": target["sha256"],
                "summary_sha256": target["summary_sha256"],
                "marker": copy.deepcopy(target["marker"]),
                "domain": None, "active_after_sha256": None,
                "reconstruct": "exact",
            })
            replaced = True
        else:
            new_items.append(copy.deepcopy(dict(item)))
    if not replaced:
        new_items.append({
            "path": target["rel"], "role": "phase_summary",
            "kind": "exact_stub", "sha256": target["sha256"],
            "summary_sha256": target["summary_sha256"],
            "marker": copy.deepcopy(target["marker"]),
            "domain": None, "active_after_sha256": None,
            "reconstruct": "exact",
        })
    new_ae = {"schema_version": 1, "items": new_items}
    ae_errors = archive_contract.validate_active_expected(new_ae)
    if ae_errors:
        return _errors_result(
            ae_errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    target_writes = [{
        "path": target["rel"], "data": target["data"],
        "sha256": target["sha256"], "size": len(target["data"]),
    }]
    backing_errors = archive_tx._resummarize_overlay_backing_errors(
        base_ae, new_ae, target_writes, package_type="phase")
    if backing_errors:
        return _errors_result(
            backing_errors,
            backing_errors[0].get("error_code")
            or archive_contract.E_ARCHIVE_MANIFEST_MISMATCH)
    plan = {
        "ok": True,
        "schema_version": 1,
        "plan_type": "archive_resummarize",
        "package_type": "phase",
        "tx_kind": "archive_resummarize",
        "mode": "resummarize",
        "reason": reason_text,
        "phase": phase_num,
        "packages": [package],
        "created_at": now,
        "base": {
            "log_seq": len(events),
            "log_head_sha256": events[-1]["event_sha256"] if events else None,
        },
        "preflight": {
            "ok": True,
            "package_lifecycle": proj.get("archive_state"),
            "merge": bool(merge),
            "phase": phase_num,
            "package": package,
            "old_summary_sha256": old_summary,
            "summary_sha256": target["summary_sha256"],
            "new_active_expected": new_ae,
        },
        "target_package": package,
        "items": copy.deepcopy(core["items"]),
        "target_bytes": [{
            "path": target["rel"], "sha256": target["sha256"],
            "size": len(target["data"]), "mode": 0o644,
        }],
        "summary_plan": {
            "mode": "resummarize", "reason": reason_text,
            "item_count": len(core["items"]),
        },
        "staging_ref": f".staging-{archive_contract.sha256_canonical({'pkg': package, 'reason': reason_text, 'created_at': now})[:16]}",
    }
    plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
    errors = archive_contract.validate_plan_envelope(plan)
    if errors:
        return _errors_result(errors, archive_contract.E_ARCHIVE_PLAN_INVALID)
    return plan


def archive_history_plan(root: str | Path, *, op: str, reason: str = "",
                         slug: str | None = None, phase: str | None = None,
                         history_kind: str = "state_history",
                         summary: str | None = None,
                         selection: Any = None,
                         merge: bool = False) -> dict:
    """Generate a shared history plan envelope (no writes; provider fail-closed)."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    plan_type = archive_contract.history_plan_type_for_op(op)
    if plan_type is None:
        return _err_result(
            archive_contract.E_ARCHIVE_UNSUPPORTED_MODE,
            f"unsupported history plan op: {op!r}")
    if history_kind not in archive_contract.HISTORY_PLAN_KINDS:
        return _err_result(
            archive_contract.E_ARCHIVE_PLAN_INVALID,
            f"invalid history_kind: {history_kind!r}")
    from . import archive_tx
    log_state = archive_tx.verify_log_chain(root_path)
    if not log_state.get("ok"):
        first = (log_state.get("errors") or [{}])[0]
        return _err_result(
            log_state.get("error_code") or archive_contract.E_ARCHIVE_LOG_CHAIN,
            first.get("error") or "ARCHIVE-LOG invalid",
            first.get("locators") or [])
    events = log_state.get("events") or []
    date = datetime.now().strftime("%Y-%m-%d")
    slug_value = _slugify(slug or op or "history")[:64] or "history"
    if isinstance(slug, str) and slug.startswith("history/"):
        target_package = slug.rstrip("/")
    else:
        target_package = f"history/{date}-{slug_value}"
    if op in ("migrate", "compress") and (
            root_path / "PhysGo" / "archived" / target_package).exists():
        return _err_result(
            archive_contract.E_ARCHIVE_PACKAGE_EXISTS,
            "target history package already exists", [target_package])
    now = _now_iso()
    reason_text = reason or f"history plan {op}"
    payload = {
        "schema_version": 1,
        "history_kind": history_kind,
        "policy_version": "1",
        "selection": selection if isinstance(selection, Mapping) else {},
        "summary": summary if isinstance(summary, str) and summary
        else reason_text,
    }
    plan = {
        "ok": True,
        "schema_version": 1,
        "plan_type": plan_type,
        "package_type": "history",
        "tx_kind": plan_type,
        "mode": op,
        "reason": reason_text,
        "phase": phase,
        "packages": [target_package],
        "created_at": now,
        "base": {
            "log_seq": len(events),
            "log_head_sha256": events[-1]["event_sha256"] if events else None,
        },
        "preflight": {"ok": True, "op": op, "history_plan_only": True},
        "target_package": target_package,
        "items": [],
        "target_bytes": [],
        "summary_plan": {
            "mode": op, "reason": reason_text, "history_kind": history_kind,
        },
        "history_plan_payload": payload,
        "staging_ref": f".staging-{archive_contract.sha256_canonical({'target': target_package, 'op': op, 'created_at': now})[:16]}",
    }
    plan["plan_sha256"] = archive_contract.compute_plan_sha256(plan)
    errors = archive_contract.validate_history_plan_envelope(
        plan, archive_tx.get_history_provider(), root=root_path)
    if errors:
        first = errors[0]
        code = first.get("error_code") or archive_contract.E_ARCHIVE_PLAN_INVALID
        result = _err_result(
            code, first.get("error") or "history plan invalid",
            first.get("locators") or [])
        result["errors"] = errors
        return result
    bound, bind_err = archive_tx.bind_history_plan_targets(
        root_path, plan, merge=merge)
    if bind_err is not None:
        return bind_err
    assert bound is not None
    return bound


def apply_archive_plan(root: str | Path, plan: Any, approval: Any) -> dict:
    """Unified CLI apply dispatcher for the single Part6 transaction entry."""
    root_path = _project_root(root)
    if root_path is None:
        return _err_result(
            archive_contract.E_ARCHIVE_NOT_ELIGIBLE, "not a PhysGo project")
    plan_obj, plan_err = _load_plan_argument(root_path, plan)
    if plan_err is not None:
        return plan_err
    assert plan_obj is not None
    plan_type = plan_obj.get("plan_type")
    if plan_type in ("records_move", "records_snapshot"):
        return apply_records_plan(root_path, plan_obj, approval)
    if plan_type == "records_restore":
        return restore_records(root_path, plan_obj, approval)
    if plan_type == "archive_restore":
        return restore_phase_tree(
            root_path, plan_obj.get("target_package"), plan_obj, approval)
    if plan_type in ("history_apply", "history_restore",
                     "history_resummarize"):
        from . import archive_tx
        return archive_tx.apply_history_transaction(
            root_path, plan_obj, approval)
    if plan_type in ("archive_apply", "archive_resummarize"):
        if plan_type == "archive_apply":
            return apply_phase_apply_plan(root_path, plan_obj, approval)
        return apply_phase_resummarize_plan(root_path, plan_obj, approval)
    return _err_result(
        archive_contract.E_ARCHIVE_PLAN_INVALID,
        f"unsupported archive plan_type: {plan_type!r}", [str(plan_type)])


# W4b restore/lifecycle/cross-volume re-exports (canonical implementation in
# archive_tx.py; lazy import avoids any cycle at module load).
from .archive_tx import (  # noqa: E402
    restore_phase_tree,  # noqa: F401
    restore_shared_file,  # noqa: F401
    restore_merge,  # noqa: F401
    three_baseline_reconstruct,  # noqa: F401
    check_extra_manifest_external,  # noqa: F401
    create_restore_plan,  # noqa: F401
    guard_restored_terminal,  # noqa: F401
    validate_package_lifecycle,  # noqa: F401
    restore_idempotency,  # noqa: F401
    stat_and_validate_source,  # noqa: F401
    copy_stream_verify,  # noqa: F401
    space_preflight,  # noqa: F401
    enforce_limits,  # noqa: F401
    atomic_write_targets,  # noqa: F401
    old_close_chain_verification,  # noqa: F401
)
