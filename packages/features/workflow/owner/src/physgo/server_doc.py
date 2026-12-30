"""server_doc — `SERVERS.md` 固定分节模型与 D37 canonical 薄 adapter。

覆盖 CODE-PLAN W2-C2：
- 解析/渲染 `PhysGo/SERVERS.md` 分节：受管节 `topology`/`recent-compute`/
  `change-summary`；手写节 `notes-risks`/`todo`/`archive-index`/`other-projects`
  与未知节逐字节保留；旧标题 `服务器拓扑`/`最近项目状态` 仅作只读兼容别名
  （更新时保留原 heading 字节）；缺新节仅 append，绝不重排/整文件重写。
- 静态拓扑表校验与整行 hash 复用 `servers_table.parse_topology_cells`/
  `validate_alias`/`validate_path`/`row_hash`。
- 写路径只经 Part 1 canonical `section_ops.preview_change/apply_change/
  write_managed_json` 与 `wal_guard.assert_no_pending_wal(root, None,
  allow_archive_tx=None)`；缺失/接口不符抛 `E_SHARED_WRITE_UNAVAILABLE`；
  不复制 D37 快照/备份/原子替换/CAS/回读/after-hash 日志实现；
  不实现第二写原语/第二日志。
- `server update-md` 与 `server run` summary 更新经同一薄 adapter。
"""

from __future__ import annotations

import importlib
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from . import servers_table, tx_lock
from .server_gate import GateError, PROCEDURAL_BOUNDARY_TEXT

SERVERS_REL = "PhysGo/SERVERS.md"
CANONICAL_TARGET_KEY = "servers_md"
MANAGED_SECTIONS = ("topology", "recent-compute", "change-summary")
HANDWRITTEN_SECTIONS = ("notes-risks", "todo", "archive-index",
                        "other-projects")
CANONICAL_HEADINGS = {
    "topology": "服务器拓扑（静态参考，用户配置）",
    "recent-compute": "最近项目状态（滚动维护）",
    "change-summary": "上传/下载与变更摘要",
    "notes-risks": "注意事项与风险",
    "todo": "待办与待上传",
    "archive-index": "归档索引",
    "other-projects": "其他项目概览",
}
_ALIASES = {
    "topology": ("服务器拓扑", "静态拓扑", "topology"),
    "recent-compute": ("最近项目状态", "当前与近期计算", "近期计算",
                       "recent-compute"),
    "change-summary": ("上传/下载与变更摘要", "变更摘要", "最近变更",
                       "change-summary"),
    "notes-risks": ("注意事项与风险", "注意事项", "notes-risks"),
    "todo": ("待办与待上传", "待办", "todo"),
    "archive-index": ("归档索引", "archive-index"),
    "other-projects": ("其他项目概览", "其他项目", "other-projects"),
}
_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_TOPOLOGY_DEFAULT_HEADER = ["代号", "ssh 别名", "host", "项目路径"]
_RECENT_DEFAULT_HEADER = ["计算树", "上传时间", "进度(已提交/总数)", "队列",
                          "状态摘要", "备注"]
_CHANGE_HEADER = ["时间", "plan_id", "操作", "路径", "结果"]

# F3：仅接受规范标题与精确旧别名（不做 startswith 前缀宽匹配；手写/未知
# 前缀标题如 `topology backup notes`、`服务器拓扑补充说明` 保持未知节）。
_EXACT_HEADING_TO_KEY = {
    **{alias: key for key, aliases in _ALIASES.items() for alias in aliases},
    **{heading: key for key, heading in CANONICAL_HEADINGS.items()},
}

SECTION_ERROR_MAP = {
    "section_parse_error": "E_SECTION_PARSE",
    "section_unknown_structure": "E_SECTION_PARSE",
    "section_conflict": "E_SECTION_PARSE",
    "write_plan_stale": "E_CAS_CONFLICT",
    "write_path_unsafe": "E_IO",
    "write_readback_mismatch": "E_READBACK_MISMATCH",
    "write_backup_failed": "E_BACKUP_FAILED",
    "E_WAL_PENDING": "E_WAL_PENDING",
    "E_PHASE_ARCHIVED": "E_SECTION_PARSE",
}


def _raise(code: str, detail: str) -> None:
    raise GateError(code, detail)


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


