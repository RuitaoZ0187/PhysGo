"""evidence — 证据条目安全解析与分类（P0-ENG-03，0.9.8；载荷收紧 P0-3，0.9.9；
URL/observation 严格载荷 P0-01，0.9.10）。

evidence 条目（字符串）分类为：file / dir / url / observation / missing。
规则（纯 pathlib/urllib/re，零 shell；绝不把字符串拼进命令行）：
- `url:` 前缀与裸 `scheme://` 形态同走严格校验（fail-closed，任一不合法 →
  missing）：载荷须 urlsplit 可解析——解析抛 ValueError（含访问 parts.port
  触发的惰性端口校验，如 "x:abc"）→ 拒；scheme ∈ {http, https}（urlsplit 已
  小写化 scheme）；hostname 非空且格式可解析——`[IPv6]` 括号字面量由 urlsplit
  解析期校验后接受，其余按 `.` 分 label（尾部点剥离），每个 label 须匹配
  `^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$`（拒绝 `..`、以 `-` 开头/结尾的
  label）；拒绝 userinfo（netloc 含 `@` 任何形态均拒，含空 userinfo）；载荷中
  任何字符 `isspace()` 或 ord < 0x20 / == 0x7f（空白/控制字符污染）→ 拒；
- `obs:` / `observation:` 前缀 → observation：载荷先归一化（strip → casefold
  → 全角 U+FF01..U+FF5E 转半角减 0xFEE0），归一化后为占位词（- / n/a / na /
  none / 无 / 待定 / tbd / todo / unknown / pending / 待补 / 待确认 / 未知）、
  纯标点（ASCII + 常见 CJK 标点）、或有意义字符（isalnum，CJK 汉字每字计 1）
  少于 2 的过短载荷 → missing；否则 → observation
  （人工观察记录，显式分类，不伪装成文件）；
- 否则视为路径：`#anchor` 剥离为锚点；`~` 展开为用户目录；
  绝对路径允许（须实际存在）；相对路径相对项目根解析；
  目录（尾部 `/` 或实际为目录）→ dir；存在文件 → file；其余 → missing。

url/observation 无法做磁盘存在性验证："verified" 表示条目载荷合法（类别
合法即条目合法，内容核实由上层 content-review 负责，不在此实现）；
file/dir 必须实际存在才算 verified。返回键含 classified：类别可判定
（kind ∈ {file, dir, url, observation}）→ True；missing → False。

ENG-1（v1.0.0）：本条目解析器之上增加**证据版本**层（version / snapshot /
compare_assessment / content_verified）：
- file → 项目相对路径 + sha256 + size；dir → 文件清单摘要；url → 稳定引用 +
  resolvable/fetched/verified 分层（零网络：fetched/verified 恒 False，格式合法
  只到 resolvable）；observation → 归一化载荷摘要；missing → 明确标记未验证；
- assessment 写入时保存 `evidence_versions`（assessment evidence 有序列表 +
  criteria 分组），读侧比对摘要而不是只查存在性；无摘要的旧记录返回
  `legacy` + `needs_recheck=True`，绝不静默通过；
- 合法归档迁移：**只认规范 08 登记的迁移根**——`PhysGo/archived/<plan>/…`
  归档包与**原路径所属 phase** 的 `docs/` promote 区；记录路径消失且登记根内
  恰有一个同 size + sha256 的文件 → `migrated`（内容未变，迁移通过）；多个
  候选 → fail-closed 按缺失处理；其他位置（`scratch/`、项目根、work/ 其他
  位置等）的同摘要副本只作 `recoverable_candidate` 写入 details/report，原路径
  仍按 `missing` 处理，需人工确认恢复，绝不静默通过；
- `content_verified` 是收口/验收使用的严格层：纯格式 URL 不算 verified，
  只有实际存在且摘要可核的文件/目录或显式 observation 才算。
"""

from __future__ import annotations

import hashlib
import os
import re
import string
from pathlib import Path
from urllib.parse import urlsplit

_URL_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
# 非 IPv6 域名单个 label：字母/数字起止，中间可含连字符
_HOST_LABEL = re.compile(r"^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$")
_URL_SCHEMES = frozenset({"http", "https"})
_ANCHOR = "#"
# obs 占位载荷（归一化后精确相等）：空/占位 → missing
_OBS_PLACEHOLDERS = frozenset({
    "-", "n/a", "na", "none", "无", "待定",
    "tbd", "todo", "unknown", "pending", "待补", "待确认", "未知",
})
# obs 纯标点载荷判定：ASCII 标点 + 常见 CJK 标点
# （全角标点经归一化已转半角，此处收录剩余非 FF01..FF5E 区段的 CJK 标点）
_OBS_PUNCT = frozenset(string.punctuation + "。，、：；！？…—（）「」『』·")


def _refused(entry) -> dict:
    """空/伪载荷统一拒绝结果：missing，不可分类、不可验证。"""
    return {"raw": entry, "kind": "missing", "path": None, "anchor": None,
            "exists": False, "verified": False, "classified": False,
            "resolvable": False, "fetched": False, "content_verified": False,
            "verification_level": "missing"}


def _polluted(s: str) -> bool:
    """载荷含空白/控制字符（isspace、C0 控制符、DEL）即视为污染。"""
    return any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in s)


