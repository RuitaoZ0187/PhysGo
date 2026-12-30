"""server_ops — 服务器操作门（PhysGo v1.0.0 Workstream A，B-lite）。

权威契约：`docs/design/server-gate-interface.md`（字段/哈希/校验顺序/拒绝码/方向
文法/CLI/集成点/测试矩阵）。本模块只做**本地**读/校验/追加记录：

- 零子进程、零网络：不 import 任何子进程/网络客户端模块，也不调用 os 模块里的
  执行入口（§7.4；测试源码扫描 + 运行时 patch 双重证明）；
- 只写两处：`PhysGo/SERVER-ACTION.md` 与 `PhysGo/server-actions/<bundle-id>/`；
- `record *` 全程持项目锁；`check`/`status` 只读不持锁（容忍读到尾部不完整记录 →
  `E_LEDGER_INTEGRITY`，提示重试）。

账本记录 = fenced `json` 围栏内单行 JSON 对象（§1.3），append-only；`prev` 链覆盖
记录行原始字节（不含行尾换行），散文不参与链与哈希。

本模块对外的四个入口（CLI 经 `cli._out_exit` 打印并从 payload 取 exit_code）：

    server_check(root, bundle_id) -> dict
    server_record_bundle(root, source) -> dict
    server_record_approval(root, bundle_id, approved_at, quote) -> dict
    server_record_result(root, **kwargs) -> dict
    server_status(root, bundle_id=None, all_=False) -> dict

stdlib only。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import atomic_io, servers_table, tx_lock  # noqa: F401 (legacy fixture namespace re-exports)
from .server_gate import GateError, PROCEDURAL_BOUNDARY_TEXT

# ─────────────────────────────────────────────────────────────────────────────
# 常量与拒绝码（§2/§3/§5.2/§5.3/§6）
# ─────────────────────────────────────────────────────────────────────────────

SCHEMA = "physgo/server-action"
SCHEMA_VERSION = 1
LEDGER_REL = "PhysGo/SERVER-ACTION.md"
EVIDENCE_REL = "PhysGo/server-actions"
LEDGER_HEADER = (
    "# SERVER-ACTION — 服务器操作批准账本\n"
    "> append-only：机器记录 = 单个 json 围栏内的单行 JSON 对象；围栏外散文可编辑，"
    "记录不可改写。\n"
)

DIRECTIONS = ("upload", "download", "remote-modify", "job-start", "job-stop",
              "job-cancel", "delete", "move")
DIRECTION_SET = frozenset(DIRECTIONS)
JOB_CLASSES = ("none", "smoke", "production")
EXPIRY_CLASSES = ("default", "campaign")
LOCAL_TEST_TIERS = ("local_only", "remote_smoked", "production_proven")
LOCAL_TEST_STATUSES = ("pass", "fail", "not_run")
FAILURE_KINDS = (None, "nonzero", "timeout", "signal", "not_started", "aborted")
UNTESTABLE_ITEMS = ("scheduler", "remote-compiler", "nfs", "gpu", "disk",
                    "network", "other")
CHECK_KINDS = ("compile", "unit", "bash-n", "dry-run", "diff", "hash", "smoke", "other")

BUNDLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,63}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9._/+=:@,%-]+$")
JOB_ID_RE = re.compile(r"^[0-9]+(\.[A-Za-z0-9._-]+)?$")
SAFE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$")
CHECK_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
MODE_RE = re.compile(r"^[0-7]{3,4}$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
MAX_COMMANDS = 20
MAX_TOKENS = 64
MAX_PAYLOAD_FILES = 5000
MAX_PAYLOAD_BYTES = 2 * 1024 ** 3
MAX_DELETE_ENTRIES = 500
MAX_MOVE_ENTRIES = 20
MAX_CP_SOURCES = 63
MAX_RUN_LOG_BYTES = 16 * 1024 * 1024
MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
MAX_DRAFT_BYTES = 256 * 1024
MAX_JOB_IDS = 100
STOP_PID_MIN, STOP_PID_MAX = 2, 2 ** 22

# 退出码：2 = 无法判定（用法/项目/IO/完整性/证据目录）；1 = 门拒绝（策略）。
_EXIT2_CODES = frozenset({"E_USAGE", "E_PROJECT", "E_IO", "E_LEDGER_INTEGRITY",
                          "E_BUNDLE_DIR"})

# §6.0 全局黑名单（token 精确匹配，任何位置）。
GLOBAL_BLACKLIST_TOKENS = frozenset("""
bash sh zsh dash ksh csh tcsh fish eval exec env xargs sudo su
python python3 perl ruby node awk gawk sed find watch nohup timeout at crontab
tee dd truncate curl wget nc telnet git
""".split())

# 远端命令 → 允许方向（§6.0 方向允许集）。
REMOTE_ALLOWED = {
    "upload": frozenset({"mkdir", "sha256sum", "ls", "test"}),
    "download": frozenset({"ls", "sha256sum", "test"}),
    "remote-modify": frozenset({"mkdir", "cp", "mv", "chmod", "ln", "sha256sum",
                                "ls", "test"}),
    "job-start": frozenset({"sbatch", "qsub", "squeue", "qstat"}),
    "job-stop": frozenset({"kill", "test", "ls"}),
    "job-cancel": frozenset({"scancel", "qdel", "squeue", "qstat"}),
    # §6.7/§6.8 明确要求备份前可 `mkdir -p backup_root`；§6.0 方向表漏列
    # mkdir，按更具体的方向规则补齐（server-gate-interface 内部矛盾，报告注明）。
    "delete": frozenset({"sha256sum", "cp", "rm", "test", "ls", "mkdir"}),
    "move": frozenset({"sha256sum", "cp", "mv", "test", "ls", "mkdir"}),
    # restore_commands 的内部方向：只允许合法的回滚写/校验命令（§3.2.3/§6.0）。
    "restore": frozenset({"mkdir", "cp", "mv", "rm", "chmod", "ln", "sha256sum",
                          "ls", "test"}),
}

# §6.0 flag/子串黑名单（按命令前缀规则）。
FLAG_BLACKLIST = {
    "ssh": ("-F", "-i", "-J", "-L", "-R", "-D", "-W", "-E"),
    "rsync": ("--rsync-path=", "--rsh=", "-e", "--delete", "--remove-source-files",
              "--files-from", "--exclude", "--include", "--filter", "--link-dest",
              "--copy-dest", "--partial-dir"),
    "sbatch": ("--wrap", "--export", "--chdir", "--dependency"),
    "qsub": ("-S", "-v", "-V"),
    "rm": ("-r", "-R", "-f", "--recursive", "--force", "--no-preserve-root"),
    "scancel": ("-u", "-a", "--all", "-9", "-KILL"),
    "qdel": ("-u", "-a", "--all", "-9", "-KILL"),
}
SSH_FORBIDDEN_OPTION_PREFIXES = ("ProxyCommand=", "LocalCommand=",
                                 "PermitLocalCommand=", "KnownHostsCommand=")


def _raise(code: str, detail: str):
    raise GateError(code, detail)


# ─────────────────────────────────────────────────────────────────────────────
# 通用工具：NFC/控制字符/JSON/时间/哈希
# ─────────────────────────────────────────────────────────────────────────────


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _is_nfc(value: str) -> bool:
    return unicodedata.is_normalized("NFC", value)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_bytes(obj) -> bytes:
    """§4.1 canonical JSON：NFC 原文、按键排序、无空白、禁 NaN。"""
    return json.dumps(obj, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def bundle_hash(body: dict) -> str:
    return sha256_hex(canonical_bytes(body))


def _json_line(obj: dict) -> str:
    """账本记录行（单行紧凑 JSON；键顺序 = 构造顺序，便于人读）。"""
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _no_float(value, path: str = "$", code: str = "E_BUNDLE_SCHEMA") -> None:
    if isinstance(value, bool) or value is None or isinstance(value, (str, int)):
        return
    if isinstance(value, float):
        _raise(code, f"{path}: JSON 禁止 float")
    if isinstance(value, list):
        for i, item in enumerate(value):
            _no_float(item, f"{path}[{i}]", code)
        return
    if isinstance(value, dict):
        for key, item in value.items():
            _no_float(item, f"{path}.{key}", code)
        return
    _raise(code, f"{path}: 不支持的 JSON 类型 {type(value).__name__}")


def _parse_json(text: str, code: str, what: str):
    def _reject_constant(value: str):
        _raise(code, f"{what}: JSON 禁止 {value}")

    try:
        value = json.loads(text, parse_constant=_reject_constant)
    except GateError:
        raise
    except (ValueError, TypeError) as exc:
        _raise(code, f"{what}: JSON 解析失败: {exc}")
    _no_float(value, code=code)
    return value


def _read_text_file(path: Path, code: str, what: str, *, max_bytes: int | None = None):
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        _raise(code, f"{what} 不存在: {path}")
    except OSError as exc:
        _raise("E_IO", f"{what} 读取失败: {exc}")
    if max_bytes is not None and len(data) > max_bytes:
        _raise("E_LIMIT", f"{what} 超过大小上限 {max_bytes} 字节")
    return data


def _decode_evidence_text(data: bytes, code: str, what: str) -> str:
    """证据文本：UTF-8、无 BOM、LF（拒绝 CR）；返回解码串。"""
    if data.startswith(b"\xef\xbb\xbf"):
        _raise(code, f"{what}: 拒绝 UTF-8 BOM")
    if b"\r" in data:
        _raise(code, f"{what}: 拒绝 CR（必须 LF）")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        _raise(code, f"{what}: 非 UTF-8 文本: {exc}")


_now_override: datetime | None = None  # 测试钩子（仅进程内；不落盘）


def _now() -> datetime:
    return _now_override or datetime.now().astimezone()


def _now_iso() -> str:
    return _now().isoformat(timespec="seconds")


def parse_iso(value) -> datetime | None:
    """严格 ISO-8601：秒精度、必须带时区；接受 Z 并规范化为 +00:00。"""
    if not isinstance(value, str) or not ISO_RE.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z")
                                      else value)
    except ValueError:
        return None


def _normalize_iso(value: str) -> str:
    """§7.3：落账前统一为 YYYY-MM-DDTHH:MM:SS±HH:MM（Z → +00:00）。"""
    parsed = parse_iso(value)
    if parsed is None:
        return value
    return parsed.isoformat(timespec="seconds")


def _require_iso(value, code: str, what: str) -> datetime:
    parsed = parse_iso(value)
    if parsed is None:
        _raise(code, f"{what}: 必须是带时区的 ISO-8601（YYYY-MM-DDTHH:MM:SS±HH:MM）")
    return parsed


def _check_text(value, what: str, *, code: str = "E_BUNDLE_SCHEMA",
                min_len: int = 0, max_len: int = 4096,
                allow_newline: bool = False) -> str:
    """字符串：NFC、长度、无控制字符（可放行 \\n）。"""
    if not isinstance(value, str):
        _raise(code, f"{what}: 必须是字符串")
    if not _is_nfc(value):
        _raise(code, f"{what}: 必须为 NFC")
    if not (min_len <= len(value) <= max_len):
        _raise(code, f"{what}: 长度必须在 {min_len}–{max_len} 之间（实际 {len(value)}）")
    for ch in value:
        if ch == "\n" and allow_newline:
            continue
        if CONTROL_RE.match(ch):
            _raise(code, f"{what}: 含控制字符 U+{ord(ch):04X}")
    return value


def _check_bool(value, what: str, code: str = "E_BUNDLE_SCHEMA") -> bool:
    if type(value) is not bool:
        _raise(code, f"{what}: 必须是布尔（不接受 0/1）")
    return value


def _check_int(value, what: str, lo: int, hi: int,
               code: str = "E_BUNDLE_SCHEMA") -> int:
    if type(value) is not int:
        _raise(code, f"{what}: 必须是整数")
    if not (lo <= value <= hi):
        _raise(code, f"{what}: 必须在 {lo}–{hi} 之间（实际 {value}）")
    return value


def _check_str_array(value, what: str, *, code: str = "E_BUNDLE_SCHEMA",
                     max_items: int | None = None) -> list[str]:
    if not isinstance(value, list):
        _raise(code, f"{what}: 必须是数组")
    if max_items is not None and len(value) > max_items:
        _raise("E_LIMIT", f"{what}: 条目数超过上限 {max_items}")
    out: list[str] = []
    for i, item in enumerate(value):
        out.append(_check_text(item, f"{what}[{i}]", code=code))
    return out


def _check_path_token(value, what: str, *, code: str = "E_ARGV_POLICY") -> str:
    """argv/清单路径 token：字符集、长度、NFC、无尾斜杠规则由调用方追加。"""
    if not isinstance(value, str) or not (1 <= len(value) <= 4096):
        _raise(code, f"{what}: 路径 token 长度必须 1–4096")
    if not _is_nfc(value):
        _raise(code, f"{what}: 必须为 NFC")
    if not TOKEN_RE.fullmatch(value):
        _raise(code, f"{what}: 含 token 字符集外字符（禁空白/引号/shell 元字符）")
    return value


def safe_component(value: str) -> bool:
    return bool(SAFE_RE.fullmatch(value))


def _norm_remote_path(value: str, what: str, *,
                      code: str = "E_TARGET_ROOT") -> str:
    """远端绝对路径词法规范化：禁 ~、`.`/`..`、内部 `//`；去尾 `/`（根除外）。"""
    if not isinstance(value, str) or not value.startswith("/"):
        _raise(code, f"{what}: 必须是绝对远端路径（/ 开头）")
    if value.startswith("~") or "~" in value:
        _raise(code, f"{what}: 不允许 ~")
    if "\x00" in value:
        _raise(code, f"{what}: 含 NUL")
    parts = value.split("/")
    for part in parts:
        if part in (".", ".."):
            _raise(code, f"{what}: 不允许 '.'/'..' 部件")
        if CONTROL_RE.search(part):
            _raise(code, f"{what}: 含控制字符")
    body = value.rstrip("/")
    if not body:
        return "/"
    if "//" in body:
        _raise(code, f"{what}: 不允许内部 '//'")
    return body


def _norm_local_path(value: str, what: str, *,
                     code: str = "E_ARGV_POLICY") -> str:
    if not isinstance(value, str) or not value.startswith("/"):
        _raise(code, f"{what}: 必须是绝对本地路径")
    if CONTROL_RE.search(value):
        _raise(code, f"{what}: 含控制字符")
    if value.startswith("//"):
        _raise(code, f"{what}: 不允许 UNC '//'")
    parts = [p for p in value.split("/") if p != ""]
    if any(p in (".", "..") for p in parts):
        _raise(code, f"{what}: 不允许 '.'/'..' 部件")
    stripped = value.rstrip("/")
    return stripped or "/"


def _is_under(path: str, root: str) -> bool:
    """词法包含：path == root 或 path 位于 root 下（均须已规范化，无尾 /）。"""
    if root == "/":
        return path.startswith("/")
    return path == root or path.startswith(root + "/")


def _evidence_rel(bundle_id: str, name: str) -> str:
    return f"{EVIDENCE_REL}/{bundle_id}/{name}"


def _evidence_dir(root: Path, bundle_id: str) -> Path:
    return Path(root) / EVIDENCE_REL / bundle_id


# ─────────────────────────────────────────────────────────────────────────────
# 账本：读取、围栏解析、信封/链校验、追加（§1.3/§1.4/§2.1/§4.5/§5.1 S0）
# ─────────────────────────────────────────────────────────────────────────────

_BUNDLE_ENV_KEYS = frozenset({"schema", "schema_version", "record", "seq", "prev",
                              "recorded_at", "bundle_hash", "body"})
_OTHER_ENV_KEYS = frozenset({"schema", "schema_version", "record", "seq", "prev",
                             "recorded_at", "body"})


class Ledger:
    """账本快照（只读）。链/信封有问题时由 read_ledger 抛 E_LEDGER_INTEGRITY。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.path = self.root / LEDGER_REL
        self.exists = False
        self.records: list[dict] = []
        self.raw_lines: list[str] = []
        self.seq_ok = True
        self.chain_ok = True
        self.problems: list[str] = []

    @property
    def count(self) -> int:
        return len(self.records)


def _extract_record_lines(text: str) -> list[str]:
    """只取 `json` 围栏内的单行记录；其他围栏与围栏外文本忽略（§1.3）。"""
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines = lines[:-1]
    records: list[str] = []
    in_fence = False
    lang = ""
    buf: list[str] = []
    start = 0
    for lineno, raw in enumerate(lines, 1):
        stripped = raw.strip()
        if not in_fence:
            if stripped.startswith("```"):
                in_fence = True
                lang = stripped[3:].strip()
                buf = []
                start = lineno
            continue
        if stripped == "```":
            if lang == "json":
                if len(buf) != 1 or not buf[0].strip():
                    _raise("E_LEDGER_INTEGRITY",
                           f"json 围栏（第 {start} 行起）必须恰好一行非空记录文本")
                records.append(buf[0])
            in_fence = False
            lang = ""
            buf = []
            continue
        if lang == "json":
            buf.append(raw)
    if in_fence and lang == "json":
        _raise("E_LEDGER_INTEGRITY", f"json 围栏未闭合（第 {start} 行起）")
    return records


def _validate_envelope(record: dict, index: int, expected_prev: str | None) -> str:
    """校验单条信封；返回该记录原始行文本（用于下一环 prev）。"""
    if not isinstance(record, dict):
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录不是 JSON 对象")
    rec_type = record.get("record")
    expected_keys = _BUNDLE_ENV_KEYS if rec_type == "bundle" else _OTHER_ENV_KEYS
    unknown = set(record) - set(expected_keys)
    if unknown:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录含未知键: {sorted(unknown)}")
    missing = set(expected_keys) - set(record)
    if missing:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录缺键: {sorted(missing)}")
    if record.get("schema") != SCHEMA:
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 schema 非法")
    if type(record.get("schema_version")) is not int \
            or record["schema_version"] != SCHEMA_VERSION:
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 schema_version 非法")
    if rec_type not in ("bundle", "approval", "result"):
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 record 未知: {rec_type!r}")
    if type(record.get("seq")) is not int or record["seq"] != index + 1:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 seq 断链（期望 {index + 1}，实际 "
               f"{record.get('seq')!r}）")
    prev = record.get("prev")
    if index == 0:
        if prev is not None:
            _raise("E_LEDGER_INTEGRITY", "首条记录 prev 必须为 null")
    elif not isinstance(prev, str) or not HEX64_RE.fullmatch(prev) or prev != expected_prev:
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 prev 断链")
    if not isinstance(record.get("recorded_at"), str) \
            or parse_iso(record["recorded_at"]) is None:
        _raise("E_LEDGER_INTEGRITY",
               f"第 {index + 1} 条记录 recorded_at 非 ISO-8601")
    if rec_type == "bundle":
        bh = record.get("bundle_hash")
        if not isinstance(bh, str) or not HEX64_RE.fullmatch(bh):
            _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 bundle_hash 非法")
    if not isinstance(record.get("body"), dict):
        _raise("E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录 body 必须是对象")
    return _json_line(record)