@dataclass
class ServersSection:
    key: str | None
    heading: str
    heading_line: str
    body: str
    raw: str
    start: int
    heading_end: int
    end: int
    alias: bool = False


@dataclass
class ServersDoc:
    text: str
    preamble: str
    sections: list[ServersSection] = field(default_factory=list)
    unknown_sections: list[str] = field(default_factory=list)
    known_sections: list[str] = field(default_factory=list)

    def get(self, key: str) -> ServersSection | None:
        for section in self.sections:
            if section.key == key:
                return section
        return None

    # Part1 section_ops SectionAdapter consumers use these attrs
    def text_doc(self) -> "ServersDoc":
        return self


def _section_key(heading: str) -> str | None:
    return _EXACT_HEADING_TO_KEY.get(heading.strip())


def parse_servers_doc(text: str) -> ServersDoc:
    """解析 SERVERS.md 分节（保留每节/每字节；重复受管节 fail-closed）。"""
    if not isinstance(text, str):
        _raise("E_SECTION_PARSE", "SERVERS.md 内容必须为字符串")
    if "\x00" in text:
        _raise("E_SECTION_PARSE", "SERVERS.md 含 NUL")
    lines = text.splitlines(keepends=True)
    offsets: list[int] = []
    pos = 0
    for line in lines:
        offsets.append(pos)
        pos += len(line)
    preamble_parts: list[str] = []
    sections: list[ServersSection] = []
    current: dict | None = None
    in_fence = False
    seen_managed: set[str] = set()

    def finalize(end_offset: int) -> None:
        nonlocal current
        if current is None:
            return
        body = "".join(current["body_lines"])
        raw = current["heading_line"] + body
        sections.append(ServersSection(
            key=current["key"], heading=current["heading"],
            heading_line=current["heading_line"], body=body, raw=raw,
            start=current["start"], heading_end=current["heading_end"],
            end=end_offset, alias=current["alias"]))
        current = None

    for index, line in enumerate(lines):
        stripped_line = line.rstrip("\r\n")
        if stripped_line.lstrip().startswith("```"):
            in_fence = not in_fence
        match = None if in_fence else _H2_RE.match(stripped_line)
        if match:
            finalize(offsets[index])
            heading = match.group(1).strip()
            key = _section_key(heading)
            if key is not None and key in HANDWRITTEN_SECTIONS or key is None:
                pass
            if key in MANAGED_SECTIONS:
                if key in seen_managed:
                    _raise("E_SECTION_PARSE",
                           f"SERVERS.md 受管节重复/歧义: {key!r} "
                           f"({heading!r})")
                seen_managed.add(key)
            alias = (key is not None
                     and heading != CANONICAL_HEADINGS.get(key))
            current = {
                "key": key, "heading": heading, "heading_line": line,
                "body_lines": [], "start": offsets[index],
                "heading_end": offsets[index] + len(line), "alias": alias,
            }
            continue
        if current is None:
            preamble_parts.append(line)
        else:
            current["body_lines"].append(line)
    finalize(len(text))
    unknown = [sec.heading for sec in sections if sec.key is None]
    known = [sec.key for sec in sections if sec.key is not None]
    return ServersDoc(text=text, preamble="".join(preamble_parts),
                      sections=sections, unknown_sections=unknown,
                      known_sections=known)


# ─────────────────────────────────────────────────────────────────────────────
# 静态拓扑校验（复用 servers_table）
# ─────────────────────────────────────────────────────────────────────────────


def _parse_topology_cells(cells: list[str], where: str) -> dict:
    if len(cells) < 4:
        _raise("E_SECTION_PARSE", f"{where}: 拓扑行列数不足 4 列")
    clean: list[str] = []
    for cell in cells:
        if not isinstance(cell, str) or not cell.strip():
            _raise("E_SECTION_PARSE", f"{where}: 拓扑单元格为空")
        if _CONTROL_RE.search(cell):
            _raise("E_SECTION_PARSE", f"{where}: 拓扑单元格含控制字符")
        clean.append(cell.strip())
    code, alias, host, path = clean[:4]
    ok, reason = servers_table.validate_alias(alias)
    if not ok:
        _raise("E_SECTION_PARSE", f"{where}: alias 非法: {reason}")
    if not host or host.strip() != host:
        _raise("E_SECTION_PARSE", f"{where}: host 非法")
    ok, reason = servers_table.validate_path(path)
    if not ok:
        _raise("E_SECTION_PARSE", f"{where}: path 非法: {reason}")
    if not path.startswith("/"):
        _raise("E_SECTION_PARSE",
               f"{where}: 静态拓扑 path 必须为 / 绝对路径: {path!r}")
    return {
        "cells": clean, "code": code, "alias": alias, "host": host,
        "path": path, "row_hash": servers_table.row_hash(clean),
    }