def _url_valid(target: str) -> bool:
    """严格 URL 校验：urlsplit 可解析（含 port 惰性校验）+ scheme ∈ {http,
    https} + hostname 非空且格式可解析 + netloc 无 userinfo 分隔符
    （`@` 任何形态均拒，含空 userinfo `@` / `:@`）。"""
    try:
        parts = urlsplit(target)
        _ = parts.port  # 触发惰性端口校验（"x:abc" / "x:99999" 在此抛 ValueError）
    except ValueError:
        return False
    if parts.scheme not in _URL_SCHEMES or not parts.hostname:
        return False
    if "@" in parts.netloc:
        return False
    host = parts.hostname
    if ":" in host:
        # [IPv6] 括号字面量：hostname 含冒号只可能来自括号字面量，
        # urlsplit 解析期已校验（非法括号/地址直接抛 ValueError）
        return True
    return all(_HOST_LABEL.match(label)
               for label in host.rstrip(".").split("."))


def _obs_normalize(payload: str) -> str:
    """obs 载荷归一化：strip → casefold → 全角转半角（U+FF01..U+FF5E 减
    0xFEE0）。"""
    folded = payload.strip().casefold()
    return "".join(chr(ord(c) - 0xFEE0) if 0xFF01 <= ord(c) <= 0xFF5E else c
                   for c in folded)


def classify(entry: str, root: str | Path) -> dict:
    """解析并分类证据条目。返回
    {"raw", "kind", "path"(file/dir 时), "anchor", "exists", "verified",
    "classified"}。"""
    if not isinstance(entry, str) or not entry.strip():
        return _refused(entry)
    raw = entry.strip()
    if raw.startswith("url:") or _URL_RE.match(raw):
        # 载荷取原串（前缀剥离），不做整体 strip：`url:` 前缀或裸 scheme 形态，
        # 目标中任何空白/控制字符污染 → 拒（fail-closed）
        target = entry[4:] if entry.startswith("url:") else entry
        if _polluted(target) or not _url_valid(target):
            return _refused(entry)
        return {"raw": entry, "kind": "url", "path": None, "anchor": None,
                "exists": True, "verified": True, "classified": True,
                # ENG-1 分层：格式可解析 ≠ 已获取 ≠ 已核验（零网络，后两层恒 False）
                "resolvable": True, "fetched": False, "content_verified": False,
                "verification_level": "resolvable"}
    if raw.startswith(("obs:", "observation:")):
        norm = _obs_normalize(raw.partition(":")[2])
        if not norm or norm in _OBS_PLACEHOLDERS:
            return _refused(entry)
        if all(c in _OBS_PUNCT or c.isspace() for c in norm):
            return _refused(entry)
        if sum(1 for c in norm if c.isalnum()) < 2:
            return _refused(entry)
        return {"raw": entry, "kind": "observation", "path": None,
                "anchor": None, "exists": True, "verified": True,
                "classified": True,
                "resolvable": True, "fetched": False, "content_verified": True,
                "verification_level": "recorded"}
    if _ANCHOR in raw:
        path_part, _, anchor = raw.partition(_ANCHOR)
    else:
        path_part, anchor = raw, None
    expanded = Path(path_part).expanduser()
    candidate = expanded if expanded.is_absolute() else Path(root) / expanded
    kind = "missing"
    exists = False
    if path_part.endswith("/") or candidate.is_dir():
        kind, exists = "dir", candidate.is_dir()
    elif candidate.is_file():
        kind, exists = "file", True
    return {"raw": entry, "kind": kind, "path": str(candidate),
            "anchor": anchor, "exists": exists,
            "verified": kind in ("file", "dir") and exists,
            "classified": kind in ("file", "dir"),
            "resolvable": exists,
            "fetched": exists,
            "content_verified": kind in ("file", "dir") and exists,
            "verification_level": "present" if exists else "missing"}


def verified(entry: str, root: str | Path) -> bool:
    """证据条目是否通过存在性/类别验证（url/observation 类别本身即验证）。"""
    return bool(classify(entry, root)["verified"])


def verified_all(entries, root: str | Path) -> tuple[bool, list[str]]:
    """批量验证；返回 (全部通过?, 未通过条目列表)。"""
    bad = [e for e in entries or [] if not verified(e, root)]
    return (not bad, bad)


# ─── ENG-1（v1.0.0）：证据版本快照 / 失效判断（纯读盘，零网络） ─────────────

VERSION_SCHEMA = 1
_SKIP_DIRS = frozenset({".git", "__pycache__", "node_modules", ".venv", "venv"})
_RELOCATE_MAX_FILES = 50000
# 规范 08 §6：归档包根 PhysGo/archived/<NN-MM>-<slug>/；promote 目标为
# 原 phase 的 <phase>/docs/。其他目录一律不算迁移根。
_ARCHIVE_PARTS = ("PhysGo", "archived")
_PHASE_PARTS = ("PhysGo", "phases")


def _root_path(root) -> Path:
    return Path(root).resolve()


def _rel_path(path, root) -> str:
    """项目内文件 → 相对 posix 路径；项目外 → 原绝对路径（迁移比对仍可用）。"""
    p = Path(path)
    try:
        return p.resolve().relative_to(_root_path(root)).as_posix()
    except (OSError, ValueError):
        return p.as_posix()


def _sha256_file(path) -> str | None:
    h = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()