def read_ledger(root: str | Path) -> Ledger:
    """读账本并校验围栏/信封/seq/prev 链（S0）。缺失 = 空账本（不是 IO 错误）。"""
    ledger = Ledger(root)
    if _checked_project_dir(root) is None:
        return ledger
    try:
        ledger.path.stat()
    except FileNotFoundError:
        return ledger
    except OSError as exc:
        _raise("E_IO", f"账本不可读: {exc}")
    if not ledger.path.is_file():
        _raise("E_IO", f"账本不是普通文件: {ledger.path}")
    ledger.exists = True
    data = _read_text_file(ledger.path, "E_IO", "账本")
    if data.startswith(b"\xef\xbb\xbf"):
        _raise("E_LEDGER_INTEGRITY", "账本拒绝 UTF-8 BOM")
    if b"\r" in data:
        _raise("E_LEDGER_INTEGRITY", "账本拒绝 CR（必须 LF）")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        _raise("E_LEDGER_INTEGRITY", f"账本非 UTF-8: {exc}")
    raw_records = _extract_record_lines(text)
    expected_prev: str | None = None
    for index, raw in enumerate(raw_records):
        record = _parse_json(raw, "E_LEDGER_INTEGRITY", f"第 {index + 1} 条记录")
        if isinstance(record, dict) \
                and type(record.get("schema_version")) is int \
                and record.get("schema_version") == 2:
            from . import server_exec
            canonical_line = server_exec.validate_v2_envelope(
                record, index, expected_prev)
        else:
            canonical_line = _validate_envelope(record, index, expected_prev)
        expected_prev = sha256_hex(raw.encode("utf-8"))
        ledger.records.append(record)
        ledger.raw_lines.append(raw)
        # 规范重排仅用于确认原始行确为该记录的唯一表示（不改写账本）。
        if canonical_line is None:
            _raise("E_LEDGER_INTEGRITY", "记录行规范化失败")
    if any(isinstance(rec, dict) and rec.get("schema_version") == 2
           for rec in ledger.records):
        from . import server_exec
        server_exec.validate_v2_records(ledger)
    return ledger


def _locate_bundle(ledger: Ledger, bundle_id: str) -> dict:
    matches = [rec for rec in ledger.records
               if rec.get("record") == "bundle"
               and isinstance(rec.get("body"), dict)
               and rec["body"].get("bundle_id") == bundle_id]
    if not matches:
        _raise("E_BUNDLE_NOT_FOUND", f"账本中没有 bundle: {bundle_id}")
    if len(matches) > 1:
        _raise("E_BUNDLE_SCHEMA", f"bundle_id 在账本中不唯一: {bundle_id}")
    return matches[0]


def _records_for(ledger: Ledger, bundle_id: str, record: str) -> list[dict]:
    return [rec for rec in ledger.records
            if rec.get("record") == record
            and isinstance(rec.get("body"), dict)
            and rec["body"].get("bundle_id") == bundle_id]


def _ledger_fields(ledger: Ledger) -> dict:
    return {
        "path": LEDGER_REL,
        "exists": ledger.exists,
        "records": ledger.count,
        "seq_ok": ledger.seq_ok,
        "chain_ok": ledger.chain_ok,
    }


# ─────────────────────────────────────────────────────────────────────────────
# 记录 schema（§3）：bundle body / approval body / result body / 草稿
# ─────────────────────────────────────────────────────────────────────────────

BUNDLE_KEYS = frozenset({
    "bundle_id", "intent", "created_at", "server", "direction", "target_root",
    "payload_root", "payload_root_realpath", "payload_manifest",
    "payload_manifest_hash", "payload_file_count", "payload_bytes",
    "payload_remote_manifest", "payload_remote_manifest_hash", "files_file",
    "files_hash", "file_list_count", "commands_file", "commands",
    "local_test_file", "local_test_hash", "local_test", "rollback", "job_class",
    "job_ids", "stop_pid", "affected_paths", "depends_on", "expires_at",
    "expiry_class", "max_runs", "notes", "residual_risk_ack", "remote_smoke_plan",
})
SERVER_KEYS = frozenset({"code", "alias", "host", "path", "row_cells",
                         "alias_row_hash"})
ROLLBACK_KEYS = frozenset({"required", "plan", "backup_root", "restore_commands"})
LOCAL_TEST_KEYS = frozenset({"tier", "status", "untestable"})
UNTESTABLE_KEYS = frozenset({"item", "why", "risk", "remote_smoke"})
DEPENDS_KEYS = frozenset({"bundle_id", "bundle_hash", "require"})
APPROVAL_KEYS = frozenset({"bundle_id", "bundle_hash", "status", "approved_by",
                           "approved_at", "approval_quote", "approval_scope",
                           "approved_via", "recorded_at"})
RESULT_KEYS = frozenset({
    "bundle_id", "bundle_hash", "run_seq", "outcome", "exit_code", "failure_kind",
    "commands_executed", "started_at", "ended_at", "recorded_at", "run_log",
    "run_log_sha256", "run_log_bytes", "transcript", "transcript_sha256",
    "received_manifest", "received_manifest_hash", "backup_manifest",
    "backup_manifest_hash", "job_ids", "notes",
})
DRAFT_KEYS = frozenset({
    "bundle_id", "intent", "server_code", "direction", "target_root",
    "payload_root", "created_at", "expires_at", "expiry_class", "max_runs",
    "job_class", "job_ids", "stop_pid", "affected_paths", "depends_on", "notes",
    "residual_risk_ack", "remote_smoke_plan", "commands_file", "payload_manifest",
    "files_file", "local_test_file", "rollback",
})
DRAFT_FORBIDDEN_DERIVED = frozenset({
    "server", "payload_manifest_hash", "payload_file_count", "payload_bytes",
    "payload_remote_manifest", "payload_remote_manifest_hash",
    "payload_root_realpath", "files_hash", "file_list_count", "local_test_hash",
    "local_test", "bundle_hash",
})

_LOCAL_TEST_REQUIRED_DIRECTIONS = frozenset({"upload", "remote-modify", "job-start",
                                             "delete", "move"})
_LOCAL_TEST_OPTIONAL_DIRECTIONS = frozenset({"download", "job-stop", "job-cancel"})
_ROLLBACK_REQUIRED_DIRECTIONS = frozenset({"remote-modify", "delete", "move"})
_FILES_DIRECTIONS = frozenset({"delete", "move"})
_PAYLOAD_DIRECTIONS = frozenset({"upload", "download"})


def _require_object(value, what: str, allowed: frozenset, *,
                    code: str) -> dict:
    if not isinstance(value, dict):
        _raise(code, f"{what}: 必须是对象")
    unknown = set(value) - set(allowed)
    if unknown:
        _raise(code, f"{what}: 未知键 {sorted(unknown)}")
    missing = set(allowed) - set(value)
    if missing:
        _raise(code, f"{what}: 缺少必填键 {sorted(missing)}")
    return value


def _node(value, what: str, allowed: frozenset, required: frozenset, *,
          code: str) -> dict:
    if not isinstance(value, dict):
        _raise(code, f"{what}: 必须是对象")
    unknown = set(value) - set(allowed)
    if unknown:
        _raise(code, f"{what}: 未知键 {sorted(unknown)}")
    missing = set(required) - set(value)
    if missing:
        _raise(code, f"{what}: 缺少必填键 {sorted(missing)}")
    return value


def _check_token(value, what: str, code: str) -> str:
    if not isinstance(value, str) or not (1 <= len(value) <= 4096):
        _raise(code, f"{what}: token 长度必须 1–4096")
    if not _is_nfc(value):
        _raise(code, f"{what}: token 必须为 NFC")
    if not TOKEN_RE.fullmatch(value):
        _raise(code, f"{what}: token 含字符集外字符（禁空白/引号/shell 元字符）")
    return value


def _check_commands(value, what: str, *, code: str = "E_ARGV_POLICY",
                    allow_empty: bool = False) -> list[list[str]]:
    if not isinstance(value, list):
        _raise(code, f"{what}: 必须是数组")
    if not value and not allow_empty:
        _raise(code, f"{what}: 至少 1 条命令")
    if len(value) > MAX_COMMANDS:
        _raise("E_LIMIT", f"{what}: 命令数超过上限 {MAX_COMMANDS}")
    out: list[list[str]] = []
    for i, cmd in enumerate(value):
        if not isinstance(cmd, list) or not cmd:
            _raise(code, f"{what}[{i}]: 必须是非空数组")
        if len(cmd) > MAX_TOKENS:
            _raise(code, f"{what}[{i}]: token 数超过上限 {MAX_TOKENS}")
        out.append([_check_token(tok, f"{what}[{i}][{j}]", code)
                    for j, tok in enumerate(cmd)])
    return out


def _validate_server_obj(server: dict) -> dict:
    _require_object(server, "server", SERVER_KEYS, code="E_BUNDLE_SCHEMA")
    for key in ("code", "alias", "host"):
        _check_text(server.get(key), f"server.{key}", max_len=4096)
        if not str(server.get(key)).strip():
            _raise("E_BUNDLE_SCHEMA", f"server.{key}: 不得为空")
    if CONTROL_RE.search(server["code"]) or CONTROL_RE.search(server["host"]):
        _raise("E_BUNDLE_SCHEMA", "server.code/host: 不得含控制字符")
    path = server.get("path")
    if not isinstance(path, str):
        _raise("E_BUNDLE_SCHEMA", "server.path: 必须是字符串")
    normalized = _norm_remote_path(path, "server.path", code="E_BUNDLE_SCHEMA")
    if normalized != path:
        _raise("E_BUNDLE_SCHEMA", "server.path: 必须是已规范化的绝对路径（无尾 /）")
    cells = server.get("row_cells")
    if not isinstance(cells, list) or not cells:
        _raise("E_BUNDLE_SCHEMA", "server.row_cells: 必须是非空数组")
    for i, cell in enumerate(cells):
        if not isinstance(cell, str):
            _raise("E_BUNDLE_SCHEMA", f"server.row_cells[{i}]: 必须是字符串")
        if not _is_nfc(cell):
            _raise("E_BUNDLE_SCHEMA", f"server.row_cells[{i}]: 必须为 NFC")
        if CONTROL_RE.search(cell):
            _raise("E_BUNDLE_SCHEMA", f"server.row_cells[{i}]: 含控制字符")
        if cell != cell.strip():
            _raise("E_BUNDLE_SCHEMA", f"server.row_cells[{i}]: 必须已 strip")
    alias_row_hash = server.get("alias_row_hash")
    if not isinstance(alias_row_hash, str) or not HEX64_RE.fullmatch(alias_row_hash):
        _raise("E_BUNDLE_SCHEMA", "server.alias_row_hash: 必须是 64 位小写 hex")
    return server


def _validate_rollback(rollback, target_root: str, direction: str) -> dict:
    _require_object(rollback, "rollback", ROLLBACK_KEYS, code="E_BUNDLE_SCHEMA")
    required = _check_bool(rollback.get("required"), "rollback.required")
    plan = _check_text(rollback.get("plan"), "rollback.plan", min_len=0,
                       max_len=1000, allow_newline=True)
    backup_root = rollback.get("backup_root")
    restore = rollback.get("restore_commands")
    if required:
        if len(plan) < 8:
            _raise("E_ROLLBACK", "rollback.plan: required=true 时必须 8–1000 字符")
    if direction in _ROLLBACK_REQUIRED_DIRECTIONS:
        if not required:
            _raise("E_ROLLBACK", f"rollback.required: {direction} 必须为 true")
        if not plan:
            _raise("E_ROLLBACK", f"rollback.plan: {direction} 必须非空")
    if backup_root is not None:
        if not isinstance(backup_root, str):
            _raise("E_BUNDLE_SCHEMA", "rollback.backup_root: 必须是字符串或 null")
        backup_root = _norm_remote_path(backup_root, "rollback.backup_root",
                                        code="E_BUNDLE_SCHEMA")
        if not _is_under(backup_root, target_root):
            _raise("E_ROLLBACK", "rollback.backup_root: 必须位于 target_root 下")
        if backup_root == target_root:
            _raise("E_ROLLBACK", "rollback.backup_root: 不得等于 target_root")
    if direction in ("delete", "move") and backup_root is None:
        _raise("E_ROLLBACK", f"rollback.backup_root: {direction} 必须非 null")
    if restore is not None:
        if not isinstance(restore, list) or len(restore) > MAX_COMMANDS:
            _raise("E_BUNDLE_SCHEMA", "rollback.restore_commands: 最多 20 条")
        for i, cmd in enumerate(restore):
            if not isinstance(cmd, list) or not cmd or len(cmd) > MAX_TOKENS:
                _raise("E_BUNDLE_SCHEMA",
                       f"rollback.restore_commands[{i}]: 必须是 1–64 token 数组")
            for j, tok in enumerate(cmd):
                _check_token(tok, f"rollback.restore_commands[{i}][{j}]",
                             "E_BUNDLE_SCHEMA")
    return {"required": required, "plan": plan, "backup_root": backup_root,
            "restore_commands": restore}


def _validate_local_test_summary(summary) -> dict:
    _require_object(summary, "local_test", LOCAL_TEST_KEYS, code="E_BUNDLE_SCHEMA")
    tier = summary.get("tier")
    if tier not in LOCAL_TEST_TIERS:
        _raise("E_BUNDLE_SCHEMA", f"local_test.tier: 非法值 {tier!r}")
    status = summary.get("status")
    if status not in LOCAL_TEST_STATUSES:
        _raise("E_BUNDLE_SCHEMA", f"local_test.status: 非法值 {status!r}")
    untestable = summary.get("untestable")
    if not isinstance(untestable, list) or len(untestable) > 20:
        _raise("E_BUNDLE_SCHEMA", "local_test.untestable: 必须是 ≤20 的数组")
    for i, item in enumerate(untestable):
        _require_object(item, f"local_test.untestable[{i}]", UNTESTABLE_KEYS,
                        code="E_BUNDLE_SCHEMA")
        if item.get("item") not in UNTESTABLE_ITEMS:
            _raise("E_BUNDLE_SCHEMA",
                   f"local_test.untestable[{i}].item: 非法值 {item.get('item')!r}")
        for key in ("why", "risk", "remote_smoke"):
            _check_text(item.get(key), f"local_test.untestable[{i}].{key}",
                        min_len=8, max_len=500)
    return summary