def validate_static_topology(text_or_doc: str | ServersDoc,
                             rows: list | None = None
                             ) -> list[dict[str, Any]]:
    """校验静态拓扑节表格；返回带整行 hash 的行对象。"""
    if isinstance(text_or_doc, ServersDoc):
        doc = text_or_doc
    else:
        doc = parse_servers_doc(text_or_doc)
    section = doc.get("topology")
    if section is None:
        _raise("E_SECTION_UNKNOWN", "SERVERS.md 缺少静态拓扑节")
    table_text = f"## 服务器拓扑\n{section.body}"
    parsed_rows, _trees, problems = servers_table.parse_topology_cells(
        table_text)
    if problems:
        _raise("E_SECTION_PARSE",
               "静态拓扑表解析失败: " + "; ".join(problems[:5]))
    out: list[dict] = []
    seen_codes: set[str] = set()
    for row in parsed_rows:
        if "parse_error" in row:
            _raise("E_SECTION_PARSE", f"静态拓扑行解析失败: {row['parse_error']}")
        cells = list(row.get("cells") or [])
        parsed = _parse_topology_cells(cells, "静态拓扑")
        code = parsed["code"]
        if code in seen_codes:
            _raise("E_SECTION_PARSE", f"静态拓扑代号重复: {code!r}")
        seen_codes.add(code)
        out.append(parsed)
    if not out:
        _raise("E_SECTION_PARSE", "静态拓扑表为空或缺少表头/数据行")
    if rows is not None:
        # 供外部给定期望 rows 校验一致性（cells 全等）
        want = [list(r) for r in rows]
        got = [r["cells"] for r in out]
        if want != got:
            _raise("E_SECTION_PARSE", "静态拓扑行与期望清单不一致")
    return out


def _topology_header_from_section(section: ServersSection | None) -> list[str] | None:
    if section is None:
        return None
    lines = section.body.splitlines()
    table_lines = [ln for ln in lines if ln.strip().startswith("|")]
    if not table_lines:
        return None
    cells = [c.strip() for c in table_lines[0].strip().strip("|").split("|")]
    return cells if cells else None


def _md_table(header: list[str], rows: list[list[str]]) -> str:
    width = len(header)
    if width < 1:
        _raise("E_SECTION_PARSE", "表格表头为空")
    out = ["| " + " | ".join(_md_cell(c) for c in header) + " |",
           "| " + " | ".join("---" for _ in range(width)) + " |"]
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) != width:
            _raise("E_SECTION_PARSE",
                   f"表格行列数不匹配（期望 {width}）")
        out.append("| " + " | ".join(_md_cell(c) for c in row) + " |")
    return "\n".join(out) + "\n"


def _md_cell(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, (str, int)):
        _raise("E_SECTION_PARSE", f"表格单元格类型非法: {type(value).__name__}")
    text = str(value).strip()
    if _CONTROL_RE.search(text) or "\r" in text or "\n" in text:
        _raise("E_SECTION_PARSE", "表格单元格含换行/控制字符")
    return text.replace("|", "\\|")


def _validate_section_body(body: str, what: str) -> str:
    if not isinstance(body, str):
        _raise("E_SECTION_PARSE", f"{what}: 内容必须为字符串")
    if "\x00" in body or "\r" in body:
        _raise("E_SECTION_PARSE", f"{what}: 含 NUL/CR")
    for line in body.splitlines():
        if line.lstrip().startswith("## "):
            _raise("E_SECTION_PARSE",
                   f"{what}: 不得注入二级标题: {line[:40]!r}")
    body = body.rstrip("\n")
    if body:
        body += "\n"
    return body