def _dir_manifest(path) -> tuple[str | None, int]:
    """目录文件清单摘要：逐文件 (相对路径, size, sha256) 排序后哈希。"""
    base = Path(path)
    files: list[tuple[str, int, str]] = []
    try:
        for p in sorted(base.rglob("*")):
            if not p.is_file():
                continue
            rel = p.relative_to(base).as_posix()
            digest = _sha256_file(p)
            files.append((rel, p.stat().st_size, digest or "unreadable"))
    except OSError:
        return None, 0
    h = hashlib.sha256()
    h.update(b"phy-evidence-dir-v1\n")
    for rel, size, digest in files:
        h.update(f"{rel}\0{size}\0{digest}\n".encode("utf-8"))
    return h.hexdigest(), len(files)


def _url_ref(entry: str) -> str:
    """URL 稳定引用（`url:` 前缀剥离；不做归一化改写，避免猜测）。"""
    return entry[4:] if entry.startswith("url:") else entry


def version_entry(entry: str, root) -> dict:
    """单条证据的版本记录（write_assessment 落盘用）。

    返回键随 kind 而异：
    - file: {entry, kind, path, sha256, size, verified=True}
    - dir:  {entry, kind, path, manifest_sha256, files, verified=True}
    - url:  {entry, kind, ref, version, resolvable=True, fetched=False,
             verified=False}（零网络：格式合法只到 resolvable）
    - observation: {entry, kind, digest, resolvable=True, verified=True}
    - missing: {entry, kind, path?, verified=False}
    """
    if not isinstance(entry, str):
        return {"entry": repr(entry), "kind": "missing", "verified": False,
                "verification_level": "missing"}
    cls = classify(entry, root)
    rec = {"entry": entry, "kind": cls["kind"]}
    if cls.get("anchor") is not None:
        rec["anchor"] = cls["anchor"]
    kind = cls["kind"]
    if kind == "file":
        p = Path(cls["path"])
        digest = _sha256_file(p)
        try:
            size = p.stat().st_size
        except OSError:
            size = None
        rec.update({"path": _rel_path(p, root), "sha256": digest, "size": size,
                    "verified": digest is not None,
                    "verification_level": "digest" if digest else "unreadable"})
    elif kind == "dir":
        digest, count = _dir_manifest(cls["path"])
        rec.update({"path": _rel_path(cls["path"], root),
                    "manifest_sha256": digest, "files": count,
                    "verified": digest is not None,
                    "verification_level": "manifest" if digest else "unreadable"})
    elif kind == "url":
        ref = _url_ref(entry)
        rec.update({"ref": ref,
                    "version": hashlib.sha256(ref.encode("utf-8")).hexdigest(),
                    "resolvable": True, "fetched": False, "verified": False,
                    "verification_level": "resolvable"})
    elif kind == "observation":
        norm = _obs_normalize(entry.partition(":")[2])
        rec.update({"digest": hashlib.sha256(norm.encode("utf-8")).hexdigest(),
                    "resolvable": True, "verified": True,
                    "verification_level": "recorded"})
    else:
        rec.update({"path": cls.get("path"), "verified": False,
                    "verification_level": "missing"})
    return rec


def snapshot_assessment(assessment: dict, root) -> dict:
    """assessment 的证据版本快照：assessment.evidence 有序 + criteria 分组。"""
    if not isinstance(assessment, dict):
        return {"schema_version": VERSION_SCHEMA, "evidence": [], "criteria": {}}
    entries = [e for e in (assessment.get("evidence") or [])
               if isinstance(e, str) and e]
    criteria: dict[str, list] = {}
    raw_criteria = assessment.get("criteria")
    if isinstance(raw_criteria, list):
        for c in raw_criteria:
            if not isinstance(c, dict) or not isinstance(c.get("criterion_id"), str):
                continue
            criteria[c["criterion_id"]] = [
                version_entry(e, root) for e in (c.get("evidence") or [])
                if isinstance(e, str) and e]
    return {"schema_version": VERSION_SCHEMA,
            "recorded_at": assessment.get("updated_at"),
            "evidence": [version_entry(e, root) for e in entries],
            "criteria": criteria}


def version_index(assessment: dict) -> dict[str, dict]:
    """entry 字符串 → 版本记录（assessment 与 criteria 合并；重复取后者）。"""
    if not isinstance(assessment, dict):
        return {}
    recorded = assessment.get("evidence_versions")
    if isinstance(recorded, list):  # 兼容早期/手写形态：仅 assessment 级列表
        recorded = {"evidence": recorded, "criteria": {}}
    if not isinstance(recorded, dict):
        return {}
    idx: dict[str, dict] = {}
    for rec in recorded.get("evidence") or []:
        if isinstance(rec, dict) and isinstance(rec.get("entry"), str):
            idx[rec["entry"]] = rec
    crit = recorded.get("criteria")
    if isinstance(crit, dict):
        for recs in crit.values():
            for rec in recs or []:
                if isinstance(rec, dict) and isinstance(rec.get("entry"), str):
                    idx[rec["entry"]] = rec
    return idx


def _record_path(record: dict, root) -> Path | None:
    p = record.get("path")
    if not isinstance(p, str) or not p:
        return None
    path = Path(p)
    return path if path.is_absolute() else Path(root) / path


def _project_relative(path, root) -> str | None:
    """项目内路径 → 相对 posix 路径；项目外/不可解析 → None。"""
    if path is None:
        return None
    try:
        return Path(path).resolve().relative_to(_root_path(root)).as_posix()
    except (OSError, ValueError):
        return None


