"""convention 与 result 操作（P5 命令层）。

convention：读/写 state.json convention_lock + CONVENTIONS.md（机器行同步）。
result：intermediate_results 增查（state.json 权威 + STATE.md 镜像区）。
"""

from __future__ import annotations


import datetime
import re
from pathlib import Path

from . import project_context as pc
from . import state_ops
from . import tx_lock

_locked = tx_lock.locked  # 0.9.8 §4.2：单一实现

# 官方标准约定键（词汇表；值可为 None 表示未锁）
STANDARD_KEYS = (
    "metric_signature", "fourier_convention", "natural_units", "gauge_choice",
    "regularization_scheme", "renormalization_scheme", "coordinate_system",
    "spin_basis", "state_normalization", "coupling_convention", "index_positioning",
    "time_ordering", "commutation_convention", "levi_civita_sign",
    "generator_normalization", "covariant_derivative_sign", "gamma_matrix_convention",
    "creation_annihilation_order", "custom_conventions",
)


# ─── convention ───────────────────────────────────────────────────────────────


def convention_list(root: str | Path) -> dict:
    state = pc.read_state_json(root)
    lock = state.get("convention_lock") if state else {}
    lock = lock if isinstance(lock, dict) else {}
    conventions_md = pc.read_text_file(pc.physgo_dir(root) / pc.CONVENTIONS_FILENAME)
    locked = {k: v for k, v in lock.items() if v is not None and k != "custom_conventions"}
    return {
        "conventions_md_exists": conventions_md is not None,
        "locked": locked,
        "unlocked_keys": [k for k in STANDARD_KEYS if k != "custom_conventions"
                          and (k not in lock or lock.get(k) is None)],
        "custom_conventions": lock.get("custom_conventions") or {},
    }


@_locked
def convention_set(root: str | Path, key: str, value: str) -> dict:
    from . import archive_tx
    try:
        state = state_ops.load_state(root)
        lock = state.setdefault("convention_lock", {})
        lock[key] = value
        state_ops.save_state(root, state)
        _sync_conventions_md(root, lock)
        return {"ok": True, "key": key, "value": value}
    except archive_tx.ArchiveTxError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": exc.message, "key": key}


def convention_bullet(key: str, value) -> str:
    """Convention Lock 区 canonical 机器行（0.9.6-b4：写口/校验共用单一渲染源）。"""
    return f"- {key}: {value}"


def _sync_conventions_md(root: str | Path, lock: dict) -> None:
    """CONVENTIONS.md Convention Lock 区同步（S2-3：机器行只落区内，不碰手写区）。"""
    path = pc.physgo_dir(root) / pc.CONVENTIONS_FILENAME
    if path.is_file():
        lines = path.read_text(encoding="utf-8").splitlines()
    else:
        lines = ["# Conventions", "", "## Convention Lock", ""]
    from .state_ops import _section_bounds
    start, end = _section_bounds(lines, "Convention Lock")
    if start < 0:
        if lines and lines[-1].strip():
            lines.append("")
        lines.append("## Convention Lock")
        start = len(lines)
        end = len(lines)
    # 区内删除旧机器行（精确 key 集合）与占位行；人工 bullet 一律保留
    # （0.9.5-b1 B7：旧实现按 `- <词>:` 泛模式过滤，会误删人工说明行）
    machine_keys = {k for k in STANDARD_KEYS if k != "custom_conventions"}
    machine_keys.update(k for k in lock if k != "custom_conventions")
    machine_re = re.compile(r"^- (" + "|".join(
        sorted(re.escape(k) for k in machine_keys)) + r"): ")
    kept = []
    for i, line in enumerate(lines):
        if start < i < end:
            stripped = line.strip()
            if stripped in ("No conventions locked yet.", "None yet.", "None", "-"):
                continue
            if machine_re.match(stripped):
                continue
        kept.append(line)
    lines = kept
    start2, end2 = _section_bounds(lines, "Convention Lock")
    # 0.9.6-b4：canonical 行统一走 convention_bullet（单一渲染源，供校验比对）
    new_rows = [convention_bullet(key, value) for key, value in lock.items()
                if value is not None and key != "custom_conventions"]
    if new_rows:
        insert_at = end2
        while insert_at > start2 + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines[insert_at:insert_at] = new_rows
    state_ops._owner_write_bytes(
        root, relpath=f"{pc.PROJECT_DIR_NAME}/{pc.CONVENTIONS_FILENAME}",
        data="\n".join(lines) + "\n", operation="conventions_sync",
        target="conventions_lock", actor="convention_ops",
        section="convention_lock")