# ─────────────────────────────────────────────────────────────────────────────
# 分节渲染（保留其它节/手写段字节）
# ─────────────────────────────────────────────────────────────────────────────


def _render_topology_body(doc: ServersDoc, payload: Mapping[str, Any]) -> str:
    if "text" in payload or "markdown" in payload or "content" in payload:
        raw = (payload.get("text") if "text" in payload else
               payload.get("markdown") if "markdown" in payload else
               payload.get("content"))
        body = _validate_section_body(raw, "topology")
        validate_static_topology(f"## 服务器拓扑\n{body}")
        return body
    rows = payload.get("rows")
    if not isinstance(rows, (list, tuple)) or not rows:
        _raise("E_SECTION_PARSE",
               "topology 更新需要非空 rows 或 text/markdown")
    norm_rows: list[list[str]] = []
    width = None
    for i, row in enumerate(rows):
        if not isinstance(row, (list, tuple)) or len(row) < 4:
            _raise("E_SECTION_PARSE", f"topology rows[{i}] 列数不足 4")
        cells = [_md_cell(c) for c in row]
        if width is None:
            width = len(cells)
        elif len(cells) != width:
            _raise("E_SECTION_PARSE", "topology rows 列数不一致")
        _parse_topology_cells(cells, f"topology rows[{i}]")
        norm_rows.append(cells)
    header = payload.get("header")
    if header is None:
        existing_header = _topology_header_from_section(doc.get("topology"))
        if existing_header is not None and len(existing_header) == width:
            header = existing_header
        elif width == 4:
            header = list(_TOPOLOGY_DEFAULT_HEADER)
        else:
            _raise("E_SECTION_PARSE",
                   "topology rows 列数>4 且未提供 header/旧表头")
    if not isinstance(header, (list, tuple)) or len(header) != width:
        _raise("E_SECTION_PARSE", "topology header 列数与 rows 不一致")
    header_cells = [_md_cell(c) for c in header]
    body = _md_table(header_cells, norm_rows)
    validate_static_topology(f"## 服务器拓扑\n{body}")
    return body


def _render_recent_body(payload: Mapping[str, Any]) -> str:
    if "text" in payload or "markdown" in payload or "content" in payload:
        raw = (payload.get("text") if "text" in payload else
               payload.get("markdown") if "markdown" in payload else
               payload.get("content"))
        return _validate_section_body(raw, "recent-compute")
    rows = payload.get("rows")
    if rows is None:
        _raise("E_SECTION_PARSE", "recent-compute 需要 rows 或 text/markdown")
    if not isinstance(rows, (list, tuple)):
        _raise("E_SECTION_PARSE", "recent-compute rows 必须为列表")
    header = payload.get("header") or list(_RECENT_DEFAULT_HEADER)
    if not isinstance(header, (list, tuple)) or not header:
        _raise("E_SECTION_PARSE", "recent-compute header 非法")
    norm_rows = [[_md_cell(c) for c in row] if isinstance(row, (list, tuple))
                 else None for row in rows]
    if any(row is None for row in norm_rows):
        _raise("E_SECTION_PARSE", "recent-compute rows 条目必须为列表")
    body = _md_table([_md_cell(c) for c in header], norm_rows)
    return _validate_section_body(body, "recent-compute")


def _render_change_body(payload: Mapping[str, Any]) -> str:
    if "text" in payload or "markdown" in payload or "content" in payload:
        raw = (payload.get("text") if "text" in payload else
               payload.get("markdown") if "markdown" in payload else
               payload.get("content"))
        return _validate_section_body(raw, "change-summary")
    entries = payload.get("entries")
    if entries is None and "rows" in payload:
        rows = payload["rows"]
        header = payload.get("header") or list(_CHANGE_HEADER)
        if not isinstance(rows, (list, tuple)):
            _raise("E_SECTION_PARSE", "change-summary rows 必须为列表")
        norm = [[_md_cell(c) for c in row] for row in rows
                if isinstance(row, (list, tuple))]
        if len(norm) != len(rows):
            _raise("E_SECTION_PARSE", "change-summary rows 条目非法")
        return _validate_section_body(
            _md_table([_md_cell(c) for c in header], norm),
            "change-summary")
    if not isinstance(entries, (list, tuple)):
        _raise("E_SECTION_PARSE",
               "change-summary 需要 entries/rows 或 text/markdown")
    rows = []
    for i, entry in enumerate(entries):
        if not isinstance(entry, Mapping):
            _raise("E_SECTION_PARSE", f"change-summary entries[{i}] 必须为对象")
        rows.append([
            entry.get("at") or entry.get("time") or "",
            entry.get("plan_id") or "",
            entry.get("op") or entry.get("operation") or "",
            ",".join(entry.get("paths") or []) if isinstance(
                entry.get("paths"), list) else (entry.get("path") or ""),
            entry.get("outcome") or entry.get("result") or "",
        ])
    body = _md_table(list(_CHANGE_HEADER),
                     [[_md_cell(c) for c in row] for row in rows])
    return _validate_section_body(body, "change-summary")