def _phase_work_dir(record_path, root) -> Path | None:
    """原路径若在 `PhysGo/phases/<phase>/work/…` 下，返回该 phase 目录。

    promote 映射只对该 phase 的 `docs/` 生效；其他来源（项目根 work/、
    项目级证据、外部绝对路径）没有 promote 映射。
    """
    rel = _project_relative(record_path, root)
    if rel is None:
        return None
    parts = rel.split("/")
    if len(parts) >= 5 and tuple(parts[:2]) == _PHASE_PARTS and parts[3] == "work":
        return _root_path(root).joinpath(*parts[:3])
    return None


def _migration_roots(record_path, root) -> tuple[list[Path], bool]:
    """规范 08 登记的迁移根：(根列表, 原路径是否可判定)。

    - 归档包根 `PhysGo/archived/`（只认包目录内的文件，根下散文件不算）；
    - 原路径所属 phase 的 `docs/` 产出区（promote 目标）。

    原路径在项目外或无路径 → (空, False)：外部证据不能凭项目内副本“迁移”。
    """
    if record_path is None:
        return [], False
    rel = _project_relative(record_path, root)
    if rel is None:
        return [], False
    rootp = _root_path(root)
    roots: list[Path] = []
    archive = rootp.joinpath(*_ARCHIVE_PARTS)
    if archive.is_dir():
        roots.append(archive)
    phase_dir = _phase_work_dir(record_path, root)
    if phase_dir is not None:
        docs = phase_dir / "docs"
        if docs.is_dir():
            roots.append(docs)
    return roots, True


def _registered_migration_path(path, root, record_path) -> bool:
    """候选路径是否落在登记的归档包/promote 目标内（防根下散文件混入）。"""
    rel = _project_relative(path, root)
    if rel is None:
        return False
    archive_prefix = "/".join(_ARCHIVE_PARTS) + "/"
    if rel.startswith(archive_prefix):
        rest = rel[len(archive_prefix):]
        return "/" in rest  # 归档包目录内（<plan>/…），不是 archived/ 根散文件
    phase_dir = _phase_work_dir(record_path, root)
    if phase_dir is None:
        return False
    docs_rel = _project_relative(phase_dir / "docs", root)
    return docs_rel is not None and rel.startswith(docs_rel + "/")


def _relocate(root, digest, size, record_path=None) -> tuple[Path | None, str]:
    """按 size + sha256 在**登记的迁移根**内定位同内容文件（规范 08）。

    恰好一个候选 → (path, "migrated")；零个 → (None, "missing")；
    多个候选/扫描上限/无登记根 → (None, "ambiguous"/"scan_limit"/"no_scope")
    （fail-closed，不猜）。其他位置的同摘要副本不在此认作迁移。
    """
    if not isinstance(digest, str) or not digest:
        return None, "no_digest"
    roots, scoped = _migration_roots(record_path, root)
    if not scoped:
        return None, "no_scope"
    matches: list[Path] = []
    seen = 0
    for base in roots:
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS)
            for name in sorted(filenames):
                seen += 1
                if seen > _RELOCATE_MAX_FILES:
                    return None, "scan_limit"
                p = Path(dirpath) / name
                if not _registered_migration_path(p, root, record_path):
                    continue
                try:
                    if size is not None and p.stat().st_size != size:
                        continue
                except OSError:
                    continue
                if _sha256_file(p) == digest:
                    matches.append(p)
                    if len(matches) > 1:
                        return None, "ambiguous"
    if not matches:
        return None, "missing"
    return matches[0], "migrated"


def _recoverable_candidates(root, digest, size, record_path,
                            limit: int = 5) -> list[Path]:
    """全项目找同 size + sha256 的副本，供“原路径缺失”时报告可恢复候选。

    这些副本不在登记迁移根内，**不能**当作迁移通过；只写 details/report，
    要求人工确认恢复。扫描上限与 `_relocate` 一致（超限即停，不猜）。
    """
    if not isinstance(digest, str) or not digest:
        return []
    rootp = _root_path(root)
    exclude = None
    if record_path is not None:
        try:
            exclude = Path(record_path).resolve()
        except OSError:
            exclude = None
    matches: list[Path] = []
    seen = 0
    for dirpath, dirnames, filenames in os.walk(rootp):
        dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS)
        for name in sorted(filenames):
            seen += 1
            if seen > _RELOCATE_MAX_FILES:
                return matches
            p = Path(dirpath) / name
            try:
                if exclude is not None and p.resolve() == exclude:
                    continue
                if size is not None and p.stat().st_size != size:
                    continue
            except OSError:
                continue
            if _registered_migration_path(p, root, record_path):
                continue  # 登记根内的候选由 _relocate 判定（含 ambiguous）
            if _sha256_file(p) == digest:
                matches.append(p)
                if len(matches) >= limit:
                    return matches
    return matches


