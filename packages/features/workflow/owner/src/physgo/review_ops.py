"""审稿包确定性校验器（v1.0.0 P3；权威 = design §5.3–§5.7）。

两个入口：
    review_status(dir)              只读摘要（stage 完成度/finding 计数/blocking/decision）
    review_validate(dir, response=) 确定性校验，按 stage 顺序 short-circuit

`<dir>` 支持两种布局（自动识别）：
    round 根      MANUSCRIPT.json / REVIEW.md / CRITERIA-*.md / CLAIMS.json /
                  STAGE-*.json / FINDING-AUDIT.json / DECISION.json / inputs/
    staging       inputs/ config/REVIEW.md config/CRITERIA-*.md
                  claims/CLAIMS.json out/{STAGE-*,FINDING-AUDIT,DECISION,RESPONSE-MATRIX}

校验顺序（最早失败 stage 优先，命中即停）：
    preflight → claims（含 theorem 门）→ stages（含 quorum/chain）→ finding-audit
    → decision → freeze → response（仅 --response）

边界（报告如实写，不夸大）：
    - stage_hashes/stage_chain 只证明“文件内部一致”，不是防恶意重写的密码学签名；
    - validator 不证明“无项目数据混入”；boundary.project_data_included 是作者声明；
    - “stage 阶段未改上游”只能由各 stage 记录的 input_hashes/criteria_hash 间接核对；
    - chmod 只读只是 advisory，validator 不依赖文件权限判断写者边界。

stdlib only（不引入 jsonschema）；零写盘；错误可复现，不猜测散文。
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import unicodedata
from datetime import datetime
from pathlib import Path
from typing import Iterable

from . import path_safety

SEAT_ORDER = ("reader", "literature", "math", "physics", "significance")
SCHEMA_VERSION = 1
MAX_INPUT_DEPTH = 8

# 已批准 panel 的必需席位（REVIEW.md 的 panel/seats 配置是冻结输入；quorum 只按它计）。
PANEL_REQUIRED_SEATS = {
    "standard": tuple(SEAT_ORDER),
    "quick": ("reader", "physics", "significance"),
}

BASE_WARNINGS = [
    "stage_chain 只证明文件内部一致，不是防恶意重写的密码学签名（v1.0.0 无外部时间戳/签名）。",
    "validator 不证明“无项目数据混入”；MANUSCRIPT.json.boundary.project_data_included "
    "是作者声明，sentinel 只是测试隔离证据。",
    "“stage 阶段未改上游”只能由各 stage 记录的 input_hashes/criteria_hash 间接核对；"
    "chmod 只读只是 advisory。",
    "quorum 以冻结 REVIEW.md 的 panel/seats 配置计，不以实际 STAGE-*.json 数量推断；"
    "standard 5 席需 >=4 ok，quick 3 席需 3/3，quick+math 4 席需 4/4；"
    "缺席、失败/无效、不适用（n/a）分列计数。",
]

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(.*?)\n---[ \t]*(?:\n|$)", re.DOTALL)
_PANEL_RE = re.compile(r"^[ \t]*panel[ \t]*:[ \t]*(.+)$", re.MULTILINE | re.IGNORECASE)
_SEATS_RE = re.compile(r"^[ \t]*seats[ \t]*:[ \t]*(.+)$", re.MULTILINE | re.IGNORECASE)
_SEATS_PAREN_RE = re.compile(
    r"\(\s*\d+\s*(?:seats?|席)\s*[:：]\s*([^)]*)\)", re.IGNORECASE)


def _strip_yaml_comment(value: str) -> str:
    """去掉未加引号值的行内 `#` 注释（只在引号外截断）。"""
    quote: str | None = None
    for index, char in enumerate(value):
        if char in "\"'":
            if quote is None:
                quote = char
            elif quote == char:
                quote = None
        elif char == "#" and quote is None:
            return value[:index].rstrip()
    return value.strip()


def _parse_seat_list(raw: str) -> list[str]:
    raw = raw.strip()
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1]
    seats = []
    for chunk in raw.split(","):
        seat = chunk.strip().strip("\"'").strip().lower()
        if seat:
            seats.append(seat)
    return seats


def parse_review_panel(text: str) -> tuple[dict | None, list[tuple[str, str]]]:
    """解析冻结 REVIEW.md 的 `panel` 与可选 `seats` 声明。

    返回 (config, errors)。config = {"panel": "standard"|"quick",
    "declared_seats": list[str] | None}；未声明 seats 时由 panel 推导必需席位。
    配置不合法 → errors 非空（fail-closed，调用方转成 preflight 错误）。
    """
    frontmatter = _FRONTMATTER_RE.match(text)
    config_text = frontmatter.group(1) if frontmatter else text
    panel_match = _PANEL_RE.search(config_text)
    if panel_match is None:
        return None, [("panel_config_missing",
                       "REVIEW.md must declare `panel: standard|quick`")]
    raw_value = _strip_yaml_comment(panel_match.group(1))
    token = re.split(r"[\s(]", raw_value.strip().strip("\"'"), maxsplit=1)[0].lower()
    if token not in PANEL_REQUIRED_SEATS:
        return None, [("panel_config_invalid",
                       f"REVIEW.md panel must be 'standard' or 'quick', "
                       f"got {raw_value!r}")]

    declared: list[str] | None = None
    seats_match = _SEATS_RE.search(config_text)
    if seats_match is not None:
        declared = _parse_seat_list(_strip_yaml_comment(seats_match.group(1)))
    else:
        paren = _SEATS_PAREN_RE.search(panel_match.group(1))
        if paren is not None:
            declared = _parse_seat_list(paren.group(1))

    errors: list[tuple[str, str]] = []
    if declared is not None:
        seen: set[str] = set()
        for seat in declared:
            if seat not in SEAT_ORDER:
                errors.append(("panel_seat_unknown",
                               f"REVIEW.md seats contains unknown seat {seat!r}"))
            elif seat in seen:
                errors.append(("panel_seat_duplicate",
                               f"REVIEW.md seats contains duplicate seat {seat!r}"))
            seen.add(seat)
        if not errors:
            base = set(PANEL_REQUIRED_SEATS[token])
            allowed = base | ({"math"} if token == "quick" else set())
            if set(declared) != base and set(declared) != allowed:
                canonical = sorted(base, key=SEAT_ORDER.index)
                hint = (f" or {sorted(allowed, key=SEAT_ORDER.index)!r} for "
                        f"quick+math" if token == "quick" else "")
                errors.append(("panel_config_invalid",
                               f"REVIEW.md seats {declared!r} does not match panel "
                               f"{token!r} (expected {canonical!r}{hint})"))
    return {"panel": token, "declared_seats": declared}, errors


def _required_seats(panel_config: dict, theorem_claim_ids: Iterable[str] = ()) -> list[str]:
    """批准 panel 的必需席位；quick + theorem 必须加 math（fail-closed）。"""
    panel = panel_config["panel"]
    theorem_ids = list(theorem_claim_ids)
    declared = panel_config.get("declared_seats")
    required = list(declared) if declared else list(PANEL_REQUIRED_SEATS[panel])
    if panel == "quick" and theorem_ids and "math" not in required:
        required.append("math")
    return [seat for seat in SEAT_ORDER if seat in set(required)]


def _quorum_threshold(required_count: int) -> int:
    """5 席允许 1 席缺席/失败（>=4 ok）；3/4 席门槛按该 panel 定义。"""
    return 4 if required_count >= 5 else required_count


class ReviewError(Exception):
    """review 族错误基类。"""


class ReviewUsageError(ReviewError):
    """usage/IO（CLI exit 2）：目录不存在/不可读/不是 review 布局/schema 安装缺失。"""


class ReviewSchemaError(ReviewError):
    """schema 本身用了未支持关键字/结构非法 —— fail-closed，绝不静默跳过。"""


class TexExpansionError(ReviewError):
    """\\input/\\include 越界、成环、超深或目标缺失。"""


# ─────────────────────────────────────────────────────────────────────────────
# 归一化与 hash（design §5.5 / §5.6）
# ─────────────────────────────────────────────────────────────────────────────

_WS_RE = re.compile(r"\s+")


def normalize_common(value: str) -> str:
    """NFC(CRLF→LF).strip() → 连续空白折叠为单空格。"""
    text = unicodedata.normalize("NFC", value.replace("\r\n", "\n")).strip()
    return _WS_RE.sub(" ", text)


def _strip_tex_comments(value: str) -> str:
    """逐行去 `%` 注释；转义 `\\%` 保留（奇数个反斜杠后的 % 才转义）。"""
    out_lines: list[str] = []
    for line in value.replace("\r\n", "\n").split("\n"):
        chars: list[str] = []
        escaped = False
        for ch in line:
            if ch == "\\" and not escaped:
                escaped = True
                chars.append(ch)
            elif ch == "%" and not escaped:
                break
            else:
                escaped = False
                chars.append(ch)
        out_lines.append("".join(chars))
    return "\n".join(out_lines)


def normalize_tex(value: str) -> str:
    """去 % 注释（保留 \\%）后再 normalize_common；\\input 展开由 expand_tex 单独做。"""
    return normalize_common(_strip_tex_comments(value))


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(normalized: str) -> str:
    return sha256_hex(normalized.encode("utf-8"))


def review_root_sha256(review_md: str) -> str:
    return sha256_text(normalize_common(review_md))


def criteria_hash(criteria_md: str) -> str:
    return sha256_text(normalize_common(criteria_md))


def quote_hash(quote: str) -> str:
    return sha256_text(normalize_tex(quote))


def manuscript_sha256(entries: dict[str, str] | Iterable[tuple[str, str]]) -> str:
    """sha256("\\n".join(f"{path}\\0{sha256(file_bytes)}" for path in sorted(files)))。

    entries: path -> 文件字节的 sha256 hex（不强求路径已排序）。
    """
    mapping = dict(entries)
    text = "\n".join(f"{path}\0{mapping[path]}" for path in sorted(mapping))
    return sha256_text(text)


def file_sha256(path: Path) -> str:
    return sha256_hex(path.read_bytes())


# ─────────────────────────────────────────────────────────────────────────────
# TeX \\input / \\include 递归展开（design §5.6.1；只允许 inputs 内）
# ─────────────────────────────────────────────────────────────────────────────

_INPUT_RE = re.compile(r"\\(?:input|include)\s*\{([^{}]+)\}")


class ExpandedTex:
    """展开后的 TeX 文本 + 来源文件集合 + 行级来源记录。"""

    __slots__ = ("text", "files", "origins")

    def __init__(self, text: str, files: tuple[str, ...], origins: tuple[tuple[str, int], ...]):
        self.text = text
        self.files = files
        self.origins = origins


def _resolve_include_target(raw: str, root: Path, origin: str) -> Path:
    rel = raw.strip()
    if not rel:
        raise TexExpansionError(f"empty \\input target ({origin})")
    candidates = [rel]
    if not rel.lower().endswith(".tex"):
        candidates.append(rel + ".tex")
    for candidate in candidates:
        try:
            target = path_safety.safe_relative(root, candidate)
        except ValueError as exc:
            raise TexExpansionError(f"\\input target escapes inputs/: {rel!r} ({origin})") from exc
        if target.is_file():
            return target
    raise TexExpansionError(f"\\input target not found: {rel!r} ({origin})")


def _read_tex(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise TexExpansionError(f"TeX file not found: {path}") from None
    except UnicodeDecodeError as exc:
        raise TexExpansionError(f"TeX file is not valid UTF-8: {path} ({exc})") from None
    except OSError as exc:
        raise ReviewUsageError(f"cannot read TeX file {path}: {exc}") from exc


def expand_tex(main_path: Path, inputs_root: Path) -> ExpandedTex:
    """从 main_path 递归展开，只允许 inputs_root 内；深度≤8、环检测。

    注释先按行剥除（注释里的 \\input 不展开）；来源记录到 (相对文件, 行号)。
    """
    root = Path(inputs_root).resolve()
    origins: list[tuple[str, int]] = []
    files_seen: list[str] = []
    stack: list[Path] = []

    def visit(path: Path, depth: int) -> str:
        if depth > MAX_INPUT_DEPTH:
            raise TexExpansionError(
                f"\\input depth exceeds {MAX_INPUT_DEPTH} at {path}")
        resolved = path.resolve()
        if resolved in stack:
            chain = " -> ".join(p.name for p in (*stack, resolved))
            raise TexExpansionError(f"\\input cycle detected: {chain}")
        try:
            rel = resolved.relative_to(root).as_posix()
        except ValueError:
            raise TexExpansionError(f"TeX file escapes inputs/: {path}") from None
        if rel not in files_seen:
            files_seen.append(rel)
        raw = _read_tex(resolved)
        stack.append(resolved)
        try:
            chunks: list[str] = []
            for lineno, raw_line in enumerate(raw.splitlines(), 1):
                origins.append((rel, lineno))
                line = _strip_tex_comments(raw_line)
                pos = 0
                for match in _INPUT_RE.finditer(line):
                    chunks.append(line[pos:match.start()])
                    target = _resolve_include_target(
                        match.group(1), root, f"{rel}:{lineno}")
                    chunks.append(visit(target, depth + 1))
                    pos = match.end()
                chunks.append(line[pos:])
                chunks.append("\n")
            return "".join(chunks)
        finally:
            stack.pop()

    text = visit(Path(main_path), 0)
    return ExpandedTex(text, tuple(files_seen), tuple(origins))


# ─────────────────────────────────────────────────────────────────────────────
# 极小 JSON Schema 校验器（stdlib；未支持关键字 fail-closed）
# ─────────────────────────────────────────────────────────────────────────────

_ALLOWED_TYPES = frozenset({"object", "array", "string", "integer", "number",
                            "boolean", "null"})
_SCHEMA_KEYWORDS = frozenset({
    "$schema", "$id", "title", "description", "$defs", "$ref", "type", "properties",
    "required", "additionalProperties", "items", "minItems", "uniqueItems",
    "minProperties", "minimum", "pattern", "enum", "const", "oneOf", "format",
    "minLength",
})
_RFC3339_RE = re.compile(
    r"^(?P<year>\d{4})-(?P<month>\d{2})-(?P<day>\d{2})[Tt]"
    r"(?P<hour>\d{2}):(?P<minute>\d{2}):(?P<second>\d{2})(?:\.\d+)?"
    r"(?P<tz>[Zz]|[+-]\d{2}:\d{2})$")


def _json_equal(a, b) -> bool:
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_json_equal(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_json_equal(x, y) for x, y in zip(a, b))
    return a == b


def _resolve_ref(root: dict, ref: str):
    if not isinstance(ref, str) or not ref.startswith("#/"):
        raise ReviewSchemaError(f"unsupported $ref (only same-document '#/...'): {ref!r}")
    node = root
    for raw_part in ref[2:].split("/"):
        part = raw_part.replace("~1", "/").replace("~0", "~")
        if not isinstance(node, dict) or part not in node:
            raise ReviewSchemaError(f"unresolvable $ref: {ref!r}")
        node = node[part]
    return node


def _rfc3339_valid(value: str) -> bool:
    match = _RFC3339_RE.match(value)
    if match is None:
        return False
    second = int(match.group("second"))
    hour = int(match.group("hour"))
    minute = int(match.group("minute"))
    if second > 59 or hour > 23 or minute > 59:
        return False
    tz = match.group("tz")
    if tz not in ("Z", "z"):
        off_hour, off_minute = int(tz[1:3]), int(tz[4:6])
        if off_hour > 23 or off_minute > 59:
            return False
    try:
        datetime(int(match.group("year")), int(match.group("month")),
                 int(match.group("day")), hour, minute, second)
    except ValueError:
        return False
    return True


def check_schema(schema, *, root=None, path: str = "#") -> None:
    """schema 自身的 fail-closed 检查：未支持关键字/非法结构 → ReviewSchemaError。"""
    if root is None:
        root = schema
    if not isinstance(schema, dict):
        raise ReviewSchemaError(f"schema node at {path} must be an object")
    for key in schema:
        if key not in _SCHEMA_KEYWORDS:
            raise ReviewSchemaError(f"unsupported schema keyword {key!r} at {path}")
    if "$ref" in schema:
        if not isinstance(schema["$ref"], str):
            raise ReviewSchemaError(f"$ref at {path} must be a string")
        _resolve_ref(root, schema["$ref"])
    if "type" in schema:
        declared = schema["type"]
        if isinstance(declared, str):
            if declared not in _ALLOWED_TYPES:
                raise ReviewSchemaError(f"unsupported type {declared!r} at {path}")
        elif isinstance(declared, list):
            if not declared or any(not isinstance(t, str) or t not in _ALLOWED_TYPES
                                   for t in declared):
                raise ReviewSchemaError(f"invalid type list at {path}")
        else:
            raise ReviewSchemaError(f"invalid type at {path}")
    if "format" in schema and schema["format"] != "date-time":
        raise ReviewSchemaError(
            f"unsupported format {schema['format']!r} at {path} (only date-time)")
    if "pattern" in schema:
        if not isinstance(schema["pattern"], str):
            raise ReviewSchemaError(f"pattern at {path} must be a string")
        try:
            re.compile(schema["pattern"])
        except re.error as exc:
            raise ReviewSchemaError(f"invalid pattern at {path}: {exc}") from exc
    for key in ("minItems", "minProperties", "minLength"):
        if key in schema:
            value = schema[key]
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ReviewSchemaError(f"{key} at {path} must be a non-negative integer")
    if "minimum" in schema:
        value = schema["minimum"]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ReviewSchemaError(f"minimum at {path} must be a number")
    if "uniqueItems" in schema and not isinstance(schema["uniqueItems"], bool):
        raise ReviewSchemaError(f"uniqueItems at {path} must be a boolean")
    if "required" in schema:
        value = schema["required"]
        if not isinstance(value, list) or any(not isinstance(x, str) for x in value):
            raise ReviewSchemaError(f"required at {path} must be a string list")
    if "properties" in schema and not isinstance(schema["properties"], dict):
        raise ReviewSchemaError(f"properties at {path} must be an object")
    if "$defs" in schema and not isinstance(schema["$defs"], dict):
        raise ReviewSchemaError(f"$defs at {path} must be an object")
    if "items" in schema:
        if not isinstance(schema["items"], dict):
            raise ReviewSchemaError(
                f"unsupported items form at {path} (only a single schema object)")
        check_schema(schema["items"], root=root, path=f"{path}.items")
    if "additionalProperties" in schema:
        extra = schema["additionalProperties"]
        if not isinstance(extra, (bool, dict)):
            raise ReviewSchemaError(
                f"additionalProperties at {path} must be boolean or schema")
        if isinstance(extra, dict):
            check_schema(extra, root=root, path=f"{path}.additionalProperties")
    if "oneOf" in schema:
        branches = schema["oneOf"]
        if not isinstance(branches, list) or not branches:
            raise ReviewSchemaError(f"oneOf at {path} must be a non-empty list")
        for index, branch in enumerate(branches):
            check_schema(branch, root=root, path=f"{path}.oneOf[{index}]")
    if "enum" in schema and not isinstance(schema["enum"], list):
        raise ReviewSchemaError(f"enum at {path} must be a list")
    for name, sub in (schema.get("$defs") or {}).items():
        check_schema(sub, root=root, path=f"{path}.$defs.{name}")
    for name, sub in (schema.get("properties") or {}).items():
        check_schema(sub, root=root, path=f"{path}.properties.{name}")


def _type_ok(instance, declared: str) -> bool:
    if declared == "object":
        return isinstance(instance, dict)
    if declared == "array":
        return isinstance(instance, list)
    if declared == "string":
        return isinstance(instance, str)
    if declared == "integer":
        return isinstance(instance, int) and not isinstance(instance, bool)
    if declared == "number":
        return isinstance(instance, (int, float)) and not isinstance(instance, bool)
    if declared == "boolean":
        return isinstance(instance, bool)
    if declared == "null":
        return instance is None
    return False


def _validate_node(instance, schema: dict, root: dict, path: str,
                   refs: tuple[str, ...]) -> list[str]:
    errors: list[str] = []
    if "$ref" in schema:
        ref = schema["$ref"]
        if ref in refs:
            raise ReviewSchemaError(f"circular $ref at {path}: {ref!r}")
        target = _resolve_ref(root, ref)
        errors.extend(_validate_node(instance, target, root, path, (*refs, ref)))

    if "const" in schema and not _json_equal(instance, schema["const"]):
        errors.append(f"{path}: must equal const {schema['const']!r}")
    if "enum" in schema and not any(_json_equal(instance, option)
                                    for option in schema["enum"]):
        errors.append(f"{path}: value {instance!r} not in enum")
    if "oneOf" in schema:
        matched = [index for index, branch in enumerate(schema["oneOf"])
                   if not _validate_node(instance, branch, root, path, refs)]
        if len(matched) != 1:
            errors.append(f"{path}: oneOf matched {len(matched)} branches (need exactly 1)")

    declared = schema.get("type")
    if declared is not None:
        types = [declared] if isinstance(declared, str) else declared
        if not any(_type_ok(instance, kind) for kind in types):
            errors.append(f"{path}: expected type {declared!r}, got "
                          f"{type(instance).__name__}")
            return errors

    if isinstance(instance, str):
        if "minLength" in schema and len(instance) < schema["minLength"]:
            errors.append(f"{path}: shorter than minLength {schema['minLength']}")
        if "pattern" in schema and re.search(schema["pattern"], instance) is None:
            errors.append(f"{path}: does not match pattern {schema['pattern']!r}")
        if "format" in schema and schema["format"] == "date-time":
            if not _rfc3339_valid(instance):
                errors.append(f"{path}: not an RFC3339 date-time")
    elif isinstance(instance, (int, float)) and not isinstance(instance, bool):
        if "minimum" in schema and instance < schema["minimum"]:
            errors.append(f"{path}: less than minimum {schema['minimum']}")
    elif isinstance(instance, list):
        if "minItems" in schema and len(instance) < schema["minItems"]:
            errors.append(f"{path}: fewer than minItems {schema['minItems']}")
        if schema.get("uniqueItems"):
            seen: set[str] = set()
            for item in instance:
                marker = json.dumps(item, sort_keys=True, ensure_ascii=False)
                if marker in seen:
                    errors.append(f"{path}: duplicate item (uniqueItems)")
                    break
                seen.add(marker)
        if isinstance(schema.get("items"), dict):
            for index, item in enumerate(instance):
                errors.extend(_validate_node(item, schema["items"], root,
                                             f"{path}[{index}]", refs))
    elif isinstance(instance, dict):
        if "minProperties" in schema and len(instance) < schema["minProperties"]:
            errors.append(f"{path}: fewer than minProperties {schema['minProperties']}")
        for key in schema.get("required", []):
            if key not in instance:
                errors.append(f"{path}: missing required property {key!r}")
        properties = schema.get("properties", {})
        additional = schema.get("additionalProperties", True)
        for key, value in instance.items():
            if key in properties:
                errors.extend(_validate_node(value, properties[key], root,
                                             f"{path}.{key}", refs))
            elif additional is False:
                errors.append(f"{path}: unexpected property {key!r}")
            elif isinstance(additional, dict):
                errors.extend(_validate_node(value, additional, root,
                                             f"{path}.{key}", refs))
    return errors


def validate_schema(instance, schema: dict) -> list[str]:
    """返回实例错误列表；schema 自身不支持/非法 → 抛 ReviewSchemaError。"""
    check_schema(schema)
    return _validate_node(instance, schema, schema, "$", ())


# ─────────────────────────────────────────────────────────────────────────────
# 布局解析 / 通用读取
# ─────────────────────────────────────────────────────────────────────────────

_STAGE_FILE_RE = re.compile(r"^STAGE-(reader|literature|math|physics|significance)\.json$")
_CRITERIA_RE = re.compile(r"^CRITERIA-(reader|literature|math|physics|significance)\.md$")


def _schema_dir() -> Path:
    candidates = [
        Path(__file__).resolve().parent / "schemas" / "review",
        Path(__file__).resolve().parents[2] / "docs" / "specs" / "schemas" / "review",
    ]
    for candidate in candidates:
        if all((candidate / name).is_file() for name in (
                "manuscript.schema.json", "claims.schema.json", "stage.schema.json",
                "finding-audit.schema.json", "decision.schema.json")):
            return candidate
    raise ReviewUsageError(
        "review JSON schemas not found (expected docs/specs/schemas/review/); "
        "cannot validate fail-closed")


def resolve_layout(directory: str | Path) -> dict:
    """识别 round 根 / staging workspace；返回 artifact 路径字典。

    识别规则（fail-closed）：
        out/ 或 config/ 或 claims/ 存在 → staging（staging 根也含 MANUSCRIPT.json）
        否则 MANUSCRIPT.json / DECISION.json / STAGE-*.json / inputs/ / REVIEW.md → round
    两者都不像 → ReviewUsageError（CLI exit 2）。
    """
    root = Path(directory)
    if not str(directory).strip():
        raise ReviewUsageError("review: empty <dir>")
    try:
        if not root.exists():
            raise ReviewUsageError(f"review: directory not found: {directory}")
        if not root.is_dir():
            raise ReviewUsageError(f"review: not a directory: {directory}")
        root = root.resolve()
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot access {directory}: {exc}") from exc

    has_out = (root / "out").is_dir()
    has_config = (root / "config").is_dir()
    has_claims_dir = (root / "claims").is_dir()
    round_markers = [
        (root / "MANUSCRIPT.json").is_file(),
        (root / "DECISION.json").is_file(),
        (root / "REVIEW.md").is_file(),
        (root / "inputs").is_dir(),
        any(root.glob("STAGE-*.json")),
    ]
    if has_out or has_config or has_claims_dir:
        kind = "staging"
    elif any(round_markers):
        kind = "round"
    else:
        raise ReviewUsageError(
            f"review: not a review round root or staging workspace: {directory}")

    if kind == "staging":
        layout = {
            "kind": kind,
            "root": root,
            "inputs": root / "inputs",
            "manuscript": root / "MANUSCRIPT.json",
            "claims": root / "claims" / "CLAIMS.json",
            "review_md": root / "config" / "REVIEW.md",
            "criteria_dir": root / "config",
            "stage_dir": root / "out",
            "proof": root / "out" / "PROOF-REDTEAM.md",
        }
    else:
        layout = {
            "kind": kind,
            "root": root,
            "inputs": root / "inputs",
            "manuscript": root / "MANUSCRIPT.json",
            "claims": root / "CLAIMS.json",
            "review_md": root / "REVIEW.md",
            "criteria_dir": root,
            "stage_dir": root,
            "proof": root / "PROOF-REDTEAM.md",
        }
    response_candidates = [root / "response", root / "out" / "response"]
    layout["response_dir"] = next((p for p in response_candidates if p.is_dir()),
                                  response_candidates[0])
    matrix_candidates = [layout["stage_dir"] / "RESPONSE-MATRIX.md",
                         root / "RESPONSE-MATRIX.md"]
    layout["matrix"] = next((p for p in matrix_candidates if p.is_file()),
                            matrix_candidates[0])
    return layout


def _rel(layout: dict, path: Path) -> str:
    try:
        return Path(path).resolve().relative_to(layout["root"]).as_posix()
    except (OSError, ValueError):
        return str(path)


def _read_text(path: Path) -> str:
    """读取 UTF-8 文本；缺失由调用方用 exists() 判定。OSError → ReviewUsageError。"""
    try:
        return Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        raise
    except UnicodeDecodeError as exc:
        raise ReviewSchemaError(f"not valid UTF-8: {path}: {exc}") from exc
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot read {path}: {exc}") from exc


def _read_json(path: Path) -> object:
    text = _read_text(path)
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{path}: invalid JSON: {exc}") from exc


def _load_schema(schema_dir: Path, name: str) -> dict:
    path = Path(schema_dir) / name
    if not path.is_file():
        raise ReviewUsageError(f"review: schema missing: {path}")
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot read schema {path}: {exc}") from exc
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ReviewUsageError(f"review: schema is not valid JSON {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ReviewUsageError(f"review: schema must be an object: {path}")
    return data


def _err(stage: str, code: str, message: str) -> dict:
    return {"stage": stage, "code": code, "message": message}


def _check_schema_instance(ctx: dict, stage: str, instance, schema_name: str,
                           errors: list[dict]) -> bool:
    try:
        schema = _load_schema(ctx["schema_dir"], schema_name)
        problems = validate_schema(instance, schema)
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "schema_unsupported", str(exc)))
        return False
    for problem in problems:
        errors.append(_err(stage, "schema", f"{schema_name}: {problem}"))
    return not problems


# ─────────────────────────────────────────────────────────────────────────────
# stage 1: preflight（MANUSCRIPT / 文件集合 / 哈希 / 路径 / allowlist）
# ─────────────────────────────────────────────────────────────────────────────

def _walk_inputs(inputs_root: Path) -> tuple[dict[str, str], list[str]]:
    """返回 (relative path -> sha256, problems)；symlink 逃逸/非普通文件算问题。"""
    files: dict[str, str] = {}
    problems: list[str] = []
    for dirpath, dirnames, filenames in os.walk(inputs_root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        base = Path(dirpath)
        for name in filenames:
            path = base / name
            rel = path.relative_to(inputs_root).as_posix()
            try:
                path_safety.safe_relative(inputs_root, rel)
            except ValueError as exc:
                problems.append(f"{rel}: {exc}")
                continue
            if not path.is_file():
                problems.append(f"{rel}: not a regular file")
                continue
            try:
                files[rel] = file_sha256(path)
            except OSError as exc:
                raise ReviewUsageError(f"review: cannot read {path}: {exc}") from exc
    return files, problems


def _stage_preflight(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "preflight"
    layout = ctx["layout"]
    errors: list[dict] = []

    manuscript_path: Path = layout["manuscript"]
    if not manuscript_path.is_file():
        errors.append(_err(stage, "manuscript_missing",
                           f"missing MANUSCRIPT.json: {_rel(layout, manuscript_path)}"))
        return errors, []
    try:
        manuscript = _read_json(manuscript_path)
    except ValueError as exc:
        errors.append(_err(stage, "json_invalid", str(exc)))
        return errors, []
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    if not isinstance(manuscript, dict):
        errors.append(_err(stage, "json_invalid", "MANUSCRIPT.json must be an object"))
        return errors, []
    if not _check_schema_instance(ctx, stage, manuscript, "manuscript.schema.json", errors):
        return errors, []

    inputs_root: Path = layout["inputs"]
    if not inputs_root.is_dir():
        errors.append(_err(stage, "inputs_missing",
                           f"missing inputs/ directory: {_rel(layout, inputs_root)}"))
        return errors, []

    actual, problems = _walk_inputs(inputs_root)
    for problem in problems:
        errors.append(_err(stage, "file_path_unsafe", problem))

    manifest_entries = manuscript["files"]
    manifest_paths = [entry["path"] for entry in manifest_entries]
    duplicates = sorted({path for path in manifest_paths if manifest_paths.count(path) > 1})
    for path in duplicates:
        errors.append(_err(stage, "duplicate_path", f"duplicate files[] path: {path!r}"))

    actual_paths = set(actual)
    manifest_set = set(manifest_paths)
    for path in sorted(manifest_set - actual_paths):
        errors.append(_err(stage, "file_missing",
                           f"MANUSCRIPT.json lists file absent from inputs/: {path!r}"))
    for path in sorted(actual_paths - manifest_set):
        errors.append(_err(stage, "file_extra",
                           f"inputs/ file not listed in MANUSCRIPT.json: {path!r} (allowlist)"))

    for entry in manifest_entries:
        path = entry["path"]
        try:
            target = path_safety.safe_relative(inputs_root, path)
        except ValueError as exc:
            errors.append(_err(stage, "file_path_unsafe", f"{path!r}: {exc}"))
            continue
        if not target.is_file():
            continue  # file_missing 已报
        digest = actual.get(path)
        if digest is None:
            try:
                digest = file_sha256(target)
            except OSError as exc:
                raise ReviewUsageError(f"review: cannot read {target}: {exc}") from exc
        if digest != entry["sha256"]:
            errors.append(_err(stage, "file_sha256_mismatch",
                               f"{path}: manifest sha256 {entry['sha256']} != actual {digest}"))
        try:
            size = target.stat().st_size
        except OSError as exc:
            raise ReviewUsageError(f"review: cannot stat {target}: {exc}") from exc
        if size != entry["bytes"]:
            errors.append(_err(stage, "file_bytes_mismatch",
                               f"{path}: manifest bytes {entry['bytes']} != actual {size}"))

    computed_manuscript = manuscript_sha256(actual)
    if computed_manuscript != manuscript["manuscript_sha256"]:
        errors.append(_err(
            stage, "manuscript_sha256_mismatch",
            f"MANUSCRIPT.json manuscript_sha256 {manuscript['manuscript_sha256']} "
            f"!= recomputed {computed_manuscript}"))

    review_md_path: Path = layout["review_md"]
    if not review_md_path.is_file():
        errors.append(_err(stage, "review_md_missing",
                           f"missing REVIEW.md snapshot: {_rel(layout, review_md_path)}"))
        return errors, []
    try:
        review_text = _read_text(review_md_path)
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    computed_review = review_root_sha256(review_text)
    if computed_review != manuscript["review_root_sha256"]:
        errors.append(_err(
            stage, "review_root_mismatch",
            f"MANUSCRIPT.json review_root_sha256 {manuscript['review_root_sha256']} "
            f"!= recomputed {computed_review}"))

    # panel/seats 是冻结的批准配置；quorum 只按它计，绝不按实际 STAGE 文件数缩水。
    panel_config, panel_errors = parse_review_panel(review_text)
    for code, message in panel_errors:
        errors.append(_err(stage, code, message))
    if errors:
        return errors, []

    ctx["manuscript"] = manuscript
    ctx["manuscript_sha256"] = computed_manuscript
    ctx["review_root_sha256"] = computed_review
    ctx["actual_inputs"] = actual
    ctx["panel_config"] = panel_config
    return [], []


# ─────────────────────────────────────────────────────────────────────────────
# stage 2: claims（schema/唯一/quote 逐字命中/locator/theorem 门）
# ─────────────────────────────────────────────────────────────────────────────

def _quote_in_expanded(quote: str, expanded: ExpandedTex) -> tuple[bool, str]:
    normalized_quote = normalize_tex(quote)
    if not normalized_quote:
        return False, "quote normalizes to empty"
    if normalized_quote not in normalize_tex(expanded.text):
        return False, f"normalized quote not found in expanded manuscript: {normalized_quote!r}"
    return True, ""


def _check_locator(layout: dict, locator: dict, quote: str) -> list[tuple[str, str]]:
    """locator 与 quote 一致性；返回 [(code, message)]。"""
    problems: list[tuple[str, str]] = []
    inputs_root: Path = layout["inputs"]
    rel = locator["file"]
    try:
        target = path_safety.safe_relative(inputs_root, rel)
    except ValueError as exc:
        return [("locator_file", f"locator.file unsafe: {rel!r}: {exc}")]
    if not target.is_file():
        return [("locator_file", f"locator.file not found: {rel!r}")]
    try:
        lines = target.read_text(encoding="utf-8").splitlines()
    except UnicodeDecodeError:
        return [("locator_file", f"locator.file is not valid UTF-8: {rel!r}")]
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot read {target}: {exc}") from exc
    start, end = locator["line_start"], locator["line_end"]
    if start > end:
        problems.append(("locator_range",
                         f"locator.line_start {start} > line_end {end} ({rel})"))
    if end > len(lines):
        problems.append(("locator_range",
                         f"locator line_end {end} exceeds {len(lines)} lines ({rel})"))
        return problems
    normalized_quote = normalize_tex(quote)
    slice_text = normalize_tex("\n".join(lines[start - 1:end]))
    if not normalized_quote or normalized_quote not in slice_text:
        problems.append(("locator_mismatch",
                         f"quote not contained in locator {rel}:{start}-{end}"))
    return problems


def _stage_claims(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "claims"
    layout = ctx["layout"]
    errors: list[dict] = []
    claims_path: Path = layout["claims"]
    if not claims_path.is_file():
        errors.append(_err(stage, "claims_missing",
                           f"missing CLAIMS.json: {_rel(layout, claims_path)}"))
        return errors, []
    try:
        claims_doc = _read_json(claims_path)
    except ValueError as exc:
        errors.append(_err(stage, "json_invalid", str(exc)))
        return errors, []
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    if not isinstance(claims_doc, dict):
        errors.append(_err(stage, "json_invalid", "CLAIMS.json must be an object"))
        return errors, []
    if not _check_schema_instance(ctx, stage, claims_doc, "claims.schema.json", errors):
        return errors, []

    if claims_doc["round"] != ctx["manuscript"]["round"]:
        errors.append(_err(stage, "round_mismatch",
                           f"claims round {claims_doc['round']!r} != manuscript "
                           f"{ctx['manuscript']['round']!r}"))
    if claims_doc["manuscript_sha256"] != ctx["manuscript_sha256"]:
        errors.append(_err(stage, "manuscript_hash_mismatch",
                           "CLAIMS.manuscript_sha256 != MANUSCRIPT.manuscript_sha256"))
    if claims_doc["review_root_sha256"] != ctx["review_root_sha256"]:
        errors.append(_err(stage, "review_root_mismatch",
                           "CLAIMS.review_root_sha256 != recomputed REVIEW.md hash"))

    claim_ids: list[str] = [claim["claim_id"] for claim in claims_doc["claims"]]
    for claim_id in sorted({cid for cid in claim_ids if claim_ids.count(cid) > 1}):
        errors.append(_err(stage, "claim_id_duplicate", f"duplicate claim_id: {claim_id!r}"))

    main_tex = layout["inputs"] / "main.tex"
    if not main_tex.is_file():
        errors.append(_err(stage, "main_tex_missing",
                           f"missing inputs/main.tex: {_rel(layout, main_tex)}"))
        return errors, []
    try:
        expanded = expand_tex(main_tex, layout["inputs"])
    except TexExpansionError as exc:
        errors.append(_err(stage, "tex_expansion", str(exc)))
        return errors, []
    except ReviewUsageError:
        raise

    for claim in claims_doc["claims"]:
        hit, message = _quote_in_expanded(claim["quote"], expanded)
        if not hit:
            errors.append(_err(stage, "claim_quote_miss",
                               f"claim {claim['claim_id']}: {message}"))
        for code, locator_message in _check_locator(layout, claim["locator"], claim["quote"]):
            errors.append(_err(stage, code,
                               f"claim {claim['claim_id']}: {locator_message}"))

    theorem_claims = [claim for claim in claims_doc["claims"]
                      if claim["claim_type"] == "theorem"]
    ctx["theorem_claim_ids"] = [claim["claim_id"] for claim in theorem_claims]
    warnings: list[str] = []
    if theorem_claims:
        proof_path: Path = layout["proof"]
        if not proof_path.is_file():
            errors.append(_err(
                stage, "theorem_gate_missing",
                f"CLAIMS has theorem claim(s) {[c['claim_id'] for c in theorem_claims]} "
                f"but PROOF-REDTEAM.md is missing: {_rel(layout, proof_path)}"))
        else:
            from . import proof_ops  # 局部导入：避免 CLI 模块级循环
            try:
                with _chdir(layout["root"]):
                    proof_payload = proof_ops.proof_validate(str(proof_path))
            except ValueError as exc:
                errors.append(_err(stage, "theorem_gate_invalid",
                                   f"PROOF-REDTEAM.md unreadable/invalid: {exc}"))
                proof_payload = None
            except OSError as exc:
                raise ReviewUsageError(f"review: cannot validate proof artifact: {exc}") from exc
            if proof_payload is not None and not proof_payload.get("valid"):
                detail = "; ".join(proof_payload.get("errors") or []) or "unknown error"
                errors.append(_err(stage, "theorem_gate_invalid",
                                   f"PROOF-REDTEAM.md failed proof_validate: {detail}"))
            elif proof_payload is not None:
                # 固定 claim 标识：审计必须指向本轮 theorem claim，不能拿别的证明顶替。
                proof_claim = (proof_payload.get("fields") or {}).get("claim_id")
                theorem_ids = [claim["claim_id"] for claim in theorem_claims]
                if proof_claim not in theorem_ids:
                    errors.append(_err(
                        stage, "theorem_gate_claim_mismatch",
                        f"PROOF-REDTEAM.md claim_id {proof_claim!r} is not one of "
                        f"the theorem claim(s) {theorem_ids!r} in CLAIMS.json"))

    if errors:
        return errors, warnings

    ctx["claims"] = claims_doc
    ctx["claim_ids"] = set(claim_ids)
    ctx["expanded"] = expanded
    return [], warnings


@contextlib.contextmanager
def _chdir(path: Path):
    previous = os.getcwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(previous)


# ─────────────────────────────────────────────────────────────────────────────
# stage 3: stages（schema/上游 hash/criteria/seat/status/chain/quorum）
# ─────────────────────────────────────────────────────────────────────────────

def _stage_stages(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "stages"
    layout = ctx["layout"]
    errors: list[dict] = []
    stage_dir: Path = layout["stage_dir"]
    stage_files = sorted(stage_dir.glob("STAGE-*.json"))
    if not stage_files:
        errors.append(_err(stage, "stages_missing",
                           f"no STAGE-*.json under {_rel(layout, stage_dir)}"))
        return errors, []

    records: list[dict] = []
    findings_by_id: dict[str, dict] = {}
    for path in stage_files:
        match = _STAGE_FILE_RE.match(path.name)
        if match is None:
            errors.append(_err(stage, "stage_filename",
                               f"invalid stage filename: {_rel(layout, path)}"))
            continue
        seat = match.group(1)
        try:
            data = _read_json(path)
        except ValueError as exc:
            errors.append(_err(stage, "json_invalid", str(exc)))
            continue
        except ReviewSchemaError as exc:
            errors.append(_err(stage, "encoding_invalid", str(exc)))
            continue
        if not isinstance(data, dict):
            errors.append(_err(stage, "json_invalid",
                               f"{_rel(layout, path)} must be an object"))
            continue
        if not _check_schema_instance(ctx, stage, data, "stage.schema.json", errors):
            continue
        if data["seat"] != data["stage"]:
            errors.append(_err(stage, "stage_seat_mismatch",
                               f"{_rel(layout, path)}: stage {data['stage']!r} != "
                               f"seat {data['seat']!r}"))
        if data["stage"] != seat:
            errors.append(_err(stage, "stage_seat_mismatch",
                               f"{_rel(layout, path)}: filename seat {seat!r} != "
                               f"stage {data['stage']!r}"))
        if data["round"] != ctx["manuscript"]["round"]:
            errors.append(_err(stage, "round_mismatch",
                               f"{_rel(layout, path)}: round {data['round']!r} != "
                               f"manuscript {ctx['manuscript']['round']!r}"))
        if data["manuscript_sha256"] != ctx["manuscript_sha256"]:
            errors.append(_err(stage, "manuscript_hash_mismatch",
                               f"{_rel(layout, path)}: manuscript_sha256 mismatch"))
        if data["review_root_sha256"] != ctx["review_root_sha256"]:
            errors.append(_err(stage, "review_root_mismatch",
                               f"{_rel(layout, path)}: review_root_sha256 mismatch"))
        for key, expected in (("manuscript_sha256", ctx["manuscript_sha256"]),
                              ("review_root_sha256", ctx["review_root_sha256"])):
            if data["input_hashes"][key] != expected:
                errors.append(_err(stage, "input_hash_mismatch",
                                   f"{_rel(layout, path)}: input_hashes.{key} mismatch"))

        criteria_path = layout["criteria_dir"] / f"CRITERIA-{seat}.md"
        if not criteria_path.is_file():
            errors.append(_err(stage, "criteria_missing",
                               f"missing {_rel(layout, criteria_path)}"))
        else:
            try:
                expected_criteria = criteria_hash(_read_text(criteria_path))
            except ReviewSchemaError as exc:
                errors.append(_err(stage, "encoding_invalid", str(exc)))
                expected_criteria = None
            if expected_criteria is not None and data["criteria_hash"] != expected_criteria:
                errors.append(_err(
                    stage, "criteria_hash_mismatch",
                    f"{_rel(layout, path)}: criteria_hash {data['criteria_hash']} != "
                    f"recomputed {expected_criteria}"))

        for finding in data["findings"]:
            finding_id = finding["finding_id"]
            if finding_id in findings_by_id:
                errors.append(_err(stage, "finding_duplicate",
                                   f"finding_id {finding_id!r} reused across seats"))
            else:
                findings_by_id[finding_id] = {**finding, "_seat": seat}
            if finding["claim_id"] not in ctx["claim_ids"]:
                errors.append(_err(stage, "finding_claim_unknown",
                                   f"finding {finding_id}: claim_id "
                                   f"{finding['claim_id']!r} not in CLAIMS.json"))
            if finding["severity"] in ("blocking", "major") and \
                    finding["verdict"] != "verified_defect":
                errors.append(_err(stage, "finding_severity_verdict",
                                   f"finding {finding_id}: severity "
                                   f"{finding['severity']!r} requires verdict "
                                   f"'verified_defect', got {finding['verdict']!r}"))
            expected_quote_hash = quote_hash(finding["quote"])
            if finding["quote_hash"] != expected_quote_hash:
                errors.append(_err(stage, "finding_quote_hash_mismatch",
                                   f"finding {finding_id}: quote_hash "
                                   f"{finding['quote_hash']} != recomputed "
                                   f"{expected_quote_hash}"))
            hit, message = _quote_in_expanded(finding["quote"], ctx["expanded"])
            if not hit:
                errors.append(_err(stage, "finding_quote_miss",
                                   f"finding {finding_id}: {message}"))
            for code, locator_message in _check_locator(
                    layout, finding["locator"], finding["quote"]):
                errors.append(_err(stage, code,
                                   f"finding {finding_id}: {locator_message}"))

        records.append({
            "seat": seat,
            "path": path,
            "sha256": sha256_hex(path.read_bytes()),
            "data": data,
        })

    if errors:
        return errors, []

    records.sort(key=lambda item: SEAT_ORDER.index(item["seat"]))
    for index, record in enumerate(records):
        expected_prev = records[index - 1]["sha256"] if index else None
        if record["data"]["prev_stage_sha256"] != expected_prev:
            errors.append(_err(
                stage, "stage_chain_mismatch",
                f"{record['seat']}: prev_stage_sha256 "
                f"{record['data']['prev_stage_sha256']!r} != expected {expected_prev!r}"))

    panel_config = ctx.get("panel_config")
    if not panel_config:
        errors.append(_err(stage, "panel_config_missing",
                           "frozen REVIEW.md panel config unavailable"))
        return errors, []
    required = _required_seats(panel_config, ctx.get("theorem_claim_ids") or ())
    threshold = _quorum_threshold(len(required))
    by_seat = {record["seat"]: record for record in records}
    missing = [seat for seat in required if seat not in by_seat]
    failed = [seat for seat in required
              if seat in by_seat and by_seat[seat]["data"]["status"] != "ok"]
    ok_seats = [seat for seat in required
                if seat in by_seat and by_seat[seat]["data"]["status"] == "ok"]
    not_applicable = [record["seat"] for record in records
                      if record["seat"] not in set(required)]
    warnings: list[str] = []
    warnings.append(f"approved panel {panel_config['panel']!r}: required seats "
                    f"{required!r}, threshold >= {threshold} ok")
    math_added = (panel_config["panel"] == "quick"
                  and "math" in required
                  and "math" not in (panel_config.get("declared_seats")
                                     or PANEL_REQUIRED_SEATS["quick"]))
    if math_added:
        warnings.append("quick panel has theorem claim(s); math seat added to the "
                        "required panel (4/4 quorum)")
    if not_applicable:
        warnings.append(
            f"STAGE file(s) outside the approved {panel_config['panel']!r} panel are "
            f"not counted (n/a): {not_applicable!r}")
    if any(by_seat[seat]["data"]["status"] == "invalid" for seat in required
           if seat in by_seat):
        # 不直接把 invalid 当 quorum 失败（§5.2 允许 5 席 4 ok）；status 命令会报红。
        warnings.append("required seat(s) with status=invalid; quorum still applies")
    if failed and len(ok_seats) >= threshold:
        warnings.append(f"quorum met with failed/invalid seat(s): {failed!r}")
    if len(ok_seats) < threshold:
        errors.append(_err(
            stage, "quorum_shortfall",
            f"approved panel {panel_config['panel']!r} requires {len(required)} "
            f"seat(s) {required!r} (threshold: >= {threshold} ok); "
            f"ok={len(ok_seats)} {ok_seats!r}, failed/invalid={failed!r}, "
            f"missing={missing!r}, not-applicable={not_applicable!r}"))
    if errors:
        return errors, warnings

    ctx["panel_required"] = required
    ctx["panel_quorum"] = {
        "panel": panel_config["panel"],
        "required": required,
        "threshold": threshold,
        "ok": ok_seats,
        "failed": failed,
        "missing": missing,
        "not_applicable": not_applicable,
    }
    ctx["stage_records"] = records
    ctx["stage_findings"] = findings_by_id
    return [], warnings


# ─────────────────────────────────────────────────────────────────────────────
# stage 4: finding-audit（schema/闭合/verdict 一致性/summary 重算）
# ─────────────────────────────────────────────────────────────────────────────

_AUDIT_SEVERITY_BY_VERDICT = {
    "verified_defect": {"blocking", "major", "minor"},
    "verified_question": {"question"},
    "invalid": {"none"},
    "unverified": {"none"},
}


def _stage_audit(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "finding-audit"
    layout = ctx["layout"]
    errors: list[dict] = []
    audit_path: Path = layout["stage_dir"] / "FINDING-AUDIT.json"
    if not audit_path.is_file():
        errors.append(_err(stage, "audit_missing",
                           f"missing FINDING-AUDIT.json: {_rel(layout, audit_path)}"))
        return errors, []
    try:
        audit = _read_json(audit_path)
    except ValueError as exc:
        errors.append(_err(stage, "json_invalid", str(exc)))
        return errors, []
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    if not isinstance(audit, dict):
        errors.append(_err(stage, "json_invalid", "FINDING-AUDIT.json must be an object"))
        return errors, []
    if not _check_schema_instance(ctx, stage, audit, "finding-audit.schema.json", errors):
        return errors, []

    if audit["round"] != ctx["manuscript"]["round"]:
        errors.append(_err(stage, "round_mismatch",
                           f"audit round {audit['round']!r} != manuscript round"))
    if audit["manuscript_sha256"] != ctx["manuscript_sha256"]:
        errors.append(_err(stage, "manuscript_hash_mismatch",
                           "FINDING-AUDIT.manuscript_sha256 mismatch"))
    if audit["review_root_sha256"] != ctx["review_root_sha256"]:
        errors.append(_err(stage, "review_root_mismatch",
                           "FINDING-AUDIT.review_root_sha256 mismatch"))

    audit_by_id: dict[str, dict] = {}
    for finding in audit["findings"]:
        finding_id = finding["finding_id"]
        if finding_id in audit_by_id:
            errors.append(_err(stage, "finding_duplicate",
                               f"duplicate finding_id in audit: {finding_id!r}"))
            continue
        audit_by_id[finding_id] = finding
        if finding["claim_id"] not in ctx["claim_ids"]:
            errors.append(_err(stage, "claim_unknown",
                               f"audit finding {finding_id}: claim_id "
                               f"{finding['claim_id']!r} not in CLAIMS.json"))
        allowed = _AUDIT_SEVERITY_BY_VERDICT[finding["verdict"]]
        if finding["effective_severity"] not in allowed:
            errors.append(_err(
                stage, "verdict_severity",
                f"audit finding {finding_id}: verdict {finding['verdict']!r} requires "
                f"effective_severity in {sorted(allowed)}, got "
                f"{finding['effective_severity']!r}"))
        source = ctx["stage_findings"].get(finding_id)
        if source is not None and source["claim_id"] != finding["claim_id"]:
            errors.append(_err(
                stage, "claim_mismatch",
                f"audit finding {finding_id}: claim_id {finding['claim_id']!r} != "
                f"stage claim_id {source['claim_id']!r}"))

    stage_ids = set(ctx["stage_findings"])
    audit_ids = set(audit_by_id)
    for finding_id in sorted(stage_ids - audit_ids):
        errors.append(_err(stage, "finding_missing",
                           f"stage finding {finding_id!r} missing from FINDING-AUDIT.json"))
    for finding_id in sorted(audit_ids - stage_ids):
        errors.append(_err(stage, "finding_unknown",
                           f"FINDING-AUDIT.json contains finding {finding_id!r} "
                           f"not present in any STAGE-*.json"))

    computed_summary = {verdict: 0 for verdict in _AUDIT_SEVERITY_BY_VERDICT}
    for finding in audit["findings"]:
        computed_summary[finding["verdict"]] += 1
    for key, expected in computed_summary.items():
        if audit["summary"].get(key) != expected:
            errors.append(_err(stage, "summary_mismatch",
                               f"summary.{key} {audit['summary'].get(key)!r} != "
                               f"recomputed {expected}"))
    if errors:
        return errors, []

    ctx["audit"] = audit
    ctx["audit_by_id"] = audit_by_id
    return [], []


# ─────────────────────────────────────────────────────────────────────────────
# stage 5: decision（schema/effective/blocking/ceiling/blocked）
# ─────────────────────────────────────────────────────────────────────────────

_EFFECTIVE_KEYS = ("finding_id", "claim_id", "verdict", "effective_severity", "reason")


def _effective_projection(finding: dict) -> dict:
    return {key: finding.get(key) for key in _EFFECTIVE_KEYS}


def _stage_decision(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "decision"
    layout = ctx["layout"]
    errors: list[dict] = []
    decision_path: Path = layout["stage_dir"] / "DECISION.json"
    if not decision_path.is_file():
        errors.append(_err(stage, "decision_missing",
                           f"missing DECISION.json: {_rel(layout, decision_path)}"))
        return errors, []
    try:
        decision = _read_json(decision_path)
    except ValueError as exc:
        errors.append(_err(stage, "json_invalid", str(exc)))
        return errors, []
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    if not isinstance(decision, dict):
        errors.append(_err(stage, "json_invalid", "DECISION.json must be an object"))
        return errors, []
    if not _check_schema_instance(ctx, stage, decision, "decision.schema.json", errors):
        return errors, []

    if decision["round"] != ctx["manuscript"]["round"]:
        errors.append(_err(stage, "round_mismatch",
                           f"decision round {decision['round']!r} != manuscript round"))
    if decision["manuscript_sha256"] != ctx["manuscript_sha256"]:
        errors.append(_err(stage, "manuscript_hash_mismatch",
                           "DECISION.manuscript_sha256 mismatch"))
    if decision["review_root_sha256"] != ctx["review_root_sha256"]:
        errors.append(_err(stage, "review_root_mismatch",
                           "DECISION.review_root_sha256 mismatch"))

    effective_ids: set[str] = set()
    for finding in decision["effective_findings"]:
        finding_id = finding["finding_id"]
        if finding_id in effective_ids:
            errors.append(_err(stage, "effective_finding_duplicate",
                               f"duplicate effective finding: {finding_id!r}"))
            continue
        effective_ids.add(finding_id)
        source = ctx["audit_by_id"].get(finding_id)
        if source is None:
            errors.append(_err(stage, "effective_finding_unknown",
                               f"effective finding {finding_id!r} not in audit"))
            continue
        for key in ("claim_id", "verdict", "effective_severity"):
            if finding[key] != source[key]:
                errors.append(_err(
                    stage, "effective_finding_mismatch",
                    f"effective finding {finding_id}: {key} {finding[key]!r} != "
                    f"audit {source[key]!r}"))
    required_ids = {finding_id for finding_id, finding in ctx["audit_by_id"].items()
                    if finding["verdict"] in ("verified_defect", "verified_question")}
    for finding_id in sorted(required_ids - effective_ids):
        errors.append(_err(stage, "effective_finding_missing",
                           f"audit finding {finding_id!r} "
                           f"(verified_defect/verified_question) missing from "
                           f"effective_findings"))

    derived_blocking = [_effective_projection(finding)
                        for finding in decision["effective_findings"]
                        if finding["effective_severity"] == "blocking"
                        and finding["verdict"] == "verified_defect"]
    if not _json_equal(decision["blocking"], derived_blocking):
        errors.append(_err(
            stage, "blocking_mismatch",
            "DECISION.blocking != [f for f in effective_findings if "
            "effective_severity=='blocking' and verdict=='verified_defect']"))

    blocking_count = len(derived_blocking)
    major_count = sum(1 for finding in decision["effective_findings"]
                      if finding["effective_severity"] == "major"
                      and finding["verdict"] == "verified_defect")
    recommendation = decision["recommendation"]
    if blocking_count and recommendation not in ("major_revision", "reject"):
        errors.append(_err(stage, "ceiling",
                           f"blocking={blocking_count} requires recommendation "
                           f"major_revision|reject, got {recommendation!r}"))
    if not blocking_count and major_count and recommendation == "accept":
        errors.append(_err(stage, "ceiling",
                           f"{major_count} major finding(s) without blocking: "
                           f"recommendation cannot be 'accept'"))
    if recommendation == "accept" and (blocking_count or major_count):
        errors.append(_err(stage, "ceiling",
                           "recommendation 'accept' requires blocking=[] and no major"))
    if decision["acceptance"] is not False:
        errors.append(_err(stage, "acceptance", "DECISION.acceptance must be false"))

    # stage_hashes / stage_chain 逐环（内部一致性；实际文件字节由 freeze 复核）
    chain = decision["stage_chain"]
    chain_stages = [link["stage"] for link in chain]
    if len(chain_stages) != len(set(chain_stages)):
        errors.append(_err(stage, "stage_chain_invalid",
                           "DECISION.stage_chain contains duplicate stage entries"))
    expected_order = [seat for seat in SEAT_ORDER if seat in set(chain_stages)]
    if chain_stages != expected_order:
        errors.append(_err(stage, "stage_chain_invalid",
                           f"DECISION.stage_chain order {chain_stages!r} != canonical "
                           f"{expected_order!r}"))
    declared_hashes = decision["stage_hashes"]
    for index, link in enumerate(chain):
        if index == 0:
            if link["prev_stage_sha256"] is not None:
                errors.append(_err(stage, "stage_chain_invalid",
                                   "first stage_chain link must have "
                                   "prev_stage_sha256=null"))
        elif link["prev_stage_sha256"] != chain[index - 1]["sha256"]:
            errors.append(_err(stage, "stage_chain_invalid",
                               f"stage_chain link {link['stage']!r}: "
                               f"prev_stage_sha256 != previous link sha256"))
        if link["stage"] in declared_hashes and \
                declared_hashes[link["stage"]] != link["sha256"]:
            errors.append(_err(stage, "stage_chain_invalid",
                               f"stage_chain link {link['stage']!r}: sha256 != "
                               f"stage_hashes entry"))
    for seat in sorted(set(declared_hashes) - set(chain_stages)):
        errors.append(_err(stage, "stage_chain_invalid",
                           f"stage_hashes has stage {seat!r} absent from stage_chain"))

    if decision["status"] == "blocked":
        if recommendation not in ("major_revision", "reject"):
            errors.append(_err(stage, "decision_blocked_ceiling",
                               f"status='blocked' requires recommendation "
                               f"major_revision|reject, got {recommendation!r}"))
        errors.append(_err(stage, "decision_blocked",
                           "DECISION.status='blocked' (quorum/failure) → review invalid"))
    if errors:
        return errors, []

    ctx["decision"] = decision
    ctx["derived_blocking"] = derived_blocking
    return [], []


# ─────────────────────────────────────────────────────────────────────────────
# stage 6: freeze（实际文件字节 vs DECISION 冻结快照；上游 hash 复核）
# ─────────────────────────────────────────────────────────────────────────────

def _stage_freeze(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "freeze"
    layout = ctx["layout"]
    decision = ctx["decision"]
    errors: list[dict] = []
    stages = {record["seat"]: record for record in ctx["stage_records"]}
    hashes = decision["stage_hashes"]

    for seat in sorted(stages):
        record = stages[seat]
        if seat not in hashes:
            errors.append(_err(stage, "freeze_stage_missing",
                               f"DECISION.stage_hashes missing seat {seat!r}"))
        elif hashes[seat] != record["sha256"]:
            errors.append(_err(
                stage, "freeze_stage_hash_mismatch",
                f"{seat}: DECISION.stage_hashes {hashes[seat]} != actual file "
                f"sha256 {record['sha256']}"))
    for seat in sorted(set(hashes) - set(stages)):
        errors.append(_err(stage, "freeze_stage_extra",
                           f"DECISION.stage_hashes has unknown stage {seat!r}"))

    expected_chain = []
    previous = None
    for record in ctx["stage_records"]:
        expected_chain.append({
            "stage": record["seat"],
            "sha256": record["sha256"],
            "prev_stage_sha256": previous,
        })
        previous = record["sha256"]
    if not _json_equal(decision["stage_chain"], expected_chain):
        errors.append(_err(
            stage, "freeze_chain_mismatch",
            "DECISION.stage_chain != recomputed chain over actual STAGE-*.json bytes"))

    # “stage 6 未改上游”：用记录值重算上游 hash（最强可确定口径；无 mtime/签名证明）。
    inputs_root = layout["inputs"]
    try:
        actual_inputs, problems = _walk_inputs(inputs_root)
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot re-read inputs/: {exc}") from exc
    if problems:
        errors.append(_err(stage, "freeze_upstream_mismatch",
                           f"inputs/ changed after preflight: {problems[0]}"))
    elif manuscript_sha256(actual_inputs) != ctx["manuscript_sha256"]:
        errors.append(_err(stage, "freeze_upstream_mismatch",
                           "manuscript_sha256 changed between validation stages"))
    try:
        if review_root_sha256(_read_text(layout["review_md"])) != ctx["review_root_sha256"]:
            errors.append(_err(stage, "freeze_upstream_mismatch",
                               "REVIEW.md changed between validation stages"))
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
    for record in ctx["stage_records"]:
        seat = record["seat"]
        criteria_path = layout["criteria_dir"] / f"CRITERIA-{seat}.md"
        if criteria_path.is_file():
            try:
                if criteria_hash(_read_text(criteria_path)) != record["data"]["criteria_hash"]:
                    errors.append(_err(stage, "freeze_upstream_mismatch",
                                       f"{seat}: CRITERIA-{seat}.md changed after stage"))
            except ReviewSchemaError as exc:
                errors.append(_err(stage, "encoding_invalid", str(exc)))
        if record["data"]["input_hashes"]["manuscript_sha256"] != \
                manuscript_sha256(actual_inputs):
            errors.append(_err(stage, "freeze_upstream_mismatch",
                               f"{seat}: recorded manuscript input hash no longer matches"))
    if errors:
        return errors, []
    return [], []


# ─────────────────────────────────────────────────────────────────────────────
# stage 7: response（--response；不参与投稿 blocking）
# ─────────────────────────────────────────────────────────────────────────────

_REQUIRED_RESPONSE_COLUMNS = {
    "comment_id": ("comment_id",),
    "quote": ("意见原文", "quote"),
    "reply": ("回复", "reply"),
    "change_locator": ("修改位置", "change_locator", "change locator"),
    "landing_evidence": ("landing 证据", "landing_evidence", "landing evidence"),
    "status": ("状态", "status"),
}


def _header_key(cell: str) -> str | None:
    normalized = normalize_common(cell).lower()
    for key, aliases in _REQUIRED_RESPONSE_COLUMNS.items():
        if normalized in aliases:
            return key
    return None


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def _is_separator_row(cells: list[str]) -> bool:
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", cell.strip()) for cell in cells)


def _parse_response_matrix(text: str) -> tuple[dict[str, int], list[dict], list[str]]:
    """返回 (列映射, 行列表, 错误)。行内 key 为 comment_id/quote/reply/... """
    lines = text.splitlines()
    header_index = None
    for index, line in enumerate(lines):
        if line.strip().startswith("|") and _header_key_present(line):
            header_index = index
            break
    if header_index is None:
        return {}, [], ["RESPONSE-MATRIX.md: no table header with required columns"]
    header_cells = _split_table_row(lines[header_index])
    column_map: dict[str, int] = {}
    for index, cell in enumerate(header_cells):
        key = _header_key(cell)
        if key and key not in column_map:
            column_map[key] = index
    missing = [key for key in _REQUIRED_RESPONSE_COLUMNS if key not in column_map]
    if missing:
        return column_map, [], [f"RESPONSE-MATRIX.md: missing columns {missing}"]
    rows: list[dict] = []
    for line in lines[header_index + 1:]:
        if not line.strip().startswith("|"):
            continue
        cells = _split_table_row(line)
        if _is_separator_row(cells):
            continue
        if len(cells) != len(header_cells):
            return column_map, rows, [
                f"RESPONSE-MATRIX.md: row has {len(cells)} cells, header has "
                f"{len(header_cells)}: {line.strip()!r}"]
        row = {key: cells[index].strip() for key, index in column_map.items()}
        rows.append(row)
    return column_map, rows, []


def _header_key_present(line: str) -> bool:
    return any(_header_key(cell) for cell in _split_table_row(line))


def _strip_code_ticks(value: str) -> str:
    stripped = value.strip()
    if len(stripped) >= 2 and stripped.startswith("`") and stripped.endswith("`"):
        return stripped[1:-1].strip()
    return stripped


def _load_response_comments(path: Path) -> tuple[list[dict] | None, list[str]]:
    if not path.is_file():
        return None, [f"missing response/comments.json: {path}"]
    try:
        data = _read_json(path)
    except ValueError as exc:
        return None, [str(exc)]
    except ReviewSchemaError as exc:
        return None, [str(exc)]
    if isinstance(data, list):
        comments = data
    elif isinstance(data, dict) and isinstance(data.get("comments"), list):
        comments = data["comments"]
    else:
        return None, ["response/comments.json must be an object with comments[] or an array"]
    problems: list[str] = []
    cleaned: list[dict] = []
    seen: set[str] = set()
    for index, comment in enumerate(comments):
        local: list[str] = []
        if not isinstance(comment, dict):
            problems.append(f"comments[{index}] must be an object")
            continue
        for key in ("comment_id", "quote", "locator"):
            if key not in comment:
                local.append(f"comments[{index}] missing {key!r}")
        if local:
            problems.extend(local)
            continue
        comment_id = comment["comment_id"]
        if not isinstance(comment_id, str) or not comment_id.strip():
            problems.append(f"comments[{index}].comment_id must be a non-empty string")
            continue
        if comment_id in seen:
            problems.append(f"duplicate comment_id: {comment_id!r}")
            continue
        seen.add(comment_id)
        locator = comment["locator"]
        if not isinstance(locator, dict):
            problems.append(f"comments[{index}].locator must be an object")
            continue
        for key, kind in (("file", str), ("line_start", int), ("line_end", int)):
            if not isinstance(locator.get(key), kind) or isinstance(locator.get(key), bool):
                local.append(f"comments[{index}].locator.{key} type invalid")
        if not isinstance(comment["quote"], str) or not comment["quote"].strip():
            local.append(f"comments[{index}].quote must be a non-empty string")
        if local:
            problems.extend(local)
            continue
        cleaned.append(comment)
    return cleaned, problems


_LOCATOR_RE = re.compile(
    r"^(?P<path>.+?)\s*:\s*(?P<start>\d+)(?:\s*-\s*(?P<end>\d+))?$")
_QUOTE_HASH_RE = re.compile(
    r"quote_hash\s*=\s*`?[^\s,;，；|`]+`?", re.IGNORECASE)
# 旧矩阵的 landing 列是说明文字（`revision <path> line <N>` / `revised ...`），
# 不是正文证据；只有这种明确旧式说明才允许回退到意见原文命中。
_LEGACY_LANDING_RE = re.compile(
    r"^(?:revision|revised)\s+(?P<path>.+?)\s+line\s+(?P<line>\d+)$",
    re.IGNORECASE)


def _normalize_landing_evidence(value: str) -> str:
    """landing 证据去掉 quote_hash=… 标记后按 normalize_tex 归一化。

    quote_hash 只是矩阵里的辅助标记（正文里的实际修订文字才是证据），
    因此不能让它参与子串比对；分隔标点一并剥掉。
    """
    without_hash = _QUOTE_HASH_RE.sub("", value)
    cleaned = _strip_code_ticks(without_hash).strip(" \t,;，；|")
    return normalize_tex(cleaned)


def _parse_change_locator(value: str, revision_root: Path) -> tuple[
        str, int, int, str, list[str]]:
    """解析 `修改位置`，返回 (revision 内相对路径, start, end, 全文, 行列表)。

    只接受 revision/ 内的文件：safe_relative 封堵绝对路径、`..`、symlink 逃逸；
    行号 1-based、end>=start、end 不超过文件行数。任何失败抛 ValueError。
    """
    raw = _strip_code_ticks(value)
    match = _LOCATOR_RE.match(raw)
    if match is None:
        raise ValueError(
            f"cannot parse 修改位置 {value!r}; expected <path>:<start>[-<end>]")
    path = match.group("path").strip()
    start = int(match.group("start"))
    end = int(match.group("end")) if match.group("end") else start
    if start < 1:
        raise ValueError(f"line numbers are 1-based: {value!r}")
    if end < start:
        raise ValueError(f"end line precedes start line: {value!r}")

    rel = path
    for prefix in ("response/revision/", "revision/"):
        if rel.startswith(prefix):
            rel = rel[len(prefix):]
            break
    if rel.startswith("./"):
        rel = rel[2:]
    try:
        target = path_safety.safe_relative(revision_root, rel)
    except ValueError:
        raise ValueError(
            f"path must stay inside response/revision/: {path!r}") from None
    if not target.is_file():
        raise ValueError(f"revision file missing or not a file: {path!r}")
    text = _read_text(target)
    lines = text.splitlines()
    if end > len(lines):
        raise ValueError(
            f"line range {start}-{end} outside {path!r} ({len(lines)} lines)")
    return rel, start, end, text, lines


def _locator_segment(lines: list[str], start: int, end: int) -> str:
    return normalize_tex("\n".join(lines[start - 1:end]))


def _stage_response(ctx: dict) -> tuple[list[dict], list[str]]:
    stage = "response"
    layout = ctx["layout"]
    errors: list[dict] = []
    response_dir: Path = layout["response_dir"]
    comments_path = response_dir / "comments.json"
    revision_path = response_dir / "revision" / "main.tex"
    reply_path = response_dir / "reply.md"
    matrix_path: Path = layout["matrix"]

    comments, comment_problems = _load_response_comments(comments_path)
    for problem in comment_problems:
        errors.append(_err(stage, "response_comments_invalid", problem))
    if not revision_path.is_file():
        errors.append(_err(stage, "response_input_missing",
                           f"missing revision/main.tex: {_rel(layout, revision_path)}"))
    if not reply_path.is_file():
        errors.append(_err(stage, "response_input_missing",
                           f"missing reply.md: {_rel(layout, reply_path)}"))
    elif not _read_text(reply_path).strip():
        errors.append(_err(stage, "response_input_missing", "reply.md is empty"))
    if not matrix_path.is_file():
        errors.append(_err(stage, "response_matrix_missing",
                           f"missing RESPONSE-MATRIX.md: {_rel(layout, matrix_path)}"))
    if errors:
        return errors, []

    try:
        _read_text(revision_path)
        matrix_text = _read_text(matrix_path)
    except ReviewSchemaError as exc:
        errors.append(_err(stage, "encoding_invalid", str(exc)))
        return errors, []
    _, rows, matrix_problems = _parse_response_matrix(matrix_text)
    for problem in matrix_problems:
        errors.append(_err(stage, "response_matrix_invalid", problem))
    if matrix_problems:
        return errors, []

    rows_by_id: dict[str, dict] = {}
    for index, row in enumerate(rows):
        comment_id = _strip_code_ticks(row["comment_id"])
        if not comment_id:
            errors.append(_err(stage, "response_row_invalid",
                               f"matrix row {index}: empty comment_id"))
            continue
        if comment_id in rows_by_id:
            errors.append(_err(stage, "response_comment_duplicate",
                               f"matrix row duplicated for comment_id {comment_id!r}"))
            continue
        rows_by_id[comment_id] = row

    comment_ids = {comment["comment_id"] for comment in comments or []}
    for comment_id in sorted(comment_ids - set(rows_by_id)):
        errors.append(_err(stage, "response_missing_row",
                           f"comment {comment_id!r} missing from RESPONSE-MATRIX.md"))
    for comment_id in sorted(set(rows_by_id) - comment_ids):
        errors.append(_err(stage, "response_orphan_comment",
                           f"RESPONSE-MATRIX.md row for unknown comment {comment_id!r}"))

    for comment in comments or []:
        comment_id = comment["comment_id"]
        row = rows_by_id.get(comment_id)
        if row is None:
            continue
        reply = row["reply"].strip()
        if not reply:
            errors.append(_err(stage, "response_missing_reply",
                               f"comment {comment_id!r} has no reply"))
        if normalize_common(row["quote"]) != normalize_common(comment["quote"]):
            errors.append(_err(stage, "response_quote_mismatch",
                               f"comment {comment_id!r}: matrix 意见原文 != comments.json quote"))
        status = _strip_code_ticks(row["status"]).lower()
        if status not in ("addressed", "unaddressed", "partial"):
            errors.append(_err(stage, "response_status",
                               f"comment {comment_id!r}: status must be "
                               f"addressed|unaddressed|partial, got {row['status']!r}"))
            continue
        if status == "unaddressed":
            # 作者显式自认未处理：即使修订稿里恰好能搜到 quote，也必须挡住重投门。
            errors.append(_err(
                stage, "response_unaddressed_declared",
                f"comment {comment_id!r}: matrix declares status 'unaddressed' "
                f"→ resubmission gate fails"))
            continue
        if status in ("addressed", "partial"):
            locator_value = _strip_code_ticks(row["change_locator"])
            if not locator_value:
                errors.append(_err(stage, "response_missing_locator",
                                   f"comment {comment_id!r}: status {status!r} requires "
                                   f"修改位置/change_locator"))
                continue
            revision_root = response_dir / "revision"
            try:
                rel_path, line_start, line_end, _target_text, target_lines = \
                    _parse_change_locator(locator_value, revision_root)
            except (ValueError, ReviewSchemaError) as exc:
                errors.append(_err(stage, "response_locator_invalid",
                                   f"comment {comment_id!r}: {exc}"))
                continue

            normalized_quote = normalize_tex(comment["quote"])
            landing_text = _normalize_landing_evidence(row["landing_evidence"])
            # 证据必须落在 locator 指定的行段内，而不是文件任意位置：
            # 否则“locator 指向无关修改 + 证据在别处”会误判为已处理。
            segment = _locator_segment(target_lines, line_start, line_end)
            landing_ok = bool(landing_text) and landing_text in segment
            # 旧矩阵的 landing 列是说明文字（如“revision main.tex line N”）；
            # 只有明确匹配旧式说明、且声明的 path/line 与 locator 对齐时，才回退
            # 用意见原文在该行段内命中。新矩阵的空 landing 或编造 landing 不得靠
            # quote 兜底，否则“landing 与 locator 明显矛盾 + quote 恰在行段”会误判。
            legacy_match = _LEGACY_LANDING_RE.match(landing_text)
            legacy_ok = False
            if legacy_match is not None:
                declared_path = legacy_match.group("path").strip().strip("`")
                declared_line = int(legacy_match.group("line"))
                locator_path = Path(str(rel_path))
                declared = Path(declared_path)
                path_ok = (declared == locator_path
                           or declared.name == locator_path.name)
                line_ok = line_start <= declared_line <= line_end
                legacy_ok = (path_ok and line_ok and bool(normalized_quote)
                             and normalized_quote in segment)
            if not landing_ok and not legacy_ok:
                errors.append(_err(
                    stage, "response_unaddressed",
                    f"comment {comment_id!r}: declared {status!r} but landing 证据 "
                    f"not found in locator segment {rel_path}:{line_start}"
                    f"{'' if line_end == line_start else f'-{line_end}'} "
                    f"→ treated as unaddressed"))
    if errors:
        return errors, []
    return [], []


# ─────────────────────────────────────────────────────────────────────────────
# 编排 / status / 人类可读格式
# ─────────────────────────────────────────────────────────────────────────────

def review_validate(directory: str | Path, *, response: bool = False,
                    schema_dir: str | Path | None = None) -> dict:
    """确定性校验；返回 {schema_version, valid, earliest_failure, errors, warnings}。

    校验按 preflight → claims → stages → finding-audit → decision → freeze
    （必要时 response）顺序执行，命中第一个失败 stage 即停（最早失败优先）。
    usage/IO（目录不存在/不可读/schema 缺失）→ 抛 ReviewUsageError（CLI exit 2）。
    """
    layout = resolve_layout(directory)
    ctx = {
        "layout": layout,
        "schema_dir": Path(schema_dir) if schema_dir else _schema_dir(),
    }
    warnings: list[str] = list(BASE_WARNINGS)
    errors: list[dict] = []
    sections = [
        ("preflight", _stage_preflight),
        ("claims", _stage_claims),
        ("stages", _stage_stages),
        ("finding-audit", _stage_audit),
        ("decision", _stage_decision),
        ("freeze", _stage_freeze),
    ]
    for _name, section in sections:
        stage_errors, stage_warnings = section(ctx)
        warnings.extend(stage_warnings)
        if stage_errors:
            errors.extend(stage_errors)
            break
    if response and not errors:
        stage_errors, stage_warnings = _stage_response(ctx)
        warnings.extend(stage_warnings)
        errors.extend(stage_errors)

    earliest = errors[0]["stage"] if errors else None
    return {
        "schema_version": SCHEMA_VERSION,
        "valid": not errors,
        "earliest_failure": earliest,
        "errors": errors,
        "warnings": warnings,
    }


def _lenient_counts(layout: dict) -> tuple[dict[str, str], dict[str, int]]:
    """status 用：逐 seat 状态 + verdict 计数（不 short-circuit、不抛内容错误）。"""
    statuses: dict[str, str] = {}
    verdict_counts = {verdict: 0 for verdict in _AUDIT_SEVERITY_BY_VERDICT}
    stage_dir = layout["stage_dir"]
    try:
        stage_files = sorted(stage_dir.glob("STAGE-*.json"))
    except OSError as exc:
        raise ReviewUsageError(f"review: cannot list {stage_dir}: {exc}") from exc
    for path in stage_files:
        match = _STAGE_FILE_RE.match(path.name)
        seat = match.group(1) if match else path.stem
        try:
            data = json.loads(_read_text(path))
        except (ValueError, ReviewSchemaError):
            statuses[seat] = "unreadable"
            continue
        if not isinstance(data, dict) or not isinstance(data.get("status"), str):
            statuses[seat] = "unreadable"
            continue
        statuses[seat] = data["status"]
        for finding in data.get("findings") or []:
            if isinstance(finding, dict) and finding.get("verdict") in verdict_counts:
                verdict_counts[finding["verdict"]] += 1

    audit_path = stage_dir / "FINDING-AUDIT.json"
    if audit_path.is_file():
        try:
            audit = json.loads(_read_text(audit_path))
        except (ValueError, ReviewSchemaError):
            audit = None
        if isinstance(audit, dict) and isinstance(audit.get("summary"), dict):
            summary = audit["summary"]
            if all(isinstance(summary.get(key), int) for key in verdict_counts):
                verdict_counts = {key: summary[key] for key in verdict_counts}
    return statuses, verdict_counts


def _lenient_decision(layout: dict) -> tuple[dict | None, int, bool]:
    decision_path = layout["stage_dir"] / "DECISION.json"
    if not decision_path.is_file():
        return None, 0, False
    try:
        decision = json.loads(_read_text(decision_path))
    except (ValueError, ReviewSchemaError):
        return None, 0, False
    if not isinstance(decision, dict):
        return None, 0, False
    blocking = decision.get("blocking")
    blocking_count = len(blocking) if isinstance(blocking, list) else 0
    blocked = decision.get("status") == "blocked"
    summary = {
        "status": decision.get("status"),
        "recommendation": decision.get("recommendation"),
        "acceptance": decision.get("acceptance"),
    }
    return summary, blocking_count, blocked


def _lenient_panel(layout: dict) -> dict | None:
    """status 用：读取冻结 panel 配置并推导必需席位；坏配置只报告不抛。"""
    review_path: Path = layout["review_md"]
    if not review_path.is_file():
        return None
    try:
        text = _read_text(review_path)
    except (OSError, ReviewSchemaError):
        return None
    config, errors = parse_review_panel(text)
    if config is None:
        return {"mode": None, "required": [], "errors": [message for _, message in errors]}
    theorem_ids: list[str] = []
    claims_path: Path = layout["claims"]
    if claims_path.is_file():
        try:
            claims_doc = json.loads(_read_text(claims_path))
        except (ValueError, ReviewSchemaError):
            claims_doc = None
        if isinstance(claims_doc, dict) and isinstance(claims_doc.get("claims"), list):
            theorem_ids = [claim["claim_id"] for claim in claims_doc["claims"]
                           if isinstance(claim, dict)
                           and claim.get("claim_type") == "theorem"
                           and claim.get("claim_id")]
    required = _required_seats(config, theorem_ids)
    return {
        "mode": config["panel"],
        "declared_seats": config.get("declared_seats"),
        "required": required,
        "threshold": _quorum_threshold(len(required)),
        "math_added_for_theorem": (config["panel"] == "quick"
                                   and bool(theorem_ids)
                                   and "math" not in (config.get("declared_seats")
                                                      or PANEL_REQUIRED_SEATS["quick"])),
        "errors": [message for _, message in errors],
    }


def review_status(directory: str | Path, *, schema_dir: str | Path | None = None) -> dict:
    """只读摘要；返回结构在 validate 基础上增加 stage/finding/blocking/decision。"""
    layout = resolve_layout(directory)
    validation = review_validate(directory, schema_dir=schema_dir)
    statuses, verdict_counts = _lenient_counts(layout)
    decision, blocking_count, decision_blocked = _lenient_decision(layout)
    invalid_stages = sorted(seat for seat, value in statuses.items() if value == "invalid")
    unreadable_stages = sorted(seat for seat, value in statuses.items()
                               if value == "unreadable")
    ok_count = sum(1 for value in statuses.values() if value == "ok")
    round_name = None
    manuscript = layout["manuscript"]
    if manuscript.is_file():
        try:
            data = json.loads(_read_text(manuscript))
            if isinstance(data, dict):
                round_name = data.get("round")
        except (ValueError, ReviewSchemaError):
            round_name = None
    panel_summary = _lenient_panel(layout)
    if panel_summary and panel_summary.get("required"):
        required = set(panel_summary["required"])
        panel_summary["ok"] = [seat for seat in panel_summary["required"]
                               if statuses.get(seat) == "ok"]
        panel_summary["failed"] = [seat for seat in panel_summary["required"]
                                   if seat in statuses and statuses[seat] != "ok"]
        panel_summary["missing"] = [seat for seat in panel_summary["required"]
                                    if seat not in statuses]
        panel_summary["not_applicable"] = [seat for seat in statuses
                                           if seat not in required]
    payload = dict(validation)
    payload.update({
        "layout": layout["kind"],
        "round": round_name,
        "stage_completion": {
            "present": len(statuses),
            "ok": ok_count,
            "seats": statuses,
        },
        "invalid_stages": invalid_stages,
        "unreadable_stages": unreadable_stages,
        "finding_counts": verdict_counts,
        "blocking": blocking_count,
        "decision": decision,
        "decision_blocked": decision_blocked,
        "panel": panel_summary,
    })
    return payload


def status_exit_code(payload: dict) -> int:
    """status：0=摘要可读且无 invalid/blocked；1=有 invalid/blocked（含 blocking finding）。"""
    clean = (payload.get("valid") is True
             and not payload.get("invalid_stages")
             and not payload.get("unreadable_stages")
             and not payload.get("decision_blocked")
             and int(payload.get("blocking") or 0) == 0)
    return 0 if clean else 1


def format_validation(payload: dict) -> str:
    lines = [f"review validate: {'VALID' if payload['valid'] else 'INVALID'}"]
    if payload.get("earliest_failure"):
        lines.append(f"earliest failure: {payload['earliest_failure']}")
    for error in payload.get("errors") or []:
        lines.append(f"  [{error['stage']}] {error['code']}: {error['message']}")
    if payload["valid"]:
        lines.append("all requested stages passed (preflight -> claims -> stages -> "
                     "finding-audit -> decision -> freeze; response when --response)")
    for warning in payload.get("warnings") or []:
        lines.append(f"warning: {warning}")
    return "\n".join(lines)


def format_status(payload: dict) -> str:
    lines = [f"review status: {payload.get('round') or '?'} ({payload.get('layout')})"]
    if payload.get("earliest_failure"):
        lines.append(f"earliest failure: {payload['earliest_failure']}")
    completion = payload.get("stage_completion") or {}
    seats = completion.get("seats") or {}
    seat_text = ", ".join(f"{seat}={value}" for seat, value in sorted(seats.items())) or "none"
    panel = payload.get("panel") or {}
    if panel.get("mode"):
        lines.append(f"panel: {panel['mode']} required={panel.get('required')} "
                     f"threshold={panel.get('threshold')}")
    lines.append(f"stages: {completion.get('ok', 0)}/{completion.get('present', 0)} ok "
                 f"({seat_text})")
    if payload.get("invalid_stages") or payload.get("unreadable_stages"):
        lines.append(f"invalid stages: "
                     f"{sorted(set(payload.get('invalid_stages') or []) | set(payload.get('unreadable_stages') or []))}")
    counts = payload.get("finding_counts") or {}
    lines.append("findings: " + " ".join(f"{key}={counts.get(key, 0)}"
                                         for key in ("verified_defect", "verified_question",
                                                     "invalid", "unverified")))
    lines.append(f"blocking: {payload.get('blocking', 0)}")
    decision = payload.get("decision")
    if decision:
        lines.append(f"decision: {decision.get('status')} / "
                     f"{decision.get('recommendation')}")
    else:
        lines.append("decision: none")
    for error in payload.get("errors") or []:
        lines.append(f"  [{error['stage']}] {error['code']}: {error['message']}")
    return "\n".join(lines)
