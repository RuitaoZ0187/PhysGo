"""proof-redteam 骨架/终审/校验（P5 命令层，phy-derivation-review --mode proof 用）。

本地 frontmatter 契约（skill 正文已文档化，不再依赖官方 helper）：
status / claim_id / claim_text / artifact_type / schema_version /
proof_artifact_path（finalize 后）/ proof_artifact_sha256（证据文件完整哈希）/
claim_sha256（claim 文本规范化哈希——claim 修订后旧审计失效）/
proof_locator（审计定位的证明段 `<path>:<start>[-<end>]`；二进制证据为 `<path>:bytes`）/
proof_segment_sha256（定位段规范化哈希）/ sha256（正文哈希，finalize 后）/ audited_at。

validate 输出分两块：
  structure   结构校验（frontmatter/schema/正文哈希/证据绑定/claim 绑定/段定位）
  conclusion  审查结论（passed 要求库存/覆盖/反例探测/理由四段各有实质内容、
              固定 claim 标识、声明段与 claim 一致；gaps_found/human_needed 是
              合法非通过结论，不做 passed 内容门）
`valid` 仍是两块都通过；`errors` 是两块错误合并（CLI exit 1 / review theorem gate 兼容）。
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from datetime import datetime
from pathlib import Path

ALLOWED_STATUSES = ("gaps_found", "human_needed", "passed")
SKELETON_STATUSES = ("gaps_found", "human_needed")  # passed 只能由 finalize 生成

_FRONT_RE = re.compile(r"^---\n(.*?)\n---\n?", re.DOTALL)
_SECTION_HEADING_RE = re.compile(r"^#{1,6}\s+(.*\S)\s*$")
_BULLET_RE = re.compile(r"^(?:[-*+]|\d+[.)])\s+")
_LOCATOR_LINE_RE = re.compile(r"^locator\s*:\s*(.*)$", re.IGNORECASE)
_LOCATOR_VALUE_RE = re.compile(r"^(?P<path>.+?):(?P<start>\d+)(?:-(?P<end>\d+))?$")
_WS_RE = re.compile(r"\s+")

_REQUIRED_SECTIONS = (
    ("inventory", ("库存", "inventory")),
    ("coverage", ("覆盖", "coverage")),
    ("probes", ("对抗性探测", "反例探测", "probes")),
    ("rationale", ("理由", "rationale")),
)
_DECLARATION_SECTIONS = ("声明", "claim", "declaration")
_MIN_ITEM_CHARS = 6
_PLACEHOLDER_VALUES = {
    "todo", "tbd", "fixme", "xxx", "n/a", "na", "none", "null", "nil",
    "-", "--", "...", "…", "待补", "待定", "占位", "空",
}
_UNCHECKED_MARKERS = (
    "todo", "tbd", "fixme", "xxx", "未核对", "未检查", "未核验", "未验证",
    "unchecked", "not checked", "not verified", "placeholder", "占位",
)


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"cannot read {path}: {exc}") from exc


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".md.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _normalize_text(value: str) -> str:
    text = unicodedata.normalize("NFC", value.replace("\r\n", "\n")).strip()
    return _WS_RE.sub(" ", text)


def _body_sha(text: str) -> str:
    body = _FRONT_RE.sub("", text, count=1)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]


def _claim_sha(claim_text: str) -> str:
    return hashlib.sha256(_normalize_text(claim_text).encode("utf-8")).hexdigest()


def _segment_sha(segment: str) -> str:
    return hashlib.sha256(_normalize_text(segment).encode("utf-8")).hexdigest()


def _render_frontmatter(fields: dict) -> str:
    lines = ["---"]
    for key in ("artifact_type", "schema_version", "status", "claim_id", "claim_text",
                "claim_sha256", "proof_artifact_path", "proof_artifact_sha256",
                "proof_locator", "proof_segment_sha256", "audited_at", "sha256"):
        if fields.get(key) is not None:
            value = fields[key]
            if isinstance(value, str) and "\n" in value:
                lines.append(f"{key}: |")
                for sub in value.splitlines():
                    lines.append(f"  {sub}")
            else:
                lines.append(f"{key}: {value}")
    lines.append("---")
    return "\n".join(lines)


def _parse_frontmatter(text: str) -> dict | None:
    """解析 frontmatter（含 `key: |` 多行块）；无 --- 块返回 None。"""
    match = _FRONT_RE.match(text)
    if match is None:
        return None
    fields: dict[str, str] = {}
    lines = match.group(1).splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        if ":" not in line:
            index += 1
            continue
        key, _, raw_value = line.partition(":")
        key = key.strip()
        value = raw_value.strip()
        if value in ("|", ">"):
            block: list[str] = []
            index += 1
            while index < len(lines) and (lines[index].startswith("  ")
                                          or lines[index].startswith("\t")):
                if lines[index].startswith("  "):
                    block.append(lines[index][2:])
                else:
                    block.append(lines[index][1:])
                index += 1
            fields[key] = "\n".join(block).strip()
            continue
        fields[key] = value
        index += 1
    return fields


def _split_sections(body: str) -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {}
    current: str | None = None
    for raw in body.splitlines():
        heading = _SECTION_HEADING_RE.match(raw.strip())
        if heading is not None:
            current = heading.group(1).strip()
            sections.setdefault(current, [])
            continue
        if current is not None and raw.strip():
            sections[current].append(raw.strip())
    return sections


def _section_lines(sections: dict[str, list[str]], aliases: tuple[str, ...]) -> list[str] | None:
    for heading, lines in sections.items():
        lowered = heading.lower()
        if any(alias.lower() in lowered for alias in aliases):
            return lines
    return None


def _item_text(line: str) -> str:
    return _BULLET_RE.sub("", line.strip()).strip().strip("`").strip()


def _is_placeholder(text: str) -> bool:
    lowered = _normalize_text(text).lower()
    if not lowered:
        return True
    normalized = lowered.strip(" .:;!?，。；：`'\"()[]{}")
    if normalized in _PLACEHOLDER_VALUES:
        return True
    for marker in _PLACEHOLDER_VALUES:
        if marker and (normalized == marker
                       or normalized.startswith(marker + ":")
                       or normalized.startswith(marker + " ")):
            return True
    return False


def _has_unchecked_marker(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in _UNCHECKED_MARKERS)


def _audit_content(body: str) -> tuple[dict[str, int], list[str]]:
    """passed 审计结论门：四段各有实质内容，且不得自报未核对/占位。"""
    sections = _split_sections(body)
    counts: dict[str, int] = {}
    errors: list[str] = []
    for key, aliases in _REQUIRED_SECTIONS:
        lines = _section_lines(sections, aliases)
        if lines is None:
            errors.append(f"passed audit missing required section: {aliases[0]}")
            counts[key] = 0
            continue
        texts = [text for text in (_item_text(line) for line in lines) if text]
        substantive = [text for text in texts
                       if len(text) >= _MIN_ITEM_CHARS and not _is_placeholder(text)]
        counts[key] = len(substantive)
        if not substantive:
            errors.append(f"passed audit has no substantive {key} item")
        for text in texts:
            if _has_unchecked_marker(text):
                errors.append(
                    f"passed audit {key} item reports unchecked/placeholder content: "
                    f"{text[:80]!r}")
    return counts, errors


def _declaration_text(body: str) -> str | None:
    sections = _split_sections(body)
    lines = _section_lines(sections, _DECLARATION_SECTIONS)
    if lines is None:
        return None
    return " ".join(text for text in (_item_text(line) for line in lines) if text)


def _claim_id_in(text: str, claim_id: str) -> bool:
    pattern = rf"(?<![A-Za-z0-9._-]){re.escape(claim_id)}(?![A-Za-z0-9._-])"
    return re.search(pattern, text) is not None


def _body_locator(body: str) -> tuple[str | None, list[str]]:
    """从 `## 证明段定位` 段读取 `locator: <path>:<start>[-<end>]`（空占位 → None）。"""
    sections = _split_sections(body)
    lines = _section_lines(sections, ("证明段定位", "proof locator", "locator"))
    if lines is None:
        return None, []
    saw_other = False
    for line in lines:
        text = _item_text(line)
        if not text:
            continue
        match = _LOCATOR_LINE_RE.match(text)
        if match is not None:
            value = match.group(1).strip().strip("`'\"")
            if value:
                return value, []
        else:
            saw_other = True
    if saw_other:
        return None, ["proof locator section has content but no "
                      "`locator: <path>:<start>[-<end>]` line"]
    return None, []


def _locator_segment(value: str, artifact_path: str) -> str:
    """校验 locator 并返回定位到的证明段；失败 raise ValueError。"""
    match = _LOCATOR_VALUE_RE.match(value)
    if match is None:
        raise ValueError(f"proof locator must be `<path>:<start>[-<end>]`, got {value!r}")
    loc_path = match.group("path")
    try:
        same_file = Path(loc_path).resolve() == Path(artifact_path).resolve()
    except OSError:
        same_file = False
    if not same_file:
        raise ValueError(f"proof locator points to {loc_path!r}, not the bound proof "
                         f"artifact {artifact_path!r}")
    path = Path(artifact_path)
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except UnicodeDecodeError as exc:
        raise ValueError("proof locator requires a UTF-8 text artifact "
                         f"({artifact_path}): {exc}") from exc
    except OSError as exc:
        raise ValueError(f"proof artifact unreadable: {artifact_path} ({exc})") from exc
    start = int(match.group("start"))
    end = int(match.group("end") or start)
    if start < 1 or end < start or end > len(lines):
        raise ValueError(f"proof locator range {start}-{end} outside {artifact_path} "
                         f"({len(lines)} lines)")
    segment = "\n".join(lines[start - 1:end])
    if not segment.strip():
        raise ValueError(f"proof locator {value!r} selects an empty segment")
    return segment


def _default_locator(artifact_path: str) -> tuple[str, str]:
    """未显式给 locator 时绑定整份证据；文本按行段，二进制按字节哈希。"""
    path = Path(artifact_path)
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        try:
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError as exc:
            raise ValueError(f"proof artifact unreadable: {artifact_path} ({exc})") from exc
        return f"{artifact_path}:bytes", digest
    except OSError as exc:
        raise ValueError(f"proof artifact unreadable: {artifact_path} ({exc})") from exc
    lines = text.splitlines()
    if not lines or not text.strip():
        raise ValueError("proof artifact is empty; cannot bind a proof segment")
    return f"{artifact_path}:1-{len(lines)}", _segment_sha("\n".join(lines))


def proof_skeleton(*, claim_id: str, claim_text: str, status: str,
                   output: str | None, write: bool = False, force: bool = False) -> dict:
    if status not in SKELETON_STATUSES:
        raise ValueError(f"skeleton status must be one of {SKELETON_STATUSES} "
                         f"(status 'passed' 只能由 finalize 生成)")
    fields = {
        "artifact_type": "proof-redteam",
        "schema_version": 1,
        "status": status,
        "claim_id": claim_id,
        "claim_text": claim_text,
    }
    text = _render_frontmatter(fields) + "\n\n" + (
        f"# 红队审计：{claim_id}\n\n"
        "## 声明\n\n"
        f"claim_id: {claim_id}\n\n"
        f"{claim_text}\n\n"
        "## 库存（inventory）\n\n- \n\n"
        "## 覆盖核对（coverage）\n\n- \n\n"
        "## 对抗性探测（probes）\n\n- \n\n"
        "## 理由（rationale）\n\n- \n\n"
        "## 证明段定位（proof locator）\n\n- locator: \n"
    )
    if output:
        if not write:
            raise ValueError("--output requires --write")
        path = Path(output)
        if path.exists() and not force:
            raise ValueError(f"{output} already exists (use --force to overwrite)")
        _write(path, text)
    return {"artifact_type": "proof-redteam", "status": status, "claim_id": claim_id,
            "output": output or None, "preview": text if not output else None}


def _proof_artifact_missing(proof_artifact_path: str) -> bool:
    """proof artifact 存在性（相对当前工作目录解析；本地实现无项目根概念）。"""
    return not Path(proof_artifact_path).exists()


def proof_finalize(path: str, *, claim_id: str, claim_text: str,
                   proof_artifact_path: str) -> dict:
    """0.9.8（M8 类，账本遗留 ③）：RMW 全程持文件锁（<path>.lock）——
    并发 finalize 不交错读改写。"""
    from . import tx_lock

    with tx_lock.path_lock(path):
        return _finalize_locked(path, claim_id=claim_id, claim_text=claim_text,
                                proof_artifact_path=proof_artifact_path)


def _finalize_locked(path: str, *, claim_id: str, claim_text: str,
                     proof_artifact_path: str) -> dict:
    if _proof_artifact_missing(proof_artifact_path):
        raise ValueError(f"proof artifact not found: {proof_artifact_path} "
                         f"(finalize 拒绝无证据的 passed 审计)")
    try:
        # 0.9.4-b6：证据文件完整 SHA-256 落盘（validate 时核对——防"任意文件
        # 当证据/证据事后被换"；外部生产就绪审查 P1-2）
        artifact_sha = hashlib.sha256(Path(proof_artifact_path).read_bytes()).hexdigest()
    except OSError as exc:
        raise ValueError(f"proof artifact unreadable: {proof_artifact_path} ({exc})") from exc
    text = _read(Path(path))
    existing = _parse_frontmatter(text) or {}
    existing_claim_id = str(existing.get("claim_id") or "").strip()
    if existing_claim_id and existing_claim_id != claim_id:
        raise ValueError(f"claim_id changed from {existing_claim_id!r} to {claim_id!r}; "
                         f"regenerate the skeleton and re-run the red-team audit")
    existing_claim_text = existing.get("claim_text")
    if existing_claim_text and _normalize_text(existing_claim_text) != \
            _normalize_text(claim_text):
        raise ValueError("claim_text changed after the audit skeleton was created; "
                         "regenerate the skeleton and re-run the red-team audit")
    body = _FRONT_RE.sub("", text, count=1)
    body_sha = _body_sha(text)
    if existing.get("status") == "passed" and existing.get("sha256") == body_sha:
        same_proof = (existing.get("proof_artifact_sha256") == artifact_sha
                      and existing.get("proof_artifact_path") == proof_artifact_path)
        if not same_proof:
            raise ValueError("proof artifact changed after a passed audit but the "
                             "audit body was not revised; re-run the red-team audit "
                             "before finalize")
    locator_value, locator_errors = _body_locator(body)
    if locator_errors:
        raise ValueError("; ".join(locator_errors))
    if locator_value is None and Path(proof_artifact_path).suffix.lower() in (
            ".tex", ".latex"):
        raise ValueError(
            "TeX proof artifact requires an explicit proof locator; fill "
            "`## 证明段定位（proof locator）` with "
            f"`locator: {proof_artifact_path}:<start>[-<end>]` before finalize")
    if locator_value:
        segment = _locator_segment(locator_value, proof_artifact_path)
        locator = locator_value
        segment_sha = _segment_sha(segment)
    else:
        locator, segment_sha = _default_locator(proof_artifact_path)
    fields = {
        "artifact_type": "proof-redteam",
        "schema_version": 1,
        "status": "passed",
        "claim_id": claim_id,
        "claim_text": claim_text,
        "claim_sha256": _claim_sha(claim_text),
        "proof_artifact_path": proof_artifact_path,
        "proof_artifact_sha256": artifact_sha,
        "proof_locator": locator,
        "proof_segment_sha256": segment_sha,
        "audited_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "sha256": body_sha,
    }
    _write(Path(path), _render_frontmatter(fields) + "\n" + body)
    return {"finalized": True, "path": path, "sha256": body_sha,
            "proof_locator": locator, "proof_segment_sha256": segment_sha}


def _payload(status: str | None, structure_errors: list[str],
             conclusion_errors: list[str], fields: dict,
             counts: dict[str, int]) -> dict:
    structure_valid = not structure_errors
    conclusion_valid = structure_valid and not conclusion_errors
    return {
        "valid": structure_valid and not conclusion_errors,
        "status": status,
        "structure": {"valid": structure_valid, "errors": list(structure_errors)},
        "conclusion": {
            "status": status,
            "valid": conclusion_valid,
            "errors": list(conclusion_errors),
            "audited_sections": counts,
            "claim_id": fields.get("claim_id"),
        },
        "errors": list(structure_errors) + list(conclusion_errors),
        "fields": fields,
    }


def proof_validate(path: str) -> dict:
    text = _read(Path(path))
    fields = _parse_frontmatter(text)
    if fields is None:
        return _payload(None, ["missing frontmatter (--- block)"], [], {}, {})
    structure_errors: list[str] = []
    conclusion_errors: list[str] = []
    counts: dict[str, int] = {}
    for key in ("status", "claim_id", "claim_text"):
        if not fields.get(key):
            structure_errors.append(f"frontmatter missing field: {key}")
    status = fields.get("status")
    if status not in ALLOWED_STATUSES:
        structure_errors.append(
            f"status must be one of {ALLOWED_STATUSES}, got {status!r}")
    body = _FRONT_RE.sub("", text, count=1).strip()
    if not body:
        structure_errors.append("artifact body is empty")

    claim_text = fields.get("claim_text") or ""
    stored_claim_sha = fields.get("claim_sha256")
    if stored_claim_sha and claim_text and stored_claim_sha != _claim_sha(claim_text):
        structure_errors.append(
            "claim_sha256 mismatch (claim_text modified after finalize; re-audit required)")

    if status == "passed":
        expected = _body_sha(text)
        if fields.get("sha256") != expected:
            structure_errors.append("sha256 mismatch (body modified after finalize)")
        if not stored_claim_sha:
            structure_errors.append("passed audit missing claim_sha256")
        ap = fields.get("proof_artifact_path")
        actual_artifact_sha = None
        if not ap:
            structure_errors.append("passed audit missing proof_artifact_path")
        elif _proof_artifact_missing(ap):
            structure_errors.append(f"proof artifact not found: {ap}")
        else:
            # 0.9.4-b6：证据文件哈希核对（防任意/事后被换的文件充当证据）
            art = fields.get("proof_artifact_sha256")
            if not art:
                structure_errors.append("passed audit missing proof_artifact_sha256")
            else:
                try:
                    actual_artifact_sha = hashlib.sha256(Path(ap).read_bytes()).hexdigest()
                except OSError:
                    structure_errors.append(f"proof artifact unreadable: {ap}")
                else:
                    if actual_artifact_sha != art:
                        structure_errors.append("proof artifact changed after finalize "
                                                "(sha256 mismatch)")
        locator = fields.get("proof_locator")
        segment_sha = fields.get("proof_segment_sha256")
        if not locator:
            structure_errors.append("passed audit missing proof_locator")
        if not segment_sha:
            structure_errors.append("passed audit missing proof_segment_sha256")
        body_locator, locator_errors = _body_locator(body)
        structure_errors.extend(locator_errors)
        if body_locator and locator and body_locator != locator:
            structure_errors.append(
                f"proof locator in body {body_locator!r} != finalized locator "
                f"{locator!r}")
        if locator and ap and not _proof_artifact_missing(ap):
            if locator.endswith(":bytes"):
                if actual_artifact_sha is not None and segment_sha != actual_artifact_sha:
                    structure_errors.append(
                        "proof segment hash mismatch (artifact bytes changed)")
            else:
                try:
                    segment = _locator_segment(locator, ap)
                except ValueError as exc:
                    structure_errors.append(f"proof locator invalid: {exc}")
                else:
                    if segment_sha and segment_sha != _segment_sha(segment):
                        structure_errors.append(
                            "proof segment hash mismatch (located proof segment changed)")
        # 审查结论（不是结构）：四段实质内容 + 固定 claim 标识 + 声明一致。
        counts, content_errors = _audit_content(body)
        conclusion_errors.extend(content_errors)
        declaration = _declaration_text(body)
        if declaration is None:
            conclusion_errors.append(
                "passed audit missing 声明 section with claim_id/claim_text")
        else:
            normalized_declaration = _normalize_text(declaration)
            if _normalize_text(claim_text) and _normalize_text(claim_text) not in \
                    normalized_declaration:
                conclusion_errors.append(
                    "claim_text not present in 声明 section (claim or audit revised)")
            claim_id = fields.get("claim_id") or ""
            if claim_id and not _claim_id_in(declaration, claim_id):
                conclusion_errors.append(
                    f"claim_id {claim_id!r} not present in 声明 section")
    return _payload(status, structure_errors, conclusion_errors, fields, counts)