def _compare_record(record: dict, root) -> tuple[str, str | None]:
    """单条记录比对：current / migrated / changed / missing / unverified。"""
    if not isinstance(record, dict):
        return "changed", "版本记录不是对象"
    entry = record.get("entry")
    if not isinstance(entry, str):
        return "changed", "版本记录缺 entry"
    current = version_entry(entry, root)
    kind = record.get("kind")
    if kind == "file":
        if current.get("kind") == "file":
            if current.get("sha256") is None or record.get("sha256") is None:
                return "changed", f"{entry}: 文件不可读/无摘要（无法核对）"
            if current.get("sha256") != record.get("sha256"):
                return "changed", f"{entry}: 文件内容已变化（sha256 不一致）"
            if current.get("path") != record.get("path"):
                return "migrated", f"{entry} → {current.get('path')}（同摘要）"
            return "current", None
        found, why = _relocate(root, record.get("sha256"), record.get("size"),
                               _record_path(record, root))
        if found is not None:
            return "migrated", (f"{entry} → {_rel_path(found, root)}"
                                f"（同摘要；登记归档/promote 迁移）")
        if why == "ambiguous":
            return "missing", (f"{entry}: 登记迁移根内存在多个同摘要文件"
                               f"（ambiguous，不猜）")
        if why == "scan_limit":
            return "missing", (f"{entry}: 登记迁移根扫描超限"
                               f"（scan_limit，不能确认迁移）")
        if why == "no_scope":
            return "missing", (f"{entry}: 原路径不在项目内/无登记迁移映射"
                               f"（no_scope）")
        return "missing", (f"{entry}: 文件缺失/不可定位（{why}；"
                           f"仅 PhysGo/archived/ 归档包与同 phase docs/ 可认迁移）")
    if kind == "dir":
        if current.get("kind") == "dir":
            if current.get("manifest_sha256") is None \
                    or record.get("manifest_sha256") is None:
                return "changed", f"{entry}: 目录不可读/无清单摘要（无法核对）"
            if current.get("manifest_sha256") != record.get("manifest_sha256"):
                return "changed", f"{entry}: 目录清单已变化"
            if current.get("path") != record.get("path"):
                return "migrated", f"{entry} → {current.get('path')}（同清单）"
            return "current", None
        return "missing", f"{entry}: 目录缺失"
    if kind == "url":
        if current.get("kind") == "url" and _url_ref(entry) == record.get("ref"):
            return "current", None  # 版本稳定，但仍只是 resolvable（unverified）
        return "changed", f"{entry}: URL 形式/引用已变化"
    if kind == "observation":
        if current.get("kind") == "observation":
            norm = _obs_normalize(entry.partition(":")[2])
            digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()
            if digest == record.get("digest"):
                return "current", None
            return "changed", f"{entry}: 观察载荷已变化"
        return "changed", f"{entry}: 观察条目已不可解析"
    if kind == "missing":
        if current.get("kind") == "missing":
            return "unverified", f"{entry}: 写入时即缺失（未绑定内容）"
        return "unverified", f"{entry}: 写入时缺失、当前出现（未绑定内容）"
    return "changed", f"{entry}: 未知版本类别 {kind!r}"


def _empty_version_result(kind: str) -> dict:
    return {"schema_version": VERSION_SCHEMA, "state": kind,
            "needs_recheck": kind in ("stale", "legacy"), "legacy": kind == "legacy",
            "checked": 0, "changed": [], "missing": [], "migrated": [],
            "unverified": [], "recoverable_candidates": [], "details": []}


def compare_assessment(assessment: dict, root) -> dict:
    """当前 assessment 的证据版本 vs 写入时快照（纯读盘）。

    state:
    - current：全部 file/dir/observation 摘要一致（可能含 URL——见 unverified）；
    - stale：内容变化/删除/结构变化（needs_recheck=True，收口预检应拒绝）；
    - legacy：旧 assessment 无 evidence_versions（needs_recheck=True，不静默通过）。
    migrated[] 记录登记迁移根内的合法归档/promote 迁移（路径变、摘要同）——不算失效。
    unverified[] 记录 URL/写入时缺失等**无内容摘要**条目（严格收口层不认）。
    recoverable_candidates[] 记录原路径缺失时、登记迁移根**之外**发现的同摘要
    副本——只作恢复线索（原路径仍按 missing/stale 处理，需人工确认）。
    """
    if not isinstance(assessment, dict):
        return _empty_version_result("legacy")
    recorded = assessment.get("evidence_versions")
    if isinstance(recorded, list):
        recorded = {"evidence": recorded, "criteria": {}}
    if not isinstance(recorded, dict) or not isinstance(recorded.get("evidence"), list):
        result = _empty_version_result("legacy")
        result["details"] = ["旧 assessment 无 evidence_versions（无摘要）——needs_recheck"]
        return result

    current_entries = [e for e in (assessment.get("evidence") or [])
                       if isinstance(e, str) and e]
    rec_entries = [r for r in recorded.get("evidence") or [] if isinstance(r, dict)]
    current_criteria = {c["criterion_id"]: c for c in (assessment.get("criteria") or [])
                        if isinstance(c, dict) and isinstance(c.get("criterion_id"), str)}
    rec_criteria = recorded.get("criteria") if isinstance(recorded.get("criteria"), dict) else {}

    groups: list[tuple[str, list[dict], list[str]]] = [
        ("assessment", rec_entries, current_entries)]
    structure_changed = False
    for cid in sorted(set(current_criteria) | set(rec_criteria)):
        cur = current_criteria.get(cid)
        recs = rec_criteria.get(cid)
        if cur is None or not isinstance(recs, list):
            structure_changed = True
            continue
        cur_entries = [e for e in (cur.get("evidence") or [])
                       if isinstance(e, str) and e]
        rec_list = [r for r in recs if isinstance(r, dict)]
        groups.append((f"criteria.{cid}", rec_list, cur_entries))

    changed: list[str] = []
    missing: list[str] = []
    migrated: list[str] = []
    unverified: list[str] = []
    recoverable: list[str] = []
    details: list[str] = []
    checked = 0
    for label, recs, cur_entries in groups:
        if len(recs) != len(cur_entries):
            structure_changed = True
            details.append(f"{label}: 证据条数 {len(recs)} → {len(cur_entries)}")
            continue
        for idx, rec in enumerate(recs):
            checked += 1
            if isinstance(rec.get("entry"), str) and rec["entry"] != cur_entries[idx]:
                structure_changed = True
                details.append(f"{label}: 条目顺序/内容与快照不一致"
                               f"（{rec.get('entry')!r} ≠ {cur_entries[idx]!r}）")
                continue
            status, detail = _compare_record(rec, root)
            entry = rec.get("entry")
            if status == "changed":
                changed.append(entry)
            elif status == "missing":
                missing.append(entry)
            elif status == "migrated":
                migrated.append(entry)
            elif status == "unverified":
                unverified.append(entry)
            if detail:
                details.append(detail)
            if status == "missing" and rec.get("kind") == "file":
                cands = _recoverable_candidates(
                    root, rec.get("sha256"), rec.get("size"),
                    _record_path(rec, root))
                if cands:
                    rels = [_rel_path(c, root) for c in cands]
                    recoverable.extend(rels)
                    marks = "；".join(f"recoverable_candidate={r}" for r in rels)
                    details.append(
                        f"{entry}: 原路径缺失，仅发现同摘要副本（{marks}）"
                        f"——需人工确认恢复，不视为已迁移")
            if status in ("current", "migrated") and rec.get("kind") == "url":
                unverified.append(entry)

    if structure_changed:
        state = "stale"
        details.append("证据结构/条数与写入时快照不一致")
    elif changed or missing:
        state = "stale"
    else:
        state = "current"
    return {"schema_version": VERSION_SCHEMA, "state": state,
            "needs_recheck": state in ("stale", "legacy"),
            "legacy": False, "checked": checked,
            "changed": list(dict.fromkeys(changed)),
            "missing": list(dict.fromkeys(missing)),
            "migrated": list(dict.fromkeys(migrated)),
            "unverified": list(dict.fromkeys(unverified)),
            "recoverable_candidates": list(dict.fromkeys(recoverable)),
            "details": details}


