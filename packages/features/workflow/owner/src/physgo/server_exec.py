"""server_exec — PhysGo v1.1.0 Part 4 本地单执行器与 append-only v2 账本。

本模块覆盖 CODE-PLAN W2-C1（`SERVER-ACTION.md` v2 信封/混合 reader/append/
状态推导）与 W1-C3（`server approve`/`server run` 单执行器）。后续 chunk 继续在
这里补充执行路径；D37 summary 更新由 W2-C2 的 `server_doc.py` 薄 adapter 接管。

关键不变量：
- `SERVER-ACTION.md` 只追加：旧 v1 记录只读保留、逐字节不变；新 v2 记录续 `
  seq`/`prev=sha256(上一原始行)`，单次 O_APPEND + fsync；不自动修复/重写。
- 锁内 WAL 屏障只消费 canonical `wal_guard.assert_no_pending_wal(root,
  allow_archive_tx=None)`；缺失/接口不符抛 `E_SHARED_WRITE_UNAVAILABLE`，绝不
  回退直写/另造第二原语。
- `server run` 只执行计划固定 argv（固定 token 数组，shell=False），不拼
  shell、不追加参数；任何外部 argv 前同锁持久追加 `start` + fsync；`aborted`
  （只读 precheck 漂移/前置不满足）零变更远端调用；失败/未知/已执行禁重放。
"""

from __future__ import annotations

import hashlib
import importlib
import json
import errno
import os
import re
import selectors
import stat
import subprocess
import time
import unicodedata
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Mapping

from . import atomic_io, server_gate, tx_lock
from .server_gate import (GateError, OPS_SET, PLAN_ID_RE,
                          PROCEDURAL_BOUNDARY_TEXT, canonical_json)

SCHEMA = "physgo/server-action"
SCHEMA_VERSION_V2 = 2
LEDGER_REL = "PhysGo/SERVER-ACTION.md"
ACTIONS_REL = "PhysGo/server-actions"
PLAN_ACTIONS_REL = "PhysGo/server-actions"
HEX64 = re.compile(r"^[0-9a-f]{64}$")
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?"
                    r"(?:Z|[+-]\d{2}:\d{2})$")

V2_RECORD_TYPES = ("plan", "approval", "start", "result")
V2_ENVELOPE_KEYS = ("schema", "schema_version", "record", "seq", "prev",
                    "recorded_at", "body")
V2_BODY_KEYS = {
    "plan": ("plan_id", "plan_sha256", "plan_path", "op", "risk_level",
             "server_code", "alias_row_hash", "target_root", "created_at",
             "expires_at", "summary"),
    "approval": ("plan_id", "plan_sha256", "approved_by", "approved_at",
                 "approval_quote", "approval_scope", "approved_via",
                 "recorded_at"),
    "start": ("plan_id", "plan_sha256", "attempt", "started_at",
              "argv_sha256", "commands_count", "baseline_sha256",
              "approval_record_sha256"),
    "result": ("plan_id", "plan_sha256", "start_record_sha256", "outcome",
               "exit_code", "failure_kind", "commands_executed",
               "started_at", "ended_at", "recorded_at", "run_log",
               "run_log_sha256", "run_log_bytes", "transcript",
               "transcript_sha256", "received_manifest",
               "received_manifest_hash", "backup_manifest",
               "backup_manifest_hash", "quarantine_manifest",
               "quarantine_manifest_hash", "job_ids", "notes"),
}
OUTCOMES = ("success", "failed", "aborted", "unknown")

_MISSING = object()


def _raise(code: str, detail: str) -> None:
    raise GateError(code, detail)


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _parse_iso(value: Any, code: str = "E_LEDGER_INTEGRITY",
               what: str = "timestamp") -> datetime:
    if not isinstance(value, str) or not ISO_RE.fullmatch(value):
        _raise(code, f"{what}: 非 ISO-8601 带时区: {value!r}")
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        _raise(code, f"{what}: ISO-8601 非法: {value!r}")
    if moment.tzinfo is None or moment.utcoffset() is None:
        _raise(code, f"{what}: 必须带时区: {value!r}")
    return moment


def _iso(moment: datetime) -> str:
    return moment.astimezone().isoformat(timespec="seconds")


def _now_dt(now: Any = None) -> datetime:
    if now is None:
        return datetime.now().astimezone()
    if isinstance(now, str):
        return server_gate._parse_iso(now, "E_USAGE", "now")
    if isinstance(now, datetime):
        return now if now.tzinfo is not None else now.astimezone()
    _raise("E_USAGE", f"now 类型非法: {type(now).__name__}")


def _require_keys(obj: Any, keys: tuple[str, ...], what: str,
                  code: str = "E_LEDGER_INTEGRITY") -> dict:
    if not isinstance(obj, dict):
        _raise(code, f"{what}: 必须为 JSON 对象")
    expected = set(keys)
    unknown = set(obj) - expected
    if unknown:
        _raise(code, f"{what}: 含未知键 {sorted(unknown)}")
    missing = expected - set(obj)
    if missing:
        _raise(code, f"{what}: 缺键 {sorted(missing)}")
    return obj


def _check_hex(value: Any, what: str, code: str = "E_LEDGER_INTEGRITY") -> str:
    if not isinstance(value, str) or not HEX64.fullmatch(value):
        _raise(code, f"{what}: 必须为 64 位小写 hex")
    return value


def _check_str(value: Any, what: str, *, allow_none: bool = False,
               nonempty: bool = True,
               code: str = "E_LEDGER_INTEGRITY") -> str | None:
    if value is None and allow_none:
        return None
    if not isinstance(value, str) or (nonempty and not value.strip()):
        _raise(code, f"{what}: 必须为非空字符串")
    return value


def _check_int(value: Any, what: str, *, min_value: int = 0,
               allow_none: bool = False,
               code: str = "E_LEDGER_INTEGRITY") -> int | None:
    if value is None and allow_none:
        return None
    if type(value) is not int or value < min_value:
        _raise(code, f"{what}: 必须为 int >= {min_value}")
    return value


def _no_float_or_bool_where_int(value: Any, what: str) -> None:
    """递归拒绝 float（账本 v2 不允许 float）；bool 仅允许在明确 bool 字段。"""
    if isinstance(value, float):
        _raise("E_LEDGER_INTEGRITY", f"{what}: 禁止 float")
    if isinstance(value, list):
        for item in value:
            _no_float_or_bool_where_int(item, what)
    elif isinstance(value, dict):
        for item in value.values():
            _no_float_or_bool_where_int(item, what)


def _validate_v2_body(record_type: str, body: Any) -> None:
    keys = V2_BODY_KEYS[record_type]
    _require_keys(body, keys, f"v2 {record_type}.body")
    _no_float_or_bool_where_int(body, f"v2 {record_type}.body")
    plan_id = body["plan_id"]
    if not isinstance(plan_id, str) or not PLAN_ID_RE.fullmatch(plan_id):
        _raise("E_LEDGER_INTEGRITY", f"v2 {record_type}.plan_id 非法")
    _check_hex(body["plan_sha256"], f"v2 {record_type}.plan_sha256")
    if record_type == "plan":
        if not isinstance(body["plan_path"], str) or not body["plan_path"]:
            _raise("E_LEDGER_INTEGRITY", "v2 plan.plan_path 非法")
        if body["op"] not in OPS_SET:
            _raise("E_LEDGER_INTEGRITY", f"v2 plan.op 非法: {body['op']!r}")
        if body["risk_level"] not in ("normal", "high"):
            _raise("E_LEDGER_INTEGRITY", "v2 plan.risk_level 非法")
        _check_str(body["server_code"], "v2 plan.server_code")
        _check_hex(body["alias_row_hash"], "v2 plan.alias_row_hash")
        _check_str(body["target_root"], "v2 plan.target_root")
        if not isinstance(body["target_root"], str) \
                or not body["target_root"].startswith("/"):
            _raise("E_LEDGER_INTEGRITY", "v2 plan.target_root 非绝对路径")
        created = _parse_iso(body["created_at"], what="v2 plan.created_at")
        expires = _parse_iso(body["expires_at"], what="v2 plan.expires_at")
        if expires <= created:
            _raise("E_LEDGER_INTEGRITY", "v2 plan.expires_at <= created_at")
        _check_str(body["summary"], "v2 plan.summary")
    elif record_type == "approval":
        if body["approved_by"] != "user":
            _raise("E_LEDGER_INTEGRITY", "v2 approval.approved_by 必须为 user")
        _parse_iso(body["approved_at"], what="v2 approval.approved_at")
        quote = _check_str(body["approval_quote"], "v2 approval.approval_quote")
        if quote is not None and (quote != _nfc(quote)
                                  or not (4 <= len(quote) <= 2000)
                                  or re.search(r"[\x00-\x09\x0b-\x1f\x7f]",
                                               quote)):
            _raise("E_LEDGER_INTEGRITY", "v2 approval.approval_quote 非法")
        _check_str(body["approval_scope"], "v2 approval.approval_scope")
        if body["approved_via"] != "user-quote-bound":
            _raise("E_LEDGER_INTEGRITY",
                   "v2 approval.approved_via 必须为 user-quote-bound")
        _parse_iso(body["recorded_at"], what="v2 approval.recorded_at")
    elif record_type == "start":
        _check_int(body["attempt"], "v2 start.attempt", min_value=1)
        _parse_iso(body["started_at"], what="v2 start.started_at")
        _check_hex(body["argv_sha256"], "v2 start.argv_sha256")
        _check_int(body["commands_count"], "v2 start.commands_count")
        _check_hex(body["baseline_sha256"], "v2 start.baseline_sha256")
        _check_hex(body["approval_record_sha256"],
                   "v2 start.approval_record_sha256")
    else:
        if body["outcome"] not in OUTCOMES:
            _raise("E_LEDGER_INTEGRITY",
                   f"v2 result.outcome 非法: {body['outcome']!r}")
        _check_hex(body["start_record_sha256"],
                   "v2 result.start_record_sha256")
        _check_int(body["exit_code"], "v2 result.exit_code",
                   min_value=-256, allow_none=True)
        if body["failure_kind"] is not None:
            _check_str(body["failure_kind"], "v2 result.failure_kind")
        _check_int(body["commands_executed"], "v2 result.commands_executed")
        _parse_iso(body["started_at"], what="v2 result.started_at")
        ended = _parse_iso(body["ended_at"], what="v2 result.ended_at")
        started = _parse_iso(body["started_at"], what="v2 result.started_at")
        if ended < started:
            _raise("E_LEDGER_INTEGRITY", "v2 result.ended_at < started_at")
        _parse_iso(body["recorded_at"], what="v2 result.recorded_at")
        _check_str(body["run_log"], "v2 result.run_log", allow_none=True)
        if body["run_log_sha256"] is not None:
            _check_hex(body["run_log_sha256"], "v2 result.run_log_sha256")
        _check_int(body["run_log_bytes"], "v2 result.run_log_bytes",
                   allow_none=True)
        _check_str(body["transcript"], "v2 result.transcript",
                   allow_none=True)
        if body["transcript_sha256"] is not None:
            _check_hex(body["transcript_sha256"],
                       "v2 result.transcript_sha256")
        for field_name in ("received_manifest", "backup_manifest",
                           "quarantine_manifest"):
            _check_str(body[field_name], f"v2 result.{field_name}",
                       allow_none=True)
            hash_value = body[f"{field_name}_hash"]
            if hash_value is not None:
                _check_hex(hash_value, f"v2 result.{field_name}_hash")
        jobs = body["job_ids"]
        if not isinstance(jobs, list) or not all(
                isinstance(job, str) and job for job in jobs):
            _raise("E_LEDGER_INTEGRITY", "v2 result.job_ids 非法")
        _check_str(body["notes"], "v2 result.notes", allow_none=False,
                   nonempty=False)


def validate_v2_envelope(record: Any, index: int,
                         expected_prev: str | None) -> str:
    """校验单条 v2 信封（closed keys/链/body）；返回 canonical JSON line。"""
    _require_keys(record, V2_ENVELOPE_KEYS,
                  f"第 {index + 1} 条 v2 记录")
    if record.get("schema") != SCHEMA:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 schema 非法")
    if type(record.get("schema_version")) is not int \
            or record["schema_version"] != SCHEMA_VERSION_V2:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 schema_version 非法")
    rec_type = record.get("record")
    if rec_type not in V2_RECORD_TYPES:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 record 未知: {rec_type!r}")
    if type(record.get("seq")) is not int or record["seq"] != index + 1:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 seq 断链（期望 {index + 1}，"
               f"实际 {record.get('seq')!r}）")
    prev = record.get("prev")
    if index == 0:
        if prev is not None:
            _raise("E_LEDGER_INTEGRITY", "首条记录 prev 必须为 null")
    elif not isinstance(prev, str) or not HEX64.fullmatch(prev) \
            or prev != expected_prev:
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 prev 断链")
    recorded_at = record.get("recorded_at")
    _parse_iso(recorded_at, what=f"第 {index + 1} 条记录 recorded_at")
    # 禁止 v2 信封混入 bundle_hash 或其他键（已在 closed keys 顶部拒绝）
    _validate_v2_body(rec_type, record.get("body"))
    return json.dumps(record, ensure_ascii=False, separators=(",", ":"),
                      allow_nan=False)


def _record_pair_sets(records: list[dict]) -> dict[str, dict[str, list[dict]]]:
    grouped: dict[str, dict[str, list[dict]]] = {}
    for rec in records:
        if rec.get("schema_version") != SCHEMA_VERSION_V2:
            continue
        body = rec.get("body") or {}
        plan_id = body.get("plan_id")
        if not isinstance(plan_id, str):
            continue
        bucket = grouped.setdefault(plan_id, {kind: [] for kind in
                                              V2_RECORD_TYPES})
        bucket[rec["record"]].append(rec)
    return grouped


def validate_v2_records(ledger: Any) -> dict[str, dict[str, list[dict]]]:
    """跨版本链约束：v2 唯一 plan/approval/start/result 及 hash 绑定。"""
    records = ledger.records
    raw_lines = getattr(ledger, "raw_lines", [])
    raw_by_id = {id(rec): raw_lines[i] for i, rec in enumerate(records)
                 if i < len(raw_lines)}
    grouped = _record_pair_sets(records)
    for plan_id, bucket in grouped.items():
        counts = {kind: len(items) for kind, items in bucket.items()}
        for kind in ("plan", "approval", "start", "result"):
            if counts[kind] > 1:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: {kind} 记录不唯一")
        if counts["plan"] != 1:
            _raise("E_LEDGER_INTEGRITY",
                   f"plan {plan_id}: 存在 approval/start/result 但缺 plan")
        plan = bucket["plan"][0]
        plan_body = plan["body"]
        if counts["approval"] and bucket["approval"][0]["body"]["plan_sha256"] \
                != plan_body["plan_sha256"]:
            _raise("E_LEDGER_INTEGRITY",
                   f"plan {plan_id}: approval plan_sha256 不匹配")
        if counts["start"]:
            if not counts["approval"]:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: start 缺 approval")
            start = bucket["start"][0]
            if start["body"]["plan_sha256"] != plan_body["plan_sha256"]:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: start plan_sha256 不匹配")
            expected_appr_sha = sha256_hex(
                raw_by_id[id(bucket["approval"][0])].encode("utf-8"))
            if start["body"]["approval_record_sha256"] != expected_appr_sha:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: start approval_record_sha256 不匹配")
        if counts["result"]:
            if not counts["start"]:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: result 缺 start")
            result = bucket["result"][0]
            if result["body"]["plan_sha256"] != plan_body["plan_sha256"]:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: result plan_sha256 不匹配")
            expected_start_sha = sha256_hex(
                raw_by_id[id(bucket["start"][0])].encode("utf-8"))
            if result["body"]["start_record_sha256"] != expected_start_sha:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: result start_record_sha256 不匹配")
    return grouped


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _ledger_conf():
    from . import server_ops
    return server_ops