def _validate_bundle_body(body: dict) -> dict:
    """§3.2 全部字段/类型/方向矩阵（不读盘、不查账本）。"""
    _require_object(body, "bundle body", BUNDLE_KEYS, code="E_BUNDLE_SCHEMA")
    bundle_id = body.get("bundle_id")
    if not isinstance(bundle_id, str) or not BUNDLE_ID_RE.fullmatch(bundle_id):
        _raise("E_BUNDLE_SCHEMA", "bundle_id: 必须匹配 ^[a-z0-9][a-z0-9-]{2,63}$")
    intent = _check_text(body.get("intent"), "intent", min_len=8, max_len=500,
                         allow_newline=True)
    if not intent.strip():
        _raise("E_BUNDLE_SCHEMA", "intent: 不得为空白")
    created = _require_iso(body.get("created_at"), "E_BUNDLE_SCHEMA", "created_at")
    expires = _require_iso(body.get("expires_at"), "E_BUNDLE_SCHEMA", "expires_at")
    expiry_class = body.get("expiry_class")
    if expiry_class not in EXPIRY_CLASSES:
        _raise("E_BUNDLE_SCHEMA", f"expiry_class: 非法值 {expiry_class!r}")
    if expires <= created:
        _raise("E_BUNDLE_SCHEMA", "expires_at: 必须晚于 created_at")
    window = expires - created
    limit = timedelta(hours=72 if expiry_class == "campaign" else 24)
    if window > limit:
        _raise("E_BUNDLE_SCHEMA",
               f"expires_at: {expiry_class} 窗口不得超过 {limit}")
    if created > _now() + timedelta(seconds=300):
        _raise("E_BUNDLE_SCHEMA", "created_at: 不得晚于 now+300s")
    direction = body.get("direction")
    if direction not in DIRECTION_SET:
        _raise("E_BUNDLE_SCHEMA", f"direction: 非法值 {direction!r}")
    _validate_server_obj(body.get("server"))
    target_root = body.get("target_root")
    if not isinstance(target_root, str):
        _raise("E_BUNDLE_SCHEMA", "target_root: 必须是字符串")
    target_root = _norm_remote_path(target_root, "target_root",
                                    code="E_BUNDLE_SCHEMA")
    if target_root != body.get("target_root"):
        _raise("E_BUNDLE_SCHEMA", "target_root: 必须是已规范化的绝对路径（无尾 /）")
    server_path = body["server"]["path"]
    if not _is_under(target_root, server_path):
        _raise("E_TARGET_ROOT", "target_root: 必须等于或位于 server.path 之下")

    payload_root = body.get("payload_root")
    payload_real = body.get("payload_root_realpath")
    if direction in _PAYLOAD_DIRECTIONS:
        if not isinstance(payload_root, str):
            _raise("E_BUNDLE_SCHEMA", f"payload_root: {direction} 必须非 null")
        _norm_local_path(payload_root, "payload_root", code="E_BUNDLE_SCHEMA")
        if not isinstance(payload_real, str):
            _raise("E_BUNDLE_SCHEMA",
                   f"payload_root_realpath: {direction} 必须非 null")
        _norm_local_path(payload_real, "payload_root_realpath",
                         code="E_BUNDLE_SCHEMA")
    else:
        if payload_root is not None or payload_real is not None:
            _raise("E_BUNDLE_SCHEMA",
                   f"payload_root/_realpath: {direction} 必须为 null")

    manifest_keys = ("payload_manifest", "payload_manifest_hash",
                     "payload_file_count", "payload_bytes",
                     "payload_remote_manifest", "payload_remote_manifest_hash")
    if direction == "upload":
        for key in manifest_keys:
            if body.get(key) is None:
                _raise("E_BUNDLE_SCHEMA", f"{key}: upload 必须非 null")
        if body["payload_manifest"] != _evidence_rel(bundle_id, "manifest.sha256"):
            _raise("E_BUNDLE_SCHEMA", "payload_manifest: 必须使用固定证据路径")
        if body["payload_remote_manifest"] != _evidence_rel(
                bundle_id, "manifest.remote.sha256"):
            _raise("E_BUNDLE_SCHEMA",
                   "payload_remote_manifest: 必须使用固定证据路径")
        if not HEX64_RE.fullmatch(str(body["payload_manifest_hash"])):
            _raise("E_BUNDLE_SCHEMA", "payload_manifest_hash: 必须是 64 位小写 hex")
        if not HEX64_RE.fullmatch(str(body["payload_remote_manifest_hash"])):
            _raise("E_BUNDLE_SCHEMA",
                   "payload_remote_manifest_hash: 必须是 64 位小写 hex")
        _check_int(body["payload_file_count"], "payload_file_count", 0,
                   MAX_PAYLOAD_FILES)
        _check_int(body["payload_bytes"], "payload_bytes", 0, MAX_PAYLOAD_BYTES)
    else:
        for key in manifest_keys:
            if body.get(key) is not None:
                _raise("E_BUNDLE_SCHEMA", f"{key}: {direction} 必须为 null")

    files_keys = ("files_file", "files_hash", "file_list_count")
    if direction in _FILES_DIRECTIONS:
        for key in files_keys:
            if body.get(key) is None:
                _raise("E_BUNDLE_SCHEMA", f"{key}: {direction} 必须非 null")
        if body["files_file"] != _evidence_rel(bundle_id, "files.json"):
            _raise("E_BUNDLE_SCHEMA", "files_file: 必须使用固定证据路径")
        if not HEX64_RE.fullmatch(str(body["files_hash"])):
            _raise("E_BUNDLE_SCHEMA", "files_hash: 必须是 64 位小写 hex")
        limit = MAX_DELETE_ENTRIES if direction == "delete" else MAX_MOVE_ENTRIES
        _check_int(body["file_list_count"], "file_list_count", 1, limit)
    else:
        for key in files_keys:
            if body.get(key) is not None:
                _raise("E_BUNDLE_SCHEMA", f"{key}: {direction} 必须为 null")

    commands_file = body.get("commands_file")
    if commands_file != _evidence_rel(bundle_id, "commands.json"):
        _raise("E_BUNDLE_SCHEMA", "commands_file: 必须使用固定证据路径")
    commands = body.get("commands")
    if not isinstance(commands, list):
        _raise("E_BUNDLE_SCHEMA", "commands: 必须是数组")
    if len(commands) > MAX_COMMANDS:
        _raise("E_LIMIT", f"commands: 命令数超过上限 {MAX_COMMANDS}")
    if not commands:
        _raise("E_BUNDLE_SCHEMA", "commands: 至少 1 条")
    for i, cmd in enumerate(commands):
        if not isinstance(cmd, list) or not cmd:
            _raise("E_BUNDLE_SCHEMA", f"commands[{i}]: 必须是非空数组")
        if len(cmd) > MAX_TOKENS:
            _raise("E_BUNDLE_SCHEMA", f"commands[{i}]: token 数超过上限 {MAX_TOKENS}")
        for j, tok in enumerate(cmd):
            if not isinstance(tok, str):
                _raise("E_BUNDLE_SCHEMA", f"commands[{i}][{j}]: 必须是字符串")
            _check_token(tok, f"commands[{i}][{j}]", "E_BUNDLE_SCHEMA")

    lt_file = body.get("local_test_file")
    lt_hash = body.get("local_test_hash")
    lt_summary = body.get("local_test")
    if direction in _LOCAL_TEST_REQUIRED_DIRECTIONS:
        if not isinstance(lt_file, str) or not isinstance(lt_hash, str) \
                or lt_summary is None:
            _raise("E_BUNDLE_SCHEMA",
                   f"local_test_file/_hash/local_test: {direction} 必填")
    if lt_file is None:
        if lt_hash is not None or lt_summary is not None:
            _raise("E_BUNDLE_SCHEMA", "local_test: file/hash/summary 必须同时为 null")
    else:
        if lt_file != _evidence_rel(bundle_id, "local-test.json"):
            _raise("E_BUNDLE_SCHEMA", "local_test_file: 必须使用固定证据路径")
        if not isinstance(lt_hash, str) or not HEX64_RE.fullmatch(lt_hash):
            _raise("E_BUNDLE_SCHEMA", "local_test_hash: 必须是 64 位小写 hex")
        _validate_local_test_summary(lt_summary)
        untestable = lt_summary["untestable"]
        if untestable:
            if body.get("residual_risk_ack") is not True:
                _raise("E_LOCAL_TEST",
                       "residual_risk_ack: untestable 非空时必须为 true")
            if not str(body.get("remote_smoke_plan") or "").strip():
                _raise("E_LOCAL_TEST",
                       "remote_smoke_plan: untestable 非空时必须非空")

    rollback = body.get("rollback")
    _validate_rollback(rollback, target_root, direction)

    job_class = body.get("job_class")
    if job_class not in JOB_CLASSES:
        _raise("E_BUNDLE_SCHEMA", f"job_class: 非法值 {job_class!r}")
    if direction == "job-start":
        if job_class not in ("smoke", "production"):
            _raise("E_BUNDLE_SCHEMA", "job_class: job-start 必须为 smoke/production")
    elif job_class != "none":
        _raise("E_BUNDLE_SCHEMA", f"job_class: {direction} 必须为 none")

    job_ids = body.get("job_ids")
    if not isinstance(job_ids, list) or len(job_ids) > MAX_JOB_IDS:
        _raise("E_BUNDLE_SCHEMA", "job_ids: 必须是 ≤100 的数组")
    for i, jid in enumerate(job_ids):
        if not isinstance(jid, str) or not JOB_ID_RE.fullmatch(jid):
            _raise("E_BUNDLE_SCHEMA", f"job_ids[{i}]: 非法作业 id")
    if direction == "job-cancel":
        if not job_ids:
            _raise("E_JOB_IDS", "job_ids: job-cancel 必须非空")
    elif job_ids:
        _raise("E_BUNDLE_SCHEMA", f"job_ids: {direction} 必须为 []")

    stop_pid = body.get("stop_pid")
    if direction == "job-stop":
        _check_int(stop_pid, "stop_pid", STOP_PID_MIN, STOP_PID_MAX)
    elif stop_pid is not None:
        _raise("E_BUNDLE_SCHEMA", f"stop_pid: {direction} 必须为 null")

    affected = body.get("affected_paths")
    if not isinstance(affected, list):
        _raise("E_BUNDLE_SCHEMA", "affected_paths: 必须是数组")
    normalized_affected: list[str] = []
    for i, path in enumerate(affected):
        if not isinstance(path, str):
            _raise("E_BUNDLE_SCHEMA", f"affected_paths[{i}]: 必须是字符串")
        normalized = _norm_remote_path(path, f"affected_paths[{i}]",
                                       code="E_BUNDLE_SCHEMA")
        if normalized != path:
            _raise("E_BUNDLE_SCHEMA",
                   f"affected_paths[{i}]: 必须是已规范化的绝对路径")
        if not _is_under(normalized, target_root):
            _raise("E_PATH_ESCAPE",
                   f"affected_paths[{i}]: 必须在 target_root 下")
        normalized_affected.append(normalized)
    if direction == "remote-modify":
        if not normalized_affected:
            _raise("E_BUNDLE_SCHEMA", "affected_paths: remote-modify 必须非空")
    elif normalized_affected:
        _raise("E_BUNDLE_SCHEMA", f"affected_paths: {direction} 必须为 []")

    depends = body.get("depends_on")
    if depends is not None:
        _require_object(depends, "depends_on", DEPENDS_KEYS,
                        code="E_BUNDLE_SCHEMA")
        if direction not in ("remote-modify", "job-start"):
            _raise("E_DEPENDS_ON", f"depends_on: {direction} 不允许声明依赖")
        if not isinstance(depends.get("bundle_id"), str) \
                or not BUNDLE_ID_RE.fullmatch(depends["bundle_id"]):
            _raise("E_DEPENDS_ON", "depends_on.bundle_id: 非法")
        if not isinstance(depends.get("bundle_hash"), str) \
                or not HEX64_RE.fullmatch(depends["bundle_hash"]):
            _raise("E_DEPENDS_ON", "depends_on.bundle_hash: 必须是 64 位小写 hex")
        if depends.get("require") != "success":
            _raise("E_DEPENDS_ON", "depends_on.require: 恒为 success")

    _check_int(body.get("max_runs"), "max_runs", 1, 5)
    if body["max_runs"] > 1 and direction not in ("upload", "download"):
        _raise("E_BUNDLE_SCHEMA",
               f"max_runs: {direction} 必须为 1（仅 upload/download 可 >1）")
    _check_text(body.get("notes"), "notes", min_len=0, max_len=2000,
                allow_newline=True)
    _check_bool(body.get("residual_risk_ack"), "residual_risk_ack")
    _check_text(body.get("remote_smoke_plan"), "remote_smoke_plan", min_len=0,
                max_len=1000, allow_newline=True)
    return body


def _validate_approval_body(body: dict) -> dict:
    _require_object(body, "approval body", APPROVAL_KEYS, code="E_APPROVAL_FIELDS")
    if body.get("status") != "approved":
        _raise("E_APPROVAL_FIELDS", "approval.status: 恒为 approved")
    if body.get("approved_by") != "user":
        _raise("E_APPROVAL_FIELDS",
               "approval.approved_by: 必须逐字为 user（agent 自批拒绝）")
    if body.get("approved_via") != "main-session-relay":
        _raise("E_APPROVAL_FIELDS",
               "approval.approved_via: 恒为 main-session-relay")
    if not isinstance(body.get("bundle_id"), str) \
            or not BUNDLE_ID_RE.fullmatch(body["bundle_id"]):
        _raise("E_APPROVAL_FIELDS", "approval.bundle_id: 非法")
    if not isinstance(body.get("bundle_hash"), str) \
            or not HEX64_RE.fullmatch(body["bundle_hash"]):
        _raise("E_APPROVAL_FIELDS", "approval.bundle_hash: 非法")
    _require_iso(body.get("approved_at"), "E_APPROVAL_FIELDS", "approval.approved_at")
    _require_iso(body.get("recorded_at"), "E_APPROVAL_FIELDS", "approval.recorded_at")
    quote = body.get("approval_quote")
    if not isinstance(quote, str) or not _is_nfc(quote):
        _raise("E_APPROVAL_FIELDS", "approval.approval_quote: 必须是 NFC 字符串")
    if len(quote) > 2000:
        _raise("E_APPROVAL_FIELDS", "approval.approval_quote: 不得超过 2000 字符")
    stripped = quote.strip()
    if not (4 <= len(stripped) <= 2000):
        _raise("E_APPROVAL_FIELDS",
               "approval.approval_quote: strip 后必须 4–2000 字符")
    for ch in quote:
        if ch == "\n":
            continue
        if CONTROL_RE.match(ch):
            _raise("E_APPROVAL_FIELDS", "approval.approval_quote: 含控制字符")
    scope = body.get("approval_scope")
    if not isinstance(scope, str) or not scope:
        _raise("E_APPROVAL_FIELDS", "approval.approval_scope: 不得为空")
    return body


def _validate_result_body(body: dict, bundle: dict, *,
                          now: datetime | None = None) -> dict:
    _require_object(body, "result body", RESULT_KEYS, code="E_RESULT_FIELDS")
    now = now or _now()
    bundle_id = bundle["bundle_id"]
    if body.get("bundle_id") != bundle_id:
        _raise("E_RESULT_FIELDS", "result.bundle_id: 与 bundle 不一致")
    if not isinstance(body.get("bundle_hash"), str) \
            or not HEX64_RE.fullmatch(body["bundle_hash"]):
        _raise("E_RESULT_FIELDS", "result.bundle_hash: 非法")
    _check_int(body.get("run_seq"), "result.run_seq", 1, bundle["max_runs"],
               code="E_RESULT_FIELDS")
    outcome = body.get("outcome")
    if outcome not in ("success", "failed"):
        _raise("E_RESULT_FIELDS", f"result.outcome: 非法值 {outcome!r}")
    exit_code = _check_int(body.get("exit_code"), "result.exit_code", 0, 255,
                           code="E_RESULT_FIELDS")
    failure_kind = body.get("failure_kind")
    if failure_kind not in FAILURE_KINDS:
        _raise("E_RESULT_FIELDS", f"result.failure_kind: 非法值 {failure_kind!r}")
    if outcome == "success":
        if exit_code != 0:
            _raise("E_RESULT_FIELDS", "result.exit_code: success 必须为 0")
        if failure_kind is not None:
            _raise("E_RESULT_FIELDS", "result.failure_kind: success 必须为 null")
    else:
        if exit_code == 0 and failure_kind is None:
            _raise("E_RESULT_FIELDS",
                   "result: failed 且 exit_code==0 时 failure_kind 必填非 null")
    n_commands = len(bundle["commands"])
    executed = _check_int(body.get("commands_executed"), "result.commands_executed",
                          0, n_commands, code="E_RESULT_FIELDS")
    if outcome == "success" and executed != n_commands:
        _raise("E_RESULT_FIELDS",
               "result.commands_executed: success 必须等于 commands 长度")
    started = _require_iso(body.get("started_at"), "E_RESULT_FIELDS",
                           "result.started_at")
    ended = _require_iso(body.get("ended_at"), "E_RESULT_FIELDS", "result.ended_at")
    if ended < started:
        _raise("E_RESULT_FIELDS", "result.ended_at: 不得早于 started_at")
    if ended > now + timedelta(seconds=300):
        _raise("E_RESULT_FIELDS", "result.ended_at: 不得晚于 now+300s")
    recorded = _require_iso(body.get("recorded_at"), "E_RESULT_FIELDS",
                            "result.recorded_at")
    if recorded > now + timedelta(seconds=300):
        _raise("E_RESULT_FIELDS", "result.recorded_at: 不得晚于 now+300s")
    if body.get("run_log") != _evidence_rel(bundle_id, "run.log"):
        _raise("E_RESULT_FIELDS", "result.run_log: 必须使用固定证据路径")
    if not isinstance(body.get("run_log_sha256"), str) \
            or not HEX64_RE.fullmatch(body["run_log_sha256"]):
        _raise("E_RESULT_FIELDS", "result.run_log_sha256: 非法")
    _check_int(body.get("run_log_bytes"), "result.run_log_bytes", 0,
               MAX_RUN_LOG_BYTES, code="E_RESULT_FIELDS")
    transcript = body.get("transcript")
    transcript_hash = body.get("transcript_sha256")
    if transcript is None:
        if transcript_hash is not None:
            _raise("E_RESULT_FIELDS",
                   "result.transcript_sha256: transcript 为 null 时必须为 null")
    else:
        if transcript != _evidence_rel(bundle_id, "transcript.txt"):
            _raise("E_RESULT_FIELDS", "result.transcript: 必须使用固定证据路径")
        if not isinstance(transcript_hash, str) or not HEX64_RE.fullmatch(transcript_hash):
            _raise("E_RESULT_FIELDS", "result.transcript_sha256: 必须非 null hex")
    received = body.get("received_manifest")
    received_hash = body.get("received_manifest_hash")
    if bundle["direction"] == "download":
        if received != _evidence_rel(bundle_id, "received.sha256"):
            _raise("E_RESULT_FIELDS", "result.received_manifest: 必须使用固定证据路径")
        if not isinstance(received_hash, str) or not HEX64_RE.fullmatch(received_hash):
            _raise("E_RESULT_FIELDS", "result.received_manifest_hash: download 必填")
    elif received is not None or received_hash is not None:
        _raise("E_RESULT_FIELDS", "result.received_manifest: 仅 download 允许")
    backup = body.get("backup_manifest")
    backup_hash = body.get("backup_manifest_hash")
    if bundle["direction"] in _FILES_DIRECTIONS:
        if outcome == "success":
            if backup != _evidence_rel(bundle_id, "backup.sha256"):
                _raise("E_RESULT_FIELDS",
                       "result.backup_manifest: success 必须使用固定证据路径")
            if not isinstance(backup_hash, str) or not HEX64_RE.fullmatch(backup_hash):
                _raise("E_RESULT_FIELDS",
                       "result.backup_manifest_hash: success 必须非 null hex")
        else:
            # failed：允许证据不完整（design §3.4）；但仍必须成对且路径固定。
            if backup is not None and backup != _evidence_rel(
                    bundle_id, "backup.sha256"):
                _raise("E_RESULT_FIELDS",
                       "result.backup_manifest: 必须使用固定证据路径或 null")
            if (backup is None) != (backup_hash is None):
                _raise("E_RESULT_FIELDS",
                       "result.backup_manifest/_hash: 必须同时为 null 或同时非 null")
            if backup_hash is not None and not HEX64_RE.fullmatch(backup_hash):
                _raise("E_RESULT_FIELDS", "result.backup_manifest_hash: 非法 hex")
    elif backup is not None or backup_hash is not None:
        _raise("E_RESULT_FIELDS", "result.backup_manifest: 仅 delete/move 允许")
    job_ids = body.get("job_ids")
    if not isinstance(job_ids, list) or len(job_ids) > MAX_JOB_IDS:
        _raise("E_RESULT_FIELDS", "result.job_ids: 必须是 ≤100 的数组")
    for i, jid in enumerate(job_ids):
        if not isinstance(jid, str) or not JOB_ID_RE.fullmatch(jid):
            _raise("E_RESULT_FIELDS", f"result.job_ids[{i}]: 非法作业 id")
    if job_ids and bundle["direction"] != "job-start":
        _raise("E_RESULT_FIELDS", "result.job_ids: 仅 job-start 可填")
    _check_text(body.get("notes"), "result.notes", min_len=0, max_len=2000,
                allow_newline=True, code="E_RESULT_FIELDS")
    return body


def validate_draft(draft: dict) -> dict:
    """§3.1 草稿封闭 schema（引擎派生键出现即拒绝；不读盘）。"""
    if not isinstance(draft, dict):
        _raise("E_BUNDLE_SCHEMA", "草稿必须是 JSON 对象")
    forbidden = set(draft) & set(DRAFT_FORBIDDEN_DERIVED)
    if forbidden:
        _raise("E_BUNDLE_SCHEMA",
               f"草稿禁止出现引擎派生键: {sorted(forbidden)}")
    unknown = set(draft) - set(DRAFT_KEYS)
    if unknown:
        _raise("E_BUNDLE_SCHEMA", f"草稿含未知键: {sorted(unknown)}")
    required = {"bundle_id", "intent", "server_code", "direction", "target_root",
                "payload_root", "created_at", "expires_at", "expiry_class",
                "max_runs", "job_class", "job_ids", "stop_pid", "affected_paths",
                "notes", "residual_risk_ack", "remote_smoke_plan"}
    missing = required - set(draft)
    if missing:
        _raise("E_BUNDLE_SCHEMA", f"草稿缺少必填键: {sorted(missing)}")
    bundle_id = draft.get("bundle_id")
    if not isinstance(bundle_id, str) or not BUNDLE_ID_RE.fullmatch(bundle_id):
        _raise("E_USAGE", "bundle_id: 必须匹配 ^[a-z0-9][a-z0-9-]{2,63}$")
    _check_text(draft.get("intent"), "intent", min_len=8, max_len=500,
                allow_newline=True)
    _check_text(draft.get("server_code"), "server_code", min_len=1, max_len=128)
    direction = draft.get("direction")
    if direction not in DIRECTION_SET:
        _raise("E_BUNDLE_SCHEMA", f"direction: 非法值 {direction!r}")
    target_root = _norm_remote_path(draft.get("target_root"), "target_root",
                                    code="E_BUNDLE_SCHEMA")
    created = _require_iso(draft.get("created_at"), "E_BUNDLE_SCHEMA", "created_at")
    expires = _require_iso(draft.get("expires_at"), "E_BUNDLE_SCHEMA", "expires_at")
    expiry_class = draft.get("expiry_class")
    if expiry_class not in EXPIRY_CLASSES:
        _raise("E_BUNDLE_SCHEMA", f"expiry_class: 非法值 {expiry_class!r}")
    if expires <= created:
        _raise("E_BUNDLE_SCHEMA", "expires_at: 必须晚于 created_at")
    if expires - created > timedelta(hours=72 if expiry_class == "campaign" else 24):
        _raise("E_BUNDLE_SCHEMA",
               f"expires_at: {expiry_class} 窗口超限")
    if created > _now() + timedelta(seconds=300):
        _raise("E_BUNDLE_SCHEMA", "created_at: 不得晚于 now+300s")
    payload_root = draft.get("payload_root")
    if direction in _PAYLOAD_DIRECTIONS:
        if not isinstance(payload_root, str):
            _raise("E_BUNDLE_SCHEMA", f"payload_root: {direction} 必须非 null")
        _norm_local_path(payload_root, "payload_root", code="E_BUNDLE_SCHEMA")
    elif payload_root is not None:
        _raise("E_BUNDLE_SCHEMA", f"payload_root: {direction} 必须为 null")
    _check_int(draft.get("max_runs"), "max_runs", 1, 5)
    if draft["max_runs"] > 1 and direction not in ("upload", "download"):
        _raise("E_BUNDLE_SCHEMA", f"max_runs: {direction} 必须为 1")
    job_class = draft.get("job_class")
    if job_class not in JOB_CLASSES:
        _raise("E_BUNDLE_SCHEMA", f"job_class: 非法值 {job_class!r}")
    if direction == "job-start":
        if job_class not in ("smoke", "production"):
            _raise("E_BUNDLE_SCHEMA", "job_class: job-start 必须为 smoke/production")
    elif job_class != "none":
        _raise("E_BUNDLE_SCHEMA", f"job_class: {direction} 必须为 none")
    job_ids = draft.get("job_ids")
    if not isinstance(job_ids, list) or len(job_ids) > MAX_JOB_IDS:
        _raise("E_BUNDLE_SCHEMA", "job_ids: 必须是 ≤100 的数组")
    for i, jid in enumerate(job_ids):
        if not isinstance(jid, str) or not JOB_ID_RE.fullmatch(jid):
            _raise("E_BUNDLE_SCHEMA", f"job_ids[{i}]: 非法作业 id")
    if direction == "job-cancel":
        if not job_ids:
            _raise("E_JOB_IDS", "job_ids: job-cancel 必须非空")
    elif job_ids:
        _raise("E_BUNDLE_SCHEMA", f"job_ids: {direction} 必须为 []")
    stop_pid = draft.get("stop_pid")
    if direction == "job-stop":
        _check_int(stop_pid, "stop_pid", STOP_PID_MIN, STOP_PID_MAX)
    elif stop_pid is not None:
        _raise("E_BUNDLE_SCHEMA", f"stop_pid: {direction} 必须为 null")
    affected = draft.get("affected_paths")
    if not isinstance(affected, list):
        _raise("E_BUNDLE_SCHEMA", "affected_paths: 必须是数组")
    for i, path in enumerate(affected):
        if not isinstance(path, str):
            _raise("E_BUNDLE_SCHEMA", f"affected_paths[{i}]: 必须是字符串")
        normalized = _norm_remote_path(path, f"affected_paths[{i}]",
                                       code="E_BUNDLE_SCHEMA")
        if not _is_under(normalized, target_root):
            _raise("E_PATH_ESCAPE", f"affected_paths[{i}]: 必须在 target_root 下")
    if direction == "remote-modify" and not affected:
        _raise("E_BUNDLE_SCHEMA", "affected_paths: remote-modify 必须非空")
    if direction != "remote-modify" and affected:
        _raise("E_BUNDLE_SCHEMA", f"affected_paths: {direction} 必须为 []")
    depends = draft.get("depends_on")
    if depends is not None:
        _require_object(depends, "depends_on", DEPENDS_KEYS,
                        code="E_BUNDLE_SCHEMA")
        if direction not in ("remote-modify", "job-start"):
            _raise("E_DEPENDS_ON", f"depends_on: {direction} 不允许声明依赖")
        if depends.get("require") != "success":
            _raise("E_DEPENDS_ON", "depends_on.require: 恒为 success")
        if not isinstance(depends.get("bundle_id"), str) \
                or not BUNDLE_ID_RE.fullmatch(depends["bundle_id"]):
            _raise("E_DEPENDS_ON", "depends_on.bundle_id: 非法")
        if not isinstance(depends.get("bundle_hash"), str) \
                or not HEX64_RE.fullmatch(depends["bundle_hash"]):
            _raise("E_DEPENDS_ON", "depends_on.bundle_hash: 非法")
    _check_text(draft.get("notes"), "notes", min_len=0, max_len=2000,
                allow_newline=True)
    _check_bool(draft.get("residual_risk_ack"), "residual_risk_ack")
    _check_text(draft.get("remote_smoke_plan"), "remote_smoke_plan", min_len=0,
                max_len=1000, allow_newline=True)
    for key in ("commands_file", "payload_manifest", "files_file",
                "local_test_file"):
        value = draft.get(key)
        if value is None:
            continue
        if not isinstance(value, str):
            _raise("E_BUNDLE_SCHEMA", f"{key}: 必须是字符串")
        fixed = {
            "commands_file": _evidence_rel(bundle_id, "commands.json"),
            "payload_manifest": _evidence_rel(bundle_id, "manifest.sha256"),
            "files_file": _evidence_rel(bundle_id, "files.json"),
            "local_test_file": _evidence_rel(bundle_id, "local-test.json"),
        }[key]
        if value != fixed:
            _raise("E_BUNDLE_SCHEMA", f"{key}: 必须等于 {fixed}")
    rollback = draft.get("rollback")
    if rollback is not None:
        _validate_rollback(rollback, target_root, direction)
    elif direction in _ROLLBACK_REQUIRED_DIRECTIONS:
        _raise("E_ROLLBACK", f"rollback: {direction} 必填")
    return draft