def evidence_version_ready(assessment: dict, root) -> str:
    """P1-C06/C07 shared readiness state via compare_assessment: current/stale/legacy."""
    result = compare_assessment(assessment, root)
    state = result.get("state")
    if state == "legacy" or result.get("legacy") is True:
        return "legacy"
    if state == "current" and not result.get("needs_recheck"):
        return "current"
    return "stale" if state == "stale" else ("legacy" if state == "legacy" else "stale")


def content_verified(entry: str, root, version: dict | None = None) -> bool:
    """严格收口层：file/dir 实际存在、observation 显式记录 → True；
    纯格式 URL → False（不经网络，绝不自动升级为“已获取/已核验”）；
    文件缺失但版本记录同摘要可唯一定位（归档迁移）→ True。"""
    cls = classify(entry, root)
    if cls["kind"] in ("file", "dir", "observation"):
        return bool(cls.get("content_verified"))
    if cls["kind"] == "url":
        return False
    if isinstance(version, dict) and version.get("kind") == "file" \
            and version.get("sha256"):
        found, _ = _relocate(root, version.get("sha256"), version.get("size"),
                             _record_path(version, root))
        return found is not None
    return False


def content_verified_all(entries, root, versions: dict | None = None) -> tuple[bool, list[str]]:
    """严格批量验证；versions = {entry: 版本记录}（供归档迁移定位）。"""
    versions = versions if isinstance(versions, dict) else {}
    bad = [e for e in entries or []
           if not content_verified(e, root, versions.get(e))]
    return (not bad, bad)


# ─── Part 6 W3b: archive-aware evidence resolver (read-only) ────────────────


def _archive_manifest_items_for_package(root: Path, package: str) -> list[dict]:
    pkg_dir = root / "PhysGo" / "archived" / package
    try:
        manifest = pkg_dir / "MANIFEST.json"
        if manifest.is_symlink() or not manifest.is_file():
            return []
        import json as _json
        envelope = _json.loads(manifest.read_text(encoding="utf-8"))
        core = envelope.get("manifest_core") if isinstance(envelope, dict) else None
        items = core.get("items") if isinstance(core, dict) else None
        return [i for i in (items or []) if isinstance(i, dict)]
    except Exception:  # noqa: BLE001
        return []


def _archive_log_candidates_from_events(events: list[dict],
                                        rel: str) -> list[dict]:
    candidates: list[dict] = []
    for event in events:
        if not isinstance(event, dict):
            continue
        package = event.get("package")
        if not isinstance(package, str):
            continue
        if event.get("event_type") in ("archive_recover", "archive_log_repair"):
            continue
        state = event.get("state")
        if state not in ("committed", "restored", "resummarized"):
            continue
        for item in event.get("items_summary") or []:
            if not isinstance(item, dict):
                continue
            orig = item.get("original_path")
            if not isinstance(orig, str):
                continue
            if orig == rel or orig.startswith(rel + "/"):
                candidates.append({
                    "package": package,
                    "package_type": event.get("package_type"),
                    "event_seq": event.get("seq"),
                    "event_type": event.get("event_type"),
                    "original_path": orig,
                    "archive_path": item.get("archive_path"),
                    "sha256": item.get("sha256"),
                    "size": item.get("size"),
                    "id": item.get("id"),
                    "role": item.get("role"),
                    "source": "archive_log",
                })
    return candidates


