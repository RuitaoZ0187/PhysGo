"""state.json / STATE.md 读写操作（P5 命令层）。

原则（design §8.1.5）：state.json 为权威；STATE.md 只 patch 机器镜像区
（v2.0 起收敛为 5 个固定区段：Current Position / Intermediate Results /
Decisions / Open Questions / Pending Todos），保护手写 prose。
0.9.6-b4（v0.9.6-fixup §3-b4，addendum §4）：Open Questions / Pending Todos
与 Decisions / Intermediate Results 同规机器化——canonical 渲染单一源、
写入 = authoritative JSON 提交 → 镜像投影；镜像写失败（STATE.md 缺失/不可写）
→ state.json 记 additive `mirror_sync_pending`（消费方：`state rebuild-mirror`
与 health/sync-state 链），不静默吞异常。
position 语义（v2.0，design v2 §3.2）：current_phase/current_plan = "最新焦点"，
由 save-work patch 直接更新；顺序推进（state advance）已废弃。
写 state.json 用原子替换（临时文件 + os.replace），更新 _synced_at。
"""

from __future__ import annotations


import datetime
import copy
import difflib
import contextlib
import json
import os
import re
import functools
from pathlib import Path

from . import atomic_io
from . import plan_id
from . import project_context as pc
from . import section_ops
from . import state_v2_schema
from . import tx_lock
from . import wal_guard

_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现（合并六份逐字拷贝）


def _archive_safe(fn):
    """Return structured E_WAL_PENDING/E_PHASE_ARCHIVED for public write dict APIs."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        from . import archive_tx
        try:
            return fn(*args, **kwargs)
        except archive_tx.ArchiveTxError as exc:
            return {"ok": False, "error_code": exc.error_code,
                    "error": exc.message, "locators": exc.locators}
    return wrapper

# 显示名 → (state.json dot 路径, STATE.md 区, STATE.md 行标签)
FIELD_MAP: dict[str, tuple[str, str, str]] = {
    "Current Phase": ("position.current_phase", "Current Position", "Current Phase"),
    "Current Phase Name": ("position.current_phase_name", "Current Position", "Current Phase Name"),
    "Total Phases": ("position.total_phases", "Current Position", "Total Phases"),
    "Current Plan": ("position.current_plan", "Current Position", "Current Plan"),
    "Total Plans in Phase": ("position.total_plans_in_phase", "Current Position", "Total Plans in Phase"),
    "Status": ("position.status", "Current Position", "Status"),
    "Last Activity": ("position.last_activity", "Current Position", "Last Activity"),
    "Last Activity Description": ("position.last_activity_desc", "Current Position", "Last Activity Description"),
}

# 0.9.8（P1-ENG-05）：position.status 封闭枚举（全仓实际使用的五个值；
# 其余自由文本一律非法——"Definitely finished" 之类必须报错）
POSITION_STATUS_ENUM = ("Paused", "Executing", "Ready to plan", "Researching", "Done")

# STATE.md 五固定 section（P1-ENG-05：必须存在；区外 prose 可保留但不得冒充机器标签）
FIXED_SECTIONS = ("Current Position", "Intermediate Results", "Decisions",
                  "Open Questions", "Pending Todos")
# v2.0：continuation.handoff.*（"Last session"/"Stopped at"/"Resume file"/"Last result ID"）
# 不再镜像 STATE.md（Session Continuity 区段已移除）；这些字段仍可通过 dot 路径
# patch（如 continuation.handoff.stopped_at），只写 state.json。

_DOT_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$")


def _validate_patch_value(field: str, dot: str, value: str) -> None:
    """0.9.8（P1-ENG-05）：登记字段 patch 的类型/enum 校验；非法 → ValueError
    （零写盘——在 _dot_set 之前调用）。任意 dot-path 绕过受保护 schema 的写口
    仍可写（JSON 自由面），但登记字段不得绕过。"""
    if dot == "position.status" and value not in POSITION_STATUS_ENUM:
        raise ValueError(f"Status 非法：{value!r}（期望 {'/'.join(POSITION_STATUS_ENUM)}）")
    if dot in ("position.total_phases", "position.total_plans_in_phase"):
        try:
            n = int(value)
        except (TypeError, ValueError):
            raise ValueError(f"{field} 必须为整数，got {value!r}")
        if n < 0:
            raise ValueError(f"{field} 必须为非负整数，got {value!r}")
    if dot == "position.current_plan" and not plan_id.is_valid(value):
        raise ValueError(f"Current Plan 非法 plan id：{value!r}（期望 NN[.dd...]-MM）")


def _now_iso() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


# ─── Part7 S6.1：owner 共享写原语 / WAL 屏障（canonical Part1 A4 消费） ─────

_WAL_PATTERNS = (
    ("close", ".physgo-close-wal-*.json"),
    ("phase", ".physgo-renumber-*.json"),
    ("phase", ".physgo-purge-pending-*.json"),
    ("archive", ".physgo-archive-wal-*.json"),
)
_ACTIVE_PHASE_WAL_PATHS: set[str] = set()


class _FallbackWalPendingError(RuntimeError):
    error_code = "E_WAL_PENDING"

    def __init__(self, message: str = "", *, kind: str = "",
                 wal_paths: list[str] | None = None,
                 corrupt: bool = False) -> None:
        super().__init__(message or "E_WAL_PENDING")
        self.kind = kind
        self.wal_paths = list(wal_paths or [])
        self.corrupt = bool(corrupt)

    def to_dict(self) -> dict:
        return {"schema_version": 1, "error_code": self.error_code,
                "error": str(self), "kind": self.kind,
                "wal_paths": list(self.wal_paths), "corrupt": self.corrupt}


class _FallbackPhaseArchivedError(RuntimeError):
    error_code = "E_PHASE_ARCHIVED"

    def __init__(self, message: str = "", *, path: str | None = None) -> None:
        super().__init__(message or "E_PHASE_ARCHIVED")
        self.path = path

    def to_dict(self) -> dict:
        return {"schema_version": 1, "error_code": self.error_code,
                "error": str(self), "path": self.path}


def _load_wal_guard():
    """Lazy canonical Part1 A4 wal_guard (absent in Stage1 standalone)."""
    try:
        from . import wal_guard
    except Exception:  # noqa: BLE001
        return None
    if not callable(getattr(wal_guard, "assert_no_pending_wal", None)):
        return None
    return wal_guard


def _load_section_ops():
    """Lazy canonical Part1 A4 section_ops (absent in Stage1 standalone)."""
    try:
        from . import section_ops
    except Exception:  # noqa: BLE001
        return None
    for name in ("write_owner_bytes", "write_managed_json",
                 "preview_change", "apply_change"):
        if callable(getattr(section_ops, name, None)):
            return section_ops
    return None


def _active_phase_register(path) -> None:
    key = os.path.abspath(str(path))
    _ACTIVE_PHASE_WAL_PATHS.add(key)
    guard = _load_wal_guard()
    if guard is not None and hasattr(guard, "_active_phase_paths"):
        try:
            guard._active_phase_paths().add(key)
        except Exception:  # noqa: BLE001
            pass
    try:
        canonical_guards = [getattr(section_ops, "wal_guard", None)]
        try:
            from . import wal_guard as _canonical_guard
            canonical_guards.append(_canonical_guard)
        except Exception:  # noqa: BLE001
            pass
        for cg in canonical_guards:
            if cg is not None and cg is not guard \
                    and hasattr(cg, "_active_phase_paths"):
                cg._active_phase_paths().add(key)
    except Exception:  # noqa: BLE001
        pass


def _active_phase_unregister(path) -> None:
    key = os.path.abspath(str(path))
    _ACTIVE_PHASE_WAL_PATHS.discard(key)
    guard = _load_wal_guard()
    if guard is not None and hasattr(guard, "_active_phase_paths"):
        try:
            guard._active_phase_paths().discard(key)
        except Exception:  # noqa: BLE001
            pass
    try:
        canonical_guards = [getattr(section_ops, "wal_guard", None)]
        try:
            from . import wal_guard as _canonical_guard
            canonical_guards.append(_canonical_guard)
        except Exception:  # noqa: BLE001
            pass
        for cg in canonical_guards:
            if cg is not None and cg is not guard \
                    and hasattr(cg, "_active_phase_paths"):
                cg._active_phase_paths().discard(key)
    except Exception:  # noqa: BLE001
        pass


def _active_close_stamp():
    try:
        from . import status_ops
        return getattr(status_ops, "_ACTIVE_CLOSE_STAMP", None)
    except Exception:  # noqa: BLE001
        return None


def _is_active_close_wal(path, stamp) -> bool:
    if not stamp:
        return False
    try:
        p = Path(path)
    except TypeError:
        return False
    if p.name != f".physgo-close-wal-{stamp}.json":
        return False
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(doc, dict)


@contextlib.contextmanager
def _active_close_write_scope(root: str | Path):
    """Exempt the current close transaction's own WAL inside canonical writes."""
    stamp = _active_close_stamp()
    if stamp:
        wal_path = pc.physgo_dir(root) / f".physgo-close-wal-{stamp}.json"
        guard = _load_wal_guard()
        ctx = getattr(guard, "_active_close_wal", None)
        if callable(ctx) and _is_active_close_wal(wal_path, stamp):
            already = False
            paths_fn = getattr(guard, "_active_close_paths", None)
            if callable(paths_fn):
                try:
                    already = os.path.abspath(str(wal_path)) in paths_fn()
                except Exception:  # noqa: BLE001
                    already = False
            if already:
                yield
                return
            with ctx(wal_path):
                yield
            return
    yield


def _fallback_wal_pending(root: str | Path) -> list[dict]:
    physgo = pc.physgo_dir(root)
    if not physgo.is_dir():
        return []
    stamp = _active_close_stamp()
    hits: list[dict] = []
    for kind, pattern in _WAL_PATTERNS:
        for path in sorted(physgo.glob(pattern)):
            if kind == "close" and _is_active_close_wal(path, stamp):
                continue
            if kind == "phase" and os.path.abspath(str(path)) \
                    in _ACTIVE_PHASE_WAL_PATHS:
                continue
            corrupt = False
            try:
                doc = json.loads(path.read_text(encoding="utf-8"))
                corrupt = not isinstance(doc, dict)
            except (OSError, ValueError):
                corrupt = True
            hits.append({"kind": kind, "path": str(path),
                         "corrupt": corrupt})
    return hits


def _raise_owner_barrier(root: str | Path,
                         paths: list[str] | tuple[str, ...] | None = None,
                         *, allow_archive_tx=None) -> None:
    """Fail-closed WAL barrier before any owner write (only active close
    transaction's own WAL is exempt; Part6 ArchiveOwnerTx is the only other
    authorized exception via canonical wal_guard)."""
    guard = _load_wal_guard()
    if guard is not None:
        kwargs = {"paths": list(paths) if paths is not None else None}
        if allow_archive_tx is not None:
            kwargs["allow_archive_tx"] = allow_archive_tx
        try:
            guard.assert_no_pending_wal(root, **kwargs)
            return
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "error_code", None)
            if code == "E_WAL_PENDING":
                wal_paths = list(getattr(exc, "wal_paths", []) or [])
                corrupt = bool(getattr(exc, "corrupt", False))
                stamp = _active_close_stamp()
                if wal_paths and not corrupt and all(
                        _is_active_close_wal(p, stamp) for p in wal_paths):
                    return
                if wal_paths and not corrupt and all(
                        os.path.abspath(str(p)) in _ACTIVE_PHASE_WAL_PATHS
                        for p in wal_paths):
                    return
            raise
    hits = _fallback_wal_pending(root)
    if hits:
        first = hits[0]
        raise _FallbackWalPendingError(
            f"E_WAL_PENDING: pending {first['kind']} WAL blocks write: "
            f"{first['path']}", kind=first["kind"],
            wal_paths=[h["path"] for h in hits],
            corrupt=any(h["corrupt"] for h in hits))


def _fallback_phase_archived(root: Path, target_path: Path) -> bool:
    physgo = pc.physgo_dir(root)
    try:
        abs_target = target_path.resolve()
    except OSError:
        abs_target = Path(str(target_path))
    try:
        rel = abs_target.relative_to(physgo.resolve())
    except (ValueError, OSError):
        try:
            rel = abs_target.relative_to(root.resolve())
        except (ValueError, OSError):
            return False
        parts = rel.parts
        if parts and parts[0] == "PhysGo":
            parts = parts[1:]
    else:
        parts = rel.parts
    if parts and parts[0] == "archived":
        return True
    if len(parts) >= 2 and parts[0] == "phases":
        phase_dir = physgo / "phases" / parts[1]
        for name in (".physgo-phase.json", ".physgo-status.json"):
            meta_path = phase_dir / name
            if not meta_path.is_file():
                continue
            try:
                doc = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(doc, dict) and (
                    doc.get("archived") is True or doc.get("archive_ref")
                    or doc.get("archive")):
                return True
    return False


def _check_owner_phase(root: str | Path,
                       paths: list[str] | tuple[str, ...] | None = None) -> None:
    root_path = Path(root)
    target_paths = [Path(p) if Path(p).is_absolute()
                    else root_path / str(p) for p in (paths or [])]
    guard = _load_wal_guard()
    if guard is not None and hasattr(guard, "assert_phase_writable"):
        for target in target_paths:
            guard.assert_phase_writable(root_path, target)
        return
    for target in target_paths:
        if _fallback_phase_archived(root_path, target):
            raise _FallbackPhaseArchivedError(
                f"archived target is read-only: {target}",
                path=str(target))