def _append_change_summary_body(section: ServersSection | None,
                                entry: Mapping[str, Any]) -> str:
    if not isinstance(entry, Mapping):
        _raise("E_SECTION_PARSE", "change-summary entry 必须为对象")
    at = entry.get("at") or entry.get("time") or ""
    plan_id = entry.get("plan_id") or ""
    op = entry.get("op") or entry.get("operation") or ""
    paths = entry.get("paths")
    if isinstance(paths, (list, tuple)):
        paths_text = ",".join(str(p) for p in paths)
    else:
        paths_text = str(paths or entry.get("path") or "")
    outcome = entry.get("outcome") or entry.get("result") or ""
    cells = [_md_cell(v) for v in (at, plan_id, op, paths_text, outcome)]
    row = "| " + " | ".join(cells) + " |"
    if section is None:
        body = _md_table(list(_CHANGE_HEADER), [cells])
        return _validate_section_body(body, "change-summary")
    old = section.body
    old_trim = old.rstrip("\n")
    if not old_trim:
        body = _md_table(list(_CHANGE_HEADER), [cells])
    elif any(line.strip().startswith("|") for line in old_trim.splitlines()):
        body = old_trim + "\n" + row + "\n"
    else:
        bullet = (f"- {at} | plan_id={plan_id} | op={op} | "
                  f"paths={paths_text} | outcome={outcome}")
        body = old_trim + "\n" + bullet + "\n"
    return _validate_section_body(body, "change-summary")


def _render_section_doc(doc: ServersDoc, section_key: str,
                        payload: Mapping[str, Any]) -> str:
    if section_key not in MANAGED_SECTIONS:
        _raise("E_SECTION_UNKNOWN",
               f"只允许更新受管节 {MANAGED_SECTIONS}: {section_key!r}")
    section = doc.get(section_key)
    mode = payload.get("mode") or "replace"
    if section_key == "topology":
        if mode != "replace":
            _raise("E_SECTION_PARSE", "topology 仅支持 replace")
        new_body_content = _render_topology_body(doc, payload)
    elif section_key == "recent-compute":
        if mode != "replace":
            _raise("E_SECTION_PARSE", "recent-compute 仅支持 replace")
        new_body_content = _render_recent_body(payload)
    else:
        if mode == "append_change":
            new_body_content = _append_change_summary_body(
                section, payload.get("entry"))
        elif mode == "replace":
            new_body_content = _render_change_body(payload)
        else:
            _raise("E_SECTION_PARSE", f"change-summary mode 非法: {mode!r}")
    new_body_content = new_body_content.rstrip("\n") + "\n"
    if section is None:
        text = doc.text
        prefix = text
        if prefix and not prefix.endswith("\n"):
            prefix += "\n"
        heading = CANONICAL_HEADINGS[section_key]
        return prefix + f"## {heading}\n" + new_body_content
    old_trailing = len(section.body) - len(section.body.rstrip("\n"))
    trailing = max(1, min(old_trailing, 2)) if old_trailing else 1
    new_body = new_body_content.rstrip("\n") + "\n" * trailing
    return (doc.text[:section.heading_end] + new_body
            + doc.text[section.end:])


def render_section_patch(text: str, section: str,
                         payload: Mapping[str, Any]) -> str:
    """纯本地渲染指定受管节的替换/追加（其它节逐字节保持）。"""
    if not isinstance(section, str) or section not in MANAGED_SECTIONS:
        _raise("E_SECTION_UNKNOWN",
               f"未知/非受管节: {section!r}（仅 {MANAGED_SECTIONS}）")
    if not isinstance(payload, Mapping):
        _raise("E_SECTION_PARSE", "section payload 必须为对象")
    doc = parse_servers_doc(text)
    return _render_section_doc(doc, section, dict(payload))