def _archive_log_candidates(root: Path, rel: str) -> list[dict]:
    """Read verified ARCHIVE-LOG items_summary mapping (bounded)."""
    from . import archive_tx
    log_path = root / "PhysGo" / "archived" / "ARCHIVE-LOG.jsonl"
    if not log_path.is_file() or log_path.is_symlink():
        return []
    try:
        verified = archive_tx.verify_log_chain(root)
    except Exception:  # noqa: BLE001 - corrupt log fail-closed
        return []
    if not verified.get("ok"):
        return []
    return _archive_log_candidates_from_events(
        list(verified.get("events") or []), rel)


def _archive_context_candidates(root: Path, rel: str,
                                archive_context) -> list[dict]:
    if not isinstance(archive_context, dict):
        return []
    packages: list[str] = []
    if isinstance(archive_context.get("packages"), list):
        packages.extend(str(p) for p in archive_context["packages"])
    if isinstance(archive_context.get("package"), str):
        packages.append(archive_context["package"])
    ref = archive_context.get("archive_ref")
    if isinstance(ref, dict) and isinstance(ref.get("package"), str):
        packages.append(ref["package"])
    out: list[dict] = []
    for package in dict.fromkeys(packages):
        for item in _archive_manifest_items_for_package(root, package):
            orig = item.get("original_path")
            if isinstance(orig, str) and (orig == rel or orig.startswith(rel + "/")):
                out.append({
                    "package": package,
                    "original_path": orig,
                    "archive_path": item.get("archive_path"),
                    "sha256": item.get("sha256"),
                    "size": item.get("size"),
                    "id": item.get("id"),
                    "role": item.get("role"),
                    "source": "archive_context",
                })
    return out


def _archive_member_verify(root: Path, candidate: dict) -> tuple[Path | None, dict | None]:
    package = candidate.get("package")
    archive_path = candidate.get("archive_path")
    if not isinstance(package, str) or not isinstance(archive_path, str):
        return None, {"status": "corrupt", "error": "archive mapping incomplete"}
    path = root / "PhysGo" / "archived" / package / archive_path
    try:
        st = os.lstat(path)
    except OSError:
        return None, {"status": "corrupt", "error": "archived member missing"}
    if not path.is_file() or path.is_symlink():
        return None, {"status": "corrupt", "error": "archived member unsafe"}
    digest = _sha256_file(path)
    expected = candidate.get("sha256")
    if digest is None:
        return None, {"status": "corrupt", "error": "archived member unreadable"}
    if isinstance(expected, str) and expected and digest != expected:
        return None, {"status": "corrupt", "error": "archived member sha mismatch"}
    expected_size = candidate.get("size")
    if isinstance(expected_size, int) and st.st_size != expected_size:
        return None, {"status": "corrupt", "error": "archived member size mismatch"}
    return path, None


