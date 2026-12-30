"""server_gate — PhysGo v1.1.0 Part 4 精简门：计划契约、本地护栏与固定模板。

覆盖 CODE-PLAN W1-C1（服务端计划契约/纯本地生成/白名单枚举/limits/路径/哈希）
与 W1-C2（护栏/路径/argv/limits/control-edit/job 校验 + 10 原语固定模板）。

硬边界（本模块）：
- `server plan` 路径纯本地只读：不落盘、不取写锁、不创建/截断锁文件、不写
  账本/`SERVERS.md`、零网络、零远端；唯一允许的本地子进程是 control-edit 的
  `bash -n`（stdin，无临时文件）。
- 固定模板：argv/pre_argv/post_argv 是已展开的 token 数组的数组（执行期
  argv 数组直接 exec，shell=False）；禁止 shell/rsync/rm/通配/递归/注入参数。
- 白名单只枚举 RW-01..RW-08（UD-050）；RW-09（df/du）明确排除、不批准。
- procedural 边界：本门只在 AI 经 `physgo server plan/approve/run` 时生效；不是
  OS/内核级隔离或硬门；同 uid 下批准/账本/证据可被伪造，不在防护范围。

stdlib only（除本地 `bash -n` 语法检查）。
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Mapping

from . import servers_table

# ─────────────────────────────────────────────────────────────────────────────
# 常量、错误与 procedural 边界
# ─────────────────────────────────────────────────────────────────────────────

SCHEMA = "physgo/server-plan"
SCHEMA_VERSION = 2

OPS = ("upload", "download", "remote-modify", "control-edit",
       "delete-quarantine", "restore", "backup",
       "job-submit", "job-stop", "job-cancel")
OPS_SET = frozenset(OPS)
HIGH_RISK_OPS = frozenset({"delete-quarantine", "job-submit", "job-stop",
                           "job-cancel"})
JOB_OPS = frozenset({"job-submit", "job-stop", "job-cancel"})

PLAN_ID_RE = re.compile(r"^sp-[0-9]{8}-[0-9a-f]{12}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._/@%+=:,-]+$")
REL_COMP_RE = re.compile(r"^[A-Za-z0-9._@%+,:-]+$")
MODE_RE = re.compile(r"^[0-7]{3,4}$")
JOB_ID_RE = re.compile(r"^[0-9]+(\.[A-Za-z0-9._-]+)?$")
MEM_RE = re.compile(r"^[1-9][0-9]*[KMGT]?$")
TIME_RE = re.compile(r"^[0-9]{1,3}:[0-5][0-9]:[0-5][0-9]$")
SAFE_LABEL_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
SHA_LABEL_RE = re.compile(r"^[A-Za-z0-9._-]+$")

# limits（OD-03 approved defaults）
MAX_FILES_PER_PLAN = 1000
MAX_BYTES_PER_PLAN = 1024 ** 3
MAX_COMMANDS_PER_PLAN = 32
MAX_TOKENS_PER_COMMAND = 64
MAX_PLAN_BYTES = 256 * 1024
MAX_QUOTE_CHARS = 2000
MAX_RUN_LOG_BYTES = 16 * 1024 * 1024
MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
TIMEOUT_MIN = 1
TIMEOUT_MAX = 3600
TIMEOUT_DEFAULT = 120
TIMEOUT_JOB_CONTROL = 60
TIMEOUT_JOB_SUBMIT = 120
EXPIRY_NORMAL_SEC = 24 * 3600
EXPIRY_HIGH_RISK_SEC = 3600
EXPIRY_MAX_SEC = 72 * 3600
MAX_ACCESS_SKEW_SEC = 300
MAX_CONTROL_BYTES = 1024 * 1024
MAX_EVIDENCE_BYTES = 256 * 1024
MAX_JOB_EVIDENCE_OUTPUT = 64 * 1024
STOP_PID_MIN = 2
STOP_PID_MAX = 2 ** 22

PLAN_CLOSED_KEYS = (
    "schema", "schema_version", "plan_id", "plan_sha256", "created_at",
    "expires_at", "expiry_class", "op", "risk_level", "server",
    "target_root", "summary", "affected_paths", "payload", "argv",
    "pre_argv", "post_argv", "backup", "quarantine", "restore", "job",
    "overwrite", "diff", "limits", "baseline", "warnings",
)
SERVER_OBJ_KEYS = ("code", "alias", "host", "path", "row_cells",
                   "alias_row_hash")
LIMIT_KEYS = ("max_files", "max_bytes", "max_commands", "max_tokens",
              "timeout_sec")
BASELINE_KEYS = ("servers_md_sha256", "topology_row_hash", "argv_sha256",
                 "commands_sha256", "payload_files",
                 "local_ledger_tail_hash")
BACKUP_KEYS = ("required", "root", "manifest")
QUARANTINE_KEYS = ("required", "root", "manifest")
RESTORE_KEYS = ("required", "from_plan_id", "files", "manifest")
DIFF_KEYS = ("old_sha256", "new_sha256", "diff", "files", "edits")
BACKUP_ENTRY_KEYS = ("rel", "sha256", "bytes")
QUARANTINE_ENTRY_KEYS = ("rel", "original_path", "quarantine_path", "bytes",
                         "sha256", "mode", "mtime", "plan_id",
                         "restore_command")
RESTORE_ENTRY_KEYS = ("rel", "source_path", "sha256", "bytes")

PAYLOAD_KEYS = {
    "upload": ("mode", "payload_root", "manifest", "precondition"),
    "download": ("mode", "payload_root", "manifest", "precondition",
                 "staging_root"),
    "remote-modify": ("mode", "action", "src", "dst", "file_mode",
                      "precondition"),
    "control-edit": ("mode", "local_path", "remote", "old_sha256",
                     "new_sha256", "diff", "edits", "new_text",
                     "control_affects_computation", "precondition",
                     "staged_path"),
    "delete-quarantine": ("mode", "files", "precondition"),
    "restore": ("mode", "from_plan_id", "files", "manifest", "precondition",
                "prior_plan_sha256"),
    "backup": ("mode", "files", "precondition"),
    "job-submit": ("mode", "scheduler", "script", "job_class", "resources",
                   "queue_evidence"),
    "job-stop": ("mode", "scheduler", "pid", "queue_evidence"),
    "job-cancel": ("mode", "scheduler", "job_id", "queue_evidence"),
}

JOB_RESOURCE_KEYS = ("nodes", "ntasks", "cpus_per_task", "mem", "time",
                     "partition", "job_name", "output", "error")
JOB_SUBMIT_KEYS = ("scheduler", "script", "job_class", "resources",
                   "queue_evidence", "inputs", "outputs", "precondition",
                   "risk", "recovery")
JOB_STOP_KEYS = ("scheduler", "pid", "queue_evidence", "precondition",
                 "risk", "recovery")
JOB_CANCEL_KEYS = ("scheduler", "job_id", "queue_evidence", "precondition",
                   "risk", "recovery")
QUEUE_EVIDENCE_KEYS = ("source", "scheduler", "collected_at", "command",
                       "output", "jobs", "notes")

PROCEDURAL_BOUNDARY_TEXT = (
    "procedural: 本门仅在 AI 经 physgo server plan/approve/run 受管入口时生效；"
    "AI 保有本机 shell/ssh 凭据时可直接绕过；不是 OS/内核级隔离或硬门；"
    "同 uid 下批准文字/账本/证据可被伪造，不在本方案防护范围。"
)

# UD-050：唯一只读白名单枚举（RW-01..RW-08）；RW-09 df/du 不批准、不纳入。
READONLY_WHITELIST = (
    {"id": "RW-01", "name": "physgo server status [--all]",
     "enforcement": "engine-readonly", "lock": False, "writes": 0,
     "remote_calls": 0},
    {"id": "RW-02", "name": "physgo server check <bundle-id>（只读查询）",
     "enforcement": "engine-readonly", "lock": False, "writes": 0,
     "remote_calls": 0},
    {"id": "RW-03",
     "name": "scripts/physgo/servers-validate.py --servers PhysGo/SERVERS.md "
             "[--json] / 单值模式",
     "enforcement": "local-script-readonly", "lock": False, "writes": 0,
     "remote_calls": 0},
    {"id": "RW-04",
     "name": "本地只读 SERVERS.md / SERVER-ACTION.md / server-actions/** 元数据",
     "enforcement": "local-readonly", "lock": False, "writes": 0,
     "remote_calls": 0},
    {"id": "RW-05",
     "name": "本地 ssh -G <已校验 alias> / ssh-keygen -F <host>",
     "enforcement": "local-command-readonly", "lock": False, "writes": 0,
     "remote_calls": 0, "note": "不写 known_hosts"},
    {"id": "RW-06",
     "name": "远端固定 bash ~/srvstatus.sh [已校验 path]（servers-validate 后）",
     "enforcement": "skill-fixed-template+validator", "lock": False,
     "writes": 0, "remote_calls": "readonly-script"},
    {"id": "RW-07",
     "name": "远端队列只读 squeue/qstat（固定参数）",
     "enforcement": "skill-fixed-template", "lock": False, "writes": 0,
     "remote_calls": "readonly-queue"},
    {"id": "RW-08",
     "name": "远端 target_root 内只读 ls/stat/sha256sum/test/tail/head/grep/cat"
             "（固定参数/已校验路径）",
     "enforcement": "skill-fixed-template", "lock": False, "writes": 0,
     "remote_calls": "readonly-query"},
)
READONLY_WHITELIST_IDS = frozenset(entry["id"] for entry in READONLY_WHITELIST)
# 明确不纳入白名单的查询（UD-050 排除）
EXCLUDED_READONLY_QUERIES = frozenset({"df", "du", "RW-09"})
# UD-055：未覆盖操作例外默认不设、无通用通道（EX-01..EX-05 不启用）
EXCEPTION_CHANNEL_ENABLED = False
EXCEPTION_IDS = frozenset()

_EXIT2_CODES = frozenset({
    "E_USAGE", "E_PROJECT", "E_IO", "E_LEDGER_INTEGRITY", "E_WAL_PENDING",
    "E_SHARED_WRITE_UNAVAILABLE", "E_PLAN_FILE_MISSING", "E_BUNDLE_DIR",
})


class GateError(Exception):
    """门拒绝/无法判定：携带稳定错误码；exit code 由错误码表决定。"""

    def __init__(self, code: str, detail: str):
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail

    @property
    def exit_code(self) -> int:
        return 2 if self.code in _EXIT2_CODES else 1


def _raise(code: str, detail: str) -> None:
    raise GateError(code, detail)


def procedural_boundary_text() -> str:
    return PROCEDURAL_BOUNDARY_TEXT


# ─────────────────────────────────────────────────────────────────────────────
# 通用：NFC/哈希/canonical JSON/时间/路径规范化
# ─────────────────────────────────────────────────────────────────────────────


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
    except OSError as exc:
        _raise("E_IO", f"读取失败 {path}: {exc}")
    return h.hexdigest()


def _assert_no_float(value: Any, path: str = "$") -> None:
    if isinstance(value, bool) or value is None or isinstance(value, (str, int)):
        return
    if isinstance(value, float):
        _raise("E_PLAN_SCHEMA", f"{path}: plan JSON 禁止 float")
    if isinstance(value, (list, tuple)):
        for i, item in enumerate(value):
            _assert_no_float(item, f"{path}[{i}]")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                _raise("E_PLAN_SCHEMA", f"{path}: JSON 键必须为字符串")
            _assert_no_float(item, f"{path}.{key}")
        return
    _raise("E_PLAN_SCHEMA", f"{path}: 不支持的 JSON 类型 {type(value).__name__}")


def canonical_json(obj: Any) -> bytes:
    """canonical JSON（UTF-8、ensure_ascii=False、sort_keys、紧凑、无 NaN/float）。"""
    _assert_no_float(obj)
    try:
        text = json.dumps(obj, ensure_ascii=False, sort_keys=True,
                          separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError) as exc:
        _raise("E_PLAN_SCHEMA", f"canonical JSON 失败: {exc}")
    return text.encode("utf-8")


def plan_sha256(plan: Mapping[str, Any]) -> str:
    """对去掉 `plan_sha256` 键后的 plan canonical JSON 取 SHA-256。"""
    if not isinstance(plan, Mapping):
        _raise("E_PLAN_SCHEMA", "plan 必须是 JSON 对象")
    body = {key: value for key, value in plan.items() if key != "plan_sha256"}
    return sha256_hex(canonical_json(body))


def _parse_iso(value: Any, code: str, what: str) -> datetime:
    if not isinstance(value, str) or not value or value.strip() != value:
        _raise(code, f"{what}: 必须为 ISO-8601 带时区字符串")
    if CONTROL_CHARS_RE.search(value):
        _raise(code, f"{what}: 含控制字符")
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        _raise(code, f"{what}: 非 ISO-8601: {value!r}")
    if moment.tzinfo is None or moment.utcoffset() is None:
        _raise(code, f"{what}: 必须带时区: {value!r}")
    return moment


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds")


def _now_dt(now: Any) -> datetime:
    if now is None:
        return datetime.now().astimezone()
    if isinstance(now, str):
        return _parse_iso(now, "E_USAGE", "now")
    if isinstance(now, datetime):
        if now.tzinfo is None or now.utcoffset() is None:
            return now.astimezone()
        return now
    _raise("E_USAGE", f"now 类型非法: {type(now).__name__}")


def _norm_abs_path(value: Any, what: str, code: str = "E_PATH_ESCAPE") -> str:
    """规范化远端/本地绝对路径字符串（POSIX 语法，拒绝 . / .. / 元字符）。"""
    if not isinstance(value, str) or not value or value.strip() != value:
        _raise(code, f"{what}: 必须为绝对路径字符串")
    if CONTROL_CHARS_RE.search(value) or "\\" in value or "\x00" in value:
        _raise(code, f"{what}: 含控制字符/反斜杠")
    if not value.startswith("/"):
        _raise(code, f"{what}: 必须为绝对路径: {value!r}")
    trimmed = value.rstrip("/")
    if trimmed == "":
        return "/"
    if trimmed.startswith("//") or "//" in trimmed:
        _raise(code, f"{what}: 不得含空路径部件: {value!r}")
    parts = trimmed[1:].split("/")
    for part in parts:
        if part in (".", ".."):
            _raise(code, f"{what}: 不得含 '.'/'..' 部件: {value!r}")
        if not REL_COMP_RE.fullmatch(part):
            _raise(code, f"{what}: 路径部件含非法字符: {value!r}")
    return trimmed


def _validate_rel_path(value: Any, what: str, code: str = "E_PATH_ESCAPE") -> str:
    """校验相对路径（POSIX，无越界/通配/控制字符/shell 元字符）。"""
    if not isinstance(value, str) or not value:
        _raise(code, f"{what}: 必须为非空相对路径")
    if value.strip() != value:
        _raise(code, f"{what}: 首尾不得有空白: {value!r}")
    if CONTROL_CHARS_RE.search(value) or "\\" in value or "\x00" in value:
        _raise(code, f"{what}: 含控制字符/反斜杠")
    if value.startswith(("/", "~")) or value.endswith("/"):
        _raise(code, f"{what}: 必须为相对路径且不得以 '/' 结尾: {value!r}")
    if "//" in value:
        _raise(code, f"{what}: 含空路径部件: {value!r}")
    seen: set[str] = set()
    for part in value.split("/"):
        if part in (".", ".."):
            _raise(code, f"{what}: 不得含 '.'/'..': {value!r}")
        if not REL_COMP_RE.fullmatch(part):
            _raise(code, f"{what}: 路径部件含非法字符/通配: {value!r}")
        if part in seen:
            _raise("E_PLAN_SCHEMA", f"{what}: 路径部件重复: {value!r}")
        seen.add(part)
    return value


def _protected_component(part: str) -> str:
    if part in (".ssh", ".git", "PhysGo"):
        return f"受保护组件 {part}"
    if part.startswith(".physgo-"):
        return f"受保护运行态组件 {part}"
    return ""


def _check_rel_not_protected(rel: str, what: str) -> None:
    for part in rel.split("/"):
        reason = _protected_component(part)
        if reason:
            _raise("E_PROTECTED_PATH", f"{what}: {reason}: {rel!r}")


_SYSTEM_TREES = ("/etc", "/usr", "/var", "/opt", "/root", "/boot", "/dev",
                 "/proc", "/sys", "/bin", "/sbin", "/lib", "/lib64", "/run")


def _protected_abs_reason(path: str) -> str:
    if path == "/":
        return "根目录"
    for tree in _SYSTEM_TREES:
        if path == tree or path.startswith(tree + "/"):
            return f"系统目录 {tree}"
    if path == "/home":
        return "home 目录"
    parts = [p for p in path.split("/") if p]
    if len(parts) == 2 and parts[0] == "home":
        return "home 目录"
    try:
        home = str(Path.home())
    except (OSError, RuntimeError):
        home = ""
    if home and path == home:
        return "home 目录"
    for part in parts:
        reason = _protected_component(part)
        if reason:
            return reason
    return ""


def _under_or_equal(path: str, base: str) -> bool:
    if not isinstance(path, str) or not isinstance(base, str):
        return False
    if path == base:
        return True
    base_norm = base.rstrip("/") or "/"
    if base_norm == "/":
        return path.startswith("/")
    return path.startswith(base_norm + "/")


def _overlaps(a: str, b: str) -> bool:
    return _under_or_equal(a, b) or _under_or_equal(b, a)


def _path_join(base: str, rel: str) -> str:
    return (base.rstrip("/") or "/") + "/" + rel


# ─────────────────────────────────────────────────────────────────────────────
# SERVERS.md 拓扑 / 行校验
# ─────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class TopologyRow:
    code: str
    alias: str
    host: str
    path: str
    row_cells: tuple[str, ...]
    alias_row_hash: str

    def to_server_obj(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "alias": self.alias,
            "host": self.host,
            "path": self.path,
            "row_cells": list(self.row_cells),
            "alias_row_hash": self.alias_row_hash,
        }

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)


def _as_row(obj: Any) -> TopologyRow:
    if isinstance(obj, TopologyRow):
        return obj
    if isinstance(obj, Mapping):
        if "server" in obj and isinstance(obj["server"], Mapping):
            obj = obj["server"]
        if "cells" in obj and "row_cells" not in obj:
            cells = tuple(obj["cells"])
            path = _norm_abs_path(obj.get("path") or cells[3], "server.path",
                                  "E_SERVER_INVALID")
            return TopologyRow(
                code=str(obj.get("code") or cells[0]),
                alias=str(obj.get("alias") or cells[1]),
                host=str(obj.get("host") or cells[2]),
                path=path,
                row_cells=cells,
                alias_row_hash=obj.get("alias_row_hash")
                or servers_table.row_hash(list(cells)),
            )
        cells = tuple(obj.get("row_cells") or ())
        path = obj.get("path")
        if path is None:
            _raise("E_SERVER_INVALID", "server row 缺少 path")
        norm_path = _norm_abs_path(path, "server.path", "E_SERVER_INVALID")
        return TopologyRow(
            code=str(obj.get("code") or ""),
            alias=str(obj.get("alias") or ""),
            host=str(obj.get("host") or ""),
            path=norm_path,
            row_cells=cells,
            alias_row_hash=str(obj.get("alias_row_hash")
                               or (servers_table.row_hash(list(cells))
                                   if cells else "")),
        )
    _raise("E_SERVER_INVALID", f"server row 类型非法: {type(obj).__name__}")


def _read_servers_md(root: str | Path) -> tuple[str, bytes]:
    path = Path(root) / "PhysGo" / "SERVERS.md"
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        _raise("E_SERVER_UNKNOWN", f"SERVERS.md 不存在: {path}")
    except OSError as exc:
        _raise("E_IO", f"SERVERS.md 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN", f"SERVERS.md 不得为 symlink: {path}")
    if not stat.S_ISREG(st.st_mode):
        _raise("E_IO", f"SERVERS.md 不是普通文件: {path}")
    try:
        data = path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"SERVERS.md 读取失败: {exc}")
    try:
        return data.decode("utf-8"), data
    except UnicodeDecodeError as exc:
        _raise("E_SERVER_INVALID", f"SERVERS.md 非 UTF-8: {exc}")


def _topology(root: str | Path):
    text, data = _read_servers_md(root)
    rows, trees, problems = servers_table.parse_topology_cells(text)
    if problems:
        _raise("E_SERVER_INVALID", "SERVERS.md 拓扑表解析失败: "
               + "; ".join(problems))
    return rows, trees, data


def validate_server_row(root: str | Path, code: str,
                        expected_row_hash: str | None = None) -> TopologyRow:
    """解析当前 SERVERS.md 拓扑行；缺失/重复/畸形/控制字符 fail-closed。"""
    rows, _trees, _data = _topology(root)
    if not isinstance(code, str) or not code or code.strip() != code:
        _raise("E_SERVER_UNKNOWN", f"server code 非法: {code!r}")
    requested = _nfc(code)
    matches = [row for row in rows
               if _nfc(row.get("code") or "") == requested]
    if not matches:
        _raise("E_SERVER_UNKNOWN", f"拓扑表中没有代号: {code!r}")
    if len(matches) > 1:
        _raise("E_SERVER_INVALID", f"拓扑表中代号重复: {code!r}")
    row = matches[0]
    cells = list(row["cells"])
    if any(not cell or cell.strip() != cell for cell in cells):
        _raise("E_SERVER_INVALID", "拓扑行单元格为空或首尾空白")
    alias = row.get("alias") or ""
    ok, reason = servers_table.validate_alias(alias)
    if not ok:
        _raise("E_SERVER_INVALID", reason)
    raw_path = row.get("path") or ""
    ok, reason = servers_table.validate_path(raw_path)
    if not ok:
        _raise("E_SERVER_INVALID", reason)
    if not raw_path.startswith("/"):
        _raise("E_SERVER_INVALID",
               f"server.path 必须为绝对 /...: {raw_path!r}")
    host = row.get("host") or ""
    if not host or host.strip() != host:
        _raise("E_SERVER_INVALID", f"拓扑行 host 非法: {host!r}")
    if CONTROL_CHARS_RE.search(host) or CONTROL_CHARS_RE.search(alias):
        _raise("E_SERVER_INVALID", "拓扑行 alias/host 含控制字符")
    norm_path = _norm_abs_path(raw_path, "server.path", "E_SERVER_INVALID")
    reason = _protected_abs_reason(norm_path)
    if reason:
        _raise("E_PROTECTED_PATH", f"server.path 命中受保护路径（{reason}）: "
               f"{norm_path!r}")
    digest = servers_table.row_hash(cells)
    if expected_row_hash is not None and digest != expected_row_hash:
        _raise("E_ALIAS_ROW_HASH", "拓扑行 row hash 与期望不一致")
    return TopologyRow(code=row.get("code") or "", alias=alias, host=host,
                       path=norm_path, row_cells=tuple(cells),
                       alias_row_hash=digest)


def _other_server_paths(root: str | Path, own_code: str) -> list[str]:
    rows, _trees, _data = _topology(root)
    out: list[str] = []
    for row in rows:
        code = _nfc(row.get("code") or "")
        if code == _nfc(own_code):
            continue
        raw = row.get("path") or ""
        try:
            norm = _norm_abs_path(raw, "server.path", "E_SERVER_INVALID")
        except GateError:
            continue
        if norm:
            out.append(norm)
    return out


# ─────────────────────────────────────────────────────────────────────────────
# 路径护栏：target_root / remote paths / local payload
# ─────────────────────────────────────────────────────────────────────────────


def validate_target_root(server_row: Any, target_root: str, op: str,
                         *, other_server_paths: list[str] | None = None) -> str:
    """target_root 必须在 server.path 之下或相等，且不含受保护/越界路径。"""
    if op not in OPS_SET:
        _raise("E_USAGE", f"未知 op: {op!r}")
    row = _as_row(server_row)
    if not isinstance(target_root, str) or not target_root.strip():
        _raise("E_TARGET_ROOT", "target_root 必须为非空绝对路径")
    norm = _norm_abs_path(target_root, "target_root", "E_TARGET_ROOT")
    reason = _protected_abs_reason(norm)
    if reason:
        _raise("E_PROTECTED_PATH", f"target_root 命中受保护路径（{reason}）: "
               f"{norm!r}")
    if not _under_or_equal(norm, row.path):
        _raise("E_TARGET_ROOT",
               f"target_root 必须在 server.path 之下或相等: {norm!r} "
               f"not under {row.path!r}")
    if norm == row.path:
        rel = ""
    else:
        rel = norm[len(row.path.rstrip("/")) + 1:]
    if rel:
        _check_rel_not_protected(rel, "target_root")
    for other in other_server_paths or []:
        if other and other != row.path and _overlaps(norm, other):
            _raise("E_TARGET_ROOT",
                   f"target_root 与其他 server 根重叠: {norm!r} vs {other!r}")
    # 其他 server.path 也不得落在当前 target_root 下
    for other in other_server_paths or []:
        if other and other != row.path and _under_or_equal(other, norm):
            _raise("E_TARGET_ROOT",
                   f"target_root 覆盖其他 server 根: {norm!r} vs {other!r}")
    return norm


def validate_remote_paths(target_root: str, paths: list[str], *,
                          allow_equal: bool = False) -> list[str]:
    """校验相对远端路径严格位于 target_root 内（无越界/通配/symlink/特殊文件）。"""
    if not isinstance(paths, (list, tuple)) or not paths:
        _raise("E_TEMPLATE_INVALID", "paths 必须为非空列表")
    target = _norm_abs_path(target_root, "target_root", "E_TARGET_ROOT")
    local_root = Path(target)
    local_exists = False
    try:
        st_root = os.lstat(local_root)
    except FileNotFoundError:
        st_root = None
    except OSError as exc:
        _raise("E_IO", f"target_root 不可访问: {exc}")
    if st_root is not None:
        if stat.S_ISLNK(st_root.st_mode):
            _raise("E_SYMLINK_FORBIDDEN",
                   f"target_root 不得为 symlink: {target}")
        if not stat.S_ISDIR(st_root.st_mode):
            _raise("E_PATH_ESCAPE", f"target_root 必须是目录: {target}")
        local_exists = True
    result: list[str] = []
    seen: set[str] = set()
    for item in paths:
        if not isinstance(item, str):
            _raise("E_PATH_ESCAPE", f"path 必须为字符串: {item!r}")
        if item == "." and allow_equal:
            norm_rel = target
        elif item.startswith("/") or item.startswith("~"):
            if allow_equal:
                abs_norm = _norm_abs_path(item, "path", "E_PATH_ESCAPE")
                if abs_norm == target:
                    norm_rel = target
                else:
                    _raise("E_PATH_ESCAPE",
                           f"绝对路径越出 target_root: {item!r}")
            else:
                _raise("E_PATH_ESCAPE", f"路径必须为相对路径: {item!r}")
        else:
            norm_rel = _validate_rel_path(item, "path", "E_PATH_ESCAPE")
            _check_rel_not_protected(norm_rel, "path")
        if norm_rel in seen:
            _raise("E_PLAN_SCHEMA", f"路径重复: {norm_rel!r}")
        seen.add(norm_rel)
        if local_exists and norm_rel != target:
            rel = norm_rel
            cur = local_root
            parts = rel.split("/")
            for idx, part in enumerate(parts):
                cur = cur / part
                try:
                    st = os.lstat(cur)
                except FileNotFoundError:
                    break
                if stat.S_ISLNK(st.st_mode):
                    _raise("E_SYMLINK_FORBIDDEN",
                           f"路径含 symlink: {rel!r} ({part})")
                if idx < len(parts) - 1:
                    if not stat.S_ISDIR(st.st_mode):
                        _raise("E_PATH_ESCAPE",
                               f"父链异常（非目录）: {rel!r}")
                elif not stat.S_ISREG(st.st_mode):
                    _raise("E_FILE_SPECIAL",
                           f"目标不是普通文件: {rel!r}")
        result.append(norm_rel)
    return result


def validate_local_payload(payload_root: str, files: list[str], *,
                           mode: str = "upload",
                           expected_manifest: list[dict] | None = None
                           ) -> list[dict[str, Any]]:
    """校验本地 payload 根与文件清单；返回 manifest [{rel,sha256,bytes}]。"""
    if not isinstance(payload_root, str) or not payload_root.strip():
        _raise("E_TARGET_ROOT", "payload_root 必须为非空绝对路径")
    norm_root = _norm_abs_path(payload_root, "payload_root", "E_PATH_ESCAPE")
    reason = _protected_abs_reason(norm_root)
    if reason:
        _raise("E_PROTECTED_PATH",
               f"payload_root 命中受保护路径（{reason}）: {norm_root!r}")
    try:
        st_root = os.lstat(norm_root)
    except FileNotFoundError:
        _raise("E_PRECONDITION", f"payload_root 不存在: {norm_root}")
    except OSError as exc:
        _raise("E_IO", f"payload_root 不可访问: {exc}")
    if stat.S_ISLNK(st_root.st_mode):
        _raise("E_SYMLINK_FORBIDDEN",
               f"payload_root 不得为 symlink: {norm_root}")
    if not stat.S_ISDIR(st_root.st_mode):
        _raise("E_PATH_ESCAPE", f"payload_root 必须是目录: {norm_root}")
    try:
        real = str(Path(norm_root).resolve())
    except OSError as exc:
        _raise("E_IO", f"payload_root 解析失败: {exc}")
    if real != norm_root:
        raise GateError("E_SYMLINK_FORBIDDEN",
                        f"payload_root 必须为真实路径（含 symlink 前缀）: "
                        f"{norm_root!r} -> {real!r}")
    if not isinstance(files, (list, tuple)) or not files:
        _raise("E_TEMPLATE_INVALID", "files 必须为非空列表")
    if len(files) > MAX_FILES_PER_PLAN:
        _raise("E_LIMIT", f"文件数超上限: {len(files)} > {MAX_FILES_PER_PLAN}")
    rels: list[str] = []
    seen: set[str] = set()
    for item in files:
        rel = _validate_rel_path(item, "file", "E_PATH_ESCAPE")
        _check_rel_not_protected(rel, "file")
        if rel in seen:
            _raise("E_PLAN_SCHEMA", f"文件路径重复: {rel!r}")
        seen.add(rel)
        rels.append(rel)
    manifest: list[dict[str, Any]] = []
    total_bytes = 0
    root_path = Path(norm_root)
    require_exists = mode in ("upload", "control", "local", "backup")
    for rel in rels:
        path = root_path / rel
        parts = rel.split("/")
        cur = root_path
        missing = False
        for idx, part in enumerate(parts):
            cur = cur / part
            try:
                st = os.lstat(cur)
            except FileNotFoundError:
                missing = True
                break
            except OSError as exc:
                _raise("E_IO", f"路径不可访问: {rel}: {exc}")
            if stat.S_ISLNK(st.st_mode):
                _raise("E_SYMLINK_FORBIDDEN", f"payload 含 symlink: {rel!r}")
            if idx < len(parts) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    _raise("E_PATH_ESCAPE", f"payload 父链异常: {rel!r}")
            elif not stat.S_ISREG(st.st_mode):
                _raise("E_FILE_SPECIAL", f"payload 不是普通文件: {rel!r}")
        if missing:
            if require_exists:
                _raise("E_PRECONDITION", f"本地 payload 文件缺失: {rel!r}")
            manifest.append({"rel": rel, "sha256": None, "bytes": None})
            continue
        size = st.st_size
        total_bytes += size
        if total_bytes > MAX_BYTES_PER_PLAN:
            _raise("E_LIMIT", "payload 总字节超上限")
        manifest.append({"rel": rel, "sha256": _sha256_file(path),
                         "bytes": size})
    if expected_manifest is not None:
        if not isinstance(expected_manifest, list) \
                or expected_manifest != manifest:
            _raise("E_MANIFEST_MISMATCH",
                   "本地 payload manifest 与期望 sha256/bytes 不符")
    return manifest


# ─────────────────────────────────────────────────────────────────────────────
# overwrite / 备份护栏
# ─────────────────────────────────────────────────────────────────────────────


def _normalize_existing(existing: Any) -> dict[str, dict[str, Any]]:
    if existing is None:
        return {}
    out: dict[str, dict[str, Any]] = {}
    def _info(rel_n: str, info: Mapping) -> dict[str, Any]:
        sha = info.get("sha256")
        nbytes = info.get("bytes")
        mode = info.get("mode")
        mtime = info.get("mtime")
        if sha is not None and (not isinstance(sha, str)
                                or not HEX64_RE.fullmatch(sha)):
            _raise("E_PRECONDITION",
                   f"existing_targets[{rel_n}].sha256 非法")
        if nbytes is not None and (type(nbytes) is not int
                                   or nbytes < 0):
            _raise("E_PRECONDITION",
                   f"existing_targets[{rel_n}].bytes 非法")
        if mode is not None and (not isinstance(mode, str)
                                 or not MODE_RE.fullmatch(mode)):
            _raise("E_PRECONDITION",
                   f"existing_targets[{rel_n}].mode 非法")
        if mtime is not None and (not isinstance(mtime, (str, int))
                                  or isinstance(mtime, bool)
                                  or (isinstance(mtime, str)
                                      and CONTROL_CHARS_RE.search(mtime))):
            _raise("E_PRECONDITION",
                   f"existing_targets[{rel_n}].mtime 非法")
        return {"sha256": sha, "bytes": nbytes, "mode": mode,
                "mtime": mtime}

    if isinstance(existing, Mapping):
        for rel, info in existing.items():
            rel_n = _validate_rel_path(rel, "existing_target", "E_PATH_ESCAPE")
            _check_rel_not_protected(rel_n, "existing_target")
            if isinstance(info, Mapping):
                out[rel_n] = _info(rel_n, info)
            elif isinstance(info, str):
                out[rel_n] = _info(rel_n, {"sha256": info})
            elif info is True:
                out[rel_n] = _info(rel_n, {})
            elif info is False or info is None:
                continue
            else:
                _raise("E_PRECONDITION",
                       f"existing_targets[{rel_n}] 类型非法")
        return out
    if isinstance(existing, (list, tuple, set)):
        for item in existing:
            if isinstance(item, Mapping):
                rel = item.get("rel", item.get("path"))
                rel_n = _validate_rel_path(rel, "existing_target",
                                           "E_PATH_ESCAPE")
                _check_rel_not_protected(rel_n, "existing_target")
                out[rel_n] = _info(rel_n, item)
                continue
            rel_n = _validate_rel_path(item, "existing_target", "E_PATH_ESCAPE")
            _check_rel_not_protected(rel_n, "existing_target")
            out[rel_n] = _info(rel_n, {})
        return out
    _raise("E_PRECONDITION", "existing_targets 必须为 list 或 mapping")


def _expected_backup_root(plan: Mapping[str, Any], row: TopologyRow) -> str:
    op = plan.get("op")
    payload = plan.get("payload") or {}
    plan_id = plan.get("plan_id")
    if op == "download":
        payload_root = payload.get("payload_root") or ""
        return f"{payload_root.rstrip('/')}/.physgo-backups/{plan_id}"
    return f"{row.path.rstrip('/')}/.physgo-backups/{plan_id}"


def _expected_quarantine_root(plan: Mapping[str, Any], row: TopologyRow) -> str:
    return f"{row.path.rstrip('/')}/.physgo-quarantine/{plan.get('plan_id')}"


def _overwrite_targets(plan: Mapping[str, Any]) -> list[str]:
    op = plan.get("op")
    affected = plan.get("affected_paths") or []
    if op in ("upload", "download", "restore"):
        return list(affected)
    if op == "remote-modify":
        payload = plan.get("payload") or {}
        action = payload.get("action")
        if action in ("cp", "mv", "ln"):
            dst = payload.get("dst")
            return [dst] if isinstance(dst, str) else []
    return []


def _validate_backup_manifest(manifest: Any, *, what: str,
                              allow_null: bool = True) -> list[dict]:
    if not isinstance(manifest, list) or not manifest:
        _raise("E_OVERWRITE_BACKUP_REQUIRED", f"{what} manifest 不能为空")
    out: list[dict] = []
    seen: set[str] = set()
    for entry in manifest:
        if not isinstance(entry, Mapping):
            _raise("E_PLAN_SCHEMA", f"{what} manifest 条目必须为对象")
        if tuple(sorted(entry.keys())) != tuple(sorted(BACKUP_ENTRY_KEYS)):
            _raise("E_PLAN_SCHEMA", f"{what} manifest 条目键集合非法")
        rel = _validate_rel_path(entry.get("rel"), f"{what}.rel", "E_PATH_ESCAPE")
        _check_rel_not_protected(rel, f"{what}.rel")
        if rel in seen:
            _raise("E_PLAN_SCHEMA", f"{what} manifest 路径重复: {rel!r}")
        seen.add(rel)
        sha = entry.get("sha256")
        nbytes = entry.get("bytes")
        if sha is not None and (not isinstance(sha, str)
                                or not HEX64_RE.fullmatch(sha)):
            _raise("E_PLAN_SCHEMA", f"{what} manifest sha256 非法")
        if nbytes is not None and (type(nbytes) is not int or nbytes < 0):
            _raise("E_PLAN_SCHEMA", f"{what} manifest bytes 非法")
        if not allow_null and (sha is None or nbytes is None):
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   f"{what} manifest 缺少 hash/bytes: {rel!r}")
        out.append({"rel": rel, "sha256": sha, "bytes": nbytes})
    return out


def validate_overwrite_plan(plan: Mapping[str, Any], topology: Any,
                            local_payload: Any = None) -> None:
    """默认不覆盖；overwrite=true 要求备份计划+manifest/hash 全覆盖目标。"""
    if not isinstance(plan, Mapping):
        _raise("E_PLAN_SCHEMA", "plan 必须为对象")
    op = plan.get("op")
    if op not in OPS_SET:
        _raise("E_USAGE", f"未知 op: {op!r}")
    overwrite = plan.get("overwrite")
    if type(overwrite) is not bool:
        _raise("E_PLAN_SCHEMA", "overwrite 必须为 bool")
    row = _as_row(topology)
    payload = plan.get("payload")
    if not isinstance(payload, Mapping):
        _raise("E_PLAN_SCHEMA", "payload 必须为对象")
    affected = plan.get("affected_paths")
    if not isinstance(affected, list):
        _raise("E_PLAN_SCHEMA", "affected_paths 必须为列表")
    if op in ("control-edit", "delete-quarantine", "backup",
              "job-submit", "job-stop", "job-cancel") and overwrite:
        _raise("E_TEMPLATE_INVALID", f"{op} 不支持 overwrite=true")
    if op == "remote-modify" and payload.get("action") == "chmod" and overwrite:
        _raise("E_TEMPLATE_INVALID", "chmod 不支持 overwrite=true")
    targets = _overwrite_targets(plan)
    existing: dict[str, dict] | None = None
    if isinstance(local_payload, Mapping) and "existing" in local_payload \
            and local_payload.get("existing") is not None:
        existing = _normalize_existing(local_payload.get("existing"))
    backup = plan.get("backup")
    if not isinstance(backup, Mapping) \
            or tuple(sorted(backup.keys())) != tuple(sorted(BACKUP_KEYS)):
        _raise("E_PLAN_SCHEMA", "backup 字段/键集合非法")
    if type(backup.get("required")) is not bool:
        _raise("E_PLAN_SCHEMA", "backup.required 必须为 bool")
    if overwrite:
        if not backup.get("required"):
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   "overwrite=true 必须先有备份计划（backup.required=true）")
        expected_root = _expected_backup_root(plan, row)
        if backup.get("root") != expected_root:
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   f"backup.root 必须为 {expected_root!r}")
        manifest = _validate_backup_manifest(backup.get("manifest"),
                                             what="backup")
        mrels = {e["rel"] for e in manifest}
        if not targets or any(t not in mrels for t in targets):
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   "overwrite=true 备份 manifest 必须覆盖全部目标")
        if existing is not None:
            present = [t for t in targets if t in existing]
            if len(present) != len(targets):
                if present:
                    _raise("E_PRECONDITION",
                           "混合新建/覆盖须拆分为多个 plan（部分目标不存在）")
                _raise("E_PRECONDITION",
                       "overwrite=true 要求全部目标已存在")
            for entry in manifest:
                if entry["rel"] not in targets:
                    continue
                info = existing.get(entry["rel"]) or {}
                if info.get("sha256") is not None \
                        and entry.get("sha256") != info.get("sha256"):
                    _raise("E_PRECONDITION",
                           f"backup manifest hash 与目标不一致: "
                           f"{entry['rel']!r}")
                if info.get("bytes") is not None \
                        and entry.get("bytes") != info.get("bytes"):
                    _raise("E_PRECONDITION",
                           f"backup manifest bytes 与目标不一致: "
                           f"{entry['rel']!r}")
    else:
        if backup.get("required") and op in (
                "upload", "download", "restore", "remote-modify"):
            action = payload.get("action")
            if op != "remote-modify" or action in ("cp", "mv", "ln"):
                # 只有 overwrite/特殊 op 需要 backup；无 overwrite 时代理应 false
                if op in ("upload", "download", "restore"):
                    _raise("E_PLAN_SCHEMA",
                           "overwrite=false 时 backup.required 必须为 false")
        if existing is not None:
            present = [t for t in targets if t in existing]
            if present:
                if len(present) != len(targets):
                    _raise("E_PRECONDITION",
                           "混合新建/覆盖须拆分为多个 plan")
                _raise("E_OVERWRITE_BACKUP_REQUIRED",
                       "目标已存在；默认不覆盖，须显式 overwrite + 先备份")
    # 其余 op 的备份/隔离必需性由 validate_plan 按 op 校验
    if op == "remote-modify":
        action = payload.get("action")
        if action in ("chmod", "mv") and not backup.get("required"):
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   f"remote-modify {action} 必须先备份原文件")


# ─────────────────────────────────────────────────────────────────────────────
# limits
# ─────────────────────────────────────────────────────────────────────────────


def default_limits(op: str) -> dict[str, int]:
    if op in ("job-stop", "job-cancel"):
        timeout = TIMEOUT_JOB_CONTROL
    elif op == "job-submit":
        timeout = TIMEOUT_JOB_SUBMIT
    else:
        timeout = TIMEOUT_DEFAULT
    return {
        "max_files": MAX_FILES_PER_PLAN,
        "max_bytes": MAX_BYTES_PER_PLAN,
        "max_commands": MAX_COMMANDS_PER_PLAN,
        "max_tokens": MAX_TOKENS_PER_COMMAND,
        "timeout_sec": timeout,
    }


def validate_limits(plan: Mapping[str, Any]) -> None:
    limits = plan.get("limits")
    if not isinstance(limits, Mapping):
        _raise("E_PLAN_SCHEMA", "limits 必须为对象")
    if tuple(sorted(limits.keys())) != tuple(sorted(LIMIT_KEYS)):
        _raise("E_PLAN_SCHEMA", "limits 键集合非法")
    for key in LIMIT_KEYS:
        value = limits.get(key)
        if type(value) is not int:
            _raise("E_PLAN_SCHEMA", f"limits.{key} 必须为 int")
    if not (1 <= limits["max_files"] <= MAX_FILES_PER_PLAN):
        _raise("E_LIMIT", f"limits.max_files 越界: {limits['max_files']}")
    if not (1 <= limits["max_bytes"] <= MAX_BYTES_PER_PLAN):
        _raise("E_LIMIT", f"limits.max_bytes 越界: {limits['max_bytes']}")
    if not (1 <= limits["max_commands"] <= MAX_COMMANDS_PER_PLAN):
        _raise("E_LIMIT", f"limits.max_commands 越界: "
               f"{limits['max_commands']}")
    if not (1 <= limits["max_tokens"] <= MAX_TOKENS_PER_COMMAND):
        _raise("E_LIMIT", f"limits.max_tokens 越界: {limits['max_tokens']}")
    if not (TIMEOUT_MIN <= limits["timeout_sec"] <= TIMEOUT_MAX):
        _raise("E_LIMIT", f"limits.timeout_sec 越界: "
               f"{limits['timeout_sec']}")
    affected = plan.get("affected_paths") or []
    payload = plan.get("payload") or {}
    files_count = len(affected) if isinstance(affected, list) else 0
    manifest = payload.get("manifest") if isinstance(payload, Mapping) else None
    if isinstance(manifest, list):
        files_count = max(files_count, len(manifest))
    if files_count > limits["max_files"]:
        _raise("E_LIMIT",
               f"文件数超 limits.max_files: {files_count} > "
               f"{limits['max_files']}")
    total_bytes = 0
    if isinstance(manifest, list):
        for entry in manifest:
            if isinstance(entry, Mapping) and type(entry.get("bytes")) is int:
                total_bytes += entry["bytes"]
    new_text = payload.get("new_text") if isinstance(payload, Mapping) else None
    if isinstance(new_text, str):
        total_bytes += len(new_text.encode("utf-8"))
    if total_bytes > limits["max_bytes"]:
        _raise("E_LIMIT",
               f"字节数超 limits.max_bytes: {total_bytes} > "
               f"{limits['max_bytes']}")
    seq_names = ("argv", "pre_argv", "post_argv")
    total_cmd = 0
    for name in seq_names:
        seq = plan.get(name)
        if not isinstance(seq, list):
            _raise("E_PLAN_SCHEMA", f"{name} 必须为命令数组")
        total_cmd += len(seq)
        for i, cmd in enumerate(seq):
            if not isinstance(cmd, list) or not cmd:
                _raise("E_TEMPLATE_INVALID", f"{name}[{i}] 必须为非空数组")
            if len(cmd) > limits["max_tokens"]:
                _raise("E_LIMIT",
                       f"{name}[{i}] token 数超 limits.max_tokens: "
                       f"{len(cmd)} > {limits['max_tokens']}")
            if len(cmd) > MAX_TOKENS_PER_COMMAND:
                _raise("E_LIMIT", f"{name}[{i}] token 数超硬上限")
    if total_cmd > limits["max_commands"]:
        _raise("E_LIMIT",
               f"命令数超 limits.max_commands: {total_cmd} > "
               f"{limits['max_commands']}")
    try:
        size = len(canonical_json(plan))
    except GateError:
        raise
    if size > MAX_PLAN_BYTES:
        _raise("E_LIMIT", f"plan JSON 超过 {MAX_PLAN_BYTES} bytes: {size}")


# ─────────────────────────────────────────────────────────────────────────────
# 固定模板渲染 + argv 文法护栏
# ─────────────────────────────────────────────────────────────────────────────


def _ssh_prefix(alias: str) -> list[str]:
    return ["ssh", "-o", "BatchMode=yes", alias]


def _remote_target(target_root: str, rel: str) -> str:
    return _path_join(target_root, rel)


def _backup_commands(row: TopologyRow, backup: Mapping, payload: Mapping,
                     op: str) -> list[list[str]]:
    if not backup.get("required"):
        return []
    root = backup.get("root")
    manifest = backup.get("manifest") or []
    if op == "download":
        cmds: list[list[str]] = [["mkdir", "-p", root]]
        payload_root = payload.get("payload_root", "")
        for entry in manifest:
            rel = entry["rel"]
            cmds.append(["cp", "-p", "--", _path_join(payload_root, rel),
                         _path_join(root, rel)])
        return cmds
    ssh = _ssh_prefix(row.alias)
    cmds = [[*ssh, "mkdir", "-p", root]]
    for entry in manifest:
        rel = entry["rel"]
        cmds.append([*ssh, "cp", "-p", "--",
                     _remote_target(payload["target_root"], rel),
                     _path_join(root, rel)])
        cmds.append([*ssh, "sha256sum", _path_join(root, rel)])
    return cmds


def _render_templates(plan: Mapping[str, Any],
                      row: TopologyRow | None = None) -> tuple[list, list, list]:
    """按 plan 字段渲染固定 pre/argv/post 模板（唯一模板源）。"""
    op = plan["op"]
    server = plan.get("server") or {}
    if row is None:
        row = _as_row(server)
    alias = row.alias
    target_root = plan["target_root"]
    payload = plan["payload"]
    backup = plan["backup"]
    quarantine = plan["quarantine"]
    restore = plan["restore"]
    job = plan.get("job")
    ssh = _ssh_prefix(alias)
    pre: list[list[str]] = []
    argv: list[list[str]] = []
    post: list[list[str]] = []
    # 把 target_root 注入临时副本供 backup render 使用
    payload_ctx = {**payload, "target_root": target_root}

    if op == "upload":
        for rel in plan["affected_paths"]:
            rel_abs = _remote_target(target_root, rel)
            pre.append([*ssh, "test", "-e", rel_abs])
            if backup.get("required"):
                pre.append([*ssh, "sha256sum", rel_abs])
                pre.append([*ssh, "stat", "-c", "%s", rel_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        argv.append([*ssh, "mkdir", "-p", target_root])
        payload_root = payload["payload_root"]
        for entry in payload["manifest"]:
            rel = entry["rel"]
            argv.append(["scp", "-p", "--", _path_join(payload_root, rel),
                         f"{alias}:{_remote_target(target_root, rel)}"])
        for rel in plan["affected_paths"]:
            post.append([*ssh, "sha256sum",
                         _remote_target(target_root, rel)])
    elif op == "download":
        for rel in plan["affected_paths"]:
            rel_abs = _remote_target(target_root, rel)
            pre.append([*ssh, "test", "-f", rel_abs])
            pre.append([*ssh, "sha256sum", rel_abs])
            pre.append([*ssh, "stat", "-c", "%s", rel_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        staging_root = payload["staging_root"]
        argv.append(["mkdir", "-p", staging_root])
        payload_root = payload["payload_root"]
        made_dirs: set[str] = set()
        for rel in plan["affected_paths"]:
            staged = _path_join(staging_root, rel)
            staged_parent = staged.rsplit("/", 1)[0]
            if staged_parent != staging_root and staged_parent not in made_dirs:
                argv.append(["mkdir", "-p", staged_parent])
                made_dirs.add(staged_parent)
            dest = _path_join(payload_root, rel)
            dest_parent = dest.rsplit("/", 1)[0]
            if dest_parent != payload_root and dest_parent not in made_dirs:
                argv.append(["mkdir", "-p", dest_parent])
                made_dirs.add(dest_parent)
            argv.append(["scp", "-p", "--",
                         f"{alias}:{_remote_target(target_root, rel)}",
                         staged])
            argv.append(["mv", "--", staged, dest])
    elif op == "remote-modify":
        action = payload["action"]
        src = payload["src"]
        dst = payload.get("dst")
        src_abs = _remote_target(target_root, src)
        pre.append([*ssh, "test", "-e", src_abs])
        pre.append([*ssh, "sha256sum", src_abs])
        pre.append([*ssh, "stat", "-c", "%s", src_abs])
        if dst:
            dst_abs = _remote_target(target_root, dst)
            pre.append([*ssh, "test", "-e", dst_abs])
            if backup.get("required") and plan.get("overwrite"):
                pre.append([*ssh, "sha256sum", dst_abs])
                pre.append([*ssh, "stat", "-c", "%s", dst_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        if action == "cp":
            argv.append([*ssh, "cp", "-p", "--",
                         _remote_target(target_root, src),
                         _remote_target(target_root, dst)])
        elif action == "mv":
            argv.append([*ssh, "mv", "--", _remote_target(target_root, src),
                         _remote_target(target_root, dst)])
        elif action == "chmod":
            argv.append([*ssh, "chmod", payload["file_mode"],
                         _remote_target(target_root, src)])
        elif action == "ln":
            argv.append([*ssh, "ln", "-s", "--",
                         _remote_target(target_root, src),
                         _remote_target(target_root, dst)])
        verify_rels = [dst] if dst else [src]
        for rel in verify_rels:
            post.append([*ssh, "sha256sum", _remote_target(target_root, rel)])
    elif op == "control-edit":
        remote = payload["remote"]
        remote_abs = _remote_target(target_root, remote)
        temp_remote = remote_abs + ".gate-tmp"
        pre.append([*ssh, "test", "-f", remote_abs])
        pre.append([*ssh, "sha256sum", remote_abs])
        pre.append([*ssh, "stat", "-c", "%s", remote_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        argv.append(["scp", "-p", "--", payload["staged_path"],
                     f"{alias}:{temp_remote}"])
        argv.append([*ssh, "sha256sum", temp_remote])
        argv.append([*ssh, "mv", "--", temp_remote, remote_abs])
        post.append([*ssh, "sha256sum", remote_abs])
        post.append([*ssh, "bash", "-n", remote_abs])
    elif op == "delete-quarantine":
        for entry in quarantine["manifest"]:
            rel = entry["rel"]
            target_abs = _remote_target(target_root, rel)
            qpath = entry["quarantine_path"]
            pre.append([*ssh, "test", "-f", target_abs])
            pre.append([*ssh, "sha256sum", target_abs])
            pre.append([*ssh, "stat", "-c", "%s", target_abs])
            qparent = qpath.rsplit("/", 1)[0]
            argv.append([*ssh, "mkdir", "-p", qparent])
            argv.append([*ssh, "mv", "--", target_abs, qpath])
            argv.append([*ssh, "sha256sum", qpath])
            post.append([*ssh, "test", "-f", qpath])
            post.append([*ssh, "sha256sum", qpath])
    elif op == "restore":
        for entry in restore["manifest"]:
            rel = entry["rel"]
            src_abs = entry["source_path"]
            target_abs = _remote_target(target_root, rel)
            pre.append([*ssh, "test", "-f", src_abs])
            pre.append([*ssh, "sha256sum", src_abs])
            pre.append([*ssh, "test", "-e", target_abs])
            if plan.get("overwrite"):
                pre.append([*ssh, "sha256sum", target_abs])
                pre.append([*ssh, "stat", "-c", "%s", target_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        for entry in restore["manifest"]:
            rel = entry["rel"]
            src_abs = entry["source_path"]
            target_abs = _remote_target(target_root, rel)
            parent = target_abs.rsplit("/", 1)[0]
            argv.append([*ssh, "mkdir", "-p", parent])
            argv.append([*ssh, "cp", "-p", "--", src_abs, target_abs])
        for entry in restore["manifest"]:
            rel = entry["rel"]
            post.append([*ssh, "sha256sum",
                         _remote_target(target_root, rel)])
    elif op == "backup":
        for rel in payload["files"]:
            rel_abs = _remote_target(target_root, rel)
            pre.append([*ssh, "test", "-f", rel_abs])
            pre.append([*ssh, "sha256sum", rel_abs])
            pre.append([*ssh, "stat", "-c", "%s", rel_abs])
        argv.extend(_backup_commands(row, backup, payload_ctx, op))
        for entry in backup["manifest"]:
            rel = entry["rel"]
            post.append([*ssh, "sha256sum",
                         _path_join(backup["root"], rel)])
    elif op == "job-submit":
        script_abs = _remote_target(target_root, payload["script"])
        pre.append([*ssh, "test", "-f", script_abs])
        pre.append([*ssh, "sha256sum", script_abs])
        pre.append([*ssh, "stat", "-c", "%s", script_abs])
        job_doc = job or {}
        resources = job_doc.get("resources") or payload["resources"]
        scheduler = payload["scheduler"]
        out_abs = _remote_target(target_root, resources["output"])
        err_abs = _remote_target(target_root, resources["error"])
        if scheduler == "slurm":
            argv.append([
                *ssh, "sbatch",
                "--job-name", resources["job_name"],
                "--partition", resources["partition"],
                "--nodes", str(resources["nodes"]),
                "--ntasks", str(resources["ntasks"]),
                "--cpus-per-task", str(resources["cpus_per_task"]),
                "--mem", resources["mem"],
                "--time", resources["time"],
                "--output", out_abs,
                "--error", err_abs,
                script_abs,
            ])
        else:
            argv.append([
                *ssh, "qsub",
                "-N", resources["job_name"],
                "-q", resources["partition"],
                "-l", f"select={resources['nodes']}:ncpus="
                      f"{resources['cpus_per_task']}:mpiprocs="
                      f"{resources['ntasks']}",
                "-l", f"walltime={resources['time']}",
                "-l", f"mem={resources['mem']}",
                "-o", out_abs,
                "-e", err_abs,
                script_abs,
            ])
    elif op == "job-stop":
        argv.append([*ssh, "kill", "-TERM", str(payload["pid"])])
    elif op == "job-cancel":
        scheduler = payload["scheduler"]
        job_id = payload["job_id"]
        if scheduler == "slurm":
            argv.append([*ssh, "scancel", job_id])
        else:
            argv.append([*ssh, "qdel", job_id])
    else:
        _raise("E_USAGE", f"未知 op: {op!r}")
    return pre, argv, post


_TOP_BLACKLIST = frozenset({
    "rm", "rsync", "bash", "sh", "zsh", "dash", "ksh", "csh", "tcsh", "fish",
    "eval", "exec", "env", "xargs", "sudo", "su", "python", "python3",
    "perl", "ruby", "node", "awk", "gawk", "sed", "find", "watch", "nohup",
    "timeout", "at", "crontab", "tee", "dd", "truncate", "curl", "wget",
    "nc", "telnet", "git", "killall", "pkill", "chown", "chgrp",
})
_DANGEROUS_TOKENS = frozenset({
    "--delete", "--rsync-path", "-rf", "-fr", "--recursive",
    "--force", "--wrap", "--export", "--chdir", "--dependency",
    "--remove-source-files", "--files-from", "--exclude",
    "--include", "--filter", "--link-dest", "--copy-dest", "--partial-dir",
    "--rsh", "-9", "-KILL", "--all", "--no-preserve-root",
})
_DANGEROUS_SUBSTRINGS = ("ProxyCommand", "LocalCommand",
                         "PermitLocalCommand", "KnownHostsCommand",
                         "--rsync-path", "--delete", "--force",
                         "--recursive", "$(", "`", ";", "|", "&", ">", "<")
_READONLY_REMOTE_PROGRAMS = frozenset({
    "test", "ls", "stat", "sha256sum", "tail", "head", "grep", "cat",
})
_OP_MUTATION_REMOTE = {
    "upload": frozenset({"mkdir", "cp", "sha256sum"}),
    "download": frozenset(),
    "remote-modify": frozenset({"mkdir", "cp", "mv", "chmod", "ln",
                                "sha256sum", "test"}),
    "control-edit": frozenset({"mkdir", "cp", "mv", "sha256sum", "test",
                               "bash"}),
    "delete-quarantine": frozenset({"mkdir", "mv", "sha256sum", "test"}),
    "restore": frozenset({"mkdir", "cp", "sha256sum", "test"}),
    "backup": frozenset({"mkdir", "cp", "sha256sum", "test"}),
    "job-submit": frozenset({"sbatch", "qsub"}),
    "job-stop": frozenset({"kill"}),
    "job-cancel": frozenset({"scancel", "qdel"}),
}
_TEST_FLAGS = frozenset({"-e", "-f", "-d", "-L", "-s", "-r", "-w", "-x",
                         "-h", "-p", "-S", "-k"})


def _check_token(token: Any, where: str) -> str:
    if not isinstance(token, str) or not token:
        _raise("E_ARGV_POLICY", f"{where}: token 必须为非空字符串")
    if len(token) > 2048:
        _raise("E_ARGV_POLICY", f"{where}: token 过长")
    if CONTROL_CHARS_RE.search(token) or token.strip() != token:
        _raise("E_ARGV_POLICY", f"{where}: token 含控制字符/空白: {token!r}")
    if not SAFE_TOKEN_RE.fullmatch(token):
        _raise("E_ARGV_POLICY",
               f"{where}: token 含 shell 元字符/非法字符: {token!r}")
    if token in _DANGEROUS_TOKENS:
        _raise("E_ARGV_POLICY", f"{where}: 禁止参数: {token!r}")
    for bad in _DANGEROUS_SUBSTRINGS:
        if bad in token:
            _raise("E_ARGV_POLICY",
                   f"{where}: token 含禁止子串 {bad!r}: {token!r}")
    if "/../" in token or token.startswith("../") or token.endswith("/..") \
            or token == "..":
        _raise("E_ARGV_POLICY", f"{where}: token 含路径穿越: {token!r}")
    if token.startswith("~"):
        _raise("E_ARGV_POLICY", f"{where}: token 禁止 ~ 展开: {token!r}")
    return token


def _is_abs_remote_token(token: str) -> bool:
    return token.startswith("/")


def _check_remote_abs(token: str, server_path: str, where: str) -> str:
    norm = _norm_abs_path(token, where, "E_ARGV_POLICY")
    if not _under_or_equal(norm, server_path):
        _raise("E_ARGV_POLICY",
               f"{where}: 远端路径越出 server.path: {token!r}")
    rel = norm if norm == server_path else norm[len(server_path.rstrip("/")) + 1:]
    for part in (rel.split("/") if rel else []):
        if part in (".ssh", ".git", "PhysGo"):
            _raise("E_ARGV_POLICY",
                   f"{where}: 远端路径进入受保护组件 {part!r}")
        if part.startswith(".physgo-"):
            # 仅允许受管备份/隔离根
            allowed_prefixes = (
                f"{server_path.rstrip('/')}/.physgo-backups/",
                f"{server_path.rstrip('/')}/.physgo-quarantine/",
            )
            if not any(norm.startswith(prefix) for prefix in allowed_prefixes):
                _raise("E_ARGV_POLICY",
                       f"{where}: 远端路径进入受保护运行态: {token!r}")
    return norm


def _check_local_abs(token: str, where: str) -> str:
    norm = _norm_abs_path(token, where, "E_ARGV_POLICY")
    if norm == "/":
        _raise("E_ARGV_POLICY", f"{where}: 本地路径不得为 /")
    for tree in _SYSTEM_TREES:
        if norm == tree or norm.startswith(tree + "/"):
            _raise("E_ARGV_POLICY",
                   f"{where}: 本地路径进入系统目录 {tree}: {token!r}")
    parts = [p for p in norm.split("/") if p]
    if norm == "/home" or (len(parts) == 2 and parts[0] == "home"):
        _raise("E_ARGV_POLICY", f"{where}: 本地路径不得为 home: {token!r}")
    for part in parts:
        if part in (".ssh", ".git"):
            _raise("E_ARGV_POLICY",
                   f"{where}: 本地路径进入受保护组件 {part!r}")
    return norm


def _validate_ssh_remote_args(remote: list[str], plan: Mapping[str, Any],
                              row: TopologyRow, seq_kind: str,
                              where: str) -> None:
    if not remote:
        _raise("E_TEMPLATE_INVALID", f"{where}: ssh 缺远端命令")
    program = remote[0]
    op = plan["op"]
    targets = plan.get("target_root", "")
    payload = plan.get("payload") or {}
    server_path = row.path
    allowed = _OP_MUTATION_REMOTE.get(op, frozenset())
    if seq_kind in ("pre", "post"):
        if program == "bash":
            if op == "control-edit" and seq_kind == "post":
                pass
            else:
                _raise("E_ARGV_POLICY", f"{where}: pre 侧禁止 bash")
        elif program not in _READONLY_REMOTE_PROGRAMS:
            _raise("E_ARGV_POLICY",
                   f"{where}: {seq_kind}_argv 只允许只读远端原语: "
                   f"{program!r}")
    elif program not in _READONLY_REMOTE_PROGRAMS and program not in allowed:
        _raise("E_ARGV_POLICY",
               f"{where}: {op} 不允许远端命令: {program!r}")
    if program == "test":
        if len(remote) != 3 or remote[1] not in _TEST_FLAGS:
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: test 固定形态为 test <flag> <path>")
        _check_remote_abs(remote[2], server_path, where)
    elif program == "sha256sum":
        if len(remote) != 2:
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: sha256sum 仅允许单路径只读")
        _check_remote_abs(remote[1], server_path, where)
    elif program == "stat":
        if len(remote) != 4 or remote[1] != "-c" or remote[2] != "%s":
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: stat 固定形态为 stat -c %s <path>")
        _check_remote_abs(remote[3], server_path, where)
    elif program in ("ls", "tail", "head", "grep", "cat"):
        if len(remote) < 2:
            _raise("E_TEMPLATE_INVALID", f"{where}: {program} 缺路径")
        for arg in remote[1:]:
            if arg.startswith("-"):
                if arg in _DANGEROUS_TOKENS or arg.startswith("-R") \
                        or arg.startswith("-r") or arg == "-f":
                    _raise("E_ARGV_POLICY",
                           f"{where}: {program} 禁止参数: {arg!r}")
                if program in ("tail", "head", "grep") and arg == "-f":
                    _raise("E_ARGV_POLICY",
                           f"{where}: 禁止 follow/递归参数: {arg!r}")
            else:
                _check_remote_abs(arg, server_path, where)
    elif program == "mkdir":
        if len(remote) != 3 or remote[1] != "-p":
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: mkdir 固定形态为 mkdir -p <path>")
        _check_remote_abs(remote[2], server_path, where)
    elif program == "cp":
        if len(remote) != 5 or remote[1] != "-p" or remote[2] != "--":
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: cp 固定形态为 cp -p -- <src> <dst>")
        _check_remote_abs(remote[3], server_path, where)
        _check_remote_abs(remote[4], server_path, where)
    elif program == "mv":
        if len(remote) != 4 or remote[1] != "--":
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: mv 固定形态为 mv -- <src> <dst>")
        _check_remote_abs(remote[2], server_path, where)
        _check_remote_abs(remote[3], server_path, where)
    elif program == "chmod":
        if len(remote) != 3 or not MODE_RE.fullmatch(remote[1]) \
                or remote[1].startswith("-"):
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: chmod 固定形态为 chmod <octal> <path>")
        _check_remote_abs(remote[2], server_path, where)
    elif program == "ln":
        if len(remote) != 5 or remote[1:3] != ["-s", "--"]:
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: ln 固定形态为 ln -s -- <src> <dst>")
        _check_remote_abs(remote[3], server_path, where)
        _check_remote_abs(remote[4], server_path, where)
    elif program == "bash":
        if seq_kind != "post" or op != "control-edit" \
                or len(remote) != 3 or remote[1] != "-n":
            _raise("E_ARGV_POLICY",
                   f"{where}: bash 仅允许 control-edit 的 bash -n <path>")
        _check_remote_abs(remote[2], server_path, where)
    elif program == "kill":
        if op != "job-stop" or len(remote) != 3 or remote[1] != "-TERM":
            _raise("E_ARGV_POLICY",
                   f"{where}: kill 仅允许 job-stop 的 kill -TERM <pid>")
        if not remote[2].isdigit():
            _raise("E_TEMPLATE_INVALID", f"{where}: pid 非整数")
        pid = int(remote[2])
        if not (STOP_PID_MIN <= pid <= STOP_PID_MAX):
            _raise("E_TEMPLATE_INVALID", f"{where}: pid 越界: {pid}")
    elif program in ("scancel", "qdel"):
        expected = "scancel" if op == "job-cancel" \
            and payload.get("scheduler") == "slurm" else "qdel"
        if op != "job-cancel" or program != expected or len(remote) != 2 \
                or not JOB_ID_RE.fullmatch(remote[1]):
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: {program} 仅允许单 job id 固定形态")
    elif program in ("sbatch", "qsub"):
        if op != "job-submit":
            _raise("E_ARGV_POLICY", f"{where}: {program} 仅允许 job-submit")
        scheduler = payload.get("scheduler")
        if (scheduler == "slurm") != (program == "sbatch"):
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: 调度器/命令不匹配: {program!r}")
        if len(remote) < 2:
            _raise("E_TEMPLATE_INVALID", f"{where}: {program} 缺参数")
        script_tok = remote[-1]
        _check_remote_abs(script_tok, server_path, where)
        if not _under_or_equal(_norm_abs_path(script_tok, where,
                                              "E_ARGV_POLICY"), targets):
            _raise("E_ARGV_POLICY", f"{where}: 脚本必须位于 target_root 内")
        # 逐 token 已由 _check_token 检查；此处拒绝黑名单资源/包装参数
        for tok in remote[1:-1]:
            if tok.startswith("-") and tok in _DANGEROUS_TOKENS:
                _raise("E_ARGV_POLICY", f"{where}: 禁止调度器参数: {tok!r}")
    else:
        _raise("E_ARGV_POLICY", f"{where}: 未知远端命令: {program!r}")


def _validate_scp_command(cmd: list[str], plan: Mapping[str, Any],
                          row: TopologyRow, where: str) -> None:
    if len(cmd) != 5 or cmd[1] != "-p" or cmd[2] != "--":
        _raise("E_TEMPLATE_INVALID",
               f"{where}: scp 固定形态为 scp -p -- <src> <dst>")
    alias = row.alias
    payload = plan.get("payload") or {}
    op = plan["op"]
    target_root = plan["target_root"]
    src_tok, dst_tok = cmd[3], cmd[4]
    remote_prefix = f"{alias}:"
    remote_src = src_tok.startswith(remote_prefix)
    remote_dst = dst_tok.startswith(remote_prefix)
    if remote_src == remote_dst:
        _raise("E_TEMPLATE_INVALID",
               f"{where}: scp 必须一端本地一端远端")
    if op == "upload":
        if remote_src or not remote_dst:
            _raise("E_ARGV_POLICY", f"{where}: upload scp 方向非法")
        payload_root = payload.get("payload_root")
        if not isinstance(payload_root, str) or not payload_root:
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: upload scp payload_root 非法")
        local_norm = _check_local_abs(src_tok, where)
        if not _under_or_equal(local_norm, payload_root):
            _raise("E_ARGV_POLICY", f"{where}: upload 源必须在 payload_root 内")
        remote_path = _check_remote_abs(dst_tok[len(remote_prefix):],
                                        row.path, where)
        if not _under_or_equal(remote_path, target_root):
            _raise("E_ARGV_POLICY", f"{where}: upload 目标必须在 target_root 内")
    elif op == "download":
        if not remote_src or remote_dst:
            _raise("E_ARGV_POLICY", f"{where}: download scp 方向非法")
        remote_path = _check_remote_abs(src_tok[len(remote_prefix):],
                                        row.path, where)
        if not _under_or_equal(remote_path, target_root):
            _raise("E_ARGV_POLICY",
                   f"{where}: download 源必须在 target_root 内")
        local_norm = _check_local_abs(dst_tok, where)
        staging = payload.get("staging_root")
        if not isinstance(staging, str) or not staging:
            _raise("E_TEMPLATE_INVALID",
                   f"{where}: download staging_root 非法")
        if not _under_or_equal(local_norm, staging):
            _raise("E_ARGV_POLICY",
                   f"{where}: download 目标必须位于 staging_root 内")
    elif op == "control-edit":
        if remote_src or not remote_dst:
            _raise("E_ARGV_POLICY", f"{where}: control-edit scp 方向非法")
        local_norm = _check_local_abs(src_tok, where)
        if local_norm != _norm_abs_path(payload["staged_path"], where,
                                        "E_ARGV_POLICY"):
            _raise("E_ARGV_POLICY",
                   f"{where}: control-edit 源必须为计划暂存路径")
        remote_path = _check_remote_abs(dst_tok[len(remote_prefix):],
                                        row.path, where)
        if not _under_or_equal(remote_path, target_root):
            _raise("E_ARGV_POLICY", f"{where}: control-edit 目标越界")
    else:
        _raise("E_ARGV_POLICY", f"{where}: {op} 不允许 scp")


def validate_argv_template(plan: Mapping[str, Any]) -> None:
    """固定模板/黑白名单/文法校验 + 与唯一模板源逐 token 比对。"""
    if not isinstance(plan, Mapping):
        _raise("E_PLAN_SCHEMA", "plan 必须为对象")
    op = plan.get("op")
    if op not in OPS_SET:
        _raise("E_USAGE", f"未知 op: {op!r}")
    row = _as_row(plan.get("server") or {})
    for key in ("pre_argv", "argv", "post_argv"):
        seq = plan.get(key)
        if not isinstance(seq, list):
            _raise("E_PLAN_SCHEMA", f"{key} 必须为命令数组")
        for idx, cmd in enumerate(seq):
            where = f"{key}[{idx}]"
            if not isinstance(cmd, list) or not cmd:
                _raise("E_TEMPLATE_INVALID", f"{where}: 命令必须为非空数组")
            for tok_i, token in enumerate(cmd):
                _check_token(token, f"{where}[{tok_i}]")
            top = cmd[0]
            if top == "ssh":
                if len(cmd) < 5 or cmd[1:4] != ["-o", "BatchMode=yes",
                                                row.alias]:
                    _raise("E_ARGV_POLICY",
                           f"{where}: ssh 固定前缀必须为 "
                           f"ssh -o BatchMode=yes {row.alias}")
                remote = cmd[4:]
                _validate_ssh_remote_args(remote, plan, row,
                                          key.replace("_argv", ""), where)
            elif top == "scp":
                if key != "argv":
                    _raise("E_ARGV_POLICY",
                           f"{where}: {key} 不允许 scp")
                _validate_scp_command(cmd, plan, row, where)
            elif top in ("mkdir", "cp", "mv"):
                if op != "download" or key != "argv":
                    _raise("E_ARGV_POLICY",
                           f"{where}: 仅 download argv 允许本地 {top}")
                payload_root = (plan.get("payload") or {}).get("payload_root")
                if top == "mkdir":
                    if len(cmd) != 3 or cmd[1] != "-p":
                        _raise("E_TEMPLATE_INVALID",
                               f"{where}: 本地 mkdir 固定形态为 mkdir -p <path>")
                    p = _check_local_abs(cmd[2], where)
                    if not _under_or_equal(p, payload_root or ""):
                        _raise("E_ARGV_POLICY",
                               f"{where}: 本地 mkdir 越出 payload_root")
                elif top == "cp":
                    if len(cmd) != 5 or cmd[1] != "-p" or cmd[2] != "--":
                        _raise("E_TEMPLATE_INVALID",
                               f"{where}: 本地 cp 固定形态为 cp -p -- <src> <dst>")
                    for tok in cmd[3:]:
                        p = _check_local_abs(tok, where)
                        if not _under_or_equal(p, payload_root or ""):
                            _raise("E_ARGV_POLICY",
                                   f"{where}: 本地 cp 越出 payload_root")
                else:
                    if len(cmd) != 4 or cmd[1] != "--":
                        _raise("E_TEMPLATE_INVALID",
                               f"{where}: 本地 mv 固定形态为 mv -- <src> <dst>")
                    for tok in cmd[2:]:
                        p = _check_local_abs(tok, where)
                        if not _under_or_equal(p, payload_root or ""):
                            _raise("E_ARGV_POLICY",
                                   f"{where}: 本地 mv 越出 payload_root")
            else:
                _raise("E_ARGV_POLICY",
                       f"{where}: 顶层程序不在固定模板白名单: {top!r}")
    # 与唯一模板源比对（防止计划字段与 argv 不一致/追加参数）
    try:
        expected_pre, expected_argv, expected_post = _render_templates(
            plan, row=row)
    except GateError:
        raise
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        _raise("E_TEMPLATE_INVALID",
               f"模板渲染失败（payload 字段类型/结构非法）: "
               f"{type(exc).__name__}: {exc}")
    if plan.get("pre_argv") != expected_pre:
        _raise("E_TEMPLATE_INVALID", "pre_argv 与固定模板不一致")
    if plan.get("argv") != expected_argv:
        _raise("E_TEMPLATE_INVALID", "argv 与固定模板不一致")
    if plan.get("post_argv") != expected_post:
        _raise("E_TEMPLATE_INVALID", "post_argv 与固定模板不一致")


# ─────────────────────────────────────────────────────────────────────────────
# readonly 白名单分类（RW-01..RW-08；RW-09 不纳入）
# ─────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class _ReadonlyVerdict:
    readonly: bool
    rw_id: str | None
    reason: str


def _valid_host_token(value: Any) -> bool:
    if not isinstance(value, str) or not value or len(value) > 255:
        return False
    if CONTROL_CHARS_RE.search(value) or value.strip() != value:
        return False
    return re.fullmatch(r"[A-Za-z0-9._:-]+", value) is not None


def _valid_remote_query_path(value: Any, row: Mapping[str, Any] | Any,
                             *, require_target_root: bool = False) -> bool:
    if not isinstance(value, str) or not value or CONTROL_CHARS_RE.search(value):
        return False
    if any(ch in value for ch in "*?[];|&$`\\<>'"):
        return False
    if value.startswith("~") or not value.startswith("/"):
        return False
    try:
        norm = _norm_abs_path(value, "path", "E_ARGV_POLICY")
    except GateError:
        return False
    for part in norm.split("/")[1:]:
        if part in (".ssh", ".git", "PhysGo") \
                or part.startswith(".physgo-"):
            return False
    base = None
    if row is not None:
        target = getattr(row, "target_root", None)
        if target is None and isinstance(row, Mapping):
            target = row.get("target_root")
        if isinstance(target, str) and target:
            base = target
        elif not require_target_root:
            base = getattr(row, "path", None)
            if base is None and isinstance(row, Mapping):
                base = row.get("path")
    if not isinstance(base, str) or not base:
        return False
    try:
        base_norm = _norm_abs_path(base, "path", "E_ARGV_POLICY")
    except GateError:
        return False
    return _under_or_equal(norm, base_norm)


def _classify_readonly_detail(argv_or_spec: Any, row: Any) -> _ReadonlyVerdict:
    if isinstance(argv_or_spec, str):
        text = argv_or_spec.strip()
        if text in READONLY_WHITELIST_IDS:
            return _ReadonlyVerdict(True, text, "whitelist id")
        if text in EXCLUDED_READONLY_QUERIES or text in ("df", "du"):
            return _ReadonlyVerdict(
                False, None,
                "RW-09 df/du 未获批（UD-050 明确不纳入只读白名单）")
        argv = text.split()
    elif isinstance(argv_or_spec, Mapping):
        spec = argv_or_spec
        rw = (spec.get("rw_id") or spec.get("id")
              or spec.get("whitelist_id"))
        if rw is not None:
            if rw in READONLY_WHITELIST_IDS:
                return _ReadonlyVerdict(True, rw, "whitelist id")
            if rw in EXCLUDED_READONLY_QUERIES:
                return _ReadonlyVerdict(
                    False, None,
                    "RW-09 df/du 未获批（UD-050 明确不纳入只读白名单）")
            return _ReadonlyVerdict(False, None,
                                    f"未列入只读白名单: {rw!r}")
        raw = spec.get("argv") or spec.get("command")
        if raw is None:
            return _ReadonlyVerdict(False, None, "spec 缺 argv/command")
        if isinstance(raw, str):
            argv = raw.split()
        elif isinstance(raw, (list, tuple)):
            argv = list(raw)
        else:
            return _ReadonlyVerdict(False, None, "argv/command 类型非法")
    elif isinstance(argv_or_spec, (list, tuple)):
        argv = list(argv_or_spec)
    else:
        return _ReadonlyVerdict(False, None, "参数类型非法")
    if not argv or not all(isinstance(tok, str) and tok for tok in argv):
        return _ReadonlyVerdict(False, None, "argv 为空或含非字符串")
    for tok in argv:
        if CONTROL_CHARS_RE.search(tok) or tok in (";", "|", "&", "&&", "||",
                                                   ">", ">>", "<"):
            return _ReadonlyVerdict(False, None, "argv 含 shell 元字符")
        if any(ch in tok for ch in "*?[]`"):
            return _ReadonlyVerdict(False, None, "argv 含通配/反引号")
        if tok.startswith("(") or tok.endswith(")"):
            return _ReadonlyVerdict(False, None, "argv 含子 shell")
        if "$(" in tok or "${" in tok:
            return _ReadonlyVerdict(False, None, "argv 含变量/命令替换")
    # 去掉 python -m / 脚本绝对路径前缀
    base0 = os.path.basename(argv[0])
    if base0 in ("df", "du"):
        return _ReadonlyVerdict(
            False, None,
            "RW-09 df/du 未获批（UD-050 明确不纳入只读白名单）")

    def _after_physgo(tokens: list[str]) -> list[str] | None:
        if not tokens:
            return None
        if os.path.basename(tokens[0]) == "physgo":
            return tokens[1:]
        if len(tokens) >= 3 and (
                tokens[0] in ("python", "python3")
                or tokens[0].startswith("python")):
            if len(tokens) >= 3 and tokens[1] == "-m" and tokens[2] == "physgo":
                return tokens[3:]
        return None

    after = _after_physgo(argv)
    if after is not None:
        if after[:1] == ["server"] and len(after) >= 2:
            action = after[1]
            if action == "status":
                if all(tok in ("--all", "--json", "--cwd") or
                       tok.startswith("--cwd=") or
                       (i >= 2 and not tok.startswith("-"))
                       for i, tok in enumerate(after[2:], start=2)):
                    return _ReadonlyVerdict(True, "RW-01",
                                            "server status 只读")
                return _ReadonlyVerdict(False, None, "server status 参数非法")
            if action == "check":
                if len(after) >= 3 and not after[2].startswith("-"):
                    return _ReadonlyVerdict(True, "RW-02",
                                            "server check 只读查询")
                return _ReadonlyVerdict(False, None, "server check 缺 bundle-id")
            return _ReadonlyVerdict(False, None,
                                    f"server {action} 不在只读白名单")
        return _ReadonlyVerdict(False, None, "physgo 命令不在只读白名单")
    # RW-03 servers-validate.py
    if base0 == "servers-validate.py" or base0 == "servers-validate":
        args = argv[1:]
        if "--servers" in args:
            idx = args.index("--servers")
            if idx + 1 >= len(args):
                return _ReadonlyVerdict(False, None, "--servers 缺值")
            rest = args[:idx] + args[idx + 2:]
            if all(tok in ("--json", "--validate") for tok in rest):
                return _ReadonlyVerdict(True, "RW-03",
                                        "servers-validate 只读")
        elif len(args) == 1 and args[0] in ("--validate", "single", "value"):
            return _ReadonlyVerdict(True, "RW-03", "servers-validate 单值模式")
        return _ReadonlyVerdict(False, None, "servers-validate 参数非法")
    # RW-04 本地只读元数据/账本
    if base0 in ("ls", "stat", "sha256sum", "tail", "head", "grep", "cat"):
        operands = [tok for tok in argv[1:] if not tok.startswith("-")]
        if not operands:
            return _ReadonlyVerdict(False, None, "只读查询缺路径")
        for opnd in operands:
            if opnd in ("PhysGo/SERVERS.md", "PhysGo/SERVER-ACTION.md") \
                    or opnd.startswith("PhysGo/server-actions"):
                if ".." in opnd or opnd.startswith("/"):
                    return _ReadonlyVerdict(False, None, "本地受保护路径非法")
            elif opnd.startswith("/") or opnd.startswith("PhysGo/"):
                # 远端 target_root 查询由 RW-08 分支处理
                row_base = None
                if row is not None:
                    row_base = getattr(row, "path", None) or (
                        row.get("path") if isinstance(row, Mapping) else None)
                if row_base and _valid_remote_query_path(opnd, row):
                    break
                return _ReadonlyVerdict(False, None,
                                        f"本地只读路径不在白名单: {opnd!r}")
            else:
                return _ReadonlyVerdict(False, None,
                                        f"本地只读路径不在白名单: {opnd!r}")
        else:
            return _ReadonlyVerdict(True, "RW-04", "本地只读元数据")
    # RW-05 ssh -G / ssh-keygen -F
    if base0 == "ssh":
        if len(argv) == 3 and argv[1] == "-G":
            ok, _reason = servers_table.validate_alias(argv[2])
            return (_ReadonlyVerdict(True, "RW-05", "ssh -G 只读别名解析")
                    if ok else _ReadonlyVerdict(False, None, "ssh alias 非法"))
        if len(argv) == 3 and argv[1] == "-F":
            return (_ReadonlyVerdict(True, "RW-05", "ssh-keygen -F 只读解析")
                    if _valid_host_token(argv[2])
                    else _ReadonlyVerdict(False, None, "host 非法"))
        # RW-06/RW-07/RW-08 远端固定命令
        alias = None
        idx = 1
        while idx < len(argv) and argv[idx].startswith("-"):
            tok = argv[idx]
            if tok in ("-o", "-p", "-l", "-i"):
                if idx + 1 >= len(argv):
                    return _ReadonlyVerdict(False, None, "ssh 选项缺值")
                val = argv[idx + 1]
                if tok == "-o" and (val.startswith("ProxyCommand")
                                    or val.startswith("LocalCommand")):
                    return _ReadonlyVerdict(False, None, "ssh 危险选项")
                if tok in ("-i", "-l", "-p"):
                    return _ReadonlyVerdict(False, None,
                                            f"ssh 选项不在只读白名单: {tok}")
                idx += 2
                continue
            return _ReadonlyVerdict(False, None,
                                    f"ssh 选项不在只读白名单: {tok}")
        if idx >= len(argv):
            return _ReadonlyVerdict(False, None, "ssh 缺 alias")
        alias = argv[idx]
        ok, _ = servers_table.validate_alias(alias)
        if not ok:
            return _ReadonlyVerdict(False, None, "ssh alias 非法")
        if row is not None:
            row_alias = getattr(row, "alias", None)
            if row_alias is None and isinstance(row, Mapping):
                row_alias = row.get("alias")
            if row_alias and row_alias != alias:
                return _ReadonlyVerdict(False, None,
                                        "ssh alias 与拓扑行不匹配")
        remote = argv[idx + 1:]
        if not remote:
            return _ReadonlyVerdict(False, None, "ssh 缺远端只读命令")
        if remote[0] == "bash" and len(remote) >= 2 \
                and remote[1] == "~/srvstatus.sh":
            rest = remote[2:]
            if len(rest) <= 1 and (not rest or _valid_remote_query_path(
                    rest[0], row)):
                return _ReadonlyVerdict(True, "RW-06",
                                        "固定 srvstatus.sh 只读巡检")
            return _ReadonlyVerdict(False, None, "srvstatus.sh 参数非法")
        if remote[0] in ("squeue", "qstat"):
            verdict = _classify_queue_argv(remote)
            if verdict[0] == "rw-07":
                return _ReadonlyVerdict(True, "RW-07", "远端队列只读")
            return _ReadonlyVerdict(False, None, verdict[1])
        if remote[0] in ("ls", "stat", "sha256sum", "test", "tail", "head",
                         "grep", "cat"):
            if _classify_remote_query(remote, row):
                return _ReadonlyVerdict(True, "RW-08",
                                        "target_root 内只读查询")
            return _ReadonlyVerdict(False, None, "远端只读查询越界/参数非法")
        return _ReadonlyVerdict(False, None,
                                f"远端命令不在只读白名单: {remote[0]!r}")
    if base0 == "ssh-keygen":
        if len(argv) == 3 and argv[1] == "-F":
            return (_ReadonlyVerdict(True, "RW-05", "ssh-keygen -F 只读解析")
                    if _valid_host_token(argv[2])
                    else _ReadonlyVerdict(False, None, "host 非法"))
        return _ReadonlyVerdict(False, None, "ssh-keygen 参数非法")
    # 直接队列只读（固定参数）/ target_root 查询
    if base0 in ("squeue", "qstat"):
        verdict = _classify_queue_argv(argv)
        if verdict[0] == "rw-07":
            return _ReadonlyVerdict(True, "RW-07", "队列只读")
        return _ReadonlyVerdict(False, None, verdict[1])
    if base0 in ("ls", "stat", "sha256sum", "test", "tail", "head", "grep",
                 "cat"):
        if _classify_remote_query(argv, row):
            return _ReadonlyVerdict(True, "RW-08", "target_root 内只读查询")
        return _ReadonlyVerdict(False, None, "只读查询越界/参数非法")
    return _ReadonlyVerdict(False, None,
                            f"命令不在只读白名单: {base0!r}")


def _classify_queue_argv(argv: list[str]) -> tuple[str, str]:
    if not argv:
        return ("deny", "空命令")
    prog = argv[0]
    args = argv[1:]
    if prog not in ("squeue", "qstat"):
        return ("deny", f"非队列命令 {prog!r}")
    if not args:
        return ("rw-07", "queue default user view")
    allowed_flags = {
        "squeue": {"-u", "--user", "-h", "--noheader", "-j", "--jobs",
                   "-p", "--partition", "-t", "--states", "-n", "--name",
                   "-o", "--format", "-w", "--nodelist", "-S", "--sort"},
        "qstat": {"-u", "-f", "-x", "-j", "-q", "-Q", "-n", "-s", "-t", "-w"},
    }[prog]
    i = 0
    while i < len(args):
        tok = args[i]
        if tok in ("-a", "--all", "-A", "-9", "--batch"):
            return ("deny", f"队列查询禁止参数 {tok!r}")
        if tok in allowed_flags:
            if tok in ("-u", "--user"):
                if i + 1 >= len(args):
                    return ("deny", "缺 user 值")
                user = args[i + 1]
                if not re.fullmatch(r"[A-Za-z0-9._-]+", user):
                    return ("deny", "user 值非法（限用户队列）")
                i += 2
                continue
            if tok in ("-j", "--jobs", "-n", "--name", "-p", "--partition",
                       "-t", "--states", "-o", "--format", "-S", "--sort",
                       "-w", "--nodelist"):
                if i + 1 >= len(args):
                    return ("deny", f"{tok} 缺值")
                i += 2
                continue
            i += 1
            continue
        if tok.startswith("-"):
            return ("deny", f"队列查询参数不在白名单: {tok!r}")
        return ("deny", f"队列查询不允许位置参数: {tok!r}")
    return ("rw-07", "queue readonly")


def _classify_remote_query(remote: list[str], row: Any) -> bool:
    if not remote:
        return False
    prog = remote[0]
    if prog not in ("ls", "stat", "sha256sum", "test", "tail", "head", "grep",
                    "cat"):
        return False
    args = remote[1:]
    operands: list[str] = []
    i = 0
    while i < len(args):
        tok = args[i]
        if tok.startswith("-"):
            if tok in _DANGEROUS_TOKENS \
                    or tok in ("-R", "-r", "--recursive", "-delete",
                               "--delete", "-rf", "-fr"):
                return False
            if prog in ("tail", "head") and tok == "-f":
                return False
            if prog == "grep" and tok in ("-r", "-R", "--recursive"):
                return False
            if tok in ("-n", "-c", "--name"):
                if i + 1 >= len(args):
                    return False
                i += 2
                continue
            if prog == "test" and tok in _TEST_FLAGS:
                i += 1
                continue
            if prog in ("ls", "stat", "tail", "head", "grep", "cat") and \
                    re.fullmatch(r"-[A-Za-z]{1,4}", tok):
                i += 1
                continue
            return False
        operands.append(tok)
        i += 1
    if not operands:
        return False
    if prog == "test" and len(operands) != 1:
        return False
    if prog == "sha256sum" and len(operands) != 1:
        return False
    for opnd in operands:
        if not _valid_remote_query_path(opnd, row,
                                        require_target_root=True):
            return False
    return True


def classify_readonly(argv_or_spec: Any, row: Any = None) -> bool:
    """判定 argv/spec 是否属于固定只读白名单 RW-01..RW-08；其余默认 false。"""
    return _classify_readonly_detail(argv_or_spec, row).readonly


def require_readonly(argv_or_spec: Any, row: Any = None) -> str:
    """白名单校验：未列只读原语抛 E_NOT_READONLY_WHITELISTED，返回 RW id。"""
    verdict = _classify_readonly_detail(argv_or_spec, row)
    if not verdict.readonly:
        _raise("E_NOT_READONLY_WHITELISTED",
               f"{verdict.reason}；只读自由仅限固定白名单 RW-01..RW-08"
               f"（未列/df/du 均默认走 plan→approve→run）")
    return verdict.rw_id or ""


# ─────────────────────────────────────────────────────────────────────────────
# control-edit：父 control directories=(...) 结构化解析 + bash -n
# ─────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class EditResult:
    old_sha256: str
    new_sha256: str
    diff: str
    new_text: str
    edits: tuple[dict, ...]


_DIRECTIVES_RE = re.compile(
    r"(?m)^[ \t]*(?:(?:readonly|export|local|declare[ \t]+-[aA])[ \t]+)?"
    r"directories=\(")

_EDIT_SAFE_DIR_RE = re.compile(r"^[A-Za-z0-9._/@+-]+$")


def _check_directories_text(text: str) -> str:
    if not isinstance(text, str):
        _raise("E_CONTROL_PARSE", "local_text 必须为字符串")
    if "\x00" in text or "\r" in text:
        _raise("E_CONTROL_PARSE", "control 文本含 NUL/CR")
    if len(text.encode("utf-8")) > MAX_CONTROL_BYTES:
        _raise("E_CONTROL_PARSE", "control 文本超过大小上限")
    return text


def _check_bash_syntax(text: str) -> None:
    """本地 `bash -n`（stdin，无临时文件；唯一允许的本地子进程）。"""
    bash = shutil.which("bash") or "/bin/bash"
    if not os.path.exists(bash):
        _raise("E_CONTROL_PARSE", "本地 bash 不可用，无法执行 bash -n")
    try:
        proc = subprocess.run(
            [bash, "-n"], input=text.encode("utf-8"), shell=False,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
            check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        _raise("E_CONTROL_PARSE", f"bash -n 执行失败: {exc}")
    if proc.returncode != 0:
        detail = proc.stderr.decode("utf-8", errors="replace").strip()
        _raise("E_CONTROL_PARSE", f"bash -n 语法检查失败: {detail[:500]}")


def _validate_edit_dir(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value \
            or value.strip() != value:
        _raise("E_CONTROL_PARSE", f"{what}: 目录条目必须为非空字符串")
    if CONTROL_CHARS_RE.search(value) or not _EDIT_SAFE_DIR_RE.fullmatch(value):
        _raise("E_CONTROL_PARSE",
               f"{what}: 目录条目含非法字符: {value!r}")
    if value.startswith("-") or value.startswith("~"):
        _raise("E_CONTROL_PARSE", f"{what}: 目录条目不得以 -/~ 开头")
    if any(part in (".", "..") for part in value.split("/")):
        _raise("E_CONTROL_PARSE", f"{what}: 目录条目不得含 ./.. 部件")
    return value


def _parse_directories_array(text: str):
    """定位唯 directories=(...) 块并解析 entry raw/trivia。返回 (open, close, tokens, inner)。"""
    matches = list(_DIRECTIVES_RE.finditer(text))
    if not matches:
        _raise("E_CONTROL_PARSE", "未找到唯一的 directories=(...) 结构")
    if len(matches) > 1:
        _raise("E_CONTROL_PARSE",
               "存在多个 directories=(...) 赋值（未知结构，fail-closed）")
    match = matches[0]
    open_paren = text.index("(", match.start())
    # 扫描至匹配的 )，跟踪单/双引号与转义；拒绝嵌套子 shell/命令替换
    i = open_paren + 1
    n = len(text)
    quote: str | None = None
    while i < n:
        ch = text[i]
        if quote:
            if ch == "\\" and quote == '"':
                _raise("E_CONTROL_PARSE", "directories 条目禁止转义字符")
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch == "\\":
            _raise("E_CONTROL_PARSE", "directories 条目禁止反斜杠转义")
        if ch == "$" or ch == "`":
            _raise("E_CONTROL_PARSE",
                   "directories 条目禁止变量/命令替换")
        if ch == "(":
            _raise("E_CONTROL_PARSE",
                   "directories=(...) 内禁止嵌套 '(' / 子 shell")
        if ch == ")":
            close_paren = i
            break
        i += 1
    else:
        _raise("E_CONTROL_PARSE", "directories=(...) 括号未闭合")
    inner = text[open_paren + 1:close_paren]
    tokens: list[dict] = []
    seen_vals: set[str] = set()
    pos = 0
    length = len(inner)
    pending_trivia = ""
    while pos < length:
        ch = inner[pos]
        if ch in " \t\n":
            pending_trivia += ch
            pos += 1
            continue
        if ch == "#":
            end = inner.find("\n", pos)
            if end == -1:
                pending_trivia += inner[pos:]
                pos = length
            else:
                pending_trivia += inner[pos:end]
                pos = end
            continue
        if ch == "\\":
            _raise("E_CONTROL_PARSE", "directories 条目禁止反斜杠")
        start = pos
        if ch in ("'", '"'):
            q = ch
            pos += 1
            content_start = pos
            while pos < length and inner[pos] != q:
                c = inner[pos]
                if c == "$" or c == "`" or c == "\\":
                    _raise("E_CONTROL_PARSE",
                           "directories 条目禁止变量/命令替换/转义")
                if c == "\n":
                    _raise("E_CONTROL_PARSE", "引号内不得换行")
                pos += 1
            if pos >= length:
                _raise("E_CONTROL_PARSE", "directories 条目引号未闭合")
            value = inner[content_start:pos]
            pos += 1
            raw = inner[start:pos]
        else:
            while pos < length and inner[pos] not in " \t\n":
                if inner[pos] in "\"'$`\\;|&<>(){}[]*?!":
                    _raise("E_CONTROL_PARSE",
                           f"directories 条目含非法字符: {inner[pos]!r}")
                pos += 1
            raw = inner[start:pos]
            value = raw
        if not value:
            _raise("E_CONTROL_PARSE", "directories 含空条目")
        _validate_edit_dir(value, "directories")
        if value in seen_vals:
            _raise("E_CONTROL_PARSE", f"directories 条目重复: {value!r}")
        seen_vals.add(value)
        tokens.append({"value": value, "raw": raw, "trivia": pending_trivia})
        pending_trivia = ""
    tail = pending_trivia
    return open_paren, close_paren, tokens, inner, tail


def _format_dir_token(value: str, raw_old: str | None = None) -> str:
    if raw_old is not None and raw_old[:1] in ("'", '"'):
        return f"{raw_old[0]}{value}{raw_old[0]}"
    if not _EDIT_SAFE_DIR_RE.fullmatch(value):
        _raise("E_CONTROL_PARSE", f"目录条目含非法字符: {value!r}")
    return value


def parse_control_edit(local_text: str, edits: list[dict]) -> EditResult:
    """父 control 结构化编辑：add/remove/replace directories 条目 + bash -n。"""
    text = _check_directories_text(local_text)
    parsed = _parse_directories_array(text)
    open_paren, close_paren, tokens, inner, tail = parsed
    if isinstance(edits, Mapping) and "edits" in edits:
        edits = edits["edits"]
    if not isinstance(edits, (list, tuple)) or not edits:
        _raise("E_CONTROL_PARSE", "edits 必须为非空列表")
    current = [dict(tok) for tok in tokens]
    normalized_edits: list[dict] = []
    for raw_edit in edits:
        if not isinstance(raw_edit, Mapping):
            _raise("E_CONTROL_PARSE", "edit 条目必须为对象")
        edit = dict(raw_edit)
        action = edit.pop("op", None)
        if action is None:
            action = edit.pop("action", None)
        else:
            edit.pop("action", None)
        if action not in ("add", "remove", "replace"):
            _raise("E_CONTROL_PARSE", f"未知 edit 动作: {action!r}")
        if action == "add":
            if set(edit.keys()) != {"directory"}:
                _raise("E_CONTROL_PARSE",
                       "add edit 必须且只能含 directory")
            directory = _validate_edit_dir(edit["directory"], "add.directory")
            if any(tok["value"] == directory for tok in current):
                _raise("E_CONTROL_PARSE", f"add 目标已存在: {directory!r}")
            sep = "\n  " if ("\n" in inner and tail) else " "
            if current:
                sep = current[-1].get("_sep_hint", sep)
            new_tok = {"value": directory,
                       "raw": _format_dir_token(directory),
                       "trivia": sep, "_sep_hint": sep}
            # 记录真实分隔：取原 inner 中最后一条 token 前的 trivia
            if tokens:
                new_tok["trivia"] = tokens[-1]["trivia"] or sep
            current.append(new_tok)
            normalized_edits.append({"action": "add", "directory": directory})
        elif action == "remove":
            if set(edit.keys()) != {"directory"}:
                _raise("E_CONTROL_PARSE",
                       "remove edit 必须且只能含 directory")
            directory = _validate_edit_dir(edit["directory"], "remove.directory")
            idxs = [i for i, tok in enumerate(current)
                    if tok["value"] == directory]
            if len(idxs) != 1:
                _raise("E_CONTROL_PARSE",
                       f"remove 目标不存在或不唯一: {directory!r}")
            del current[idxs[0]]
            normalized_edits.append({"action": "remove",
                                     "directory": directory})
        else:
            new_keys = {"new_directory", "replacement", "new"}
            present = new_keys & set(edit.keys())
            if "directory" not in edit or len(present) != 1 \
                    or set(edit.keys()) - present - {"directory"}:
                _raise("E_CONTROL_PARSE",
                       "replace edit 必须含 directory + 单一新值"
                       "（new_directory/replacement/new）")
            directory = _validate_edit_dir(edit["directory"],
                                           "replace.directory")
            new_key = next(iter(present))
            new_dir = _validate_edit_dir(edit[new_key], "replace.new")
            if new_dir == directory:
                _raise("E_CONTROL_PARSE", "replace 新旧目录相同")
            if any(tok["value"] == new_dir for tok in current):
                _raise("E_CONTROL_PARSE", f"replace 新值已存在: {new_dir!r}")
            idxs = [i for i, tok in enumerate(current)
                    if tok["value"] == directory]
            if len(idxs) != 1:
                _raise("E_CONTROL_PARSE",
                       f"replace 目标不存在或不唯一: {directory!r}")
            current[idxs[0]]["value"] = new_dir
            current[idxs[0]]["raw"] = _format_dir_token(
                new_dir, current[idxs[0]]["raw"])
            normalized_edits.append({"action": "replace",
                                     "directory": directory,
                                     "new_directory": new_dir})
    new_inner = "".join(tok["trivia"] + tok["raw"] for tok in current) + tail
    new_text = text[:open_paren + 1] + new_inner + text[close_paren:]
    if new_text == text:
        _raise("E_CONTROL_PARSE", "edits 未产生任何变更")
    _check_bash_syntax(new_text)
    diff_text = "".join(difflib.unified_diff(
        text.splitlines(keepends=True), new_text.splitlines(keepends=True),
        fromfile="control.old", tofile="control.new"))
    if not diff_text:
        _raise("E_CONTROL_PARSE", "空 diff（无有效变更）")
    return EditResult(
        old_sha256=sha256_hex(text.encode("utf-8")),
        new_sha256=sha256_hex(new_text.encode("utf-8")),
        diff=diff_text, new_text=new_text,
        edits=tuple(normalized_edits),
    )


def _read_local_control_file(path_value: Any, root: str | Path) -> tuple[Path, str]:
    if not isinstance(path_value, str) or not path_value.strip():
        _raise("E_USAGE", "--local 必须为非空本地 control 文件路径")
    raw_path = Path(path_value)
    if not raw_path.is_absolute():
        raw_path = Path(root) / raw_path
    try:
        norm = _norm_abs_path(os.path.abspath(str(raw_path)), "local",
                              "E_PATH_ESCAPE")
    except GateError:
        raise
    reason = _protected_abs_reason(norm)
    if reason:
        _raise("E_PROTECTED_PATH",
               f"local control 文件命中受保护路径（{reason}）: {norm!r}")
    path = Path(norm)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        _raise("E_PRECONDITION", f"本地 control 文件不存在: {norm}")
    except OSError as exc:
        _raise("E_IO", f"本地 control 文件不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN",
               f"本地 control 文件不得为 symlink: {norm}")
    if not stat.S_ISREG(st.st_mode):
        _raise("E_FILE_SPECIAL", f"本地 control 文件不是普通文件: {norm}")
    if st.st_size > MAX_CONTROL_BYTES:
        _raise("E_CONTROL_PARSE", "本地 control 文件超过大小上限")
    try:
        data = path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"本地 control 文件读取失败: {exc}")
    if b"\x00" in data:
        _raise("E_CONTROL_PARSE", "本地 control 文件含 NUL")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        _raise("E_CONTROL_PARSE", f"本地 control 文件非 UTF-8: {exc}")
    if text.startswith("\ufeff"):
        _raise("E_CONTROL_PARSE", "本地 control 文件拒绝 UTF-8 BOM")
    return path, text


# ─────────────────────────────────────────────────────────────────────────────
# job 高风险计划 / queue evidence
# ─────────────────────────────────────────────────────────────────────────────


def _parse_queue_evidence_raw(raw: Any) -> Any:
    if isinstance(raw, Mapping):
        return dict(raw)
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            _raise("E_JOB_EVIDENCE_MISSING", f"queue evidence 非 UTF-8: {exc}")
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            _raise("E_JOB_EVIDENCE_MISSING", "queue evidence 为空")
        if len(raw.encode("utf-8")) > MAX_EVIDENCE_BYTES:
            _raise("E_LIMIT", "queue evidence 超过大小上限")
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            _raise("E_JOB_EVIDENCE_MISSING",
                   "queue evidence 必须为结构化 JSON（RW-07 只读输出摘要）")
    _raise("E_JOB_EVIDENCE_MISSING", "queue evidence 类型非法")


def normalize_queue_evidence(raw: Any, scheduler: str | None,
                             row: Any) -> dict[str, Any]:
    """校验 job op 必填的 RW-07 只读队列证据并返回规范化对象。"""
    doc = _parse_queue_evidence_raw(raw)
    if not isinstance(doc, Mapping):
        _raise("E_JOB_EVIDENCE_MISSING", "queue evidence 必须为 JSON 对象")
    keys = set(doc.keys())
    unknown = keys - set(QUEUE_EVIDENCE_KEYS)
    if unknown:
        _raise("E_TEMPLATE_INVALID",
               f"queue evidence 含未知字段: {sorted(unknown)}")
    missing = {"source", "scheduler", "collected_at", "command",
               "output"} - keys
    if missing:
        _raise("E_JOB_EVIDENCE_MISSING",
               f"queue evidence 缺必填字段: {sorted(missing)}")
    if doc.get("source") != "RW-07":
        _raise("E_JOB_EVIDENCE_MISSING",
               "queue evidence.source 必须为 'RW-07'（只读队列查询）")
    ev_scheduler = doc.get("scheduler")
    if ev_scheduler not in ("slurm", "pbs"):
        _raise("E_TEMPLATE_INVALID",
               f"queue evidence.scheduler 非法: {ev_scheduler!r}")
    if scheduler is not None and ev_scheduler != scheduler:
        _raise("E_TEMPLATE_INVALID",
               "queue evidence.scheduler 与计划 scheduler 不一致")
    _parse_iso(doc.get("collected_at"), "E_TEMPLATE_INVALID",
               "queue evidence.collected_at")
    command = doc.get("command")
    if isinstance(command, str):
        command = command.split()
    if not isinstance(command, (list, tuple)) or not command \
            or not all(isinstance(tok, str) and tok for tok in command):
        _raise("E_TEMPLATE_INVALID",
               "queue evidence.command 必须为非空 argv 数组")
    verdict = _classify_readonly_detail(list(command), row)
    if not verdict.readonly or verdict.rw_id != "RW-07":
        _raise("E_JOB_EVIDENCE_MISSING",
               f"queue evidence.command 必须为 RW-07 只读队列命令: "
               f"{verdict.reason}")
    for tok in command:
        if tok.startswith("-") and tok in ("-a", "--all", "-u"):
            if tok in ("-a", "--all"):
                _raise("E_TEMPLATE_INVALID",
                       "queue evidence 限用户队列，禁止 --all/-a")
    output = doc.get("output")
    if not isinstance(output, str) or not output.strip():
        _raise("E_JOB_EVIDENCE_MISSING", "queue evidence.output 不能为空")
    if "\x00" in output or CONTROL_CHARS_RE.search(
            output.replace("\n", "").replace("\t", "")):
        _raise("E_TEMPLATE_INVALID", "queue evidence.output 含控制字符")
    if len(output.encode("utf-8")) > MAX_JOB_EVIDENCE_OUTPUT:
        _raise("E_LIMIT", "queue evidence.output 超过大小上限")
    jobs = doc.get("jobs", [])
    if not isinstance(jobs, (list, tuple)):
        _raise("E_TEMPLATE_INVALID", "queue evidence.jobs 必须为列表")
    if len(jobs) > 1000:
        _raise("E_LIMIT", "queue evidence.jobs 数量超上限")
    norm_jobs: list = []
    for item in jobs:
        if isinstance(item, str) and item.strip():
            norm_jobs.append(item)
        elif isinstance(item, Mapping):
            norm_jobs.append(dict(item))
        else:
            _raise("E_TEMPLATE_INVALID",
                   "queue evidence.jobs 条目必须为字符串或对象")
    notes = doc.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 2000 \
            or CONTROL_CHARS_RE.search(notes.replace("\n", "")):
        _raise("E_TEMPLATE_INVALID", "queue evidence.notes 非法")
    return {
        "source": "RW-07",
        "scheduler": ev_scheduler,
        "collected_at": _iso(_parse_iso(doc["collected_at"],
                                        "E_TEMPLATE_INVALID",
                                        "queue evidence.collected_at")),
        "command": list(command),
        "output": output,
        "jobs": norm_jobs,
        "notes": notes,
    }


def _validate_job_resources(resources: Any, target_root: str) -> dict[str, Any]:
    if not isinstance(resources, Mapping):
        _raise("E_TEMPLATE_INVALID", "job resources 必须为对象")
    if tuple(sorted(resources.keys())) != tuple(sorted(JOB_RESOURCE_KEYS)):
        missing = sorted(set(JOB_RESOURCE_KEYS) - set(resources.keys()))
        unknown = sorted(set(resources.keys()) - set(JOB_RESOURCE_KEYS))
        _raise("E_TEMPLATE_INVALID",
               f"job resources 键集合非法（missing={missing}, "
               f"unknown={unknown}）")
    out: dict[str, Any] = {}
    for key, lo, hi in (("nodes", 1, 1000), ("ntasks", 1, 10000),
                        ("cpus_per_task", 1, 1024)):
        value = resources.get(key)
        if type(value) is not int or not (lo <= value <= hi):
            _raise("E_TEMPLATE_INVALID",
                   f"resources.{key} 必须为 {lo}..{hi} 的 int")
        out[key] = value
    mem = resources.get("mem")
    if not isinstance(mem, str) or not MEM_RE.fullmatch(mem):
        _raise("E_TEMPLATE_INVALID", f"resources.mem 非法: {mem!r}")
    out["mem"] = mem
    time_val = resources.get("time")
    if not isinstance(time_val, str) or not TIME_RE.fullmatch(time_val):
        _raise("E_TEMPLATE_INVALID", f"resources.time 非法: {time_val!r}")
    out["time"] = time_val
    for key in ("partition", "job_name"):
        value = resources.get(key)
        if not isinstance(value, str) or not SAFE_LABEL_RE.fullmatch(value):
            _raise("E_TEMPLATE_INVALID",
                   f"resources.{key} 非法: {value!r}")
        out[key] = value
    paths = [resources.get("output"), resources.get("error")]
    try:
        rels = validate_remote_paths(target_root, paths)
    except GateError as exc:
        _raise("E_TEMPLATE_INVALID",
               f"resources output/error 非法: {exc.detail}")
    out["output"] = rels[0]
    out["error"] = rels[1]
    return out


def _job_text_field(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value.strip() \
            or len(value) > 2000 or CONTROL_CHARS_RE.search(value):
        _raise("E_TEMPLATE_INVALID", f"job.{what} 必须为非空文本")
    return value


def validate_job_plan(plan: Mapping[str, Any]) -> dict[str, Any]:
    """校验 job 高风险字段/资源/queue evidence/单 job 约束；返回规范化 job。"""
    op = plan.get("op")
    if op not in JOB_OPS:
        if plan.get("job") is not None:
            _raise("E_TEMPLATE_INVALID", "非 job op 不得含 job 字段")
        return {}
    job = plan.get("job")
    if not isinstance(job, Mapping):
        _raise("E_JOB_EVIDENCE_MISSING", "job op 必须含完整 job 字段对象")
    payload = plan.get("payload")
    if not isinstance(payload, Mapping):
        _raise("E_PLAN_SCHEMA", "payload 必须为对象")
    target_root = plan.get("target_root")
    server = plan.get("server") or {}
    row = _as_row(server)
    scheduler = job.get("scheduler")
    if scheduler not in ("slurm", "pbs"):
        _raise("E_TEMPLATE_INVALID", f"job.scheduler 非法: {scheduler!r}")
    evidence = job.get("queue_evidence")
    if evidence is None:
        _raise("E_JOB_EVIDENCE_MISSING", "job op 必须提供 --queue-evidence")
    ev = normalize_queue_evidence(evidence, scheduler, row)
    if payload.get("queue_evidence") != ev:
        _raise("E_TEMPLATE_INVALID", "job.queue_evidence 与 payload 不一致")
    if payload.get("scheduler") != scheduler:
        _raise("E_TEMPLATE_INVALID", "job.scheduler 与 payload 不一致")
    if op == "job-submit":
        if tuple(sorted(job.keys())) != tuple(sorted(JOB_SUBMIT_KEYS)):
            _raise("E_PLAN_SCHEMA",
                   "job-submit job 字段/键集合非法（闭集高风险展示字段）")
        if payload.get("script") != job.get("script"):
            _raise("E_TEMPLATE_INVALID", "job.script 与 payload 不一致")
        if payload.get("job_class") != job.get("job_class"):
            _raise("E_TEMPLATE_INVALID", "job.job_class 与 payload 不一致")
        job_class = job.get("job_class")
        if job_class not in ("smoke", "production"):
            _raise("E_TEMPLATE_INVALID",
                   f"job_class 必须为 smoke|production: {job_class!r}")
        script = job.get("script")
        try:
            validate_remote_paths(target_root, [script])
        except GateError as exc:
            _raise("E_TEMPLATE_INVALID", f"job.script 非法: {exc.detail}")
        resources = _validate_job_resources(job.get("resources"), target_root)
        if payload.get("resources") != resources:
            _raise("E_TEMPLATE_INVALID",
                   "job.resources 与 payload.resources 不一致")
        inputs = job.get("inputs")
        outputs = job.get("outputs")
        if inputs != [script]:
            _raise("E_TEMPLATE_INVALID",
                   "job.inputs 必须精确为 [script]（单 job 输入）")
        if outputs != [resources["output"], resources["error"]]:
            _raise("E_TEMPLATE_INVALID",
                   "job.outputs 必须精确为 [output, error]")
        precondition = _job_text_field(job.get("precondition"),
                                       "precondition")
        risk = _job_text_field(job.get("risk"), "risk")
        recovery = _job_text_field(job.get("recovery"), "recovery")
        return {
            "scheduler": scheduler, "script": script,
            "job_class": job_class, "resources": resources,
            "queue_evidence": ev, "inputs": [script],
            "outputs": outputs, "precondition": precondition,
            "risk": risk, "recovery": recovery,
        }
    if op == "job-stop":
        if tuple(sorted(job.keys())) != tuple(sorted(JOB_STOP_KEYS)):
            _raise("E_PLAN_SCHEMA", "job-stop job 字段/键集合非法")
        pid = job.get("pid")
        if type(pid) is not int or not (STOP_PID_MIN <= pid <= STOP_PID_MAX):
            _raise("E_TEMPLATE_INVALID",
                   f"job-stop pid 必须为 {STOP_PID_MIN}..{STOP_PID_MAX} int: "
                   f"{pid!r}")
        if payload.get("pid") != pid:
            _raise("E_TEMPLATE_INVALID", "job.pid 与 payload 不一致")
        precondition = _job_text_field(job.get("precondition"),
                                       "precondition")
        risk = _job_text_field(job.get("risk"), "risk")
        recovery = _job_text_field(job.get("recovery"), "recovery")
        return {"scheduler": scheduler, "pid": pid,
                "queue_evidence": ev, "precondition": precondition,
                "risk": risk, "recovery": recovery}
    # job-cancel
    if tuple(sorted(job.keys())) != tuple(sorted(JOB_CANCEL_KEYS)):
        _raise("E_PLAN_SCHEMA", "job-cancel job 字段/键集合非法")
    job_id = job.get("job_id")
    if not isinstance(job_id, str) or not JOB_ID_RE.fullmatch(job_id) \
            or len(job_id) > 64:
        _raise("E_TEMPLATE_INVALID",
               f"job-cancel job_id 非法（单 job，仅正则允许字符）: {job_id!r}")
    if payload.get("job_id") != job_id:
        _raise("E_TEMPLATE_INVALID", "job.job_id 与 payload 不一致")
    precondition = _job_text_field(job.get("precondition"),
                                   "precondition")
    risk = _job_text_field(job.get("risk"), "risk")
    recovery = _job_text_field(job.get("recovery"), "recovery")
    return {"scheduler": scheduler, "job_id": job_id,
            "queue_evidence": ev, "precondition": precondition,
            "risk": risk, "recovery": recovery}


# ─────────────────────────────────────────────────────────────────────────────
# plan 校验（全字段闭集/schema/hash/expiry/op/row/template/limits/baseline）
# ─────────────────────────────────────────────────────────────────────────────


def _ledger_tail_hash(root: str | Path) -> str | None:
    path = Path(root) / "PhysGo" / "SERVER-ACTION.md"
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        _raise("E_IO", f"账本不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN", "SERVER-ACTION.md 不得为 symlink")
    if not stat.S_ISREG(st.st_mode):
        _raise("E_IO", "SERVER-ACTION.md 不是普通文件")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        _raise("E_LEDGER_INTEGRITY", f"账本读取/解码失败: {exc}")
    lines = text.split("\n")
    last: str | None = None
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if stripped.startswith("```"):
            lang = stripped[3:].strip()
            j = i + 1
            buf: list[str] = []
            while j < len(lines) and lines[j].strip() != "```":
                if lang == "json":
                    buf.append(lines[j])
                j += 1
            if j >= len(lines):
                _raise("E_LEDGER_INTEGRITY", "账本 json 围栏未闭合")
            if lang == "json" and len(buf) == 1 and buf[0].strip():
                last = buf[0]
            i = j + 1
            continue
        i += 1
    return sha256_hex(last.encode("utf-8")) if last is not None else None


def _commands_sha256(argv: list, pre: list, post: list) -> str:
    return sha256_hex(canonical_json({"argv": argv, "pre_argv": pre,
                                      "post_argv": post}))


def _read_prior_plan(root: str | Path, from_plan_id: str) -> tuple[dict, str]:
    if not isinstance(from_plan_id, str) or not PLAN_ID_RE.fullmatch(from_plan_id):
        _raise("E_TEMPLATE_INVALID", f"from-plan id 非法: {from_plan_id!r}")
    path = (Path(root) / "PhysGo" / "server-actions" / from_plan_id
            / "plan.json")
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        _raise("E_PRECONDITION", f"prior plan 不存在: {from_plan_id}")
    except OSError as exc:
        _raise("E_IO", f"prior plan 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode):
        _raise("E_SYMLINK_FORBIDDEN", "prior plan 不得为 symlink")
    if not stat.S_ISREG(st.st_mode):
        _raise("E_IO", "prior plan 不是普通文件")
    try:
        raw = path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"prior plan 读取失败: {exc}")
    if len(raw) > MAX_PLAN_BYTES:
        _raise("E_LIMIT", "prior plan 超过大小上限")
    try:
        prior = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        _raise("E_PLAN_SCHEMA", f"prior plan JSON 非法: {exc}")
    if not isinstance(prior, dict):
        _raise("E_PLAN_SCHEMA", "prior plan 必须为对象")
    if prior.get("schema") != SCHEMA or prior.get("schema_version") != 2:
        _raise("E_PLAN_SCHEMA", "prior plan schema/version 非法")
    if prior.get("plan_id") != from_plan_id:
        _raise("E_PLAN_SCHEMA", "prior plan_id 不匹配")
    if prior.get("plan_sha256") != plan_sha256(prior):
        _raise("E_PLAN_HASH", "prior plan plan_sha256 不匹配")
    if raw != canonical_json(prior):
        _raise("E_PLAN_STALE",
               "prior plan 必须为 canonical JSON 字节（已变化/重排）")
    psha = sha256_hex(raw)
    return prior, psha


def _load_prior_sidecar_manifest(root: Any, prior_id: str,
                                 name: str) -> dict[str, dict]:
    if root is None:
        return {}
    path = Path(root) / "PhysGo" / "server-actions" / prior_id / name
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return {}
    except OSError as exc:
        _raise("E_IO", f"prior 证据 {name} 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        _raise("E_PRECONDITION", f"prior 证据 {name} 必须为普通文件")
    if st.st_size > MAX_PLAN_BYTES:
        _raise("E_LIMIT", f"prior 证据 {name} 超大小上限")
    try:
        raw = path.read_bytes()
        doc = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        _raise("E_PRECONDITION", f"prior 证据 {name} JSON 非法: {exc}")
    if not isinstance(doc, list):
        _raise("E_PRECONDITION", f"prior 证据 {name} 必须为列表")
    out: dict[str, dict] = {}
    for entry in doc:
        if not isinstance(entry, Mapping):
            continue
        rel = entry.get("rel")
        if isinstance(rel, str):
            out[rel] = dict(entry)
    return out


def _restore_manifest_from_prior(prior: Mapping[str, Any],
                                 current_server: TopologyRow,
                                 target_root: str,
                                 files: list[str],
                                 root: Any = None) -> list[dict]:
    op = prior.get("op")
    if op not in OPS_SET:
        _raise("E_PRECONDITION", "prior plan op 非法")
    prior_server = prior.get("server") or {}
    if prior_server.get("code") != current_server.code \
            or prior_server.get("path") != current_server.path:
        _raise("E_PRECONDITION", "restore 仅支持同一 server/拓扑路径的 prior plan")
    if prior.get("target_root") != target_root:
        _raise("E_PRECONDITION", "restore 仅支持同一 target_root 的 prior manifest")
    prior_id = prior.get("plan_id")
    backup = prior.get("backup") or {}
    quarantine = prior.get("quarantine") or {}
    source_map: dict[str, dict] = {}
    if op == "delete-quarantine" and quarantine.get("required"):
        qroot = f"{current_server.path.rstrip('/')}/.physgo-quarantine/{prior_id}"
        if quarantine.get("root") != qroot:
            _raise("E_PRECONDITION", "prior quarantine root 非法")
        manifest = quarantine.get("manifest") or []
        if not isinstance(manifest, list):
            _raise("E_PRECONDITION", "prior quarantine manifest 非法")
        sidecar = _load_prior_sidecar_manifest(
            root, prior_id, "quarantine-manifest.json")
        for entry in manifest:
            if not isinstance(entry, Mapping):
                continue
            rel = entry.get("rel")
            sha = entry.get("sha256")
            nbytes = entry.get("bytes")
            qpath = entry.get("quarantine_path")
            if not isinstance(rel, str):
                continue
            side = sidecar.get(rel, {})
            if sha is None:
                sha = side.get("sha256")
            if nbytes is None:
                nbytes = side.get("bytes")
            if not isinstance(sha, str) or not HEX64_RE.fullmatch(sha):
                continue
            if type(nbytes) is not int or nbytes < 0:
                continue
            if qpath != _path_join(qroot, rel):
                continue
            source_map[rel] = {"rel": rel, "source_path": qpath,
                               "sha256": sha, "bytes": nbytes}
    elif backup.get("required"):
        broot = f"{current_server.path.rstrip('/')}/.physgo-backups/{prior_id}"
        if backup.get("root") != broot:
            _raise("E_PRECONDITION", "prior backup root 非法")
        manifest = backup.get("manifest") or []
        if not isinstance(manifest, list):
            _raise("E_PRECONDITION", "prior backup manifest 非法")
        sidecar = _load_prior_sidecar_manifest(
            root, prior_id, "backup-manifest.json")
        for entry in manifest:
            if not isinstance(entry, Mapping):
                continue
            rel = entry.get("rel")
            sha = entry.get("sha256")
            nbytes = entry.get("bytes")
            if not isinstance(rel, str):
                continue
            side = sidecar.get(rel, {})
            if sha is None:
                sha = side.get("sha256")
            if nbytes is None:
                nbytes = side.get("bytes")
            if not isinstance(rel, str) or not isinstance(sha, str) \
                    or not HEX64_RE.fullmatch(sha) \
                    or type(nbytes) is not int or nbytes < 0:
                continue
            source_map[rel] = {"rel": rel,
                               "source_path": _path_join(broot, rel),
                               "sha256": sha, "bytes": nbytes}
    else:
        _raise("E_PRECONDITION",
               "restore 仅支持 backup/quarantine manifest 的 prior plan")
    out: list[dict] = []
    for rel in files:
        if rel not in source_map:
            _raise("E_PRECONDITION",
                   f"restore 文件不在 prior manifest 中或缺少 sha256/bytes "
                   f"证据: {rel!r}（无 --existing-targets 证据时需先 run "
                   f"prior 生成结果 sidecar；否则 fail-closed）")
        out.append(dict(source_map[rel]))
    return out


def _validate_manifest_entries(manifest: Any, keys: tuple[str, ...],
                               what: str, code: str = "E_PLAN_SCHEMA") -> list:
    if not isinstance(manifest, list):
        _raise(code, f"{what} 必须为列表")
    out = []
    for entry in manifest:
        if not isinstance(entry, Mapping):
            _raise(code, f"{what} 条目必须为对象")
        if tuple(sorted(entry.keys())) != tuple(sorted(keys)):
            _raise(code, f"{what} 条目键集合非法")
        out.append(dict(entry))
    return out


def _validate_payload(plan: Mapping[str, Any], row: TopologyRow) -> None:
    op = plan["op"]
    payload = plan.get("payload")
    if not isinstance(payload, Mapping):
        _raise("E_PLAN_SCHEMA", "payload 必须为对象")
    expected_keys = PAYLOAD_KEYS[op]
    if tuple(sorted(payload.keys())) != tuple(sorted(expected_keys)):
        missing = sorted(set(expected_keys) - set(payload.keys()))
        unknown = sorted(set(payload.keys()) - set(expected_keys))
        _raise("E_PLAN_SCHEMA",
               f"{op} payload 键集合非法（missing={missing}, "
               f"unknown={unknown}）")
    if payload.get("mode") != op:
        _raise("E_PLAN_SCHEMA", "payload.mode 与 op 不一致")
    target_root = plan["target_root"]
    affected = plan["affected_paths"]
    if op in ("upload", "download", "control-edit", "delete-quarantine",
              "restore", "backup") and not affected:
        _raise("E_PLAN_SCHEMA", f"{op} affected_paths 不能为空")
    if op in ("upload", "download"):
        payload_root = payload.get("payload_root")
        if not isinstance(payload_root, str) or not payload_root:
            _raise("E_PLAN_SCHEMA",
                   f"{op} payload.payload_root 必须为非空字符串")
        manifest = payload.get("manifest")
        if not isinstance(manifest, list) or not manifest:
            _raise("E_PLAN_SCHEMA", f"{op} payload.manifest 必须非空")
        rels = []
        for entry in manifest:
            if not isinstance(entry, Mapping) \
                    or tuple(sorted(entry.keys())) != \
                    tuple(sorted(("rel", "sha256", "bytes"))):
                _raise("E_PLAN_SCHEMA", f"{op} manifest 条目键集合非法")
            rel = _validate_rel_path(entry["rel"], "manifest.rel",
                                     "E_PATH_ESCAPE")
            _check_rel_not_protected(rel, "manifest.rel")
            rels.append(rel)
            sha = entry.get("sha256")
            nbytes = entry.get("bytes")
            if sha is not None and (not isinstance(sha, str)
                                    or not HEX64_RE.fullmatch(sha)):
                _raise("E_PLAN_SCHEMA", "manifest sha256 非法")
            if nbytes is not None and (type(nbytes) is not int or nbytes < 0):
                _raise("E_PLAN_SCHEMA", "manifest bytes 非法")
        if rels != affected:
            _raise("E_PLAN_SCHEMA", f"{op} manifest 与 affected_paths 不一致")
        if op == "upload":
            if any(e["sha256"] is None or e["bytes"] is None
                   for e in manifest):
                _raise("E_PLAN_SCHEMA", "upload manifest 必须含 sha256/bytes")
        if op == "download":
            staging_root = payload.get("staging_root")
            if not isinstance(staging_root, str):
                _raise("E_PLAN_SCHEMA", "download staging_root 非法")
            norm_stage = _norm_abs_path(staging_root, "staging_root",
                                        "E_PATH_ESCAPE")
            expected_stage = f"{payload['payload_root'].rstrip('/')}/" \
                             f".physgo-tmp/{plan['plan_id']}"
            if norm_stage != expected_stage:
                _raise("E_PLAN_SCHEMA", "download staging_root 非法")
    elif op == "remote-modify":
        action = payload.get("action")
        if action not in ("cp", "mv", "chmod", "ln"):
            _raise("E_TEMPLATE_INVALID", f"remote-modify action 非法: "
                   f"{action!r}")
        src = payload.get("src")
        dst = payload.get("dst")
        file_mode = payload.get("file_mode")
        if action == "chmod":
            if dst is not None or file_mode is None:
                _raise("E_TEMPLATE_INVALID",
                       "chmod 需 src + file_mode，且 dst 为 null")
            if not isinstance(file_mode, str) or not MODE_RE.fullmatch(file_mode):
                _raise("E_TEMPLATE_INVALID", "chmod file_mode 非法")
            rels = validate_remote_paths(target_root, [src])
            if affected != rels:
                _raise("E_PLAN_SCHEMA",
                       "chmod affected_paths 必须为 [src]")
        else:
            if file_mode is not None:
                _raise("E_TEMPLATE_INVALID",
                       f"{action} 不得带 file_mode")
            if src == dst:
                _raise("E_TEMPLATE_INVALID", "src/dst 不得相同")
            rels = validate_remote_paths(target_root, [src, dst])
            if affected != rels:
                _raise("E_PLAN_SCHEMA",
                       "remote-modify affected_paths 必须为 [src, dst]")
        if not isinstance(payload.get("precondition"), str) \
                or not payload["precondition"]:
            _raise("E_PLAN_SCHEMA", "precondition 非法")
    elif op == "control-edit":
        remote = payload.get("remote")
        rels = validate_remote_paths(target_root, [remote])
        if affected != rels:
            _raise("E_PLAN_SCHEMA",
                   "control-edit affected_paths 必须为 [remote]")
        if not isinstance(payload.get("control_affects_computation"), bool):
            _raise("E_PLAN_SCHEMA",
                   "control_affects_computation 必须为 bool")
        old_sha = payload.get("old_sha256")
        new_sha = payload.get("new_sha256")
        if not isinstance(old_sha, str) or not HEX64_RE.fullmatch(old_sha):
            _raise("E_PLAN_SCHEMA", "control-edit old_sha256 非法")
        if not isinstance(new_sha, str) or not HEX64_RE.fullmatch(new_sha):
            _raise("E_PLAN_SCHEMA", "control-edit new_sha256 非法")
        new_text = payload.get("new_text")
        if not isinstance(new_text, str) or not new_text:
            _raise("E_PLAN_SCHEMA", "control-edit new_text 非法")
        if sha256_hex(new_text.encode("utf-8")) != new_sha:
            _raise("E_PLAN_HASH", "control-edit new_text 与新内容 hash 不符")
        if not isinstance(payload.get("diff"), str) or not payload["diff"]:
            _raise("E_PLAN_SCHEMA", "control-edit diff 不能为空")
        staged = payload.get("staged_path")
        if not isinstance(staged, str):
            _raise("E_PLAN_SCHEMA", "control-edit staged_path 非法")
        norm_staged = _norm_abs_path(staged, "staged_path", "E_PATH_ESCAPE")
        expected_tail = f"/PhysGo/.physgo-tmp/server-plan/{plan['plan_id']}/control.new"
        if not norm_staged.endswith(expected_tail):
            _raise("E_PLAN_SCHEMA", "control-edit staged_path 非法")
        if not isinstance(payload.get("edits"), list) or not payload["edits"]:
            _raise("E_PLAN_SCHEMA", "control-edit edits 非空列表")
    elif op == "delete-quarantine":
        files = payload.get("files")
        rels = validate_remote_paths(target_root, files)
        if affected != rels:
            _raise("E_PLAN_SCHEMA",
                   "delete-quarantine affected_paths 必须等于 files")
        if payload.get("precondition") != "all_exist":
            _raise("E_PLAN_SCHEMA", "delete-quarantine precondition 非法")
    elif op == "backup":
        files = payload.get("files")
        rels = validate_remote_paths(target_root, files)
        if affected != rels:
            _raise("E_PLAN_SCHEMA", "backup affected_paths 必须等于 files")
        if payload.get("precondition") != "all_exist":
            _raise("E_PLAN_SCHEMA", "backup precondition 非法")
    elif op == "restore":
        files = payload.get("files")
        rels = validate_remote_paths(target_root, files)
        if affected != rels:
            _raise("E_PLAN_SCHEMA", "restore affected_paths 必须等于 files")
        manifest = payload.get("manifest")
        _validate_manifest_entries(manifest, RESTORE_ENTRY_KEYS,
                                   "restore payload.manifest")
        if [e["rel"] for e in manifest] != rels:
            _raise("E_PLAN_SCHEMA",
                   "restore payload.manifest rels 必须等于 files")
        for entry in manifest:
            if not isinstance(entry.get("sha256"), str) \
                    or not HEX64_RE.fullmatch(entry["sha256"]):
                _raise("E_PRECONDITION",
                       f"restore manifest sha256 非法: {entry['rel']!r}")
            if type(entry.get("bytes")) is not int or entry["bytes"] < 0:
                _raise("E_PRECONDITION",
                       f"restore manifest bytes 非法: {entry['rel']!r}")
            src = entry.get("source_path")
            norm_src = _norm_abs_path(src, "restore.source_path",
                                      "E_PRECONDITION")
            if not _under_or_equal(norm_src, row.path):
                _raise("E_PRECONDITION", "restore source_path 越出 server.path")
        if not isinstance(payload.get("precondition"), str) \
                or not payload["precondition"]:
            _raise("E_PLAN_SCHEMA", "restore precondition 非法")
        if not isinstance(payload.get("prior_plan_sha256"), str) \
                or not HEX64_RE.fullmatch(payload["prior_plan_sha256"]):
            _raise("E_PLAN_SCHEMA", "restore prior_plan_sha256 非法")
    elif op == "job-submit":
        scheduler = payload.get("scheduler")
        if scheduler not in ("slurm", "pbs"):
            _raise("E_TEMPLATE_INVALID", "job-submit scheduler 非法")
        script = payload.get("script")
        validate_remote_paths(target_root, [script])
        resources = _validate_job_resources(payload.get("resources"),
                                            target_root)
        rels = [script, resources["output"], resources["error"]]
        # affected_paths 唯一且与脚本/输出一致（保留顺序）
        uniq = []
        for rel in rels:
            if rel not in uniq:
                uniq.append(rel)
        if affected != uniq:
            _raise("E_PLAN_SCHEMA",
                   "job-submit affected_paths 必须为 script/output/error 去重")
        if payload.get("job_class") not in ("smoke", "production"):
            _raise("E_TEMPLATE_INVALID", "job_class 非法")
        normalize_queue_evidence(payload.get("queue_evidence"), scheduler, row)
    elif op == "job-stop":
        scheduler = payload.get("scheduler")
        if scheduler not in ("slurm", "pbs"):
            _raise("E_TEMPLATE_INVALID", "job-stop scheduler 非法")
        pid = payload.get("pid")
        if type(pid) is not int or not (STOP_PID_MIN <= pid <= STOP_PID_MAX):
            _raise("E_TEMPLATE_INVALID", "job-stop pid 非法")
        if affected != []:
            _raise("E_PLAN_SCHEMA", "job-stop affected_paths 必须为空")
        normalize_queue_evidence(payload.get("queue_evidence"), scheduler, row)
    elif op == "job-cancel":
        scheduler = payload.get("scheduler")
        if scheduler not in ("slurm", "pbs"):
            _raise("E_TEMPLATE_INVALID", "job-cancel scheduler 非法")
        job_id = payload.get("job_id")
        if not isinstance(job_id, str) or len(job_id) > 64 \
                or not JOB_ID_RE.fullmatch(job_id):
            _raise("E_TEMPLATE_INVALID", "job-cancel job_id 非法")
        if affected != []:
            _raise("E_PLAN_SCHEMA", "job-cancel affected_paths 必须为空")
        normalize_queue_evidence(payload.get("queue_evidence"), scheduler, row)


def validate_plan(plan: Mapping[str, Any], root: str | Path,
                  now: Any = None, *, ledger_tail_validator=None) -> None:
    """校验 plan 全字段/哈希/过期/拓扑/模板/limits/基线；失败 fail-closed。"""
    if not isinstance(plan, Mapping):
        _raise("E_PLAN_SCHEMA", "plan 必须为 JSON 对象")
    if tuple(sorted(plan.keys())) != tuple(sorted(PLAN_CLOSED_KEYS)):
        missing = sorted(set(PLAN_CLOSED_KEYS) - set(plan.keys()))
        unknown = sorted(set(plan.keys()) - set(PLAN_CLOSED_KEYS))
        _raise("E_PLAN_SCHEMA",
               f"plan 键集合非法（missing={missing}, unknown={unknown}）")
    if plan.get("schema") != SCHEMA:
        _raise("E_PLAN_SCHEMA", f"schema 必须为 {SCHEMA!r}")
    if type(plan.get("schema_version")) is not int \
            or plan.get("schema_version") != SCHEMA_VERSION:
        _raise("E_PLAN_SCHEMA", "schema_version 必须为 int 2")
    plan_id = plan.get("plan_id")
    if not isinstance(plan_id, str) or not PLAN_ID_RE.fullmatch(plan_id):
        _raise("E_PLAN_SCHEMA", f"plan_id 非法: {plan_id!r}")
    digest = plan.get("plan_sha256")
    if not isinstance(digest, str) or not HEX64_RE.fullmatch(digest):
        _raise("E_PLAN_HASH", "plan_sha256 非法")
    try:
        recomputed = plan_sha256(plan)
    except GateError as exc:
        _raise("E_PLAN_SCHEMA", exc.detail)
    if recomputed != digest:
        _raise("E_PLAN_HASH", "plan_sha256 与 plan 内容不匹配")
    now_dt = _now_dt(now)
    created = _parse_iso(plan.get("created_at"), "E_PLAN_SCHEMA",
                         "created_at")
    expires = _parse_iso(plan.get("expires_at"), "E_PLAN_SCHEMA",
                         "expires_at")
    if created > now_dt + timedelta(seconds=MAX_ACCESS_SKEW_SEC):
        _raise("E_PLAN_EXPIRED", "created_at 晚于 now+300s")
    if expires <= created:
        _raise("E_PLAN_SCHEMA", "expires_at 必须晚于 created_at")
    expiry_class = plan.get("expiry_class")
    if expiry_class not in ("normal", "high_risk"):
        _raise("E_PLAN_SCHEMA", f"expiry_class 非法: {expiry_class!r}")
    window = EXPIRY_HIGH_RISK_SEC if expiry_class == "high_risk" \
        else EXPIRY_NORMAL_SEC
    if (expires - created).total_seconds() > window:
        _raise("E_PLAN_SCHEMA",
               f"expires_at 超出 expiry_class={expiry_class} 窗口")
    if (expires - created).total_seconds() > EXPIRY_MAX_SEC:
        _raise("E_PLAN_SCHEMA", "expires_at 超过最大 72h 窗口")
    if now_dt >= expires:
        _raise("E_PLAN_EXPIRED", "plan 已过期")
    op = plan.get("op")
    if op not in OPS_SET:
        _raise("E_USAGE", f"未知 op: {op!r}")
    risk = plan.get("risk_level")
    expected_risk = "high" if op in HIGH_RISK_OPS else "normal"
    if op == "control-edit":
        payload_hint = plan.get("payload") if isinstance(plan.get("payload"),
                                                         Mapping) else {}
        if payload_hint.get("control_affects_computation") is True:
            expected_risk = "high"
    if risk != expected_risk:
        _raise("E_PLAN_SCHEMA",
               f"risk_level 非法: {risk!r}（期望 {expected_risk!r}）")
    if (risk == "high") != (expiry_class == "high_risk"):
        _raise("E_PLAN_SCHEMA", "risk_level 与 expiry_class 不匹配")
    limits = plan.get("limits")
    if not isinstance(limits, Mapping) or tuple(sorted(limits.keys())) != \
            tuple(sorted(LIMIT_KEYS)):
        _raise("E_PLAN_SCHEMA", "limits 键集合非法")
    server_obj = plan.get("server")
    if not isinstance(server_obj, Mapping) \
            or tuple(sorted(server_obj.keys())) != \
            tuple(sorted(SERVER_OBJ_KEYS)):
        _raise("E_PLAN_SCHEMA", "server 字段/键集合非法")
    code = server_obj.get("code")
    if not isinstance(code, str) or not code:
        _raise("E_SERVER_UNKNOWN", "server.code 非法")
    expected_hash = server_obj.get("alias_row_hash")
    if not isinstance(expected_hash, str) or not HEX64_RE.fullmatch(expected_hash):
        _raise("E_ALIAS_ROW_HASH", "server.alias_row_hash 非法")
    row = validate_server_row(root, code, expected_row_hash=expected_hash)
    if list(server_obj.get("row_cells") or []) != list(row.row_cells):
        _raise("E_ALIAS_ROW_HASH", "server.row_cells 与当前拓扑不一致")
    if server_obj.get("alias") != row.alias \
            or server_obj.get("host") != row.host \
            or server_obj.get("path") != row.path:
        _raise("E_ALIAS_ROW_HASH", "server 语义字段与当前拓扑不一致")
    target_root = plan.get("target_root")
    if not isinstance(target_root, str):
        _raise("E_TARGET_ROOT", "target_root 必须为字符串")
    try:
        norm_target = validate_target_root(
            row, target_root, op,
            other_server_paths=_other_server_paths(root, row.code))
    except GateError:
        raise
    if norm_target != target_root:
        _raise("E_TARGET_ROOT", "target_root 非规范化路径")
    affected = plan.get("affected_paths")
    if not isinstance(affected, list) or not all(
            isinstance(item, str) for item in affected):
        _raise("E_PLAN_SCHEMA", "affected_paths 必须为字符串列表")
    if affected:
        rels = validate_remote_paths(target_root, affected)
        if rels != affected:
            _raise("E_PATH_ESCAPE", "affected_paths 未规范化")
    overwrite = plan.get("overwrite")
    if type(overwrite) is not bool:
        _raise("E_PLAN_SCHEMA", "overwrite 必须为 bool")
    for name, keys in (("backup", BACKUP_KEYS),
                       ("quarantine", QUARANTINE_KEYS),
                       ("restore", RESTORE_KEYS)):
        block = plan.get(name)
        if not isinstance(block, Mapping) \
                or tuple(sorted(block.keys())) != tuple(sorted(keys)):
            _raise("E_PLAN_SCHEMA", f"{name} 字段/键集合非法")
    job = plan.get("job")
    if op in JOB_OPS:
        if not isinstance(job, Mapping):
            _raise("E_JOB_EVIDENCE_MISSING", "job op 必须含 job 字段")
    elif job is not None:
        _raise("E_TEMPLATE_INVALID", "非 job op 不得含 job 字段")
    diff = plan.get("diff")
    if diff is not None:
        if not isinstance(diff, Mapping) or tuple(sorted(diff.keys())) != \
                tuple(sorted(DIFF_KEYS)):
            _raise("E_PLAN_SCHEMA", "diff 字段/键集合非法")
    if op == "control-edit" and diff is None:
        _raise("E_PLAN_SCHEMA", "control-edit 必须含 diff")
    if op != "control-edit" and diff is not None:
        _raise("E_PLAN_SCHEMA", "非 control-edit 不得含 diff")
    summary = plan.get("summary")
    if not isinstance(summary, str) or not summary.strip() \
            or len(summary) > 2000 or CONTROL_CHARS_RE.search(
                summary.replace("\n", "")):
        _raise("E_PLAN_SCHEMA", "summary 非法")
    warnings = plan.get("warnings")
    if not isinstance(warnings, list) or not all(
            isinstance(w, str) and w.strip() for w in warnings):
        _raise("E_PLAN_SCHEMA", "warnings 必须为字符串列表")
    if not any("procedural" in w for w in warnings):
        _raise("E_PLAN_SCHEMA", "warnings 必须含 procedural 边界说明")
    # 引导额外字段校验
    _validate_plan_blocks(plan, row, root, now_dt)
    # F1：重验本地 payload_root 保护/真实路径/symlink/containment 与
    # 当前本地 manifest；download 同时返回当前本地存在性供覆盖/备份复核。
    local_info = _validate_local_payload_runtime(plan)
    # 模板/limits/overwrite/job
    validate_argv_template(plan)
    validate_limits(plan)
    validate_overwrite_plan(plan, row, local_info)
    if op in JOB_OPS:
        validate_job_plan(plan)
    _validate_baseline(plan, row, root,
                       ledger_tail_validator=ledger_tail_validator)


def _validate_plan_blocks(plan: Mapping[str, Any], row: TopologyRow,
                          root: str | Path, now: datetime) -> None:
    op = plan["op"]
    payload = plan["payload"]
    # op 专属前先做 payload
    _validate_payload_with_root(plan, row, root, now)
    backup = plan["backup"]
    quarantine = plan["quarantine"]
    restore = plan["restore"]
    affected = plan["affected_paths"]
    overwrite = plan["overwrite"]
    # backup block
    if backup.get("required"):
        if not isinstance(backup.get("root"), str) or not backup["root"]:
            _raise("E_PLAN_SCHEMA", "backup.root 非空字符串必填")
        manifest = _validate_backup_manifest(
            backup.get("manifest"), what="backup",
            allow_null=not (op == "download" and overwrite))
        expected_root = _expected_backup_root(plan, row)
        if backup.get("root") != expected_root:
            _raise("E_PLAN_SCHEMA",
                   f"backup.root 必须为 {expected_root!r}")
        # 覆盖具体 op 的要求
        if op == "backup":
            if [e["rel"] for e in manifest] != affected:
                _raise("E_PLAN_SCHEMA",
                       "backup.manifest rels 必须等于 affected_paths")
        elif op == "control-edit":
            if [e["rel"] for e in manifest] != [payload["remote"]]:
                _raise("E_PLAN_SCHEMA",
                       "control-edit backup manifest 必须精确覆盖 remote")
        elif op == "remote-modify":
            action = payload["action"]
            needed = set()
            if action in ("chmod", "mv"):
                needed.add(payload["src"])
            if action == "ln":
                needed.add(payload["src"])
            if action == "mv" and overwrite:
                needed.add(payload["dst"])
            if action == "cp" and overwrite:
                needed.add(payload["dst"])
            if action == "ln" and overwrite:
                needed.add(payload["dst"])
            mrels = {e["rel"] for e in manifest}
            if not needed.issubset(mrels):
                _raise("E_OVERWRITE_BACKUP_REQUIRED",
                       "remote-modify 备份 manifest 未覆盖必需路径")
        elif op in ("upload", "restore") and overwrite:
            targets = set(affected)
            if not targets.issubset({e["rel"] for e in manifest}):
                _raise("E_OVERWRITE_BACKUP_REQUIRED",
                       "备份 manifest 未覆盖全部 overwrite 目标")
        elif op == "download" and overwrite:
            targets = set(affected)
            if not targets.issubset({e["rel"] for e in manifest}):
                _raise("E_OVERWRITE_BACKUP_REQUIRED",
                       "本地备份 manifest 未覆盖全部 overwrite 目标")
        elif op in ("delete-quarantine", "job-submit", "job-stop",
                    "job-cancel"):
            _raise("E_PLAN_SCHEMA", f"{op} 不应有 backup.required")
        if op not in ("upload", "download", "restore", "remote-modify",
                      "control-edit", "backup"):
            _raise("E_PLAN_SCHEMA", f"{op} 不应有 backup.required")
    else:
        if backup.get("root") is not None or backup.get("manifest") not in ([], None):
            _raise("E_PLAN_SCHEMA", "backup.required=false 时 root/manifest 必须为空")
        if op == "backup":
            _raise("E_OVERWRITE_BACKUP_REQUIRED", "backup op 必须 backup.required=true")
        if op == "control-edit":
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   "control-edit 必须先备份原 control 文件")
        if op == "remote-modify" and payload["action"] in ("chmod", "mv"):
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   "remote-modify chmod/mv 必须先备份原文件")
        if op in ("upload", "download", "restore") and overwrite:
            _raise("E_OVERWRITE_BACKUP_REQUIRED",
                   "overwrite=true 必须有备份计划")
    # quarantine block
    if quarantine.get("required"):
        if op != "delete-quarantine":
            _raise("E_PLAN_SCHEMA", f"{op} 不应有 quarantine.required")
        expected_qroot = _expected_quarantine_root(plan, row)
        if quarantine.get("root") != expected_qroot:
            _raise("E_PLAN_SCHEMA",
                   f"quarantine.root 必须为 {expected_qroot!r}")
        manifest = _validate_manifest_entries(
            quarantine.get("manifest"), QUARANTINE_ENTRY_KEYS,
            "quarantine.manifest")
        files = payload["files"]
        if [e["rel"] for e in manifest] != files:
            _raise("E_PLAN_SCHEMA",
                   "quarantine.manifest rels 必须等于 payload.files")
        for entry in manifest:
            rel = entry["rel"]
            if entry.get("original_path") != _remote_target(
                    plan["target_root"], rel):
                _raise("E_PLAN_SCHEMA",
                       f"quarantine.manifest original_path 非法: {rel!r}")
            if entry.get("quarantine_path") != _path_join(expected_qroot, rel):
                _raise("E_PLAN_SCHEMA",
                       f"quarantine.manifest quarantine_path 非法: {rel!r}")
            if entry.get("plan_id") != plan["plan_id"]:
                _raise("E_PLAN_SCHEMA", "quarantine.manifest plan_id 不一致")
            sha = entry.get("sha256")
            nbytes = entry.get("bytes")
            if sha is not None and (not isinstance(sha, str)
                                    or not HEX64_RE.fullmatch(sha)):
                _raise("E_PLAN_SCHEMA", "quarantine manifest sha256 非法")
            if nbytes is not None and (type(nbytes) is not int or nbytes < 0):
                _raise("E_PLAN_SCHEMA", "quarantine manifest bytes 非法")
            if not isinstance(entry.get("restore_command"), str) \
                    or "restore" not in entry["restore_command"]:
                _raise("E_PLAN_SCHEMA",
                       "quarantine manifest restore_command 非法")
    else:
        if quarantine.get("root") is not None \
                or quarantine.get("manifest") not in ([], None):
            _raise("E_PLAN_SCHEMA",
                   "quarantine.required=false 时 root/manifest 必须为空")
        if op == "delete-quarantine":
            _raise("E_PLAN_SCHEMA",
                   "delete-quarantine 必须 quarantine.required=true")
    # restore block
    if restore.get("required"):
        if op != "restore":
            _raise("E_PLAN_SCHEMA", f"{op} 不应有 restore.required")
        if restore.get("from_plan_id") != payload["from_plan_id"]:
            _raise("E_PLAN_SCHEMA", "restore.from_plan_id 与 payload 不一致")
        if restore.get("files") != payload["files"]:
            _raise("E_PLAN_SCHEMA", "restore.files 与 payload 不一致")
        rmanifest = _validate_manifest_entries(
            restore.get("manifest"), RESTORE_ENTRY_KEYS,
            "restore.manifest")
        if rmanifest != payload["manifest"]:
            _raise("E_PLAN_SCHEMA",
                   "restore.manifest 与 payload.manifest 不一致")
    else:
        if restore.get("from_plan_id") is not None \
                or restore.get("files") not in ([], None) \
                or restore.get("manifest") not in ([], None):
            _raise("E_PLAN_SCHEMA",
                   "restore.required=false 时字段必须为空")
        if op == "restore":
            _raise("E_PLAN_SCHEMA", "restore op 必须 restore.required=true")


def _validate_local_payload_runtime(plan: Mapping[str, Any]):
    """F1：validate_plan 复核本地 payload 根/真实路径/文件与覆盖前置。"""
    op = plan["op"]
    if op not in ("upload", "download"):
        return None
    payload = plan["payload"]
    payload_root = payload.get("payload_root")
    if not isinstance(payload_root, str) or not payload_root:
        _raise("E_PLAN_SCHEMA",
               f"{op} payload.payload_root 必须为非空字符串")
    manifest = payload.get("manifest")
    if not isinstance(manifest, list) or not manifest:
        _raise("E_PLAN_SCHEMA", f"{op} manifest 必须为非空列表")
    files: list[str] = []
    for entry in manifest:
        if not isinstance(entry, Mapping):
            _raise("E_PLAN_SCHEMA", f"{op} manifest 条目必须为对象")
        rel = entry.get("rel")
        if not isinstance(rel, str):
            _raise("E_PLAN_SCHEMA", f"{op} manifest rel 非法")
        files.append(rel)
    mode = "upload" if op == "upload" else "download"
    computed = validate_local_payload(payload_root, files, mode=mode)
    if computed != manifest:
        _raise("E_PLAN_STALE",
               f"{op} 本地 payload 文件/manifest 与计划不一致（baseline stale）")
    if op == "download":
        existing = {
            e["rel"]: {"sha256": e["sha256"], "bytes": e["bytes"]}
            for e in computed if e.get("sha256") is not None
        }
        return {"existing": existing}
    return None


def _validate_payload_with_root(plan: Mapping[str, Any], row: TopologyRow,
                                root: str | Path, now: datetime) -> None:
    # _validate_payload 主体；restore 额外重新读取 prior plan
    _validate_payload_impl(plan, row, root, now)


def _validate_payload_impl(plan: Mapping[str, Any], row: TopologyRow,
                           root: str | Path, now: datetime) -> None:
    # 先做常规 payload 字段校验
    op = plan["op"]
    if op == "restore":
        payload = plan["payload"]
        expected_keys = PAYLOAD_KEYS[op]
        if tuple(sorted(payload.keys())) != tuple(sorted(expected_keys)):
            missing = sorted(set(expected_keys) - set(payload.keys()))
            unknown = sorted(set(payload.keys()) - set(expected_keys))
            _raise("E_PLAN_SCHEMA",
                   f"restore payload 键集合非法（missing={missing}, "
                   f"unknown={unknown}）")
        prior, psha = _read_prior_plan(root, payload["from_plan_id"])
        if psha != payload["prior_plan_sha256"]:
            _raise("E_PLAN_STALE", "prior plan 已变化（restore 计划 stale）")
        files = validate_remote_paths(plan["target_root"], payload["files"])
        if plan["affected_paths"] != files:
            _raise("E_PLAN_SCHEMA",
                   "restore affected_paths 必须等于 files")
        expected_manifest = _restore_manifest_from_prior(
            prior, row, plan["target_root"], files, root=root)
        if payload["manifest"] != expected_manifest:
            _raise("E_PLAN_STALE",
                   "restore manifest 与 prior plan 当前 manifest 不一致")
        if payload["mode"] != "restore":
            _raise("E_PLAN_SCHEMA", "payload.mode 与 op 不一致")
    # 其余 op 使用 _validate_payload
    if op != "restore":
        _validate_payload(plan, row)
    else:
        # restore 跳过 _validate_payload 中的 root 占位分支，仅校验结构
        _validate_payload_restore_tail(plan, row)


def _validate_payload_restore_tail(plan: Mapping[str, Any],
                                   row: TopologyRow) -> None:
    payload = plan["payload"]
    files = plan["payload"]["files"]
    manifest = payload.get("manifest")
    if [e["rel"] for e in manifest] != files:
        _raise("E_PLAN_SCHEMA",
               "restore payload.manifest rels 必须等于 files")
    for entry in manifest:
        if not isinstance(entry.get("sha256"), str) \
                or not HEX64_RE.fullmatch(entry["sha256"]):
            _raise("E_PRECONDITION",
                   f"restore manifest sha256 非法: {entry['rel']!r}")
        if type(entry.get("bytes")) is not int or entry["bytes"] < 0:
            _raise("E_PRECONDITION",
                   f"restore manifest bytes 非法: {entry['rel']!r}")
        norm_src = _norm_abs_path(entry.get("source_path"),
                                  "restore.source_path", "E_PRECONDITION")
        if not _under_or_equal(norm_src, row.path):
            _raise("E_PRECONDITION", "restore source_path 越出 server.path")
    if not isinstance(payload.get("precondition"), str) \
            or not payload["precondition"]:
        _raise("E_PLAN_SCHEMA", "restore precondition 非法")
    if not isinstance(payload.get("prior_plan_sha256"), str) \
            or not HEX64_RE.fullmatch(payload["prior_plan_sha256"]):
        _raise("E_PLAN_SCHEMA", "restore prior_plan_sha256 非法")


def _validate_baseline(plan: Mapping[str, Any], row: TopologyRow,
                       root: str | Path, *,
                       ledger_tail_validator=None) -> None:
    op = plan["op"]
    payload = plan["payload"]
    baseline = plan.get("baseline")
    if not isinstance(baseline, Mapping) \
            or tuple(sorted(baseline.keys())) != tuple(sorted(BASELINE_KEYS)):
        _raise("E_PLAN_SCHEMA", "baseline 字段/键集合非法")
    _text, data = _read_servers_md(root)
    if baseline.get("servers_md_sha256") != sha256_hex(data):
        _raise("E_PLAN_STALE", "SERVERS.md 已变化（baseline stale）")
    if baseline.get("topology_row_hash") != row.alias_row_hash:
        _raise("E_PLAN_STALE", "拓扑行 hash 已变化（baseline stale）")
    try:
        argv_sha = sha256_hex(canonical_json(plan["argv"]))
        cmds_sha = _commands_sha256(plan["argv"], plan["pre_argv"],
                                    plan["post_argv"])
    except GateError as exc:
        _raise("E_PLAN_SCHEMA", exc.detail)
    if baseline.get("argv_sha256") != argv_sha:
        _raise("E_PLAN_STALE", "baseline.argv_sha256 与 argv 不一致")
    if baseline.get("commands_sha256") != cmds_sha:
        _raise("E_PLAN_STALE", "baseline.commands_sha256 与命令不一致")
    pfiles = baseline.get("payload_files")
    if not isinstance(pfiles, list):
        _raise("E_PLAN_SCHEMA", "baseline.payload_files 必须为列表")
    for entry in pfiles:
        if not isinstance(entry, Mapping) \
                or tuple(sorted(entry.keys())) != \
                tuple(sorted(("rel", "sha256", "bytes"))):
            _raise("E_PLAN_SCHEMA",
                   "baseline.payload_files 条目键集合非法")
        if not isinstance(entry.get("rel"), str) \
                or not isinstance(entry.get("sha256"), str) \
                or not HEX64_RE.fullmatch(entry["sha256"]) \
                or type(entry.get("bytes")) is not int:
            _raise("E_PLAN_SCHEMA",
                   "baseline.payload_files 条目值非法")
    # 本地基线复核
    if op == "upload":
        payload_root = payload["payload_root"]
        manifest = payload["manifest"]
        if pfiles != manifest:
            _raise("E_MANIFEST_MISMATCH",
                   "baseline.payload_files 与 upload manifest 不一致")
        for entry in manifest:
            path = Path(_path_join(payload_root, entry["rel"]))
            try:
                st = os.lstat(path)
            except OSError:
                _raise("E_PLAN_STALE",
                       f"本地 payload 文件缺失: {entry['rel']!r}")
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                _raise("E_PLAN_STALE",
                       f"本地 payload 文件类型已变: {entry['rel']!r}")
            if st.st_size != entry["bytes"] \
                    or _sha256_file(path) != entry["sha256"]:
                _raise("E_PLAN_STALE",
                       f"本地 payload 文件已变化: {entry['rel']!r}")
    elif op == "control-edit":
        local_path, local_text = _read_local_control_file(
            payload["local_path"], root)
        local_bytes = local_text.encode("utf-8")
        expected_entry = [{
            "rel": str(local_path),
            "sha256": payload["old_sha256"],
            "bytes": len(local_bytes),
        }]
        if pfiles != expected_entry:
            _raise("E_MANIFEST_MISMATCH",
                   "baseline.payload_files 与 control 本地文件不一致")
        if sha256_hex(local_bytes) != payload["old_sha256"]:
            _raise("E_PLAN_STALE", "本地 control 文件已变化（计划 stale）")
        result = parse_control_edit(local_text, payload["edits"])
        if result.new_sha256 != payload["new_sha256"] \
                or result.new_text != payload["new_text"] \
                or result.diff != payload["diff"]:
            _raise("E_PLAN_HASH", "control-edit diff/new_text 与编辑结果不符")
    elif op == "download":
        payload_root = payload["payload_root"]
        manifest = payload["manifest"]
        existing_baseline = [e for e in manifest
                             if e.get("sha256") is not None
                             and e.get("bytes") is not None]
        if pfiles != existing_baseline:
            _raise("E_MANIFEST_MISMATCH",
                   "baseline.payload_files 与 download 本地基线不一致")
        for entry in pfiles:
            path = Path(_path_join(payload_root, entry["rel"]))
            try:
                st = os.lstat(path)
            except OSError:
                _raise("E_PLAN_STALE",
                       f"本地下载目标缺失: {entry['rel']!r}")
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                _raise("E_PLAN_STALE",
                       f"本地下载目标类型已变: {entry['rel']!r}")
            if st.st_size != entry["bytes"] \
                    or _sha256_file(path) != entry["sha256"]:
                _raise("E_PLAN_STALE",
                       f"本地下载目标已变化: {entry['rel']!r}")
        # 当前本地存在性必须与计划 manifest 一致
        for entry in manifest:
            path = Path(_path_join(payload_root, entry["rel"]))
            exists = False
            try:
                st = os.lstat(path)
                exists = True
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    _raise("E_SYMLINK_FORBIDDEN"
                           if stat.S_ISLNK(st.st_mode) else "E_FILE_SPECIAL",
                           f"本地下载目标类型非法: {entry['rel']!r}")
            except FileNotFoundError:
                exists = False
            if exists != (entry.get("sha256") is not None):
                _raise("E_PLAN_STALE",
                       f"本地下载目标存在性变化: {entry['rel']!r}")
    elif op == "restore":
        # prior plan 已在 payload 校验中复核；baseline.payload_files 为空
        if pfiles != []:
            _raise("E_PLAN_SCHEMA", "restore baseline.payload_files 必须为空")
    else:
        if pfiles != []:
            _raise("E_PLAN_SCHEMA", "baseline.payload_files 必须为空")
    tail = _ledger_tail_hash(root)
    if ledger_tail_validator is not None:
        if not ledger_tail_validator(plan):
            _raise("E_PLAN_STALE",
                   "账本尾部已变化/出现计划外记录（baseline stale）")
    elif baseline.get("local_ledger_tail_hash") != tail:
        _raise("E_PLAN_STALE", "账本尾部已变化（baseline stale）")


# ─────────────────────────────────────────────────────────────────────────────
# plan 生成（build_plan / plan_command）
# ─────────────────────────────────────────────────────────────────────────────


_REQUEST_KEYS = frozenset({
    "op", "server", "target", "files", "payload_root", "overwrite", "action",
    "src", "dst", "file_mode", "local", "remote", "edits", "edits_text",
    "from_plan", "scheduler", "script", "job_class", "resources",
    "queue_evidence", "queue_evidence_text", "pid", "job_id", "limits",
    "existing_targets", "control_affects_computation", "expires_at",
})


def _parse_edits_request(request: Mapping[str, Any]) -> list:
    if request.get("edits") is not None:
        edits = request["edits"]
        if isinstance(edits, Mapping) and "edits" in edits:
            edits = edits["edits"]
        if not isinstance(edits, list):
            _raise("E_CONTROL_PARSE", "edits 必须为列表")
        return edits
    text = request.get("edits_text")
    if text is None:
        _raise("E_CONTROL_PARSE", "control-edit 需要 --edit-json")
    if isinstance(text, (bytes, bytearray)):
        try:
            text = text.decode("utf-8")
        except UnicodeDecodeError as exc:
            _raise("E_CONTROL_PARSE", f"edit-json 非 UTF-8: {exc}")
    if not isinstance(text, str):
        _raise("E_CONTROL_PARSE", "edits_text 必须为字符串")
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        _raise("E_CONTROL_PARSE", f"edit-json JSON 非法: {exc}")
    if isinstance(doc, Mapping) and "edits" in doc:
        doc = doc["edits"]
    if not isinstance(doc, list):
        _raise("E_CONTROL_PARSE", "edit-json 必须为 edit 列表")
    return doc


def _parse_queue_request(request: Mapping[str, Any], scheduler: Any,
                         row: TopologyRow) -> dict:
    raw = request.get("queue_evidence")
    if raw is None:
        raw = request.get("queue_evidence_text")
    if raw is None:
        _raise("E_JOB_EVIDENCE_MISSING", "job op 必须提供 --queue-evidence")
    return normalize_queue_evidence(raw, scheduler, row)


def _request_limits(op: str, request: Mapping[str, Any]) -> dict[str, int]:
    limits = default_limits(op)
    override = request.get("limits")
    if override is not None:
        if not isinstance(override, Mapping):
            _raise("E_PLAN_SCHEMA", "request.limits 必须为对象")
        unknown = set(override.keys()) - set(LIMIT_KEYS)
        if unknown:
            _raise("E_PLAN_SCHEMA",
                   f"request.limits 含未知键: {sorted(unknown)}")
        for key, value in override.items():
            limits[key] = value
    return limits


def _fill_backup_manifest_from_existing(entries: list[str],
                                        existing: dict[str, dict]) -> list[dict]:
    out = []
    for rel in entries:
        info = existing.get(rel) or {}
        out.append({"rel": rel,
                    "sha256": info.get("sha256"),
                    "bytes": info.get("bytes")})
    return out


def _fill_quarantine_manifest(plan_id: str, target_root: str,
                              qroot: str, rels: list[str],
                              existing: dict[str, dict]) -> list[dict]:
    out = []
    for rel in rels:
        info = existing.get(rel) or {}
        out.append({
            "rel": rel,
            "original_path": _remote_target(target_root, rel),
            "quarantine_path": _path_join(qroot, rel),
            "bytes": info.get("bytes"),
            "sha256": info.get("sha256"),
            "mode": info.get("mode"),
            "mtime": info.get("mtime"),
            "plan_id": plan_id,
            "restore_command": (
                f"physgo server plan --op restore --from-plan {plan_id} "
                f"--file {rel}"),
        })
    return out


def _normalize_request(request: Any) -> dict[str, Any]:
    if not isinstance(request, Mapping):
        _raise("E_USAGE", "request 必须为对象")
    req = {key: value for key, value in request.items() if value is not None}
    unknown = set(req.keys()) - _REQUEST_KEYS
    if unknown:
        _raise("E_TEMPLATE_INVALID",
               f"request 含未知字段: {sorted(unknown)}")
    for key in ("op", "server", "target"):
        if key not in req:
            _raise("E_USAGE", f"缺必填参数 --{key}")
    if not isinstance(req["server"], str) or not req["server"]:
        _raise("E_USAGE", "--server 必须为非空字符串")
    if not isinstance(req["target"], str) or not req["target"]:
        _raise("E_USAGE", "--target 必须为非空字符串")
    if "overwrite" in req and type(req["overwrite"]) is not bool:
        _raise("E_PLAN_SCHEMA", "overwrite 必须为 bool")
    return req


def build_plan(root: str | Path, request: Mapping[str, Any],
               now: datetime | str | None = None) -> dict[str, Any]:
    """纯本地生成不可变计划（零写/零锁/零网络/零远端；唯一读本地文件）。"""
    req = _normalize_request(request)
    op = req["op"]
    if op not in OPS_SET:
        _raise("E_USAGE",
               f"未知 op: {op!r}；仅支持固定 10 原语 {list(OPS)}")
    if op in JOB_OPS and req.get("files"):
        _raise("E_TEMPLATE_INVALID",
               "job op 每次仅一个逻辑 job/pid，不接受批量 --file")
    now_dt = _now_dt(now)
    root_path = Path(root)
    rows_text, rows_data = _read_servers_md(root_path)
    _ = rows_text
    row = validate_server_row(root_path, req["server"])
    other_paths = _other_server_paths(root_path, row.code)
    target_root = validate_target_root(row, req["target"], op,
                                       other_server_paths=other_paths)
    plan_id = f"sp-{now_dt.strftime('%Y%m%d')}-{secrets.token_hex(6)}"
    created_at = _iso(now_dt)
    expiry_class = "high_risk" if (
        op in HIGH_RISK_OPS or (
            op == "control-edit"
            and req.get("control_affects_computation") is True)) else "normal"
    risk_level = "high" if expiry_class == "high_risk" else "normal"
    window_sec = EXPIRY_HIGH_RISK_SEC if expiry_class == "high_risk" \
        else EXPIRY_NORMAL_SEC
    expires_dt = now_dt + timedelta(seconds=window_sec)
    if req.get("expires_at") is not None:
        custom_exp = _parse_iso(req["expires_at"], "E_PLAN_SCHEMA",
                                "expires_at")
        if custom_exp <= now_dt or custom_exp > expires_dt:
            _raise("E_PLAN_SCHEMA", "expires_at 超出许可窗口")
        expires_dt = custom_exp
    expires_at = _iso(expires_dt)
    limits = _request_limits(op, req)
    overwrite = bool(req.get("overwrite", False))
    backup_root = f"{row.path.rstrip('/')}/.physgo-backups/{plan_id}"
    quarantine_root = f"{row.path.rstrip('/')}/.physgo-quarantine/{plan_id}"
    existing = _normalize_existing(req.get("existing_targets"))
    backup = {"required": False, "root": None, "manifest": []}
    quarantine = {"required": False, "root": None, "manifest": []}
    restore = {"required": False, "from_plan_id": None, "files": [],
               "manifest": []}
    job = None
    diff = None
    payload: dict[str, Any] = {"mode": op}
    affected: list[str] = []
    warnings: list[str] = [PROCEDURAL_BOUNDARY_TEXT]
    baseline_payload_files: list[dict] = []

    if op in ("upload", "download"):
        if "payload_root" not in req:
            _raise("E_USAGE", f"{op} 需要 --payload-root")
        files = req.get("files")
        if not isinstance(files, (list, tuple)) or not files:
            _raise("E_USAGE", f"{op} 需要至少一个 --file")
        payload_root = req["payload_root"]
        if not isinstance(payload_root, str):
            _raise("E_TARGET_ROOT", "payload_root 必须为字符串")
        if op == "upload":
            manifest = validate_local_payload(payload_root, list(files),
                                              mode="upload")
            rels = validate_remote_paths(target_root,
                                         [e["rel"] for e in manifest])
            if rels != [e["rel"] for e in manifest]:
                _raise("E_PATH_ESCAPE", "upload paths 未规范化")
            baseline_payload_files = manifest
            payload.update({
                "payload_root": payload_root,
                "manifest": manifest,
                "precondition": "all_exist" if overwrite else "all_absent",
            })
            affected = rels
            if overwrite:
                backup = {"required": True, "root": backup_root,
                          "manifest": _fill_backup_manifest_from_existing(
                              rels, existing)}
            else:
                if existing and any(rel in existing for rel in rels):
                    _raise("E_OVERWRITE_BACKUP_REQUIRED",
                           "目标已存在；默认不覆盖，须显式 --overwrite + 备份")
        else:
            local_manifest = validate_local_payload(payload_root,
                                                    list(files),
                                                    mode="download")
            rels = validate_remote_paths(target_root,
                                         [e["rel"] for e in local_manifest])
            # 本地存在性（覆盖语义）
            local_existing: dict[str, dict] = {}
            for entry in local_manifest:
                if entry["sha256"] is not None:
                    local_existing[entry["rel"]] = {
                        "sha256": entry["sha256"], "bytes": entry["bytes"]}
            if local_existing or existing:
                if existing and set(existing.keys()) & set(rels) and \
                        set(existing.keys()) & set(rels) != set(rels):
                    _raise("E_PRECONDITION", "混合新建/覆盖须拆分 plan")
            if overwrite:
                present = [rel for rel in rels if rel in local_existing]
                if len(present) != len(rels):
                    if present:
                        _raise("E_PRECONDITION",
                               "混合新建/覆盖须拆分 plan")
                    _raise("E_PRECONDITION",
                           "overwrite=true 要求全部本地目标已存在")
                local_backup_root = (
                    f"{payload_root.rstrip('/')}/.physgo-backups/{plan_id}")
                backup = {"required": True, "root": local_backup_root,
                          "manifest": _fill_backup_manifest_from_existing(
                              rels, local_existing)}
            else:
                if local_existing:
                    _raise("E_OVERWRITE_BACKUP_REQUIRED",
                           "本地目标已存在；默认不覆盖，须显式 --overwrite + 备份")
                if existing and any(rel in existing for rel in rels):
                    _raise("E_OVERWRITE_BACKUP_REQUIRED",
                           "目标已存在；默认不覆盖")
            staging_root = f"{payload_root.rstrip('/')}/.physgo-tmp/{plan_id}"
            payload.update({
                "payload_root": payload_root,
                "manifest": local_manifest,
                "staging_root": staging_root,
                "precondition": (
                    "remote_all_exist;local_all_exist" if overwrite
                    else "remote_all_exist;local_all_absent"),
            })
            affected = rels
            baseline_payload_files = [
                e for e in local_manifest
                if e.get("sha256") is not None and e.get("bytes") is not None]
    elif op == "remote-modify":
        action = req.get("action")
        if action not in ("cp", "mv", "chmod", "ln"):
            _raise("E_USAGE", "remote-modify 需要 --action cp|mv|chmod|ln")
        src = _validate_rel_path(req.get("src"), "src", "E_PATH_ESCAPE")
        _check_rel_not_protected(src, "src")
        if action == "chmod":
            file_mode = req.get("file_mode")
            if not isinstance(file_mode, str) or not MODE_RE.fullmatch(
                    file_mode):
                _raise("E_USAGE", "chmod 需要 --mode <octal>")
            if req.get("dst") is not None:
                _raise("E_USAGE", "chmod 不接受 --dst")
            if overwrite:
                _raise("E_TEMPLATE_INVALID", "chmod 不支持 --overwrite")
            rels = validate_remote_paths(target_root, [src])
            dst = None
            payload.update({"action": action, "src": src, "dst": None,
                            "file_mode": file_mode,
                            "precondition": "src_exists"})
            backup = {"required": True, "root": backup_root,
                      "manifest": _fill_backup_manifest_from_existing(
                          [src], existing)}
        else:
            dst = _validate_rel_path(req.get("dst"), "dst", "E_PATH_ESCAPE")
            _check_rel_not_protected(dst, "dst")
            if req.get("file_mode") is not None:
                _raise("E_USAGE", f"{action} 不接受 --mode")
            if src == dst:
                _raise("E_TEMPLATE_INVALID", "src/dst 不得相同")
            rels = validate_remote_paths(target_root, [src, dst])
            payload.update({"action": action, "src": src, "dst": dst,
                            "file_mode": None,
                            "precondition": ("src_exists;dst_exist" if overwrite
                                             else "src_exists;dst_absent")})
            if action in ("mv", "ln"):
                targets = [src] + ([dst] if overwrite else [])
                if not overwrite and dst in existing:
                    _raise("E_OVERWRITE_BACKUP_REQUIRED",
                           f"{action} 目标已存在；须显式 --overwrite + 备份")
                backup = {"required": True, "root": backup_root,
                          "manifest": _fill_backup_manifest_from_existing(
                              targets, existing)}
            elif overwrite:
                backup = {"required": True, "root": backup_root,
                          "manifest": _fill_backup_manifest_from_existing(
                              [dst], existing)}
            else:
                if dst in existing:
                    _raise("E_OVERWRITE_BACKUP_REQUIRED",
                           f"{action} 目标已存在；默认不覆盖")
        affected = rels
    elif op == "control-edit":
        local_path, local_text = _read_local_control_file(req.get("local"),
                                                          root_path)
        remote = req.get("remote")
        rels = validate_remote_paths(target_root, [remote])
        edits = _parse_edits_request(req)
        result = parse_control_edit(local_text, edits)
        affects = bool(req.get("control_affects_computation", False))
        staged_path = (str(Path(os.path.abspath(root_path))
                          / "PhysGo" / ".physgo-tmp" / "server-plan"
                          / plan_id / "control.new"))
        payload.update({
            "local_path": str(local_path),
            "remote": rels[0],
            "old_sha256": result.old_sha256,
            "new_sha256": result.new_sha256,
            "diff": result.diff,
            "edits": list(result.edits),
            "new_text": result.new_text,
            "control_affects_computation": affects,
            "precondition": "remote_exists_and_hash_matches_old",
            "staged_path": staged_path,
        })
        if affects:
            expiry_class = "high_risk"
            risk_level = "high"
            expires_dt = now_dt + timedelta(seconds=EXPIRY_HIGH_RISK_SEC)
            expires_at = _iso(expires_dt)
            payload["control_affects_computation"] = True
        affected = rels
        diff = {"old_sha256": result.old_sha256,
                "new_sha256": result.new_sha256,
                "diff": result.diff,
                "files": rels,
                "edits": list(result.edits)}
        backup = {"required": True, "root": backup_root,
                  "manifest": _fill_backup_manifest_from_existing(
                      rels, existing)}
        if existing and any(rel in existing for rel in rels):
            # control-edit 目标已存在是预期前提；通过 precheck 校验 hash
            pass
        local_bytes = local_text.encode("utf-8")
        baseline_payload_files = [{"rel": str(local_path),
                                   "sha256": result.old_sha256,
                                   "bytes": len(local_bytes)}]
    elif op == "delete-quarantine":
        files = req.get("files")
        if not isinstance(files, (list, tuple)) or not files:
            _raise("E_USAGE", "delete-quarantine 需要至少一个 --file")
        rels = validate_remote_paths(target_root, list(files))
        affected = rels
        quarantine = {"required": True, "root": quarantine_root,
                      "manifest": _fill_quarantine_manifest(
                          plan_id, target_root, quarantine_root, rels,
                          existing)}
        payload.update({"files": rels, "precondition": "all_exist"})
        warnings.append(
            "high-risk: delete-quarantine 逐文件移入隔离目录并生成恢复 manifest，"
            "不提供永久删除；restore 需新 plan/批准。")
    elif op == "restore":
        from_plan = req.get("from_plan")
        files = req.get("files")
        if not isinstance(from_plan, str) or not from_plan:
            _raise("E_USAGE", "restore 需要 --from-plan <prior-plan-id>")
        if not isinstance(files, (list, tuple)) or not files:
            _raise("E_USAGE", "restore 需要至少一个 --file")
        rels = validate_remote_paths(target_root, list(files))
        prior, prior_sha = _read_prior_plan(root_path, from_plan)
        manifest = _restore_manifest_from_prior(
            prior, row, target_root, rels, root=root_path)
        if overwrite:
            if existing and set(existing.keys()) & set(rels) \
                    and set(existing.keys()) & set(rels) != set(rels):
                _raise("E_PRECONDITION", "混合新建/覆盖须拆分 plan")
            if existing and not (set(rels) <= set(existing.keys())):
                if set(existing.keys()) & set(rels):
                    _raise("E_PRECONDITION",
                           "混合新建/覆盖须拆分 plan")
                _raise("E_PRECONDITION",
                       "overwrite=true 要求全部目标已存在")
            backup = {"required": True, "root": backup_root,
                      "manifest": _fill_backup_manifest_from_existing(
                          rels, existing)}
        else:
            if existing and any(rel in existing for rel in rels):
                _raise("E_OVERWRITE_BACKUP_REQUIRED",
                       "restore 目标已存在；默认不覆盖，须显式 --overwrite")
        affected = rels
        payload.update({
            "from_plan_id": from_plan,
            "files": rels,
            "manifest": manifest,
            "precondition": ("source_exists;target_exist" if overwrite
                             else "source_exists;target_absent"),
            "prior_plan_sha256": prior_sha,
        })
        restore = {"required": True, "from_plan_id": from_plan,
                   "files": rels, "manifest": manifest}
    elif op == "backup":
        files = req.get("files")
        if not isinstance(files, (list, tuple)) or not files:
            _raise("E_USAGE", "backup 需要至少一个 --file")
        rels = validate_remote_paths(target_root, list(files))
        affected = rels
        backup = {"required": True, "root": backup_root,
                  "manifest": _fill_backup_manifest_from_existing(
                      rels, existing)}
        payload.update({"files": rels, "precondition": "all_exist"})
    elif op == "job-submit":
        scheduler = req.get("scheduler")
        if scheduler not in ("slurm", "pbs"):
            _raise("E_USAGE", "job-submit 需要 --scheduler slurm|pbs")
        script = req.get("script")
        if not isinstance(script, str) or not script:
            _raise("E_USAGE", "job-submit 需要 --script <rel>")
        resources_req = req.get("resources")
        if not isinstance(resources_req, Mapping):
            _raise("E_USAGE", "job-submit 需要资源字段")
        resources = _validate_job_resources(resources_req, target_root)
        job_class = req.get("job_class")
        if job_class not in ("smoke", "production"):
            _raise("E_USAGE", "job-submit 需要 --job-class smoke|production")
        ev = _parse_queue_request(req, scheduler, row)
        rels = validate_remote_paths(target_root, [script])
        script_rel = rels[0]
        if overwrite:
            _raise("E_TEMPLATE_INVALID", "job-submit 不支持 --overwrite")
        unique_paths: list[str] = []
        for rel in [script_rel, resources["output"], resources["error"]]:
            if rel not in unique_paths:
                unique_paths.append(rel)
        affected = unique_paths
        payload.update({
            "scheduler": scheduler, "script": script_rel,
            "job_class": job_class, "resources": resources,
            "queue_evidence": ev,
        })
        job = {
            "scheduler": scheduler,
            "script": script_rel,
            "job_class": job_class,
            "resources": resources,
            "queue_evidence": ev,
            "inputs": [script_rel],
            "outputs": [resources["output"], resources["error"]],
            "precondition": (
                "脚本与队列状态按 RW-07 只读证据/运行前只读复核；"
                "不自动批量/重试。"),
            "risk": (
                "high-risk：提交可能占用调度器资源/不可逆耗算力；"
                "job_class=%s；提交前需用户逐次拍板。" % job_class),
            "recovery": (
                "不自动取消/重试；如需停止/取消走新 plan+批准"
                "（job-stop kill -TERM / job-cancel scancel|qdel）。"),
        }
    elif op in ("job-stop", "job-cancel"):
        if op == "job-stop":
            pid = req.get("pid")
            if type(pid) is not int:
                _raise("E_TEMPLATE_INVALID", "job-stop 需要 --pid <int>")
            scheduler = req.get("scheduler")
            raw_ev = req.get("queue_evidence")
            if raw_ev is None:
                raw_ev = req.get("queue_evidence_text")
            if raw_ev is None:
                _raise("E_JOB_EVIDENCE_MISSING",
                       "job-stop 必须提供 --queue-evidence")
            try:
                ev_doc = _parse_queue_evidence_raw(raw_ev)
            except GateError:
                raise
            if scheduler is None:
                if isinstance(ev_doc, Mapping):
                    scheduler = ev_doc.get("scheduler")
            if scheduler not in ("slurm", "pbs"):
                _raise("E_USAGE",
                       "job-stop 需要 scheduler（证据或 --scheduler）")
            ev = normalize_queue_evidence(raw_ev, scheduler, row)
            if overwrite:
                _raise("E_TEMPLATE_INVALID", "job-stop 不支持 --overwrite")
            payload.update({"scheduler": scheduler, "pid": pid,
                            "queue_evidence": ev})
            job = {
                "scheduler": scheduler,
                "pid": pid,
                "queue_evidence": ev,
                "precondition": (
                    "仅 kill -TERM 单 pid；pid 范围 %d..%d；"
                    "队列状态以 RW-07 证据为准。" % (STOP_PID_MIN,
                                               STOP_PID_MAX)),
                "risk": (
                    "high-risk：停止进程可能造成计算中断/不可逆；"
                    "单 pid、不批量、不自动重试。"),
                "recovery": (
                    "失败/未知不自动重试；只读核实远端状态后"
                    "走新 plan+批准。"),
            }
        else:
            scheduler = req.get("scheduler")
            if scheduler not in ("slurm", "pbs"):
                _raise("E_USAGE", "job-cancel 需要 --scheduler slurm|pbs")
            job_id = req.get("job_id")
            if not isinstance(job_id, str) or not JOB_ID_RE.fullmatch(job_id):
                _raise("E_TEMPLATE_INVALID",
                       "job-cancel 需要合法 --job-id（单 id）")
            ev = _parse_queue_request(req, scheduler, row)
            if overwrite:
                _raise("E_TEMPLATE_INVALID", "job-cancel 不支持 --overwrite")
            payload.update({"scheduler": scheduler, "job_id": job_id,
                            "queue_evidence": ev})
            job = {
                "scheduler": scheduler,
                "job_id": job_id,
                "queue_evidence": ev,
                "precondition": (
                    "仅 scancel|qdel 单 job id；队列状态以 RW-07 证据为准。"),
                "risk": (
                    "high-risk：取消作业可能造成计算/数据不可逆；"
                    "单 job、不批量、不自动重试。"),
                "recovery": (
                    "失败/未知不自动重试；只读核实远端队列后"
                    "走新 plan+批准。"),
            }
    else:
        _raise("E_USAGE", f"未知 op: {op!r}")

    # 高风险管理（control-edit 已单独处理）
    if risk_level == "high" and op not in ("delete-quarantine",
                                           "job-submit", "job-stop",
                                           "job-cancel"):
        pass
    # 覆盖/混合校验（已有 existing 证据或本地存在性）
    partial = {
        "plan_id": plan_id, "op": op, "server": row.to_server_obj(),
        "target_root": target_root, "affected_paths": affected,
        "payload": payload, "backup": backup, "quarantine": quarantine,
        "restore": restore, "overwrite": overwrite, "job": job,
    }
    if op in ("upload", "download", "remote-modify", "restore"):
        existing_provided = req.get("existing_targets") is not None
        existing_ctx = existing if existing_provided else None
        if op == "download":
            local_existing: dict[str, dict] = {}
            for entry in payload.get("manifest", []):
                if entry.get("sha256") is not None:
                    local_existing[entry["rel"]] = {
                        "sha256": entry["sha256"], "bytes": entry["bytes"]}
            existing_ctx = local_existing
        validate_overwrite_plan(partial, row,
                                {"existing": existing_ctx}
                                if existing_ctx is not None else None)
    elif op in ("control-edit", "backup", "delete-quarantine"):
        if not backup.get("required") and op in ("control-edit", "backup"):
            _raise("E_PLAN_SCHEMA", f"{op} 需要 backup")
        if op == "delete-quarantine" and not quarantine.get("required"):
            _raise("E_PLAN_SCHEMA", "delete-quarantine 需要 quarantine")
    if op == "upload" or op == "download" or op == "backup" or \
            op == "delete-quarantine" or op == "restore":
        pass

    server_obj = row.to_server_obj()
    pre_argv, argv, post_argv = _render_templates({
        "op": op, "server": server_obj, "target_root": target_root,
        "affected_paths": affected, "payload": payload, "backup": backup,
        "quarantine": quarantine, "restore": restore, "job": job,
        "plan_id": plan_id, "overwrite": overwrite,
    })
    baseline_files = baseline_payload_files
    # 组装 summary / warnings
    summary = (
        f"{op} on server {row.code} ({row.alias}) path={row.path}; "
        f"target_root={target_root}; risk={risk_level}; "
        f"paths={len(affected)}; argv_commands={len(argv)}; "
        f"expires_at={expires_at}"
    )
    if op in JOB_OPS:
        summary += "; job high-risk (逐次拍板，不自动批量/重试)"
    if overwrite:
        summary += "; overwrite=true 须先备份并按 manifest 校验"
        warnings.append(
            "overwrite=true：全目标存在预检 + 备份计划/manifest 校验；"
            "混合新建/覆盖须拆分为多个 plan。")
    if op == "control-edit":
        warnings.append(
            "control-edit：仅白名单 directories=(...) 结构化 add/remove/replace；"
            "解析失败 fail-closed 不退化全文替换。")
    if op == "delete-quarantine":
        warnings.append(
            "delete-quarantine：逐文件移入 .physgo-quarantine，不提供永久删除；"
            "restore 需新 plan/批准。")
    if op in JOB_OPS:
        warnings.append(
            "job high-risk：经 plan/approve/run 逐次用户拍板；"
            "回执不明/超时/断连判 unknown，不自动重试/批量。")
    baseline = {
        "servers_md_sha256": sha256_hex(rows_data),
        "topology_row_hash": row.alias_row_hash,
        "argv_sha256": sha256_hex(canonical_json(argv)),
        "commands_sha256": _commands_sha256(argv, pre_argv, post_argv),
        "payload_files": baseline_files,
        "local_ledger_tail_hash": _ledger_tail_hash(root_path),
    }
    plan: dict[str, Any] = {
        "schema": SCHEMA,
        "schema_version": SCHEMA_VERSION,
        "plan_id": plan_id,
        "plan_sha256": "",
        "created_at": created_at,
        "expires_at": expires_at,
        "expiry_class": expiry_class,
        "op": op,
        "risk_level": risk_level,
        "server": server_obj,
        "target_root": target_root,
        "summary": summary,
        "affected_paths": affected,
        "payload": payload,
        "argv": argv,
        "pre_argv": pre_argv,
        "post_argv": post_argv,
        "backup": backup,
        "quarantine": quarantine,
        "restore": restore,
        "job": job,
        "overwrite": overwrite,
        "diff": diff,
        "limits": limits,
        "baseline": baseline,
        "warnings": warnings,
    }
    plan["plan_sha256"] = plan_sha256(plan)
    # 自检：任何失败拒绝进入审批（计划不落盘、不消费批准）
    validate_plan(plan, root_path, now_dt)
    return plan


def _parse_plan_argv(argv: list[str]) -> dict[str, Any]:
    parser = argparse.ArgumentParser(prog="physgo server plan", add_help=False)
    parser.add_argument("--op", required=True)
    parser.add_argument("--server", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--file", action="append", dest="files")
    parser.add_argument("--payload-root")
    parser.add_argument("--overwrite", action="store_true")
    parser.add_argument("--action")
    parser.add_argument("--src")
    parser.add_argument("--dst")
    parser.add_argument("--mode", dest="file_mode")
    parser.add_argument("--local")
    parser.add_argument("--remote")
    parser.add_argument("--edit-json")
    parser.add_argument("--from-plan")
    parser.add_argument("--scheduler")
    parser.add_argument("--script")
    parser.add_argument("--job-class")
    parser.add_argument("--nodes")
    parser.add_argument("--ntasks")
    parser.add_argument("--cpus-per-task")
    parser.add_argument("--mem")
    parser.add_argument("--time")
    parser.add_argument("--partition")
    parser.add_argument("--job-name")
    parser.add_argument("--output", "--out", dest="output")
    parser.add_argument("--error", "--err", dest="error")
    parser.add_argument("--pid")
    parser.add_argument("--job-id")
    parser.add_argument("--queue-evidence")
    try:
        ns = parser.parse_args(list(argv))
    except SystemExit:
        _raise("E_USAGE", "server plan 参数错误")
    req: dict[str, Any] = {
        "op": ns.op, "server": ns.server, "target": ns.target,
        "overwrite": ns.overwrite,
    }
    for key in ("files", "payload_root", "action", "src", "dst",
                "file_mode", "local", "remote", "edit_json", "from_plan",
                "scheduler", "script", "job_class", "queue_evidence"):
        value = getattr(ns, key)
        if value is not None:
            req[key] = value
    res_keys = ("nodes", "ntasks", "cpus_per_task", "mem", "time",
                "partition", "job_name", "output", "error")
    raw_res = {k: getattr(ns, k) for k in res_keys
               if getattr(ns, k) is not None}
    if raw_res:
        res: dict[str, Any] = {}
        for key in ("nodes", "ntasks", "cpus_per_task"):
            if key in raw_res:
                try:
                    res[key] = int(raw_res[key])
                except (TypeError, ValueError):
                    _raise("E_USAGE", f"--{key.replace('_', '-')} 必须为 int")
        for key in ("mem", "time", "partition", "job_name", "output",
                    "error"):
            if key in raw_res:
                res[key] = raw_res[key]
        req["resources"] = res
    if ns.pid is not None:
        try:
            req["pid"] = int(ns.pid)
        except ValueError:
            _raise("E_USAGE", "--pid 必须为 int")
    if ns.job_id is not None:
        req["job_id"] = ns.job_id
    if ns.edit_json is not None:
        if ns.edit_json == "-":
            _raise("E_USAGE", "plan_command 不接受 stdin '-'；请经 CLI 提供")
        try:
            req["edits_text"] = Path(ns.edit_json).read_text(encoding="utf-8")
        except OSError as exc:
            _raise("E_IO", f"--edit-json 读取失败: {exc}")
    if ns.queue_evidence is not None:
        if ns.queue_evidence == "-":
            _raise("E_USAGE",
                   "plan_command 不接受 stdin '-'；请经 CLI 提供")
        try:
            req["queue_evidence_text"] = Path(
                ns.queue_evidence).read_text(encoding="utf-8")
        except OSError as exc:
            _raise("E_IO", f"--queue-evidence 读取失败: {exc}")
    return req


def plan_command(root: str | Path, argv: Any,
                 now: datetime | str | None = None) -> dict[str, Any]:
    """纯本地 `server plan` 命令端口：接受 argv 列表或 request 映射。"""
    if isinstance(argv, Mapping):
        req = dict(argv)
    elif isinstance(argv, (list, tuple)):
        req = _parse_plan_argv(list(argv))
    else:
        _raise("E_USAGE", "plan_command argv 必须为 list 或 mapping")
    return build_plan(root, req, now)


__all__ = [
    "GateError", "TopologyRow", "EditResult", "SCHEMA", "SCHEMA_VERSION",
    "OPS", "HIGH_RISK_OPS", "READONLY_WHITELIST",
    "READONLY_WHITELIST_IDS", "EXCLUDED_READONLY_QUERIES",
    "EXCEPTION_CHANNEL_ENABLED", "PROCEDURAL_BOUNDARY_TEXT",
    "canonical_json", "plan_sha256", "procedural_boundary_text",
    "validate_server_row", "validate_target_root", "validate_remote_paths",
    "validate_local_payload", "validate_overwrite_plan", "validate_limits",
    "validate_argv_template", "parse_control_edit", "validate_job_plan",
    "normalize_queue_evidence", "classify_readonly", "require_readonly",
    "validate_plan", "build_plan", "plan_command", "default_limits",
]