# ─────────────────────────────────────────────────────────────────────────────
# 证据与静态校验（S5–S12；§5.1/§6）
# ─────────────────────────────────────────────────────────────────────────────


def _read_servers_text(root: Path) -> str:
    path = Path(root) / "PhysGo" / "SERVERS.md"
    if not path.is_file():
        _raise("E_SERVER_UNKNOWN", f"SERVERS.md 不存在: {path}")
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        _raise("E_IO", f"SERVERS.md 读取失败: {exc}")


def _resolve_server_row(root: Path, code: str) -> tuple[dict, str]:
    rows, _trees, problems = servers_table.parse_topology_cells(
        _read_servers_text(root))
    if problems:
        _raise("E_SERVER_INVALID", "SERVERS.md 拓扑表解析失败: " + "; ".join(problems))
    requested = _nfc(code).strip()
    # §3.2.1：code 与拓扑行逐字相等（NFC, strip）；norm_cell 只用于 row hash。
    matches = [row for row in rows
               if _nfc(row.get("code") or "") == requested]
    if not matches:
        _raise("E_SERVER_UNKNOWN", f"拓扑表中没有代号: {code!r}")
    if len(matches) > 1:
        _raise("E_SERVER_INVALID", f"拓扑表中代号重复: {code!r}")
    row = matches[0]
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
               f"server.path 必须是绝对 /...（~/ 仅供只读巡检）: {raw_path!r}")
    normalized = _norm_remote_path(raw_path, "server.path", code="E_SERVER_INVALID")
    if not (row.get("code") or "").strip():
        _raise("E_SERVER_INVALID", "拓扑行 code 为空")
    if not (row.get("host") or "").strip():
        _raise("E_SERVER_INVALID", "拓扑行 host 为空")
    if CONTROL_RE.search(row["code"]) or CONTROL_RE.search(row["host"]):
        _raise("E_SERVER_INVALID", "拓扑行 code/host 含控制字符")
    return row, normalized


def _check_server_row(root: Path, body: dict) -> None:
    row, path = _resolve_server_row(root, body["server"]["code"])
    if _nfc(row.get("code") or "") != body["server"]["code"]:
        _raise("E_ALIAS_ROW_HASH", "拓扑行 code 与 bundle.server.code 不逐字相等")
    if list(row["cells"]) != list(body["server"]["row_cells"]):
        _raise("E_ALIAS_ROW_HASH", "拓扑行 row_cells 已变化（需重新批准）")
    digest = servers_table.row_hash(list(row["cells"]))
    if digest != body["server"]["alias_row_hash"]:
        _raise("E_ALIAS_ROW_HASH", "alias_row_hash 与当前拓扑行不符")
    if row.get("alias") != body["server"]["alias"] \
            or row.get("host") != body["server"]["host"] \
            or path != body["server"]["path"]:
        _raise("E_ALIAS_ROW_HASH", "拓扑行语义字段已变化（需重新批准）")