# ─────────────────────────────────────────────────────────────────────────────
# canonical D37 薄 adapter
# ─────────────────────────────────────────────────────────────────────────────


def _load_canonical_modules():
    try:
        section_ops = importlib.import_module(f"{__package__}.section_ops")
        wal_guard = importlib.import_module(f"{__package__}.wal_guard")
    except Exception as exc:
        _raise("E_SHARED_WRITE_UNAVAILABLE",
               f"canonical section_ops/wal_guard 不可用: "
               f"{type(exc).__name__}: {exc}")
    for name in ("preview_change", "apply_change", "write_managed_json",
                 "register_target"):
        if not callable(getattr(section_ops, name, None)):
            _raise("E_SHARED_WRITE_UNAVAILABLE",
                   f"canonical section_ops 缺接口: {name}")
    if not callable(getattr(wal_guard, "assert_no_pending_wal", None)) \
            or not hasattr(wal_guard, "WalPendingError"):
        _raise("E_SHARED_WRITE_UNAVAILABLE",
               "canonical wal_guard 缺 assert_no_pending_wal/WalPendingError")
    return section_ops, wal_guard


def _map_section_error(exc: Any) -> GateError:
    code = getattr(exc, "error_code", None) or "section_parse_error"
    mapped = SECTION_ERROR_MAP.get(code, "E_SECTION_PARSE")
    return GateError(mapped, f"{code}: {exc}")


def _register_adapter(section_ops: Any) -> None:
    adapter = ServersMdAdapter()
    try:
        section_ops.register_target(CANONICAL_TARGET_KEY, adapter)
    except Exception as exc:
        raise GateError(
            "E_SHARED_WRITE_UNAVAILABLE",
            f"section_ops.register_target 接口不符: {type(exc).__name__}: "
            f"{exc}")


def _preview_for(root: str | Path, section: str, payload: Mapping[str, Any],
                 *, operation: str, actor: str, plan_id: str | None = None,
                 expected_before_sha256: str | None = None):
    if section not in MANAGED_SECTIONS:
        _raise("E_SECTION_UNKNOWN",
               f"未知/非受管节: {section!r}（仅 {MANAGED_SECTIONS}）")
    if not isinstance(payload, Mapping):
        _raise("E_SECTION_PARSE", "section payload 必须为对象")
    section_ops, _wal_guard = _load_canonical_modules()
    _register_adapter(section_ops)
    full_payload = {"section": section, **dict(payload)}
    try:
        return section_ops.preview_change(
            root, target_key=CANONICAL_TARGET_KEY, relpath=SERVERS_REL,
            operation=operation, payload=full_payload,
            expected_before_sha256=expected_before_sha256,
            actor=actor, plan_id=plan_id)
    except GateError:
        raise
    except Exception as exc:
        raise _map_section_error(exc) from None


def preview_topology_update(root: str | Path, payload: Mapping[str, Any], *,
                            plan_id: str | None = None,
                            expected_before_sha256: str | None = None,
                            actor: str = "physgo-server-update-md"):
    return _preview_for(root, "topology", payload,
                        operation="update_topology", actor=actor,
                        plan_id=plan_id,
                        expected_before_sha256=expected_before_sha256)


def preview_recent_compute_update(root: str | Path,
                                  payload: Mapping[str, Any], *,
                                  plan_id: str | None = None,
                                  expected_before_sha256: str | None = None,
                                  actor: str = "physgo-server-update-md"):
    return _preview_for(root, "recent-compute", payload,
                        operation="update_recent_compute", actor=actor,
                        plan_id=plan_id,
                        expected_before_sha256=expected_before_sha256)


def preview_change_summary_update(root: str | Path,
                                  payload: Mapping[str, Any], *,
                                  plan_id: str | None = None,
                                  expected_before_sha256: str | None = None,
                                  actor: str = "physgo-server-update-md"):
    return _preview_for(root, "change-summary", payload,
                        operation="update_change_summary", actor=actor,
                        plan_id=plan_id,
                        expected_before_sha256=expected_before_sha256)


