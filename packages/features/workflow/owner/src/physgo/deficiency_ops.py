"""deficiency_ops — PhysGo 缺陷/能力反馈账本（v1.0.1，docs/design/v1.0.1-deficiency.md）。

只做两件事，全部 stdlib：

- `add()`：向 `<project>/PhysGo/DEFICIENCIES.md` 追加一条条目（append-only；
  首次写入才创建文件；默认 `candidate`；按指纹去重）。
- `report()`：只读聚合一个项目或一个“项目父目录”下的所有账本；不写任何文件。

账本不是状态来源：loader/resume/progress/suggest-next/run-plan 续跑都不读它。
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime, timedelta
from pathlib import Path

from . import project_context as pc
from . import section_ops
from . import wal_guard

SCHEMA_VERSION = 1
FILE_REL = ("PhysGo", "DEFICIENCIES.md")

STATUSES = ("candidate", "open", "accepted", "fixed", "stale", "wontfix")
SOURCES = ("user", "save-work", "run-plan", "code-review", "derivation-review")
ATTRIBUTIONS = ("unknown", "framework", "llm", "env")
SURFACES = ("dispatch", "roles", "skill", "preset", "tool", "model", "env")
CODES = ("BRIEF", "ROUTE", "TOOL", "SKILL", "PROMPT", "MODEL", "STATE", "ENV")

FIELD_ALIASES = {
    "状态": "status", "status": "status",
    "来源": "source", "source": "source",
    "症状": "symptom", "symptom": "symptom",
    "期望": "expected", "expected": "expected",
    "实际": "actual", "actual": "actual",
    "影响": "impact", "impact": "impact",
    "证据": "evidence", "evidence": "evidence",
    "归因": "attribution", "layer": "attribution", "attribution": "attribution",
    "升级面": "surface", "surface": "surface",
    "症状码": "code", "code": "code",
    "复现": "repro", "repro": "repro",
    "处置": "disposition", "disposition": "disposition",
    "指纹": "fingerprint", "fingerprint": "fingerprint",
    "会话": "session", "session": "session",
}

_HEADER_RE = re.compile(r"^##\s+(\d{4}-\d{2}-\d{2})\s*[·|]\s*(.+?)\s*[·|]\s*(D-\d+)\s*$")
_FIELD_RE = re.compile(r"^-\s*([^:：]+?)\s*[:：]\s*(.*)$")
_ID_RE = re.compile(r"^D-\d{3,}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SINCE_RE = re.compile(r"^(\d+)([dw])$")

_HEADER_TEXT = """# DEFICIENCIES