def _checked_project_dir(root: Path) -> Path | None:
    """PhysGo/ 本身必须是普通目录（非 symlink）；缺失返回 None。"""
    project = Path(root) / "PhysGo"
    try:
        st = os.lstat(project)
    except FileNotFoundError:
        return None
    except OSError as exc:
        _raise("E_IO", f"PhysGo/ 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        _raise("E_BUNDLE_DIR", f"PhysGo/ 必须是普通目录（非 symlink）: {project}")
    return project


def _evidence_root(root: Path, *, require: bool = False) -> Path:
    _checked_project_dir(root)
    base = Path(root) / EVIDENCE_REL
    try:
        st = os.lstat(base)
    except FileNotFoundError:
        if require:
            _raise("E_BUNDLE_DIR", f"证据根不存在: {base}")
        return base
    except OSError as exc:
        _raise("E_IO", f"证据根不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        _raise("E_BUNDLE_DIR", f"证据根必须是普通目录（非 symlink）: {base}")
    return base


def _checked_evidence_dir(root: Path, bundle_id: str, *,
                          require: bool = False) -> Path:
    target = _evidence_root(root, require=require) / bundle_id
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        if require:
            _raise("E_BUNDLE_DIR", f"证据目录不存在: {target}")
        return target  # 缺失由具体证据读取报对应拒绝码（exit 1）
    except OSError as exc:
        _raise("E_IO", f"证据目录不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        _raise("E_BUNDLE_DIR", f"证据目录必须是普通目录（非 symlink）: {target}")
    return target


def _evidence_file(root: Path, body: dict, name: str) -> Path:
    return _checked_evidence_dir(root, body["bundle_id"]) / name


def _read_evidence(root: Path, body: dict, name: str, code: str, *,
                   max_bytes: int = 64 * 1024 * 1024) -> bytes:
    """证据文件读取：lstat 必须是普通文件（symlink/目录/设备拒绝）。"""
    path = _evidence_file(root, body, name)
    _stat_regular_file(path, code, name, max_bytes)
    try:
        return path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"{name} 读取失败: {exc}")


def _check_commands_file(root: Path, body: dict) -> None:
    data = _read_evidence(root, body, "commands.json", "E_COMMANDS_FILE")
    text = _decode_evidence_text(data, "E_COMMANDS_FILE", "commands.json")
    doc = _parse_json(text, "E_COMMANDS_FILE", "commands.json")
    _node(doc, "commands.json", frozenset({"schema_version", "commands"}),
          frozenset({"schema_version", "commands"}), code="E_COMMANDS_FILE")
    if doc.get("schema_version") != 1:
        _raise("E_COMMANDS_FILE", "commands.json.schema_version 必须为 1")
    commands = _check_commands(doc.get("commands"), "commands.json.commands",
                               code="E_COMMANDS_FILE")
    if commands != body["commands"]:
        _raise("E_COMMANDS_FILE", "commands.json 与 bundle body.commands 不逐 token 相等")


# ── argv 文法（S7；§6.0） ─────────────────────────────────────────────────────


def _fail_argv(detail: str):
    _raise("E_ARGV_POLICY", detail)


def _check_blacklist_token(token: str, where: str) -> None:
    if token in GLOBAL_BLACKLIST_TOKENS:
        _fail_argv(f"{where}: 全局黑名单 token {token!r}")


def _remote_path(token: str, where: str, *, allow_trailing_slash: bool = False) -> str:
    _check_path_token(token, where, code="E_ARGV_POLICY")
    if token.endswith("/"):
        if not allow_trailing_slash:
            _fail_argv(f"{where}: 远端路径不允许尾 '/'")
        token = token[:-1]
    return _norm_remote_path(token, where, code="E_ARGV_POLICY")


def _local_path(token: str, where: str) -> str:
    _check_path_token(token, where, code="E_ARGV_POLICY")
    raw = token
    if raw.endswith("/"):
        raw = raw[:-1]
    # 词法越界（非绝对/`.`/`..`）在 S8 语义下属于 E_PATH_ESCAPE（§5.1）。
    return _norm_local_path(raw, where, code="E_PATH_ESCAPE")


def _remote_operand(token: str, alias: str, where: str) -> dict:
    if token.startswith("/"):
        path = _local_path(token, where)
        return {"side": "local", "path": path, "raw": token,
                "trailing": token.endswith("/")}
    if ":" not in token:
        _fail_argv(f"{where}: 无法判定本地/远端操作数: {token!r}")
    host, _, raw_path = token.partition(":")
    if host != alias:
        _fail_argv(f"{where}: 远端主机必须等于拓扑别名 {alias!r}（实际 {host!r}）")
    if not raw_path.startswith("/"):
        _fail_argv(f"{where}: 远端路径必须是绝对 /...")
    path = _remote_path(raw_path, where, allow_trailing_slash=True)
    return {"side": "remote", "path": path, "raw": raw_path,
            "trailing": raw_path.endswith("/")}


def _ssh_option_value(value: str, where: str) -> None:
    if any(value.startswith(prefix) for prefix in SSH_FORBIDDEN_OPTION_PREFIXES):
        _fail_argv(f"{where}: ssh -o 命中黑名单（{value.split('=', 1)[0]}）")
    if value.startswith("ConnectTimeout="):
        seconds = value.split("=", 1)[1]
        if not seconds.isdigit() or not (1 <= int(seconds) <= 60):
            _fail_argv(f"{where}: ConnectTimeout 必须在 1–60 秒")
        return
    if value in ("BatchMode=yes", "StrictHostKeyChecking=yes"):
        return
    _fail_argv(f"{where}: ssh -o 只允许 ConnectTimeout/BatchMode/StrictHostKeyChecking")


def _analyze_ssh(args: list[str], direction: str, body: dict) -> dict:
    where = "ssh"
    i = 0
    options: list[str] = []
    while i < len(args):
        token = args[i]
        if token == "-o":
            if i + 1 >= len(args):
                _fail_argv("ssh -o 缺少值")
            _ssh_option_value(args[i + 1], where)
            options.append(args[i + 1])
            i += 2
            continue
        if token.startswith("-o") and len(token) > 2:
            value = token[2:]
            _ssh_option_value(value, where)
            options.append(value)
            i += 1
            continue
        if token.startswith("-"):
            _fail_argv(f"ssh: 不允许的本地选项 {token!r}（白名单仅 -o 三项）")
        break
    if i >= len(args):
        _fail_argv("ssh 缺少目标别名")
    alias = args[i]
    ok, _reason = servers_table.validate_alias(alias)
    if not ok or alias != body["server"]["alias"]:
        _fail_argv(f"ssh 别名必须等于 body.server.alias {body['server']['alias']!r}")
    i += 1
    remote = args[i:]
    if not remote:
        _fail_argv("ssh 缺少远端命令")
    if remote[0].startswith("-"):
        _fail_argv("ssh 远端 argv 不得以 '-' 开头")
    _check_blacklist_token(remote[0], "ssh 远端命令")
    name = remote[0]
    if name not in REMOTE_ALLOWED[direction]:
        _fail_argv(f"ssh 远端命令 {name!r} 不允许用于方向 {direction}")
    remote_args = remote[1:]
    for token in remote_args:
        _check_blacklist_token(token, f"ssh {name}")
        if token.startswith("-") and name not in ("mv", "cp", "chmod", "ln", "rm",
                                                  "sha256sum", "ls", "mkdir", "test",
                                                  "kill", "sbatch", "qsub", "squeue"):
            _fail_argv(f"ssh {name}: 不允许的选项 {token!r}")
    paths, meta = _analyze_remote(name, remote_args, body, direction)
    return {"exe": "ssh", "alias": alias, "remote": name, "args": remote_args,
            "paths": paths, "local_paths": [], "meta": meta, "cmd": ["ssh", *args]}


def _analyze_remote(name: str, args: list[str], body: dict,
                    direction: str) -> tuple[list[str], dict]:
    where = f"ssh {name}"

    def path(token: str) -> str:
        return _remote_path(token, where)

    if name == "mkdir":
        i = 0
        if i < len(args) and args[i] == "-p":
            i += 1
        if len(args) - i != 1:
            _fail_argv("mkdir: 必须恰好 1 个绝对路径")
        return [path(args[i])], {"dash_p": "-p" in args}
    if name == "cp":
        i = 0
        flags: set[str] = set()
        while i < len(args) and args[i].startswith("-"):
            if args[i] not in ("-p", "--parents", "--"):
                _fail_argv(f"cp: 不允许的选项 {args[i]!r}")
            flags.add(args[i])
            i += 1
        if len(args) - i < 2:
            _fail_argv("cp: 至少 2 个绝对路径")
        srcs = [path(tok) for tok in args[i:-1]]
        dest = path(args[-1])
        return srcs + [dest], {"parents": "--parents" in flags, "posix": "-p" in flags,
                               "srcs": srcs, "dest": dest, "dashdash": "--" in flags}
    if name == "mv":
        i = 0
        flags: set[str] = set()
        while i < len(args) and args[i].startswith("-"):
            if args[i] not in ("-n", "-f", "--"):
                _fail_argv(f"mv: 不允许的选项 {args[i]!r}")
            flags.add(args[i])
            i += 1
        if len(args) - i != 2:
            _fail_argv("mv: 必须恰好 2 个绝对路径")
        if "-n" in flags and "-f" in flags:
            _fail_argv("mv: -n 与 -f 不得同时出现")
        src, dest = path(args[-2]), path(args[-1])
        return [src, dest], {"no_clobber": "-n" in flags, "force": "-f" in flags,
                             "src": src, "dest": dest}
    if name == "chmod":
        i = 0
        if i < len(args) and args[i] == "--":
            i += 1
        if len(args) - i < 2:
            _fail_argv("chmod: 模式 + ≥1 个绝对路径")
        if not MODE_RE.fullmatch(args[i]):
            _fail_argv("chmod: 模式必须为 3–4 位八进制")
        return [path(tok) for tok in args[i + 1:]], {"mode": args[i]}
    if name == "ln":
        i = 0
        symbolic = False
        while i < len(args) and args[i].startswith("-"):
            if args[i] == "-s":
                symbolic = True
            elif args[i] != "--":
                _fail_argv(f"ln: 不允许的选项 {args[i]!r}")
            i += 1
        if len(args) - i != 2:
            _fail_argv("ln: 必须恰好 2 个绝对路径")
        return [path(args[i]), path(args[i + 1])], {"symbolic": symbolic}
    if name == "rm":
        i = 0
        if i < len(args) and args[i] == "--":
            i += 1
        else:
            for tok in args:
                if tok.startswith("-"):
                    _fail_argv(f"rm: 不允许的选项 {tok!r}（必须用 -- 且无其他 flag）")
            _fail_argv("rm: 必须显式使用 --")
        if i >= len(args):
            _fail_argv("rm: 至少 1 个绝对路径")
        return [path(tok) for tok in args[i:]], {"dashdash": True}
    if name == "sha256sum":
        i = 0
        check = False
        while i < len(args) and args[i].startswith("-"):
            if args[i] == "-c":
                check = True
            elif args[i] != "--":
                _fail_argv(f"sha256sum: 不允许的选项 {args[i]!r}")
            i += 1
        if i >= len(args):
            _fail_argv("sha256sum: 至少 1 个路径")
        paths = [path(tok) for tok in args[i:]]
        if check and len(paths) != 1:
            _fail_argv("sha256sum -c: 必须恰好 1 个清单路径")
        return paths, {"check": check}
    if name == "test":
        if len(args) != 2 or args[0] not in ("-e", "-f", "-d", "-L"):
            _fail_argv("test: 必须是 -e/-f/-d/-L + 1 个绝对路径")
        return [path(args[1])], {"operator": args[0]}
    if name == "ls":
        i = 0
        while i < len(args) and args[i].startswith("-"):
            if args[i] not in ("-l", "-d", "-1"):
                _fail_argv(f"ls: 不允许的选项 {args[i]!r}")
            i += 1
        if i >= len(args):
            _fail_argv("ls: 至少 1 个绝对路径")
        return [path(tok) for tok in args[i:]], {}
    if name == "kill":
        if len(args) != 2 or args[0] != "-TERM":
            _fail_argv("kill: 只允许 -TERM <pid>")
        if not args[1].isdigit():
            _fail_argv("kill: pid 必须是整数")
        return [], {"pid": int(args[1])}
    if name in ("sbatch",):
        return _analyze_sbatch(args)
    if name in ("qsub",):
        return _analyze_qsub(args)
    if name == "squeue":
        ids: list[str] = []
        i = 0
        while i < len(args):
            token = args[i]
            if token == "-h":
                i += 1
                continue
            if token == "-j":
                if i + 1 >= len(args) or not JOB_ID_RE.fullmatch(args[i + 1]):
                    _fail_argv("squeue -j: 需要合法作业 id")
                ids.append(args[i + 1])
                i += 2
                continue
            if token.startswith("-"):
                _fail_argv(f"squeue: 不允许的选项 {token!r}")
            if not JOB_ID_RE.fullmatch(token):
                _fail_argv(f"squeue: 非法作业 id {token!r}")
            ids.append(token)
            i += 1
        if len(ids) > 1:
            _fail_argv("squeue: 最多 1 个作业 id")
        return [], {"ids": ids}
    if name == "qstat":
        if len(args) > 1 or (args and not JOB_ID_RE.fullmatch(args[0])):
            _fail_argv("qstat: 0–1 个合法作业 id")
        return [], {"ids": list(args)}
    if name in ("scancel", "qdel"):
        if not args:
            _fail_argv(f"{name}: 至少 1 个作业 id")
        for tok in args:
            if tok.startswith("-") or not JOB_ID_RE.fullmatch(tok):
                _fail_argv(f"{name}: 只允许作业 id（禁选项）")
        return [], {"ids": list(args)}
    _fail_argv(f"远端命令不在允许集: {name}")
    return [], {}


def _analyze_sbatch(args: list[str]) -> tuple[list[str], dict]:
    where = "sbatch"
    i = 0
    paths: list[str] = []
    while i < len(args) and args[i].startswith("-"):
        token = args[i]
        if token == "--parsable":
            i += 1
            continue
        for forbid in FLAG_BLACKLIST["sbatch"]:
            if token == forbid or token.startswith(forbid + "="):
                _fail_argv(f"sbatch: 黑名单选项 {token.split('=', 1)[0]}")
        m = re.fullmatch(r"--job-name=([A-Za-z0-9._-]+)", token)
        if m:
            i += 1
            continue
        m = re.fullmatch(r"--(output|error)=(.+)", token)
        if m:
            paths.append(_remote_path(m.group(2), where))
            i += 1
            continue
        if re.fullmatch(r"--time=\d{1,3}:\d{2}:\d{2}", token):
            i += 1
            continue
        m = re.fullmatch(r"--mem=(\d+)([MG]?)", token)
        if m:
            if int(m.group(1)) <= 0:
                _fail_argv("sbatch --mem: 必须为正数")
            i += 1
            continue
        m = re.fullmatch(r"--(nodes|ntasks|cpus-per-task)=(\d+)", token)
        if m:
            if not (1 <= int(m.group(2)) <= 10000):
                _fail_argv(f"sbatch --{m.group(1)}: 必须在 1–10000")
            i += 1
            continue
        if re.fullmatch(r"--array=[0-9,-]+", token):
            i += 1
            continue
        m = re.fullmatch(r"--(partition|qos)=([A-Za-z0-9._-]+)", token)
        if m:
            i += 1
            continue
        _fail_argv(f"sbatch: 不允许的选项 {token!r}")
    if i != len(args) - 1:
        _fail_argv("sbatch: 必须恰好 1 个脚本绝对路径")
    script = _remote_path(args[i], where)
    return paths + [script], {"script": script, "outputs": paths}


def _analyze_qsub(args: list[str]) -> tuple[list[str], dict]:
    where = "qsub"
    i = 0
    paths: list[str] = []
    while i < len(args) and args[i].startswith("-"):
        token = args[i]
        for forbid in FLAG_BLACKLIST["qsub"]:
            if token == forbid:
                _fail_argv(f"qsub: 黑名单选项 {token}")
        if token in ("-N", "-q", "-l"):
            if i + 1 >= len(args) or not SAFE_RE.fullmatch(args[i + 1]):
                _fail_argv(f"qsub {token}: 值必须匹配 ^[A-Za-z0-9._-]+$")
            i += 2
            continue
        if token in ("-o", "-e"):
            if i + 1 >= len(args):
                _fail_argv(f"qsub {token}: 缺少路径")
            paths.append(_remote_path(args[i + 1], where))
            i += 2
            continue
        if token == "-J":
            if i + 1 >= len(args) or not re.fullmatch(r"[0-9,-]+", args[i + 1]):
                _fail_argv("qsub -J: 只允许 0-9,-")
            i += 2
            continue
        if token == "-j":
            if i + 1 >= len(args) or args[i + 1] != "oe":
                _fail_argv("qsub -j: 只允许 oe")
            i += 2
            continue
        _fail_argv(f"qsub: 不允许的选项 {token!r}")
    if i != len(args) - 1:
        _fail_argv("qsub: 必须恰好 1 个脚本绝对路径")
    script = _remote_path(args[i], where)
    return paths + [script], {"script": script, "outputs": paths}


def _analyze_scp(args: list[str], body: dict) -> dict:
    operands: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        if token in ("-p", "-q"):
            i += 1
            continue
        if token.startswith("-"):
            _fail_argv(f"scp: 不允许的选项 {token!r}")
        operands.append(token)
        i += 1
    if len(operands) < 2:
        _fail_argv("scp: 至少 2 个操作数")
    sides = [_remote_operand(tok, body["server"]["alias"], "scp") for tok in operands]
    src_sides = {item["side"] for item in sides[:-1]}
    dest = sides[-1]
    if len(src_sides) != 1 or dest["side"] in src_sides:
        _fail_argv("scp: 必须一侧远端、一侧本地（禁止远端→远端）")
    return {"exe": "scp", "sides": sides, "srcs": sides[:-1], "dest": dest,
            "paths": [s["path"] for s in sides if s["side"] == "remote"],
            "local_paths": [s["path"] for s in sides if s["side"] == "local"],
            "meta": {}}


def _analyze_rsync(args: list[str], body: dict) -> dict:
    operands: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        if token in ("-a", "-v", "--checksum", "--numeric-ids", "--"):
            i += 1
            continue
        m = re.fullmatch(r"--timeout=(\d+)", token)
        if m:
            if not (1 <= int(m.group(1)) <= 3600):
                _fail_argv("rsync --timeout: 必须在 1–3600 秒")
            i += 1
            continue
        if token.startswith("-"):
            for forbid in FLAG_BLACKLIST["rsync"]:
                if token == forbid or token.startswith(forbid):
                    _fail_argv(f"rsync: 黑名单选项 {token.split('=', 1)[0]}")
            _fail_argv(f"rsync: 不允许的选项 {token!r}")
        operands.append(token)
        i += 1
    if len(operands) != 2:
        _fail_argv("rsync: 必须恰好 2 个操作数")
    sides = [_remote_operand(tok, body["server"]["alias"], "rsync") for tok in operands]
    if sides[0]["side"] == sides[1]["side"]:
        _fail_argv("rsync: 必须一侧远端、一侧本地（禁止远端→远端）")
    return {"exe": "rsync", "sides": sides, "src": sides[0], "dest": sides[1],
            "paths": [s["path"] for s in sides if s["side"] == "remote"],
            "local_paths": [s["path"] for s in sides if s["side"] == "local"],
            "meta": {}}


def analyze_command(cmd: list[str], direction: str, body: dict) -> dict:
    exe = cmd[0]
    if exe == "ssh":
        return _analyze_ssh(cmd[1:], direction, body)
    if exe == "scp":
        return _analyze_scp(cmd[1:], body)
    if exe == "rsync":
        return _analyze_rsync(cmd[1:], body)
    _fail_argv(f"argv[0] 只允许 ssh/scp/rsync: {exe!r}")
    return {}


def _analyses(body: dict) -> list[dict]:
    return [analyze_command(cmd, body["direction"], body)
            for cmd in body["commands"]]


def _check_argv_policy(body: dict) -> None:
    commands = body["commands"]
    if len(commands) > MAX_COMMANDS:
        _raise("E_LIMIT", f"命令数超过上限 {MAX_COMMANDS}")
    for index, cmd in enumerate(commands):
        if not cmd:
            _fail_argv(f"commands[{index}]: 空 argv")
        if len(cmd) > MAX_TOKENS:
            _raise("E_LIMIT", f"commands[{index}]: token 数超过上限 {MAX_TOKENS}")
        if cmd[0] not in ("ssh", "scp", "rsync"):
            _fail_argv(f"commands[{index}]: argv[0] 必须是 ssh/scp/rsync")
        for token in cmd:
            _check_token(token, f"commands[{index}]", "E_ARGV_POLICY")
            _check_blacklist_token(token, f"commands[{index}]")
        analyze_command(cmd, body["direction"], body)


# ── 路径包含（S8） ───────────────────────────────────────────────────────────


def _check_paths(root: Path, body: dict) -> None:
    target_root = body["target_root"]
    payload_root = body.get("payload_root")
    evidence_abs = os.path.abspath(str(Path(root) / EVIDENCE_REL / body["bundle_id"]))
    if body["direction"] in _PAYLOAD_DIRECTIONS:
        if Path(payload_root).is_symlink():
            _raise("E_PATH_CHANGED", "payload_root 不得是 symlink（TOCTOU）")
        try:
            current = str(Path(payload_root).resolve(strict=True))
        except (OSError, RuntimeError):
            _raise("E_PATH_CHANGED", "payload_root 已不可解析（可能被替换/删除）")
        if current != body["payload_root_realpath"]:
            _raise("E_PATH_CHANGED", "payload_root realpath 已变化（TOCTOU）")
    for index, analysis in enumerate(_analyses(body)):
        for remote in analysis["paths"]:
            if not _is_under(remote, target_root):
                _raise("E_PATH_ESCAPE",
                       f"commands[{index}]: 远端路径不在 target_root 下: {remote}")
        for local in analysis["local_paths"]:
            if payload_root is not None and _is_under(local, payload_root):
                continue
            if _is_under(local, evidence_abs):
                continue
            _raise("E_PATH_ESCAPE",
                   f"commands[{index}]: 本地路径不在 payload_root/证据目录下: {local}")


# ── payload 清单（S9；§6.1） ────────────────────────────────────────────────

_MANIFEST_LINE_RE = re.compile(r"^([0-9a-f]{64})  (\S+)$")


def _manifest_entries(data: bytes, code: str, what: str,
                      *, absolute: bool = False) -> list[tuple[str, str]]:
    text = _decode_evidence_text(data, code, what)
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    entries: list[tuple[str, str]] = []
    previous: bytes | None = None
    for lineno, line in enumerate(lines, 1):
        match = _MANIFEST_LINE_RE.fullmatch(line)
        if not match:
            _raise(code, f"{what} 第 {lineno} 行格式非法（要求 <64hex><SP><SP><path>）")
        digest, rel = match.groups()
        try:
            _check_path_token(rel, f"{what} 第 {lineno} 行 path", code=code)
        except GateError as exc:
            _raise(code, exc.detail)
        if absolute:
            normalized = _norm_remote_path(rel, f"{what} 第 {lineno} 行 path",
                                           code=code)
            if normalized != rel:
                _raise(code, f"{what} 第 {lineno} 行 path 必须规范化: {rel!r}")
        else:
            parts = rel.split("/")
            if rel.startswith("/") or rel.startswith("./") or any(
                    part in ("", ".", "..") for part in parts):
                _raise(code, f"{what} 第 {lineno} 行 path 非法: {rel!r}")
        encoded = rel.encode("utf-8")
        if previous is not None and encoded <= previous:
            _raise(code, f"{what}: 路径未严格升序或重复: {rel!r}")
        previous = encoded
        entries.append((digest, rel))
    return entries


def _check_payload(root: Path, body: dict) -> None:
    if body["direction"] != "upload":
        return
    payload_root = Path(body["payload_root"])
    payload_real = body["payload_root_realpath"]
    if not payload_root.is_dir() or payload_root.is_symlink():
        _raise("E_PAYLOAD_MISMATCH", "payload_root 必须存在、是目录、且不是 symlink")
    data = _read_evidence(root, body, "manifest.sha256", "E_PAYLOAD_MANIFEST")
    if sha256_hex(data) != body["payload_manifest_hash"]:
        _raise("E_PAYLOAD_MANIFEST", "manifest.sha256 原始字节 hash 与 body 不符")
    entries = _manifest_entries(data, "E_PAYLOAD_MANIFEST", "manifest.sha256")
    if len(entries) > MAX_PAYLOAD_FILES:
        _raise("E_LIMIT", f"payload 文件数超过上限 {MAX_PAYLOAD_FILES}")
    total_bytes = 0
    for digest, rel in entries:
        local = payload_root / rel
        try:
            st = os.lstat(local)
        except OSError:
            _raise("E_PAYLOAD_MISMATCH", f"payload 文件缺失: {rel}")
        if not _is_regular(st.st_mode):
            _raise("E_PAYLOAD_MISMATCH", f"payload 非普通文件（symlink/目录/设备）: {rel}")
        try:
            real = str(local.resolve(strict=True))
        except (OSError, RuntimeError):
            _raise("E_PAYLOAD_MISMATCH", f"payload 文件不可解析: {rel}")
        if not _is_under(real, payload_real):
            _raise("E_PAYLOAD_MISMATCH", f"payload 文件 realpath 逃逸: {rel}")
        file_bytes = _read_text_file(local, "E_PAYLOAD_MISMATCH", f"payload {rel}")
        if sha256_hex(file_bytes) != digest:
            _raise("E_PAYLOAD_MISMATCH", f"payload 文件 hash 与清单不符: {rel}")
        total_bytes += st.st_size
        if total_bytes > MAX_PAYLOAD_BYTES:
            _raise("E_LIMIT", "payload 总字节数超过 2 GiB")
    if len(entries) != body["payload_file_count"]:
        _raise("E_PAYLOAD_MANIFEST", "payload_file_count 与清单行数不符")
    if total_bytes != body["payload_bytes"]:
        _raise("E_PAYLOAD_MANIFEST", "payload_bytes 与清单文件字节和不符")

    remote_data = _read_evidence(root, body, "manifest.remote.sha256",
                                 "E_PAYLOAD_MANIFEST")
    if sha256_hex(remote_data) != body["payload_remote_manifest_hash"]:
        _raise("E_PAYLOAD_MANIFEST",
               "manifest.remote.sha256 原始字节 hash 与 body 不符")
    remote_entries = _manifest_entries(remote_data, "E_PAYLOAD_MANIFEST",
                                       "manifest.remote.sha256", absolute=True)
    if len(remote_entries) != len(entries):
        _raise("E_PAYLOAD_MANIFEST", "远端清单行数与本地清单不符")
    for (local_hash, rel), (remote_hash, remote_path) in zip(entries, remote_entries):
        expected = _join_remote(body["target_root"], rel)
        if remote_hash != local_hash or remote_path != expected:
            _raise("E_PAYLOAD_MANIFEST",
                   f"远端清单与映射不符: {remote_path!r} != {expected!r}")


def _is_regular(mode: int) -> bool:
    return stat.S_ISREG(mode)


def _join_remote(root: str, name: str) -> str:
    return ("" if root == "/" else root) + "/" + name


# ── files.json（S10；§6.7/§6.8） ────────────────────────────────────────────


def _read_files_doc(root: Path, body: dict) -> tuple[dict, list]:
    data = _read_evidence(root, body, "files.json", "E_FILES_FILE")
    if sha256_hex(data) != body["files_hash"]:
        _raise("E_FILES_FILE", "files.json 原始字节 hash 与 body 不符")
    text = _decode_evidence_text(data, "E_FILES_FILE", "files.json")
    doc = _parse_json(text, "E_FILES_FILE", "files.json")
    _node(doc, "files.json", frozenset({"schema_version", "kind", "entries"}),
          frozenset({"schema_version", "kind", "entries"}), code="E_FILES_FILE")
    if type(doc.get("schema_version")) is not int or doc["schema_version"] != 1:
        _raise("E_FILES_FILE", "files.json.schema_version 必须为整数 1")
    kind = doc.get("kind")
    if not isinstance(kind, str) or kind != body["direction"]:
        _raise("E_FILES_FILE", "files.json.kind 必须等于 direction")
    entries = doc.get("entries")
    if not isinstance(entries, list):
        _raise("E_FILES_FILE", "files.json.entries 必须是数组")
    return doc, entries


def _validate_files_entries(raw_entries: list, body: dict) -> list[dict]:
    """files.json 条目纯 schema/路径校验（不比对 files_hash、不校验排序）。

    供 `_load_files_entries`（S10/S11）与 `record result` 的宽松证据路径共用：
    result 不重跑 S10 hash，但条目 schema 仍必须 fail-closed。
    """
    direction = body["direction"]
    limit = MAX_DELETE_ENTRIES if direction == "delete" else MAX_MOVE_ENTRIES
    if not isinstance(raw_entries, list) or not raw_entries:
        _raise("E_FILES_FILE", "files.json.entries 不得为空")
    if len(raw_entries) > limit:
        _raise("E_LIMIT", f"files.json 条目数超过上限 {limit}")
    target_root = body["target_root"]
    rollback = body["rollback"]
    backup_root = rollback.get("backup_root")
    entries: list[dict] = []
    for index, raw in enumerate(raw_entries):
        if not isinstance(raw, dict):
            _raise("E_FILES_FILE", f"files.json.entries[{index}] 必须是对象")
        if direction == "delete":
            _require_object(raw, f"files.json.entries[{index}]",
                            frozenset({"path", "type", "backup_path"}),
                            code="E_FILES_FILE")
            path = _norm_remote_path(raw.get("path"), f"entries[{index}].path",
                                     code="E_FILES_FILE")
            if raw.get("type") != "file":
                _raise("E_DELETE_GUARD",
                       f"entries[{index}].type: v1 只允许删除普通文件")
            if not _is_under(path, target_root):
                _raise("E_PATH_ESCAPE",
                       f"entries[{index}].path 在 target_root 外: {path}")
            if path == target_root:
                _raise("E_DELETE_GUARD", "entries: 不得删除 target_root 本身")
            backup_path = raw.get("backup_path")
            if not isinstance(backup_path, str):
                _raise("E_FILES_FILE", f"entries[{index}].backup_path 必须是字符串")
            backup_path = _norm_remote_path(backup_path,
                                            f"entries[{index}].backup_path",
                                            code="E_FILES_FILE")
            if backup_root is None or backup_path != backup_root + path:
                _raise("E_DELETE_GUARD",
                       f"entries[{index}].backup_path 必须等于 backup_root + path")
            if _is_under(backup_root, path) or _is_under(path, backup_root):
                _raise("E_DELETE_GUARD",
                       f"entries[{index}]: 删除/备份路径互相覆盖")
            entries.append({"path": path, "type": "file", "backup_path": backup_path})
        else:
            _require_object(raw, f"files.json.entries[{index}]",
                            frozenset({"from", "to", "overwrite", "backup_path"}),
                            code="E_FILES_FILE")
            src = _norm_remote_path(raw.get("from"), f"entries[{index}].from",
                                    code="E_FILES_FILE")
            dest = _norm_remote_path(raw.get("to"), f"entries[{index}].to",
                                     code="E_FILES_FILE")
            overwrite = raw.get("overwrite")
            if type(overwrite) is not bool:
                _raise("E_FILES_FILE", f"entries[{index}].overwrite 必须是布尔")
            for label, value in (("from", src), ("to", dest)):
                if not _is_under(value, target_root):
                    _raise("E_PATH_ESCAPE",
                           f"entries[{index}].{label} 在 target_root 外: {value}")
                if value == target_root:
                    _raise("E_MOVE_GUARD",
                           f"entries[{index}].{label} 不得为 target_root")
            if src == dest:
                _raise("E_MOVE_GUARD", f"entries[{index}]: from 不得等于 to")
            backup_path = raw.get("backup_path")
            if overwrite:
                if not isinstance(backup_path, str):
                    _raise("E_MOVE_GUARD",
                           f"entries[{index}].backup_path: overwrite=true 必填")
                backup_path = _norm_remote_path(backup_path,
                                                f"entries[{index}].backup_path",
                                                code="E_FILES_FILE")
                if backup_root is None or backup_path != backup_root + dest:
                    _raise("E_MOVE_GUARD",
                           f"entries[{index}].backup_path 必须等于 backup_root + to")
                if _is_under(dest, backup_root):
                    _raise("E_MOVE_GUARD",
                           f"entries[{index}].to 不得位于 backup_root 下")
            elif backup_path is not None:
                _raise("E_MOVE_GUARD",
                       f"entries[{index}].backup_path: overwrite=false 必须为 null")
            entries.append({"from": src, "to": dest, "overwrite": overwrite,
                            "backup_path": backup_path})
    return entries


def _load_files_entries(root: Path, body: dict) -> list[dict]:
    direction = body["direction"]
    _doc, raw_entries = _read_files_doc(root, body)
    if len(raw_entries) != body["file_list_count"]:
        _raise("E_FILES_FILE", "file_list_count 与 files.json 条目数不符")
    entries = _validate_files_entries(raw_entries, body)
    if direction == "delete":
        ordered = [entry["path"].encode("utf-8") for entry in entries]
        keys = [entry["path"] for entry in entries]
    else:
        ordered = [entry["from"].encode("utf-8") for entry in entries]
        keys = [entry["from"] for entry in entries]
    if any(ordered[i] >= ordered[i + 1] for i in range(len(ordered) - 1)):
        _raise("E_FILES_FILE", "files.json 条目未按路径严格升序或重复")
    if len(set(keys)) != len(keys):
        _raise("E_FILES_FILE", "files.json 条目路径重复")
    if direction == "move":
        dests = [entry["to"] for entry in entries]
        if len(set(dests)) != len(dests):
            _raise("E_MOVE_GUARD", "files.json.to 重复")
    if direction == "delete":
        paths = sorted(entry["path"] for entry in entries)
        for i, left in enumerate(paths):
            for right in paths[i + 1:]:
                if _is_under(right, left):
                    _raise("E_DELETE_GUARD",
                           "entries: 不做目录删除（条目不得互为祖先/后代）")
    return entries


# ── 方向规则（S11；§6.1–§6.9） ──────────────────────────────────────────────


def _check_depends_on(root: Path, ledger: Ledger, body: dict,
                      *, require_success: bool) -> None:
    depends = body.get("depends_on")
    if depends is None:
        return
    try:
        dep_rec = _locate_bundle(ledger, depends["bundle_id"])
    except GateError as exc:
        _raise("E_DEPENDS_ON", f"依赖 bundle 不可用: {exc.detail}")
    dep_body = dep_rec["body"]
    if dep_rec.get("bundle_hash") != depends["bundle_hash"]:
        _raise("E_DEPENDS_ON", "依赖 bundle_hash 不符")
    dep_server = dep_body.get("server")
    if not isinstance(dep_server, dict) \
            or dep_server.get("code") != body["server"]["code"]:
        _raise("E_DEPENDS_ON", "依赖 bundle 的 server.code 不一致/不可解析")
    if dep_body.get("depends_on") is not None:
        _raise("E_DEPENDS_ON", "依赖链深度只允许 1（依赖方自身不得带 depends_on）")
    if require_success:
        results = _records_for(ledger, depends["bundle_id"], "result")
        outcomes = [rec["body"].get("outcome") for rec in results]
        if "success" not in outcomes or "failed" in outcomes:
            _raise("E_DEPENDS_ON", "依赖 bundle 尚无 success result（或已 failed）")


def _check_download_escape(body: dict) -> None:
    payload_real = body["payload_root_realpath"]
    for index, analysis in enumerate(_analyses(body)):
        if analysis["exe"] == "ssh":
            continue
        dest = analysis["dest"]
        if dest["side"] != "local":
            _fail_argv(f"commands[{index}]: 传输目的地必须是本地")
        dest_path = dest["path"]
        if analysis["exe"] == "scp" and dest_path == payload_real:
            _raise("E_DOWNLOAD_ESCAPE", "scp 目标必须严格位于 payload_root 内")
        target = Path(dest_path)
        if target.is_symlink():
            _raise("E_DOWNLOAD_ESCAPE", f"下载目标已是 symlink: {dest_path}")
        try:
            resolved = str(target.resolve(strict=False))
        except (OSError, RuntimeError):
            _raise("E_DOWNLOAD_ESCAPE", f"下载目标不可解析: {dest_path}")
        if not (resolved == payload_real or _is_under(resolved, payload_real)):
            _raise("E_DOWNLOAD_ESCAPE",
                   f"下载目标 realpath 逃逸 payload_root: {dest_path} → {resolved}")
        if analysis["exe"] == "scp" and resolved == payload_real:
            _raise("E_DOWNLOAD_ESCAPE", "scp 目标必须严格位于 payload_root 内")


def _check_upload_rules(root: Path, body: dict) -> None:
    analyses = _analyses(body)
    target_root = body["target_root"]
    payload_root = body["payload_root"]
    payload_real = body["payload_root_realpath"]
    manifest_remote = _join_remote(
        target_root, f".physgo-manifest-{body['bundle_id']}.sha256")
    manifest_local = os.path.abspath(str(Path(root) / _evidence_rel(
        body["bundle_id"], "manifest.remote.sha256")))
    if len(analyses) < 2:
        _fail_argv("upload: 至少需要传输命令与远端 hash 校验命令")
    last, second = analyses[-1], analyses[-2]
    if last["exe"] != "ssh" or last.get("remote") != "sha256sum" \
            or not last["meta"].get("check") or last["paths"] != [manifest_remote]:
        _fail_argv("upload: 最后一条必须是 ssh ... sha256sum -c <远端清单>")
    if second["exe"] != "ssh" or second.get("remote") != "sha256sum" \
            or second["meta"].get("check") or second["paths"] != [manifest_remote]:
        _fail_argv("upload: 倒数第二条必须是 ssh ... sha256sum <远端清单>")
    manifest_rels = {rel for _digest, rel in _manifest_entries(
        _read_evidence(root, body, "manifest.sha256", "E_PAYLOAD_MANIFEST"),
        "E_PAYLOAD_MANIFEST", "manifest.sha256")}
    transfers: list[tuple[int, dict]] = []
    manifest_scp: list[int] = []
    for index, analysis in enumerate(analyses):
        if analysis["exe"] not in ("scp", "rsync"):
            continue
        if analysis["exe"] == "scp" and analysis["srcs"][0]["side"] == "local" \
                and len(analysis["srcs"]) == 1 \
                and analysis["srcs"][0]["path"] == manifest_local \
                and analysis["dest"]["side"] == "remote" \
                and analysis["dest"]["path"] == manifest_remote:
            manifest_scp.append(index)
            continue
        transfers.append((index, analysis))
    if len(manifest_scp) != 1:
        _fail_argv("upload: 必须有恰好一条 scp 发送远端清单")
    if len(transfers) != 1:
        _fail_argv("upload: 必须有恰好一条载荷传输命令（rsync 或 scp）")
    transfer_index, transfer = transfers[0]
    if transfer_index >= len(analyses) - 2:
        _fail_argv("upload: 载荷传输必须早于远端清单校验")
    if manifest_scp[0] >= len(analyses) - 2:
        _fail_argv("upload: 远端清单 scp 必须早于 hash 校验")
    mkdir_indices: list[int] = []
    for index, analysis in enumerate(analyses):
        if analysis["exe"] == "ssh" and analysis.get("remote") == "mkdir":
            if analysis["paths"] != [target_root]:
                _fail_argv("upload: mkdir 只允许 target_root")
            mkdir_indices.append(index)
    if mkdir_indices and max(mkdir_indices) > transfer_index:
        _fail_argv("upload: mkdir 必须早于任何写入 target_root 的传输命令")
    if transfer["exe"] == "rsync":
        src, dest = transfer["src"], transfer["dest"]
        if src["side"] != "local" or dest["side"] != "remote":
            _fail_argv("upload: rsync 必须是本地源 → 远端目标")
        if src["path"] != payload_root or not src["trailing"]:
            _fail_argv("upload: rsync 源必须是 payload_root 且以 / 结尾")
        if dest["path"] != target_root or not dest["trailing"]:
            _fail_argv("upload: rsync 目标必须恰好是 target_root + '/'")
    else:
        if transfer["dest"]["side"] != "remote" \
                or transfer["dest"]["raw"] != _join_remote(target_root, ""):
            _fail_argv("upload: scp 目标必须恰好是 target_root + '/'")
        for src in transfer["srcs"]:
            if src["side"] != "local":
                _fail_argv("upload: scp 源必须是本地文件")
            try:
                parent_real = str(Path(src["path"]).parent.resolve(strict=True))
            except (OSError, RuntimeError):
                _raise("E_PAYLOAD_MISMATCH", f"scp 源不可解析: {src['path']}")
            if parent_real != payload_real:
                _fail_argv(
                    "upload: scp 仅用于 payload_root 顶层文件（多级目录用 rsync）")
            if _is_under(src["path"], payload_root):
                rel = src["path"][len(payload_root):].lstrip("/")
            else:
                rel = ""
            if not rel or "/" in rel:
                _fail_argv("upload: scp 仅用于 relpath 不含 / 的文件")
            if rel not in manifest_rels:
                _raise("E_PAYLOAD_MISMATCH",
                       f"upload: scp 源不在 manifest 中: {rel}")
            try:
                src_st = os.lstat(src["path"])
            except OSError:
                _raise("E_PAYLOAD_MISMATCH", f"scp 源不存在: {rel}")
            if not _is_regular(src_st.st_mode):
                _raise("E_PAYLOAD_MISMATCH",
                       f"scp 源必须是普通文件（symlink/目录拒绝）: {rel}")
            try:
                src_real = str(Path(src["path"]).resolve(strict=True))
            except (OSError, RuntimeError):
                _raise("E_PAYLOAD_MISMATCH", f"scp 源不可解析: {rel}")
            if not _is_under(src_real, payload_real):
                _raise("E_PAYLOAD_MISMATCH",
                       f"scp 源 realpath 逃逸 payload_root: {rel}")
    for analysis in analyses:
        if analysis["exe"] == "ssh" and analysis.get("remote") not in REMOTE_ALLOWED["upload"]:
            _fail_argv("upload: 远端命令不在允许集")


def _check_download_rules(body: dict) -> None:
    for index, analysis in enumerate(_analyses(body)):
        if analysis["exe"] not in ("scp", "rsync"):
            continue
        dest = analysis["dest"]
        if dest["side"] != "local":
            _fail_argv(f"commands[{index}]: 下载目的必须在本地")
        if analysis["exe"] == "rsync" and dest["path"] == body["payload_root"] \
                and not dest["trailing"]:
            _fail_argv("download: rsync 同步到 payload_root 根本身时必须以 / 结尾")
    _check_download_escape(body)


def _check_remote_modify_rules(body: dict) -> None:
    affected = set(body["affected_paths"])
    backup_root = body["rollback"]["backup_root"]
    target_root = body["target_root"]

    def allowed(path: str) -> bool:
        # backup_root 目录本身永不可作为写 operand（只能写其下备份文件）。
        return path in affected or (_is_under(path, backup_root)
                                    and path != backup_root)

    analyses = _analyses(body)
    backup_cps: list[tuple[int, set[str]]] = []
    cp_writes: list[tuple[int, set[str], str]] = []
    mv_writes: list[tuple[int, str, str]] = []
    chmod_ops: list[tuple[int, str]] = []
    for index, analysis in enumerate(analyses):
        if analysis["exe"] != "ssh":
            _fail_argv("remote-modify: 只允许 ssh 远端命令")
        name = analysis.get("remote")
        meta = analysis["meta"]
        if name == "cp":
            if meta.get("parents"):
                _fail_argv("remote-modify: cp 不允许 --parents（仅 delete/move 备份）")
            if not meta.get("posix"):
                _fail_argv("remote-modify: cp 必须带 -p（备份/覆盖需保留元数据）")
            srcs = set(meta["srcs"])
            dest = meta["dest"]
            if dest == backup_root:
                _fail_argv("remote-modify: cp 目标不得是 backup_root 目录本身")
            for path in srcs | {dest}:
                if not allowed(path):
                    _fail_argv(
                        f"remote-modify: cp operand 必须是 affected_paths 或备份路径: {path}")
            if _is_under(dest, backup_root):
                if len(srcs) != 1:
                    _fail_argv("remote-modify: 备份 cp 必须恰好 1 个源")
                src = next(iter(srcs))
                if dest != backup_root + src:
                    _fail_argv(
                        "remote-modify: 备份 cp 目标必须等于 backup_root + 源路径")
                if not srcs <= affected:
                    _fail_argv("remote-modify: 备份 cp 的源必须是 affected_paths")
                backup_cps.append((index, srcs))
            cp_writes.append((index, srcs, dest))
        elif name == "mv":
            src, dest = meta["src"], meta["dest"]
            if dest == backup_root or _is_under(dest, backup_root):
                _fail_argv(
                    "remote-modify: mv 目标不得位于 backup_root 下（备份只能由 cp 创建）")
            for path in (src, dest):
                if not allowed(path):
                    _fail_argv(
                        f"remote-modify: mv operand 必须是 affected_paths 或备份路径: {path}")
            mv_writes.append((index, src, dest))
        elif name == "chmod":
            for path in analysis["paths"]:
                if not allowed(path):
                    _fail_argv(
                        f"remote-modify: chmod operand 必须是 affected_paths 或备份路径: {path}")
                chmod_ops.append((index, path))
        elif name == "ln":
            for path in analysis["paths"]:
                if not allowed(path):
                    _fail_argv(
                        f"remote-modify: ln operand 必须是 affected_paths 或备份路径: {path}")
            link_dest = analysis["paths"][1]
            if link_dest == backup_root or _is_under(link_dest, backup_root):
                _fail_argv(
                    "remote-modify: ln 目标不得位于 backup_root 下（备份只能由 cp 创建）")
        elif name == "mkdir":
            for path in analysis["paths"]:
                if not _is_under(path, target_root):
                    _raise("E_PATH_ESCAPE", f"remote-modify: mkdir 越界: {path}")

    def has_backup(index: int, path: str) -> bool:
        return any(cp_index < index and path in srcs
                   for cp_index, srcs in backup_cps)

    for index, src, dest in mv_writes:
        if src in affected and not has_backup(index, src):
            _fail_argv(
                f"remote-modify: mv 源 {src} 之前缺少 cp -p 备份（backup_root 下）")
        if dest in affected and dest != src and not has_backup(index, dest):
            _fail_argv(
                f"remote-modify: mv 覆盖目标 {dest} 之前缺少 cp -p 备份")
    for index, path in chmod_ops:
        if path in affected and not has_backup(index, path):
            _fail_argv(
                f"remote-modify: chmod {path} 之前缺少 cp -p 备份（backup_root 下）")
    for index, srcs, dest in cp_writes:
        if dest in affected and not has_backup(index, dest):
            _fail_argv(f"remote-modify: 覆盖 affected_paths 前缺少备份: {dest}")


def _check_job_start_rules(body: dict) -> None:
    submits: list[tuple[str, ...]] = []
    for analysis in _analyses(body):
        if analysis["exe"] != "ssh":
            _fail_argv("job-start: 只允许 ssh 远端命令")
        if analysis.get("remote") in ("sbatch", "qsub"):
            submits.append(tuple(analysis["cmd"]))
        elif analysis.get("remote") not in ("squeue", "qstat"):
            _fail_argv("job-start: 只允许提交/只读队列命令")
    if not submits:
        _fail_argv("job-start: 至少一条提交命令")
    if len(set(submits)) != len(submits):
        _fail_argv("job-start: 不允许重复提交同一脚本")
    if body["job_ids"]:
        _fail_argv("job-start: bundle.job_ids 必须为空")


def _check_job_stop_rules(body: dict) -> None:
    kills = []
    for analysis in _analyses(body):
        if analysis["exe"] != "ssh":
            _fail_argv("job-stop: 只允许 ssh 远端命令")
        if analysis.get("remote") == "kill":
            kills.append(analysis)
    if len(kills) != 1:
        _fail_argv("job-stop: 必须恰好一条 kill 命令")
    if kills[0]["meta"].get("pid") != body["stop_pid"]:
        _fail_argv("job-stop: kill pid 必须等于 body.stop_pid")


def _check_job_cancel_rules(body: dict) -> None:
    expected = set(body["job_ids"])
    seen: set[str] = set()
    has_cancel = False
    for analysis in _analyses(body):
        if analysis["exe"] != "ssh":
            _fail_argv("job-cancel: 只允许 ssh 远端命令")
        name = analysis.get("remote")
        if name in ("scancel", "qdel"):
            has_cancel = True
            for jid in analysis["meta"]["ids"]:
                if jid not in expected:
                    _raise("E_JOB_IDS", f"取消集合超出冻结清单: {jid}")
                seen.add(jid)
        elif name not in ("squeue", "qstat"):
            _fail_argv("job-cancel: 只允许取消/只读队列命令")
    if not has_cancel or seen != expected:
        _raise("E_JOB_IDS",
               f"取消 operand 集合必须恰好等于 job_ids（缺 {sorted(expected - seen)}）")


def _phase_indices(analyses: list[dict], *, remote: str,
                   check: bool | None = None, parents: bool | None = None) -> list[tuple[int, dict]]:
    out = []
    for index, analysis in enumerate(analyses):
        if analysis["exe"] != "ssh" or analysis.get("remote") != remote:
            continue
        if check is not None and analysis["meta"].get("check") is not check:
            continue
        if parents is not None and analysis["meta"].get("parents") is not parents:
            continue
        out.append((index, analysis))
    return out


def _check_delete_rules(root: Path, body: dict) -> None:
    entries = _load_files_entries(root, body)
    paths = {entry["path"] for entry in entries}
    backups = {entry["backup_path"] for entry in entries}
    backup_root = body["rollback"]["backup_root"]
    analyses = _analyses(body)
    for analysis in analyses:
        if analysis["exe"] != "ssh":
            _fail_argv("delete: 只允许 ssh 远端命令")
    prehash = [(i, a) for i, a in _phase_indices(analyses, remote="sha256sum",
                                                 check=False)]
    backup_hash = [(i, a) for i, a in _phase_indices(analyses, remote="sha256sum",
                                                     check=False)]
    cps = [(i, a) for i, a in _phase_indices(analyses, remote="cp",
                                             parents=True)]
    if any(a["exe"] == "ssh" and a.get("remote") == "cp" and not a["meta"].get("parents")
           for a in analyses):
        _fail_argv("delete: cp 必须是 --parents 备份命令")
    rm_cmds = [(i, a) for i, a in _phase_indices(analyses, remote="rm")]
    mkdirs = [(i, a) for i, a in _phase_indices(analyses, remote="mkdir")]
    hashed_paths: set[str] = set()
    for _index, analysis in prehash:
        hashed_paths.update(analysis["paths"])
    if not paths <= hashed_paths:
        _fail_argv("delete: 缺少覆盖全部 path 的预哈希 sha256sum")
    if not cps:
        _fail_argv("delete: 缺少 cp -p --parents 备份命令")
    cp_paths: set[str] = set()
    for _index, analysis in cps:
        if not analysis["meta"].get("posix"):
            _fail_argv("delete: 备份 cp 必须带 -p")
        if analysis["meta"]["dest"] != backup_root:
            _fail_argv("delete: 备份 cp 目标必须等于 backup_root")
        if len(analysis["meta"]["srcs"]) > MAX_CP_SOURCES:
            _raise("E_LIMIT", f"delete: 单条 cp 源文件超过 {MAX_CP_SOURCES}")
        cp_paths.update(analysis["meta"]["srcs"])
    if cp_paths != paths:
        _fail_argv("delete: 备份 cp 源集合必须恰好覆盖全部 path")
    backup_hashed: set[str] = set()
    for _index, analysis in backup_hash:
        if set(analysis["paths"]) & backups:
            backup_hashed.update(set(analysis["paths"]) & backups)
    if not backups <= backup_hashed:
        _fail_argv("delete: 缺少覆盖全部 backup_path 的备份后 sha256sum")
    if not rm_cmds:
        _fail_argv("delete: 缺少 rm 命令")
    rm_paths: set[str] = set()
    for _index, analysis in rm_cmds:
        rm_paths.update(analysis["paths"])
    if rm_paths != paths:
        _raise("E_DELETE_GUARD",
               "delete: rm operand 并集必须恰好等于 path 集合")
    prehash_indices = [i for i, a in _phase_indices(analyses, remote="sha256sum",
                                                    check=False)
                       if set(a["paths"]) & paths]
    backup_hash_indices = [i for i, a in _phase_indices(analyses, remote="sha256sum",
                                                        check=False)
                           if set(a["paths"]) & backups]
    cp_indices = [i for i, _a in cps]
    rm_indices = [i for i, _a in rm_cmds]
    if prehash_indices and max(prehash_indices) > min(cp_indices):
        _fail_argv("delete: 预哈希必须早于备份 cp")
    if max(cp_indices) > min(backup_hash_indices):
        _fail_argv("delete: 备份后校验必须晚于备份 cp")
    if max(backup_hash_indices) > min(rm_indices):
        _fail_argv("delete: rm 必须晚于备份后校验")
    for index, analysis in mkdirs:
        if analysis["paths"] != [backup_root]:
            _fail_argv("delete: mkdir 只允许 backup_root")
        if index > min(cp_indices):
            _fail_argv("delete: mkdir 必须早于备份 cp")


def _check_move_rules(root: Path, body: dict) -> None:
    entries = _load_files_entries(root, body)
    backup_root = body["rollback"]["backup_root"]
    analyses = _analyses(body)
    for analysis in analyses:
        if analysis["exe"] != "ssh":
            _fail_argv("move: 只允许 ssh 远端命令")
    froms = {entry["from"] for entry in entries}
    backups = {entry["backup_path"] for entry in entries if entry["backup_path"]}
    targets = {entry["to"] for entry in entries}
    prehash = [(i, a) for i, a in _phase_indices(analyses, remote="sha256sum",
                                                 check=False)]
    mv_cmds = [(i, a) for i, a in _phase_indices(analyses, remote="mv")]
    cps = [(i, a) for i, a in _phase_indices(analyses, remote="cp", parents=True)]
    if any(a["exe"] == "ssh" and a.get("remote") == "cp" and not a["meta"].get("parents")
           for a in analyses):
        _fail_argv("move: cp 必须是 --parents 备份命令")
    mkdirs = [(i, a) for i, a in _phase_indices(analyses, remote="mkdir")]
    prehash_paths: set[str] = set()
    for _index, analysis in prehash:
        prehash_paths.update(analysis["paths"])
    if not froms <= prehash_paths:
        _fail_argv("move: 缺少覆盖全部 from 的预哈希 sha256sum")
    if len(mv_cmds) != len(entries):
        _raise("E_MOVE_GUARD", "move: mv 命令数必须与 entries 数一一对应")
    pairs = {(a["meta"]["src"], a["meta"]["dest"]) for _i, a in mv_cmds}
    if pairs != {(entry["from"], entry["to"]) for entry in entries}:
        _raise("E_MOVE_GUARD", "move: mv 源/目标与 files.json 条目不一一对应")
    for _index, analysis in mv_cmds:
        for entry in entries:
            if analysis["meta"]["src"] != entry["from"]:
                continue
            flag_ok = (analysis["meta"]["force"] if entry["overwrite"]
                       else analysis["meta"]["no_clobber"])
            if not flag_ok:
                _fail_argv("move: mv flag 必须与 overwrite 声明一致（-f/-n）")
    overwrite_entries = [entry for entry in entries if entry["overwrite"]]
    cp_paths: set[str] = set()
    for _index, analysis in cps:
        if analysis["meta"]["dest"] != backup_root:
            _fail_argv("move: 备份 cp 目标必须等于 backup_root")
        if not analysis["meta"].get("posix"):
            _fail_argv("move: 备份 cp 必须带 -p")
        cp_paths.update(analysis["meta"]["srcs"])
    if overwrite_entries:
        expected_cp = {entry["to"] for entry in overwrite_entries}
        if cp_paths != expected_cp:
            _raise("E_MOVE_GUARD",
                   "move: overwrite=true 的条目必须有对应备份 cp（源=to）")
        backup_hashed: set[str] = set()
        for _index, analysis in prehash:
            backup_hashed.update(set(analysis["paths"]) & backups)
        if not backups <= backup_hashed:
            _fail_argv("move: 缺少覆盖全部 backup_path 的备份后 sha256sum")
    elif cps:
        _fail_argv("move: 无 overwrite 条目时不应出现备份 cp")
    cp_indices = [i for i, _a in cps]
    mv_indices = [i for i, _a in mv_cmds]
    if cp_indices and max(cp_indices) > min(mv_indices):
        _fail_argv("move: 备份 cp 必须早于所有 mv")
    if prehash and max(i for i, a in prehash if set(a["paths"]) & (froms | targets)) \
            > (min(cp_indices + mv_indices) if cp_indices or mv_indices else 0):
        _fail_argv("move: 预哈希必须早于任何 cp/mv")
    if overwrite_entries:
        backup_hash_indices = [i for i, a in prehash if set(a["paths"]) & backups]
        if cp_indices and backup_hash_indices and max(cp_indices) > min(backup_hash_indices):
            _fail_argv("move: 备份后校验必须晚于备份 cp")
        if backup_hash_indices and mv_indices and max(backup_hash_indices) > min(mv_indices):
            _fail_argv("move: 备份后校验必须早于 mv")
    for index, analysis in mkdirs:
        if analysis["paths"] != [backup_root]:
            _fail_argv("move: mkdir 只允许 backup_root")
        if cp_indices and index > min(cp_indices):
            _fail_argv("move: mkdir 必须早于备份 cp")


# ── local_test（S12；§6.10） ────────────────────────────────────────────────


def _parse_local_test_doc(data: bytes, code: str, what: str,
                          bundle_id: str) -> dict:
    text = _decode_evidence_text(data, code, what)
    doc = _parse_json(text, code, what)
    _node(doc, what, frozenset({"schema_version", "tier", "status", "tested_at",
                                 "checks", "untestable", "notes"}),
          frozenset({"schema_version", "tier", "status", "tested_at", "checks",
                     "untestable", "notes"}), code=code)
    if doc.get("schema_version") != 1:
        _raise(code, f"{what}.schema_version 必须为 1")
    if doc.get("tier") not in LOCAL_TEST_TIERS:
        _raise(code, f"{what}.tier 非法: {doc.get('tier')!r}")
    status = doc.get("status")
    if status not in LOCAL_TEST_STATUSES:
        _raise(code, f"{what}.status 非法: {status!r}")
    tested = _require_iso(doc.get("tested_at"), code, f"{what}.tested_at")
    if tested > _now() + timedelta(seconds=300):
        _raise(code, f"{what}.tested_at 不得晚于 now+300s")
    checks = doc.get("checks")
    if not isinstance(checks, list) or len(checks) > 50:
        _raise(code, f"{what}.checks 必须是 ≤50 的数组")
    names: set[str] = set()
    for index, check in enumerate(checks):
        _node(check, f"{what}.checks[{index}]",
              frozenset({"name", "kind", "exit_code", "log", "note"}),
              frozenset({"name", "kind", "exit_code", "log", "note"}), code=code)
        name = check.get("name")
        if not isinstance(name, str) or not CHECK_NAME_RE.fullmatch(name):
            _raise(code, f"{what}.checks[{index}].name 非法")
        if name in names:
            _raise(code, f"{what}.checks: name 重复: {name}")
        names.add(name)
        if check.get("kind") not in CHECK_KINDS:
            _raise(code, f"{what}.checks[{index}].kind 非法")
        _check_int(check.get("exit_code"), f"{what}.checks[{index}].exit_code", 0,
                   255, code=code)
        log = check.get("log")
        if log is not None:
            if not isinstance(log, str):
                _raise(code, f"{what}.checks[{index}].log 必须是字符串或 null")
            expected = _evidence_rel(bundle_id, f"local-test/{name}.log")
            if log != expected:
                _raise(code, f"{what}.checks[{index}].log 必须是 {expected}")
        note = check.get("note", "")
        if not isinstance(note, str):
            _raise(code, f"{what}.checks[{index}].note 必须是字符串")
    if status == "pass":
        if not checks or any(check["exit_code"] != 0 for check in checks):
            _raise(code, f"{what}: status=pass 要求 checks 非空且全部 exit 0")
    elif status == "fail":
        if not any(check["exit_code"] != 0 for check in checks):
            _raise(code, f"{what}: status=fail 要求至少一项 exit 非 0")
    elif checks:
        _raise(code, f"{what}: status=not_run 要求 checks 为空")
    untestable = doc.get("untestable")
    if not isinstance(untestable, list) or len(untestable) > 20:
        _raise(code, f"{what}.untestable 必须是 ≤20 的数组")
    for index, item in enumerate(untestable):
        _node(item, f"{what}.untestable[{index}]", UNTESTABLE_KEYS,
              UNTESTABLE_KEYS, code=code)
        if item.get("item") not in UNTESTABLE_ITEMS:
            _raise(code, f"{what}.untestable[{index}].item 非法")
        for key in ("why", "risk", "remote_smoke"):
            _check_text(item.get(key), f"{what}.untestable[{index}].{key}",
                        min_len=8, max_len=500, code=code)
    notes = doc.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 2000:
        _raise(code, f"{what}.notes 必须是 ≤2000 字符的字符串")
    return doc


def _local_test_summary(doc: dict) -> dict:
    return {"tier": doc["tier"], "status": doc["status"],
            "untestable": doc["untestable"]}


def _check_local_test(root: Path, body: dict) -> None:
    direction = body["direction"]
    lt_file = body.get("local_test_file")
    if lt_file is None:
        if direction in _LOCAL_TEST_REQUIRED_DIRECTIONS:
            _raise("E_LOCAL_TEST", f"{direction} 必须有 local-test.json（status=pass）")
        return
    data = _read_evidence(root, body, "local-test.json", "E_LOCAL_TEST")
    if sha256_hex(data) != body["local_test_hash"]:
        _raise("E_LOCAL_TEST", "local-test.json 原始字节 hash 与 body 不符")
    what = "local-test.json"
    doc = _parse_local_test_doc(data, "E_LOCAL_TEST", what, body["bundle_id"])
    if _local_test_summary(doc) != body["local_test"]:
        _raise("E_LOCAL_TEST", "local_test 摘要与 local-test.json 不逐字段相等")
    status = doc["status"]
    if direction in _LOCAL_TEST_REQUIRED_DIRECTIONS:
        if status != "pass":
            _raise("E_LOCAL_TEST", f"{direction} 要求 local_test.status == pass")
    elif status not in ("pass", "not_run"):
        _raise("E_LOCAL_TEST", f"{direction} 只允许 pass/not_run")
    if direction == "job-start" and body["job_class"] == "production":
        if doc["tier"] not in ("remote_smoked", "production_proven"):
            _raise("E_LOCAL_TEST",
                   "job-start production 拒绝 local_only（需 remote_smoked/production_proven）")


def _check_restore_commands(root: Path, body: dict) -> None:
    """§3.2.3：restore_commands 按 §6.0 全量校验（黑名单/别名/命令集/路径包含）。"""
    restore = body["rollback"].get("restore_commands")
    if not restore:
        return
    target_root = body["target_root"]
    payload_root = body.get("payload_root")
    evidence_abs = os.path.abspath(str(Path(root) / EVIDENCE_REL / body["bundle_id"]))
    for index, cmd in enumerate(restore):
        where = f"rollback.restore_commands[{index}]"
        if not isinstance(cmd, list) or not cmd:
            _raise("E_BUNDLE_SCHEMA", f"{where}: 必须是非空 argv")
        for token in cmd:
            _check_token(token, where, "E_BUNDLE_SCHEMA")
            _check_blacklist_token(token, where)
        analysis = analyze_command(cmd, "restore", body)
        if analysis["exe"] == "ssh" and analysis.get("remote") == "cp" \
                and analysis["meta"].get("parents"):
            _fail_argv(f"{where}: restore 的 cp 不允许 --parents（仅 delete/move 备份）")
        for remote in analysis["paths"]:
            # 严格在 target_root 下：恢复不得作用于根本身/其祖先（与 delete/move 保护一致）。
            if remote == target_root or not _is_under(remote, target_root):
                _raise("E_PATH_ESCAPE",
                       f"{where}: 远端路径必须严格在 target_root 下: {remote}")
        for local in analysis["local_paths"]:
            if payload_root is not None and _is_under(local, payload_root):
                continue
            if _is_under(local, evidence_abs):
                continue
            _raise("E_PATH_ESCAPE",
                   f"{where}: 本地路径不在 payload_root/证据目录下: {local}")


def _check_direction_rules(root: Path, ledger: Ledger, body: dict, *,
                           require_dep_success: bool) -> None:
    direction = body["direction"]
    rollback = body["rollback"]
    if direction in _ROLLBACK_REQUIRED_DIRECTIONS:
        if not rollback.get("required"):
            _raise("E_ROLLBACK", f"{direction}: rollback.required 必须为 true")
        if not str(rollback.get("plan") or "").strip():
            _raise("E_ROLLBACK", f"{direction}: rollback.plan 不得为空")
    _check_restore_commands(root, body)
    _check_depends_on(root, ledger, body, require_success=require_dep_success)
    if direction == "upload":
        _check_upload_rules(root, body)
    elif direction == "download":
        _check_download_rules(body)
    elif direction == "remote-modify":
        _check_remote_modify_rules(body)
    elif direction == "job-start":
        _check_job_start_rules(body)
    elif direction == "job-stop":
        _check_job_stop_rules(body)
    elif direction == "job-cancel":
        _check_job_cancel_rules(body)
    elif direction == "delete":
        _check_delete_rules(root, body)
    elif direction == "move":
        _check_move_rules(root, body)


# ─────────────────────────────────────────────────────────────────────────────
# 证据读取辅助（record 构造 body 用）
# ─────────────────────────────────────────────────────────────────────────────


def _read_commands_commands(root: Path, bundle_id: str) -> list[list[str]]:
    data = _read_evidence(root, {"bundle_id": bundle_id}, "commands.json",
                          "E_COMMANDS_FILE")
    text = _decode_evidence_text(data, "E_COMMANDS_FILE", "commands.json")
    doc = _parse_json(text, "E_COMMANDS_FILE", "commands.json")
    _node(doc, "commands.json", frozenset({"schema_version", "commands"}),
          frozenset({"schema_version", "commands"}), code="E_COMMANDS_FILE")
    if doc.get("schema_version") != 1:
        _raise("E_COMMANDS_FILE", "commands.json.schema_version 必须为 1")
    return _check_commands(doc.get("commands"), "commands.json.commands",
                           code="E_COMMANDS_FILE")


def _read_files_raw(root: Path, bundle_id: str) -> tuple[bytes, dict, list]:
    data = _read_evidence(root, {"bundle_id": bundle_id}, "files.json",
                          "E_FILES_FILE")
    text = _decode_evidence_text(data, "E_FILES_FILE", "files.json")
    doc = _parse_json(text, "E_FILES_FILE", "files.json")
    _node(doc, "files.json", frozenset({"schema_version", "kind", "entries"}),
          frozenset({"schema_version", "kind", "entries"}), code="E_FILES_FILE")
    if doc.get("schema_version") != 1:
        _raise("E_FILES_FILE", "files.json.schema_version 必须为 1")
    entries = doc.get("entries")
    if not isinstance(entries, list):
        _raise("E_FILES_FILE", "files.json.entries 必须是数组")
    return data, doc, entries


def _files_paths_for_result(root: Path, body: dict) -> list[str] | None:
    """result 用：只读解析 files.json（不比对 hash）；**仅文件不存在**返回 None。

    设计 §3.4 允许清单在执行后变化；但 symlink/权限/JSON/条目 schema 错误一律
    fail-closed，不得借“失败 result 可补记”吞掉。条目校验与 S10 共用
    `_validate_files_entries`（纯 schema/路径；不比对 hash/排序）。
    """
    path = _evidence_file(root, body, "files.json")
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        _raise("E_IO", f"files.json 不可访问: {exc}")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        _raise("E_FILES_FILE", "files.json 必须是普通文件（symlink/目录拒绝）")
    try:
        data = path.read_bytes()
    except OSError as exc:
        _raise("E_IO", f"files.json 读取失败: {exc}")
    text = _decode_evidence_text(data, "E_FILES_FILE", "files.json")
    doc = _parse_json(text, "E_FILES_FILE", "files.json")
    if not isinstance(doc, dict):
        _raise("E_FILES_FILE", "files.json 必须是对象")
    if type(doc.get("schema_version")) is not int or doc["schema_version"] != 1:
        _raise("E_FILES_FILE", "files.json.schema_version 必须为整数 1")
    kind = doc.get("kind")
    if not isinstance(kind, str) or kind != body["direction"]:
        _raise("E_FILES_FILE", f"files.json.kind 必须为 {body['direction']}")
    entries = doc.get("entries")
    if not isinstance(entries, list):
        _raise("E_FILES_FILE", "files.json.entries 必须是数组")
    if len(entries) != body["file_list_count"]:
        _raise("E_FILES_FILE", "files.json.entries 数量与 file_list_count 不一致")
    validated = _validate_files_entries(entries, body)
    paths: list[str] = []
    for entry in validated:
        if body["direction"] == "delete":
            paths.append(entry["path"])
            paths.append(entry["backup_path"])
        else:
            paths.append(entry["from"])
            if entry["backup_path"]:
                paths.append(entry["backup_path"])
    return paths


def _read_local_test_raw(root: Path, bundle_id: str) -> tuple[bytes, dict, dict]:
    data = _read_evidence(root, {"bundle_id": bundle_id}, "local-test.json",
                          "E_LOCAL_TEST")
    doc = _parse_local_test_doc(data, "E_LOCAL_TEST", "local-test.json", bundle_id)
    return data, doc, _local_test_summary(doc)


def _static_checks(root: Path, ledger: Ledger, body: dict,
                   *, require_dep_success: bool) -> tuple[list[dict], GateError | None]:
    checks: list[dict] = []
    stages = [
        ("S5", lambda: _check_server_row(root, body),
         "server 行与拓扑表一致（alias_row_hash 重算相等）"),
        ("S6", lambda: _check_commands_file(root, body),
         "commands.json 与 body.commands 逐 token 相等"),
        ("S7", lambda: _check_argv_policy(body),
         "argv 文法/黑名单/选项白名单通过"),
        ("S8", lambda: _check_paths(root, body),
         "target_root/payload_root/argv 路径包含通过"),
        ("S9", lambda: _check_payload(root, body),
         "payload 清单与本地文件 hash/字节一致"),
        ("S10",
         lambda: _load_files_entries(root, body) if body["direction"] in _FILES_DIRECTIONS
         else None,
         "files.json schema/条目约束通过"),
        ("S11",
         lambda: _check_direction_rules(root, ledger, body,
                                        require_dep_success=require_dep_success),
         "方向规则（顺序/保护/作业/依赖）通过"),
        ("S12", lambda: _check_local_test(root, body),
         "local_test 文件/摘要/方向分级通过"),
    ]
    for sid, fn, detail in stages:
        try:
            fn()
        except GateError as exc:
            checks.append({"id": sid, "code": exc.code, "ok": False,
                           "detail": exc.detail})
            return checks, exc
        checks.append({"id": sid, "code": None, "ok": True, "detail": detail})
    return checks, None


def _approval_scope(body: dict, body_hash: str) -> str:
    return (f"{body['bundle_id']}; server={body['server']['code']}; "
            f"direction={body['direction']}; target={body['target_root']}; "
            f"commands={len(body['commands'])}; bundle_hash={body_hash}")


def _approval_window(body: dict, approval_body: dict, now: datetime) -> datetime:
    approved_at = _require_iso(approval_body.get("approved_at"),
                               "E_APPROVAL_FIELDS", "approval.approved_at")
    created = _require_iso(body["created_at"], "E_BUNDLE_SCHEMA", "created_at")
    expires = _require_iso(body["expires_at"], "E_BUNDLE_SCHEMA", "expires_at")
    low = created - timedelta(seconds=60)
    high = min(now + timedelta(seconds=300), expires)
    if not (low <= approved_at <= high):
        _raise("E_APPROVAL_FIELDS",
               "approval.approved_at 必须在 [created_at-60s, min(now+300s, expires_at)]")
    return approved_at


def _effective_status(body: dict, approvals: list[dict], results: list[dict],
                      now: datetime) -> str:
    if any(rec["body"].get("outcome") == "failed" for rec in results):
        return "failed"
    if len(results) >= body["max_runs"]:
        return "consumed"
    if not approvals:
        return "draft"
    expires = parse_iso(body.get("expires_at"))
    if expires is not None and now >= expires:
        return "expired"
    if results:
        return "executed"
    return "approved"


def _execution_view(body: dict, results: list[dict]) -> dict:
    runs_used = len(results)
    last = results[-1]["body"] if results else None
    return {
        "runs_used": runs_used,
        "max_runs": body["max_runs"],
        "runs_remaining": max(0, body["max_runs"] - runs_used),
        "expires_at": body["expires_at"],
        "server": {key: body["server"][key] for key in ("code", "alias", "host", "path")},
        "direction": body["direction"],
        "target_root": body["target_root"],
        "commands": body["commands"],
        "last_outcome": last.get("outcome") if last else None,
        "last_result_at": last.get("ended_at") if last else None,
    }


def _warnings(body: dict) -> list[str]:
    summary = body.get("local_test") or {}
    out = []
    for item in summary.get("untestable") or []:
        out.append(f"untestable[{item.get('item')}]: {item.get('why')}；"
                   f"risk={item.get('risk')}；remote_smoke={item.get('remote_smoke')}")
    return out


def _check_s13(body: dict, results: list[dict], *, now: datetime,
               require_window: bool) -> None:
    for position, rec in enumerate(results, 1):
        result_body = rec["body"]
        if result_body.get("bundle_hash") != body.get("_bundle_hash"):
            _raise("E_RESULT_FIELDS", "已有 result 的 bundle_hash 与 bundle 不一致")
        if result_body.get("run_seq") != position:
            _raise("E_RESULT_FIELDS",
                   f"已有 result run_seq 不连续（期望 {position}）")
        try:
            _validate_result_body(result_body, body, now=now)
        except GateError as exc:
            _raise("E_RESULT_FIELDS", f"已有 result 字段违约: {exc.detail}")
    if any(rec["body"].get("outcome") == "failed" for rec in results):
        _raise("E_BUNDLE_FAILED", "bundle 已有 failed result（禁止复用）")
    if len(results) >= body["max_runs"]:
        _raise("E_CONSUMED", "运行预算已用尽（runs_used == max_runs）")
    if require_window:
        expires = _require_iso(body["expires_at"], "E_BUNDLE_SCHEMA", "expires_at")
        if now >= expires:
            _raise("E_EXPIRED", "bundle 已过期（now >= expires_at）")


def _record_failure(command: str, exc: GateError,
                    checks: list[dict] | None = None) -> dict:
    payload = {
        "schema_version": SCHEMA_VERSION,
        "command": command,
        "recorded": False,
        "checks": checks or [{"id": "S0", "code": exc.code, "ok": False,
                              "detail": exc.detail}],
        "denied_codes": [exc.code],
        "error": exc.code,
        "detail": exc.detail,
        "exit_code": exc.exit_code,
    }
    return payload


def _base_check_payload(root: Path, bundle_id: str) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "command": "server check",
        "project_root": str(root),
        "bundle_id": bundle_id,
        "allowed": False,
        "legacy": True,
        "executable": False,
        "execution_allowed": False,
        "redeemable": False,
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
        "effective_status": "draft",
        "bundle_hash": None,
        "checks": [],
        "denied_codes": [],
        "warnings": [],
        "execution": None,
    }


# ─────────────────────────────────────────────────────────────────────────────
# server check（S0–S13 严格短路；§5.1）
# ─────────────────────────────────────────────────────────────────────────────


def server_check(root: str | Path, bundle_id: str) -> dict:
    root = Path(root)
    payload = _base_check_payload(root, bundle_id)
    if not isinstance(bundle_id, str) or not BUNDLE_ID_RE.fullmatch(bundle_id):
        exc = GateError("E_USAGE", "bundle_id 必须匹配 ^[a-z0-9][a-z0-9-]{2,63}$")
        payload.update({"error": exc.code, "detail": exc.detail,
                        "denied_codes": [exc.code], "exit_code": 2})
        return payload
    if not (root / "PhysGo").is_dir():
        exc = GateError("E_PROJECT", f"非有效项目根（PhysGo/ 不存在）: {root}")
        payload.update({"error": exc.code, "detail": exc.detail,
                        "denied_codes": [exc.code], "exit_code": 2})
        return payload

    checks: list[dict] = []
    try:
        ledger = read_ledger(root)
    except GateError as exc:
        checks.append({"id": "S0", "code": exc.code, "ok": False,
                       "detail": exc.detail})
        payload.update({"checks": checks, "denied_codes": [exc.code],
                        "error": exc.code, "detail": exc.detail,
                        "exit_code": exc.exit_code})
        return payload
    checks.append({"id": "S0", "code": None, "ok": True,
                   "detail": f"ledger ok（{ledger.count} 条记录）"})

    def add_ok(sid: str, detail: str) -> None:
        checks.append({"id": sid, "code": None, "ok": True, "detail": detail})

    def fail(exc: GateError) -> dict:
        checks.append({"id": _current_stage[0], "code": exc.code, "ok": False,
                       "detail": exc.detail})
        payload["checks"] = checks
        payload["denied_codes"] = [exc.code]
        payload["error"] = exc.code
        payload["detail"] = exc.detail
        payload["exit_code"] = exc.exit_code
        return payload

    _current_stage = ["S1"]
    try:
        rec = _locate_bundle(ledger, bundle_id)
        body = rec["body"]
        _validate_bundle_body(body)
        if body["bundle_id"] != bundle_id:
            _raise("E_BUNDLE_SCHEMA", "body.bundle_id 与请求不一致")
        payload["bundle_hash"] = rec.get("bundle_hash")
        add_ok("S1", "bundle record ok（body schema 合法）")
        _current_stage[0] = "S2"
        approvals = _records_for(ledger, bundle_id, "approval")
        if not approvals:
            _raise("E_APPROVAL_MISSING", "没有 approval 记录")
        if len(approvals) > 1:
            _raise("E_APPROVAL_FIELDS", "approval 记录不唯一")
        approval = approvals[0]["body"]
        _validate_approval_body(approval)
        if approval.get("status") != "approved":
            _raise("E_APPROVAL_MISSING", "approval.status != approved")
        add_ok("S2", "approval record ok")
        _current_stage[0] = "S3"
        now = _now()
        _approval_window(body, approval, now)
        expected_scope = _approval_scope(body, rec["bundle_hash"])
        if approval.get("approval_scope") != expected_scope:
            _raise("E_APPROVAL_FIELDS", "approval_scope 与引擎派生串不符")
        add_ok("S3", "approval 字段/窗口/scope ok")
        _current_stage[0] = "S4"
        recomputed = bundle_hash(body)
        if recomputed != rec.get("bundle_hash"):
            _raise("E_BUNDLE_HASH", "bundle body 重算 hash 与信封 bundle_hash 不符")
        if approval.get("bundle_hash") != recomputed:
            _raise("E_BUNDLE_HASH", "approval.bundle_hash 与 bundle 重算 hash 不符")
        add_ok("S4", "bundle_hash 三方一致")
        body["_bundle_hash"] = recomputed
        results = _records_for(ledger, bundle_id, "result")
        body["_approved_at"] = approval.get("approved_at")
        static_checks, failure = _static_checks(root, ledger, body,
                                                require_dep_success=True)
        checks.extend(static_checks)
        if failure is not None:
            payload["checks"] = checks
            payload["denied_codes"] = [failure.code]
            payload["error"] = failure.code
            payload["detail"] = failure.detail
            payload["exit_code"] = failure.exit_code
            payload["effective_status"] = _effective_status(body, approvals, results, now)
            payload["warnings"] = _warnings(body)
            return payload
        _current_stage[0] = "S13"
        try:
            _check_s13(body, results, now=now, require_window=True)
        except GateError as exc:
            payload["effective_status"] = _effective_status(body, approvals,
                                                            results, now)
            payload["warnings"] = _warnings(body)
            return fail(exc)
        add_ok("S13", "窗口/预算/失败状态 ok")
        payload.update({
            "allowed": True,
            "effective_status": _effective_status(body, approvals, results, now),
            "checks": checks,
            "denied_codes": [],
            "warnings": _warnings(body),
            "execution": _execution_view(body, results),
            "exit_code": 0,
        })
        return payload
    except GateError as exc:
        return fail(exc)


# ─────────────────────────────────────────────────────────────────────────────
# server record bundle（S1、S4、S5–S12；§7.2）
# ─────────────────────────────────────────────────────────────────────────────


def legacy_record_rejection() -> dict:
    """UD-051：旧 server record/旧 approval 写入入口机械只读拒绝。"""
    return {
        "schema_version": 1,
        "command": "server record",
        "recorded": False,
        "error": "E_SERVER_B_LITE_READONLY",
        "detail": (
            "旧 server record/旧 approval 写入入口已机械只读拒绝；"
            "请改用 physgo server plan/approve/run；旧账本只读保留"),
        "migration": {
            "old": "server record bundle/approval/result",
            "new": ["server plan", "server approve", "server run"],
            "readonly_query": "server status / server check",
        },
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
        "denied_codes": ["E_SERVER_B_LITE_READONLY"],
        "exit_code": 1,
    }


def server_record_bundle(root: str | Path, source: str) -> dict:
    return legacy_record_rejection()


def server_record_approval(root: str | Path, bundle_id: str, approved_at: str,
                           quote: str) -> dict:
    return legacy_record_rejection()


def server_record_result(root: str | Path, *, bundle_id: str, outcome: str,
                         **kwargs) -> dict:
    return legacy_record_rejection()


def _stat_regular_file(path: Path, code: str, what: str, max_bytes: int):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        _raise(code, f"{what} 不存在: {path}")
    except OSError as exc:
        _raise("E_IO", f"{what} 不可访问: {exc}")
    if not _is_regular(st.st_mode):
        _raise(code, f"{what} 必须是普通文件: {path}")
    if st.st_size > max_bytes:
        _raise("E_LIMIT", f"{what} 超过上限 {max_bytes} 字节")
    return st


# ─────────────────────────────────────────────────────────────────────────────
# server status（§7.2）
# ─────────────────────────────────────────────────────────────────────────────


def _status_summary(statuses: list[str]) -> dict:
    keys = ("approved", "draft", "executed", "consumed", "failed", "expired")
    summary = {"total": len(statuses)}
    for key in keys:
        summary[key] = sum(1 for status in statuses if status == key)
    return summary


def _bundle_status_entry(rec: dict, approvals: list[dict], results: list[dict],
                         now: datetime) -> dict:
    body = rec["body"]
    try:
        _validate_bundle_body(body)
    except GateError as exc:
        body = body if isinstance(body, dict) else {}
        server_obj = body.get("server")
        server_obj = server_obj if isinstance(server_obj, dict) else {}
        return {
            "bundle_id": body.get("bundle_id"),
            "effective_status": "draft",
            "expired": False,
            "runs_used": len(results),
            "max_runs": body.get("max_runs"),
            "direction": body.get("direction"),
            "server": {key: server_obj.get(key) for key in ("code", "alias")},
            "target_root": body.get("target_root"),
            "created_at": body.get("created_at"),
            "expires_at": body.get("expires_at"),
            "approval": None,
            "last_result": None,
            "blocking": [exc.code],
        }
    approved = approvals[0]["body"] if approvals else None
    last = results[-1]["body"] if results else None
    expires = parse_iso(body.get("expires_at"))
    expired = bool(expires is not None and now >= expires)
    status = _effective_status(body, approvals, results, now)
    blocking: list[str] = []
    if any(r["body"].get("outcome") == "failed" for r in results):
        blocking.append("E_BUNDLE_FAILED")
    if len(results) >= body["max_runs"] and not blocking:
        blocking.append("E_CONSUMED")
    if not approvals:
        blocking.append("E_APPROVAL_MISSING")
    if expired and not blocking:
        blocking.append("E_EXPIRED")
    if bundle_hash(body) != rec.get("bundle_hash"):
        blocking.append("E_BUNDLE_HASH")
    return {
        "bundle_id": body["bundle_id"],
        "effective_status": status,
        "expired": expired,
        "runs_used": len(results),
        "max_runs": body["max_runs"],
        "direction": body["direction"],
        "server": {"code": body["server"]["code"],
                   "alias": body["server"]["alias"]},
        "target_root": body["target_root"],
        "created_at": body["created_at"],
        "expires_at": body["expires_at"],
        "approval": ({"approved_at": approved.get("approved_at"),
                      "approved_by": approved.get("approved_by")}
                     if approved else None),
        "last_result": ({"run_seq": last.get("run_seq"),
                         "outcome": last.get("outcome"),
                         "exit_code": last.get("exit_code"),
                         "ended_at": last.get("ended_at")}
                        if last else None),
        "blocking": blocking,
    }


def _legacy_status_flags() -> dict:
    return {
        "legacy": True,
        "executable": False,
        "execution_allowed": False,
        "redeemable": False,
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
    }


def _plan_status_entry(state: dict, now: datetime) -> dict:
    body = state["plan"]["body"]
    approval = state.get("approval")
    result = state.get("result")
    expires = parse_iso(body.get("expires_at"))
    expired = bool(expires is not None and now >= expires)
    entry = {
        "plan_id": state["plan_id"],
        "plan_sha256": body["plan_sha256"],
        "op": body["op"],
        "risk_level": body["risk_level"],
        "server_code": body["server_code"],
        "alias_row_hash": body["alias_row_hash"],
        "target_root": body["target_root"],
        "created_at": body["created_at"],
        "expires_at": body["expires_at"],
        "summary": body["summary"],
        "status": state["status"],
        "effective_status": state["effective_status"],
        "phase": state["phase"],
        "outcome": state["outcome"],
        "replayable": state["replayable"],
        "executable": state["executable"],
        "consumed": state["consumed"],
        "expired": expired,
        "has_plan": state["has_plan"],
        "has_approval": state["has_approval"],
        "has_start": state["has_start"],
        "has_result": state["has_result"],
        "approval": ({
            "approved_at": approval["body"]["approved_at"],
            "approved_by": approval["body"]["approved_by"],
            "approved_via": approval["body"]["approved_via"],
        } if approval else None),
        "last_result": ({
            "outcome": result["body"]["outcome"],
            "exit_code": result["body"]["exit_code"],
            "failure_kind": result["body"]["failure_kind"],
            "commands_executed": result["body"]["commands_executed"],
            "ended_at": result["body"]["ended_at"],
            "job_ids": list(result["body"]["job_ids"]),
        } if result else None),
        "blocking": (["E_PLAN_ALREADY_STARTED"]
                     if state["has_start"] and not state["has_result"]
                     else []),
    }
    return entry


def _unaccounted_actions(root: Path, ledger: Ledger) -> list[dict]:
    """只读列出 server-actions/ 下未被账本引用的目录（不补录/不删除）。"""
    actions = root / "PhysGo" / "server-actions"
    try:
        st = os.lstat(actions)
    except FileNotFoundError:
        return []
    except OSError:
        return []
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return []
    referenced: set[str] = set()
    for rec in ledger.records:
        body = rec.get("body")
        if not isinstance(body, dict):
            continue
        if rec.get("schema_version") == 2:
            pid = body.get("plan_id")
            if isinstance(pid, str):
                referenced.add(pid)
        elif rec.get("record") in ("bundle", "approval", "result"):
            bid = body.get("bundle_id")
            if isinstance(bid, str):
                referenced.add(bid)
    out: list[dict] = []
    try:
        entries = sorted(actions.iterdir(), key=lambda p: p.name)
    except OSError:
        return []
    for path in entries:
        if path.name in referenced:
            continue
        try:
            pst = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
            continue
        out.append({"bundle_id": path.name, "name": path.name})
    return out


def server_status(root: str | Path, bundle_id: str | None = None,
                  all_: bool = False) -> dict:
    root = Path(root)
    flags = _legacy_status_flags()
    if bundle_id is not None and (not isinstance(bundle_id, str)
                                  or not BUNDLE_ID_RE.fullmatch(bundle_id)):
        exc = GateError("E_USAGE", "bundle_id 形态非法")
        return {"schema_version": SCHEMA_VERSION, "command": "server status",
                "project_root": str(root), "error": exc.code, "detail": exc.detail,
                "plans": [], **flags, "exit_code": 2}
    if not (root / "PhysGo").is_dir():
        exc = GateError("E_PROJECT", f"非有效项目根: {root}")
        return {"schema_version": SCHEMA_VERSION, "command": "server status",
                "project_root": str(root), "error": exc.code, "detail": exc.detail,
                "plans": [], **flags, "exit_code": 2}
    try:
        ledger = read_ledger(root)
    except GateError as exc:
        return {
            "schema_version": SCHEMA_VERSION,
            "command": "server status",
            "project_root": str(root),
            "ledger": {"path": LEDGER_REL, "exists": True, "records": 0,
                       "seq_ok": False, "chain_ok": False},
            "bundles": [],
            "plans": [],
            "summary": _status_summary([]),
            **flags,
            "error": exc.code,
            "detail": exc.detail,
            "exit_code": exc.exit_code,
        }
    now = _now()
    from . import server_exec
    states = server_exec.derive_plan_states(ledger)
    plan_entries: list[dict] = []
    for pid, state in states.items():
        if bundle_id is not None and pid != bundle_id:
            continue
        plan_entries.append(_plan_status_entry(state, now))
    plan_entries.sort(
        key=lambda entry: parse_iso(entry.get("created_at") or "")
        or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True)
    if not all_:
        plan_entries = plan_entries[:50]
    bundle_records = [rec for rec in ledger.records if rec["record"] == "bundle"]
    entries: list[dict] = []
    for rec in bundle_records:
        body = rec["body"]
        if bundle_id is not None and body.get("bundle_id") != bundle_id:
            continue
        bid = body.get("bundle_id") if isinstance(body, dict) else None
        approvals = _records_for(ledger, bid, "approval") if bid else []
        results = _records_for(ledger, bid, "result") if bid else []
        entries.append(_bundle_status_entry(rec, approvals, results, now))
    if bundle_id is not None:
        if not entries and not plan_entries:
            exc = GateError("E_BUNDLE_NOT_FOUND", f"账本中没有 bundle: {bundle_id}")
            return {
                "schema_version": SCHEMA_VERSION,
                "command": "server status",
                "project_root": str(root),
                "ledger": _ledger_fields(ledger),
                "bundles": [],
                "plans": [],
                "summary": _status_summary([]),
                **flags,
                "error": exc.code,
                "detail": exc.detail,
                "exit_code": 1,
            }
    entries.sort(
        key=lambda entry: parse_iso(entry.get("created_at") or "")
        or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True)
    if not all_:
        entries = entries[:50]
    statuses = [entry["effective_status"] for entry in entries]
    unaccounted = _unaccounted_actions(root, ledger)
    return {
        "schema_version": SCHEMA_VERSION,
        "command": "server status",
        "project_root": str(root),
        "ledger": _ledger_fields(ledger),
        "bundles": entries,
        "plans": plan_entries,
        "unaccounted_actions": unaccounted,
        "unaccounted_action_count": len(unaccounted),
        "summary": _status_summary(statuses),
        **flags,
        "exit_code": 0,
    }