def preview_summary_update(root: str | Path, plan: Mapping[str, Any],
                           result: Mapping[str, Any], *,
                           actor: str = "physgo-server-run"):
    entry = {
        "at": result.get("recorded_at") or result.get("ended_at")
        or plan.get("created_at") or "",
        "plan_id": plan.get("plan_id"),
        "op": plan.get("op"),
        "paths": list(plan.get("affected_paths") or []),
        "outcome": result.get("outcome"),
    }
    return _preview_for(
        root, "change-summary",
        {"mode": "append_change", "entry": entry},
        operation="append_change_summary", actor=actor,
        plan_id=plan.get("plan_id"))


def _wal_preflight(root: str | Path, wal_guard: Any) -> None:
    try:
        wal_guard.assert_no_pending_wal(root, None, allow_archive_tx=None)
    except GateError:
        raise
    except Exception as exc:
        code = getattr(exc, "error_code", None)
        if code == "E_WAL_PENDING" or isinstance(
                exc, getattr(wal_guard, "WalPendingError")):
            _raise("E_WAL_PENDING", str(exc))
        if isinstance(exc, TypeError):
            _raise("E_SHARED_WRITE_UNAVAILABLE",
                   f"canonical wal_guard 接口不符: {exc}")
        _raise("E_WAL_PENDING", f"WAL 预检失败: {exc}")


def apply_doc_preview_via_d37(root: str | Path, preview: Any) -> dict:
    """锁内 canonical WAL 预检 → section_ops.apply_change；失败映射 GateError。"""
    section_ops, wal_guard = _load_canonical_modules()
    _register_adapter(section_ops)
    root_path = Path(root)
    try:
        with tx_lock.project_lock(root_path):
            _wal_preflight(root_path, wal_guard)
            try:
                result = section_ops.apply_change(root_path, preview)
            except Exception as exc:
                res_code = getattr(exc, "error_code", None)
                if res_code == "E_WAL_PENDING":
                    _raise("E_WAL_PENDING", str(exc))
                raise _map_section_error(exc) from None
    except ValueError as exc:
        _raise("E_PROJECT", str(exc))
    except tx_lock.TxLockTimeout as exc:
        _raise("E_IO", str(exc))
    if result is None or not hasattr(result, "ok"):
        _raise("E_SHARED_WRITE_UNAVAILABLE",
               "canonical section_ops.apply_change 返回类型不符")
    if not result.ok:
        code = getattr(result, "error_code", None) or "section_parse_error"
        mapped = SECTION_ERROR_MAP.get(code, "E_SECTION_PARSE")
        detail = "; ".join(getattr(result, "warnings", []) or [])
        _raise(mapped, f"{code}: apply failed"
                        + (f" ({detail})" if detail else ""))
    out = result.to_dict() if hasattr(result, "to_dict") else {
        "ok": result.ok, "written": getattr(result, "written", False),
        "error_code": getattr(result, "error_code", None),
        "file": getattr(result, "file", None),
        "relpath": getattr(result, "relpath", None),
        "section": getattr(result, "section", None),
        "before_sha256": getattr(result, "before_sha256", None),
        "after_sha256": getattr(result, "after_sha256", None),
        "backup": getattr(result, "backup", None),
        "log": getattr(result, "log", None),
        "readback": getattr(result, "readback", None),
        "diff_summary": getattr(result, "diff_summary", None),
        "warnings": list(getattr(result, "warnings", []) or []),
    }
    out["target_key"] = getattr(preview, "target_key", CANONICAL_TARGET_KEY)
    out["preview_id"] = getattr(preview, "preview_id", None)
    out["diff"] = getattr(preview, "diff", "")
    out["unknown_sections"] = list(
        getattr(preview, "unknown_sections", []) or [])
    out["dry_run"] = False
    return out