def convention_vocabulary(root: str | Path) -> dict:
    state = pc.read_state_json(root)
    lock = state.get("convention_lock") if state else {}
    lock = lock if isinstance(lock, dict) else {}
    vocab = {k: k.replace("_", " ") for k in STANDARD_KEYS}
    vocab.update({k: k.replace("_", " ") for k in lock if k not in STANDARD_KEYS})
    return {"vocabulary": vocab}


# ─── result（intermediate_results） ──────────────────────────────────────────


@_locked
def result_add(root: str | Path, *, result_id: str, description: str, equation: str | None = None,
               units: str | None = None, validity: str | None = None, phase: str | None = None,
               verified: bool = False) -> dict:
    from . import archive_tx
    state_ops._raise_owner_barrier(root)
    try:
        archive_tx.assert_phase_write_allowed(root, phase)
        state = state_ops.load_state(root)
        results = state.setdefault("intermediate_results", [])
        if not isinstance(results, list):
            results = []
            state["intermediate_results"] = results
        record = {
            "id": result_id,
            "description": description,
            "equation": equation,
            "units": units,
            "validity": validity,
            "phase": phase,
            "verified": verified,
            "recorded_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        }
        results.append(record)
        state_ops.save_state(root, state)  # 0.9.5-b1（B4）：权威 JSON 先提交，镜像后投影
        pending = False
        try:
            lines = state_ops._read_state_md(root)
            if lines is None:
                raise OSError(f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME} missing")
            state_ops._ensure_section(lines, "Intermediate Results")
            state_ops._placeholder_replaced(lines, "Intermediate Results")
            state_ops._append_bullet(lines, "Intermediate Results",
                                     state_ops.result_bullet(record))
            state_ops._write_state_md(root, lines)
        except OSError:
            # 0.9.6-b4：镜像失败不静默（json 已权威提交）→ additive mirror_sync_pending
            pending = True
            state_ops._mark_mirror_pending(root, state)
        return {"ok": True, "added": record, "result_count": len(results),
                "mirror_sync_pending": pending}
    except archive_tx.ArchiveTxError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": exc.message, "result_id": result_id}
    except archive_tx.ArchiveTxError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": exc.message, "result_id": result_id}


def result_show(root: str | Path, result_id: str | None = None) -> dict:
    state = pc.read_state_json(root)
    results = state.get("intermediate_results") if state else None
    results = results if isinstance(results, list) else []
    if result_id is None:
        return {"results": results}
    for r in results:
        if isinstance(r, dict) and r.get("id") == result_id:
            return {"result": r}
    return {"result": None}


_RESULT_SEARCH_FIELDS = ("id", "description", "equation", "units", "validity", "phase")


def result_search(root: str | Path, term: str) -> dict:
    state = pc.read_state_json(root)
    results = state.get("intermediate_results") if state else None
    results = results if isinstance(results, list) else []
    term_l = term.lower()
    # S3（v0.4.0 模拟 B）：搜索域扩展至全部可检索字段（原仅 description）
    hits = [r for r in results if isinstance(r, dict) and any(
        term_l in str(r.get(f, "")).lower() for f in _RESULT_SEARCH_FIELDS)]
    return {"hits": hits}


@_locked
def result_persist(root: str | Path, result_id: str) -> dict:
    """persist-derived（C10：锁内重读 + WAL 屏障 + owner 原语/CAS 写；Part 6 归档写门）。"""
    from . import archive_tx
    state_ops._raise_owner_barrier(root)
    try:
        state = state_ops.load_state(root)
        results = state.setdefault("intermediate_results", [])
        for r in results:
            if isinstance(r, dict) and r.get("id") == result_id:
                archive_tx.assert_phase_write_allowed(root, r.get("phase"))
                r["verified"] = True
                state_ops.save_state(root, state)
                return {"ok": True, "persisted": r, "verified": True}
    except archive_tx.ArchiveTxError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": exc.message, "result_id": result_id}
    raise ValueError(f"result not found: {result_id}")