> PhysGo 项目缺陷与能力缺口账本（append-only；不是状态来源，resume 不读）。
> 状态：candidate → open → fixed / wontfix / accepted；归因默认 unknown，由 reviewer/人工复核。
"""


class DeficiencyError(ValueError):
    """输入/路径/格式不合法（CLI 转 JSON error）。"""


def _today() -> str:
    return date.today().isoformat()


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _clean(value: str, *, field: str, max_len: int = 2000) -> str:
    """单行化 + 去首尾空白；拒绝空值；超长截断（不静默丢换行语义：换行折成空格）。"""
    if value is None:
        return ""
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    text = " ".join(text.split())
    if len(text) > max_len:
        text = text[: max_len - 1] + "…"
    return text.strip()


def _required(value: str, field: str) -> str:
    text = _clean(value, field=field)
    if not text:
        raise DeficiencyError(f"{field} 不能为空")
    return text


def _sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def _fingerprint(date_s: str, scope: str, code: str, symptom: str,
                 expected: str, actual: str) -> str:
    raw = "|".join([date_s, scope, code, symptom, expected, actual])
    return _sha1(raw)[:12]


def _entry_path(root: Path) -> Path:
    return root.joinpath(*FILE_REL)


def _guarded_path(root: Path) -> Path:
    """固定路径 + 拒绝 symlink 逃逸（写口安全）。"""
    physgo_dir = root / "PhysGo"
    if physgo_dir.is_symlink():
        raise DeficiencyError("E_UNSAFE_PATH: PhysGo/ 不能是 symlink")
    path = _entry_path(root)
    if path.is_symlink():
        raise DeficiencyError("E_UNSAFE_PATH: DEFICIENCIES.md 不能是 symlink")
    try:
        resolved = path.resolve()
        if resolved.parent != physgo_dir.resolve():
            raise DeficiencyError("E_UNSAFE_PATH: DEFICIENCIES.md 不在 PhysGo/ 内")
    except OSError as exc:
        raise DeficiencyError(f"E_UNSAFE_PATH: {exc}") from exc
    return path


def parse_entries(text: str) -> list[dict]:
    """解析账本；旧 5 字段条目与新增字段混排都能读。忽略 `## ` 之外的散文。"""
    entries: list[dict] = []
    current: dict | None = None
    last_key: str | None = None

    def flush() -> None:
        nonlocal current, last_key
        if current is not None:
            entries.append(current)
        current = None
        last_key = None

    for raw_line in text.splitlines():
        header = _HEADER_RE.match(raw_line.strip())
        if header:
            flush()
            date_s, scope, entry_id = header.groups()
            current = {
                "date": date_s,
                "scope": scope.strip(),
                "id": entry_id,
                "status": "open",
                "source": "unknown",
                "attribution": "unknown",
                "surface": "",
                "code": "",
                "symptom": "",
                "expected": "",
                "actual": "",
                "impact": "",
                "evidence": "",
                "repro": "",
                "disposition": "",
                "fingerprint": "",
                "project": "",
                "path": "",
                "raw": [],
            }
            continue
        if current is None:
            continue
        current["raw"].append(raw_line)
        field = _FIELD_RE.match(raw_line)
        if field:
            key_raw, value = field.group(1).strip(), field.group(2).strip()
            key = FIELD_ALIASES.get(key_raw.lower(), FIELD_ALIASES.get(key_raw))
            if key:
                current[key] = value
                last_key = key
            continue
        if raw_line.startswith((" ", "\t")) and last_key and raw_line.strip():
            # 续行：拼回上一个字段
            current[last_key] = (current[last_key] + " " + raw_line.strip()).strip()
    flush()

    for entry in entries:
        entry["raw"] = "\n".join(entry["raw"])
        if not entry.get("fingerprint"):
            entry["fingerprint"] = _fingerprint(
                entry["date"], entry["scope"], entry.get("code", ""),
                entry.get("symptom", ""), entry.get("expected", ""), entry.get("actual", ""))
    return entries


def _read_entries(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise DeficiencyError(f"E_IO: 读取 {path} 失败: {exc}") from exc
    return parse_entries(text)


def _next_id(entries: list[dict]) -> str:
    highest = 0
    for entry in entries:
        match = re.match(r"^D-(\d+)$", entry.get("id", ""))
        if match:
            highest = max(highest, int(match.group(1)))
    return f"D-{highest + 1:03d}"


def _scope_for(phase: str | None, plan: str | None) -> str:
    phase_s = _clean(phase or "", field="phase", max_len=32)
    plan_s = _clean(plan or "", field="plan", max_len=32)
    if plan_s:
        return plan_s
    if phase_s:
        return phase_s
    return "project"


def add(root: str | Path, *, symptom: str, expected: str, actual: str, evidence: str,
        phase: str | None = None, plan: str | None = None, impact: str = "",
        code: str = "", status: str = "candidate", source: str = "user",
        attribution: str = "unknown", surface: str = "", repro: str = "",
        disposition: str = "", session: str = "", turn: int | None = None,
        step: int | None = None, entry_date: str | None = None,
        entry_id: str | None = None, force: bool = False) -> dict:
    """追加一条 deficiency 并返回结构化结果。"""
    root_path = pc.find_project_root(root)
    if root_path is None:
        return {"schema_version": SCHEMA_VERSION, "ok": False,
                "error": "E_NOT_PROJECT",
                "detail": f"{Path(root).resolve()} 不在 PhysGo 项目内（缺 PhysGo/）"}
    path = _guarded_path(root_path)
    from . import archive_tx
    try:
        archive_tx.assert_archive_write_allowed(root_path, path)
        wal_guard.assert_no_pending_wal(root_path, paths=[str(path)])
        wal_guard.assert_phase_writable(root_path, path)
    except archive_tx.ArchiveTxError as exc:
        return {"schema_version": SCHEMA_VERSION, "ok": False,
                "error_code": exc.error_code, "error": exc.message,
                "locators": exc.locators}
    except wal_guard.WalPendingError as exc:
        return {"schema_version": SCHEMA_VERSION, "ok": False,
                "error": exc.error_code, "error_code": exc.error_code,
                "detail": str(exc), "kind": exc.kind,
                "wal_paths": list(exc.wal_paths), "corrupt": exc.corrupt}
    except wal_guard.PhaseArchivedError as exc:
        return {"schema_version": SCHEMA_VERSION, "ok": False,
                "error": exc.error_code, "error_code": exc.error_code,
                "detail": str(exc)}

    symptom = _required(symptom, "symptom")
    expected = _required(expected, "expected")
    actual = _required(actual, "actual")
    evidence = _required(evidence, "evidence")
    status = (status or "candidate").strip()
    source = (source or "user").strip()
    attribution = (attribution or "unknown").strip()
    surface = (surface or "").strip()
    code = (code or "").strip().upper()
    if status not in STATUSES:
        raise DeficiencyError(f"status 非法: {status}；可选 {', '.join(STATUSES)}")
    if source not in SOURCES:
        raise DeficiencyError(f"source 非法: {source}；可选 {', '.join(SOURCES)}")
    if attribution not in ATTRIBUTIONS:
        raise DeficiencyError(f"attribution 非法: {attribution}；可选 {', '.join(ATTRIBUTIONS)}")
    if surface and surface not in SURFACES:
        raise DeficiencyError(f"surface 非法: {surface}；可选 {', '.join(SURFACES)}")
    if code and code not in CODES:
        raise DeficiencyError(f"code 非法: {code}；可选 {', '.join(CODES)}")
    if entry_date is None:
        entry_date = _today()
    entry_date = entry_date.strip()
    if not _DATE_RE.match(entry_date):
        raise DeficiencyError(f"date 非法: {entry_date}（要 YYYY-MM-DD）")
    if session:
        session = _clean(session, field="session", max_len=200)
        locator = f"session {session}"
        if turn is not None:
            locator += f"#turn{turn}"
            if step is not None:
                locator += f"/step{step}"
        evidence = f"{locator}；{evidence}"
    if turn is not None and not session:
        raise DeficiencyError("--turn/--step 需要同时给 --session")
    impact = _clean(impact, field="impact") or "未标注"
    repro = _clean(repro, field="repro") or "未复现"
    disposition = _clean(disposition, field="disposition") or "待归因"

    entries = _read_entries(path)
    existing_ids = {entry["id"] for entry in entries}
    scope = _scope_for(phase, plan)
    fp = _fingerprint(entry_date, scope, code, symptom, expected, actual)
    if not force:
        for entry in entries:
            if entry.get("fingerprint") == fp:
                return {"schema_version": SCHEMA_VERSION, "ok": True, "path": str(path),
                        "id": entry.get("id"), "status": entry.get("status"),
                        "duplicate": True, "fingerprint": fp}
    if entry_id is None:
        entry_id = _next_id(entries)
    entry_id = entry_id.strip()
    if not _ID_RE.match(entry_id):
        raise DeficiencyError(f"id 非法: {entry_id}（要 D-NNN）")
    if entry_id in existing_ids:
        raise DeficiencyError(f"id 已存在: {entry_id}")

    lines = [
        f"## {entry_date} · {scope} · {entry_id}",
        f"- 状态: {status}",
        f"- 来源: {source}",
        f"- 症状: {symptom}",
        f"- 期望: {expected}",
        f"- 实际: {actual}",
        f"- 影响: {impact}",
        f"- 证据: {evidence}",
        f"- 归因: {attribution}",
    ]
    if surface:
        lines.append(f"- 升级面: {surface}")
    if code:
        lines.append(f"- 症状码: {code}")
    lines.append(f"- 复现: {repro}")
    lines.append(f"- 处置: {disposition}")
    lines.append(f"- 指纹: {fp}")

    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    if not text.strip():
        payload = _HEADER_TEXT.rstrip("\n") + "\n\n" + "\n".join(lines) + "\n"
    else:
        prefix = "" if text.endswith("\n\n") else ("\n" if text.endswith("\n") else "\n\n")
        payload = prefix + "\n".join(lines) + "\n"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        rel = path.resolve().relative_to(root_path.resolve()).as_posix()
        section_ops.write_owner_bytes(
            root_path, relpath=rel,
            data=(text + payload).encode("utf-8"),
            operation="append_deficiency", target="deficiencies",
            actor="deficiency_ops")
    except (OSError, ValueError, section_ops.SectionOpError) as exc:
        return {"schema_version": SCHEMA_VERSION, "ok": False, "error": "E_IO",
                "detail": f"写入 {path} 失败: {exc}"}

    return {"schema_version": SCHEMA_VERSION, "ok": True, "path": str(path),
            "id": entry_id, "status": status, "duplicate": False, "fingerprint": fp}


def _parse_since(value: str | None) -> date | None:
    if value is None:
        return None
    text = value.strip().lower()
    if text in ("", "all", "0d"):
        return None
    match = _SINCE_RE.match(text)
    if match:
        n, unit = int(match.group(1)), match.group(2)
        days = n * (7 if unit == "w" else 1)
        return date.today() - timedelta(days=days)
    if _DATE_RE.match(text):
        try:
            return date.fromisoformat(text)
        except ValueError as exc:
            raise DeficiencyError(f"--since 非法: {value}") from exc
    raise DeficiencyError(f"--since 非法: {value}（要 30d/4w/YYYY-MM-DD/all）")


def _discover(root: str | Path) -> list[tuple[Path, Path]]:
    root_path = Path(root).resolve()
    if root_path.is_file():
        if root_path.name == "DEFICIENCIES.md" and root_path.parent.name == "PhysGo":
            return [(root_path.parent.parent, root_path)]
        return []
    direct = root_path.joinpath(*FILE_REL)
    if direct.is_file():
        return [(root_path, direct)]
    found: list[tuple[Path, Path]] = []
    if root_path.is_dir():
        for child in sorted(root_path.iterdir()):
            if not child.is_dir() or child.is_symlink():
                continue
            candidate = child.joinpath(*FILE_REL)
            if candidate.is_file() and not candidate.is_symlink():
                found.append((child, candidate))
    return found


def _group_value(entry: dict, field: str) -> str:
    if field in ("layer", "attribution"):
        return entry.get("attribution") or "unknown"
    if field == "surface":
        return entry.get("surface") or "(未标注)"
    if field == "status":
        return entry.get("status") or "(未标注)"
    if field == "project":
        return entry.get("project") or "(未标注)"
    if field == "code":
        return entry.get("code") or "(未标注)"
    if field == "source":
        return entry.get("source") or "(未标注)"
    if field == "date":
        return entry.get("date") or "(未标注)"
    raise DeficiencyError(f"group 非法: {field}")


def report(root: str | Path = ".", *, since: str | None = None,
           statuses: str | None = None, groups: str | None = None,
           limit: int | None = None) -> dict:
    """只读聚合；root 可以是项目根、项目父目录或账本文件本身。"""
    roots = _discover(root)
    cutoff = _parse_since(since)
    wanted: set[str] | None = None
    if statuses:
        wanted = {item.strip() for item in statuses.split(",") if item.strip()}
        bad = sorted(wanted - set(STATUSES))
        if bad:
            raise DeficiencyError(f"--status 非法: {', '.join(bad)}")
    group_fields = [item.strip() for item in (groups or "layer,surface").split(",") if item.strip()]
    if not group_fields:
        group_fields = ["layer", "surface"]
    for field in group_fields:
        _group_value({"attribution": "unknown", "surface": "", "status": "", "project": "",
                      "code": "", "source": "", "date": ""}, field)

    entries: list[dict] = []
    projects: list[str] = []
    for project_root, path in roots:
        project = project_root.name
        projects.append(project)
        for entry in _read_entries(path):
            entry["project"] = project
            entry["path"] = str(path)
            entries.append(entry)

    filtered: list[dict] = []
    for entry in entries:
        try:
            entry_date = date.fromisoformat(entry.get("date", ""))
        except ValueError:
            entry_date = None
        if cutoff is not None and (entry_date is None or entry_date < cutoff):
            continue
        if wanted is not None and entry.get("status") not in wanted:
            continue
        filtered.append(entry)

    filtered.sort(key=lambda item: (item.get("date", ""), item.get("id", "")), reverse=True)
    by_status: dict[str, int] = {}
    by_layer: dict[str, int] = {}
    by_surface: dict[str, int] = {}
    by_code: dict[str, int] = {}
    by_project: dict[str, int] = {}
    for entry in filtered:
        for key, bucket in (("status", by_status), ("attribution", by_layer),
                            ("code", by_code), ("project", by_project)):
            value = entry.get(key) or "(未标注)"
            bucket[value] = bucket.get(value, 0) + 1
        surface = entry.get("surface") or "(未标注)"
        by_surface[surface] = by_surface.get(surface, 0) + 1

    grouped: dict[str, dict[str, int]] = {}
    for field in group_fields:
        bucket: dict[str, int] = {}
        for entry in filtered:
            value = _group_value(entry, field)
            bucket[value] = bucket.get(value, 0) + 1
        grouped[field] = dict(sorted(bucket.items(), key=lambda kv: (-kv[1], kv[0])))

    returned = filtered if limit is None else filtered[: max(0, int(limit))]
    return {
        "schema_version": SCHEMA_VERSION,
        "ok": True,
        "generated_at": _now(),
        "roots": [str(path) for _, path in roots],
        "projects": sorted(set(projects)),
        "filters": {"since": since, "status": sorted(wanted) if wanted else None,
                    "group": group_fields, "limit": limit},
        "counts": {
            "entries": len(filtered),
            "entries_returned": len(returned),
            "by_status": dict(sorted(by_status.items())),
            "by_layer": dict(sorted(by_layer.items())),
            "by_surface": dict(sorted(by_surface.items())),
            "by_code": dict(sorted(by_code.items())),
            "by_project": dict(sorted(by_project.items())),
        },
        "groups": grouped,
        "entries": returned,
    }


def _md_cell(value: str, limit: int = 72) -> str:
    text = " ".join(str(value or "").split()).replace("|", "\\|")
    if len(text) > limit:
        text = text[: limit - 1] + "…"
    return text


def render_markdown(payload: dict) -> str:
    """report 的人类可读输出（Markdown 表格）。"""
    counts = payload.get("counts", {})
    lines = ["# DEFICIENCIES report", "",
             f"- generated_at: {payload.get('generated_at', '')}",
             f"- projects: {len(payload.get('projects', []))}",
             f"- entries: {counts.get('entries', 0)}"]
    statuses = counts.get("by_status") or {}
    if statuses:
        lines.append("- by status: " + ", ".join(f"{k} {v}" for k, v in statuses.items()))
    for field, bucket in (payload.get("groups") or {}).items():
        lines.extend(["", f"## by {field}", "", "| value | count |", "|---|---:|"])
        for key, value in bucket.items():
            lines.append(f"| {_md_cell(key, 40)} | {value} |")
    entries = payload.get("entries") or []
    lines.extend(["", "## entries", ""])
    if not entries:
        lines.append("无匹配条目。")
        return "\n".join(lines) + "\n"
    lines.extend(["| date | project | id | status | layer | surface | symptom |",
                  "|---|---|---|---|---|---|---|"])
    for entry in entries:
        lines.append("| {date} | {project} | {id} | {status} | {layer} | {surface} | {symptom} |".format(
            date=_md_cell(entry.get("date", ""), 10),
            project=_md_cell(entry.get("project", ""), 24),
            id=_md_cell(entry.get("id", ""), 10),
            status=_md_cell(entry.get("status", ""), 12),
            layer=_md_cell(entry.get("attribution", ""), 12),
            surface=_md_cell(entry.get("surface", "") or "-", 12),
            symptom=_md_cell(entry.get("symptom", "")),
        ))
    return "\n".join(lines) + "\n"


def report_json(payload: dict) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2)