def _owner_write_bytes(root: str | Path, *, relpath: str, data: bytes | str,
                       operation: str, target: str,
                       actor: str = "state_ops",
                       section: str | None = None,
                       allow_archive_tx=None):
    """Shared owner write funnel: WAL barrier + canonical section_ops owner
    primitive (backup/log/readback) or Stage1 atomic fallback."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    paths = [relpath]
    _raise_owner_barrier(root, paths, allow_archive_tx=allow_archive_tx)
    _check_owner_phase(root, paths)
    so = _load_section_ops()
    if so is not None and callable(getattr(so, "write_owner_bytes", None)):
        with _active_close_write_scope(root):
            result = so.write_owner_bytes(
                root, relpath=relpath, data=data, operation=operation,
                target=target, actor=actor, section=section)
        if isinstance(result, dict):
            if not result.get("written") or not result.get("ok", True):
                raise OSError(
                    f"{result.get('error_code') or 'write_failed'}: "
                    f"{result.get('error') or result.get('warnings') or ''}")
        elif not getattr(result, "written", True) \
                or not getattr(result, "ok", True):
            code = getattr(result, "error_code", None) or "write_failed"
            raise OSError(f"{code}: write_owner_bytes failed")
        return result
    # Stage1 fallback: existing atomic owner writer (no second log/root)
    path = pc.physgo_dir(root) / relpath.removeprefix(
        f"{pc.PROJECT_DIR_NAME}/")
    atomic_io.write_text_atomic(path, data.decode("utf-8"))
    return None


def _owner_write_json(root: str | Path, *, relpath: str, new_obj: dict,
                      operation: str, actor: str = "state_ops",
                      target: str = "state_json",
                      allow_archive_tx=None):
    """Shared managed-JSON write: canonical write_managed_json or atomic
    fallback; always WAL-barrier guarded inside the owner lock."""
    paths = [relpath]
    _raise_owner_barrier(root, paths, allow_archive_tx=allow_archive_tx)
    _check_owner_phase(root, paths)
    so = _load_section_ops()
    if so is not None and callable(getattr(so, "write_managed_json", None)):
        with _active_close_write_scope(root):
            result = so.write_managed_json(
                root, relpath=relpath, operation=operation, new_obj=new_obj,
                actor=actor)
        if isinstance(result, dict):
            if not result.get("written") or not result.get("ok", True):
                raise OSError(
                    f"{result.get('error_code') or 'write_failed'}: "
                    f"{result.get('error') or result.get('warnings') or ''}")
        elif not getattr(result, "written", True) \
                or not getattr(result, "ok", True):
            code = getattr(result, "error_code", None) or "write_failed"
            raise OSError(f"{code}: write_managed_json failed")
        return result
    path = pc.physgo_dir(root) / relpath.removeprefix(
        f"{pc.PROJECT_DIR_NAME}/")
    atomic_io.write_text_atomic(
        path, json.dumps(new_obj, indent=2, ensure_ascii=False) + "\n")
    return None


# ─── state.json 读写（原子） ─────────────────────────────────────────────────


def load_state(root: str | Path) -> dict:
    state = pc.read_state_json(root)
    if state is None:
        raise ValueError(f"cannot read {pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME} (missing or invalid)")
    return state


@_locked
def save_state(root: str | Path, state: dict) -> None:
    # v1.1.0 Part7 S1.2：写口 fail-closed——禁止持久镜像键/未知 schema 版本；
    # 旧项目缺省 state_schema_version 仍按 1 只读兼容，绝不自动升版本。
    _raise_owner_barrier(root, ["PhysGo/state.json"])
    if not isinstance(state, dict):
        raise ValueError("E_STATE_SCHEMA_INVALID: state must be a JSON object")
    forbidden = state_v2_schema.forbidden_persisted_mirror_keys(state)
    if forbidden:
        raise ValueError("; ".join(forbidden))
    _, schema_mode, version_issues = \
        state_v2_schema.read_state_schema_version(state)
    if schema_mode == "unsupported":
        raise ValueError("; ".join(version_issues))
    v2_errors = state_v2_schema.validate_state_v2(state)["errors"]
    if v2_errors:
        raise ValueError("; ".join(
            f"{e['code']}: {e['path']}: {e['message']}" for e in v2_errors))
    state["_synced_at"] = _now_iso()
    _owner_write_json(
        root, relpath=f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}",
        new_obj=state, operation="save_state", actor="state_ops",
        target="state_json")


def _dot_get(obj: dict, dot: str):
    cur: object = obj
    for part in dot.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def _dot_set(obj: dict, dot: str, value) -> None:
    parts = dot.split(".")
    cur = obj
    for part in parts[:-1]:
        cur = cur.setdefault(part, {})
        if not isinstance(cur, dict):
            raise ValueError(f"cannot set {dot}: intermediate {part!r} is not a dict")
    cur[parts[-1]] = value


def _dot_exists(obj: dict, dot: str) -> bool:
    cur = obj
    for part in dot.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return False
        cur = cur[part]
    return True


def _dot_delete(obj: dict, dot: str) -> None:
    """删除 dot 路径叶子键（路径缺失 → 静默 no-op；0.9.8 prune 用）。"""
    parts = dot.split(".")
    cur = obj
    for part in parts[:-1]:
        if not isinstance(cur, dict) or part not in cur:
            return
        cur = cur[part]
    if isinstance(cur, dict):
        cur.pop(parts[-1], None)


# 0.9.8（§4.1）：无消费者 legacy 字段（默认空值可幂等 prune；非空先迁移后确认）
LEGACY_EMPTY_FIELDS = (
    "project_reference.project_md_updated",
    "project_reference.core_research_question",
    "project_reference.current_focus",
    "resolved_questions",
    "performance_metrics",
    "approximations",
    "propagated_uncertainties",
    "blockers",
    "position.paused_at",
    "active_calculations",
    "continuation.handoff.last_result_id",
    "continuation.handoff.recorded_by",
    "continuation.bounded_segment",
    "continuation.machine",
    "contract_alignment",
    "position.progress_percent",
    "position.current_phase_name",
    "position.total_phases",
    "position.total_plans_in_phase",
)


def _is_default_empty(value) -> bool:
    """默认空值判定（prune 用）：None/[]/{}；0；或所有值皆默认空的 dict。"""
    if value is None or value == [] or value == {}:
        return True
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)) and value == 0:
        return True
    if isinstance(value, dict) and value and all(_is_default_empty(v) for v in value.values()):
        return True
    return False


def prune_empty_legacy_fields(state: dict) -> dict:
    """幂等 prune 仍为默认空值（None/[]/{}/0/全默认空 dict）的无消费者 legacy 字段。

    非空旧数据**绝不静默丢**：保留原值并列入 kept，由 content-review 迁移报告
    + 用户确认后处置（0.9.8 §4.1）。返回 {pruned, kept}。"""
    pruned: list[str] = []
    kept: list[str] = []
    for dot in LEGACY_EMPTY_FIELDS:
        if not _dot_exists(state, dot):
            continue
        cur = _dot_get(state, dot)
        if _is_default_empty(cur):
            _dot_delete(state, dot)
            pruned.append(dot)
        else:
            kept.append(dot)
    return {"pruned": sorted(set(pruned)), "kept": sorted(set(kept))}


# ─── STATE.md 机器镜像区更新 ─────────────────────────────────────────────────


def _read_state_md(root: str | Path) -> list[str] | None:
    path = pc.physgo_dir(root) / pc.STATE_MD_FILENAME
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None


def _write_state_md(root: str | Path, lines: list[str]) -> None:
    _owner_write_bytes(
        root, relpath=f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
        data="\n".join(lines) + "\n", operation="state_mirror",
        target="state_md", actor="state_ops")


_HEADING_RE = re.compile(r"^(#+)\s+(.*)$")


def _section_bounds(lines: list[str], section: str) -> tuple[int, int]:
    """返回 (起始行, 结束行)：匹配任意层级标题（## X / ### X 均可作为区）。

    end 语义：下一个**同级或更高级**标题行（不含）之前；文件尾为 len(lines)。
    """
    target = None
    for i, line in enumerate(lines):
        m = _HEADING_RE.match(line.strip())
        if m is None:
            continue
        level = len(m.group(1))
        name = m.group(2).strip()
        if target is None and name == section:
            target = (i, level)
        elif target is not None and level <= target[1]:
            return target[0], i
    return (target[0], len(lines)) if target else (-1, -1)


def _replace_field_line(lines: list[str], section: str, label: str, value: str) -> bool:
    """把 section 区内 `**<label>:** x` 行替换为 `**<label>:** <value>`。"""
    start, end = _section_bounds(lines, section)
    pattern = re.compile(r"^(\*\*" + re.escape(label) + r":\*\*).*$")
    for i in range(start + 1 if start >= 0 else 0, end):
        if pattern.match(lines[i]):
            # 0.9.5-b1（B3）：函数式 replacement——用户值原样落盘，
            # 不再进入 re.sub replacement 语法（防反斜杠/回溯引用注入）
            lines[i] = pattern.sub(lambda m: f"{m.group(1)} {value}", lines[i])
            return True
    return False


def _append_bullet(lines: list[str], section: str, bullet: str) -> None:
    start, end = _section_bounds(lines, section)
    insert_at = end
    if start < 0:
        if lines and lines[-1].strip():
            lines.append("")
        lines.append(f"## {section}")
        insert_at = len(lines)
    # 跳过区内的空行/占位（如 "None yet."）
    while insert_at > start + 1 and (not lines[insert_at - 1].strip()
                                     or lines[insert_at - 1].strip() in ("None yet.", "None", "-", "No conventions locked yet.")):
        insert_at -= 1
    lines.insert(insert_at, bullet)


def _ensure_section(lines: list[str], section: str) -> None:
    start, _ = _section_bounds(lines, section)
    if start < 0:
        if lines and lines[-1].strip():
            lines.append("")
        lines.append(f"## {section}")


def _placeholder_replaced(lines: list[str], section: str) -> None:
    """区内的占位行（整行精确匹配才删）删除，避免与新内容并存。

    0.9.5-b1（v0.9.5-fixup.md A1/A2）：旧实现 `startswith("-")` 会把区内既有
    bullet（决策/结果历史、人工笔记）一并删除——现只删占位符集合整行；
    **永不删 bullet/人工内容**。
    """
    start, end = _section_bounds(lines, section)
    if start < 0:
        return
    for i in range(end - 1, start, -1):
        if lines[i].strip() in ("None yet.", "None", "No conventions locked yet.", "-"):
            del lines[i]


def _apply_set_mirror_lines(lines: list[str], section: str, old_texts: set[str],
                            new_bullets: list[str]) -> list[str]:
    """set 写口的镜像收敛（0.9.6-b4，纯行级、无 IO）：

    1. 区内删除已移除条目的旧机器行（精确匹配 canonical 文本；人工行不匹配
       则保留——绝不静默删）；
    2. 按 json 序有序收敛：缺失 canonical 行插在游标处（有序子序列语义，
       补在区尾会留下乱序/重复，见 _converge_region_ordered）。
    返回新 lines；区缺失时自动补区。
    """
    stale = {f"- {t}" for t in old_texts} - set(new_bullets)
    if stale:
        start, end = _section_bounds(lines, section)
        kept = []
        for i, line in enumerate(lines):
            if start < i < end and line.strip() in stale:
                continue
            kept.append(line)
        lines = kept
    return _converge_region_ordered(lines, section, new_bullets)


def _converge_region_ordered(lines: list[str], section: str,
                             expected: list[str]) -> list[str]:
    """把区收敛到"canonical 行按序（有序子序列）"（0.9.6-b4）。

    区缺失 → 自动补区；占位行清除；对每条期望行：自游标向后找相等行，
    找到 → 游标移到其后；找不到 → **插在游标处**（保证 json 序，且不会因
    补在区尾造成旧行乱序/重复）。extra/手工行位置不动。
    已一致时零改动（幂等）。
    P2-2 已知容忍：头部乱序镜像（md=[q3,q1]，json=[q1,q2,q3]）收敛后可能残留
    与手工增注无法区分的重复行（validate 容忍、不删人工内容）；该行在 json
    移除该条目时随 stale 清理消失。
    """
    start, end = _section_bounds(lines, section)
    if start < 0:
        _ensure_section(lines, section)
        start, end = _section_bounds(lines, section)
    _placeholder_replaced(lines, section)
    start, end = _section_bounds(lines, section)
    cursor = start + 1
    for exp in expected:
        matched = None
        for i in range(cursor, end):
            if lines[i].strip() == exp:
                matched = i
                break
        if matched is not None:
            cursor = matched + 1
        else:
            lines.insert(cursor, exp)
            end += 1
            cursor += 1  # 刚插入的行 = 已按序消费
    return lines


def _archived_marker(record: dict) -> str | None:
    """Part7 S3.1：archived 条目的确定性标记 `[archived <package>]`。"""
    if not isinstance(record, dict):
        return None
    archive_ref = record.get("archive_ref")
    archived = (record.get("archived") is True
                or archive_ref is not None
                or record.get("status") == "archived")
    if not archived:
        return None
    if isinstance(archive_ref, dict):
        package = (archive_ref.get("package")
                   or archive_ref.get("archive_path")
                   or "unknown")
    elif archive_ref not in (None, ""):
        package = str(archive_ref)
    else:
        package = "unknown"
    return f"[archived {package}]"


def decision_bullet(record: dict) -> str:
    """Decisions 区 canonical 行（0.9.5-b1：镜像/校验共用同一渲染，防口径漂移）。"""
    if isinstance(record, dict) and record.get("archived") is True:
        ref = record.get("archive_ref") if isinstance(record.get("archive_ref"), dict) else {}
        pkg = ref.get("package") or ""
        eid = record.get("entry_id") if isinstance(record.get("entry_id"), str) else ""
        summary = record.get("summary") or ""
        phase = record.get("phase")
        parts = [f"- [archived {pkg}]"]
        if eid:
            parts.append(eid)
        if phase:
            parts.append(f"Phase {phase}:")
        parts.append(summary)
        line = " ".join(parts).rstrip()
        if eid:
            line += f" (entry_id: {eid})"
        return line
    summary = record.get("summary") or ""
    rationale = record.get("rationale")
    phase = record.get("phase")
    prefix = f"- Phase {phase}: {summary}" if phase else f"- {summary}"
    base = f"{prefix}（{rationale}）" if rationale else prefix
    marker = _archived_marker(record)
    if marker is None:
        return base
    extras = []
    if record.get("entry_id"):
        extras.append(f"entry_id: {record.get('entry_id')}")
    suffix = f" {marker}"
    if extras:
        suffix += " (" + "; ".join(extras) + ")"
    return base + suffix


def result_bullet(record: dict) -> str:
    """Intermediate Results 区 canonical 行（0.9.5-b1；S3.1 archived 分支）。

    非 archived 投影契约 = 只显示 `id + description`（旧输出不变）；
    archived 条目保留 `[archived <package>]`、稳定 id/entry_id、摘要与指针。
    """
    if isinstance(record, dict) and record.get("archived") is True:
        ref = record.get("archive_ref") if isinstance(record.get("archive_ref"), dict) else {}
        pkg = ref.get("package") or ""
        eid = record.get("entry_id") if isinstance(record.get("entry_id"), str) else ""
        rid = record.get("id") or eid or ""
        desc = record.get("description") or record.get("summary") or ""
        prefix = f"- [archived {pkg}] `{rid}`"
        if eid and eid != rid:
            prefix += f" ({eid})"
        line = f"{prefix}: {desc}"
        if eid:
            line += f" (entry_id: {eid})"
        return line
    rid = record.get("id") or ""
    desc = record.get("description") or ""
    marker = _archived_marker(record)
    if marker is None:
        return f"- `{rid}`: {desc}"
    entry_id = record.get("entry_id")
    if not rid:
        rid = entry_id or ""
    if not desc:
        desc = record.get("summary") or ""
    line = f"- {marker} `{rid}`: {desc}"
    if entry_id and entry_id != rid:
        line += f" (entry_id: {entry_id})"
    return line


# ─── OQ/PT canonical 渲染（0.9.6-b4：四区同规单一渲染源） ─────────────────────


def _list_item_text(item) -> str:
    """OQ/PT 条目的人读文本（JSON 条目 → 镜像文本）。

    条目 = 字符串，或含 text/question/summary 字符串键的 dict（兼容存量形态）；
    其余形态 fail-closed 报错（写口拒绝 / validate 记 issue）。
    """
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        for key in ("text", "question", "summary", "todo"):
            value = item.get(key)
            if isinstance(value, str):
                return value
    raise ValueError(f"不支持的元素形态：{item!r}（需要字符串或含 text/question 的 dict）")


def question_bullet(item) -> str:
    """Open Questions 区 canonical 行（0.9.6-b4：镜像/校验共用）。"""
    return f"- {_list_item_text(item)}"


def todo_bullet(item) -> str:
    """Pending Todos 区 canonical 行（0.9.6-b4：镜像/校验共用）。"""
    return f"- {_list_item_text(item)}"


# 列表镜像区注册表（validate / rebuild / 写口共用同一契约）
LIST_SECTIONS: tuple[tuple[str, str, object], ...] = (
    ("Decisions", "decisions", decision_bullet),
    ("Intermediate Results", "intermediate_results", result_bullet),
    ("Open Questions", "open_questions", question_bullet),
    ("Pending Todos", "pending_todos", todo_bullet),
)


# ─── 公开操作 ────────────────────────────────────────────────────────────────


def state_get(root: str | Path, dot: str | None = None) -> dict:
    state = load_state(root)
    if dot is None:
        return state
    if not _DOT_RE.match(dot):
        raise ValueError(f"invalid dot path: {dot!r}")
    return {"value": _dot_get(state, dot)}


# ─── Part7 S2.2 current_synthesis diff/approval/mechanical/J0-J1 write ──────

STATE_REVISION_FIELD = "state_revision"
WRITE_LOG_RELPATH = "PhysGo/.physgo-tmp/write-log.jsonl"


def _state_revision(state: dict) -> int:
    if isinstance(state, dict):
        value = state.get(STATE_REVISION_FIELD, 0)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            return value
    return 0


def state_revision(state: dict | None = None, root: str | Path | None = None) -> int:
    """当前 state.json 写 revision（缺失 state_revision 视为 0）。"""
    if state is None and root is not None:
        state = pc.read_state_json(root)
    return _state_revision(state or {})


def _synthesis_content_sha(synthesis) -> str:
    if isinstance(synthesis, dict):
        content = {k: v for k, v in synthesis.items() if k != "approved"}
        return state_v2_schema.canonical_sha256(content)
    return state_v2_schema.canonical_sha256(synthesis)


def _normalize_ref_for_target(ref):
    if isinstance(ref, dict):
        return {k: copy.deepcopy(v) for k, v in ref.items() if k != "anchor"}
    return ref


def _collect_synthesis_targets(synthesis) -> dict:
    """收集 evidence/acceptance/negative 目标（忽略逻辑 anchor；用于证据目标 hash）。"""
    evidence: list[str] = []
    acceptance: list[str] = []
    negatives: list[str] = []
    if not isinstance(synthesis, dict):
        return {"evidence_refs": [], "acceptance_refs": [],
                "negative_refs": []}
    def _add_refs(refs):
        if not isinstance(refs, list):
            return
        for ref in refs:
            if isinstance(ref, dict):
                evidence.append(state_v2_schema.canonical_json(
                    _normalize_ref_for_target(ref)))
    method = synthesis.get("method")
    if isinstance(method, dict):
        _add_refs(method.get("evidence_refs"))
    for field in ("code", "data", "selected_results", "active_decisions"):
        rows = synthesis.get(field)
        if isinstance(rows, list):
            for row in rows:
                if not isinstance(row, dict):
                    continue
                _add_refs(row.get("evidence_refs"))
                if isinstance(row.get("acceptance_ref"), dict):
                    acceptance.append(state_v2_schema.canonical_json(
                        row["acceptance_ref"]))
    limits = synthesis.get("limits_and_unresolved")
    if isinstance(limits, list):
        for row in limits:
            if isinstance(row, dict):
                _add_refs(row.get("refs"))
    negatives_rows = synthesis.get("negative_results")
    if isinstance(negatives_rows, list):
        for row in negatives_rows:
            if not isinstance(row, dict):
                continue
            ref = row.get("ref")
            if ref is not None:
                negatives.append(state_v2_schema.canonical_json(
                    _normalize_ref_for_target(ref)
                    if isinstance(ref, (dict, list)) else ref))
    return {
        "evidence_refs": sorted(evidence),
        "acceptance_refs": sorted(acceptance),
        "negative_refs": sorted(negatives),
    }


def _evidence_target_sha(synthesis) -> str:
    return state_v2_schema.canonical_sha256(_collect_synthesis_targets(synthesis))


def _synthesis_diff_obj(old, new) -> dict:
    old_content = ({k: v for k, v in old.items() if k != "approved"}
                   if isinstance(old, dict) else old)
    new_content = ({k: v for k, v in new.items() if k != "approved"}
                   if isinstance(new, dict) else new)
    changed = old_content != new_content
    fields: list[str] = []
    detail: dict = {}
    if isinstance(old_content, dict) and isinstance(new_content, dict):
        for key in sorted(set(old_content) | set(new_content)):
            if old_content.get(key) != new_content.get(key):
                fields.append(key)
                detail[key] = {"old": copy.deepcopy(old_content.get(key)),
                               "new": copy.deepcopy(new_content.get(key))}
    elif old_content != new_content:
        fields = ["current_synthesis"]
        detail["current_synthesis"] = {
            "old": copy.deepcopy(old_content),
            "new": copy.deepcopy(new_content),
        }
    old_text = state_v2_schema.canonical_json(old_content)
    new_text = state_v2_schema.canonical_json(new_content)
    unified = "\n".join(difflib.unified_diff(
        json.dumps(old_content, ensure_ascii=False, indent=2, sort_keys=True)
        .splitlines(),
        json.dumps(new_content, ensure_ascii=False, indent=2, sort_keys=True)
        .splitlines(),
        fromfile="a/current_synthesis", tofile="b/current_synthesis",
        lineterm=""))
    return {
        "changed": changed,
        "fields": fields,
        "detail": detail,
        "unified": unified,
        "old_text_sha256": state_v2_schema.sha256_hex(old_text),
        "new_text_sha256": state_v2_schema.sha256_hex(new_text),
    }


def _strip_mechanical(synthesis):
    """剥离机械刷新允许变化的字段（approval/updated/date/refs anchors/evidence_status）。"""
    if not isinstance(synthesis, dict):
        return synthesis
    out = copy.deepcopy(synthesis)
    out.pop("approved", None)
    out.pop("updated_at", None)
    out.pop("updated_by", None)
    method = out.get("method")
    if isinstance(method, dict):
        method.pop("date", None)
        method.pop("decision_ref", None)
        refs = method.get("evidence_refs")
        if isinstance(refs, list):
            method["evidence_refs"] = [
                ({k: v for k, v in r.items() if k != "anchor"}
                 if isinstance(r, dict) else r)
                for r in refs]
    for field in ("code", "data", "selected_results"):
        rows = out.get(field)
        if isinstance(rows, list):
            for row in rows:
                if not isinstance(row, dict):
                    continue
                row.pop("evidence_status", None)
                for key in ("evidence_refs", "refs"):
                    refs = row.get(key)
                    if isinstance(refs, list):
                        row[key] = [
                            ({k: v for k, v in r.items() if k != "anchor"}
                             if isinstance(r, dict) else r)
                            for r in refs]
    active = out.get("active_decisions")
    if isinstance(active, list):
        for row in active:
            if isinstance(row, dict):
                row.pop("date", None)
                row.pop("discussion_ref", None)
                refs = row.get("evidence_refs")
                if isinstance(refs, list):
                    row["evidence_refs"] = [
                        ({k: v for k, v in r.items() if k != "anchor"}
                         if isinstance(r, dict) else r)
                        for r in refs]
    limits = out.get("limits_and_unresolved")
    if isinstance(limits, list):
        for row in limits:
            if isinstance(row, dict) and isinstance(row.get("refs"), list):
                row["refs"] = [
                    ({k: v for k, v in r.items() if k != "anchor"}
                     if isinstance(r, dict) else r)
                    for r in row["refs"]]
    return out


def _mechanical_only(old, new) -> tuple[bool, str | None]:
    if not isinstance(old, dict) or not isinstance(new, dict):
        return False, "no previous synthesis baseline for mechanical refresh"
    if new.get("approved") is not None:
        return False, "mechanical refresh must not carry or create an approval"
    if _evidence_target_sha(old) != _evidence_target_sha(new):
        return False, "mechanical refresh must not change evidence targets"
    if state_v2_schema.canonical_json(_strip_mechanical(old)) \
            != state_v2_schema.canonical_json(_strip_mechanical(new)):
        return False, ("mechanical refresh only allows date/index/ref/anchor/"
                       "evidence_status changes (scientific content changed)")
    return True, None


def _compute_evidence_impact(old, new) -> dict:
    old_t = _collect_synthesis_targets(old)
    new_t = _collect_synthesis_targets(new)
    old_set = set(old_t["evidence_refs"] + old_t["acceptance_refs"]
                  + old_t["negative_refs"])
    new_set = set(new_t["evidence_refs"] + new_t["acceptance_refs"]
                  + new_t["negative_refs"])
    changed_results: list[str] = []
    old_map = {}
    if isinstance(old, dict) and isinstance(old.get("selected_results"), list):
        for row in old["selected_results"]:
            if isinstance(row, dict) and isinstance(row.get("result_id"), str):
                old_map[row["result_id"]] = row
    if isinstance(new, dict) and isinstance(new.get("selected_results"), list):
        for row in new["selected_results"]:
            if isinstance(row, dict) and isinstance(row.get("result_id"), str):
                rid = row["result_id"]
                if old_map.get(rid) != row:
                    changed_results.append(rid)
    return {
        "changed": bool(old_set != new_set or changed_results
                        or old_t["acceptance_refs"] != new_t["acceptance_refs"]),
        "added_refs": sorted(new_set - old_set),
        "removed_refs": sorted(old_set - new_set),
        "changed_results": sorted(set(changed_results)),
        "acceptance_refs_changed":
            old_t["acceptance_refs"] != new_t["acceptance_refs"],
        "evidence_target_sha256": _evidence_target_sha(new),
    }


def _compute_close_snapshot_impact(root, old, new) -> dict:
    changed = old != new
    attestation_present = False
    phases = pc.list_phases(root) if isinstance(root, (str, Path)) else []
    for phase_dir in phases:
        status_path = (pc.physgo_dir(root) / pc.PHASES_DIR_NAME / phase_dir
                       / ".physgo-status.json")
        data = pc.read_json_file(status_path) if status_path.is_file() else None
        if not isinstance(data, dict):
            continue
        if data.get("content_review") is not None:
            attestation_present = True
        for entry in (data.get("plans") or {}).values():
            if isinstance(entry, dict):
                acc = entry.get("acceptance")
                if isinstance(acc, dict) and acc.get("accepted_by_user") is True \
                        and acc.get("stale") is not True:
                    attestation_present = True
                cr = entry.get("content_review")
                if isinstance(cr, dict) and cr.get("close_payload") is not None:
                    attestation_present = True
        pa = data.get("phase_acceptance")
        if isinstance(pa, dict) and pa.get("accepted_by_user") is True \
                and pa.get("stale") is not True:
            attestation_present = True
    reasons = []
    if changed:
        reasons.append("state.json current_synthesis in canonical review scope")
    if changed and attestation_present:
        reasons.append("existing close/attestation chain must be re-reviewed "
                       "(content_review_stale)")
    return {
        "changed": bool(changed),
        "touches_close_snapshot": bool(changed),
        "attestation_present": attestation_present,
        "requires_resnapshot": bool(changed),
        "requires_review": bool(changed and attestation_present),
        "reasons": reasons,
    }


def compute_synthesis_diff(root: str | Path, new_synthesis) -> dict:
    """计算 current_synthesis 旧/新 diff、证据影响与 close 快照影响（只读）。"""
    state = pc.read_state_json(root) or {}
    old = state.get("current_synthesis")
    diff_obj = _synthesis_diff_obj(old, new_synthesis)
    old_sha = _synthesis_content_sha(old)
    new_sha = _synthesis_content_sha(new_synthesis)
    evidence_sha = _evidence_target_sha(new_synthesis)
    mechanical_ok, mechanical_reason = _mechanical_only(old, new_synthesis)
    approval_required = bool(diff_obj["changed"]) and not mechanical_ok
    return {
        "old_sha256": old_sha,
        "new_sha256": new_sha,
        "diff": diff_obj,
        "evidence_impact": _compute_evidence_impact(old, new_synthesis),
        "close_snapshot_impact": _compute_close_snapshot_impact(
            root, old, new_synthesis),
        "approval_required": approval_required,
        "diff_sha256": state_v2_schema.canonical_sha256(diff_obj),
        "evidence_target_sha256": evidence_sha,
        "mechanical_only": bool(diff_obj["changed"] and mechanical_ok),
        "mechanical_reason": mechanical_reason,
        "approval_hashes": {
            "baseline_sha256": old_sha,
            "diff_sha256": state_v2_schema.canonical_sha256(diff_obj),
            "evidence_target_sha256": evidence_sha,
        },
    }


def _validate_synthesis_approval(root: str | Path, approval, *,
                                 old_synthesis=None, new_synthesis=None,
                                 expected_hashes: dict | None = None) -> dict:
    """校验批准记录 quote/time/hash 绑定（三 hash 内联或 external_ref 等价）。"""
    errors: list[dict] = []
    if approval is None:
        err = _err("E_SYNTHESIS_APPROVAL_STALE", "current_synthesis.approved",
                   "scientific synthesis write requires explicit user approval "
                   "with quote/time/hash binding")
        return {"ok": False, "errors": [err], "expected_hashes": {}}
    expected = {}
    if old_synthesis is not None or new_synthesis is not None:
        old = old_synthesis
        new = new_synthesis
        diff_obj = _synthesis_diff_obj(old, new)
        expected = {
            "baseline_sha256": _synthesis_content_sha(old),
            "diff_sha256": state_v2_schema.canonical_sha256(diff_obj),
            "evidence_target_sha256": _evidence_target_sha(new),
        }
    if isinstance(expected_hashes, dict):
        expected.update(expected_hashes)
    binding_errors = state_v2_schema.validate_approval_binding(
        approval, expected_hashes=expected if expected else None)
    errors.extend(binding_errors)
    if isinstance(approval, dict):
        ext = approval.get("external_ref")
        if isinstance(ext, dict):
            if isinstance(ext.get("ref"), str) and ext.get("ref").strip() \
                    and isinstance(ext.get("sha256"), str):
                try:
                    ext_path = _resolve_under_root(root, ext["ref"])
                except ValueError as exc:
                    errors.append(_err(
                        state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                        "current_synthesis.approved.external_ref.ref",
                        f"external approval record must stay within project "
                        f"root: {exc}"))
                    ext_path = None
                if ext_path is not None and not ext_path.is_file():
                    errors.append(_err(
                        state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                        "current_synthesis.approved.external_ref.ref",
                        f"external approval record cannot be resolved: "
                        f"{ext['ref']!r}"))
                elif ext_path is not None:
                    actual = state_v2_schema.sha256_hex(ext_path.read_bytes())
                    if actual != ext.get("sha256"):
                        errors.append(_err(
                            state_v2_schema.E_SYNTHESIS_APPROVAL_STALE,
                            "current_synthesis.approved.external_ref.sha256",
                            "external_ref.sha256 does not match referenced "
                            "approval record bytes"))
    return {"ok": not errors, "errors": errors,
            "expected_hashes": expected}


def _append_write_log(root: str | Path, entry: dict) -> dict | None:
    """Append-only 操作日志（canonical `.physgo-tmp/write-log.jsonl`）。"""
    try:
        physgo = pc.physgo_dir(root)
        if not physgo.is_dir():
            return None
        tmp_dir = physgo / ".physgo-tmp"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        try:
            import os
            os.chmod(tmp_dir, 0o700)
        except OSError:
            pass
        record = dict(entry)
        record.setdefault("at", _now_iso())
        record["entry_sha256"] = state_v2_schema.canonical_sha256(record)
        line = state_v2_schema.canonical_json(record) + "\n"
        log_path = Path(root) / WRITE_LOG_RELPATH
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
            try:
                import os
                os.fsync(fh.fileno())
                os.chmod(log_path, 0o600)
            except OSError:
                pass
        return {"path": str(log_path), "entry_sha256": record["entry_sha256"]}
    except OSError:
        return None


def _state_write_failure(code: str, message: str, *, new_sha256: str | None,
                         mirror_pending: bool) -> dict:
    return {
        "committed": False,
        "ok": False,
        "error_code": code,
        "error": message,
        "new_sha256": new_sha256,
        "mirror_sync_pending": mirror_pending,
        "log": None,
    }


@_locked
def apply_current_synthesis(root: str | Path, new_synthesis, *,
                            expected_revision, approval=None,
                            mechanical: bool = False,
                            actor: str = "state_ops",
                            mechanical_kind: str | None = None) -> dict:
    """应用 current_synthesis 写入（M02/F01 J0/J1 分界；只写 state/STATE）。

    科学内容变更需带 quote/time/三 hash 绑定批准（缺/旧基线/重放 fail-closed
    零写）；机械刷新仅允许日期/索引/引用/evidence_status 且不得沿用旧批准。
    提交前失败保持 J0/旧 STATE/旧 pending；JSON J1 提交后仅 MD 失败保持 J1
    并只对 J1 标 `mirror_sync_pending`，不回滚 J1、不报成功。
    """
    state_file = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    try:
        old_state = load_state(root)
    except ValueError as exc:
        return _state_write_failure("E_STATE_SCHEMA_INVALID", str(exc),
                                    new_sha256=None, mirror_pending=False)
    old_state_bytes = state_file.read_bytes() if state_file.is_file() else None
    old_pending = bool(old_state.get("mirror_sync_pending"))
    old_rev = _state_revision(old_state)
    old_file_sha = (state_v2_schema.sha256_hex(old_state_bytes)
                    if old_state_bytes is not None else None)
    old_content_sha = state_v2_schema.canonical_sha256(old_state)
    rev_ok = (
        expected_revision == old_rev
        and not (isinstance(expected_revision, bool)
                 and not isinstance(old_rev, bool))
        if isinstance(expected_revision, int) and not isinstance(expected_revision, bool)
        else isinstance(expected_revision, str)
        and expected_revision in {old_file_sha, old_content_sha}
    )
    if expected_revision is True or expected_revision is False:
        rev_ok = False
    if not rev_ok:
        return _state_write_failure(
            "revision_conflict",
            f"state revision mismatch: expected {expected_revision!r}, "
            f"current {old_rev!r}", new_sha256=None,
            mirror_pending=old_pending)
    if not isinstance(new_synthesis, dict):
        return _state_write_failure(
            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
            "new_synthesis must be a JSON object", new_sha256=None,
            mirror_pending=old_pending)
    new = copy.deepcopy(new_synthesis)
    old_syn = old_state.get("current_synthesis")
    new_sha = _synthesis_content_sha(new)

    approval_obj = approval
    if approval_obj is not None and new.get("approved") is not None \
            and approval_obj != new.get("approved"):
        return _state_write_failure(
            state_v2_schema.E_SYNTHESIS_APPROVAL_STALE,
            "conflicting approval argument and new_synthesis.approved "
            "(dual approval ambiguity)", new_sha256=new_sha,
            mirror_pending=old_pending)
    if approval_obj is None:
        approval_obj = new.get("approved")

    if mechanical:
        if new.get("approved") is not None:
            return _state_write_failure(
                state_v2_schema.E_SYNTHESIS_APPROVAL_STALE,
                "mechanical refresh must not reuse or create approval",
                new_sha256=new_sha, mirror_pending=old_pending)
        mech_ok, reason = _mechanical_only(old_syn, new)
        if not mech_ok:
            code = (state_v2_schema.E_SYNTHESIS_APPROVAL_STALE
                    if reason and "evidence targets" in reason
                    else state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID)
            return _state_write_failure(code, reason or "mechanical change forbidden",
                                        new_sha256=new_sha,
                                        mirror_pending=old_pending)
    else:
        diff = compute_synthesis_diff(root, new)
        if diff["approval_required"]:
            if approval_obj is None:
                return _state_write_failure(
                    state_v2_schema.E_SYNTHESIS_APPROVAL_STALE,
                    "approval required for scientific current_synthesis content "
                    "change", new_sha256=new_sha,
                    mirror_pending=old_pending)
            approval_result = _validate_synthesis_approval(
                root, approval_obj, old_synthesis=old_syn,
                new_synthesis=new)
            if not approval_result["ok"]:
                first = approval_result["errors"][0]
                return _state_write_failure(
                    first["code"], first["message"], new_sha256=new_sha,
                    mirror_pending=old_pending)
            if approval is not None and new.get("approved") is None:
                new["approved"] = copy.deepcopy(approval)

    # 构造候选 J1，校验结构/语义后才允许写盘（提交前失败保持 J0）
    state = copy.deepcopy(old_state)
    state["current_synthesis"] = new
    state.pop("mirror_sync_pending", None)
    state.pop("mirror_sync_pending_at", None)
    new_rev = old_rev + 1
    state[STATE_REVISION_FIELD] = new_rev
    v2_result = state_v2_schema.validate_state_v2(state)
    if v2_result["errors"]:
        first = v2_result["errors"][0]
        return _state_write_failure(first["code"], first["message"],
                                    new_sha256=new_sha,
                                    mirror_pending=old_pending)
    synth_result = validate_current_synthesis(root, state, new)
    if synth_result["errors"]:
        first = synth_result["errors"][0]
        return _state_write_failure(first["code"], first["message"],
                                    new_sha256=new_sha,
                                    mirror_pending=old_pending)
    try:
        rendered_lines = render_state_md(root, state)
    except Exception as exc:  # noqa: BLE001 - render failure stays J0
        return _state_write_failure(
            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
            f"STATE.md render failed: {type(exc).__name__}: {exc}",
            new_sha256=new_sha, mirror_pending=old_pending)

    # JSON J0→J1 提交（提交前/回读失败保持 J0）
    try:
        save_state(root, state)
    except Exception as exc:  # noqa: BLE001
        return _state_write_failure(
            getattr(exc, "error_code", None) or "write_failed",
            f"state.json commit failed: {type(exc).__name__}: {exc}",
            new_sha256=new_sha, mirror_pending=old_pending)
    try:
        persisted = pc.read_state_json(root)
        if not isinstance(persisted, dict) \
                or persisted.get("current_synthesis") != new \
                or persisted.get(STATE_REVISION_FIELD) != new_rev:
            raise ValueError("state.json readback mismatch")
    except Exception as exc:  # noqa: BLE001 - pre-commit readback -> restore J0
        try:
            if old_state_bytes is None:
                state_file.unlink(missing_ok=True)
            else:
                atomic_io.write_text_atomic(state_file, old_state_bytes.decode("utf-8"))
        except Exception:  # noqa: BLE001
            pass
        return _state_write_failure(
            "write_readback_mismatch",
            f"state.json readback failed (restored J0): {exc}",
            new_sha256=new_sha, mirror_pending=old_pending)

    j1 = pc.read_state_json(root) or state
    operation = (f"mechanical_refresh:{mechanical_kind}"
                 if mechanical and mechanical_kind else
                 ("current_synthesis_mechanical" if mechanical
                  else "current_synthesis"))
    log_entry = {
        "target": "state_current_synthesis",
        "relpath": f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}",
        "section": "current_synthesis",
        "before_sha256": old_file_sha,
        "after_sha256": state_v2_schema.sha256_hex(state_file.read_bytes()),
        "backup": None,
        "actor": actor,
        "plan_id": None,
        "operation": operation,
        "result": "committed",
        "synthesis_before_sha256": _synthesis_content_sha(old_syn),
        "synthesis_after_sha256": new_sha,
        "state_revision": new_rev,
    }

    # 写 STATE.md（J1 已提交；MD 写/回读失败绝不回滚 J1，仅对 J1 标 pending）
    md_error = None
    expected_text = "\n".join(rendered_lines) + "\n"
    try:
        _write_state_md(root, rendered_lines)
        try:
            actual_text = (pc.physgo_dir(root) / pc.STATE_MD_FILENAME).read_text(
                encoding="utf-8")
        except OSError as exc:
            actual_text = None
            md_error = f"STATE.md readback failed: {exc}"
        if md_error is None and actual_text != expected_text:
            md_error = "STATE.md readback mismatch"
    except Exception as exc:  # noqa: BLE001
        md_error = f"STATE.md write failed: {type(exc).__name__}: {exc}"
    if md_error is not None:
        try:
            _mark_mirror_pending(root, j1)
        except Exception:  # noqa: BLE001
            pass
        log_entry["result"] = "mirror_sync_pending"
        log_entry["error"] = md_error
        log = _append_write_log(root, log_entry)
        return {
            "committed": True,
            "ok": False,
            "error_code": "mirror_sync_pending",
            "error": md_error,
            "new_sha256": new_sha,
            "mirror_sync_pending": True,
            "log": log,
            "state_revision": new_rev,
            "warnings": ["JSON J1 committed; STATE.md pending sync; "
                         "J1 not rolled back; not a success"],
        }
    log = _append_write_log(root, log_entry)
    if log is None:
        return {
            "committed": True,
            "ok": False,
            "error_code": "write_log_failed",
            "error": "atomic write succeeded but operation log append failed",
            "new_sha256": new_sha,
            "mirror_sync_pending": False,
            "log": None,
            "state_revision": new_rev,
            "warnings": ["state/STATE written; operation log append failed"],
        }
    return {
        "committed": True,
        "ok": True,
        "new_sha256": new_sha,
        "mirror_sync_pending": False,
        "log": log,
        "state_revision": new_rev,
        "resolved_refs": synth_result["resolved_refs"],
        "warnings": synth_result["warnings"],
    }


def _deep_merge_mechanical(target: dict, updates: dict) -> None:
    for key, value in updates.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            _deep_merge_mechanical(target[key], value)
        else:
            target[key] = copy.deepcopy(value)


def mechanical_refresh(root: str | Path, kind: str, *, expected_revision,
                       updates: dict | None = None, date: str | None = None,
                       actor: str = "state_ops") -> dict:
    """机械刷新：仅日期/索引/引用/evidence_status，写自动操作日志。"""
    if kind not in ("date", "index", "ref", "refs", "mirror", "refresh"):
        return _state_write_failure(
            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
            f"unsupported mechanical_refresh kind: {kind!r}",
            new_sha256=None, mirror_pending=False)
    state = load_state(root)
    old = state.get("current_synthesis")
    if not isinstance(old, dict):
        return _state_write_failure(
            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
            "no current_synthesis exists for mechanical_refresh",
            new_sha256=None, mirror_pending=mirror_sync_pending(root))
    new = copy.deepcopy(old)
    new.pop("approved", None)  # 机械刷新不得沿用旧批准
    new["updated_at"] = _now_iso()
    new["updated_by"] = actor
    if kind == "date":
        method = new.get("method")
        if isinstance(method, dict):
            method["date"] = date or datetime.date.today().isoformat()
    if isinstance(updates, dict):
        _deep_merge_mechanical(new, updates)
    result = apply_current_synthesis(
        root, new, expected_revision=expected_revision, mechanical=True,
        actor=actor, mechanical_kind=kind)
    if isinstance(result, dict) and result.get("log"):
        result["log"]["operation"] = f"mechanical_refresh:{kind}"
    return result


@_locked
@_archive_safe
def state_patch(root: str | Path, pairs: list) -> dict:
    """patch "Field" "Value" ...：更新 STATE.md 机器镜像区 + state.json。

    pairs 接受 [F,V,F,V,...] 平坦列表或 [(F,V),...] 元组列表。
    """
    if not pairs:
        raise ValueError("state patch requires FIELD VALUE pairs")
    if isinstance(pairs[0], (list, tuple)):
        flat = [item for pair in pairs for item in pair]
    else:
        flat = list(pairs)
    if len(flat) % 2 != 0:
        raise ValueError("state patch requires FIELD VALUE pairs (even count)")
    field_pairs = list(zip(flat[0::2], flat[1::2]))
    state = load_state(root)
    lines = _read_state_md(root)
    if lines is None:
        raise ValueError(f"missing {pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}")
    updated = []
    for field, value in field_pairs:
        # D4 S2-③（v0.4.0 模拟）：dot 路径写入 list/dict 字段时自动解析 JSON 值，
        # 避免把对象/数组写成字符串破坏 schema（如 propagated_uncertainties）
        if isinstance(value, str) and value[:1] in ("{", "["):
            try:
                value = json.loads(value)
            except ValueError:
                pass  # 非 JSON 字符串保持原样
        # 0.9.6-b4：open_questions / pending_todos = 整体替换 + STATE.md 镜像投影
        # （取代旧"只写 state.json"的 dot-path patch；save-work 唯一写口同步更新）。
        # 在单次 patch 的同一原子落盘内完成（不调 _state_set_list，防双写交错）。
        if field in ("open_questions", "pending_todos"):
            section = ("Open Questions" if field == "open_questions"
                       else "Pending Todos")
            render = question_bullet if field == "open_questions" else todo_bullet
            if not isinstance(value, list):
                raise ValueError(f"state patch {field}: 需要 JSON 字符串数组，"
                                 f"如 '{field} [\"问题1\",\"问题2\"]'")
            new_items = []
            for item in value:
                try:
                    text = _list_item_text(item)
                except ValueError as exc:
                    raise ValueError(f"{field} 条目非法：{exc}") from None
                if not text.strip():
                    raise ValueError(f"{field} 含空白条目（不允许）")
                new_items.append(text)
            old_raw = state.get(field)
            old_items = old_raw if isinstance(old_raw, list) else []
            old_texts = set()
            for old in old_items:
                try:
                    old_texts.add(_list_item_text(old))
                except ValueError:
                    continue
            state[field] = list(new_items)
            lines = _apply_set_mirror_lines(lines, section, old_texts,
                                            [render(t) for t in new_items])
            updated.append({"field": field, "json": field, "state_md": True})
            continue
        mapping = FIELD_MAP.get(field)
        if mapping is None:
            # 任意字段名（dot 路径或自由显示名）→ 只写 state.json（无镜像区则不动 STATE.md）
            if _DOT_RE.match(field):
                _dot_set(state, field, value)
                updated.append({"field": field, "json": True, "state_md": False})
            else:
                raise ValueError(f"unknown STATE.md field: {field!r}")
            continue
        dot, section, label = mapping
        _validate_patch_value(field, dot, value)
        _dot_set(state, dot, value)
        if not _replace_field_line(lines, section, label, value):
            _ensure_section(lines, section)
            _append_bullet(lines, section, f"**{label}:** {value}")
        updated.append({"field": field, "json": dot, "state_md": True})
    save_state(root, state)
    pending = False
    try:
        _write_state_md(root, lines)
    except OSError:
        # 0.9.6-b4（复核 P2-1）：镜像写失败 ≠ 整笔失败——JSON 已权威提交，
        # 与 add-decision/result-add/set-list 同一契约：记 pending 不裸抛
        # （调用方重试会重复镜像而非数据损坏；rebuild-mirror 幂等消费）
        pending = True
        _mark_mirror_pending(root, state)
    result = {"updated": updated}
    if pending:
        result["mirror_sync_pending"] = True
    return result


@_locked
@_archive_safe
def state_update(root: str | Path, field: str, value: str) -> dict:
    """`state update <field> <value>`（add-phase 用 "Last Activity"）。"""
    return state_patch(root, [field, value])


@_locked
@_archive_safe
def state_add_decision(root: str | Path, *, phase: str | None, summary: str, rationale: str) -> dict:
    from . import archive_tx
    archive_tx.assert_phase_write_allowed(root, phase)
    state = load_state(root)
    decisions = state.setdefault("decisions", [])
    if not isinstance(decisions, list):
        decisions = []
        state["decisions"] = decisions
    record = {
        "phase": phase,
        "summary": summary,
        "rationale": rationale,
        "recorded_at": _now_iso(),
    }
    # v1.1.0 Part7 S1.2：新决定创建即登记确定性稳定 entry_id（不自动修复旧缺 ID）。
    record["entry_id"] = state_v2_schema.derive_decision_entry_id(
        "decisions", len(decisions), record)
    if any(isinstance(d, dict) and d.get("entry_id") == record["entry_id"]
           for d in decisions):
        raise ValueError("E_STATE_DECISION_ENTRY_ID_DUPLICATE: "
                         f"duplicate decision entry_id: {record['entry_id']}")
    decisions.append(record)
    save_state(root, state)  # 0.9.5-b1（B4）：权威 JSON 先提交，镜像后投影
    pending = False
    try:
        lines = _read_state_md(root)
        if lines is None:
            raise OSError(f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME} missing")
        _ensure_section(lines, "Decisions")
        _placeholder_replaced(lines, "Decisions")
        _append_bullet(lines, "Decisions", decision_bullet(record))
        _write_state_md(root, lines)
    except OSError:
        # 0.9.6-b4：镜像失败不静默（json 已权威提交）→ 记 mirror_sync_pending
        # additive 标记；消费方 = state rebuild-mirror / sync-state / health 链
        pending = True
        _mark_mirror_pending(root, state)
    return {"recorded": record, "decision_count": len(decisions),
            "mirror_sync_pending": pending}


# ─── mirror_sync_pending（0.9.6-b4） ──────────────────────────────────────────


def _mark_mirror_pending(root: str | Path, state: dict) -> None:
    """写口镜像失败后的落地封装：置 additive 标记 + 原子持久化。

    JSON 权威提交在先；标记写入是第二次原子替换。若此处再失败 →
    OSError 上抛（fail-closed，绝不静默）。
    """
    state["mirror_sync_pending"] = True
    state["mirror_sync_pending_at"] = _now_iso()
    save_state(root, state)


def _clear_mirror_pending(root: str | Path) -> None:
    """rebuild-mirror --apply 成功后清除标记（幂等：无标记也安全）。"""
    state = load_state(root)
    if "mirror_sync_pending" not in state and "mirror_sync_pending_at" not in state:
        return
    state.pop("mirror_sync_pending", None)
    state.pop("mirror_sync_pending_at", None)
    save_state(root, state)


def mirror_sync_pending(root: str | Path) -> bool:
    """只读查询 state.json 内镜像待同步标记（缺失/损坏 → False，容错只读）。"""
    try:
        state = pc.read_state_json(root)
    except (OSError, ValueError):
        return False
    return bool(state and state.get("mirror_sync_pending"))


# ─── OQ/PT 整体替换写口（0.9.6-b4） ───────────────────────────────────────────


@_locked
@_archive_safe
def state_set_open_questions(root: str | Path, items: list) -> dict:
    """整体替换 open_questions（JSON 权威提交 → STATE.md 镜像投影）。

    items：字符串列表（save-work 读现值 → 全量传回，语义同旧 dot-path patch
    的数组整体替换）。set 收敛：被移除条目的旧镜像行精确删除（人工行不匹配
    则保留）；镜像失败记 mirror_sync_pending（不静默）。
    """
    return _state_set_list(root, "open_questions", "Open Questions",
                           question_bullet, items)


@_locked
@_archive_safe
def state_set_pending_todos(root: str | Path, items: list) -> dict:
    """整体替换 pending_todos（协议同 state_set_open_questions）。"""
    return _state_set_list(root, "pending_todos", "Pending Todos",
                           todo_bullet, items)


def _state_set_list(root: str | Path, key: str, section: str,
                    render, items: list) -> dict:
    if not isinstance(items, (list, tuple)):
        raise ValueError(f"{key} 需要字符串数组（list），got {type(items).__name__}")
    new_items = []
    for item in items:
        try:
            text = _list_item_text(item)
        except ValueError as exc:
            raise ValueError(f"{key} 条目非法：{exc}") from None
        if not isinstance(text, str) or not text.strip():
            raise ValueError(f"{key} 含空白条目（不允许）：{text!r}")
        new_items.append(text)
    state = load_state(root)
    old_raw = state.get(key)
    old_items = old_raw if isinstance(old_raw, list) else []
    # 旧条目 canonical 文本（容错：损坏旧条目只影响无法精确删除的镜像行，
    # 不阻断本次提交——validate/health 会报告 json 侧问题）
    old_texts = set()
    for old in old_items:
        try:
            old_texts.add(_list_item_text(old))
        except ValueError:
            continue
    state[key] = list(new_items)  # canonical 形态：字符串列表（不含 "- " 前缀）
    bullets = [render(t) for t in new_items]
    save_state(root, state)  # 权威 JSON 先提交
    pending = False
    try:
        lines = _read_state_md(root)
        if lines is None:
            raise OSError(f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME} missing")
        lines = _apply_set_mirror_lines(lines, section, old_texts, bullets)
        _write_state_md(root, lines)
    except OSError:
        pending = True
        _mark_mirror_pending(root, state)
    return {"key": key, "section": section, "items": new_items,
            "mirror_sync_pending": pending}


@_locked
@_archive_safe
def state_record_session(root: str | Path, *, stopped_at: str | None, resume_file: str | None) -> dict:
    """记录会话续接（v2.0：只写 state.json continuation.handoff，STATE.md 不再镜像）。"""
    state = load_state(root)
    handoff = state.setdefault("continuation", {}).setdefault("handoff", {})
    if stopped_at is not None:
        handoff["stopped_at"] = stopped_at
    if resume_file is not None:
        handoff["resume_file"] = resume_file
    handoff["recorded_at"] = _now_iso()
    save_state(root, state)
    return {"handoff": handoff}


def _extract_field_in_section(lines: list[str], section: str, label: str) -> str | None:
    """只在指定区内提取 `**<label>:** value` 行（避免误报区外手写 prose）。"""
    start, end = _section_bounds(lines, section)
    if start < 0:
        return None
    pattern = re.compile(r"^\*\*" + re.escape(label) + r":\*\*\s*(.*)$")
    for i in range(start + 1, end):
        m = pattern.match(lines[i].strip())
        if m:
            return m.group(1).strip()
    return None


def _label_occurrences(lines: list[str], section: str, label: str) -> int:
    """区内 `**<label>:**` 行出现次数（0 = 缺失；>1 = 重复，P1-ENG-05）。"""
    start, end = _section_bounds(lines, section)
    if start < 0:
        return 0
    pattern = re.compile(r"^\*\*" + re.escape(label) + r":\*\*")
    return sum(1 for i in range(start + 1, end)
               if pattern.match(lines[i].strip()))


def _json_str(value) -> str:
    return "none" if value is None else str(value)


def _mirror_divergences(lines: list[str], section: str, records: list,
                        render) -> list[dict]:
    """列表区镜像分叉（0.9.5-b2，A3）：json 每条 canonical 渲染必须在区内按序出现
    （有序子序列匹配）；缺失 → 分叉项。额外/手工 bullet 容忍（不报）。"""
    start, end = _section_bounds(lines, section)
    if start < 0:
        return [{"field": section, "section": section, "kind": "section_missing",
                 "state_md": "（无该区）", "state_json": f"{len(records)} 条"}]
    md = []
    for i in range(start + 1, end):
        ln = lines[i].strip()
        if ln.startswith("- ") and ln != "-":
            md.append(ln)
    out = []
    cursor = 0
    for idx, rec in enumerate(records):
        exp = render(rec)
        # 有序子序列：自上次命中后首次匹配；未命中 → 记录缺失且不推进
        # （0.9.5-b2 复核 G1：旧单趟指针在中间/头部缺失时会耗尽指针，
        # 误报后续全部记录）
        pos = cursor
        while pos < len(md) and md[pos] != exp:
            pos += 1
        if pos < len(md):
            cursor = pos + 1
        else:
            out.append({"field": f"{section}#{idx + 1}", "section": section,
                        "kind": "mirror_missing", "state_md": "（镜像缺失）",
                        "state_json": exp})
    return out


# ─── Part7 S2.1 current_synthesis 语义/证据/验收/审批校验（只读） ───────────


_SELF_REF_MARKERS = ("current_synthesis",)


def _err(code: str, path: str, message: str) -> dict:
    return {"code": code, "path": path, "message": message}


def _error_issues(errors: list[dict]) -> list[str]:
    out = []
    for err in errors:
        path = err.get("path") or ""
        if path:
            out.append(f"{err['code']}: {path}: {err['message']}")
        else:
            out.append(f"{err['code']}: {err['message']}")
    return out


def _is_truthy_flag(mapping, *keys: str) -> bool:
    if not isinstance(mapping, dict):
        return False
    return any(mapping.get(key) is True for key in keys)


def _looks_self_reference_ref(ref) -> bool:
    if not isinstance(ref, dict):
        return False
    text = " ".join(str(ref.get(k) or "") for k in ("locator", "anchor")).lower()
    return any(marker in text for marker in _SELF_REF_MARKERS)


def _split_locator(locator: str) -> tuple[str, str]:
    if "#" in locator:
        path_part, fragment = locator.split("#", 1)
        return path_part.strip(), fragment.strip()
    return locator.strip(), ""


def _resolve_under_root(root: str | Path, path_text: str) -> Path:
    root_path = Path(root).resolve()
    p = Path(path_text)
    candidate = p if p.is_absolute() else root_path / p
    try:
        resolved = candidate.resolve(strict=False)
    except OSError as exc:
        raise ValueError(f"unresolvable path {path_text!r}: {exc}") from None
    try:
        resolved.relative_to(root_path)
    except ValueError:
        raise ValueError(
            f"path {path_text!r} escapes project root {root_path}") from None
    return resolved


def _json_pointer_get(obj, dotted: str):
    """按 dotted/path 方式取 JSON 子值；缺失返回 (False, None)。"""
    token = (dotted or "").strip().lstrip("#").lstrip("/")
    if not token:
        return True, obj
    parts = [p for p in re.split(r"[./]", token) if p]
    cur = obj
    for part in parts:
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return False, None
    return True, cur


def _authoritative_result_ids(state) -> set[str]:
    ids: set[str] = set()
    if not isinstance(state, dict):
        return ids
    results = state.get("intermediate_results")
    if isinstance(results, list):
        for rec in results:
            if isinstance(rec, dict):
                for key in ("id", "entry_id"):
                    if isinstance(rec.get(key), str) and rec[key].strip():
                        ids.add(rec[key])
    history = state.get("history_index")
    if isinstance(history, dict) and isinstance(history.get("entries"), list):
        for entry in history["entries"]:
            if isinstance(entry, dict) and entry.get("list") == "intermediate_results":
                if isinstance(entry.get("entry_id"), str) and entry["entry_id"].strip():
                    ids.add(entry["entry_id"])
    archived = state.get("archived_phases")
    if isinstance(archived, dict):
        for rec in archived.values():
            if isinstance(rec, dict) and isinstance(rec.get("entry_ids"), list):
                for eid in rec["entry_ids"]:
                    if isinstance(eid, str) and eid.strip():
                        ids.add(eid)
    return ids


def _find_result_record(state, result_id: str) -> dict | None:
    if not isinstance(state, dict):
        return None
    results = state.get("intermediate_results")
    if isinstance(results, list):
        for rec in results:
            if isinstance(rec, dict) and rec.get("id") == result_id:
                return rec
    return None


def _authoritative_uncertainty_present(record) -> bool:
    if not isinstance(record, dict):
        return False
    for key in ("uncertainty", "error", "ci", "confidence_interval",
                "uncertainties", "stderr", "std"):
        if key not in record:
            continue
        value = record.get(key)
        if value is None:
            continue
        if isinstance(value, str) and not value.strip():
            continue
        if isinstance(value, (list, dict)) and not value:
            continue
        return True
    return False


def _resolve_evidence_target(root, ref: dict, state) -> tuple[bool, str | None]:
    """解析单个 evidence_ref 目标（只读）；返回 (ok, message)。"""
    kind = ref.get("kind")
    locator = str(ref.get("locator") or "")
    path_part, fragment = _split_locator(locator)
    if kind in ("summary", "context_event"):
        return True, None
    if kind == "url":
        return bool(re.match(r"^https?://\S+$", locator.strip())), \
            "evidence URL must be http(s) absolute URL"
    if kind == "observation":
        return bool(locator.strip()), "observation evidence requires locator"
    if kind == "result":
        ids = _authoritative_result_ids(state)
        candidates = {locator.strip(), path_part, fragment}
        for candidate in candidates:
            if not candidate:
                continue
            if candidate in ids:
                return True, None
            for rid in ids:
                if candidate.endswith(f"/{rid}") or candidate.endswith(f"#{rid}"):
                    return True, None
        return False, f"result evidence does not resolve to authoritative result: {locator!r}"
    if kind in ("file", "dir"):
        if not path_part:
            return False, f"{kind} evidence requires locator path"
        try:
            target = _resolve_under_root(root, path_part)
        except ValueError as exc:
            return False, f"{kind} evidence path escapes project root: {exc}"
        if kind == "file" and not target.is_file():
            return False, f"evidence file not found: {path_part}"
        if kind == "dir" and not target.is_dir():
            return False, f"evidence dir not found: {path_part}"
        sha = ref.get("sha256")
        if sha is not None and kind == "file":
            try:
                actual = state_v2_schema.sha256_hex(target.read_bytes())
            except OSError:
                return False, f"evidence file unreadable: {path_part}"
            if actual != sha:
                return False, f"evidence file sha256 mismatch: {path_part}"
        return True, None
    if kind in ("assessment", "archive"):
        if kind == "archive" and isinstance(ref.get("archive_ref"), dict):
            # 结构已由 validate_evidence_ref 校验；存在 canonical archive_ref 即可解析。
            return True, None
        if not path_part:
            return False, f"{kind} evidence requires locator or archive_ref"
        try:
            target = _resolve_under_root(root, path_part)
        except ValueError as exc:
            return False, f"{kind} evidence path escapes project root: {exc}"
        if not target.exists():
            return False, f"{kind} evidence path not found: {path_part}"
        sha = ref.get("sha256")
        if sha is not None and target.is_file():
            try:
                actual = state_v2_schema.sha256_hex(target.read_bytes())
            except OSError:
                return False, f"{kind} evidence unreadable: {path_part}"
            if actual != sha:
                return False, f"{kind} evidence sha256 mismatch: {path_part}"
        if kind == "assessment" and target.is_file() and target.suffix == ".json":
            probe = fragment or str(ref.get("anchor") or "")
            probe = probe.lstrip("#/")
            if probe.startswith("plans.") or probe.startswith("plans/"):
                data = pc.read_json_file(target)
                if data is None:
                    return False, f"assessment evidence JSON invalid: {path_part}"
                found, value = _json_pointer_get(data, probe)
                if not found or value is None:
                    return False, f"assessment evidence path missing: {probe}"
        return True, None
    return False, f"unsupported evidence_ref kind: {kind!r}"


def check_evidence_refs(root: str | Path, refs, *, state=None,
                        path: str = "evidence_refs",
                        require_authoritative: bool = True) -> dict:
    """结构 + 可解析性 + 独立权威性检查（只读，`check_evidence_refs` S2.1）。"""
    errors: list[dict] = []
    warnings: list[str] = []
    resolved: list[dict] = []
    if not isinstance(refs, list):
        return {"ok": False, "errors": [
            _err(state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED, path,
                 "evidence_refs must be a list")],
            "warnings": warnings, "resolved": resolved,
            "has_authoritative": False}
    if state is None:
        state = pc.read_state_json(root)
    for idx, ref in enumerate(refs):
        rpath = f"{path}[{idx}]"
        struct_errors = state_v2_schema.validate_evidence_ref(ref, path=rpath)
        entry = {
            "context": path,
            "path": rpath,
            "kind": ref.get("kind") if isinstance(ref, dict) else None,
            "locator": ref.get("locator") if isinstance(ref, dict) else None,
            "anchor": ref.get("anchor") if isinstance(ref, dict) else None,
            "authoritative": state_v2_schema.is_authoritative_evidence_ref(ref),
            "self_reference": _looks_self_reference_ref(ref),
            "resolved": False,
            "errors": [],
        }
        if struct_errors:
            errors.extend(struct_errors)
            entry["errors"].extend(struct_errors)
        if entry["self_reference"]:
            err = _err(state_v2_schema.E_SYNTHESIS_SELF_REFERENCE, rpath,
                       "evidence_ref self-references current_synthesis/its approval")
            errors.append(err)
            entry["errors"].append(err)
            entry["authoritative"] = False
        if not struct_errors:
            ok, message = _resolve_evidence_target(root, ref, state)
            if ok:
                entry["resolved"] = True
            else:
                err = _err(state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                           rpath, message or "evidence_ref cannot be resolved")
                errors.append(err)
                entry["errors"].append(err)
        else:
            if entry["authoritative"]:
                entry["authoritative"] = False
        if not entry["authoritative"] and not entry["self_reference"] \
                and isinstance(ref, dict) \
                and ref.get("kind") in state_v2_schema.NON_AUTHORITATIVE_EVIDENCE_REF_KINDS:
            warnings.append(f"{rpath}: non-authoritative auxiliary evidence_ref "
                            f"({ref.get('kind')}) cannot be sole evidence")
        resolved.append(entry)
    has_auth = any(e["authoritative"] and e["resolved"] for e in resolved)
    if require_authoritative and not has_auth:
        errors.append(_err(
            state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED, path,
            "at least one resolvable independent authoritative evidence/result/"
            "assessment/archive ref is required (summary/context_event/self/"
            "self-approval cannot be sole evidence)"))
    return {"ok": not errors, "errors": errors, "warnings": warnings,
            "resolved": resolved, "has_authoritative": has_auth}


def _normalize_plan_quiet(plan) -> str | None:
    if not isinstance(plan, str) or not plan.strip():
        return None
    try:
        return plan_id.canonical(plan)
    except ValueError:
        return None


def resolve_acceptance_ref(root: str | Path, phase, plan, ref, *,
                           state=None) -> dict:
    """解析 `acceptance_ref` 到权威验收链（只读；S2.1）。

    权威链（Stage1，Part1 A3 未合的 canonical stub 口径）：phase 目录 +
    可解析 PLAN 声明的 plan + `.physgo-status.json` 中 plan 级 acceptance
    （`accepted_by_user=true` 且非 stale/reopen）及可选 `close_history[]`。
    任一缺失/错绑/错版本/错证据目标/自引用 → fail-closed `{ok: False, errors}`。
    """
    errors: list[dict] = []

    def add(code: str, path: str, message: str) -> None:
        errors.append(_err(code, path, message))

    if not isinstance(ref, dict):
        return {"ok": False, "errors": [
            _err(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_INVALID,
                 "acceptance_ref", "acceptance_ref must be an object")]}
    struct_errors = state_v2_schema.validate_acceptance_ref(ref)
    if struct_errors:
        return {"ok": False, "errors": struct_errors}
    for value in ref.values():
        if isinstance(value, str) and "current_synthesis" in value.lower():
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                "acceptance_ref", "acceptance_ref must not self-reference "
                "current_synthesis/its approval")
            return {"ok": False, "errors": errors}

    phase_norm = state_v2_schema.normalize_phase_number(phase)
    plan_norm = _normalize_plan_quiet(plan)
    ref_phase = state_v2_schema.normalize_phase_number(ref.get("phase"))
    ref_plan = _normalize_plan_quiet(ref.get("plan"))
    if phase_norm is None or ref_phase != phase_norm:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.phase",
            f"acceptance_ref.phase {ref.get('phase')!r} does not match "
            f"phase {phase!r}")
    if plan_norm is None or ref_plan != plan_norm:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.plan",
            f"acceptance_ref.plan {ref.get('plan')!r} does not match "
            f"plan {plan!r}")
    if errors:
        return {"ok": False, "errors": errors}

    info = pc.find_phase(root, phase_norm)
    if info is None:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.phase", f"phase {phase_norm!r} not found")
        return {"ok": False, "errors": errors}
    from . import plan_parser, status_ops

    declared = plan_parser.check_declared_plan(root, phase_norm, plan_norm)
    if not declared.get("ok"):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.plan",
            f"no authoritative PLAN declaration for {plan_norm!r}: "
            f"{declared.get('error_code') or declared.get('error')}")
        return {"ok": False, "errors": errors}

    phase_dir = Path(root) / info["phase_dir"]
    status_path = phase_dir / status_ops.PHASE_STATUS_FILENAME
    if not status_path.is_file():
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", f"authoritative status/acceptance record missing: "
            f"{info['phase_dir']}/{status_ops.PHASE_STATUS_FILENAME}")
        return {"ok": False, "errors": errors}
    try:
        status = status_ops.read_phase_status(root, phase_norm)
    except Exception:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", "authoritative status file is corrupt")
        return {"ok": False, "errors": errors}
    if _is_truthy_flag(status, "reopened", "reopen", "phase_reopened"):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", "phase acceptance chain is reopened")
        return {"ok": False, "errors": errors}
    plans = status.get("plans") if isinstance(status.get("plans"), dict) else {}
    entry = plans.get(plan_norm)
    if not isinstance(entry, dict):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", f"no plan acceptance record for {plan_norm!r}")
        return {"ok": False, "errors": errors}
    if _is_truthy_flag(entry, "reopened", "reopen"):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.plan", "plan acceptance chain is reopened")
        return {"ok": False, "errors": errors}
    acc = entry.get("acceptance")
    if not isinstance(acc, dict):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", f"plan {plan_norm!r} has no acceptance record")
        return {"ok": False, "errors": errors}
    if acc.get("accepted_by_user") is not True:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", f"plan {plan_norm!r} is not accepted_by_user")
        return {"ok": False, "errors": errors}
    if _is_truthy_flag(acc, "stale", "reopened", "reopen"):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref", f"plan {plan_norm!r} acceptance is stale/reopened")
        return {"ok": False, "errors": errors}

    close_entries: list[dict] = []
    for source in (status, entry):
        for key in ("close_history", "close_history_entries"):
            value = source.get(key) if isinstance(source, dict) else None
            if isinstance(value, list):
                close_entries.extend(c for c in value if isinstance(c, dict))
    matching = [c for c in close_entries
                if c.get("close_id") == ref.get("close_id")]
    if len(matching) > 1:
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.close_id",
            f"ambiguous close_history entries for close_id {ref.get('close_id')!r}")
        return {"ok": False, "errors": errors}
    acc_close_id = acc.get("close_id")
    if acc_close_id is not None and acc_close_id != ref.get("close_id"):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.close_id",
            f"acceptance close_id {acc_close_id!r} does not match "
            f"{ref.get('close_id')!r}")
        return {"ok": False, "errors": errors}
    if matching:
        chain = matching[0]
        chain_plan = chain.get("plan", chain.get("plan_key", chain.get("plan_id")))
        if chain_plan is not None and _normalize_plan_quiet(chain_plan) != plan_norm:
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                "acceptance_ref.close_id",
                f"close_history plan {chain_plan!r} does not match {plan_norm!r}")
            return {"ok": False, "errors": errors}
        if _is_truthy_flag(chain, "stale", "reopened", "reopen"):
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                "acceptance_ref.close_id",
                "close_history entry is stale/reopened")
            return {"ok": False, "errors": errors}
    else:
        if acc_close_id != ref.get("close_id"):
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                "acceptance_ref.close_id",
                f"close_id {ref.get('close_id')!r} not resolved in "
                f"authoritative acceptance/close chain")
            return {"ok": False, "errors": errors}
        chain = acc
    for field in ("result_id", "result_version", "evidence_target_sha256",
                  "acceptance_sha256"):
        if field not in chain or chain.get(field) is None:
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                f"acceptance_ref.{field}",
                f"authoritative acceptance chain missing {field}")
            continue
        if chain.get(field) != ref.get(field):
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                f"acceptance_ref.{field}",
                f"acceptance_ref.{field} {ref.get(field)!r} does not match "
                f"authoritative chain {chain.get(field)!r}")
        if chain is not acc and field in acc and acc.get(field) is not None \
                and acc.get(field) != chain.get(field):
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                f"acceptance_ref.{field}",
                f"plan acceptance and close_history disagree on {field}")
    if state is None:
        state = pc.read_state_json(root) or {}
    result_id = ref.get("result_id")
    if result_id not in _authoritative_result_ids(state):
        add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
            "acceptance_ref.result_id",
            f"result_id {result_id!r} does not match an authoritative result")
    result_rec = _find_result_record(state, result_id)
    if isinstance(result_rec, dict):
        for version_key in ("version", "result_version"):
            if version_key in result_rec and result_rec.get(version_key) is not None:
                if result_rec.get(version_key) != ref.get("result_version"):
                    add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                        "acceptance_ref.result_version",
                        f"result_version {ref.get('result_version')!r} does not "
                        f"match authoritative result {result_rec.get(version_key)!r}")
        if result_rec.get("evidence_target_sha256") is not None \
                and result_rec.get("evidence_target_sha256") \
                != ref.get("evidence_target_sha256"):
            add(state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_MISMATCH,
                "acceptance_ref.evidence_target_sha256",
                "evidence_target_sha256 does not match authoritative result")
    return {"ok": not errors, "errors": errors}


def _validate_selected_result(root, state, row: dict, rpath: str,
                             errors: list[dict], warnings: list[str],
                             resolved_refs: dict, synthesis: dict) -> None:
    rid = row.get("result_id")
    result_rec = None
    if not isinstance(rid, str) or not rid.strip():
        pass  # 结构校验已报
    else:
        result_rec = _find_result_record(state, rid)
        if rid not in _authoritative_result_ids(state):
            errors.append(_err(
                state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                f"{rpath}.result_id",
                f"selected_results.result_id {rid!r} does not match an "
                f"authoritative result"))
            resolved_refs["results"][rid] = {"found": False}
        else:
            resolved_refs["results"][rid] = {
                "found": True, "active": result_rec is not None}

    refs = row.get("evidence_refs")
    if not isinstance(refs, list) or not refs:
        errors.append(_err(
            state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
            f"{rpath}.evidence_refs",
            "selected_results requires non-empty evidence_refs with at least "
            "one resolvable independent authoritative ref"))
    else:
        checked = check_evidence_refs(root, refs, state=state,
                                      path=f"{rpath}.evidence_refs")
        errors.extend(checked["errors"])
        warnings.extend(checked["warnings"])
        resolved_refs["evidence_refs"].extend(checked["resolved"])

    claim_kind = row.get("claim_kind")
    if claim_kind == "numeric":
        value = row.get("value")
        if "value" not in row or value is None:
            errors.append(_err(
                state_v2_schema.E_SYNTHESIS_NUMERIC_VALUE_REQUIRED,
                f"{rpath}.value", "numeric claim requires value"))
        elif isinstance(value, bool) or not isinstance(value, (int, float)):
            errors.append(_err(
                state_v2_schema.E_SYNTHESIS_NUMERIC_VALUE_REQUIRED,
                f"{rpath}.value", f"numeric claim value must be a number, "
                f"got {value!r}"))
        dimensionless = False
        if isinstance(result_rec, dict):
            if result_rec.get("dimensional") is False:
                dimensionless = True
            for key in ("units", "unit"):
                if key in result_rec:
                    auth_units = result_rec.get(key)
                    if auth_units is None or (
                            isinstance(auth_units, str)
                            and auth_units.strip() in ("", "1", "dimensionless")):
                        dimensionless = True
                    break
        if not dimensionless and not (
                isinstance(row.get("unit"), str) and row.get("unit").strip()):
            errors.append(_err(
                state_v2_schema.E_SYNTHESIS_NUMERIC_VALUE_REQUIRED,
                f"{rpath}.unit",
                "numeric dimensional claim requires unit"))
        auth_unc = _authoritative_uncertainty_present(result_rec)
        unc_present = (
            "uncertainty" in row and row.get("uncertainty") is not None
            and not (isinstance(row.get("uncertainty"), str)
                     and not row.get("uncertainty").strip()))
        unc_status = row.get("uncertainty_status")
        if auth_unc:
            if not unc_present:
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_UNCERTAINTY_REQUIRED,
                    f"{rpath}.uncertainty",
                    "authoritative result reports uncertainty; numeric claim "
                    "must provide uncertainty"))
            if unc_status != "reported":
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_UNCERTAINTY_REQUIRED,
                    f"{rpath}.uncertainty_status",
                    "authoritative uncertainty requires uncertainty_status=reported"))
        else:
            if unc_present:
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                    f"{rpath}.uncertainty",
                    "uncertainty declared but authoritative result reports none "
                    "(must not fabricate)"))
            if unc_status != "not_reported":
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_UNCERTAINTY_REQUIRED,
                    f"{rpath}.uncertainty_status",
                    "numeric claim without authoritative uncertainty must "
                    "explicitly set uncertainty_status=not_reported"))

    status_val = row.get("status")
    acceptance_ref = row.get("acceptance_ref")
    key = rid if isinstance(rid, str) and rid else f"#{rpath}"
    if status_val == "accepted":
        if acceptance_ref is None:
            err = _err(
                state_v2_schema.E_SYNTHESIS_ACCEPTANCE_REF_INVALID,
                f"{rpath}.acceptance_ref",
                "selected_results.status=accepted requires acceptance_ref "
                "(approved never substitutes for acceptance_ref)")
            errors.append(err)
            resolved_refs["acceptance_refs"][key] = {
                "ok": False, "errors": [err], "missing": True}
        else:
            struct_errs = state_v2_schema.validate_acceptance_ref(
                acceptance_ref, path=f"{rpath}.acceptance_ref")
            if isinstance(acceptance_ref, dict) \
                    and isinstance(acceptance_ref.get("phase"), str) \
                    and isinstance(acceptance_ref.get("plan"), str):
                rr = resolve_acceptance_ref(
                    root, acceptance_ref.get("phase"),
                    acceptance_ref.get("plan"), acceptance_ref,
                    state=state)
                if rr["ok"] and isinstance(acceptance_ref.get("acceptance_sha256"), str):
                    self_hashes = {
                        state_v2_schema.canonical_sha256(synthesis),
                        state_v2_schema.canonical_sha256(state),
                    }
                    if acceptance_ref["acceptance_sha256"] in self_hashes:
                        rr = {"ok": False, "errors": [_err(
                            state_v2_schema.E_SYNTHESIS_SELF_REFERENCE,
                            f"{rpath}.acceptance_ref.acceptance_sha256",
                            "acceptance_ref binds current_synthesis/state itself")]}
                if struct_errs:
                    errors.extend(struct_errs)
                errors.extend(rr["errors"])
                resolved_refs["acceptance_refs"][key] = {
                    "ok": bool(rr["ok"] and not struct_errs),
                    "errors": list(struct_errs) + list(rr["errors"]),
                    "ref": acceptance_ref}
            else:
                errors.extend(struct_errs)
                resolved_refs["acceptance_refs"][key] = {
                    "ok": False, "errors": struct_errs, "ref": acceptance_ref}
    elif acceptance_ref is not None:
        struct_errs = state_v2_schema.validate_acceptance_ref(
            acceptance_ref, path=f"{rpath}.acceptance_ref")
        errors.extend(struct_errs)
        resolved_refs["acceptance_refs"][key] = {
            "ok": False, "errors": struct_errs, "status": status_val,
            "not_applicable": True}


def validate_current_synthesis(root: str | Path, state: dict,
                               synthesis, *, expected_hashes: dict | None = None,
                               phase_status_lookup=None) -> dict:
    """校验 `current_synthesis` 语义（M03；只读、不改 state）。

    返回 `{errors, warnings, resolved_refs}`；errors 为带 `code/path/message`
    的列表。binding 失败 fail-closed；本函数不写盘。
    """
    _ = phase_status_lookup
    errors: list[dict] = []
    warnings: list[str] = []
    resolved_refs: dict = {
        "evidence_refs": [], "acceptance_refs": {},
        "results": {}, "approved": None,
    }
    if synthesis is None:
        return {"errors": errors, "warnings": warnings,
                "resolved_refs": resolved_refs}
    if not isinstance(synthesis, dict):
        return {"errors": [_err(
            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
            "current_synthesis", "current_synthesis must be an object")],
            "warnings": warnings, "resolved_refs": resolved_refs}
    if state is None:
        state = pc.read_state_json(root) or {}
    elif not isinstance(state, dict):
        state = {}

    structural = state_v2_schema.validate_synthesis_structure(synthesis)
    errors.extend(structural["errors"])

    # approval 绑定（内联三 hash 或 external_ref 等价路径；缺/歧义 fail-closed）
    approved = synthesis.get("approved")
    if approved is not None:
        app_errors = state_v2_schema.validate_approval_binding(
            approved, expected_hashes=expected_hashes)
        errors.extend(app_errors)
        app_info = {"path": None, "ok": False, "hashes": None}
        if isinstance(approved, dict):
            ext = approved.get("external_ref")
            if isinstance(ext, dict):
                app_info["path"] = "external_ref"
                app_info["hashes"] = {
                    f: ext.get(f) for f in state_v2_schema.APPROVAL_HASH_FIELDS}
                if isinstance(ext.get("ref"), str) and ext.get("ref").strip() \
                        and isinstance(ext.get("sha256"), str):
                    try:
                        ext_path = _resolve_under_root(root, ext["ref"])
                    except ValueError as exc:
                        errors.append(_err(
                            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                            "current_synthesis.approved.external_ref.ref",
                            f"external approval record must stay within "
                            f"project root: {exc}"))
                        ext_path = None
                    if ext_path is not None and ext_path.is_file():
                        actual = state_v2_schema.sha256_hex(ext_path.read_bytes())
                        if actual != ext.get("sha256"):
                            errors.append(_err(
                                state_v2_schema.E_SYNTHESIS_APPROVAL_STALE,
                                "current_synthesis.approved.external_ref.sha256",
                                "external_ref.sha256 does not match referenced "
                                "approval record bytes"))
                        else:
                            app_info["ok"] = True
                            app_info["ref"] = ext["ref"]
                    elif ext_path is not None:
                        errors.append(_err(
                            state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                            "current_synthesis.approved.external_ref.ref",
                            f"external approval record cannot be resolved: "
                            f"{ext['ref']!r}"))
            else:
                app_info["path"] = "inline"
                app_info["hashes"] = {
                    f: approved.get(f)
                    for f in state_v2_schema.APPROVAL_HASH_FIELDS}
                app_info["ok"] = not app_errors
        resolved_refs["approved"] = app_info

    # method
    method = synthesis.get("method")
    if isinstance(method, dict):
        mpath = "current_synthesis.method"
        refs = method.get("evidence_refs")
        if not isinstance(refs, list) or not refs:
            errors.append(_err(
                state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                f"{mpath}.evidence_refs",
                "method requires non-empty authoritative evidence_refs"))
        else:
            checked = check_evidence_refs(root, refs, state=state,
                                          path=f"{mpath}.evidence_refs")
            errors.extend(checked["errors"])
            warnings.extend(checked["warnings"])
            resolved_refs["evidence_refs"].extend(checked["resolved"])
        decision_ref = method.get("decision_ref")
        if isinstance(decision_ref, (dict, list, tuple)) or (
                isinstance(decision_ref, str)
                and decision_ref.strip().startswith("(")):
            parsed = state_v2_schema.parse_discussion_ref(decision_ref, None)
            if "errors" in parsed or parsed.get("error_code"):
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_DISCUSSION_REF_INVALID,
                    f"{mpath}.decision_ref",
                    parsed.get("error") or "invalid discussion composite ref"))

    # code / data
    for field in ("code", "data"):
        rows = synthesis.get(field)
        if not isinstance(rows, list):
            continue
        for idx, row in enumerate(rows):
            if not isinstance(row, dict):
                continue
            rpath = f"current_synthesis.{field}[{idx}]"
            refs = row.get("evidence_refs")
            if not isinstance(refs, list) or not refs:
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                    f"{rpath}.evidence_refs",
                    f"{field} entry requires non-empty authoritative evidence_refs"))
            else:
                checked = check_evidence_refs(root, refs, state=state,
                                              path=f"{rpath}.evidence_refs")
                errors.extend(checked["errors"])
                warnings.extend(checked["warnings"])
                resolved_refs["evidence_refs"].extend(checked["resolved"])

    # selected_results
    selected = synthesis.get("selected_results")
    if isinstance(selected, list):
        seen_rids: set[str] = set()
        for idx, row in enumerate(selected):
            if not isinstance(row, dict):
                continue
            rpath = f"current_synthesis.selected_results[{idx}]"
            rid = row.get("result_id")
            if isinstance(rid, str) and rid:
                if rid in seen_rids:
                    errors.append(_err(
                        state_v2_schema.E_SYNTHESIS_SCHEMA_INVALID,
                        f"{rpath}.result_id",
                        f"duplicate selected_results.result_id: {rid}"))
                seen_rids.add(rid)
            _validate_selected_result(root, state, row, rpath, errors,
                                      warnings, resolved_refs, synthesis)

    # active_decisions（discussion_ref 必须是 composite；非证据）
    active = synthesis.get("active_decisions")
    if isinstance(active, list):
        for idx, row in enumerate(active):
            if not isinstance(row, dict):
                continue
            rpath = f"current_synthesis.active_decisions[{idx}]"
            dr = row.get("discussion_ref")
            if dr is not None:
                parsed = state_v2_schema.parse_discussion_ref(dr, None)
                if "errors" in parsed or parsed.get("error_code"):
                    errors.append(_err(
                        state_v2_schema.E_SYNTHESIS_DISCUSSION_REF_INVALID,
                        f"{rpath}.discussion_ref",
                        parsed.get("error")
                        or "discussion_ref must be composite (phase,id)"))
            refs = row.get("evidence_refs")
            if not isinstance(refs, list) or not refs:
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                    f"{rpath}.evidence_refs",
                    "active_decisions requires non-empty authoritative "
                    "evidence_refs (discussion_ref is not evidence)"))
            else:
                checked = check_evidence_refs(root, refs, state=state,
                                              path=f"{rpath}.evidence_refs")
                errors.extend(checked["errors"])
                warnings.extend(checked["warnings"])
                resolved_refs["evidence_refs"].extend(checked["resolved"])

    # limits_and_unresolved
    limits = synthesis.get("limits_and_unresolved")
    if isinstance(limits, list):
        for idx, row in enumerate(limits):
            if not isinstance(row, dict):
                continue
            rpath = f"current_synthesis.limits_and_unresolved[{idx}]"
            refs = row.get("refs")
            if not isinstance(refs, list) or not refs:
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                    f"{rpath}.refs",
                    "limits_and_unresolved requires non-empty authoritative refs"))
            else:
                checked = check_evidence_refs(root, refs, state=state,
                                              path=f"{rpath}.refs")
                errors.extend(checked["errors"])
                warnings.extend(checked["warnings"])
                resolved_refs["evidence_refs"].extend(checked["resolved"])

    # negative_results（ref 指针必需；非 summary/event 唯一证据）
    negatives = synthesis.get("negative_results")
    if isinstance(negatives, list):
        for idx, row in enumerate(negatives):
            if not isinstance(row, dict):
                continue
            rpath = f"current_synthesis.negative_results[{idx}]"
            ref = row.get("ref")
            if isinstance(ref, dict):
                checked = check_evidence_refs(root, [ref], state=state,
                                              path=f"{rpath}.ref")
                errors.extend(checked["errors"])
                warnings.extend(checked["warnings"])
                resolved_refs["evidence_refs"].extend(checked["resolved"])
            elif not (isinstance(ref, str) and ref.strip()):
                errors.append(_err(
                    state_v2_schema.E_SYNTHESIS_EVIDENCE_REQUIRED,
                    f"{rpath}.ref",
                    "negative_results requires a non-empty evidence/archive/"
                    "CONTEXT pointer ref"))

    return {"errors": errors, "warnings": warnings,
            "resolved_refs": resolved_refs}


# ─── Part7 S3.1 STATE.md 单渲染器（5 固定区/8 标签 + additive 当前认识区） ───


CURRENT_SYNTHESIS_SECTION = "当前认识（Current Synthesis）"
_CP_LABEL_ORDER = (
    "Current Phase", "Current Phase Name", "Total Phases", "Current Plan",
    "Total Plans in Phase", "Status", "Last Activity",
    "Last Activity Description",
)
_SYNTHESIS_SUBHEADINGS = (
    "### 方法", "### 代码位置", "### 数据位置", "### 选定结果",
    "### 活跃决策", "### 限制与未决", "### 负结果",
)
_SYNTHESIS_BULLET_TAG_RE = re.compile(
    r"^- \[(selected|provisional|superseded|current|archived|accepted|"
    r"supported|retracted|open|resolved|active|status-error|unverified)\] ")
_SYNTHESIS_MACHINE_META_KEYS = frozenset({
    "entry_id", "date", "phase", "decision_ref", "refs", "ref", "claim_kind",
    "evidence_status", "content_sha256", "manifest_sha256",
    "acceptance_ref", "discussion_ref", "uncertainty_status", "value",
    "unit", "uncertainty",
})
_SYNTHESIS_METHOD_META_KEYS = frozenset(
    {"entry_id", "date", "decision_ref", "refs"})


def _render_ref_pointer(ref) -> str:
    if isinstance(ref, dict):
        kind = ref.get("kind")
        loc = ref.get("locator")
        anchor = ref.get("anchor")
        if kind and loc:
            return f"{kind}:{loc}#{anchor}" if anchor else f"{kind}:{loc}"
        if loc:
            return str(loc)
        return state_v2_schema.canonical_json(ref)
    return str(ref)


def _render_refs(refs) -> str:
    if not isinstance(refs, list) or not refs:
        return "-"
    return ", ".join(_render_ref_pointer(r) for r in refs)


def _render_discussion_ref(ref) -> str:
    if isinstance(ref, dict) and ref.get("phase") and ref.get("discussion_id"):
        return f"({ref.get('phase')},{ref.get('discussion_id')})"
    return str(ref)


def _resolved_acceptance_ok(result_id, resolved_refs) -> str:
    """返回 "ok" / "missing" / "invalid"（fail-closed 判定，供 accepted 降级）。"""
    def _entry_state(entry) -> str:
        if entry is True:
            return "ok"
        if isinstance(entry, dict):
            if entry.get("ok") is True:
                return "ok"
            if entry.get("missing") is True:
                return "missing"
            return "invalid"
        return "invalid"

    if isinstance(resolved_refs, dict):
        by_key = resolved_refs.get("acceptance_refs")
        if isinstance(by_key, dict) and result_id in by_key:
            return _entry_state(by_key[result_id])
        if result_id in resolved_refs:
            return _entry_state(resolved_refs[result_id])
        return "invalid"
    if isinstance(resolved_refs, (list, tuple)):
        for entry in resolved_refs:
            if isinstance(entry, dict) and entry.get("result_id") == result_id:
                return _entry_state(entry)
            if isinstance(entry, dict) and entry.get("acceptance_ref"):
                if entry.get("result_id") == result_id:
                    return _entry_state(entry)
        return "invalid"
    if resolved_refs is True:
        return "ok"
    return "invalid"


def _selected_result_tag(row: dict, resolved_refs) -> str:
    status = row.get("status") or "provisional"
    if status != "accepted":
        return f"[{status}]"
    ref = row.get("acceptance_ref")
    if not isinstance(ref, dict) or not ref:
        return "[unverified]"
    state_val = _resolved_acceptance_ok(row.get("result_id"), resolved_refs)
    if state_val == "ok":
        return "[accepted]"
    if state_val == "missing":
        return "[unverified]"
    return "[status-error]"


def render_current_synthesis_section(synthesis, resolved_refs=None) -> list[str]:
    """渲染 additive `## 当前认识（Current Synthesis）` 区（确定性单渲染器）。

    `resolved_refs` 为 `validate_current_synthesis` 返回的解析结果（或等价
    `{result_id: {ok: bool}}` 映射）。仅当 accepted 的 `acceptance_ref` 全部
    解析通过才渲染 `[accepted]`；否则降级 `[unverified]` / `[status-error]`。
    """
    heading = f"## {CURRENT_SYNTHESIS_SECTION}"
    lines: list[str] = [heading]
    if not isinstance(synthesis, dict):
        return lines + ["- [status-error] current_synthesis: invalid schema"]

    # 1) 方法
    lines.append(_SYNTHESIS_SUBHEADINGS[0])
    method = synthesis.get("method")
    if isinstance(method, dict):
        status = method.get("status") or "provisional"
        text = method.get("statement") or "（未提供方法陈述）"
        meta = []
        if method.get("entry_id"):
            meta.append(f"entry_id: {method.get('entry_id')}")
        if method.get("date"):
            meta.append(f"date: {method.get('date')}")
        if method.get("decision_ref") is not None:
            meta.append(f"decision_ref: {_render_discussion_ref(method.get('decision_ref'))}")
        meta.append(f"refs: {_render_refs(method.get('evidence_refs'))}")
        lines.append(f"- [{status}] {text} (" + "; ".join(meta) + ")")

    # 2) 代码
    lines.append(_SYNTHESIS_SUBHEADINGS[1])
    code_rows = synthesis.get("code")
    if isinstance(code_rows, list):
        for row in code_rows:
            if not isinstance(row, dict):
                continue
            status = row.get("status") or "unknown"
            meta = [
                f"evidence_status: {row.get('evidence_status', 'unknown')}",
                f"refs: {_render_refs(row.get('evidence_refs'))}",
            ]
            if row.get("content_sha256"):
                meta.insert(0, f"content_sha256: {row.get('content_sha256')}")
            lines.append(
                f"- [{status}] {row.get('entry_id') or '?'}: "
                f"{row.get('locator') or '?'} (" + "; ".join(meta) + ")")

    # 3) 数据
    lines.append(_SYNTHESIS_SUBHEADINGS[2])
    data_rows = synthesis.get("data")
    if isinstance(data_rows, list):
        for row in data_rows:
            if not isinstance(row, dict):
                continue
            status = row.get("status") or "unknown"
            meta = [
                f"evidence_status: {row.get('evidence_status', 'unknown')}",
                f"refs: {_render_refs(row.get('evidence_refs'))}",
            ]
            if row.get("manifest_sha256"):
                meta.insert(0, f"manifest_sha256: {row.get('manifest_sha256')}")
            lines.append(
                f"- [{status}] {row.get('entry_id') or '?'} "
                f"({row.get('kind') or 'unknown'}): "
                f"{row.get('locator') or '?'} (" + "; ".join(meta) + ")")

    # 4) 选定结果
    lines.append(_SYNTHESIS_SUBHEADINGS[3])
    selected = synthesis.get("selected_results")
    if isinstance(selected, list):
        for row in selected:
            if not isinstance(row, dict):
                continue
            tag = _selected_result_tag(row, resolved_refs)
            rid = row.get("result_id") or "?"
            claim = row.get("claim") or ""
            meta = [f"claim_kind: {row.get('claim_kind', 'unknown')}"]
            if row.get("value") is not None:
                meta.append(f"value: {row.get('value')}")
            if row.get("unit"):
                meta.append(f"unit: {row.get('unit')}")
            if row.get("uncertainty") is not None:
                meta.append(f"uncertainty: {row.get('uncertainty')}")
            if row.get("uncertainty_status"):
                meta.append(f"uncertainty_status: {row.get('uncertainty_status')}")
            meta.append(f"evidence_status: {row.get('evidence_status', 'unknown')}")
            meta.append(f"refs: {_render_refs(row.get('evidence_refs'))}")
            ar = row.get("acceptance_ref")
            if isinstance(ar, dict) and ar:
                meta.append(
                    f"acceptance_ref: {ar.get('phase')}/{ar.get('plan')}/"
                    f"{ar.get('close_id')} (result: {ar.get('result_id')}, "
                    f"version: {ar.get('result_version')})")
            lines.append(f"- {tag} `{rid}`: {claim} (" + "; ".join(meta) + ")")

    # 5) 活跃决策
    lines.append(_SYNTHESIS_SUBHEADINGS[4])
    active = synthesis.get("active_decisions")
    if isinstance(active, list):
        for row in active:
            if not isinstance(row, dict):
                continue
            status = row.get("status") or "active"
            did = row.get("decision_id") or row.get("entry_id") or "?"
            meta = []
            if row.get("phase"):
                meta.append(f"phase: {row.get('phase')}")
            if row.get("date"):
                meta.append(f"date: {row.get('date')}")
            if row.get("discussion_ref") is not None:
                meta.append(
                    f"discussion_ref: {_render_discussion_ref(row.get('discussion_ref'))}")
            meta.append(f"refs: {_render_refs(row.get('evidence_refs'))}")
            lines.append(
                f"- [{status}] {did}: {row.get('summary') or ''} "
                f"(" + "; ".join(meta) + ")")

    # 6) 限制与未决
    lines.append(_SYNTHESIS_SUBHEADINGS[5])
    limits = synthesis.get("limits_and_unresolved")
    if isinstance(limits, list):
        for row in limits:
            if not isinstance(row, dict):
                continue
            status = row.get("status") or "open"
            lines.append(
                f"- [{status}] {row.get('entry_id') or '?'}: "
                f"{row.get('text') or ''} (refs: {_render_refs(row.get('refs'))})")

    # 7) 负结果
    lines.append(_SYNTHESIS_SUBHEADINGS[6])
    negatives = synthesis.get("negative_results")
    if isinstance(negatives, list):
        for row in negatives:
            if not isinstance(row, dict):
                continue
            status = row.get("status") or "active"
            ref = row.get("ref")
            lines.append(
                f"- [{status}] {row.get('entry_id') or '?'}: "
                f"{row.get('summary') or ''} "
                f"(ref: {_render_ref_pointer(ref) if ref is not None else '-'})")
    return lines


def _is_synthesis_machine_line(line: str, *,
                               in_method_subheading: bool | None = None,
                               is_method_slot: bool = False) -> bool:
    stripped = line.strip()
    if stripped in _SYNTHESIS_SUBHEADINGS:
        return True
    if stripped == "- [status-error] current_synthesis: invalid schema":
        return True
    tag_match = _SYNTHESIS_BULLET_TAG_RE.match(stripped)
    tag = tag_match.group(1) if tag_match else None
    if tag is None and not stripped.startswith("- ["):
        return False
    if not stripped.endswith(")"):
        return False
    depth = 0
    meta_open = -1
    for pos in range(len(stripped) - 1, -1, -1):
        if stripped[pos] == ")":
            depth += 1
        elif stripped[pos] == "(":
            depth -= 1
            if depth == 0:
                meta_open = pos
                break
    if meta_open <= 0 or stripped[meta_open - 1] != " ":
        return False
    prefix = stripped[:meta_open - 1]
    meta = stripped[meta_open + 1:-1]
    if not meta:
        return False
    keys: set[str] = set()
    for segment in meta.split("; "):
        key, sep, value = segment.partition(": ")
        if not sep or not key or not value.strip():
            return False
        if key not in _SYNTHESIS_MACHINE_META_KEYS:
            return False
        keys.add(key)
    if not keys:
        return False
    # MINOR-R5-01: the canonical method renderer places exactly one method
    # bullet in the first non-empty slot after `### 方法`. Recognize that slot
    # by method-metadata shape regardless of the rendered status tag, so
    # schema-invalid method.status values (draft/empty/type errors) remain
    # idempotent in render_state_md / state_rebuild_mirror(apply=True).
    # state_validate still reports the invalid status; refs-only handwritten
    # lines outside the method slot/subheading are not reclassified.
    if is_method_slot and keys <= _SYNTHESIS_METHOD_META_KEYS \
            and "refs" in keys:
        return True
    if tag is None:
        # Invalid/non-enum rendered status tag on canonical method metadata:
        # full method metadata is enough to identify a machine line; refs-only
        # lines still require the method-slot context above.
        if {"entry_id", "date", "refs"} <= keys:
            return True
        return False
    # Canonical machine-line grammar (matches render_current_synthesis_section):
    #  - selected result: "- [tag] `id`: claim (claim_kind: ...; ...; refs: ...)"
    #  - method: metadata carries entry_id + date + refs
    #  - code/data: metadata carries evidence_status + refs
    #  - active decision/limit/negative: id+colon prefix and refs/ref metadata
    if re.match(r"^- \[[^\]]+\] `[^`]+`: ", prefix):
        return "claim_kind" in keys and "refs" in keys
    if {"entry_id", "date", "refs"} <= keys \
            and tag in state_v2_schema.METHOD_STATUS_ENUM:
        return True
    if keys <= _SYNTHESIS_METHOD_META_KEYS and "refs" in keys \
            and tag in state_v2_schema.METHOD_STATUS_ENUM \
            and in_method_subheading is not False:
        # MINOR-R4-02: refs-only (partial) method render lines are only
        # distinguishable from handwritten lines by grammar, so require the
        # method status tag and, during section scans, the method subheading.
        # Outside that context refs-only handwritten lines are preserved.
        return True
    if {"evidence_status", "refs"} <= keys:
        return True
    if ":" in prefix and ("refs" in keys or "ref" in keys):
        return True
    return False


def _synthesis_section_handwritten(section_lines: list[str]) -> list[str]:
    """Collect handwritten lines in the synthesis section for preservation.

    Subheading context is tracked so refs-only method-status lines outside
    `### 方法` remain handwritten (MINOR-R4-02). Blank lines/subheadings are
    represented by the canonical renderer and are not returned here.
    """
    handwritten: list[str] = []
    subheading = None
    method_sub = _SYNTHESIS_SUBHEADINGS[0]
    method_slot_available = False
    for line in section_lines:
        stripped = line.strip()
        if not stripped:
            continue
        is_method_slot = False
        if stripped in _SYNTHESIS_SUBHEADINGS:
            subheading = stripped
            method_slot_available = (subheading == method_sub)
        else:
            is_method_slot = method_slot_available
            if method_slot_available:
                method_slot_available = False
        if not _is_synthesis_machine_line(
                line,
                in_method_subheading=(subheading == method_sub),
                is_method_slot=is_method_slot):
            handwritten.append(line)
    return handwritten


def _synthesis_section_machine_lines(section_lines: list[str]) -> list[str]:
    """Collect stripped machine lines in the synthesis section (mirror check)."""
    machine: list[str] = []
    subheading = None
    method_sub = _SYNTHESIS_SUBHEADINGS[0]
    method_slot_available = False
    for line in section_lines:
        stripped = line.strip()
        if not stripped:
            continue
        is_method_slot = False
        if stripped in _SYNTHESIS_SUBHEADINGS:
            subheading = stripped
            method_slot_available = (subheading == method_sub)
        else:
            is_method_slot = method_slot_available
            if method_slot_available:
                method_slot_available = False
        if _is_synthesis_machine_line(
                line, in_method_subheading=(subheading == method_sub),
                is_method_slot=is_method_slot):
            machine.append(stripped)
    return machine


def _state_md_skeleton() -> list[str]:
    lines = ["# Research State", "", "## Current Position", ""]
    for label in _CP_LABEL_ORDER:
        lines.append(f"**{label}:** none")
    for section in ("Intermediate Results", "Decisions", "Open Questions",
                    "Pending Todos"):
        lines += ["", f"## {section}", "", "None yet."]
    return lines


def _canonical_state_position_rows(state: dict) -> list[str]:
    rows = []
    for label in _CP_LABEL_ORDER:
        dot, _, md_label = FIELD_MAP[label]
        rows.append(f"**{md_label}:** {_json_str(_dot_get(state, dot))}")
    return rows


def render_state_md(root: str | Path, state: dict) -> list[str]:
    """STATE.md 单渲染器（Part7 S3.1）：5 固定区/8 标签 + 可选当前认识区。

    - 读时基于既有 STATE.md（保留手写/未知行/区段）；
    - 5 固定区 canonical 行与 `state.json` 一致；
    - `current_synthesis` 存在时在 5 固定区之后渲染 additive 区；不存在时
      旧项目输出不变；
    - 只返回渲染后的行列表，不写盘（写口由 state_rebuild_mirror/S3.2 委托）。
    """
    if not isinstance(state, dict):
        raise ValueError("E_STATE_SCHEMA_INVALID: state must be a JSON object")
    lines = _read_state_md(root)
    if lines is None:
        lines = _state_md_skeleton()
    return _render_state_md_from_lines(root, state, lines)


def _render_state_md_from_lines(root: str | Path, state: dict,
                                existing_lines: list[str]) -> list[str]:
    lines = list(existing_lines)
    for section in FIXED_SECTIONS:
        if _section_bounds(lines, section)[0] < 0:
            _ensure_section(lines, section)

    # Current Position：8 受管标签原位收敛（保留非标签手写行）
    cp_start, cp_end = _section_bounds(lines, "Current Position")
    if cp_start >= 0:
        label_re = re.compile(
            r"^\*\*(" + "|".join(re.escape(lbl) for lbl in _CP_LABEL_ORDER)
            + r"):\*\*")
        machine_idx = [i for i in range(cp_start + 1, cp_end)
                       if label_re.match(lines[i].strip())]
        insert_at = machine_idx[0] if machine_idx else cp_start + 1
        if not machine_idx:
            while insert_at < cp_end and not lines[insert_at].strip():
                insert_at += 1
        kept = [ln for i, ln in enumerate(lines)
                if i not in set(machine_idx)]
        kept[insert_at:insert_at] = _canonical_state_position_rows(state)
        lines = kept

    # 四列表区：复用同一 canonical bullet 渲染 + 有序收敛（保留人工/未知行）
    for section, key, render in LIST_SECTIONS:
        records = state.get(key)
        if not isinstance(records, list) or not records:
            continue
        try:
            expected = [render(r) for r in records]
        except ValueError:
            continue
        lines = _converge_region_ordered(lines, section, expected)

    # additive 当前认识区（仅在 current_synthesis 存在时）
    synthesis = state.get("current_synthesis")
    synth_start, synth_end = _section_bounds(lines, CURRENT_SYNTHESIS_SECTION)
    if synthesis is not None:
        if isinstance(synthesis, dict):
            validation = validate_current_synthesis(root, state, synthesis)
            resolved = validation.get("resolved_refs")
        else:
            resolved = None
        new_section = render_current_synthesis_section(synthesis, resolved)
        if synth_start >= 0:
            old_slice = lines[synth_start:synth_end]
            trailing_blanks = 0
            for ln in reversed(old_slice):
                if ln.strip():
                    break
                trailing_blanks += 1
            handwritten = _synthesis_section_handwritten(
                lines[synth_start + 1:synth_end])
            block = list(new_section)
            if handwritten:
                block += [""] + handwritten
            block += [""] * trailing_blanks
            if not trailing_blanks and synth_end < len(lines) \
                    and lines[synth_end].strip().startswith("#"):
                block.append("")
            lines[synth_start:synth_end] = block
        else:
            pt_start, pt_end = _section_bounds(lines, "Pending Todos")
            insert_at = pt_end if pt_start >= 0 else len(lines)
            block = list(new_section)
            if insert_at > 0 and lines[insert_at - 1].strip():
                block.insert(0, "")
            if insert_at < len(lines) and lines[insert_at].strip():
                block.append("")
            lines[insert_at:insert_at] = block
    elif synth_start >= 0:
        # 当前认识区已不存在：移除 machine 行，保留手写/未知行（不静默删）
        handwritten = _synthesis_section_handwritten(
            lines[synth_start + 1:synth_end])
        old_slice = lines[synth_start:synth_end]
        trailing_blanks = 0
        for ln in reversed(old_slice):
            if ln.strip():
                break
            trailing_blanks += 1
        replacement = handwritten + [""] * trailing_blanks
        lines[synth_start:synth_end] = replacement
    while lines and not lines[-1].strip():
        lines.pop()
    return lines


def state_validate(root: str | Path) -> dict:
    """结构校验 + STATE.md↔state.json 分叉检测（sync-state 输入）。

    分叉比对范围（0.9.5-b2 A3 + 0.9.6-b4 全机器化）：Current Position 标量 +
    Decisions / Intermediate Results / Open Questions / Pending Todos 四列表区
    镜像（json 权威，canonical 行有序子序列——容忍手工增注；缺失即报分叉）。
    区外手写 prose 不参与比对。json 侧结构损坏（非对象/非法条目）→ issues
    （fail-closed 报告，不抛异常不误比）。
    v2.0：Session Continuity 区段已移除（continuation 只存 state.json），
    不再参与 STATE.md 分叉比对。
    """
    issues: list[str] = []
    divergences: list[dict] = []
    schema_version: int | None = None
    legacy_mode = False
    status = pc.state_json_status(root)
    if status == "missing":
        issues.append("PhysGo/state.json missing")
    elif status == "invalid":
        issues.append("PhysGo/state.json invalid JSON")
    else:
        state = pc.read_state_json(root)
        schema_version, schema_mode, _ = \
            state_v2_schema.read_state_schema_version(state)
        legacy_mode = (schema_mode == "legacy")
        # v1.1.0 Part7 S1.2：additive v2 校验（版本/枚举/重复/缺失 ID/禁止镜像键/
        # history_index/archived_phases/current_synthesis 结构）；旧 v1 不报缺字段。
        v2_result = state_v2_schema.validate_state_v2(state)
        issues.extend(v2_result["issues"])
        # v1.1.0 Part7 S2.1：current_synthesis 语义/证据/验收/审批绑定校验（只读）
        synthesis = state.get("current_synthesis")
        synth_result = None
        if synthesis is not None:
            synth_result = validate_current_synthesis(root, state, synthesis)
            issues.extend(_error_issues(synth_result["errors"]))
        for key in ("project_contract", "position", "convention_lock", "continuation"):
            if not isinstance(state.get(key), dict):
                issues.append(f"state.json missing dict field: {key}")
        # 0.9.8（P1-ENG-05）：position 字段类型/枚举/canonical/计数范围校验
        position = state.get("position")
        if isinstance(position, dict):
            status_v = position.get("status")
            if status_v not in POSITION_STATUS_ENUM:
                issues.append(f"position.status 非法枚举：{status_v!r}"
                              f"（期望 {'/'.join(POSITION_STATUS_ENUM)}）")
            for key in ("total_phases", "total_plans_in_phase", "progress_percent"):
                v = position.get(key)
                if v is not None and (not isinstance(v, int) or isinstance(v, bool) or v < 0):
                    issues.append(f"position.{key} 必须为非负整数或 null，got {v!r}")
            cur_plan = position.get("current_plan")
            if cur_plan is not None and (not isinstance(cur_plan, str)
                                         or not plan_id.is_valid(cur_plan)):
                issues.append(f"position.current_plan 非法 plan id：{cur_plan!r}")
            cur_phase = position.get("current_phase")
            if cur_phase is not None and not isinstance(cur_phase, str):
                issues.append(f"position.current_phase 必须为字符串或 null，got {cur_phase!r}")
        lines = _read_state_md(root)
        if lines is None:
            issues.append(f"PhysGo/{pc.STATE_MD_FILENAME} missing")
        else:
            position = state.get("position") if isinstance(state.get("position"), dict) else {}
            # (label, dot, derived)：derived=True 的标签为 0.9.8 §4.1 派生展示项
            # （json 不存储）——只查存在/唯一，不做 json 比对
            position_fields = (
                ("Current Phase", "current_phase", False),
                ("Current Phase Name", "current_phase_name", True),
                ("Total Phases", "total_phases", True),
                ("Current Plan", "current_plan", False),
                ("Total Plans in Phase", "total_plans_in_phase", True),
                ("Status", "status", False),
                ("Last Activity", "last_activity", False),
                ("Last Activity Description", "last_activity_desc", False),
            )
            # 0.9.8（P1-ENG-05）：五固定 section 必须存在；Current Position 全部
            # 受管标签必须存在且唯一（缺失/重复 → issues；区外 prose 不受影响）
            for section in FIXED_SECTIONS:
                if _section_bounds(lines, section)[0] < 0:
                    issues.append(f"STATE.md 缺固定 section：{section}")
            for label, dot, derived in position_fields:
                occurrences = _label_occurrences(lines, "Current Position", label)
                if occurrences == 0:
                    issues.append(f"STATE.md Current Position 缺受管标签：{label}")
                elif occurrences > 1:
                    issues.append(f"STATE.md Current Position 标签重复：{label}")
                if derived:
                    continue
                md_value = _extract_field_in_section(lines, "Current Position", label)
                if md_value is not None and md_value != _json_str(position.get(dot)):
                    divergences.append({"field": label, "section": "Current Position",
                                        "state_md": md_value, "state_json": _json_str(position.get(dot))})
            # 列表区镜像有序子序列比对（json 权威；0.9.6-b4 四区全覆盖）
            for section, key, render in LIST_SECTIONS:
                records = state.get(key)
                if not isinstance(records, list):
                    continue
                bad = False
                for rec in records:
                    if key in ("decisions", "intermediate_results"):
                        if not isinstance(rec, dict):
                            issues.append(f"state.json {key} 含非对象元素")
                            bad = True
                            break
                    else:
                        try:
                            _list_item_text(rec)
                        except ValueError:
                            issues.append(f"state.json {key} 含非法条目：{rec!r}")
                            bad = True
                            break
                if bad:
                    continue  # 结构损坏 → 跳过比对（不误报）
                if records:
                    divergences.extend(_mirror_divergences(lines, section,
                                                           records, render))
            # v1.1.0 Part7 S3.2：additive 当前认识区镜像校验（手写行容忍）
            if synthesis is not None:
                resolved = (synth_result.get("resolved_refs")
                            if isinstance(synth_result, dict) else None)
                expected_section = render_current_synthesis_section(
                    synthesis, resolved)
                s_start, s_end = _section_bounds(
                    lines, CURRENT_SYNTHESIS_SECTION)
                if s_start < 0:
                    divergences.append({
                        "field": CURRENT_SYNTHESIS_SECTION,
                        "section": CURRENT_SYNTHESIS_SECTION,
                        "kind": "section_missing",
                        "state_md": "（无该区）",
                        "state_json": f"{max(len(expected_section) - 1, 0)} 项",
                    })
                else:
                    actual = [lines[i].strip()
                              for i in range(s_start + 1, s_end)
                              if lines[i].strip()]
                    cursor = 0
                    for exp in expected_section[1:]:
                        exp_s = exp.strip()
                        pos = cursor
                        while pos < len(actual) and actual[pos] != exp_s:
                            pos += 1
                        if pos < len(actual):
                            cursor = pos + 1
                        else:
                            divergences.append({
                                "field": CURRENT_SYNTHESIS_SECTION,
                                "section": CURRENT_SYNTHESIS_SECTION,
                                "kind": "mirror_missing",
                                "state_md": "（镜像缺失）",
                                "state_json": exp_s,
                            })
    return {
        "valid": not issues,
        # S3（v0.4.0 模拟 A/B）：valid 只反映结构 issues；分叉单独暴露 diverged 字段，
        # 供 save-work/resume-work 门禁与自动化链直接判定（避免误解 valid=true）
        "diverged": bool(divergences),
        "state_json_status": status,
        # 0.9.6-b4 additive：镜像写口失败标记（消费方 rebuild-mirror；有标记不代表
        # 已分叉——镜像可能恰好一致，但重建可清标记）
        "mirror_sync_pending": (mirror_sync_pending(root) if status == "ok" else False),
        "schema_version": schema_version,
        "legacy_mode": legacy_mode,
        "issues": issues,
        "divergences": divergences,
    }


# ─── 五机器区重建（0.9.6-b4，state rebuild-mirror） ───────────────────────────


_PLACEHOLDER_LINES = ("None yet.", "None", "-")
_CP_LABELS = (
    "Current Phase", "Current Phase Name", "Total Phases", "Current Plan",
    "Total Plans in Phase", "Status", "Last Activity",
    "Last Activity Description",
)


def _region_bullets(lines: list[str], section: str) -> list[str]:
    """区内 bullet 行（strip 后）有序列表；区缺失 → []。"""
    start, end = _section_bounds(lines, section)
    if start < 0:
        return []
    return [lines[i].strip() for i in range(start + 1, end)
            if lines[i].strip().startswith("- ") and lines[i].strip() != "-"]


def _region_missing_bullets(bullets: list[str], expected: list[str]) -> list[str]:
    """有序子序列视角下的缺失 canonical 行（追加即可收敛，见函数文档）。"""
    missing = []
    cursor = 0
    for exp in expected:
        pos = cursor
        while pos < len(bullets) and bullets[pos] != exp:
            pos += 1
        if pos < len(bullets):
            cursor = pos + 1
        else:
            missing.append(exp)
    return missing


def _region_legacy_lines(lines: list[str], section: str, canonical: set[str]) -> list[str]:
    """区内非机器内容（原样行）：非空行、非占位、非 canonical bullet。"""
    start, end = _section_bounds(lines, section)
    if start < 0:
        return []
    out = []
    for i in range(start + 1, end):
        raw = lines[i]
        stripped = raw.strip()
        if not stripped or stripped in _PLACEHOLDER_LINES:
            continue
        if stripped.startswith("- ") and stripped in canonical:
            continue
        out.append(raw)
    return out


def state_rebuild_mirror(root: str | Path, *, apply: bool = False,
                         migrate_legacy: bool = False,
                         proposal_only: bool = False) -> dict:
    """以 state.json 为权威重建 STATE.md 五机器区（dry-run 零锁零写；apply 锁内）。"""
    if migrate_legacy and not apply:
        raise ValueError("migrate_legacy 需要 apply=True（迁移含写盘）")
    if proposal_only:
        if migrate_legacy:
            raise ValueError("proposal_only is read-only; migrate_legacy not allowed")
        return _state_rebuild_mirror_impl(
            root, apply=True, migrate_legacy=False, proposal_only=True)
    if not apply:
        return _state_rebuild_mirror_impl(
            root, apply=False, migrate_legacy=migrate_legacy)
    with tx_lock.project_lock(root):
        return _state_rebuild_mirror_impl(
            root, apply=True, migrate_legacy=migrate_legacy)


@_locked
def _state_rebuild_mirror_locked(root: str | Path, *, apply: bool = False,
                                 migrate_legacy: bool = False) -> dict:
    return _state_rebuild_mirror_impl(root, apply=apply,
                                      migrate_legacy=migrate_legacy)


def _state_rebuild_mirror_impl(root: str | Path, *, apply: bool = False,
                               migrate_legacy: bool = False,
                               proposal_only: bool = False) -> dict:
    """以 state.json 为权威重建 STATE.md 五机器区（0.9.6-b4）。

    - 默认（apply=False）：dry-run 零写，返回每区差异清单（缺失 canonical 行、
      legacy 行、需建的区/行）与 legacy 行全文。
    - apply=True：收敛镜像 = 补缺失 canonical 行（有序子序列语义，见
      _region_missing_bullets）+ 清占位行；**绝不删 legacy 行/手工内容**。
    - migrate_legacy=True（隐含 apply）：先把区内 legacy 行原文备份进
      `PhysGo/state-mirror-legacy-<ts>.md` 报告再移除（禁静默删——原文全量进报告；
      五区外的旧区段只报告不动）。
    - apply 成功后清除 state.json 内 mirror_sync_pending 标记（幂等）。
    - state.json 缺失/损坏或 STATE.md 缺失 → fail-closed 报错（不凭空重建；
      sync-state 负责先按模板重建骨架再调本命令）。
    """
    if migrate_legacy and not apply:
        raise ValueError("migrate_legacy 需要 apply=True（迁移含写盘）")
    state = load_state(root)
    lines = _read_state_md(root)
    if lines is None:
        raise ValueError(f"missing {pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME} — "
                         "先重建骨架（phy-sync-state 阶段 1）再 rebuild-mirror")
    lines_initial = list(lines)

    per_region: dict[str, dict] = {}
    any_change = False
    legacy_total = 0
    for section, key, render in LIST_SECTIONS:
        records = state.get(key)
        if not isinstance(records, list):
            per_region[section] = {"json_valid": False, "note": "json 非列表（结构损坏，跳过）"}
            continue
        try:
            expected = [render(r) for r in records]
        except ValueError:
            per_region[section] = {"json_valid": False,
                                   "note": "json 含非法条目（结构损坏，跳过）"}
            continue
        bullets = _region_bullets(lines, section)
        canonical = set(expected)
        legacy = _region_legacy_lines(lines, section, canonical)
        missing = _region_missing_bullets(bullets, expected)
        placeholders = []
        start, end = _section_bounds(lines, section)
        if start >= 0:
            for i in range(start + 1, end):
                if lines[i].strip() in _PLACEHOLDER_LINES:
                    placeholders.append(lines[i])
        # 模板态/一致态不算 change：
        # - 无 legacy、无缺失 canonical 行；
        # - 占位行仅存在于"无记录"区（纯模板 None yet.）——有记录却残留占位
        #   属待清（change）；无记录也无 legacy 的区占位/空均可。
        placeholder_ok = (not placeholders) or (not records and not legacy)
        pristine = (not legacy and not missing and placeholder_ok)
        region_change = not pristine
        legacy_total += len(legacy)
        any_change = any_change or region_change
        per_region[section] = {
            "json_records": len(records),
            "bullets_missing": missing,
            "legacy_lines": [ln.rstrip("\n") for ln in legacy],
            "placeholders": [p.rstrip("\n") for p in placeholders],
            "change": region_change,
        }

    # Current Position：8 个标量镜像行投影（FIELD_MAP 顺序 = 模板顺序）
    cp_rows: dict[str, str] = {}
    cp_values: dict[str, object] = {}
    for label in _CP_LABELS:
        mapping = FIELD_MAP.get(label)
        if mapping is None:
            continue
        dot, _, md_label = mapping
        # 注意：FIELD_MAP dot 是 state.json 全路径（如 position.status）
        cp_values[md_label] = _dot_get(state, dot)
        cp_rows[md_label] = f"**{md_label}:** {_json_str(cp_values[md_label])}"
    cp_start, cp_end = _section_bounds(lines, "Current Position")
    cp_legacy: list[str] = []
    cp_label_found: dict[str, str] = {}
    cp_label_re = re.compile(r"^\*\*([^*:]+):\*\*")
    if cp_start >= 0:
        for i in range(cp_start + 1, cp_end):
            stripped = lines[i].strip()
            if not stripped:
                continue
            m = cp_label_re.match(stripped)
            label = m.group(1) if m else None
            if label is not None and label in cp_rows:
                cp_label_found[label] = stripped
            else:
                cp_legacy.append(lines[i])
    # 期望行集合 = md 已有行 ∪ json 非 none 行（模板本就不渲染 none 值行 →
    # 缺行且 json none 不构成缺失，避免 fresh 项目每次 dry-run 报 change）
    expected_labels = [label for label in _CP_LABELS
                       if label in cp_label_found or cp_values.get(label) is not None]
    missing_cp = [cp_rows[label] for label in expected_labels
                  if label not in cp_label_found]
    wrong_cp = [{"label": label, "state_md": cp_label_found[label], "state_json": row}
                for label, row in cp_rows.items()
                if label in cp_label_found and cp_label_found[label] != row]
    cp_change = bool(missing_cp or wrong_cp or cp_legacy)
    any_change = any_change or cp_change
    per_region["Current Position"] = {
        "label_lines_missing": missing_cp,
        "label_lines_diverged": wrong_cp,
        "legacy_lines": [ln.rstrip("\n") for ln in cp_legacy],
        "change": cp_change,
    }
    legacy_total += len(cp_legacy)

    # Part7 S3.2：additive 当前认识区镜像（经同一渲染器；手写/未知行保留）
    synthesis = state.get("current_synthesis")
    if synthesis is not None:
        try:
            resolved = (validate_current_synthesis(
                root, state, synthesis).get("resolved_refs")
                if isinstance(synthesis, dict) else None)
            expected_section = render_current_synthesis_section(
                synthesis, resolved)
            s_start, s_end = _section_bounds(lines, CURRENT_SYNTHESIS_SECTION)
            expected_machine = [ln.strip() for ln in expected_section[1:]]
            if s_start < 0:
                actual_machine = []
                missing_synth = list(expected_machine)
            else:
                actual_machine = _synthesis_section_machine_lines(
                    lines[s_start + 1:s_end])
                missing_synth = _region_missing_bullets(
                    actual_machine, expected_machine)
            synth_change = (s_start < 0
                            or actual_machine != expected_machine)
            per_region[CURRENT_SYNTHESIS_SECTION] = {
                "json_synthesis": True,
                "machine_lines_missing": missing_synth,
                "change": synth_change,
            }
            any_change = any_change or synth_change
        except Exception as exc:  # noqa: BLE001
            per_region[CURRENT_SYNTHESIS_SECTION] = {
                "json_synthesis": False,
                "note": f"synthesis render skipped: {type(exc).__name__}: {exc}",
                "change": False,
            }

    if not apply and not proposal_only:
        return {"applied": False, "dry_run": True, "change": any_change,
                "legacy_total": legacy_total, "per_region": per_region,
                "hint": "dry-run 零写：--apply 收敛镜像（补缺失行/清占位，不动 legacy）；"
                        "--migrate-legacy 额外把 legacy 行原文备份进报告后移除"}

    # ── apply：执行收敛 ──
    wal_guard.assert_no_pending_wal(root)
    if migrate_legacy:
        legacy_sink: list[tuple[str, str]] = []
    for section, key, render in LIST_SECTIONS:
        rec = per_region[section]
        if not rec.get("json_valid", True):
            continue
        start, end = _section_bounds(lines, section)
        if migrate_legacy and rec["legacy_lines"]:
            for ln in rec["legacy_lines"]:
                legacy_sink.append((section, ln))
            kept = []
            for i, line in enumerate(lines):
                if start < i < end and line.rstrip("\n") in rec["legacy_lines"]:
                    continue
                kept.append(line)
            lines = kept
        if rec["change"]:
            records = state.get(key)
            try:
                expected = [render(r) for r in records]
            except ValueError:
                continue  # 结构损坏已在 dry-run 阶段标记跳过
            lines = _converge_region_ordered(lines, section, expected)

    # Current Position 投影（机器行全量对齐；legacy 行按 migrate 处理）
    # 注意：上面的列表区收敛可能已在 CP 之前插入行（旧文件区序不保证）→
    # CP 迁移/重建前必须重新取区界（复核 P1-1：用扫描期旧界会漏删/错界）
    cp_legacy_stripped = {ln.rstrip("\n") for ln in cp_legacy}
    if migrate_legacy and cp_legacy:
        cp_start, cp_end = _section_bounds(lines, "Current Position")
        for ln in cp_legacy:
            legacy_sink.append(("Current Position", ln.rstrip("\n")))
        kept = []
        for i, line in enumerate(lines):
            if cp_start < i < cp_end and line.rstrip("\n") in cp_legacy_stripped:
                continue
            kept.append(line)
        lines = kept
        cp_start, cp_end = _section_bounds(lines, "Current Position")
    if cp_start < 0:
        if missing_cp or wrong_cp or migrate_legacy:
            # 旧文件缺 Current Position 区 → 重建（含 8 机器行）
            if lines and lines[-1].strip():
                lines.append("")
            lines.append("## Current Position")
            lines.append("")
            cp_start, cp_end = _section_bounds(lines, "Current Position")
    if cp_start >= 0 and (missing_cp or wrong_cp):
        start, end = _section_bounds(lines, "Current Position")
        kept = []
        for i, line in enumerate(lines):
            stripped = line.strip()
            is_label = False
            for label in cp_rows:
                if stripped.startswith(f"**{label}:**"):
                    is_label = True
                    break
            if start < i < end and is_label:
                continue  # 机器行删除待重建
            kept.append(line)
        lines = kept
        start, end = _section_bounds(lines, "Current Position")
        insert_at = start + 1
        while insert_at < end and not lines[insert_at].strip():
            insert_at += 1  # 跳过标题后空行，行插在空行之后
        rows = [cp_rows[label] for label in expected_labels]
        lines[insert_at:insert_at] = rows

    # Part7 S3.2：经共享渲染器统一收敛（含 additive 当前认识区/手写保留）
    lines = _render_state_md_from_lines(root, state, lines)
    if proposal_only:
        md_path = pc.physgo_dir(root) / pc.STATE_MD_FILENAME
        before_bytes = md_path.read_bytes() if md_path.is_file() else b""
        after_bytes = ("\n".join(lines) + "\n").encode("utf-8")
        state_bytes = (pc.physgo_dir(root) / pc.STATE_JSON_FILENAME).read_bytes() \
            if (pc.physgo_dir(root) / pc.STATE_JSON_FILENAME).is_file() else b""
        return {
            "applied": False,
            "dry_run": True,
            "proposal_only": True,
            "no_write": True,
            "changed": lines != lines_initial,
            "change": lines != lines_initial,
            "before_sha256": state_v2_schema.sha256_hex(before_bytes),
            "proposed_after_sha256": state_v2_schema.sha256_hex(after_bytes),
            "state_sha256": state_v2_schema.sha256_hex(state_bytes),
            "before_bytes": before_bytes,
            "proposed_after_bytes": after_bytes,
            "per_region": per_region,
            "legacy_total": legacy_total,
        }

    legacy_report = None
    if migrate_legacy and legacy_sink:
        ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        report_path = pc.physgo_dir(root) / f"state-mirror-legacy-{ts}.md"
        report_lines = [
            "# STATE.md 机器区 legacy 行迁移报告（0.9.6-b4）",
            "",
            f"> 生成：{_now_iso()} ｜ 来源：state rebuild-mirror --migrate-legacy",
            "> 处理：以下原文已从 STATE.md 对应机器区移出（原样备份于此）；",
            "> 请按需把内容归置到 PhysGo/CONTEXT.md 或 notes/（禁反向写回 STATE.md 机器区）。",
            "",
        ]
        for section, ln in legacy_sink:
            report_lines += [f"## {section}", "", "```", ln, "```", ""]
        _owner_write_bytes(
            root, relpath=f"{pc.PROJECT_DIR_NAME}/{report_path.name}",
            data="\n".join(report_lines) + "\n",
            operation="state_legacy_report", target="state_legacy_report",
            actor="state_ops")
        legacy_report = str(report_path)

    # 幂等语义：changed = STATE.md 实际发生文本变化（converge 已一致时零改动）
    effective = lines != lines_initial
    if effective:
        _write_state_md(root, lines)
        readback = _read_state_md(root)
        if readback != lines:
            raise ValueError("write_readback_mismatch: STATE.md readback "
                             "differs after write")
    # mirror_sync_pending 消费：成功收敛 → 清标记（幂等）
    pending_cleared = False
    if mirror_sync_pending(root):
        _clear_mirror_pending(root)
        pending_cleared = True
    return {
        "applied": True,
        "dry_run": False,
        "changed": effective,
        "legacy_migrated": len(legacy_sink) if migrate_legacy else 0,
        "legacy_report": legacy_report,
        "legacy_total": legacy_total,
        "mirror_sync_pending_cleared": pending_cleared,
        "per_region": per_region,
        "hint": "镜像已按 state.json 收敛；复核：physgo state validate（期望 diverged=false）",
    }


@_locked
@_archive_safe
def state_set_project_contract(root: str | Path, source: str | None) -> dict:
    """set-project-contract：source 为文件路径或 '-'（stdin）。"""
    import sys

    if source == "-":
        text = sys.stdin.read()
    else:
        try:
            text = Path(source).read_text(encoding="utf-8")
        except OSError as exc:
            raise ValueError(f"cannot read contract file {source}: {exc}") from exc
    try:
        contract = json.loads(text)
    except ValueError as exc:
        raise ValueError(f"contract is not valid JSON: {exc}") from exc
    if not isinstance(contract, dict):
        raise ValueError("contract must be a JSON object")
    state = load_state(root)
    state["project_contract"] = contract
    save_state(root, state)
    return {"set": True, "schema_version": contract.get("schema_version")}


# ─── Part7 S6.2：health 只读检查 provider / sync-state 确定性提案 ──────────


def sync_state_proposal(root: str | Path) -> dict:
    """sync-state deterministic read-only render/validate/propose (zero write).

    No direct file write / no field invention / no history deletion; semantic
    judgment is routed to content-review. The actual repair is only through
    `state_rebuild_mirror` after explicit two-phase `health --fix --confirm`.
    """
    status = pc.state_json_status(root)
    if status != "ok":
        return {"ok": False, "written": False, "no_write": True,
                "error_code": "sync_state_blocked",
                "error": f"state.json status: {status}",
                "issues": [f"state.json {status}"], "divergences": []}
    validation = state_validate(root)
    if validation["issues"]:
        if validation.get("legacy_mode"):
            return {
                "ok": True, "written": False, "no_write": True,
                "legacy_report_only": True,
                "mode": pc.project_mode(root),
                "issues": list(validation["issues"]),
                "divergences": list(validation["divergences"]),
                "proposal": None,
                "fix_plan": [],
                "requires_approval": False,
                "write_path": "legacy read-only: no automatic rewrite/migration",
                "semantic_checks": "content-review (read-only; no write authority)",
            }
        return {
            "ok": False, "written": False, "no_write": True,
            "error_code": "sync_state_blocked",
            "error": "deterministic structural issues block sync-state",
            "issues": list(validation["issues"]),
            "divergences": list(validation["divergences"]),
            "semantic_checks": "content-review (read-only)",
        }
    if not pc.state_md_exists(root):
        return {"ok": False, "written": False, "no_write": True,
                "error_code": "state_md_missing",
                "error": "STATE.md missing; sync-state cannot invent a template",
                "issues": ["STATE.md missing"],
                "divergences": list(validation["divergences"])}
    try:
        proposal = state_rebuild_mirror(root, proposal_only=True)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "written": False, "no_write": True,
                "error_code": "sync_state_blocked",
                "error": f"{type(exc).__name__}: {exc}",
                "issues": [], "divergences": list(validation["divergences"])}
    fix_plan = []
    if proposal.get("changed"):
        fix_plan.append({
            "target": f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
            "relpath": f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
            "kind": "state_mirror", "owner": "state_ops",
            "before_sha256": proposal.get("before_sha256"),
            "proposed_after_sha256": proposal.get("proposed_after_sha256"),
            "state_sha256": proposal.get("state_sha256"),
        })
    return {
        "ok": True,
        "written": False,
        "no_write": True,
        "applied": False,
        "mode": pc.project_mode(root),
        "issues": [],
        "divergences": list(validation["divergences"]),
        "proposal": {
            "target": f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
            "relpath": f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
            "kind": "state_mirror",
            "owner": "state_ops",
            "changed": bool(proposal.get("changed")),
            "before_sha256": proposal.get("before_sha256"),
            "proposed_after_sha256": proposal.get("proposed_after_sha256"),
            "state_sha256": proposal.get("state_sha256"),
            "per_region": proposal.get("per_region") or {},
        },
        "requires_approval": bool(proposal.get("changed")),
        "fix_plan": fix_plan,
        "write_path":
            "state_ops.state_rebuild_mirror via health --fix --confirm TOKEN",
        "semantic_checks": "content-review (read-only; no write authority)",
    }


def sync_state_render(root: str | Path) -> dict:
    return sync_state_proposal(root)


def sync_state_check(root: str | Path) -> dict:
    return sync_state_proposal(root)


def sync_state_plan(root: str | Path) -> dict:
    return sync_state_proposal(root)


def part7_health_checks(root: str | Path) -> dict:
    """Registered deterministic read-only Part7 health check provider.

    Returns only data (``checks[]``/``report_items[]``/``routing[]``); never
    executes commands/agents/tools and performs zero writes.
    """
    try:
        from . import status_ops as _status_ops
        checks: list[dict] = []
        report_items: list[dict] = []
        routing: list[dict] = []
        state = pc.read_state_json(root)
        state_status = pc.state_json_status(root)
        if state_status == "ok" and isinstance(state, dict):
            version, mode, version_issues = \
                state_v2_schema.read_state_schema_version(state)
            checks.append({
                "check": "part7 state_schema_version",
                "ok": mode != "unsupported",
                "detail": (f"version={version}, mode={mode}"
                           if mode != "unsupported"
                           else "; ".join(version_issues)),
            })
            v2 = state_v2_schema.validate_state_v2(state)
            checks.append({
                "check": "part7 state schema/structure",
                "ok": not v2["errors"],
                "detail": ([f"{e.get('code')}: {e.get('path')}: {e.get('message')}"
                            for e in v2["errors"][:5]]
                           if v2["errors"] else "合法"),
            })
            if v2["errors"]:
                for err in v2["errors"][:20]:
                    report_items.append({
                        "check": "part7_state_schema",
                        "detail": f"{err.get('code')}: {err.get('path')}: "
                                  f"{err.get('message')}",
                        "evidence": [f"PhysGo/state.json#{err.get('path')}"],
                    })
            synth = state.get("current_synthesis")
            if synth is not None:
                try:
                    sres = validate_current_synthesis(root, state, synth)
                    serrors = sres.get("errors") or []
                except Exception as exc:  # noqa: BLE001
                    serrors = [{"code": "state_synthesis_validate_error",
                                "path": "current_synthesis",
                                "message": f"{type(exc).__name__}: {exc}"}]
                checks.append({
                    "check": "part7 current_synthesis schema/evidence",
                    "ok": not serrors,
                    "detail": ([f"{e.get('code')}: {e.get('path')}: "
                                f"{e.get('message')}" for e in serrors[:5]]
                               if serrors else "合法"),
                })
                for err in serrors[:20]:
                    report_items.append({
                        "check": "part7_current_synthesis",
                        "detail": f"{err.get('code')}: {err.get('path')}: "
                                  f"{err.get('message')}",
                        "evidence": ["PhysGo/state.json#/current_synthesis"],
                    })
                if serrors:
                    routing.append({
                        "kind": "semantic", "route": "content-review",
                        "target": "PhysGo/state.json#/current_synthesis",
                        "owner": "phy-content-review",
                        "items": [{"check": "part7_current_synthesis",
                                   "errors": len(serrors)}],
                        "next_step": "内容审查只读复核 current_synthesis 结构与证据",
                    })
            # phase statuses: legacy report-only tips (never blockers)
            for dir_name in pc.list_phases(root) or []:
                num = dir_name.split("-", 1)[0]
                try:
                    st = _status_ops.read_phase_status(root, num)
                except Exception:  # noqa: BLE001
                    continue
                plans = st.get("plans") if isinstance(st, dict) else None
                if not isinstance(plans, dict):
                    continue
                for key, entry in plans.items():
                    if not isinstance(entry, dict):
                        continue
                    acc = entry.get("acceptance")
                    if isinstance(acc, dict) and (
                            acc.get("stale") is True
                            or acc.get("override") is True
                            or "close_history" in acc):
                        report_items.append({
                            "check": "part7_legacy_acceptance",
                            "detail": f"phase {num} plan {key} legacy acceptance "
                                      "(report-only; no auto migration)",
                            "evidence": [
                                f"PhysGo/phases/{dir_name}/"
                                f".physgo-status.json#plans.{key}.acceptance"],
                            "legacy_report_only": True,
                        })
                    asm = entry.get("assessment")
                    if isinstance(asm, dict) and (
                            asm.get("stale") is True
                            and any(isinstance(e, str) and e
                                    for e in asm.get("evidence") or [])):
                        report_items.append({
                            "check": "part7_legacy_evidence",
                            "detail": f"phase {num} plan {key} legacy evidence "
                                      "(report-only)",
                            "evidence": [
                                f"PhysGo/phases/{dir_name}/"
                                f".physgo-status.json#plans.{key}.assessment"],
                            "legacy_report_only": True,
                        })
            if isinstance(state.get("archived_phases"), dict):
                for phase_key, rec in sorted(
                        state["archived_phases"].items()):
                    if not isinstance(rec, dict):
                        continue
                    ref = rec.get("archive_ref")
                    if isinstance(ref, dict):
                        errs = state_v2_schema.validate_archive_ref(ref)
                        if errs:
                            checks.append({
                                "check": f"part7 archive_ref {phase_key}",
                                "ok": False,
                                "detail": "; ".join(
                                    str(e.get("message")) for e in errs[:3]),
                            })
                            report_items.append({
                                "check": "part7_archive_pointer",
                                "detail": f"archived_phases.{phase_key}.archive_ref "
                                          "invalid",
                                "evidence": [
                                    f"PhysGo/state.json#/archived_phases/"
                                    f"{phase_key}/archive_ref"],
                            })
                        else:
                            pkg = ref.get("package")
                            manifest = (pc.physgo_dir(root) / "archived"
                                        / str(pkg) / "MANIFEST.json")
                            if not manifest.is_file():
                                report_items.append({
                                    "check": "part7_archive_manifest_missing",
                                    "detail": f"archive package {pkg!r} manifest "
                                              "missing (explicit archived state; "
                                              "no silent deletion)",
                                    "evidence": [
                                        f"PhysGo/archived/{pkg}/MANIFEST.json"],
                                    "legacy_report_only": True,
                                })
                            else:
                                report_items.append({
                                    "check": "part7_archive_state",
                                    "detail": f"phase {phase_key} archived "
                                              f"verification_status="
                                              f"{ref.get('verification_status')} "
                                              f"unaccepted_archive="
                                              f"{ref.get('unaccepted_archive', False)}",
                                    "evidence": [
                                        f"PhysGo/archived/{pkg}/MANIFEST.json"],
                                    "report_only": True,
                                })
            hi = state.get("history_index")
            if isinstance(hi, dict) and isinstance(hi.get("entries"), list):
                for idx, entry in enumerate(hi["entries"]):
                    if not isinstance(entry, dict):
                        continue
                    ref = entry.get("archive_ref")
                    if isinstance(ref, dict):
                        errs = state_v2_schema.validate_archive_ref(ref)
                        if errs:
                            checks.append({
                                "check": "part7 history_index archive_ref",
                                "ok": False,
                                "detail": "; ".join(
                                    str(e.get("message")) for e in errs[:3]),
                            })
                            report_items.append({
                                "check": "part7_archive_pointer",
                                "detail": f"history_index.entries.{idx}.archive_ref "
                                          "invalid",
                                "evidence": [
                                    f"PhysGo/state.json#/history_index/entries/"
                                    f"{idx}/archive_ref"],
                            })
            # CONTEXT event/index/compression marker structure (read-only)
            ctx_path = pc.physgo_dir(root) / pc.CONTEXT_FILENAME
            if ctx_path.is_file():
                try:
                    from . import context_ops as _ctx
                    lines = pc.read_context_file(root) or []
                    parsed = _ctx.parse_context_events(lines)
                    seen_ids: set[str] = set()
                    dup_ids: list[str] = []
                    for ev in parsed.get("events") or []:
                        eid = (ev.get("marker") or {}).get("event_id")
                        if isinstance(eid, str):
                            if eid in seen_ids:
                                dup_ids.append(eid)
                            seen_ids.add(eid)
                    ctx_errors = list(parsed.get("errors") or [])
                    for d in dup_ids:
                        ctx_errors.append(
                            f"E_CONTEXT_EVENT_ID_DUPLICATE: {d}")
                    # compression/archive marker structural validation
                    hc_mod = __import__(
                        "physgo.history_contract", fromlist=["parse_archive_marker"])
                    marker_errs = []
                    for ln in lines:
                        if hc_mod.ARCHIVE_MARKER_PREFIX in ln:
                            parsed_marker = hc_mod.parse_archive_marker(ln)
                            if not parsed_marker.get("ok"):
                                marker_errs.extend(
                                    e.get("error", "malformed archive marker")
                                    for e in parsed_marker.get("errors") or [])
                            else:
                                mbody = parsed_marker.get("body_bytes") or b""
                                marker_errs.extend(
                                    e.get("error", "invalid archive marker")
                                    for e in hc_mod.validate_archive_marker(
                                        parsed_marker.get("marker"), mbody))
                    ctx_issues = ctx_errors + marker_errs
                    checks.append({
                        "check": "part7 CONTEXT events/compression markers",
                        "ok": not ctx_issues,
                        "detail": (ctx_issues[:5] if ctx_issues
                                   else f"events={len(seen_ids)}; markers ok"),
                    })
                    for issue in ctx_issues[:20]:
                        report_items.append({
                            "check": "part7_context_events",
                            "detail": str(issue),
                            "evidence": ["PhysGo/CONTEXT.md"],
                        })
                except Exception as exc:  # noqa: BLE001
                    checks.append({
                        "check": "part7 CONTEXT events/compression markers",
                        "ok": False,
                        "detail": f"check failed: {type(exc).__name__}: {exc}",
                    })
            # duplicate stable IDs (also reported by v2 schema; explicit here)
            res_ids = [r.get("id") for r in state.get("intermediate_results") or []
                       if isinstance(r, dict) and isinstance(r.get("id"), str)]
            dec_ids = [d.get("entry_id") for d in state.get("decisions") or []
                       if isinstance(d, dict) and isinstance(d.get("entry_id"), str)]
            dup_res = sorted({i for i in res_ids if res_ids.count(i) > 1})
            dup_dec = sorted({i for i in dec_ids if dec_ids.count(i) > 1})
            checks.append({
                "check": "part7 duplicate stable IDs",
                "ok": not (dup_res or dup_dec),
                "detail": (f"duplicate results={dup_res} decisions={dup_dec}"
                           if (dup_res or dup_dec) else "unique"),
            })
            # read-time derived authority registry consistency (no persisted mirror)
            try:
                from . import doc_ops
                reg = doc_ops.derive_registry_view(root, state)
                checks.append({
                    "check": "part7 authority registry",
                    "ok": True,
                    "detail": f"derived entries={len(reg.get('entries') or [])} "
                              f"unknown={sorted(reg.get('unknown') or [])} "
                              "(read-time; no persisted mirror)",
                })
            except Exception as exc:  # noqa: BLE001
                checks.append({
                    "check": "part7 authority registry",
                    "ok": False,
                    "detail": f"registry derive failed: {type(exc).__name__}: {exc}",
                })
        return {"checks": checks, "report_items": report_items,
                "routing": routing}
    except Exception as exc:  # noqa: BLE001
        return {"checks": [{"check": "part7 health provider",
                            "ok": False,
                            "detail": f"{type(exc).__name__}: {exc}"}],
                "report_items": [], "routing": []}


# ─── Part7 S7.1/S7.2：legacy migration carrier + archived entry resolution ─

E_LEGACY_MIGRATION_UNAPPROVED = "E_LEGACY_MIGRATION_UNAPPROVED"


def build_legacy_migration_plan(
        root: str | Path, target: dict | None = None, *,
        evidence_versions: dict | None = None,
        created_at: str | None = None,
        approval_template: dict | None = None) -> dict:
    """Build an explicit approved-only legacy evidence migration plan (no write)."""
    from . import status_ops as _status_ops
    if not isinstance(target, dict):
        target = {"phase": target.get("phase") if isinstance(target, dict)
                  else None,
                  "plan": target.get("plan") if isinstance(target, dict)
                  else None,
                  "kind": "assessment_evidence_current"}
    phase_norm = state_v2_schema.normalize_phase_number(target.get("phase"))
    plan_key = target.get("plan")
    try:
        from . import plan_id
        plan_key = plan_id.canonical(plan_key) if plan_key else None
    except (TypeError, ValueError):
        plan_key = None
    if phase_norm is None or not isinstance(plan_key, str):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "target phase/plan invalid; zero write",
                "plan": None}
    if target.get("kind", "assessment_evidence_current") \
            != "assessment_evidence_current":
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "unsupported migration target kind; zero write",
                "plan": None}
    state_path = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    if not state_path.is_file():
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "state.json missing; zero write", "plan": None}
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": f"state.json invalid: {exc}; zero write",
                "plan": None}
    source_sha = state_v2_schema.sha256_hex(state_path.read_bytes())
    if not isinstance(state, dict):
        state = {}
    # current evidence_versions projection (read-only; old fields preserved)
    if evidence_versions is None:
        evidence_versions = {}
        info = pc.find_phase(root, phase_norm)
        if info is not None:
            try:
                status_data = _status_ops.read_phase_status(root, phase_norm)
                entry = (status_data.get("plans") or {}).get(plan_key) or {}
                asm = entry.get("assessment") if isinstance(entry, dict) else {}
                ev = asm.get("evidence_versions") if isinstance(asm, dict) \
                    else None
                if isinstance(ev, dict):
                    evidence_versions = dict(ev)
                elif isinstance(ev, str):
                    evidence_versions = {"state": ev}
            except Exception:  # noqa: BLE001
                evidence_versions = {}
    if not isinstance(evidence_versions, dict):
        evidence_versions = {}
    normalized_target = {
        "phase": phase_norm, "plan": plan_key,
        "kind": "assessment_evidence_current",
    }
    migration_id = "mig-" + state_v2_schema.canonical_sha256({
        "target": normalized_target,
        "source_snapshot_sha256": source_sha,
    })[:16]
    created = created_at or _now_iso()
    template = dict(approval_template or {})
    template.setdefault("by", "")
    template.setdefault("at", "")
    template.setdefault("quote", "")
    template.setdefault("required", True)
    template.setdefault("note", "explicit per-project user approval required; "
                                "no automatic/global migration")
    plan = {
        "schema_version": 1,
        "plan_type": "legacy_migration",
        "target": normalized_target,
        "base": {"state_json_sha256": source_sha},
        "source_snapshot_sha256": source_sha,
        "migration_id": migration_id,
        "created_at": created,
        "entry_preview": {
            "migration_id": migration_id,
            "target": normalized_target,
            "approval": template,
            "source_snapshot_sha256": source_sha,
            "created_at": created,
            "current": {
                "legacy_fields_preserved": True,
                "evidence_versions": dict(evidence_versions),
            },
        },
        "approval_template": template,
    }
    plan["plan_sha256"] = state_v2_schema.canonical_sha256(
        {k: v for k, v in plan.items() if k != "plan_sha256"})
    return {
        "ok": True, "written": False, "no_write": True,
        "source_snapshot_sha256": source_sha,
        "migration_id": migration_id,
        "approval_template": template,
        "plan": plan,
        "plan_sha256": plan["plan_sha256"],
        "note": "explicit per-project T4 approval required; no auto migration",
    }


@_locked
def apply_legacy_migration(root: str | Path, plan, *,
                           approval: dict | None = None,
                           created_at: str | None = None) -> dict:
    """Apply an approved legacy carrier append (old fields/acceptance untouched)."""
    from . import history_contract as hc
    _ = hc
    if isinstance(plan, dict) and "plan" in plan \
            and isinstance(plan.get("plan"), dict) \
            and plan.get("plan_type") is None:
        plan = plan["plan"]
    if not isinstance(plan, dict) or plan.get("plan_type") != "legacy_migration":
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "legacy migration plan required (unapproved/undefined "
                         "carrier write rejected); zero write"}
    declared_sha = plan.get("plan_sha256")
    expected_sha = state_v2_schema.canonical_sha256(
        {k: v for k, v in plan.items() if k != "plan_sha256"})
    if not isinstance(declared_sha, str) or declared_sha != expected_sha:
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "legacy migration plan hash mismatch; zero write"}
    if plan.get("auto") is True or plan.get("force") is True:
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "automatic/force legacy migration forbidden; zero write"}
    approval_record = approval if approval is not None else plan.get("approval")
    if not isinstance(approval_record, dict):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "explicit user approval {by,at,quote} required; zero write"}
    for key in ("by", "at", "quote"):
        if not isinstance(approval_record.get(key), str) \
                or not approval_record[key].strip():
            return {"ok": False, "written": False,
                    "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                    "error": f"approval.{key} required; zero write"}
    if approval_record.get("by") not in ("user", "human"):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "approval.by must be user; zero write"}
    target = plan.get("target")
    if not isinstance(target, dict):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "target required; zero write"}
    phase_norm = state_v2_schema.normalize_phase_number(target.get("phase"))
    try:
        from . import plan_id
        plan_key = plan_id.canonical(target.get("plan"))
    except (TypeError, ValueError):
        plan_key = None
    if phase_norm is None or plan_key is None \
            or target.get("kind") != "assessment_evidence_current":
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "target invalid; zero write"}
    state_path = pc.physgo_dir(root) / pc.STATE_JSON_FILENAME
    if not state_path.is_file():
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "state.json missing; zero write"}
    source_sha = state_v2_schema.sha256_hex(state_path.read_bytes())
    planned_source = plan.get("source_snapshot_sha256")
    state = pc.read_state_json(root)
    if not isinstance(state, dict):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "state.json invalid; zero write"}
    carrier = state.get("legacy_migrations")
    if carrier is None:
        carrier = {"schema_version": 1, "entries": []}
    if not isinstance(carrier, dict):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "legacy_migrations carrier invalid; zero write"}
    carrier = json.loads(json.dumps(carrier, ensure_ascii=False))
    entries = carrier.setdefault("entries", [])
    if not isinstance(entries, list):
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "legacy_migrations.entries invalid; zero write"}
    migration_id = plan.get("migration_id") or (
        "mig-" + state_v2_schema.canonical_sha256({
            "target": target,
            "source_snapshot_sha256": planned_source or source_sha})[:16])
    current = plan.get("entry_preview", {}).get("current") \
        if isinstance(plan.get("entry_preview"), dict) else None
    if not isinstance(current, dict):
        current = {"legacy_fields_preserved": True, "evidence_versions": {}}
    current = {
        "legacy_fields_preserved": True,
        "evidence_versions": dict(current.get("evidence_versions") or {}),
    }
    entry = {
        "migration_id": migration_id,
        "target": {"phase": phase_norm, "plan": plan_key,
                   "kind": "assessment_evidence_current"},
        "approved_plan_sha256": declared_sha,
        "approval": {"by": approval_record["by"].strip(),
                     "at": approval_record["at"].strip(),
                     "quote": approval_record["quote"].strip()},
        "source_snapshot_sha256": planned_source or source_sha,
        "created_at": created_at or plan.get("created_at") or _now_iso(),
        "current": current,
    }
    existing = [e for e in entries if isinstance(e, dict)
                and e.get("migration_id") == migration_id]
    if existing:
        left = {k: v for k, v in existing[0].items() if k != "created_at"}
        right = {k: v for k, v in entry.items() if k != "created_at"}
        if left == right:
            return {"ok": True, "written": False, "idempotent": True,
                    "entry": existing[0], "carrier": carrier,
                    "note": "same approved migration already present; no-op"}
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "conflicting migration_id in carrier; zero write"}
    if planned_source != source_sha:
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "source snapshot changed since plan; zero write"}
    entries.append(entry)
    carrier_errors = state_v2_schema.validate_legacy_migrations(carrier)
    if carrier_errors:
        return {"ok": False, "written": False,
                "error_code": E_LEGACY_MIGRATION_UNAPPROVED,
                "error": "carrier validation failed; zero write",
                "errors": carrier_errors}
    old_snapshot = {k: json.loads(json.dumps(v, ensure_ascii=False))
                    for k, v in state.items()
                    if k not in ("legacy_migrations", "_synced_at")}
    state["legacy_migrations"] = carrier
    try:
        save_state(root, state)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "written": False,
                "error_code": getattr(exc, "error_code", None)
                or E_LEGACY_MIGRATION_UNAPPROVED,
                "error": str(exc)}
    # Preserve old fields/acceptance byte-equivalent (cause no edits)
    persisted = pc.read_state_json(root) or {}
    preserved = all(k in persisted and persisted.get(k) == v
                    for k, v in old_snapshot.items())
    return {"ok": True, "written": True,
            "migration_id": migration_id, "entry": entry,
            "carrier": carrier, "old_fields_preserved": preserved}


def _history_package_ref(root: Path, ref: dict, *,
                         log_path: Path | None = None) -> dict:
    from . import history_contract as hc
    errs = state_v2_schema.validate_archive_ref(ref)
    if errs:
        return {"ok": False, "error_code": "E_ARCHIVE_REF_INVALID",
                "errors": errs}
    if ref.get("package_type") != "history":
        return {"ok": False,
                "error_code": "E_HISTORY_PACKAGE_TYPE_MISMATCH",
                "error": "history archive_ref package_type must be history",
                "package": ref.get("package")}
    pkg = ref.get("package")
    manifest_path = root / "PhysGo" / "archived" / str(pkg) / "MANIFEST.json"
    if not manifest_path.is_file():
        return {"ok": False, "error_code": "E_HISTORY_PACKAGE_MISSING",
                "error": f"history package manifest missing: {pkg}",
                "package": pkg, "manifest_path": str(manifest_path)}
    try:
        doc = json.loads(manifest_path.read_text(encoding="utf-8"))
        core = doc["manifest_core"]
        manifest_sha = hc.compute_manifest_core_sha(core) \
            if hasattr(hc, "compute_manifest_core_sha") \
            else state_v2_schema.canonical_sha256(core)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return {"ok": False, "error_code": "E_HISTORY_PACKAGE_INVALID",
                "error": f"manifest unreadable/corrupt: {exc}",
                "package": pkg, "manifest_path": str(manifest_path)}
    if manifest_sha != ref.get("manifest_sha256"):
        return {"ok": False, "error_code": "E_HISTORY_PACKAGE_HASH_MISMATCH",
                "error": "manifest_core sha256 mismatch archive_ref",
                "package": pkg, "manifest_path": str(manifest_path)}
    if core.get("package") != pkg:
        return {"ok": False, "error_code": "E_HISTORY_PACKAGE_MISMATCH",
                "error": "manifest package mismatch archive_ref",
                "package": pkg, "manifest_path": str(manifest_path)}
    if core.get("package_type") != "history":
        return {"ok": False, "error_code": hc.E_ARCHIVE_EVENT_FAMILY,
                "error": "history package manifest must have package_type history",
                "package": pkg, "manifest_path": str(manifest_path)}
    log_file = log_path or (root / "PhysGo" / "archived" / "ARCHIVE-LOG.jsonl")
    log_ok = True
    log_note = "log absent (manifest mapping only)"
    if log_file.is_file():
        try:
            events = [json.loads(ln) for ln in
                      log_file.read_text(encoding="utf-8").splitlines()
                      if ln.strip()]
            seq_errors = hc.validate_log_sequence(events)
            if seq_errors:
                log_ok = False
                log_note = "archive log invalid: " + "; ".join(
                    str(e.get("error")) for e in seq_errors[:3])
                return {"ok": False, "package": pkg,
                        "package_type": "history", "manifest_core": core,
                        "manifest_path": str(manifest_path),
                        "manifest_sha256": manifest_sha,
                        "log_ok": False, "log_note": log_note,
                        "error_code": "E_HISTORY_LOG_MISMATCH",
                        "errors": seq_errors}
            pkg_events = [e for e in events if isinstance(e, dict)
                          and e.get("package") == pkg]
            history_events = [
                e for e in pkg_events
                if e.get("event_type") in ("history_apply",
                                           "history_restore",
                                           "history_resummarize")
                and e.get("package_type") == "history"]
            if any(e not in history_events for e in pkg_events):
                return {"ok": False, "package": pkg,
                        "package_type": "history", "manifest_core": core,
                        "manifest_path": str(manifest_path),
                        "manifest_sha256": manifest_sha,
                        "log_ok": False,
                        "log_note": "cross-family event for history package",
                        "error_code": "E_HISTORY_EVENT_FAMILY_MISMATCH"}
            if not history_events:
                log_ok = False
                log_note = "no history archive log event for package"
            else:
                manifest_file_sha = state_v2_schema.sha256_hex(
                    manifest_path.read_bytes())
                bad_event = next(
                    (e for e in history_events
                     if e.get("manifest_core_sha256") != manifest_sha
                     or e.get("manifest_file_sha256") != manifest_file_sha),
                    None)
                if bad_event is not None:
                    return {"ok": False, "package": pkg,
                            "package_type": "history",
                            "manifest_core": core,
                            "manifest_path": str(manifest_path),
                            "manifest_sha256": manifest_sha,
                            "log_ok": False,
                            "log_note": "log manifest hash mismatch",
                            "error_code": "E_HISTORY_LOG_MISMATCH"}
                log_note = f"log events={len(history_events)}"
        except (OSError, ValueError) as exc:
            log_ok = False
            log_note = f"log invalid: {exc}"
    return {"ok": bool(log_ok), "package": pkg,
            "package_type": "history", "manifest_core": core,
            "manifest_path": str(manifest_path), "manifest_sha256": manifest_sha,
            "log_ok": bool(log_ok), "log_note": log_note,
            **({"error_code": "E_HISTORY_LOG_MISMATCH"} if not log_ok else {})}


def _history_index_mapping_errors(entry: dict, core: dict, *,
                                  deep: bool = False) -> list[dict]:
    """Check history_index entry fields against MANIFEST items (fail-closed)."""
    errors: list[dict] = []
    if not isinstance(entry, dict) or not isinstance(core, dict):
        return [{"error_code": "E_HISTORY_INDEX_MISMATCH",
                 "error": "history_index entry/manifest invalid"}]
    ref = entry.get("archive_ref") if isinstance(entry.get("archive_ref"),
                                               dict) else {}
    eid = entry.get("entry_id")
    ref_eid = ref.get("entry_id")
    if ref_eid is not None and ref_eid != eid:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index entry_id conflicts archive_ref.entry_id"})
    if not isinstance(eid, str) or not eid:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index entry_id required for manifest mapping"})
        return errors
    items = core.get("items") if isinstance(core.get("items"), list) else []
    candidates = [
        it for it in items
        if isinstance(it, dict) and it.get("role") == "history_entry"
        and it.get("entry_id") == eid]
    if not candidates:
        return errors + [{
            "error_code": ("E_HISTORY_DEEP_INDEX_MISMATCH" if deep
                           else "E_HISTORY_INDEX_MISMATCH"),
            "error": f"history_index entry {eid!r} not found in package "
                     "manifest items"}]
    if len(candidates) > 1:
        return errors + [{
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": f"history_index entry {eid!r} maps to multiple manifest "
                     "items"}]
    item = candidates[0]
    list_name = entry.get("list")
    orig_path = item.get("original_path")
    expected_prefix = f"#/{list_name}/" if isinstance(list_name, str) else None
    item_list = item.get("list")
    if not isinstance(list_name, str) or not list_name:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index list required"})
    elif not ((isinstance(orig_path, str)
               and expected_prefix is not None
               and expected_prefix in orig_path)
              or item_list == list_name):
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": f"history_index list {list_name!r} conflicts manifest "
                     f"item original_path {orig_path!r}"})
    entry_sha = entry.get("original_entry_sha256")
    ref_sha = ref.get("original_entry_sha256")
    if ref_sha is not None and ref_sha != entry_sha:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index original_entry_sha256 conflicts "
                     "archive_ref"})
    item_sha = item.get("original_entry_sha256")
    if not isinstance(entry_sha, str) or not isinstance(item_sha, str) \
            or entry_sha != item_sha:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index original_entry_sha256 missing or conflicts "
                     "manifest item"})
    arch_path = entry.get("archive_path", ref.get("archive_path"))
    item_arch = item.get("archive_path")
    if not isinstance(arch_path, str) or not isinstance(item_arch, str) \
            or arch_path != item_arch:
        errors.append({
            "error_code": "E_HISTORY_INDEX_MISMATCH",
            "error": "history_index archive_path missing or conflicts manifest "
                     "item"})
    if deep:
        seen_ids: set[str] = set()
        for idx, it in enumerate(items):
            if not isinstance(it, dict):
                errors.append({
                    "error_code": "E_HISTORY_DEEP_INDEX_MISMATCH",
                    "error": f"manifest items[{idx}] must be an object"})
                continue
            if it.get("role") != "history_entry":
                continue
            iid = it.get("entry_id")
            if not isinstance(iid, str) or not iid:
                errors.append({
                    "error_code": "E_HISTORY_DEEP_INDEX_MISMATCH",
                    "error": f"manifest items[{idx}] missing entry_id"})
            elif iid in seen_ids:
                errors.append({
                    "error_code": "E_HISTORY_DEEP_INDEX_MISMATCH",
                    "error": f"manifest duplicate entry_id {iid!r}"})
            else:
                seen_ids.add(iid)
            if not isinstance(it.get("original_entry_sha256"), str):
                errors.append({
                    "error_code": "E_HISTORY_DEEP_INDEX_MISMATCH",
                    "error": f"manifest items[{idx}] missing "
                             "original_entry_sha256"})
            if not isinstance(it.get("archive_path"), str):
                errors.append({
                    "error_code": "E_HISTORY_DEEP_INDEX_MISMATCH",
                    "error": f"manifest items[{idx}] missing archive_path"})
    return errors


def resolve_archived_entry(root: str | Path, entry_id: str | None = None,
                           *, list_name: str | None = None,
                           package: str | None = None,
                           archive_ref: dict | None = None) -> dict:
    """Resolve a retired entry via history_index/MANIFEST/ARCHIVE-LOG mapping."""
    rroot = Path(root).resolve()
    state = pc.read_state_json(rroot) or {}
    if archive_ref is not None:
        if not isinstance(archive_ref, dict):
            return {"ok": False, "resolved": False,
                    "error_code": "E_ARCHIVE_REF_INVALID",
                    "errors": [{
                        "code": "E_ARCHIVE_REF_INVALID",
                        "path": "archive_ref",
                        "message": "archive_ref must be an object"}]}
        ref_eid = archive_ref.get("entry_id")
        if entry_id is not None and ref_eid is not None \
                and entry_id != ref_eid:
            return {"ok": False, "resolved": False,
                    "error_code": "E_HISTORY_INDEX_MISMATCH",
                    "error": "caller entry_id conflicts archive_ref.entry_id"}
        ref_pkg = archive_ref.get("package")
        if package is not None and ref_pkg is not None \
                and package != ref_pkg:
            return {"ok": False, "resolved": False,
                    "error_code": "E_HISTORY_INDEX_MISMATCH",
                    "error": "package argument conflicts archive_ref.package"}
        ref_schema_errors = state_v2_schema.validate_archive_ref(archive_ref)
        if ref_schema_errors:
            return {"ok": False, "resolved": False,
                    "error_code": "E_ARCHIVE_REF_INVALID",
                    "errors": ref_schema_errors}
    hi = state.get("history_index") if isinstance(state, dict) else None
    entries = hi.get("entries") if isinstance(hi, dict) else []
    matches = []
    if isinstance(entries, list):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if not isinstance(entry.get("archive_ref"), dict):
                continue
            if entry_id is not None and entry.get("entry_id") != entry_id:
                continue
            if list_name is not None and entry.get("list") != list_name:
                continue
            if package is not None \
                    and entry["archive_ref"].get("package") != package:
                continue
            if archive_ref is not None \
                    and entry["archive_ref"] != archive_ref:
                continue
            matches.append(entry)
    if len(matches) > 1:
        return {"ok": False, "resolved": False,
                "error_code": "E_HISTORY_RESOLUTION_AMBIGUOUS",
                "error": "multiple history_index entries match",
                "candidates": matches}
    if len(matches) == 1:
        entry = matches[0]
        pkg_info = _history_package_ref(rroot, entry["archive_ref"])
        if not pkg_info.get("ok"):
            return {"ok": False, "resolved": False,
                    "source": "history_index", **pkg_info}
        map_errors = _history_index_mapping_errors(
            entry, pkg_info.get("manifest_core") or {})
        if map_errors:
            return {"ok": False, "resolved": False,
                    "source": "history_index",
                    "error_code": "E_HISTORY_INDEX_MISMATCH",
                    "error": "history_index entry conflicts package manifest "
                             "mapping",
                    "errors": map_errors,
                    "entry": entry,
                    "package": pkg_info.get("package"),
                    "manifest_path": pkg_info.get("manifest_path")}
        return {
            "ok": True, "resolved": True, "source": "history_index",
            "entry": entry, "archive_ref": entry["archive_ref"],
            "package": pkg_info["package"],
            "manifest_path": pkg_info["manifest_path"],
            "manifest_sha256": pkg_info["manifest_sha256"],
            "original_entry_sha256": entry.get("original_entry_sha256"),
            "evidence_pointer": f"{pkg_info['manifest_path']}#/manifest_core/items",
            "package_verified": True, "log_note": pkg_info.get("log_note"),
        }
    # No index entry: bounded scan of registered history packages only
    hist_root = rroot / "PhysGo" / "archived" / "history"
    found: list[dict] = []
    ref_filter: dict = {}
    if archive_ref is not None:
        ref_info = _history_package_ref(rroot, archive_ref)
        if not ref_info.get("ok"):
            return {"ok": False, "resolved": False,
                    "source": "package_mapping", **ref_info}
        if package is not None and package != archive_ref.get("package"):
            return {"ok": False, "resolved": False,
                    "source": "package_mapping",
                    "error_code": "E_HISTORY_INDEX_MISMATCH",
                    "error": "package argument conflicts archive_ref.package"}
        package = archive_ref.get("package")
        ref_filter = archive_ref
    ref_eid = ref_filter.get("entry_id") if ref_filter else None
    expected_eid = entry_id if entry_id is not None else ref_eid
    ref_unaccepted = (ref_filter.get("unaccepted_archive")
                      if ref_filter else None)
    ref_original_sha = (ref_filter.get("original_sha256")
                        if ref_filter else None)
    if hist_root.is_dir() and not hist_root.is_symlink():
        try:
            children = sorted(hist_root.iterdir())
        except OSError:
            children = []
        for child in children:
            if not child.is_dir() or child.is_symlink() \
                    or child.name.startswith("."):
                continue
            pkg = f"history/{child.name}"
            if package is not None and pkg != package:
                continue
            manifest = child / "MANIFEST.json"
            if not manifest.is_file():
                continue
            try:
                doc = json.loads(manifest.read_text(encoding="utf-8"))
                core = doc["manifest_core"]
            except (OSError, ValueError, KeyError, TypeError):
                continue
            if ref_unaccepted is not None \
                    and core.get("unaccepted_archive") != ref_unaccepted:
                continue
            items = core.get("items") if isinstance(core, dict) else []
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    continue
                if item.get("role") not in ("history_entry",):
                    continue
                if expected_eid is not None \
                        and item.get("entry_id") != expected_eid:
                    continue
                if list_name is not None:
                    orig_path = str(item.get("original_path") or "")
                    if item.get("list") != list_name \
                            and f"#/{list_name}/" not in orig_path:
                        continue
                if ref_filter:
                    if ref_filter.get("original_entry_sha256") is not None \
                            and ref_filter.get("original_entry_sha256") \
                            != item.get("original_entry_sha256"):
                        continue
                    if ref_filter.get("archive_path") is not None \
                            and ref_filter.get("archive_path") \
                            != item.get("archive_path"):
                        continue
                    if ref_original_sha is not None:
                        candidates = {
                            value for value in (
                                item.get("original_sha256"),
                                core.get("original_sha256"))
                            if value is not None}
                        if ref_original_sha not in candidates:
                            continue
                if not isinstance(item.get("entry_id"), str) \
                        or not item.get("entry_id"):
                    continue
                found.append({"package": pkg, "item": item,
                              "manifest_path": str(manifest),
                              "manifest_sha256": state_v2_schema.canonical_sha256(core)})
    if len(found) > 1:
        return {"ok": False, "resolved": False,
                "error_code": "E_HISTORY_RESOLUTION_AMBIGUOUS",
                "error": "multiple package mappings match",
                "candidates": found}
    if len(found) == 1:
        rec = found[0]
        return {
            "ok": True, "resolved": True, "source": "package_mapping",
            "index_entry": None, "item": rec["item"],
            "package": rec["package"],
            "manifest_path": rec["manifest_path"],
            "manifest_sha256": rec["manifest_sha256"],
            "evidence_pointer": f"{rec['manifest_path']}#/manifest_core/items",
            "note": "history_index entry absent/pruned; package mapping resolves",
        }
    return {"ok": False, "resolved": False,
            "error_code": "E_HISTORY_ENTRY_NOT_FOUND",
            "error": "no history package/manifest mapping found "
                     "(fail-closed, not silently dropped)"}


def verify_history_packages(root: str | Path, *, deep: bool = False) -> dict:
    """Read-only verify of history_index/package mapping (default vs --deep)."""
    rroot = Path(root).resolve()
    state = pc.read_state_json(rroot) or {}
    hi = state.get("history_index") if isinstance(state, dict) else None
    entries = hi.get("entries") if isinstance(hi, dict) else []
    errors: list[dict] = []
    checked = 0
    if entries is not None and not isinstance(entries, list):
        errors.append({"error_code": "E_HISTORY_INDEX_INVALID",
                       "error": "history_index.entries must be list"})
        entries = []
    for idx, entry in enumerate(entries or []):
        if not isinstance(entry, dict):
            continue
        checked += 1
        ref = entry.get("archive_ref")
        if not isinstance(ref, dict):
            errors.append({"error_code": "E_HISTORY_INDEX_INVALID",
                           "error": f"history_index.entries[{idx}] missing "
                                    "archive_ref"})
            continue
        info = _history_package_ref(rroot, ref)
        if not info.get("ok"):
            errors.append({"error_code": info.get("error_code",
                                                  "E_HISTORY_PACKAGE_INVALID"),
                           "error": info.get("error",
                                             "history package mapping invalid"),
                           "locator": f"history_index.entries[{idx}]"})
            continue
        if deep:
            map_errors = _history_index_mapping_errors(
                entry, info.get("manifest_core") or {}, deep=True)
            for err in map_errors:
                errors.append({**err,
                               "locator": f"history_index.entries[{idx}]"})
        else:
            map_errors = _history_index_mapping_errors(
                entry, info.get("manifest_core") or {}, deep=False)
            for err in map_errors:
                errors.append({**err,
                               "locator": f"history_index.entries[{idx}]"})
    # package scan bounded history root: report packages without index entries
    hist_root = rroot / "PhysGo" / "archived" / "history"
    pkg_count = 0
    if hist_root.is_dir() and not hist_root.is_symlink():
        try:
            children = [p for p in sorted(hist_root.iterdir())
                        if p.is_dir() and not p.is_symlink()
                        and not p.name.startswith(".")]
        except OSError:
            children = []
        pkg_count = len(children)
        for child in children:
            manifest = child / "MANIFEST.json"
            if not manifest.is_file():
                errors.append({
                    "error_code": "E_HISTORY_PACKAGE_MISSING",
                    "error": f"history package manifest missing: "
                             f"history/{child.name}"})
    return {"ok": not errors, "errors": errors,
            "checked_index_entries": checked, "package_count": pkg_count,
            "deep": bool(deep), "read_only": True}


def build_state_history_migration_plan(root: str | Path, selection, **kwargs):
    """S7.1 alias delegating to context_ops canonical compression plan builder."""
    from . import context_ops
    return context_ops.build_state_history_migration_plan(
        root, selection, **kwargs)