def read_mixed_ledger(root: str | Path):
    """读取并校验 v1/v2 混合账本（v1 逐字节只读、v2 封闭 schema/链/状态）。"""
    from . import server_ops
    try:
        ledger = server_ops.read_ledger(root)
    except GateError:
        raise
    except Exception as exc:
        if getattr(exc, "code", None):
            _raise(exc.code, getattr(exc, "detail", str(exc)))
        raise
    return ledger


def _v2_envelope(record: str, seq: int, prev: str | None,
                 body: dict, recorded_at: str) -> dict:
    return {
        "schema": SCHEMA,
        "schema_version": SCHEMA_VERSION_V2,
        "record": record,
        "seq": seq,
        "prev": prev,
        "recorded_at": recorded_at,
        "body": body,
    }


def append_v2_record(root: str | Path, record: str, body: dict, *,
                     recorded_at: str | None = None) -> dict:
    """锁内调用方持项目锁：读取当前链尾 → 单次 O_APPEND 写 v2 记录 + fsync。"""
    if record not in V2_RECORD_TYPES:
        _raise("E_LEDGER_INTEGRITY", f"v2 record 类型非法: {record!r}")
    so = _ledger_conf()
    ledger = read_mixed_ledger(root)
    index = len(ledger.records)
    seq = index + 1
    prev = (sha256_hex(ledger.raw_lines[-1].encode("utf-8"))
            if ledger.raw_lines else None)
    recorded = recorded_at or _iso(datetime.now().astimezone())
    envelope = _v2_envelope(record, seq, prev, body, recorded)
    line = validate_v2_envelope(envelope, index, prev)
    path = Path(root) / LEDGER_REL
    payload = f"```json\n{line}\n```\n".encode("utf-8")
    try:
        fd = os.open(str(path), os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
    except OSError as exc:
        _raise("E_IO", f"账本打开失败: {exc}")
    try:
        size = os.fstat(fd).st_size
        prefix = b""
        if size == 0:
            prefix = so.LEDGER_HEADER.encode("utf-8")
        elif os.pread(fd, 1, size - 1) != b"\n":
            prefix = b"\n"
        data = prefix + payload
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written is None or written <= 0:
                raise OSError("short write on ledger append")
            view = view[written:]
        os.fsync(fd)
    except OSError as exc:
        _raise("E_IO", f"账本追加失败: {exc}")
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    envelope_line_sha = sha256_hex(line.encode("utf-8"))
    return {
        "seq": seq,
        "prev": prev,
        "envelope": envelope,
        "line": line,
        "record_sha256": envelope_line_sha,
        "path": str(path),
    }


def derive_plan_states(ledger_or_records: Any) -> dict[str, dict[str, Any]]:
    """由 v1/v2 混合记录推导 v2 plan 状态（唯一记录/禁重放）。"""
    if hasattr(ledger_or_records, "records"):
        records = ledger_or_records.records
    else:
        records = list(ledger_or_records)
    grouped = _record_pair_sets(records)
    states: dict[str, dict[str, Any]] = {}
    for plan_id, bucket in grouped.items():
        counts = {kind: len(items) for kind, items in bucket.items()}
        for kind in ("plan", "approval", "start", "result"):
            if counts[kind] > 1:
                _raise("E_LEDGER_INTEGRITY",
                       f"plan {plan_id}: {kind} 记录不唯一")
        if counts["plan"] != 1:
            _raise("E_LEDGER_INTEGRITY",
                   f"plan {plan_id}: 存在 approval/start/result 但缺 plan")
        plan_rec = bucket["plan"][0]
        approval_rec = bucket["approval"][0] if counts["approval"] else None
        start_rec = bucket["start"][0] if counts["start"] else None
        result_rec = bucket["result"][0] if counts["result"] else None
        if start_rec and not approval_rec:
            _raise("E_LEDGER_INTEGRITY", f"plan {plan_id}: start 缺 approval")
        if result_rec and not start_rec:
            _raise("E_LEDGER_INTEGRITY", f"plan {plan_id}: result 缺 start")
        plan_body = plan_rec["body"]
        outcome = result_rec["body"]["outcome"] if result_rec else None
        if result_rec is None and start_rec is not None:
            status = "unknown"
            phase = "started"
            replayable = False
            consumed = False
        elif result_rec is None and approval_rec is not None:
            status, phase, replayable, consumed = ("approved", "approved",
                                                   True, False)
        elif result_rec is None:
            status, phase, replayable, consumed = ("planned", "planned",
                                                   False, False)
        else:
            status = outcome
            phase = "result"
            replayable = False
            consumed = True
        state = {
            "plan_id": plan_id,
            "plan_sha256": plan_body["plan_sha256"],
            "status": status,
            "phase": phase,
            "effective_status": ("unknown" if status == "unknown" else status),
            "outcome": outcome,
            "replayable": replayable,
            "executable": status == "approved",
            "consumed": consumed,
            "has_plan": True,
            "has_approval": approval_rec is not None,
            "has_start": start_rec is not None,
            "has_result": result_rec is not None,
            "plan": plan_rec,
            "approval": approval_rec,
            "start": start_rec,
            "result": result_rec,
        }
        states[plan_id] = state
    return states


def plan_record_body_from_plan(plan: Mapping[str, Any]) -> dict[str, Any]:
    """由已验证 plan 生成 v2 `plan` 账本 body（closed keys）。"""
    plan_id = plan["plan_id"]
    return {
        "plan_id": plan_id,
        "plan_sha256": plan["plan_sha256"],
        "plan_path": f"{PLAN_ACTIONS_REL}/{plan_id}/plan.json",
        "op": plan["op"],
        "risk_level": plan["risk_level"],
        "server_code": plan["server"]["code"],
        "alias_row_hash": plan["server"]["alias_row_hash"],
        "target_root": plan["target_root"],
        "created_at": plan["created_at"],
        "expires_at": plan["expires_at"],
        "summary": plan["summary"],
    }


# ─────────────────────────────────────────────────────────────────────────────
# D37/WAL canonical adapter（缺失/接口不符 fail-closed，无第二原语）
# ─────────────────────────────────────────────────────────────────────────────


def _load_wal_guard():
    try:
        wg = importlib.import_module(f"{__package__}.wal_guard")
    except Exception as exc:
        _raise("E_SHARED_WRITE_UNAVAILABLE",
               f"canonical wal_guard 不可用: {type(exc).__name__}: {exc}")
    for attr in ("assert_no_pending_wal", "archive_wal_pending",
                 "WalPendingError", "ArchiveOwnerTx"):
        if not hasattr(wg, attr):
            _raise("E_SHARED_WRITE_UNAVAILABLE",
                   f"canonical wal_guard 缺接口: {attr}")
    if not callable(getattr(wg, "assert_no_pending_wal", None)) \
            or not callable(getattr(wg, "archive_wal_pending", None)):
        _raise("E_SHARED_WRITE_UNAVAILABLE",
               "canonical wal_guard 接口不可调用")
    return wg


def _wal_preflight(root: str | Path) -> None:
    """锁内统一 WAL 屏障：Part4 普通写一律 allow_archive_tx=None。"""
    wg = _load_wal_guard()
    try:
        wg.assert_no_pending_wal(root, None, allow_archive_tx=None)
    except GateError:
        raise
    except Exception as exc:
        code = getattr(exc, "error_code", None)
        if code == "E_WAL_PENDING" or isinstance(
                exc, getattr(wg, "WalPendingError")):
            _raise("E_WAL_PENDING", str(exc))
        if isinstance(exc, TypeError):
            _raise("E_SHARED_WRITE_UNAVAILABLE",
                   f"canonical wal_guard 接口不符: {exc}")
        _raise("E_WAL_PENDING", f"WAL 预检失败: {type(exc).__name__}: {exc}")


class _LockedProject:
    """project_lock 包装：PhysGo 缺失 → E_PROJECT；超时 → E_IO。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self._cm = None

    def __enter__(self):
        physgo = self.root / "PhysGo"
        try:
            st = os.lstat(physgo)
        except FileNotFoundError:
            _raise("E_PROJECT", f"非有效项目根（PhysGo/ 不存在）: {self.root}")
        except OSError as exc:
            _raise("E_IO", f"PhysGo/ 不可访问: {exc}")
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            _raise("E_PROJECT", f"PhysGo/ 必须是普通目录: {physgo}")
        try:
            self._cm = tx_lock.project_lock(self.root)
            self._cm.__enter__()
        except ValueError as exc:
            _raise("E_PROJECT", str(exc))
        except tx_lock.TxLockTimeout as exc:
            _raise("E_IO", str(exc))
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._cm is not None:
            return self._cm.__exit__(exc_type, exc, tb)
        return False


def _read_regular_bytes(path: Path, *, missing_code: str, what: str,
                        max_bytes: int) -> bytes:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        _raise(missing_code, f"{what} 不存在: {path}")
    except OSError as exc:
        _raise("E_IO", f"{what} 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN", f"{what} 不得为 symlink: {path}")
    if not stat.S_ISREG(st.st_mode):
        _raise("E_IO", f"{what} 不是普通文件: {path}")
    if st.st_size > max_bytes:
        _raise("E_LIMIT", f"{what} 超过大小上限: {st.st_size} > {max_bytes}")
    try:
        return path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"{what} 读取失败: {exc}")


def _record_raw_sha(ledger: Any, rec: dict) -> str:
    for index, item in enumerate(ledger.records):
        if item is rec:
            return sha256_hex(ledger.raw_lines[index].encode("utf-8"))
    _raise("E_LEDGER_INTEGRITY", "无法定位账本记录原始行")


# ─────────────────────────────────────────────────────────────────────────────
# approve：受管写口（锁内 WAL 预检 → 校验 → plan/approval 落盘 → v2 账本）
# ─────────────────────────────────────────────────────────────────────────────


def _normalize_quote(quote: Any) -> str:
    if not isinstance(quote, str):
        _raise("E_APPROVAL_FIELDS", "approval quote 必须为字符串")
    normalized = _nfc(quote).strip()
    if not (4 <= len(normalized) <= 2000):
        _raise("E_APPROVAL_FIELDS",
               "approval quote 去空白后必须为 4–2000 字符")
    if re.search(r"[\x00-\x09\x0b-\x1f\x7f]", normalized):
        _raise("E_APPROVAL_FIELDS",
               "approval quote 含除换行外的控制字符")
    return normalized


def _approval_scope(plan: Mapping[str, Any]) -> str:
    return (f"{plan['plan_id']}; server={plan['server']['code']}; "
            f"op={plan['op']}; target={plan['target_root']}; "
            f"commands={len(plan['argv'])}; "
            f"plan_sha256={plan['plan_sha256']}")


def _approval_window(plan: Mapping[str, Any], approved_dt: datetime,
                     now_dt: datetime) -> None:
    created = server_gate._parse_iso(plan["created_at"], "E_PLAN_SCHEMA",
                                     "created_at")
    expires = server_gate._parse_iso(plan["expires_at"], "E_PLAN_SCHEMA",
                                     "expires_at")
    if now_dt >= expires:
        _raise("E_PLAN_EXPIRED", "plan 已过期，拒绝批准")
    if approved_dt < created - timedelta(seconds=60):
        _raise("E_APPROVAL_WINDOW",
               "approved_at 早于 plan.created_at - 60s")
    upper = min(now_dt + timedelta(seconds=300), expires)
    if approved_dt > upper:
        _raise("E_APPROVAL_WINDOW",
               "approved_at 晚于 min(now+300s, expires_at)")


def _ensure_server_actions_dir(root: Path) -> Path:
    sa = root / "PhysGo" / "server-actions"
    try:
        st = os.lstat(sa)
    except FileNotFoundError:
        return sa
    except OSError as exc:
        _raise("E_IO", f"server-actions 目录不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN",
               "PhysGo/server-actions 不得为 symlink")
    if not stat.S_ISDIR(st.st_mode):
        _raise("E_IO", "PhysGo/server-actions 必须是目录")
    return sa


def _plan_path(root: Path, plan_id: str) -> Path:
    return root / PLAN_ACTIONS_REL / plan_id / "plan.json"


def _approval_path(root: Path, plan_id: str) -> Path:
    return root / PLAN_ACTIONS_REL / plan_id / "approval.json"


def approve_plan(root: str | Path, plan_doc: Any, quote: str,
                 approved_at: str | None = None, *, now: Any = None) -> dict:
    """受管写口：锁内 WAL 预检 → 绑定 plan_sha256/原话/时间落盘 + v2 记录。"""
    root_path = Path(root)
    now_dt = _now_dt(now)
    normalized_quote = _normalize_quote(quote)
    if not isinstance(plan_doc, Mapping):
        _raise("E_PLAN_SCHEMA", "plan JSON 必须为对象")
    plan = dict(plan_doc)
    if not isinstance(plan.get("plan_id"), str) \
            or not PLAN_ID_RE.fullmatch(plan["plan_id"]):
        _raise("E_PLAN_SCHEMA", "plan_id 非法")
    plan_id = plan["plan_id"]
    if approved_at is None:
        approved_dt = now_dt
    else:
        if not isinstance(approved_at, str) or not approved_at.strip():
            _raise("E_APPROVAL_WINDOW", "approved_at 必须为 ISO-8601 文本")
        approved_dt = server_gate._parse_iso(approved_at, "E_APPROVAL_WINDOW",
                                             "approved_at")
    with _LockedProject(root_path):
        _wal_preflight(root_path)
        ledger = read_mixed_ledger(root_path)
        states = derive_plan_states(ledger)
        if plan_id in states:
            _raise("E_PLAN_ALREADY_APPROVED",
                   f"plan {plan_id} 已存在 plan/approval/start/result 记录；"
                   "不允许重复批准/半批准重试，请重新生成 plan")
        server_gate.validate_plan(plan, root_path, now_dt)
        _approval_window(plan, approved_dt, now_dt)
        # 文件级查重（崩溃间隙留下的 plan/approval 文件也不可复用）
        sa_dir = _ensure_server_actions_dir(root_path)
        plan_dir = sa_dir / plan_id
        try:
            os.lstat(plan_dir)
        except FileNotFoundError:
            pass
        except OSError as exc:
            _raise("E_IO", f"plan 目录不可访问: {exc}")
        else:
            _raise("E_PLAN_ALREADY_APPROVED",
                   f"plan 目录已存在: {plan_dir}；请重新生成 plan")
        plan_path = _plan_path(root_path, plan_id)
        approval_path = _approval_path(root_path, plan_id)
        now_iso = _iso(now_dt)
        approval_body = {
            "plan_id": plan_id,
            "plan_sha256": plan["plan_sha256"],
            "approved_by": "user",
            "approved_at": approved_dt.isoformat(timespec="seconds"),
            "approval_quote": normalized_quote,
            "approval_scope": _approval_scope(plan),
            "approved_via": "user-quote-bound",
            "recorded_at": now_iso,
        }
        # 先做计划/批准记录 body 校验，避免写文件后才发现 schema 错误
        plan_body = plan_record_body_from_plan(plan)
        _validate_v2_body("plan", plan_body)
        _validate_v2_body("approval", approval_body)
        if not sa_dir.exists():
            try:
                sa_dir.mkdir(parents=False, exist_ok=True, mode=0o700)
            except OSError as exc:
                _raise("E_IO", f"server-actions 目录创建失败: {exc}")
        try:
            plan_dir.mkdir(parents=False, exist_ok=False, mode=0o700)
        except FileExistsError:
            _raise("E_PLAN_ALREADY_APPROVED",
                   f"plan 目录已存在: {plan_dir}")
        except OSError as exc:
            _raise("E_IO", f"plan 目录创建失败: {exc}")
        try:
            atomic_io.write_text_atomic(
                plan_path, canonical_json(plan).decode("utf-8"), mode=0o600)
            atomic_io.write_text_atomic(
                approval_path,
                canonical_json(approval_body).decode("utf-8"), mode=0o600)
            plan_res = append_v2_record(
                root_path, "plan", plan_body, recorded_at=now_iso)
            approval_res = append_v2_record(
                root_path, "approval", approval_body, recorded_at=now_iso)
        except GateError:
            raise
        except OSError as exc:
            _raise("E_IO", f"approve 落盘失败: {exc}")
    return {
        "schema_version": 2,
        "command": "server approve",
        "approved": True,
        "plan_id": plan_id,
        "plan_sha256": plan["plan_sha256"],
        "approved_at": approval_body["approved_at"],
        "approval_scope": approval_body["approval_scope"],
        "approval": approval_body,
        "plan_path": f"{PLAN_ACTIONS_REL}/{plan_id}/plan.json",
        "approval_path": f"{PLAN_ACTIONS_REL}/{plan_id}/approval.json",
        "plan_record_seq": plan_res["seq"],
        "approval_record_seq": approval_res["seq"],
        "plan_record_sha256": plan_res["record_sha256"],
        "approval_record_sha256": approval_res["record_sha256"],
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
        "exit_code": 0,
    }


def _validate_approval_for_plan(approval: Mapping[str, Any],
                                plan: Mapping[str, Any],
                                now_dt: datetime) -> None:
    if approval.get("plan_id") != plan["plan_id"]:
        _raise("E_APPROVAL_FIELDS", "approval.plan_id 与 plan 不一致")
    if approval.get("plan_sha256") != plan["plan_sha256"]:
        _raise("E_APPROVAL_FIELDS", "approval.plan_sha256 与 plan 不一致")
    if approval.get("approved_by") != "user":
        _raise("E_APPROVAL_FIELDS", "approval.approved_by 必须为 user")
    if approval.get("approved_via") != "user-quote-bound":
        _raise("E_APPROVAL_FIELDS",
               "approval.approved_via 必须为 user-quote-bound")
    normalized_quote = _normalize_quote(approval.get("approval_quote"))
    if approval.get("approval_quote") != normalized_quote:
        _raise("E_APPROVAL_FIELDS", "approval_quote 必须为 NFC/去空白")
    if approval.get("approval_scope") != _approval_scope(plan):
        _raise("E_APPROVAL_FIELDS",
               "approval_scope 必须等于引擎派生串")
    approved_dt = server_gate._parse_iso(
        approval.get("approved_at"), "E_APPROVAL_FIELDS", "approved_at")
    _approval_window(plan, approved_dt, now_dt)
    server_gate._parse_iso(approval.get("recorded_at"),
                           "E_APPROVAL_FIELDS", "recorded_at")


# ─────────────────────────────────────────────────────────────────────────────
# run：本地单执行器（锁内 WAL/基线重验 → start fsync → 固定 argv → result）
# ─────────────────────────────────────────────────────────────────────────────


def _ledger_prefix_validator(ledger: Any, plan_id: str):
    def validator(plan: Mapping[str, Any]) -> bool:
        tail = (plan.get("baseline") or {}).get("local_ledger_tail_hash")
        if tail is None:
            prefix_len = 0
        else:
            found = -1
            for index, raw in enumerate(ledger.raw_lines):
                if sha256_hex(raw.encode("utf-8")) == tail:
                    found = index
                    break
            if found < 0:
                return False
            prefix_len = found + 1
        for rec in ledger.records[prefix_len:]:
            if rec.get("schema_version") != SCHEMA_VERSION_V2:
                return False
            if rec.get("record") not in ("plan", "approval"):
                return False
            if (rec.get("body") or {}).get("plan_id") != plan_id:
                return False
        return True
    return validator


def _compare_plan_record(plan: Mapping[str, Any], rec: Mapping[str, Any]) -> None:
    body = rec.get("body") or {}
    expected = plan_record_body_from_plan(plan)
    if dict(body) != expected:
        _raise("E_LEDGER_INTEGRITY",
               "账本 plan 记录与冻结 plan.json 不一致")


MAX_RUN_LOG_BYTES = server_gate.MAX_RUN_LOG_BYTES
MAX_TRANSCRIPT_BYTES = server_gate.MAX_TRANSCRIPT_BYTES


def _terminate_child(proc: Any) -> None:
    try:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
    except (OSError, subprocess.SubprocessError):
        pass


def _execute_one(root: Path, cmd: list[str], timeout_sec: int, *,
                 output_limit: int | None = None) -> dict:
    """唯一受审计外部 argv 调用点：固定 argv/shell=False/有界流式捕获。

    F4：stdout+stderr 合并字节上限（默认 run.log 上限；可随 transcript 余量
    收紧）与命令 timeout 均在执行期强制；超限/超时立即终止进程并返回
    output_limit/timeout 标记，不无界缓冲、不挂死。
    """
    limit = MAX_RUN_LOG_BYTES if output_limit is None \
        else max(0, int(output_limit))
    start = time.monotonic()
    try:
        proc = subprocess.Popen(
            list(cmd), cwd=str(root), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, shell=False, bufsize=0)
    except OSError as exc:
        return {"returncode": None, "timeout": False,
                "output_limit": False, "error": f"{type(exc).__name__}: {exc}",
                "stdout": "", "stderr": "", "stdout_len": 0,
                "stderr_len": 0}
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    timed_out = False
    output_limit_hit = False
    selector = selectors.DefaultSelector()
    streams: list[tuple[Any, str]] = []
    try:
        if proc.stdout is not None:
            streams.append((proc.stdout, "stdout"))
        if proc.stderr is not None:
            streams.append((proc.stderr, "stderr"))
        for stream, tag in streams:
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ, tag)
        open_fds = {stream.fileno() for stream, _tag in streams}
        while open_fds:
            remaining = timeout_sec - (time.monotonic() - start)
            if remaining <= 0:
                timed_out = True
                break
            events = selector.select(timeout=min(remaining, 0.05))
            if not events:
                if proc.poll() is not None:
                    events = selector.select(timeout=0)
                    if not events:
                        break
                else:
                    continue
            limit_now = False
            for key, _mask in events:
                stream = key.fileobj
                tag = key.data
                fd = stream.fileno()
                try:
                    chunk = os.read(fd, 65536)
                except BlockingIOError:
                    continue
                except OSError:
                    chunk = b""
                if not chunk:
                    try:
                        selector.unregister(stream)
                    except Exception:
                        pass
                    open_fds.discard(fd)
                    continue
                total = len(buffers["stdout"]) + len(buffers["stderr"])
                room = max(0, limit - total)
                if len(chunk) > room:
                    if room > 0:
                        buffers[tag].extend(chunk[:room])
                    output_limit_hit = True
                    limit_now = True
                    break
                buffers[tag].extend(chunk)
            if limit_now:
                break
        if timed_out or output_limit_hit:
            _terminate_child(proc)
        else:
            remaining = timeout_sec - (time.monotonic() - start)
            if remaining <= 0:
                timed_out = True
                _terminate_child(proc)
            else:
                try:
                    proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    _terminate_child(proc)
    finally:
        try:
            selector.close()
        except Exception:
            pass
        for stream, _tag in streams:
            try:
                stream.close()
            except Exception:
                pass
    rc = None if timed_out else proc.poll()
    stdout = bytes(buffers["stdout"]).decode("utf-8", errors="replace")
    stderr = bytes(buffers["stderr"]).decode("utf-8", errors="replace")
    return {
        "returncode": rc, "timeout": timed_out,
        "output_limit": output_limit_hit, "error": None,
        "stdout": stdout, "stderr": stderr,
        "stdout_len": len(buffers["stdout"]),
        "stderr_len": len(buffers["stderr"]),
    }


class _TranscriptWriter:
    """F4/R2-F2：运行中有界流式 transcript（≤MAX_TRANSCRIPT_BYTES）。

    安全创建：仅新建 server-actions/<plan>/transcript.txt；父目录必须是项目内
    真实普通目录（拒绝 symlink/containment 逃逸）；最终文件用
    O_CREAT|O_EXCL|O_NOFOLLOW 以 0600 创建，已存在/硬链接冲突/symlink 一律
    fail-closed，不 follow、不覆盖、不触碰目标。流式写入受总字节余量约束，
    fd 上循环写满并 fsync；无输出时删除自建空文件（result transcript=null）。
    """

    def __init__(self, root: Path, plan_id: str):
        self.root = root
        self.plan_id = plan_id
        self.path = root / PLAN_ACTIONS_REL / plan_id / "transcript.txt"
        self.rel = f"{PLAN_ACTIONS_REL}/{plan_id}/transcript.txt"
        self._fd: int | None = None
        self._ino: int | None = None
        self._dev: int | None = None
        self._hasher = hashlib.sha256()
        self.bytes = 0
        self.remaining = max(0, int(MAX_TRANSCRIPT_BYTES))
        self.limit_hit = False
        self.error: str | None = None
        self._open_secure()

    @staticmethod
    def _validate_parents(root: Path, plan_id: str) -> Path:
        plan_dir = root / PLAN_ACTIONS_REL / plan_id
        actions_dir = root / "PhysGo" / "server-actions"
        for check_path, label in (
                (root / "PhysGo", "PhysGo 目录"),
                (actions_dir, "server-actions 目录"),
                (plan_dir, "plan 目录")):
            try:
                pst = os.lstat(check_path)
            except FileNotFoundError:
                raise GateError("E_PRECONDITION",
                                f"{label}不存在: {check_path}")
            except OSError as exc:
                raise GateError("E_IO", f"{label}不可访问: {exc}")
            if stat.S_ISLNK(pst.st_mode):
                raise GateError("E_SYMLINK_FORBIDDEN",
                                f"{label}不得为 symlink（transcript 拒绝）")
            if not stat.S_ISDIR(pst.st_mode):
                raise GateError("E_IO", f"{label}必须为普通目录")
        expected = os.path.realpath(os.path.join(
            str(root), PLAN_ACTIONS_REL, plan_id))
        actual = os.path.realpath(str(plan_dir))
        if actual != expected:
            raise GateError("E_PATH_ESCAPE",
                            "transcript 路径越出项目 server-actions 根")
        return plan_dir

    def _open_secure(self) -> None:
        self._validate_parents(self.root, self.plan_id)
        flags = (os.O_WRONLY | os.O_CREAT | os.O_EXCL
                 | getattr(os, "O_NOFOLLOW", 0))
        try:
            fd = os.open(str(self.path), flags, 0o600)
        except FileExistsError:
            try:
                ost = os.lstat(self.path)
            except OSError as exc:
                raise GateError("E_PRECONDITION",
                                f"transcript.txt 存在冲突: {exc}")
            if stat.S_ISLNK(ost.st_mode):
                raise GateError("E_SYMLINK_FORBIDDEN",
                                "transcript.txt 不得为 symlink（拒绝覆盖）")
            raise GateError("E_PRECONDITION",
                            "transcript.txt 已存在（拒绝覆盖/硬链接冲突）")
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise GateError("E_SYMLINK_FORBIDDEN",
                                "transcript.txt 不得为 symlink")
            raise GateError("E_IO", f"transcript.txt 创建失败: {exc}")
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise GateError("E_FILE_SPECIAL",
                                "transcript.txt 必须为新普通文件且无硬链接")
            os.fchmod(fd, 0o600)
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.unlink(str(self.path))
            except OSError:
                pass
            raise
        self._fd = fd
        self._ino = st.st_ino
        self._dev = st.st_dev

    def write(self, text: str) -> None:
        if not text:
            return
        if self._fd is None:
            raise GateError("E_IO", "transcript 文件已关闭")
        data = text.encode("utf-8", errors="replace")
        if len(data) > self.remaining:
            raise GateError("E_LIMIT",
                            "transcript 超过 MAX_TRANSCRIPT_BYTES（拒绝截断成功）")
        try:
            view = memoryview(data)
            while view:
                written = os.write(self._fd, view)
                if written is None or written <= 0:
                    raise OSError("short write on transcript")
                view = view[written:]
        except OSError as exc:
            self.error = f"{type(exc).__name__}: {exc}"
            raise GateError("E_IO", f"transcript 写入失败: {exc}")
        self._hasher.update(data)
        self.bytes += len(data)
        self.remaining -= len(data)

    def close(self) -> tuple[str | None, str | None]:
        if self._fd is not None:
            try:
                os.fsync(self._fd)
                st = os.fstat(self._fd)
                if st.st_size != self.bytes:
                    raise OSError(
                        f"transcript 大小不符: {st.st_size} != {self.bytes}")
            except OSError as exc:
                self.error = f"{type(exc).__name__}: {exc}"
                try:
                    os.close(self._fd)
                except OSError:
                    pass
                self._fd = None
                raise GateError("E_IO", f"transcript fsync/校验失败: {exc}")
            try:
                os.close(self._fd)
            except OSError as exc:
                self._fd = None
                raise GateError("E_IO", f"transcript 关闭失败: {exc}")
            self._fd = None
        if self.bytes > 0:
            return self.rel, self._hasher.hexdigest()
        # 无输出：删除自建空文件（仅当仍是同 dev/ino 普通文件）
        try:
            st = os.lstat(self.path)
            if stat.S_ISREG(st.st_mode) and st.st_ino == self._ino \
                    and st.st_dev == self._dev:
                os.unlink(str(self.path))
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise GateError("E_IO", f"transcript 清理空文件失败: {exc}")
        return None, None

    def abort(self) -> None:
        try:
            self.close()
        except GateError:
            pass


def _preflight_transcript_target(root: Path, plan_id: str) -> None:
    """R3-F2：start 前预检 transcript 路径；仅清理无 start 记录下的
    孤立零长度自有普通文件（nlink==1），任何 symlink/硬链接/非空/异常
    类型 fail-closed，绝不触碰 victim/既有证据。"""
    path = root / PLAN_ACTIONS_REL / plan_id / "transcript.txt"
    _TranscriptWriter._validate_parents(root, plan_id)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise GateError("E_IO", f"transcript.txt 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        raise GateError("E_SYMLINK_FORBIDDEN",
                        "transcript.txt 不得为 symlink（拒绝覆盖）")
    if not stat.S_ISREG(st.st_mode):
        raise GateError("E_FILE_SPECIAL",
                        "transcript.txt 必须为普通文件（拒绝清理）")
    if st.st_nlink != 1:
        raise GateError("E_PRECONDITION",
                        "transcript.txt 硬链接冲突（拒绝清理/覆盖）")
    if st.st_size != 0:
        raise GateError("E_PRECONDITION",
                        "transcript.txt 已存在非空证据（拒绝覆盖）")
    # 调用方已确认账本无 start/result（未消费）；同 dev/ino 零长度普通
    # 文件（孤立空 transcript，仅可能来自 start 前崩溃/夹具）安全清理，
    # 随后在 start 成功后用 O_EXCL|O_NOFOLLOW 新建。
    try:
        os.unlink(str(path))
    except OSError as exc:
        raise GateError("E_IO", f"transcript.txt 孤立空文件清理失败: {exc}")


def _decode_exc_output(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", errors="replace")
    return str(value)


def _ssh_remote(cmd: list[str]) -> list[str] | None:
    if not cmd or cmd[0] != "ssh" or len(cmd) < 5:
        return None
    return cmd[4:]


def _target_abs(plan: Mapping[str, Any], rel: str) -> str:
    return server_gate._path_join(plan["target_root"], rel)


def _under_target(plan: Mapping[str, Any], path: str) -> str | None:
    target = plan["target_root"].rstrip("/") or "/"
    if path == target:
        return ""
    if target != "/" and path.startswith(target + "/"):
        return path[len(target) + 1:]
    return None


def _precheck_test_expected_zero(plan: Mapping[str, Any], path: str) -> bool:
    op = plan["op"]
    payload = plan["payload"]
    if op == "upload":
        return payload.get("precondition") == "all_exist"
    if op == "download":
        return True
    if op == "remote-modify":
        src_abs = _target_abs(plan, payload["src"])
        if path == src_abs:
            return True
        if payload.get("dst"):
            dst_abs = _target_abs(plan, payload["dst"])
            if path == dst_abs:
                return bool(plan["overwrite"])
        return False
    if op == "control-edit":
        return True
    if op in ("delete-quarantine", "backup"):
        return True
    if op == "restore":
        for entry in payload.get("manifest", []):
            if path == entry["source_path"]:
                return True
        if _under_target(plan, path) is not None:
            return bool(plan["overwrite"])
        return False
    if op == "job-submit":
        return True
    return True


def _precheck_expected_hash(plan: Mapping[str, Any],
                            path: str) -> str | None:
    op = plan["op"]
    payload = plan["payload"]
    if op == "upload":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in plan["backup"]["manifest"]:
                if entry["rel"] == rel:
                    return entry.get("sha256")
    if op == "control-edit":
        if path == _target_abs(plan, payload["remote"]):
            return payload["old_sha256"]
    if op == "remote-modify":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in plan["backup"]["manifest"]:
                if entry["rel"] == rel:
                    return entry.get("sha256")
    if op == "restore":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in plan["backup"]["manifest"]:
                if entry["rel"] == rel:
                    return entry.get("sha256")
    if op == "restore":
        for entry in payload.get("manifest", []):
            if path == entry["source_path"]:
                return entry["sha256"]
    if op == "delete-quarantine":
        for entry in plan["quarantine"]["manifest"]:
            if path == entry["original_path"]:
                return entry.get("sha256")
    if op == "backup":
        for entry in plan["backup"]["manifest"]:
            if path == _target_abs(plan, entry["rel"]):
                return entry.get("sha256")
    # R3-F1：download precheck 的远端源 sha/bytes 仅作为 observed 证据
    # （供 _verify_download_staged 校验落位前 staged 内容），不得与本地旧
    # 目标 payload.manifest（覆盖前置/本地备份基线）比较而误判漂移。
    return None


def _precheck_expected_bytes(plan: Mapping[str, Any],
                             path: str) -> int | None:
    op = plan["op"]
    rel = _under_target(plan, path)
    if op in ("remote-modify", "control-edit", "restore") \
            and rel is not None:
        for entry in plan["backup"]["manifest"]:
            if entry["rel"] == rel:
                return entry.get("bytes")
    # R3-F1：download 远端 stat 仅采集 observed bytes，不与本地旧目标
    # payload.manifest.bytes 比较（本地基线由 validate_local_payload_runtime/
    # validate_overwrite_plan 校验）。
    if op == "upload":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in plan["backup"]["manifest"]:
                if entry["rel"] == rel:
                    return entry.get("bytes")
    if op == "delete-quarantine":
        for entry in plan["quarantine"]["manifest"]:
            if path == entry["original_path"]:
                return entry.get("bytes")
    if op == "backup":
        for entry in plan["backup"]["manifest"]:
            if path == _target_abs(plan, entry["rel"]):
                return entry.get("bytes")
    return None


def _expected_post_hash(plan: Mapping[str, Any], path: str,
                        observed: Mapping[str, str]) -> str | None:
    op = plan["op"]
    payload = plan["payload"]
    if op == "upload":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in payload["manifest"]:
                if entry["rel"] == rel:
                    return entry["sha256"]
    if op == "remote-modify":
        src_abs = _target_abs(plan, payload["src"])
        src_hash = observed.get(src_abs)
        dst_abs = (_target_abs(plan, payload["dst"])
                   if payload.get("dst") else None)
        if path in (src_abs, dst_abs):
            return src_hash
    if op == "control-edit":
        if path == _target_abs(plan, payload["remote"]):
            return payload["new_sha256"]
    if op == "delete-quarantine":
        for entry in plan["quarantine"]["manifest"]:
            if path == entry["quarantine_path"]:
                return (entry.get("sha256")
                        or observed.get(entry["original_path"]))
    if op == "restore":
        rel = _under_target(plan, path)
        if rel is not None:
            for entry in payload["manifest"]:
                if entry["rel"] == rel:
                    return entry["sha256"]
    if op == "backup":
        for entry in plan["backup"]["manifest"]:
            rel = entry["rel"]
            if path == server_gate._path_join(plan["backup"]["root"], rel):
                return (entry.get("sha256")
                        or observed.get(_target_abs(plan, rel)))
    return None


def _parse_sha_output(stdout: str) -> str | None:
    text = (stdout or "").strip()
    if not text:
        return None
    first = text.split()[0]
    return first if HEX64.fullmatch(first) else None


def _parse_job_receipt(plan: Mapping[str, Any], stdout: str) -> list[str]:
    scheduler = plan["payload"]["scheduler"]
    text = stdout or ""
    if scheduler == "slurm":
        ids: list[str] = []
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            match = re.fullmatch(r"Submitted batch job\s+([0-9]+)",
                                 stripped)
            if match:
                ids.append(match.group(1))
            elif re.fullmatch(r"[0-9]+", stripped):
                ids.append(stripped)
            else:
                # R2-F3：任何未匹配固定回执格式的非空行/告警/多余文本均视为
                # 歧义，整包拒绝（unknown），不得只取其中合法 id。
                return []
        # F8：单回执唯一才返回；多回执行/单行多 id/歧义一律 unknown
        return ids if len(ids) == 1 else []
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) != 1:
        return []
    tokens = lines[0].split()
    if len(tokens) != 1:
        return []
    if not re.fullmatch(r"[0-9]+(\.[A-Za-z0-9._-]+)?", tokens[0]):
        return []
    return [tokens[0]]


def _precheck_result(plan: Mapping[str, Any], cmd: list[str],
                     res: Mapping[str, Any], observed: dict[str, str],
                     observed_bytes: dict[str, int]):
    """返回 (ok, failure_kind, note)；ok=False 时按 kind 决定 aborted/unknown。"""
    if res["timeout"]:
        return False, "timeout", "precheck 命令超时"
    if res.get("output_limit"):
        return False, "output_limit", "precheck 输出超过运行期上限（已终止）"
    if res["error"]:
        return False, "exec_error", f"precheck 执行失败: {res['error']}"
    rc = res["returncode"]
    if rc == 255:
        return False, "disconnect", "precheck 远端断连（exit 255）"
    if rc is not None and rc < 0:
        return False, "signal", f"precheck 命令被信号终止: {rc}"
    remote = _ssh_remote(cmd)
    if not remote:
        return False, "precheck_drift", "precheck 非固定 ssh 只读模板"
    program = remote[0]
    if program == "test":
        path = remote[2]
        expected_zero = _precheck_test_expected_zero(plan, path)
        passed = (rc == 0) if expected_zero else (rc == 1)
        if not passed:
            return (False, "precheck_drift",
                    f"precheck test {remote[1]} 条件不满足: {path} (rc={rc}, "
                    f"expected_zero={expected_zero})")
        return True, None, ""
    if program == "sha256sum":
        path = remote[1]
        if rc != 0:
            return False, "precheck_drift", f"precheck sha256sum 失败: {path}"
        digest = _parse_sha_output(res["stdout"])
        if digest is None:
            return (False, "precheck_drift",
                    f"precheck sha256sum 输出非法: {path}")
        expected = _precheck_expected_hash(plan, path)
        if expected is not None and digest != expected:
            return (False, "precheck_drift",
                    f"precheck 远端 hash 漂移: {path}")
        observed[path] = digest
        return True, None, ""
    if program == "stat":
        path = remote[3]
        if rc != 0:
            return False, "precheck_drift", f"precheck stat 失败: {path}"
        text = (res["stdout"] or "").strip()
        if not text.isdigit():
            return (False, "precheck_drift",
                    f"precheck stat 输出非法: {path}")
        nbytes = int(text)
        expected_bytes = _precheck_expected_bytes(plan, path)
        if expected_bytes is not None and nbytes != expected_bytes:
            return (False, "precheck_drift",
                    f"precheck 远端 bytes 漂移: {path}")
        max_bytes = int((plan.get("limits") or {}).get("max_bytes", 0) or 0)
        if max_bytes > 0 and nbytes > max_bytes:
            return (False, "limit",
                    f"远端字节数超 limits.max_bytes: {path} "
                    f"({nbytes} > {max_bytes})")
        observed_bytes[path] = nbytes
        return True, None, ""
    return False, "precheck_drift", f"precheck 未知只读命令: {program!r}"


def _postcheck_result(plan: Mapping[str, Any], cmd: list[str],
                      res: Mapping[str, Any], observed: dict[str, str]):
    if res.get("output_limit"):
        return False, "output_limit", "postcheck 输出超过运行期上限（已终止）", False
    if res["timeout"]:
        return False, "timeout", "postcheck 命令超时", True
    if res["error"]:
        return False, "exec_error", f"postcheck 执行失败: {res['error']}", False
    rc = res["returncode"]
    if rc == 255:
        return False, "disconnect", "postcheck 远端断连（exit 255）", True
    if rc is not None and rc < 0:
        return False, "signal", f"postcheck 命令被信号终止: {rc}", False
    remote = _ssh_remote(cmd)
    if not remote:
        return False, "verify_mismatch", "postcheck 非固定 ssh 模板", False
    program = remote[0]
    if program == "sha256sum":
        if rc != 0:
            return False, "verify_mismatch", "postcheck sha256sum 非零", False
        path = remote[1]
        digest = _parse_sha_output(res["stdout"])
        if digest is None:
            return False, "verify_mismatch", "postcheck sha256sum 输出非法", False
        expected = _expected_post_hash(plan, path, observed)
        if expected is not None and digest != expected:
            return (False, "verify_mismatch",
                    f"postcheck hash 与计划不一致: {path}", False)
        observed[path] = digest
        return True, None, "", False
    if program == "test":
        if rc != 0:
            return (False, "verify_mismatch",
                    f"postcheck test 条件不满足: {remote[2]}", False)
        return True, None, "", False
    if program == "bash":
        if rc != 0 or remote[1:2] != ["-n"]:
            return (False, "verify_mismatch",
                    f"postcheck bash -n 失败: {remote[2]}", False)
        return True, None, "", False
    return False, "verify_mismatch", f"postcheck 未知命令: {program!r}", False


def _materialize_control_staged(root: Path, plan: Mapping[str, Any]) -> dict:
    staged = Path(plan["payload"]["staged_path"])
    expected_base = (root / "PhysGo" / ".physgo-tmp" / "server-plan"
                     / plan["plan_id"] / "control.new")
    try:
        if os.path.abspath(str(staged)) != os.path.abspath(str(expected_base)):
            _raise("E_PATH_ESCAPE", "control-edit staged_path 越界")
        ok_chain, note_chain = _validate_no_symlink_components(
            str(root), str(staged.parent))
        if not ok_chain:
            _raise("E_PATH_ESCAPE",
                   f"control-edit 暂存路径安全检查失败: {note_chain}")
        try:
            st_root = os.lstat(root)
        except OSError as exc:
            _raise("E_IO", f"control-edit 项目根不可访问: {exc}")
        if stat.S_ISLNK(st_root.st_mode) or not stat.S_ISDIR(st_root.st_mode):
            _raise("E_PATH_ESCAPE", "control-edit 项目根非普通目录/symlink")
        owned: dict = {"staged": os.path.abspath(str(staged)),
                       "file_id": None, "dirs": {}}
        base = root / "PhysGo" / ".physgo-tmp"
        for comp in (base, base / "server-plan", staged.parent):
            comp_abs = os.path.abspath(str(comp))
            if os.path.lexists(comp_abs):
                try:
                    cst = os.lstat(comp_abs)
                except OSError as exc:
                    _raise("E_IO", f"control-edit 暂存父链不可访问: {exc}")
                if stat.S_ISLNK(cst.st_mode) or not stat.S_ISDIR(cst.st_mode):
                    _raise("E_PATH_ESCAPE",
                           f"control-edit 暂存父链非目录/symlink: {comp_abs}")
                if cst.st_dev != st_root.st_dev:
                    _raise("E_PATH_ESCAPE",
                           f"control-edit 暂存父链跨 mount: {comp_abs}")
                continue
            try:
                os.mkdir(comp_abs, 0o700)
            except OSError as exc:
                _raise("E_IO", f"control-edit 暂存目录创建失败: {exc}")
            try:
                cst = os.lstat(comp_abs)
            except OSError as exc:
                _raise("E_IO", f"control-edit 暂存目录不可访问: {exc}")
            if stat.S_ISLNK(cst.st_mode) or not stat.S_ISDIR(cst.st_mode):
                _raise("E_PATH_ESCAPE", "control-edit 暂存目录非普通目录")
            if cst.st_dev != st_root.st_dev:
                _raise("E_PATH_ESCAPE", "control-edit 暂存目录跨 mount")
            owned["dirs"][comp_abs] = (cst.st_dev, cst.st_ino)
        if os.path.lexists(staged):
            _raise("E_PATH_ESCAPE",
                   f"control-edit 暂存目标已存在: {staged}")
        atomic_io.write_text_atomic(
            staged, plan["payload"]["new_text"], mode=0o600)
        try:
            fst = os.lstat(staged)
        except OSError as exc:
            _raise("E_IO", f"control-edit 暂存文件不可访问: {exc}")
        if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode):
            _raise("E_PATH_ESCAPE", "control-edit 暂存文件非普通文件")
        owned["file_id"] = (fst.st_dev, fst.st_ino)
    except GateError:
        raise
    except OSError as exc:
        _raise("E_IO", f"control-edit 暂存写失败: {exc}")
    digest = sha256_hex(staged.read_bytes())
    if digest != plan["payload"]["new_sha256"]:
        _raise("E_HASH_MISMATCH", "control-edit 暂存内容 hash 不一致")
    owned["file_sha"] = digest
    return owned


def _cleanup_control_staged(root: Path, plan_id: str,
                            owned: Mapping[str, Any] | None = None) -> None:
    base = root / "PhysGo" / ".physgo-tmp" / "server-plan" / plan_id
    staged = base / "control.new"
    try:
        if isinstance(owned, Mapping):
            if os.path.abspath(str(owned.get("staged") or "")) \
                    == os.path.abspath(str(staged)):
                ident = owned.get("file_id")
                try:
                    fst = os.lstat(staged)
                except OSError:
                    fst = None
                if fst is not None and not stat.S_ISLNK(fst.st_mode) \
                        and stat.S_ISREG(fst.st_mode) \
                        and (ident is None
                             or (fst.st_dev, fst.st_ino) == tuple(ident)) \
                        and (owned.get("file_sha") is None
                             or sha256_hex(staged.read_bytes())
                             == owned.get("file_sha")):
                    staged.unlink()
            dirs = owned.get("dirs") or {}
            for raw in sorted((str(x) for x in dirs),
                              key=lambda x: os.path.abspath(x).count(os.sep),
                              reverse=True):
                p = os.path.abspath(raw)
                ident = dirs.get(raw)
                try:
                    dst = os.lstat(p)
                except OSError:
                    continue
                if stat.S_ISLNK(dst.st_mode) or not stat.S_ISDIR(dst.st_mode):
                    continue
                if ident is not None and \
                        (dst.st_dev, dst.st_ino) != tuple(ident):
                    continue
                try:
                    os.rmdir(p)
                except OSError:
                    pass
        else:
            staged.unlink(missing_ok=True)
            base.rmdir()
            (root / "PhysGo" / ".physgo-tmp" / "server-plan").rmdir()
    except OSError:
        pass


def _expected_mutation_hash(plan: Mapping[str, Any], path: str,
                            observed: Mapping[str, str]) -> str | None:
    op = plan["op"]
    payload = plan["payload"]
    if op == "control-edit":
        temp_remote = _target_abs(plan, payload["remote"]) + ".gate-tmp"
        if path == temp_remote:
            return payload["new_sha256"]
    if op == "upload":
        for entry in plan["backup"]["manifest"]:
            rel = entry["rel"]
            if path == server_gate._path_join(plan["backup"]["root"], rel):
                return (entry.get("sha256")
                        or observed.get(_target_abs(plan, rel)))
    if plan["backup"]["required"]:
        broot = plan["backup"]["root"].rstrip("/") + "/"
        if path.startswith(broot):
            rel = path[len(broot):]
            for entry in plan["backup"]["manifest"]:
                if entry["rel"] == rel:
                    if entry.get("sha256"):
                        return entry["sha256"]
                    return observed.get(_target_abs(plan, rel))
    if op == "delete-quarantine":
        for entry in plan["quarantine"]["manifest"]:
            if path == entry["quarantine_path"]:
                return (entry.get("sha256")
                        or observed.get(entry["original_path"]))
    return None


def _bounded_sha_file(path: str | Path, max_bytes: int) -> tuple[int, str]:
    total = 0
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if max_bytes > 0 and total > max_bytes:
                raise ValueError(
                    f"file exceeds limits.max_bytes ({max_bytes})")
            h.update(chunk)
    return total, h.hexdigest()


def _verify_download_destination(plan: Mapping[str, Any], rel: str,
                                 dest: str) -> tuple[bool, str]:
    """R11: recheck local destination precondition/CAS immediately before mv."""
    payload = plan["payload"]
    payload_root = payload["payload_root"].rstrip("/")
    expected_dest = server_gate._path_join(payload_root, rel)
    if dest != expected_dest:
        return False, f"download 落位目标与计划不一致: {dest}"
    root_abs = os.path.realpath(payload_root)
    dest_path = Path(dest)
    parent = dest_path.parent
    parent_real = os.path.realpath(str(parent))
    if parent_real != root_abs and not parent_real.startswith(root_abs + os.sep):
        return False, f"download 落位父目录越出 payload_root: {dest}"
    ok_chain, note_chain = _validate_no_symlink_components(
        payload_root, str(parent))
    if not ok_chain:
        return False, f"download 落位父链安全检查失败: {note_chain}"
    if os.path.lexists(parent) and (
            os.path.islink(parent) or not os.path.isdir(parent)):
        return False, f"download 落位父目录非目录/ symlink: {parent}"
    if dest_path.is_symlink():
        return False, f"download 本地目标是符号链接: {dest}"
    if not plan.get("overwrite"):
        if os.path.lexists(dest):
            return (False,
                    f"download 本地目标在落位前出现/已存在（no-overwrite）: {rel}")
        return True, ""
    entry = None
    for candidate in payload.get("manifest", []):
        if candidate.get("rel") == rel:
            entry = candidate
            break
    if not isinstance(entry, Mapping) or entry.get("sha256") is None \
            or entry.get("bytes") is None:
        return False, f"download overwrite 本地基线缺失: {rel}"
    try:
        st = os.lstat(dest)
    except OSError:
        return False, f"download 本地目标已丢失（overwrite 基线）: {rel}"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False, f"download 本地目标非普通文件: {rel}"
    if st.st_size != int(entry["bytes"]):
        return (False,
                f"download 本地目标大小在落位前变化（CAS）: {rel} "
                f"({st.st_size} != {entry['bytes']})")
    max_bytes = int((plan.get("limits") or {}).get("max_bytes", 0) or 0)
    try:
        _size, actual_sha = _bounded_sha_file(dest, max_bytes)
    except (OSError, ValueError) as exc:
        return False, f"download 本地目标读取/限额失败: {rel}: {exc}"
    if actual_sha != entry["sha256"]:
        return False, f"download 本地目标内容在落位前变化（CAS）: {rel}"
    return True, ""


def _preflight_download_local(plan: Mapping[str, Any]) -> tuple[bool, str]:
    """R11: staging_root must be fresh/owned; local dests must satisfy plan."""
    payload = plan["payload"]
    ok, note = _preflight_download_backup(plan)
    if not ok:
        return False, note
    staging_root = payload.get("staging_root")
    if not isinstance(staging_root, str) or not staging_root:
        return False, "download staging_root 缺失"
    ok, note = _validate_download_staging_chain(plan)
    if not ok:
        return False, note
    if os.path.lexists(staging_root):
        return (False,
                f"download staging_root 已存在（拒绝复用预存目录/文件）: "
                f"{staging_root}")
    for entry in payload.get("manifest", []):
        rel = entry.get("rel")
        if not isinstance(rel, str):
            continue
        dest = server_gate._path_join(
            payload["payload_root"].rstrip("/"), rel)
        ok, note = _verify_download_destination(plan, rel, dest)
        if not ok:
            return False, note
    return True, ""


def _validate_download_staging_chain(plan: Mapping[str, Any], *,
                                     create_owned: dict | None = None
                                     ) -> tuple[bool, str]:
    """R11: stage root is exclusively created under payload_root/.physgo-tmp.

    Existing path components are lstat-checked: no symlink/non-dir/cross-mount.
    When create_owned is a dict, missing parent dirs and the staging root are
    created with exclusive mkdir and recorded for owned-only cleanup.
    """
    payload = plan["payload"]
    payload_root = os.path.abspath(payload["payload_root"].rstrip("/"))
    staging_root = os.path.abspath(payload["staging_root"].rstrip("/"))
    if not staging_root.startswith(payload_root + os.sep):
        return False, f"download staging_root 越出 payload_root: {staging_root}"
    rel = os.path.relpath(staging_root, payload_root)
    parts = rel.split(os.sep)
    if not parts or parts[0] != ".physgo-tmp":
        return False, f"download staging_root 非 .physgo-tmp 子路径: {rel}"
    try:
        st0 = os.lstat(payload_root)
    except OSError as exc:
        return False, f"download payload_root 不可访问: {exc}"
    if stat.S_ISLNK(st0.st_mode) or not stat.S_ISDIR(st0.st_mode):
        return False, "download payload_root 非普通目录/ symlink"
    cur = payload_root
    for idx, part in enumerate(parts[:-1]):
        cur = os.path.join(cur, part)
        if os.path.lexists(cur):
            try:
                st = os.lstat(cur)
            except OSError as exc:
                return False, f"download staging 父链不可访问: {exc}"
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return False, f"download staging 父链非目录/ symlink: {cur}"
            if st.st_dev != st0.st_dev:
                return False, f"download staging 父链跨 mount: {cur}"
        elif create_owned is not None:
            created_parent = False
            try:
                os.mkdir(cur, 0o700)
                created_parent = True
            except FileExistsError:
                try:
                    st = os.lstat(cur)
                except OSError as exc:
                    return False, f"download staging 父链不可访问: {exc}"
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    return False, f"download staging 父链非目录/ symlink: {cur}"
                if st.st_dev != st0.st_dev:
                    return False, f"download staging 父链跨 mount: {cur}"
            except OSError as exc:
                return False, f"download staging 父链创建失败: {cur}: {exc}"
            if created_parent:
                try:
                    st = os.lstat(cur)
                except OSError as exc:
                    return False, f"download staging 父链不可访问: {exc}"
                create_owned.setdefault("parents", []).append(cur)
                create_owned.setdefault("parent_ids", {})[cur] = (
                    st.st_dev, st.st_ino)
        else:
            # Parent absent now is acceptable before mutation (argv mkdir would
            # create it after precheck); remaining lexical checks still apply.
            break
    if os.path.lexists(staging_root):
        return False, (f"download staging_root 已存在（拒绝复用预存目录/文件）: "
                       f"{staging_root}")
    if create_owned is not None:
        try:
            os.mkdir(staging_root, 0o700)
        except FileExistsError:
            return False, (f"download staging_root 已存在（并发创建）: "
                           f"{staging_root}")
        except OSError as exc:
            return False, f"download staging_root 独占创建失败: {exc}"
        st = os.lstat(staging_root)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return False, "download staging_root 创建后非普通目录"
        if st.st_dev != st0.st_dev:
            return False, "download staging_root 跨 mount"
        create_owned["root"] = staging_root
        create_owned["root_id"] = (st.st_dev, st.st_ino)
    return True, ""


def _ensure_owned_staging_subdir(target: str, owned: dict) -> tuple[bool, str]:
    """R11/NIT-2: exclusively create and record staging subdirs we own."""
    root = owned.get("root")
    if not isinstance(root, str) or not root:
        return True, ""
    root = os.path.abspath(root)
    p = os.path.abspath(str(target))
    if p == root or not p.startswith(root + os.sep):
        return True, ""
    cur = root
    for part in os.path.relpath(p, root).split(os.sep):
        cur = os.path.join(cur, part)
        if os.path.lexists(cur):
            try:
                st = os.lstat(cur)
            except OSError as exc:
                return False, f"download staging 子目录不可访问: {cur}: {exc}"
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return False, f"download staging 子目录非目录/ symlink: {cur}"
            if (st.st_dev, st.st_ino) != tuple(
                    (owned.get("dir_ids") or {}).get(cur, ())):
                return False, (
                    f"download staging 子目录已存在（拒绝复用外部创建）: {cur}")
            continue
        try:
            os.mkdir(cur, 0o700)
        except FileExistsError:
            return False, f"download staging 子目录并发创建: {cur}"
        except OSError as exc:
            return False, f"download staging 子目录创建失败: {cur}: {exc}"
        try:
            st = os.lstat(cur)
        except OSError as exc:
            return False, f"download staging 子目录不可访问: {cur}: {exc}"
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return False, f"download staging 子目录创建后非普通目录: {cur}"
        owned.setdefault("dirs", []).append(cur)
        owned.setdefault("dir_ids", {})[cur] = (st.st_dev, st.st_ino)
    return True, ""


def _create_download_scp_placeholder(
        plan: Mapping[str, Any], staged: str,
        owned: dict) -> tuple[bool, str]:
    """R11: acquire exclusive file identity BEFORE scp runs.

    A post-command lstat inode cannot prove prior ownership; only an
    exclusively created placeholder (O_CREAT|O_EXCL) recorded here may later
    be moved/cleaned by this transaction.
    """
    payload = plan["payload"]
    staging_root = os.path.abspath(payload["staging_root"].rstrip("/"))
    p = os.path.abspath(str(staged))
    if p == staging_root or not p.startswith(staging_root + os.sep):
        return False, f"download scp 暂存路径越出 staging_root: {p}"
    root_id = owned.get("root_id")
    try:
        st_root = os.lstat(staging_root)
    except OSError as exc:
        return False, f"download staging_root 不可访问: {exc}"
    if stat.S_ISLNK(st_root.st_mode) or not stat.S_ISDIR(st_root.st_mode):
        return False, f"download staging_root 非普通目录/symlink: {staging_root}"
    if root_id is not None and (st_root.st_dev, st_root.st_ino) != tuple(root_id):
        return False, f"download staging_root 所有权身份变化: {staging_root}"
    parent = os.path.dirname(p)
    try:
        st_parent = os.lstat(parent)
    except OSError as exc:
        return False, f"download scp 暂存父目录不可访问: {exc}"
    if stat.S_ISLNK(st_parent.st_mode) or not stat.S_ISDIR(st_parent.st_mode):
        return False, f"download scp 暂存父目录非目录/symlink: {parent}"
    if st_parent.st_dev != st_root.st_dev:
        return False, f"download scp 暂存父目录跨 mount: {parent}"
    if parent != staging_root:
        dir_id = (owned.get("dir_ids") or {}).get(parent)
        if dir_id is None or (st_parent.st_dev, st_parent.st_ino) != tuple(dir_id):
            return False, f"download scp 暂存父目录所有权身份变化: {parent}"
    # Placeholder content must be untouched before scp starts.
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL \
        | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(p, flags, 0o600)
    except FileExistsError:
        return False, f"download scp 暂存路径已存在（外部创建/非本事务占位）: {p}"
    except OSError as exc:
        return False, f"download scp 占位独占创建失败: {p}: {exc}"
    try:
        fst = os.fstat(fd)
    except OSError as exc:
        os.close(fd)
        return False, f"download scp 占位不可访问: {p}: {exc}"
    os.close(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1:
        try:
            os.unlink(p)
        except OSError:
            pass
        return False, f"download scp 占位非独占普通文件: {p}"
    if fst.st_dev != st_root.st_dev:
        try:
            os.unlink(p)
        except OSError:
            pass
        return False, f"download scp 占位跨 mount: {p}"
    try:
        lst = os.lstat(p)
    except OSError as exc:
        return False, f"download scp 占位创建后不可访问: {p}: {exc}"
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) \
            or (lst.st_dev, lst.st_ino) != (fst.st_dev, fst.st_ino):
        return False, f"download scp 占位创建后身份异常: {p}"
    owned.setdefault("files", set()).add(p)
    owned.setdefault("file_ids", {})[p] = (lst.st_dev, lst.st_ino)
    owned.setdefault("file_markers", {})[p] = {
        "size": 0, "sha256": hashlib.sha256(b"").hexdigest()}
    return True, ""


def _verify_owned_staged_identity(
        staged: str, owned: Mapping[str, Any], *,
        expect_empty: bool = False) -> tuple[bool, str]:
    p = os.path.abspath(str(staged))
    ident = (owned.get("file_ids") or {}).get(p)
    try:
        st = os.lstat(p)
    except OSError:
        return False, f"download staged 路径消失/不可访问: {p}"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False, f"download staged 路径非普通文件/symlink: {p}"
    if ident is None or (st.st_dev, st.st_ino) != tuple(ident):
        return False, f"download staged 路径身份被外部替换: {p}"
    if expect_empty and st.st_size != 0:
        return False, f"download staged 占位在 scp 前被外部修改: {p}"
    return True, ""


def _download_expected_remote(
        plan: Mapping[str, Any], staged: str,
        observed: Mapping[str, str],
        observed_bytes: Mapping[str, int] | None,
) -> tuple[str | None, int | None]:
    payload = plan["payload"]
    staging_root = os.path.abspath(payload["staging_root"].rstrip("/"))
    p = os.path.abspath(str(staged))
    if not p.startswith(staging_root + os.sep):
        return None, None
    rel = os.path.relpath(p, staging_root).replace(os.sep, "/")
    remote_abs = _target_abs(plan, rel)
    expected_sha = observed.get(remote_abs)
    expected_size = None
    if observed_bytes is not None:
        expected_size = observed_bytes.get(remote_abs)
    for entry in payload.get("manifest", []):
        if entry.get("rel") != rel:
            continue
        if expected_sha is None and entry.get("sha256"):
            expected_sha = entry.get("sha256")
        if expected_size is None:
            val = entry.get("bytes", entry.get("size"))
            if isinstance(val, int):
                expected_size = val
        break
    return expected_sha, expected_size


def _classify_owned_staged_content(
        plan: Mapping[str, Any], staged: str, res: Mapping[str, Any],
        observed: Mapping[str, str],
        observed_bytes: Mapping[str, int] | None,
        owned: dict) -> tuple[bool, str, str]:
    """R11: only placeholder content or scp-confirmed expected content is ours.

    Same-inode in-place external overwrite changes content while preserving
    (dev,ino); failure/unknown/mismatched content is preserved fail-closed.
    """
    p = os.path.abspath(str(staged))
    marker = (owned.get("file_markers") or {}).get(p)
    if not isinstance(marker, Mapping):
        return False, "staging_content_mismatch", (
            f"download staged 占位内容记录缺失，无法证明归属: {p}")
    try:
        size, sha = _bounded_sha_file(p, 0)
    except (OSError, ValueError) as exc:
        owned.get("files", set()).discard(p)
        (owned.get("file_ids") or {}).pop(p, None)
        (owned.get("file_markers") or {}).pop(p, None)
        return False, "staging_content_mismatch", (
            f"download staged 内容不可读（保留现场）: {p}: {exc}")
    if size == marker.get("size") and sha == marker.get("sha256"):
        return True, "placeholder", ""
    scp_ok = (not res.get("timeout") and not res.get("output_limit")
              and not res.get("error") and res.get("returncode") == 0)
    expected_sha, expected_size = _download_expected_remote(
        plan, p, observed, observed_bytes)
    if scp_ok and isinstance(expected_sha, str) and expected_sha \
            and sha == expected_sha \
            and (expected_size is None or size == expected_size):
        owned.setdefault("file_confirmed", {})[p] = {
            "size": size, "sha256": sha}
        return True, "scp_confirmed", ""
    # Ambiguous/external content: release ownership BEFORE any cleanup so
    # finally preserves it (never delete/overwrite by path or inode alone).
    owned.get("files", set()).discard(p)
    (owned.get("file_ids") or {}).pop(p, None)
    (owned.get("file_markers") or {}).pop(p, None)
    if scp_ok:
        return False, "verify_mismatch", (
            "download staged 内容偏离占位且与冻结 precheck 摘要/大小不符；"
            "可能为外部原地改写，保留现场（未 mv/未清理）: " + p)
    return False, "staging_content_mismatch", (
        "download scp 未成功且 staged 占位内容被外部/未知改写"
        "（inode 未变但内容偏离占位）；保留现场（未 mv/未清理）: " + p)


def _validate_no_symlink_components(base: str, target: str,
                                    *, require_dir_components: bool = False
                                    ) -> tuple[bool, str]:
    base_abs = os.path.abspath(base)
    target_abs = os.path.abspath(target)
    if target_abs != base_abs and not target_abs.startswith(base_abs + os.sep):
        return False, f"路径越出根: {target}"
    try:
        st0 = os.lstat(base_abs)
    except OSError as exc:
        return False, f"根不可访问: {exc}"
    if stat.S_ISLNK(st0.st_mode) or not stat.S_ISDIR(st0.st_mode):
        return False, f"根非普通目录/ symlink: {base_abs}"
    rel = os.path.relpath(target_abs, base_abs)
    if rel == ".":
        return True, ""
    cur = base_abs
    for part in rel.split(os.sep):
        cur = os.path.join(cur, part)
        if not os.path.lexists(cur):
            if require_dir_components:
                return False, f"路径组件缺失: {cur}"
            continue
        try:
            st = os.lstat(cur)
        except OSError as exc:
            return False, f"路径组件不可访问: {cur}: {exc}"
        if stat.S_ISLNK(st.st_mode):
            return False, f"路径组件为 symlink: {cur}"
        if not stat.S_ISDIR(st.st_mode):
            if cur != target_abs or require_dir_components:
                return False, f"路径组件非目录: {cur}"
        if st.st_dev != st0.st_dev:
            return False, f"路径组件跨 mount: {cur}"
    return True, ""


def _download_backup_paths(plan: Mapping[str, Any]):
    payload = plan["payload"]
    root = (plan.get("backup") or {}).get("root")
    if not isinstance(root, str) or not root:
        return None, None, None
    payload_root = os.path.abspath(payload["payload_root"].rstrip("/"))
    container = os.path.join(payload_root, ".physgo-backups")
    root_abs = os.path.abspath(root.rstrip("/"))
    return payload_root, container, root_abs


def _preflight_download_backup(plan: Mapping[str, Any]) -> tuple[bool, str]:
    """R11: validate local download backup path chain before any mutation."""
    backup = plan.get("backup") or {}
    if not backup.get("required"):
        return True, ""
    payload_root, container, root_abs = _download_backup_paths(plan)
    if root_abs is None or payload_root is None:
        return False, "download 本地备份根缺失"
    expected_root = os.path.join(container, str(plan.get("plan_id") or ""))
    if root_abs != expected_root or not root_abs.startswith(container + os.sep):
        return False, f"download 本地备份根越出 payload_root/.physgo-backups: {root_abs}"
    try:
        st0 = os.lstat(payload_root)
    except OSError as exc:
        return False, f"download payload_root 不可访问: {exc}"
    if stat.S_ISLNK(st0.st_mode) or not stat.S_ISDIR(st0.st_mode):
        return False, "download payload_root 非普通目录/ symlink"
    if os.path.lexists(root_abs):
        try:
            rst = os.lstat(root_abs)
        except OSError as exc:
            return False, f"download 本地备份根不可访问: {root_abs}: {exc}"
        if stat.S_ISLNK(rst.st_mode):
            return False, f"download 本地备份根为 symlink: {root_abs}"
        return False, f"download 本地备份根已存在（拒绝复用预存目录/文件）: {root_abs}"
    ok, note = _validate_no_symlink_components(payload_root, container)
    if not ok:
        return False, f"download 本地备份父链安全检查失败: {note}"
    if os.path.lexists(container):
        try:
            cst = os.lstat(container)
        except OSError as exc:
            return False, f"download 本地备份父链不可访问: {container}: {exc}"
        if stat.S_ISLNK(cst.st_mode) or not stat.S_ISDIR(cst.st_mode):
            return False, f"download 本地备份父链非目录/symlink: {container}"
        if cst.st_dev != st0.st_dev:
            return False, f"download 本地备份父链跨 mount: {container}"
    for entry in backup.get("manifest") or []:
        rel = entry.get("rel") if isinstance(entry, Mapping) else None
        if not isinstance(rel, str) or not rel \
                or rel.startswith("/") or ".." in rel.split("/"):
            return False, f"download 本地备份 manifest 路径非法: {rel!r}"
        dst = server_gate._path_join(root_abs, rel)
        if dst == root_abs or not server_gate._under_or_equal(dst, root_abs):
            return False, f"download 本地备份目标越界: {rel!r}"
        if os.path.lexists(dst):
            return False, f"download 本地备份目标已存在: {dst}"
    return True, ""


def _ensure_download_backup_dir_chain(
        plan: Mapping[str, Any], target_dir: str,
        owned: dict | None) -> tuple[bool, str]:
    """R11: lstat-check and exclusively create nested backup parent dirs."""
    payload_root, container, root_abs = _download_backup_paths(plan)
    if root_abs is None or payload_root is None:
        return False, "download 本地备份根缺失"
    target_abs = os.path.abspath(str(target_dir))
    if target_abs != root_abs and not target_abs.startswith(root_abs + os.sep):
        return False, f"download 本地备份目录越出 backup root: {target_abs}"
    try:
        st0 = os.lstat(payload_root)
    except OSError as exc:
        return False, f"download payload_root 不可访问: {exc}"
    if stat.S_ISLNK(st0.st_mode) or not stat.S_ISDIR(st0.st_mode):
        return False, "download payload_root 非普通目录/ symlink"
    rel = os.path.relpath(target_abs, payload_root)
    parts = rel.split(os.sep)
    if len(parts) < 2 or parts[0] != ".physgo-backups" \
            or parts[1] != str(plan.get("plan_id") or ""):
        return False, f"download 本地备份目录非法路径: {rel}"
    state = owned if isinstance(owned, dict) else {}
    backup_dirs = state.setdefault("backup_dirs", {})
    cur = payload_root
    for idx, part in enumerate(parts):
        cur = os.path.join(cur, part)
        is_container = (idx == 0)
        if os.path.lexists(cur):
            try:
                st = os.lstat(cur)
            except OSError as exc:
                return False, f"download 本地备份父链不可访问: {cur}: {exc}"
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return False, f"download 本地备份父链非目录/symlink: {cur}"
            if st.st_dev != st0.st_dev:
                return False, f"download 本地备份父链跨 mount: {cur}"
            if not is_container:
                ident = backup_dirs.get(cur)
                if ident is None:
                    return False, f"download 本地备份目录已存在（拒绝复用外部创建）: {cur}"
                if (st.st_dev, st.st_ino) != tuple(ident):
                    return False, f"download 本地备份目录所有权身份变化: {cur}"
            continue
        try:
            os.mkdir(cur, 0o700)
        except FileExistsError:
            return False, f"download 本地备份目录并发创建（非独占）: {cur}"
        except OSError as exc:
            return False, f"download 本地备份目录创建失败: {cur}: {exc}"
        try:
            st = os.lstat(cur)
        except OSError as exc:
            return False, f"download 本地备份目录创建后不可访问: {cur}: {exc}"
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return False, f"download 本地备份目录创建后非普通目录: {cur}"
        if st.st_dev != st0.st_dev:
            return False, f"download 本地备份目录跨 mount: {cur}"
        backup_dirs[cur] = (st.st_dev, st.st_ino)
    return True, ""


def _download_preexisting_snapshot(plan: Mapping[str, Any]) -> dict:
    payload = plan["payload"]
    staging_root = Path(payload["staging_root"])
    staged_paths: set[str] = set()
    if os.path.lexists(staging_root.parent):
        staged_paths.add(str(staging_root.parent))
    if os.path.lexists(staging_root):
        staged_paths.add(str(staging_root))
        if staging_root.is_dir() and not staging_root.is_symlink():
            for dirpath, dirnames, filenames in os.walk(staging_root):
                for name in list(dirnames) + list(filenames):
                    staged_paths.add(os.path.join(dirpath, name))
    payload_root = payload["payload_root"].rstrip("/")
    dest_parents: set[str] = set()
    for entry in payload.get("manifest", []):
        rel = entry.get("rel")
        if not isinstance(rel, str):
            continue
        parent = Path(server_gate._path_join(payload_root, rel)).parent
        while str(parent) != payload_root \
                and str(parent).startswith(payload_root + os.sep):
            if os.path.lexists(parent):
                dest_parents.add(str(parent))
            parent = parent.parent
    return {"staged": staged_paths, "dest_parents": dest_parents,
            "staging_root": str(staging_root)}


def _verify_download_staged(plan: Mapping[str, Any], cmd: list[str],
                            observed: Mapping[str, str],
                            observed_bytes: Mapping[str, int] | None = None,
                            *, owned: Mapping[str, Any] | None = None):
    if len(cmd) != 4:
        return False, "download mv 固定形态非法"
    staged, dest = cmd[2], cmd[3]
    payload = plan["payload"]
    payload_root = payload["payload_root"].rstrip("/")
    staging_root = payload["staging_root"].rstrip("/")
    if not server_gate._under_or_equal(staged, staging_root):
        return False, "download staged 路径越出 staging_root"
    if not server_gate._under_or_equal(dest, payload_root):
        return False, "download dest 路径越出 payload_root"
    rel = dest[len(payload_root) + 1:] if dest != payload_root else ""
    expected_staged = server_gate._path_join(staging_root, rel)
    if staged != expected_staged:
        return False, "download staged 路径与 planned rel 不一致"
    ok_chain, note_chain = _validate_no_symlink_components(
        payload_root, staged)
    if not ok_chain:
        return False, f"download staged 路径安全检查失败: {note_chain}"
    remote_abs = _target_abs(plan, rel)
    expected = observed.get(remote_abs)
    if expected is None:
        for entry in payload.get("manifest", []):
            if entry["rel"] == rel and entry.get("sha256"):
                expected = entry["sha256"]
                break
    try:
        st = os.lstat(staged)
    except OSError:
        return False, f"download staged 文件缺失: {staged}"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False, f"download staged 非普通文件/ symlink: {staged}"
    if owned is not None:
        file_ids = owned.get("file_ids")
        if isinstance(file_ids, Mapping):
            ident = file_ids.get(os.path.abspath(staged))
            if ident is None or (st.st_dev, st.st_ino) != tuple(ident):
                return (False,
                        f"download staged 文件所有权身份不符/缺少创建记录: "
                        f"{staged}")
    max_bytes = int((plan.get("limits") or {}).get("max_bytes", 0) or 0)
    if max_bytes > 0 and st.st_size > max_bytes:
        return (False,
                f"download staged 大小超 limits.max_bytes: {rel} "
                f"({st.st_size} > {max_bytes})")
    expected_bytes = None
    if observed_bytes is not None:
        expected_bytes = observed_bytes.get(remote_abs)
    if expected_bytes is not None and st.st_size != expected_bytes:
        return (False,
                f"download staged 大小与远端 precheck 不符: {rel} "
                f"({st.st_size} != {expected_bytes})")
    try:
        actual_size, actual_sha = _bounded_sha_file(staged, max_bytes)
    except ValueError as exc:
        return False, f"download staged 超限额: {rel}: {exc}"
    except OSError as exc:
        return False, f"download staged 读取失败: {exc}"
    if expected is not None and actual_sha != expected:
        return False, f"download staged hash 不符: {rel}"
    if observed_bytes is not None:
        if expected_bytes is not None and actual_size != expected_bytes:
            return (False,
                    f"download staged 大小与远端 precheck 不符: {rel} "
                    f"({actual_size} != {expected_bytes})")
    ok, note = _verify_download_destination(plan, rel, dest)
    if not ok:
        return False, note
    return True, ""


def _verify_download_backup(plan: Mapping[str, Any],
                            cmd: list[str]) -> tuple[bool, str]:
    if len(cmd) != 5 or cmd[:3] != ["cp", "-p", "--"]:
        return False, "download 本地备份命令形态非法"
    src, dst = cmd[3], cmd[4]
    payload_root = os.path.abspath(
        plan["payload"]["payload_root"].rstrip("/"))
    backup = plan.get("backup") or {}
    backup_root = backup.get("root")
    if not isinstance(backup_root, str) or not backup_root:
        return False, "download 本地备份配置缺失"
    backup_root_abs = os.path.abspath(backup_root.rstrip("/"))
    if not server_gate._under_or_equal(src, payload_root) \
            or src == payload_root:
        return False, "download 备份源越界"
    rel = src[len(payload_root) + 1:]
    expected_dst = server_gate._path_join(backup_root_abs, rel)
    if os.path.abspath(dst) != expected_dst \
            or not server_gate._under_or_equal(
                os.path.abspath(dst), backup_root_abs):
        return False, f"download 本地备份目标与计划不一致: {dst}"
    ok_chain, note_chain = _validate_no_symlink_components(
        payload_root, os.path.abspath(dst))
    if not ok_chain:
        return False, f"download 本地备份路径安全检查失败: {note_chain}"
    try:
        st = os.lstat(dst)
    except OSError:
        return False, f"download 本地备份缺失: {dst}"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False, f"download 本地备份非普通文件: {dst}"
    expected = None
    for entry in plan["payload"].get("manifest", []):
        if entry["rel"] == rel:
            expected = entry.get("sha256")
            break
    try:
        data = Path(dst).read_bytes()
    except OSError as exc:
        return False, f"download 本地备份读取失败: {exc}"
    if expected is not None and sha256_hex(data) != expected:
        return False, f"download 本地备份 hash 不符: {rel}"
    return True, ""


def _cleanup_download_staged(plan: Mapping[str, Any], *,
                              preexisting: Mapping[str, Any] | None = None,
                              owned: Mapping[str, Any] | None = None) -> None:
    payload = plan["payload"]
    payload_root = os.path.abspath(payload["payload_root"].rstrip("/"))
    staging_root = os.path.abspath(payload["staging_root"].rstrip("/"))
    own = owned if isinstance(owned, Mapping) else {}
    root = own.get("root")
    # R11: cleanup only paths we exclusively created and recorded. If the
    # staging root was created externally during precheck (never owned), it is
    # left untouched.
    if isinstance(root, str) and os.path.abspath(root) == staging_root:
        identity = own.get("root_id")
        try:
            st = os.lstat(staging_root)
        except OSError:
            st = None
        if (st is not None and stat.S_ISDIR(st.st_mode)
                and not stat.S_ISLNK(st.st_mode)
                and (identity is None
                     or (st.st_dev, st.st_ino) == tuple(identity))):
            for raw_path in sorted(own.get("files") or []):
                p = os.path.abspath(str(raw_path))
                if not p.startswith(staging_root + os.sep):
                    continue
                try:
                    fst = os.lstat(p)
                except OSError:
                    continue
                if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode):
                    continue
                if "file_ids" in own:
                    file_ids = own.get("file_ids") or {}
                    ident = file_ids.get(p)
                    if ident is None or \
                            (fst.st_dev, fst.st_ino) != tuple(ident):
                        # path was recreated/replaced by an external writer
                        # after our mv; preserve it.
                        continue
                # R11: content must still be our placeholder or scp-confirmed
                # bytes; same-inode in-place external edits are preserved.
                allowed = []
                marker = (own.get("file_markers") or {}).get(p)
                if isinstance(marker, Mapping):
                    allowed.append((marker.get("size"),
                                    marker.get("sha256")))
                confirmed = (own.get("file_confirmed") or {}).get(p)
                if isinstance(confirmed, Mapping):
                    allowed.append((confirmed.get("size"),
                                    confirmed.get("sha256")))
                if allowed:
                    try:
                        fsize, fsha = _bounded_sha_file(p, 0)
                    except (OSError, ValueError):
                        continue
                    if not any(fsize == sz and fsha == sh
                               for sz, sh in allowed):
                        continue
                elif "file_markers" in own or "file_confirmed" in own:
                    continue
                try:
                    os.unlink(p)
                except OSError:
                    pass
            # remove only empty staging subdirs created and recorded by us
            dir_ids = own.get("dir_ids") or {}
            owned_dirs = sorted(
                (os.path.abspath(str(x)) for x in (own.get("dirs") or [])),
                key=lambda x: x.count(os.sep), reverse=True)
            for p in owned_dirs:
                if not p.startswith(staging_root + os.sep):
                    continue
                identity = dir_ids.get(p)
                try:
                    dst = os.lstat(p)
                except OSError:
                    continue
                if stat.S_ISLNK(dst.st_mode) or not stat.S_ISDIR(dst.st_mode):
                    continue
                if identity is not None and \
                        (dst.st_dev, dst.st_ino) != tuple(identity):
                    continue
                try:
                    os.rmdir(p)
                except OSError:
                    pass
            try:
                os.rmdir(staging_root)
            except OSError:
                pass
    # Remove only empty parents we created this run.
    parent_ids = own.get("parent_ids") or {}
    for raw_parent in reversed(list(own.get("parents") or [])):
        p = os.path.abspath(str(raw_parent))
        if p == payload_root or not p.startswith(payload_root + os.sep):
            continue
        identity = parent_ids.get(p)
        try:
            pst = os.lstat(p)
        except OSError:
            continue
        if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
            continue
        if identity is not None and (pst.st_dev, pst.st_ino) != tuple(identity):
            continue
        try:
            os.rmdir(p)
        except OSError:
            pass


def _write_manifest_evidence(root: Path, plan_id: str, name: str,
                             doc: Any) -> tuple[str | None, str | None, int | None]:
    path = root / PLAN_ACTIONS_REL / plan_id / name
    try:
        text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        atomic_io.write_text_atomic(path, text, mode=0o600)
        data = text.encode("utf-8")
        rel = f"{PLAN_ACTIONS_REL}/{plan_id}/{name}"
        return rel, sha256_hex(data), len(data)
    except (OSError, ValueError, TypeError):
        return None, None, None


def _filled_backup_entries(plan: Mapping[str, Any],
                           observed: Mapping[str, str],
                           observed_bytes: Mapping[str, int]) -> list[dict]:
    out: list[dict] = []
    root = plan["backup"].get("root")
    for entry in plan["backup"]["manifest"]:
        rel = entry["rel"]
        sha = entry.get("sha256")
        nbytes = entry.get("bytes")
        if sha is None:
            sha = observed.get(_target_abs(plan, rel))
            if sha is None and isinstance(root, str):
                sha = observed.get(server_gate._path_join(root, rel))
        if nbytes is None:
            nbytes = observed_bytes.get(_target_abs(plan, rel))
        out.append({"rel": rel, "sha256": sha, "bytes": nbytes})
    return out


def _filled_quarantine_entries(plan: Mapping[str, Any],
                               observed: Mapping[str, str],
                               observed_bytes: Mapping[str, int]) -> list[dict]:
    out: list[dict] = []
    for entry in plan["quarantine"]["manifest"]:
        e = dict(entry)
        orig = e["original_path"]
        qpath = e["quarantine_path"]
        if e.get("sha256") is None:
            e["sha256"] = observed.get(orig) or observed.get(qpath)
        if e.get("bytes") is None:
            e["bytes"] = observed_bytes.get(orig)
        out.append(e)
    return out


def _load_plan_for_run(root: Path, plan_id: str, ledger: Any,
                       now_dt: datetime):
    plan_path = _plan_path(root, plan_id)
    raw = _read_regular_bytes(plan_path, missing_code="E_PLAN_FILE_MISSING",
                              what="plan.json",
                              max_bytes=server_gate.MAX_PLAN_BYTES)
    try:
        plan = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        _raise("E_PLAN_SCHEMA", f"plan.json JSON 非法: {exc}")
    if not isinstance(plan, dict):
        _raise("E_PLAN_SCHEMA", "plan.json 必须为对象")
    if raw != canonical_json(plan):
        _raise("E_PLAN_STALE",
               "plan.json 必须为 canonical JSON 字节（禁止重排/篡改）")
    if plan.get("plan_id") != plan_id:
        _raise("E_PLAN_SCHEMA", "plan.json plan_id 与请求不一致")
    states = derive_plan_states(ledger)
    state = states[plan_id]
    plan_rec = state["plan"]
    approval_rec = state["approval"]
    if plan.get("plan_sha256") != plan_rec["body"]["plan_sha256"]:
        _raise("E_PLAN_HASH", "plan.json plan_sha256 与账本不一致")
    validator = _ledger_prefix_validator(ledger, plan_id)
    server_gate.validate_plan(plan, root, now_dt,
                              ledger_tail_validator=validator)
    _compare_plan_record(plan, plan_rec)
    approval_path = _approval_path(root, plan_id)
    appr_raw = _read_regular_bytes(
        approval_path, missing_code="E_APPROVAL_MISSING",
        what="approval.json", max_bytes=server_gate.MAX_PLAN_BYTES)
    try:
        approval_doc = json.loads(appr_raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        _raise("E_APPROVAL_FIELDS", f"approval.json JSON 非法: {exc}")
    if not isinstance(approval_doc, dict):
        _raise("E_APPROVAL_FIELDS", "approval.json 必须为对象")
    if appr_raw != canonical_json(approval_doc):
        _raise("E_APPROVAL_FIELDS",
               "approval.json 必须为 canonical JSON 字节")
    approval_ledger_body = approval_rec["body"]
    if approval_doc != approval_ledger_body:
        _raise("E_LEDGER_INTEGRITY",
               "approval.json 与账本 approval 记录不一致")
    _validate_approval_for_plan(approval_ledger_body, plan, now_dt)
    return plan, approval_ledger_body, approval_rec, validator


def run_plan(root: str | Path, plan_id: str, *, now: Any = None) -> dict:
    """本地单执行器：锁内 WAL/基线重验 → start fsync → 固定 argv → result。"""
    root_path = Path(root)
    now_dt = _now_dt(now)
    if not isinstance(plan_id, str) or not plan_id.strip():
        _raise("E_USAGE", "server run 需要 <plan-id>")
    plan_id = plan_id.strip()
    if not PLAN_ID_RE.fullmatch(plan_id):
        _raise("E_PLAN_NOT_FOUND",
               "非 v2 plan id；旧 bundle/approval 不可兑换新执行许可")
    with _LockedProject(root_path):
        _wal_preflight(root_path)
        ledger = read_mixed_ledger(root_path)
        states = derive_plan_states(ledger)
        if plan_id not in states:
            _raise("E_PLAN_NOT_FOUND",
                   f"账本中没有 plan: {plan_id}（旧 approval 不可兑换）")
        state = states[plan_id]
        if state["has_result"]:
            _raise("E_PLAN_CONSUMED",
                   f"plan {plan_id} 已执行并记录 result；禁止重放")
        if state["has_start"]:
            _raise("E_PLAN_ALREADY_STARTED",
                   f"plan {plan_id} 已有 start 无 result（unknown）；"
                   "禁止重放/自动重试，请只读核实并重新生成 plan/批准")
        if not state["has_approval"]:
            _raise("E_APPROVAL_MISSING",
                   f"plan {plan_id} 无 approval 记录（半批准不可执行）")
        plan, approval_body, approval_rec, _validator = _load_plan_for_run(
            root_path, plan_id, ledger, now_dt)
        approval_raw_sha = _record_raw_sha(ledger, approval_rec)
        limits = plan["limits"]
        timeout_sec = limits["timeout_sec"]
        started_at = _iso(now_dt)
        server_gate._parse_iso(started_at, "E_PLAN_SCHEMA", "started_at")
        baseline_sha = sha256_hex(canonical_json(plan["baseline"]))
        start_body = {
            "plan_id": plan_id,
            "plan_sha256": plan["plan_sha256"],
            "attempt": 1,
            "started_at": started_at,
            "argv_sha256": plan["baseline"]["argv_sha256"],
            "commands_count": len(plan["argv"]),
            "baseline_sha256": baseline_sha,
            "approval_record_sha256": approval_raw_sha,
        }
        # R3-F2：start 前仅做 transcript 路径预检/孤立空文件安全清理
        # （账本无 start/result 时）；start 追加成功后才 O_EXCL|O_NOFOLLOW
        # 创建 transcript，随后任何外部 argv 之前均已有持久 start 证据。
        # 崩溃在 start 前不留 transcript；崩溃在 start 后由 start-no-result
        # 判 unknown/禁重放（不得重跑）。
        _preflight_transcript_target(root_path, plan_id)
        # 首外部 argv 前：同锁持久追加 start 并 fsync
        start_res = append_v2_record(
            root_path, "start", start_body, recorded_at=started_at)
        transcript = _TranscriptWriter(root_path, plan_id)
        log_lines: list[str] = []
        log_remaining = [max(0, int(MAX_RUN_LOG_BYTES))]
        log_overflow = [False]

        def add_log(line: str) -> None:
            if log_remaining[0] <= 0:
                if line:
                    log_overflow[0] = True
                return
            raw = line.encode("utf-8")
            if len(raw) > log_remaining[0]:
                raw = raw[:log_remaining[0]]
                log_overflow[0] = True
            text = raw.decode("utf-8", errors="ignore")
            if not text:
                return
            log_lines.append(text)
            log_remaining[0] -= len(text.encode("utf-8"))

        transcript_rel: str | None = None
        transcript_sha: str | None = None
        observed_bytes: dict[str, int] = {}

        def output_limit_now() -> int:
            # F4/R2-F4 明确语义：原始 stdout+stderr 捕获受 transcript 总上限
            # MAX_TRANSCRIPT_BYTES(64MiB) 余量约束（不再被 run.log 16MiB
            # 误限制）；run.log 仅保存每命令有界摘要并独立受
            # MAX_RUN_LOG_BYTES(16MiB) 硬上限约束；任一是无界/超限均
            # fail-closed 终止并记录 aborted/failed output_limit。
            return max(0, transcript.remaining)

        observed: dict[str, str] = {}
        outcome = "success"
        failure_kind: str | None = None
        result_exit_code: int | None = 0
        commands_executed = 0
        job_ids: list[str] = []
        notes = ""
        staged_written = False
        control_owned: dict | None = None
        # R11: owned staging state; only exclusively created paths are cleaned.
        download_owned: dict = {
            "root": None, "root_id": None, "parents": [], "files": set(),
            "file_ids": {}, "file_markers": {}, "file_confirmed": {},
            "dirs": [], "dir_ids": {}, "backup_dirs": {}
        }
        try:
            # 1) 固定只读 precheck
            for index, cmd in enumerate(plan["pre_argv"]):
                if outcome != "success":
                    break
                res = _execute_one(root_path, cmd, timeout_sec,
                                   output_limit=output_limit_now())
                transcript.write(res["stdout"])
                transcript.write(res["stderr"])
                add_log(_log_command("pre", index, cmd, res))
                if res["timeout"]:
                    outcome, failure_kind = "unknown", "timeout"
                    result_exit_code = None
                    notes = f"precheck 命令超时: pre[{index}]"
                    break
                if res.get("output_limit"):
                    outcome, failure_kind = "aborted", "output_limit"
                    result_exit_code = res.get("returncode")
                    notes = f"precheck 输出超过运行期上限（已终止）: pre[{index}]"
                    break
                if log_overflow[0]:
                    outcome, failure_kind = "aborted", "output_limit"
                    result_exit_code = res.get("returncode")
                    notes = (f"precheck run.log 摘要超过运行期上限（已终止）: "
                             f"pre[{index}]")
                    break
                ok, kind, note = _precheck_result(
                    plan, cmd, res, observed, observed_bytes)
                if not ok:
                    if kind == "limit":
                        outcome, failure_kind = "aborted", "limit"
                    elif kind in ("timeout", "disconnect"):
                        outcome, failure_kind = "unknown", kind
                    elif kind == "exec_error":
                        outcome, failure_kind = "failed", kind
                    else:
                        outcome, failure_kind = "aborted", "precheck_drift"
                    result_exit_code = (None if kind == "timeout"
                                        else res.get("returncode"))
                    notes = note
                    break
                if plan["op"] == "download":
                    total_b = sum(int(v) for v in observed_bytes.values())
                    if total_b > limits["max_bytes"]:
                        outcome, failure_kind = "aborted", "limit"
                        result_exit_code = res.get("returncode")
                        notes = (f"下载总字节数超 limits.max_bytes: "
                                 f"{total_b} > {limits['max_bytes']}")
                        break
            # 2) control-edit 本地暂存物化（在 precheck 通过后、mutation 前）
            if outcome == "success" and plan["op"] == "control-edit":
                try:
                    control_owned = _materialize_control_staged(root_path, plan)
                    staged_written = True
                except GateError as exc:
                    outcome, failure_kind = "failed", "staging_failed"
                    result_exit_code = None
                    notes = f"{exc.code}: {exc.detail}"
            # 3) 固定 argv mutation
            if outcome == "success":
                if plan["op"] == "download":
                    ok, note = _preflight_download_local(plan)
                    if not ok:
                        outcome, failure_kind = "failed", "precondition"
                        result_exit_code = None
                        notes = note
                    else:
                        ok, note = _validate_download_staging_chain(
                            plan, create_owned=download_owned)
                        if not ok:
                            outcome, failure_kind = "failed", "precondition"
                            result_exit_code = None
                            notes = note
            if outcome == "success":
                for index, cmd in enumerate(plan["argv"]):
                    if (plan["op"] == "download" and cmd
                            and cmd[0] == "mkdir" and len(cmd) >= 3
                            and cmd[1] == "-p"):
                        target_abs = os.path.abspath(cmd[2])
                        backup = plan.get("backup") or {}
                        if backup.get("required") and backup.get("root") \
                                and target_abs == os.path.abspath(
                                    str(backup["root"]).rstrip("/")):
                            ok, note = _ensure_download_backup_dir_chain(
                                plan, target_abs, download_owned)
                        else:
                            ok, note = _ensure_owned_staging_subdir(
                                cmd[2], download_owned)
                        if not ok:
                            outcome, failure_kind = "failed", "precondition"
                            result_exit_code = None
                            notes = note
                            break
                    if (plan["op"] == "download" and cmd and cmd[0] == "cp"
                            and len(cmd) == 5
                            and cmd[1:3] == ["-p", "--"]):
                        backup = plan.get("backup") or {}
                        payload_root_abs = os.path.abspath(
                            plan["payload"]["payload_root"].rstrip("/"))
                        backup_root = backup.get("root")
                        ok, note = True, ""
                        if not backup.get("required") \
                                or not isinstance(backup_root, str) \
                                or not backup_root:
                            ok, note = False, "download 本地备份配置缺失"
                        else:
                            src_abs = os.path.abspath(cmd[3])
                            dst_abs = os.path.abspath(cmd[4])
                            root_abs = os.path.abspath(
                                backup_root.rstrip("/"))
                            if not server_gate._under_or_equal(
                                    src_abs, payload_root_abs) \
                                    or src_abs == payload_root_abs:
                                ok, note = False, "download 备份源越界"
                            else:
                                rel = src_abs[len(payload_root_abs) + 1:]
                                expected_dst = server_gate._path_join(
                                    root_abs, rel)
                                if dst_abs != expected_dst:
                                    ok, note = (
                                        False,
                                        "download 本地备份目标与计划不一致: "
                                        f"{dst_abs}")
                                elif os.path.lexists(dst_abs):
                                    ok, note = (
                                        False,
                                        f"download 本地备份目标已存在: "
                                        f"{dst_abs}")
                        if ok:
                            ok, note = _ensure_download_backup_dir_chain(
                                plan, os.path.dirname(dst_abs), download_owned)
                        if not ok:
                            outcome, failure_kind = "failed", "precondition"
                            result_exit_code = None
                            notes = note
                            break
                    scp_placeholder: str | None = None
                    if (plan["op"] == "download" and cmd and cmd[0] == "scp"
                            and len(cmd) >= 5):
                        staged_abs = os.path.abspath(cmd[-1])
                        ok, note = _create_download_scp_placeholder(
                            plan, staged_abs, download_owned)
                        if ok:
                            ok, note = _verify_owned_staged_identity(
                                staged_abs, download_owned, expect_empty=True)
                            if not ok:
                                # preserve any externally modified placeholder
                                download_owned.get("files", set()).discard(
                                    staged_abs)
                                (download_owned.get("file_ids") or {}).pop(
                                    staged_abs, None)
                        if not ok:
                            outcome, failure_kind = "failed", "precondition"
                            result_exit_code = None
                            notes = note
                            break
                        scp_placeholder = staged_abs
                    if plan["op"] == "download" and cmd and cmd[0] == "mv":
                        ok, note = _verify_download_staged(
                            plan, cmd, observed, observed_bytes,
                            owned=download_owned)
                        if not ok:
                            outcome, failure_kind = "failed", "verify_mismatch"
                            result_exit_code = 0
                            notes = note
                            break
                    res = _execute_one(root_path, cmd, timeout_sec,
                                       output_limit=output_limit_now())
                    commands_executed += 1
                    transcript.write(res["stdout"])
                    transcript.write(res["stderr"])
                    add_log(_log_command("argv", index, cmd, res))
                    if scp_placeholder is not None:
                        ok, note = _verify_owned_staged_identity(
                            scp_placeholder, download_owned)
                        if not ok:
                            outcome = "unknown"
                            failure_kind = "staging_ownership_mismatch"
                            result_exit_code = (
                                None if res["timeout"]
                                else res.get("returncode"))
                            notes = note
                            break
                        ok, kind, note = _classify_owned_staged_content(
                            plan, scp_placeholder, res, observed,
                            observed_bytes, download_owned)
                        if not ok:
                            if kind == "verify_mismatch":
                                outcome = "failed"
                            else:
                                outcome = "unknown"
                            failure_kind = kind
                            result_exit_code = (
                                None if res["timeout"]
                                else res.get("returncode"))
                            notes = note
                            break
                    if res["timeout"]:
                        outcome, failure_kind = "unknown", "timeout"
                        result_exit_code = None
                        notes = f"命令超时: argv[{index}]"
                        break
                    if res.get("output_limit"):
                        outcome, failure_kind = "failed", "output_limit"
                        result_exit_code = res.get("returncode")
                        notes = f"命令输出超过运行期上限（已终止）: argv[{index}]"
                        break
                    if log_overflow[0]:
                        outcome, failure_kind = "failed", "output_limit"
                        result_exit_code = res.get("returncode")
                        notes = (f"命令 run.log 摘要超过运行期上限（已终止）: "
                                 f"argv[{index}]")
                        break
                    if res["error"]:
                        outcome, failure_kind = "failed", "exec_error"
                        result_exit_code = None
                        notes = f"命令执行失败: {res['error']}"
                        break
                    rc = res["returncode"]
                    if rc == 255:
                        outcome, failure_kind = "unknown", "disconnect"
                        result_exit_code = 255
                        notes = f"远端断连（exit 255）: argv[{index}]"
                        break
                    if rc is not None and rc < 0:
                        outcome, failure_kind = "failed", "signal"
                        result_exit_code = rc
                        notes = f"命令被信号终止: {rc}"
                        break
                    if rc != 0:
                        outcome, failure_kind = "failed", "nonzero"
                        result_exit_code = rc
                        notes = f"命令非零退出: argv[{index}] rc={rc}"
                        break
                    if plan["op"] == "download" and cmd[0] == "cp":
                        ok, note = _verify_download_backup(plan, cmd)
                        if not ok:
                            outcome = "failed"
                            failure_kind = "backup_verify_failed"
                            result_exit_code = 0
                            notes = note
                            break
                    remote_cmd = _ssh_remote(cmd)
                    if remote_cmd and remote_cmd[0] == "sha256sum":
                        digest = _parse_sha_output(res["stdout"])
                        path = remote_cmd[1]
                        expected = _expected_mutation_hash(plan, path,
                                                           observed)
                        if digest is None or (
                                expected is not None and digest != expected):
                            outcome = "failed"
                            if plan["backup"]["required"] and \
                                    path.startswith(
                                        plan["backup"]["root"].rstrip("/")
                                        + "/"):
                                failure_kind = "backup_verify_failed"
                            else:
                                failure_kind = "verify_mismatch"
                            result_exit_code = rc
                            notes = f"mutation 校验 hash 不符: {path}"
                            break
                        observed[path] = digest
                    if plan["op"] == "job-submit":
                        parsed = _parse_job_receipt(plan, res["stdout"])
                        if not parsed:
                            outcome = "unknown"
                            failure_kind = "job_receipt_ambiguous"
                            result_exit_code = 0
                            notes = ("job 提交回执不明/无 job id："
                                     "判 unknown，不自动重试，需只读核实")
                            break
                        job_ids.extend(parsed)
            # 4) 固定只读 postcheck
            if outcome == "success":
                for index, cmd in enumerate(plan["post_argv"]):
                    res = _execute_one(root_path, cmd, timeout_sec,
                                       output_limit=output_limit_now())
                    transcript.write(res["stdout"])
                    transcript.write(res["stderr"])
                    add_log(_log_command("post", index, cmd, res))
                    if res["timeout"]:
                        outcome = "unknown"
                        failure_kind = "timeout"
                        result_exit_code = None
                        notes = f"postcheck 命令超时: post[{index}]"
                        break
                    if res.get("output_limit"):
                        outcome = "failed"
                        failure_kind = "output_limit"
                        result_exit_code = res.get("returncode")
                        notes = (f"postcheck 输出超过运行期上限（已终止）: "
                                 f"post[{index}]")
                        break
                    if log_overflow[0]:
                        outcome = "failed"
                        failure_kind = "output_limit"
                        result_exit_code = res.get("returncode")
                        notes = (f"postcheck run.log 摘要超过运行期上限"
                                 f"（已终止）: post[{index}]")
                        break
                    ok, kind, note, unknown = _postcheck_result(
                        plan, cmd, res, observed)
                    if not ok:
                        outcome = "unknown" if unknown else "failed"
                        failure_kind = kind
                        result_exit_code = res.get("returncode")
                        notes = note
                        break
        finally:
            if staged_written:
                _cleanup_control_staged(root_path, plan_id, control_owned)
            if plan["op"] == "download":
                _cleanup_download_staged(plan, owned=download_owned)
            transcript_rel, transcript_sha = transcript.close()
        ended_at = _iso(now_dt)
        if outcome == "success" and plan["op"] == "job-cancel":
            job_ids = [plan["payload"]["job_id"]]
        elif outcome == "success" and plan["op"] == "job-stop" and not notes:
            notes = f"job-stop pid={plan['payload']['pid']}"
        run_log_rel = None
        run_log_sha = None
        run_log_bytes = None
        log_text = "\n".join(log_lines)
        if log_text:
            log_text += "\n"
        try:
            run_log_path = (root_path / PLAN_ACTIONS_REL / plan_id
                            / "run.log")
            log_bytes = log_text.encode("utf-8")
            if len(log_bytes) > MAX_RUN_LOG_BYTES:
                log_bytes = log_bytes[:max(0, int(MAX_RUN_LOG_BYTES))]
                log_text = log_bytes.decode("utf-8", errors="ignore")
            atomic_io.write_text_atomic(run_log_path, log_text, mode=0o600)
            if log_bytes:
                run_log_rel = f"{PLAN_ACTIONS_REL}/{plan_id}/run.log"
                run_log_sha = sha256_hex(log_bytes)
                run_log_bytes = len(log_bytes)
        except OSError as exc:
            notes = (notes + "; " if notes else "") \
                + f"run.log 写入失败: {exc}"
        backup_manifest = backup_manifest_hash = None
        quarantine_manifest = quarantine_manifest_hash = None
        if plan["backup"]["required"]:
            backup_entries = _filled_backup_entries(
                plan, observed, observed_bytes)
            (backup_manifest, backup_manifest_hash,
             _b) = _write_manifest_evidence(
                 root_path, plan_id, "backup-manifest.json",
                 backup_entries)
        if plan["quarantine"]["required"]:
            quarantine_entries = _filled_quarantine_entries(
                plan, observed, observed_bytes)
            (quarantine_manifest, quarantine_manifest_hash,
             _q) = _write_manifest_evidence(
                 root_path, plan_id, "quarantine-manifest.json",
                 quarantine_entries)
        result_body = {
            "plan_id": plan_id,
            "plan_sha256": plan["plan_sha256"],
            "start_record_sha256": start_res["record_sha256"],
            "outcome": outcome,
            "exit_code": result_exit_code,
            "failure_kind": failure_kind,
            "commands_executed": commands_executed,
            "started_at": started_at,
            "ended_at": ended_at,
            "recorded_at": ended_at,
            "run_log": run_log_rel,
            "run_log_sha256": run_log_sha,
            "run_log_bytes": run_log_bytes,
            "transcript": transcript_rel,
            "transcript_sha256": transcript_sha,
            "received_manifest": None,
            "received_manifest_hash": None,
            "backup_manifest": backup_manifest,
            "backup_manifest_hash": backup_manifest_hash,
            "quarantine_manifest": quarantine_manifest,
            "quarantine_manifest_hash": quarantine_manifest_hash,
            "job_ids": job_ids,
            "notes": notes,
        }
        result_res = append_v2_record(
            root_path, "result", result_body, recorded_at=ended_at)
        summary_update: dict[str, Any] | None = None
        try:
            from . import server_doc as _server_doc
            summary_update = _server_doc.apply_summary_via_d37(
                root_path, plan, result_body)
        except GateError as exc:
            summary_update = {
                "ok": False, "error": "E_SUMMARY_UPDATE_FAILED",
                "cause": exc.code, "detail": exc.detail,
            }
        except Exception as exc:
            summary_update = {
                "ok": False, "error": "E_SUMMARY_UPDATE_FAILED",
                "cause": type(exc).__name__, "detail": str(exc),
            }
    exit_code = 0 if (outcome == "success"
                      and (summary_update or {}).get("ok")) else 1
    return {
        "schema_version": 2,
        "command": "server run",
        "plan_id": plan_id,
        "plan_sha256": plan["plan_sha256"],
        "outcome": outcome,
        "exit_code": exit_code,
        "result_exit_code": result_exit_code,
        "failure_kind": failure_kind,
        "commands_executed": commands_executed,
        "job_ids": list(job_ids),
        "notes": notes,
        "result": result_body,
        "start_record_sha256": start_res["record_sha256"],
        "result_record_sha256": result_res["record_sha256"],
        "run_log": run_log_rel,
        "run_log_sha256": run_log_sha,
        "run_log_bytes": run_log_bytes,
        "summary_update": summary_update,
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
    }


def _log_command(kind: str, index: int, cmd: list[str],
                 res: Mapping[str, Any]) -> str:
    argv_text = json.dumps(list(cmd), ensure_ascii=False,
                           separators=(",", ":"))
    rc = res.get("returncode")
    parts = [f"{kind}[{index}] argv={argv_text}",
             f"timeout={bool(res.get('timeout'))}",
             f"error={res.get('error')}",
             f"exit={rc}"]
    for key in ("stdout", "stderr"):
        value = res.get(key) or ""
        if value:
            snippet = value[:2048].replace("\n", "\\n")
            parts.append(f"{key}={snippet}")
    return " ".join(parts)


__all__ = [
    "SCHEMA", "SCHEMA_VERSION_V2", "LEDGER_REL", "V2_RECORD_TYPES",
    "V2_ENVELOPE_KEYS", "V2_BODY_KEYS", "OUTCOMES",
    "validate_v2_envelope", "validate_v2_records", "read_mixed_ledger",
    "append_v2_record", "derive_plan_states", "plan_record_body_from_plan",
    "approve_plan", "run_plan",
]