def archive_resolver(root: str | Path, entry: str,
                     archive_context: dict | None = None) -> dict:
    """Resolve an evidence entry to archive originals via manifest/log/ref.

    - URLs remain external/unverified (no fetch/fabrication);
    - live paths resolve as before;
    - missing old paths resolve via ARCHIVE-LOG/manifest/archive_ref mapping
      with sha256/size verification (file or directory member digest);
    - multiple ambiguous/corrupt/missing candidates fail closed;
    - read-only: never scans the whole legacy archive tree recursively.
    """
    root_path = _root_path(root)
    cls = classify(entry, root_path)
    kind = cls.get("kind")
    base = {
        "entry": entry,
        "kind": kind,
        "verified": False,
        "resolved": None,
        "package": None,
        "archive_path": None,
        "sha256": None,
        "status": "missing",
        "error_code": None,
        "errors": [],
    }
    if kind == "url":
        base.update({
            "verified": False,
            "status": "external_url_unverified",
            "reason": "external URL is not fetched or verified offline",
            "resolvable": True,
            "fetched": False,
            "content_verified": False,
        })
        return base
    if kind == "observation":
        base.update({"verified": True, "status": "observation_recorded",
                     "content_verified": True})
        return base
    if kind == "missing" and not isinstance(entry, str):
        base.update({"status": "missing",
                     "error_code": "E_ARCHIVE_NOT_ELIGIBLE"})
        return base
    path_part = entry.partition(_ANCHOR)[0] if isinstance(entry, str) else ""
    raw_path = Path(path_part).expanduser()
    candidate_path = raw_path if raw_path.is_absolute() else root_path / raw_path
    rel = _project_relative(candidate_path, root_path)
    if rel is None:
        # external/absolute path outside project: only live existence counts
        if cls.get("kind") == "file" and cls.get("path") and Path(cls["path"]).is_file():
            p = Path(cls["path"])
            base.update({
                "verified": True, "status": "verified_live",
                "resolved": str(p), "sha256": _sha256_file(p),
                "content_verified": True,
            })
            return base
        if cls.get("kind") == "dir" and cls.get("path") and Path(cls["path"]).is_dir():
            digest, count = _dir_manifest(cls["path"])
            base.update({
                "verified": digest is not None,
                "status": "verified_live" if digest else "corrupt",
                "resolved": str(Path(cls["path"])),
                "manifest_sha256": digest, "files": count,
                "content_verified": digest is not None,
            })
            return base
        base.update({"status": "missing", "error_code": "E_ARCHIVE_NOT_ELIGIBLE"})
        return base
    # Live file/dir present?
    if cls.get("kind") == "file" and cls.get("path"):
        p = Path(cls["path"])
        base.update({
            "verified": True, "status": "verified_live",
            "resolved": rel, "path": rel, "sha256": _sha256_file(p),
            "content_verified": True,
        })
        return base
    if cls.get("kind") == "dir" and cls.get("path") and Path(cls["path"]).is_dir():
        p = Path(cls["path"])
        digest, count = _dir_manifest(p)
        base.update({
            "verified": digest is not None,
            "status": "verified_live" if digest else "corrupt",
            "resolved": rel, "path": rel,
            "manifest_sha256": digest, "files": count,
            "content_verified": digest is not None,
        })
        return base
    # Missing old path: resolve via context or ARCHIVE-LOG mapping.
    candidates = _archive_context_candidates(root_path, rel, archive_context)
    if not candidates:
        from . import archive_tx
        log_path = root_path / "PhysGo" / "archived" / "ARCHIVE-LOG.jsonl"
        if log_path.exists():
            log_state = archive_tx.verify_log_chain(root_path)
            if not log_state.get("ok"):
                first = (log_state.get("errors") or [{}])[0]
                code = (first.get("error_code")
                        or log_state.get("error_code")
                        or "E_ARCHIVE_LOG_CHAIN")
                if code not in ("E_ARCHIVE_LOG_CHAIN",
                                "E_ARCHIVE_LOG_TORN_TAIL",
                                "E_ARCHIVE_HEAD_MISMATCH"):
                    code = "E_ARCHIVE_LOG_CHAIN"
                base.update({
                    "status": "corrupt",
                    "error_code": code,
                    "error": first.get("error")
                    or "ARCHIVE-LOG chain/torn tail invalid; untrusted mapping",
                })
                return base
            candidates = _archive_log_candidates_from_events(
                list(log_state.get("events") or []), rel)
        candidates = _archive_log_candidates(root_path, rel)
    if not candidates:
        base.update({"status": "missing",
                     "error_code": "E_ARCHIVE_NOT_ELIGIBLE",
                     "reason": "no archive mapping for old path"})
        return base
    is_dir = path_part.endswith("/") or entry.endswith("/")
    if is_dir:
        packages = {c["package"] for c in candidates}
        if len(packages) > 1:
            base.update({
                "status": "ambiguous",
                "error_code": "E_ARCHIVE_PACKAGE_CORRUPT",
                "error": "multiple archive packages match directory evidence",
            })
            return base
        package = next(iter(packages))
        members: list[dict] = []
        digest_hash = hashlib.sha256()
        digest_hash.update(b"phy-evidence-dir-v1\n")
        for cand in sorted(candidates, key=lambda c: c.get("original_path") or ""):
            member_path, err = _archive_member_verify(root_path, cand)
            if err is not None:
                base.update({
                    "status": "corrupt",
                    "error_code": "E_ARCHIVE_PACKAGE_CORRUPT",
                    "error": err["error"],
                    "package": package,
                })
                return base
            orig = cand.get("original_path") or ""
            logical = orig[len(rel) + 1:] if orig.startswith(rel + "/") else orig
            if not logical:
                continue
            digest = _sha256_file(member_path)
            size = member_path.stat().st_size
            digest_hash.update(
                f"{logical}\0{size}\0{digest}\n".encode("utf-8"))
            members.append({
                "logical_path": f"{rel}/{logical}",
                "member_path": logical,
                "archive_path": cand.get("archive_path"),
                "sha256": digest,
                "size": size,
            })
        if not members:
            base.update({
                "status": "missing",
                "error_code": "E_ARCHIVE_NOT_ELIGIBLE",
                "package": package,
            })
            return base
        base.update({
            "verified": True,
            "status": "archived_resolved",
            "resolved": rel,
            "package": package,
            "manifest_sha256": digest_hash.hexdigest(),
            "files": len(members),
            "members": members,
            "content_verified": True,
            "source": "archive_context"
            if candidates[0].get("source") == "archive_context" else "archive_log",
        })
        return base
    # file evidence
    candidates = [c for c in candidates
                  if c.get("original_path") == rel]
    if not candidates:
        base.update({"status": "missing",
                     "error_code": "E_ARCHIVE_NOT_ELIGIBLE",
                     "reason": "no exact member mapping for file evidence"})
        return base
    distinct = {(c.get("package"), c.get("archive_path")) for c in candidates}
    if len(distinct) > 1:
        base.update({
            "status": "ambiguous",
            "error_code": "E_ARCHIVE_PACKAGE_CORRUPT",
            "error": "multiple archive candidates for evidence file",
        })
        return base
    cand = candidates[0]
    member_path, err = _archive_member_verify(root_path, cand)
    if err is not None:
        base.update({
            "status": "corrupt",
            "error_code": "E_ARCHIVE_PACKAGE_CORRUPT",
            "error": err["error"],
            "package": cand.get("package"),
            "archive_path": cand.get("archive_path"),
        })
        return base
    digest = _sha256_file(member_path)
    base.update({
        "verified": True,
        "status": "archived_resolved",
        "resolved": member_path.relative_to(root_path).as_posix(),
        "path": rel,
        "package": cand.get("package"),
        "archive_path": cand.get("archive_path"),
        "sha256": digest,
        "size": member_path.stat().st_size,
        "content_verified": True,
        "source": "archive_context"
        if cand.get("source") == "archive_context" else "archive_log",
    })
    return base