def _receipt_from_preview(preview: Any, *, section: str,
                          dry_run: bool) -> dict:
    return {
        "schema_version": 2,
        "command": "server update-md",
        "section": section,
        "relpath": SERVERS_REL,
        "dry_run": dry_run,
        "written": False,
        "preview_id": getattr(preview, "preview_id", None),
        "before_sha256": getattr(preview, "before_sha256", None),
        "after_sha256": getattr(preview, "after_sha256", None),
        "diff": getattr(preview, "diff", ""),
        "bytes_before": getattr(preview, "bytes_before", None),
        "bytes_after": getattr(preview, "bytes_after", None),
        "unknown_sections": list(
            getattr(preview, "unknown_sections", []) or []),
        "backup": None,
        "log": None,
        "readback": None,
        "warnings": [],
        "procedural_boundary": PROCEDURAL_BOUNDARY_TEXT,
    }


def server_update_md(root: str | Path, section: str,
                     payload: Mapping[str, Any], dry_run: bool = False, *,
                     plan_id: str | None = None,
                     expected_before_sha256: str | None = None,
                     actor: str = "physgo-server-update-md") -> dict:
    """`server update-md` 服务端口：dry-run 零写；apply 经 canonical D37。"""
    if section not in MANAGED_SECTIONS:
        _raise("E_SECTION_UNKNOWN",
               f"未知/非受管节: {section!r}（仅 {MANAGED_SECTIONS}）")
    if not isinstance(payload, Mapping):
        _raise("E_SECTION_PARSE", "payload 必须为 JSON 对象")
    preview = _preview_for(
        root, section, dict(payload), operation=f"update_{section}",
        actor=actor, plan_id=plan_id,
        expected_before_sha256=expected_before_sha256)
    receipt = _receipt_from_preview(preview, section=section,
                                    dry_run=bool(dry_run))
    if dry_run:
        return receipt
    applied = apply_doc_preview_via_d37(root, preview)
    receipt.update({
        "written": bool(applied.get("written")),
        "backup": applied.get("backup"),
        "log": applied.get("log"),
        "readback": applied.get("readback"),
        "diff_summary": applied.get("diff_summary"),
        "warnings": list(applied.get("warnings") or []),
    })
    return receipt


def apply_summary_via_d37(root: str | Path, plan: Mapping[str, Any],
                          result: Mapping[str, Any]) -> dict:
    """`server run` 结果后的 SERVERS.md change-summary 更新（canonical D37）。"""
    preview = preview_summary_update(root, plan, result)
    applied = apply_doc_preview_via_d37(root, preview)
    return {
        "ok": True,
        "section": "change-summary",
        "relpath": SERVERS_REL,
        "preview_id": preview.preview_id,
        "before_sha256": preview.before_sha256,
        "after_sha256": preview.after_sha256,
        "diff": preview.diff,
        "backup": applied.get("backup"),
        "log": applied.get("log"),
        "readback": applied.get("readback"),
        "written": bool(applied.get("written")),
        "warnings": list(applied.get("warnings") or []),
    }


class ServersMdAdapter:
    """Part1 `section_ops.SectionAdapter` 的 SERVERS.md 薄实现。"""

    def parse(self, text: str) -> ServersDoc:
        doc = parse_servers_doc(text)
        # 保持 canonical ParsedDocument 常用属性
        doc.__dict__.setdefault("parse_error", None)
        return doc

    def render(self, doc: Any, *, operation: str, payload: dict) -> str:
        text = doc.text if isinstance(doc, ServersDoc) else str(doc)
        if not isinstance(payload, Mapping):
            _raise("E_SECTION_PARSE", "render payload 必须为对象")
        section = payload.get("section")
        if section not in MANAGED_SECTIONS:
            _raise("E_SECTION_UNKNOWN", f"render section 非法: {section!r}")
        parsed = parse_servers_doc(text)
        return _render_section_doc(parsed, section, dict(payload))

    def validate_after(self, before: str, after: str) -> None:
        if not isinstance(after, str):
            _raise("E_SECTION_PARSE", "render 结果必须为字符串")
        parse_servers_doc(after)


__all__ = [
    "SERVERS_REL", "CANONICAL_TARGET_KEY", "MANAGED_SECTIONS",
    "HANDWRITTEN_SECTIONS", "CANONICAL_HEADINGS", "ServersSection",
    "ServersDoc", "ServersMdAdapter", "parse_servers_doc",
    "validate_static_topology", "render_section_patch",
    "preview_topology_update", "preview_recent_compute_update",
    "preview_change_summary_update", "preview_summary_update",
    "apply_doc_preview_via_d37", "server_update_md",
    "apply_summary_via_d37",
]
