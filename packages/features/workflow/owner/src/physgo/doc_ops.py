"""ROADMAP / SUMMARY 文档解析（P5 命令层）+ A5 classification schema.

P1-C00 freezes the canonical ``DocClassification`` schema / class & route
enums / health routing enums here; P1-C13 implements ``classify_path`` and
``docs_audit`` on top of them.
"""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import project_context as pc
from . import state_v2_schema

DOC_CLASSES = (
    "unsafe_path",
    "close_four",
    "phase_discussion_index",
    "raw",
    "governed",
    "owner_generated",
    "protected_state",
    "frozen",
    "working",
    "archive",
    "living_doc",
    "unknown",
)
DOC_CLASS_COMPAT = {"owner": "owner_generated", "generated": "owner_generated"}
DOC_ROUTES = (
    "docs-preview",
    "owner",
    "close",
    "part6",
    "part7",
    "context_ops",
    "report-only",
)
DOC_SCOPE_LEVELS = ("project", "phase", "plan", "execution")
HEALTH_ROUTING_KINDS = (
    "deterministic_owner",
    "semantic",
    "owner",
    "part2_minimal",
    "other",
)
HEALTH_ROUTING_ROUTES = (
    "sync-state",
    "content-review",
    "owner",
    "part2_minimal",
    "report-only",
    "other",
)
DOC_CLASSIFICATION_FIELDS = (
    "path",
    "class",
    "role",
    "artifact_role",
    "scope_level",
    "owner",
    "editable_by_part2",
    "reasons",
    "route",
    "inbound_refs",
    "missing_refs",
    "stale_triggers",
    "bytes",
    "lines",
    "sha256",
    "budget",
    "unknowns",
)


def normalize_doc_class(value) -> str:
    if not isinstance(value, str):
        return "unknown"
    value = DOC_CLASS_COMPAT.get(value, value)
    return value if value in DOC_CLASSES else "unknown"


@dataclass
class DocClassification:
    """Frozen document classification record (P1-C00 schema; P1-C13 producer).

    The JSON field ``class`` is stored as ``class_`` (Python keyword) and is
    exposed as ``"class"`` by ``to_dict()`` and attribute lookup ``"class"``.
    """

    path: str = ""
    class_: str = "unknown"
    role: str = ""
    artifact_role: str = ""
    scope_level: str = "project"
    owner: str = ""
    editable_by_part2: bool = False
    reasons: list[str] = field(default_factory=list)
    route: str = "report-only"
    inbound_refs: list[str] = field(default_factory=list)
    missing_refs: list[str] = field(default_factory=list)
    stale_triggers: list = field(default_factory=list)
    bytes: int = 0
    lines: int = 0
    sha256: str | None = None
    budget: dict | None = None
    unknowns: list = field(default_factory=list)

    def __post_init__(self):
        self.class_ = normalize_doc_class(self.class_)

    def __getattr__(self, name: str) -> Any:
        if name == "class":
            return self.class_
        raise AttributeError(name)

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "class": self.class_,
            "role": self.role,
            "artifact_role": self.artifact_role,
            "scope_level": self.scope_level,
            "owner": self.owner,
            "editable_by_part2": self.editable_by_part2,
            "reasons": list(self.reasons),
            "route": self.route,
            "inbound_refs": list(self.inbound_refs),
            "missing_refs": list(self.missing_refs),
            "stale_triggers": list(self.stale_triggers),
            "bytes": self.bytes,
            "lines": self.lines,
            "sha256": self.sha256,
            "budget": self.budget,
            "unknowns": list(self.unknowns),
        }



_DOCS_AUDIT_EXTENSIONS: list[Any] = []


def register_docs_extensions(provider):
    """Register a read-only docs-audit data extension (no callbacks/writes)."""
    if provider is None:
        return None
    if not callable(provider):
        raise ValueError("docs audit extension must be callable read-only provider")
    if provider not in _DOCS_AUDIT_EXTENSIONS:
        _DOCS_AUDIT_EXTENSIONS.append(provider)
    return provider


def docs_audit_extensions(provider=None):
    """Frozen hook alias for register_docs_extensions."""
    if provider is None:
        return tuple(_DOCS_AUDIT_EXTENSIONS)
    return register_docs_extensions(provider)


def _unsafe_rel(root: Path, relpath: str) -> tuple[bool, str, Path | None]:
    if not isinstance(relpath, str) or not relpath or relpath.strip() != relpath:
        return True, "unsafe_path: empty/whitespace relpath", None
    if relpath.startswith(("/", "\\", "~")) or "\\" in relpath \
            or "\x00" in relpath or relpath.startswith("//"):
        return True, f"unsafe_path: {relpath}", None
    if any(part in ("", ".", "..") for part in relpath.split("/")):
        return True, f"unsafe_path: traversal/empty component: {relpath}", None
    rroot = root.resolve()
    cur = rroot
    for part in relpath.split("/"):
        cur = cur / part
        if cur.is_symlink():
            return True, f"unsafe_path: symlink component: {relpath}", None
    try:
        resolved = (rroot / relpath).resolve(strict=False)
        resolved.relative_to(rroot)
    except (OSError, ValueError):
        return True, f"unsafe_path: escapes project root: {relpath}", None
    p = rroot / relpath
    if p.exists():
        st = p.lstat()
        import stat as _stat
        if not _stat.S_ISREG(st.st_mode):
            return True, f"unsafe_path: not a regular file: {relpath}", None
    return False, "", p


def _is_hidden_runtime(relpath: str) -> bool:
    parts = relpath.split("/")
    for part in parts:
        if part.startswith(".physgo-") or part == ".physgo-tmp":
            return True
    return relpath == "PhysGo/.physgo.lock"


_MAX_DOC_BYTES = 4 * 1024 * 1024
_MAX_FULL_FILES = 5000
_MAX_INBOUND_SOURCES = 200
_MAX_INBOUND_SOURCE_BYTES = 512 * 1024


def _evidence_refs(root: Path, *, accepted_only: bool = False) -> set[str]:
    out: set[str] = set()
    try:
        phases = pc.list_phases(root)
    except Exception:
        return out
    for d in phases:
        try:
            p = pc.physgo_dir(root) / pc.PHASES_DIR_NAME / d / ".physgo-status.json"
            if not p.is_file() or p.is_symlink():
                continue
            if p.lstat().st_size > _MAX_DOC_BYTES:
                continue
            import json as _json
            st = _json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        plans = st.get("plans") if isinstance(st, dict) else None
        if not isinstance(plans, dict):
            continue
        for entry in plans.values():
            if not isinstance(entry, dict):
                continue
            if accepted_only:
                acc = entry.get("acceptance")
                if not (isinstance(acc, dict) and acc.get("accepted_by_user") is True
                        and acc.get("stale") is not True):
                    continue
            asm = entry.get("assessment") if isinstance(entry.get("assessment"), dict) else {}
            evs = list(asm.get("evidence") or [])
            for c in asm.get("criteria") or []:
                if isinstance(c, dict):
                    evs.extend(c.get("evidence") or [])
            for e in evs:
                if not isinstance(e, str) or e.startswith(("url:", "obs:", "observation:")):
                    continue
                rel = e.split("#", 1)[0].strip()
                if not rel:
                    continue
                if rel.startswith("/"):
                    try:
                        rel = str(Path(rel).resolve().relative_to(root.resolve()).as_posix())
                    except Exception:
                        continue
                out.add(rel)
                # phase-relative evidence may omit phase dir prefix
                out.add(f"PhysGo/phases/{d}/{rel}")
    return out


def _inbound_refs(root: Path, relpath: str) -> list[str]:
    """Collect inbound references from other project docs + evidence (not own links)."""
    out: list[str] = []
    if relpath in _evidence_refs(root, accepted_only=False):
        out.append("evidence")
    rroot = root.resolve()
    target = (rroot / relpath).resolve(strict=False)
    candidates: list[Path] = []
    try:
        for p in rroot.iterdir():
            if p.is_file() and p.suffix == ".md" and p.name != Path(relpath).name:
                candidates.append(p)
        pg = rroot / "PhysGo"
        if pg.is_dir():
            for p in pg.iterdir():
                if p.is_file() and p.suffix == ".md":
                    candidates.append(p)
            phases = pg / "phases"
            if phases.is_dir():
                for d in sorted(phases.iterdir()):
                    if not d.is_dir() or d.is_symlink():
                        continue
                    for p in sorted(d.iterdir()):
                        if p.is_file() and p.suffix == ".md":
                            candidates.append(p)
    except OSError:
        pass
    seen_src = set()
    for src in candidates:
        if len(seen_src) >= _MAX_INBOUND_SOURCES:
            break
        try:
            srel = src.resolve().relative_to(rroot).as_posix()
        except Exception:
            continue
        if srel == relpath or srel in seen_src:
            continue
        seen_src.add(srel)
        try:
            st = src.lstat()
            if (not src.is_file()) or src.is_symlink() or st.st_size > _MAX_INBOUND_SOURCE_BYTES:
                continue
            if (st.st_mode & 0o444) == 0:
                continue
            text = src.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        hit = False
        for m in re.finditer(r"\[[^\]]*\]\(([^)]+)\)", text):
            link = m.group(1).split("#", 1)[0].strip()
            if not link or link.startswith(("http://", "https://", "mailto:")):
                continue
            try:
                cand = (src.parent / link).resolve(strict=False) if not link.startswith("/") else Path(link).resolve(strict=False)
                cand_root = (rroot / link).resolve(strict=False) if not link.startswith("/") else cand
            except Exception:
                continue
            if cand == target or cand_root == target:
                hit = True
                break
        if hit:
            out.append(srel)
    return sorted(set(out))


def _doc_meta(relpath: str, class_: str) -> dict:
    name = relpath.rsplit("/", 1)[-1]
    m = re.match(r"^PhysGo/phases/[^/]+/(.*)$", relpath)
    phase_rest = m.group(1) if m else None
    if phase_rest is not None:
        if "/work/" in "/" + phase_rest or phase_rest.startswith("work/") or "/docs/" in relpath:
            scope = "execution"
        elif "PLAN" in name or "BRIEF" in name or "CODE-PLAN" in name:
            scope = "plan"
        else:
            scope = "phase"
    else:
        scope = "project"
    role_map = {
        "close_four": ("context" if "CONTEXT" in name else
                       "summary" if "SUMMARY" in name else "status"),
        "phase_discussion_index": "discussion_index",
        "raw": "raw",
        "governed": ("roadmap" if "ROADMAP" in name else
                     "conventions" if "CONVENTIONS" in name else
                     "project" if name == "PROJECT.md" else
                     "plan" if "PLAN" in name or "BRIEF" in name else "contract"),
        "owner_generated": ("state" if name == "STATE.md" else
                            "topology" if name == "SERVERS.md" else
                            "ledger" if name == "DEFICIENCIES.md" else
                            "manuscript_sync"),
        "protected_state": "state",
        "frozen": "evidence",
        "working": "working",
        "archive": "archive",
        "living_doc": "living_doc",
        "unknown": "unknown",
        "unsafe_path": "unsafe",
    }
    artifact_role = role_map.get(class_, class_)
    owner_map = {
        "close_four": "close", "phase_discussion_index": "context_ops",
        "raw": "raw_owner", "governed": "owner", "owner_generated": "owner_ops",
        "protected_state": "owner", "frozen": "owner", "working": "owner",
        "archive": "part6", "living_doc": "part2", "unknown": "owner",
        "unsafe_path": "report-only",
    }
    return {"scope_level": scope, "artifact_role": artifact_role,
            "role": artifact_role, "owner": owner_map.get(class_, "owner")}


def _accepted_evidence_paths(root: Path) -> set[str]:
    out: set[str] = set()
    try:
        from . import project_context as _pc
        from . import status_ops as _so
        phases = _pc.list_phases(root)
    except Exception:
        return out
    for d in phases:
        try:
            st = _so.read_phase_status(root, d.split("-", 1)[0])
        except Exception:
            continue
        plans = st.get("plans") if isinstance(st, dict) else None
        if not isinstance(plans, dict):
            continue
        for entry in plans.values():
            if not isinstance(entry, dict):
                continue
            acc = entry.get("acceptance")
            if not (isinstance(acc, dict) and acc.get("accepted_by_user") is True
                    and acc.get("stale") is not True):
                continue
            asm = entry.get("assessment") if isinstance(entry.get("assessment"), dict) else {}
            for e in list(asm.get("evidence") or []):
                if isinstance(e, str) and not e.startswith(("url:", "obs:", "observation:")):
                    rel = e.split("#", 1)[0].strip()
                    if rel and not rel.startswith("/"):
                        out.add(rel)
            for c in asm.get("criteria") or []:
                if isinstance(c, dict):
                    for e in c.get("evidence") or []:
                        if isinstance(e, str) and not e.startswith(("url:", "obs:", "observation:")):
                            rel = e.split("#", 1)[0].strip()
                            if rel and not rel.startswith("/"):
                                out.add(rel)
    return out


def _classify(root: Path, relpath: str, *, accepted_ev: set[str] | None = None,
              read_content: bool = True) -> DocClassification:
    rec = DocClassification(path=relpath)
    unsafe, why, p = _unsafe_rel(root, relpath)
    if unsafe:
        rec.class_ = "unsafe_path"
        rec.route = "report-only"
        rec.reasons = [why]
        meta = _doc_meta(relpath, "unsafe_path")
        rec.scope_level, rec.artifact_role, rec.role, rec.owner = (
            meta["scope_level"], meta["artifact_role"], meta["role"], meta["owner"])
        return rec
    if _is_hidden_runtime(relpath):
        rec.class_ = "unsafe_path"
        rec.route = "report-only"
        rec.reasons = ["hidden runtime state excluded from docs inventory"]
        meta = _doc_meta(relpath, "unsafe_path")
        rec.scope_level, rec.artifact_role, rec.role, rec.owner = (
            meta["scope_level"], meta["artifact_role"], meta["role"], meta["owner"])
        return rec
    name = relpath.rsplit("/", 1)[-1]
    phase_root = re.match(r"^PhysGo/phases/[^/]+/([^/]+)$", relpath)
    if relpath in ("PhysGo/CONTEXT.md",) or (
            phase_root and (name.endswith("-CONTEXT.md") or name.endswith("-SUMMARY.md"))) \
            or name == ".physgo-status.json":
        rec.class_ = "close_four"
        rec.route = "close"
        rec.reasons = ["close four files are owner-managed close artifacts"]
    elif phase_root and name.endswith("-DISCUSSION.md"):
        rec.class_ = "phase_discussion_index"
        rec.route = "context_ops"
        rec.reasons = ["phase-root DISCUSSION thin index"]
    elif "/work/discussions/" in relpath or relpath.startswith("work/") \
            or "PhysGo/phases/" in relpath and "/work/" in relpath \
            or re.search(r"(^|/)DISCUSSION-\d{4}-\d{2}-\d{2}\.md$", relpath):
        rec.class_ = "raw"
        rec.route = "report-only"
        rec.reasons = ["raw/working content is read-only evidence, never docs editor target"]
    elif relpath.startswith("PhysGo/archived/"):
        rec.class_ = "archive"
        rec.route = "part6"
        rec.reasons = ["archived package/history namespace"]
    elif name in ("PROJECT.md", "ROADMAP.md", "CONVENTIONS.md") \
            or phase_root and (name.endswith("-PLAN.md") or name == "PLAN.md"
                               or name.endswith("-PHYSICS-BRIEF.md")
                               or name == "CODE-PLAN.md" or name == "PHYSICS-BRIEF.md") \
            or name == "contract.json":
        rec.class_ = "governed"
        rec.route = "owner"
        rec.reasons = ["governed project/phase artifact"]
    elif name in ("SERVER-ACTION.md", "SERVERS.md", "OVERLEAF.md", "DEFICIENCIES.md",
                  "STATE.md", "overleaf.json") or relpath.startswith("PhysGo/OVERLEAF/") \
            or relpath.startswith("PhysGo/server-actions/"):
        rec.class_ = "owner_generated"
        rec.route = "owner"
        rec.reasons = ["owner-generated/governed output"]
    elif relpath in ("PhysGo/state.json",) or name.endswith(".physgo-archive-head.json") \
            or ".physgo-" in relpath or "/archived/legacy" in relpath \
            or "current_synthesis" in relpath or "history_index" in relpath:
        rec.class_ = "protected_state"
        rec.route = "owner"
        rec.reasons = ["protected state/runtime/legacy path"]
    elif accepted_ev and relpath in accepted_ev:
        rec.class_ = "frozen"
        rec.route = "report-only"
        rec.reasons = ["referenced by accepted plan as frozen evidence"]
    elif relpath.startswith("PhysGo/phases/") and "/docs/" in relpath:
        rec.class_ = "working"
        rec.route = "report-only"
        rec.reasons = ["phase working deliverable"]
    elif relpath.startswith("PhysGo/review/") or relpath.startswith("work/"):
        rec.class_ = "working"
        rec.route = "report-only"
        rec.reasons = ["working/review evidence"]
    elif "/" not in relpath and name.endswith(".md") and not name.startswith("."):
        rec.class_ = "living_doc"
        rec.route = "docs-preview"
        rec.reasons = ["top-level living markdown candidate"]
    else:
        rec.class_ = "unknown"
        rec.route = "report-only"
        rec.reasons = ["unclassified/other path"]
    meta = _doc_meta(relpath, rec.class_)
    rec.scope_level = meta["scope_level"]
    rec.artifact_role = meta["artifact_role"]
    rec.role = meta["role"]
    rec.owner = meta["owner"]
    if p is None or not p.is_file():
        if rec.class_ != "unsafe_path":
            rec.reasons.append("missing file")
        rec.unknowns = ["missing"]
        return rec
    rec.budget = {"max_bytes": _MAX_DOC_BYTES}
    if rec.class_ == "living_doc":
        rec.inbound_refs = _inbound_refs(root, relpath)
        if rec.inbound_refs:
            rec.reasons.append("living_doc has inbound references/evidence -> read-only")
    if read_content:
        try:
            st = p.lstat()
            import stat as _stat
            if (not _stat.S_ISREG(st.st_mode)) or (st.st_mode & 0o444) == 0:
                rec.unknowns.append("not_authorized")
                rec.reasons.append("read not authorized (fail-closed; no open/hash)")
                rec.stale_triggers = ["not_authorized"]
                return _finish_editability(rec, accepted_ev, relpath, root)
            if st.st_size > _MAX_DOC_BYTES:
                rec.unknowns.append("too_large")
                rec.reasons.append("file exceeds size budget (fail-closed; no open/hash)")
                rec.stale_triggers = ["budget_exceeded"]
                return _finish_editability(rec, accepted_ev, relpath, root)
            if not os.access(p, os.R_OK):
                rec.unknowns.append("not_authorized")
                rec.reasons.append("read permission denied (fail-closed; no open/hash)")
                rec.stale_triggers = ["not_authorized"]
                return _finish_editability(rec, accepted_ev, relpath, root)
            # authorized metadata read only after guards
            data = p.read_bytes()
            rec.bytes = len(data)
            rec.sha256 = __import__("hashlib").sha256(data).hexdigest()
            try:
                text = data.decode("utf-8")
                rec.lines = len(text.splitlines())
            except UnicodeDecodeError:
                text = ""
            # OUTBOUND links -> missing_refs only; never inbound_refs
            miss: list[str] = []
            if name.endswith(".md") and text:
                for m in re.finditer(r"\[[^\]]*\]\(([^)]+)\)", text):
                    target = m.group(1).split("#", 1)[0].strip()
                    if target and not target.startswith(("http://", "https://", "mailto:")):
                        base = (p.parent / target).resolve(strict=False)
                        if not base.exists():
                            miss.append(target)
            rec.missing_refs = sorted(set(miss))
            rec.stale_triggers = []
            del st
        except OSError as exc:
            rec.unknowns.append("read_error")
            rec.reasons.append(f"read error (fail-closed metadata only): {type(exc).__name__}")
    return _finish_editability(rec, accepted_ev, relpath, root)


def _finish_editability(rec, accepted_ev, relpath, root=None):
    if rec.class_ == "living_doc":
        ev = set(accepted_ev or set())
        if root is not None:
            try:
                ev |= _evidence_refs(Path(root).resolve(), accepted_only=False)
            except Exception:
                pass
        blocked = bool(rec.inbound_refs or rec.unknowns
                       or relpath in ev)
        rec.editable_by_part2 = not blocked
        if blocked:
            rec.reasons.append("living_doc has incoming references/evidence/unknowns -> read-only")
    else:
        rec.editable_by_part2 = False
    return rec


def classify_path(root: str | Path, relpath: str) -> DocClassification:
    """Classify one path (read-only; bounded metadata, no writes)."""
    rroot = Path(root).resolve()
    accepted_ev = _accepted_evidence_paths(rroot)
    return _classify(rroot, relpath, accepted_ev=accepted_ev)


def _default_audit_paths(root: Path) -> list[str]:
    paths: list[str] = []
    for rel in ("PhysGo/PROJECT.md", "PhysGo/ROADMAP.md", "PhysGo/CONVENTIONS.md",
                "PhysGo/SERVERS.md", "PhysGo/OVERLEAF.md", "PhysGo/DEFICIENCIES.md",
                "PhysGo/server-actions/SERVER-ACTION.md"):
        if (root / rel).is_file():
            paths.append(rel)
    try:
        state = pc.read_state_json(root) or {}
        pos = state.get("position") if isinstance(state, dict) else {}
        cur = pos.get("current_phase") if isinstance(pos, dict) else None
        info = pc.find_phase(root, cur) if isinstance(cur, str) and cur else None
        if info is None:
            phases = pc.list_phases(root)
            if phases:
                info = pc.find_phase(root, phases[0].split("-", 1)[0])
    except Exception:
        info = None
    if info:
        pd = info["phase_dir"]
        padded = info.get("padded_phase") or ""
        for name in (f"{padded}-PLAN.md", "PLAN.md", f"{padded}-CONTEXT.md",
                     f"{padded}-SUMMARY.md", f"{padded}-DISCUSSION.md"):
            rel = f"{pd}/{name}"
            if (root / rel).is_file() and rel not in paths:
                paths.append(rel)
    return sorted(set(paths))


def docs_audit(root: str | Path, *, json: bool = False, full: bool = False,
               paths: list[str] | None = None) -> dict:
    """Read-only docs audit (zero lock/zero write; default focused)."""
    del json
    rroot = Path(root).resolve()
    accepted_ev = _accepted_evidence_paths(rroot)
    explicit = paths is not None
    candidates: list[str]
    unchecked: list[dict] = []
    if paths is not None:
        candidates = list(dict.fromkeys(str(p) for p in paths))
    elif full:
        candidates = []
        archived_count = 0
        if rroot.is_dir():
            for dirpath, dirnames, filenames in os.walk(rroot, followlinks=False):
                dpath = Path(dirpath)
                rel_dir = dpath.relative_to(rroot).as_posix()
                if rel_dir == ".":
                    rel_dir = ""
                is_arch = rel_dir == "PhysGo/archived" or rel_dir.startswith("PhysGo/archived/")
                if is_arch:
                    # bounded: keep archive classification visible, never
                    # recurse unbounded legacy trees or staging/quarantine dirs
                    parts = rel_dir.split("/")
                    if len(parts) >= 4:
                        dirnames[:] = []
                    else:
                        dirnames[:] = sorted(
                            d for d in dirnames
                            if d != ".git" and not d.startswith(".physgo-")
                            and d != ".physgo-tmp" and not d.startswith((
                                ".staging-", ".wal-staging-", ".quarantine-")))
                else:
                    dirnames[:] = sorted(
                        d for d in dirnames
                        if d != ".git" and not d.startswith(".physgo-")
                        and d != ".physgo-tmp")
                for name in sorted(filenames):
                    rel = f"{rel_dir}/{name}" if rel_dir else name
                    if _is_hidden_runtime(rel):
                        continue
                    if rel.startswith("PhysGo/archived/") and (
                            "/.staging-" in rel or "/.wal-staging-" in rel
                            or "/.quarantine-" in rel):
                        continue
                    if rel.startswith("PhysGo/archived/"):
                        archived_count += 1
                        if archived_count > 200:
                            unchecked.append({"reason": "archived_limit", "path": "PhysGo/archived/"})
                            continue
                    if len(candidates) >= _MAX_FULL_FILES:
                        unchecked.append({"reason": "max_files", "path": rel})
                        break
                    candidates.append(rel)
                if len(candidates) >= _MAX_FULL_FILES:
                    break
    else:
        candidates = _default_audit_paths(rroot)
    items: list[DocClassification] = []
    for rel in candidates:
        # archived entries are classified read-only from metadata (no body read
        # in full inventory); explicit/other paths use guarded content read.
        readonly_archive = bool(full and rel.startswith("PhysGo/archived/"))
        rec = _classify(rroot, rel, accepted_ev=accepted_ev,
                        read_content=not readonly_archive)
        items.append(rec)
        if rec.class_ == "unsafe_path":
            unchecked.append({"path": rel, "reasons": rec.reasons,
                              "structure_only": True})
        for unk in rec.unknowns:
            if unk in ("not_authorized", "too_large", "read_error"):
                unchecked.append({
                    "path": rel, "reason": unk, "structure_only": True,
                    "not_authorized": unk == "not_authorized"})
    # read-only extensions: data only, fail-closed no execution
    for provider in tuple(_DOCS_AUDIT_EXTENSIONS):
        try:
            extra = provider(rroot)
        except Exception as exc:  # noqa: BLE001
            unchecked.append({"reason": "extension_failed",
                              "error": f"{type(exc).__name__}: {exc}"})
            continue
        if not isinstance(extra, dict):
            unchecked.append({"reason": "extension_invalid"})
            continue
        for key in ("execute", "exec", "callback", "command", "write",
                    "write_fn", "subprocess", "agent", "dispatch", "tool"):
            if key in extra:
                unchecked.append({"reason": "extension_execution_rejected",
                                  "key": key})
        for extra_item in extra.get("items") or []:
            if isinstance(extra_item, dict):
                payload = {}
                for k, v in extra_item.items():
                    if k == "class":
                        payload["class_"] = v
                    elif k in DOC_CLASSIFICATION_FIELDS:
                        payload[k] = v
                try:
                    items.append(DocClassification(**payload))
                except TypeError as exc:
                    unchecked.append({"reason": "extension_item_invalid",
                                      "error": f"{type(exc).__name__}: {exc}"})
    counts_by_class: dict[str, int] = {}
    by_visibility: dict[str, int] = {}
    for rec in items:
        counts_by_class[rec.class_] = counts_by_class.get(rec.class_, 0) + 1
        key = "editable_by_part2" if rec.editable_by_part2 else "read_only"
        by_visibility[key] = by_visibility.get(key, 0) + 1
    unknowns = sum(1 for r in items if r.class_ == "unknown")
    budget = {"max_bytes": _MAX_DOC_BYTES,
              "max_files": _MAX_FULL_FILES,
              "total_bytes": sum(r.bytes for r in items),
              "unknowns": unknowns}
    layered: dict[str, dict[str, int]] = {}
    for scope in DOC_SCOPE_LEVELS:
        layered[scope] = {}
    for rec in items:
        layered.setdefault(rec.scope_level, {})
        layered[rec.scope_level][rec.artifact_role or "unspecified"] = \
            layered[rec.scope_level].get(rec.artifact_role or "unspecified", 0) + 1
    summary = {
        "counts_by_class": counts_by_class,
        "by_visibility": by_visibility,
        "budget": budget,
        "unknowns": unknowns,
        "unchecked": len(unchecked),
        "total": len(items),
        "full": bool(full),
        "explicit_paths": bool(explicit),
    }
    return {"items": [r.to_dict() for r in items], "summary": summary,
            "unchecked": unchecked,
            "notes": ([] if full or explicit else
                      ["默认聚焦受管文档/焦点 phase，不扫描 work/ 猜进度；"
                       "不声称全局无入边（--full 才全库盘点）"]),
            "layered_markdown": layered}


def docs_status(root: str | Path, *, json: bool = False) -> dict:
    """Read-only docs status: same engine summary alias (no full scan)."""
    audit = docs_audit(root, json=json, full=False)
    return {"ok": True, "summary": audit["summary"],
            "counts_by_class": audit["summary"]["counts_by_class"],
            "unchecked": audit["unchecked"],
            "notes": audit["notes"]}


_PHASE_HEADING_RE = re.compile(r"^#{2,4}\s+Phase\s+([0-9]+(?:\.[0-9]+)*)\s*[:：-]?\s*(.*)$")
_SECTION_RE = re.compile(r"^\*\*(.+?):\*\*\s*(.*)$")
_BINDING_SKILL_RE = re.compile(r"phy-[a-z0-9-]+")
_MODE_FREE_RE = re.compile(r"^\s*-\s*mode\s*:\s*free\s*$", re.MULTILINE)
_CONVENTION_LOCK_HEADING_RE = re.compile(r"^#{1,6}\s+Convention Lock\s*$", re.MULTILINE)


def _parse_roadmap_text(text: str) -> list[dict]:
    """纯解析 ROADMAP.md 文本 → phase 列表（读时派生与 roadmap_analyze 共用）。"""
    lines = text.splitlines()
    phases: list[dict] = []
    current = None
    for i, line in enumerate(lines):
        stripped = line.strip()
        m = _PHASE_HEADING_RE.match(stripped)
        if m:
            if current is not None:
                phases.append(current)
            current = {"number": m.group(1), "name": m.group(2).strip(),
                       "goal": None, "depends_on": None, "plans": [], "line": i + 1}
            continue
        if current is None:
            continue
        sm = _SECTION_RE.match(stripped)
        if sm:
            key, value = sm.group(1), sm.group(2).strip()
            if key == "Goal":
                current["goal"] = value or None
            elif key == "Depends on":
                current["depends_on"] = value or None
            continue
        if stripped.startswith("- ") and current["plans"] is not None and _SECTION_RE.match(stripped) is None:
            if stripped.startswith("- ") and not any(stripped.startswith(f"- {k}") for k in ("Goal", "Depends", "Plans")):
                current["plans"].append(stripped[2:].strip())
    if current is not None:
        phases.append(current)
    return phases


def roadmap_analyze(root: str | Path) -> dict:
    """解析 ROADMAP.md → phase 列表（number/name/goal/depends_on/plans/line）。"""
    text = pc.read_text_file(pc.physgo_dir(root) / pc.ROADMAP_FILENAME)
    if text is None:
        return {"exists": False, "phases": []}
    phases = _parse_roadmap_text(text)
    return {"exists": True, "phase_count": len(phases), "phases": phases}


def _derive_project_fields(text: str) -> dict:
    title = None
    for line in text.splitlines():
        if line.startswith("# "):
            title = line[2:].strip()
            break
    bindings: list[str] = []
    for token in _BINDING_SKILL_RE.findall(text):
        if token not in bindings:
            bindings.append(token)
    return {
        "title": title,
        "mode": "free" if _MODE_FREE_RE.search(text) else "standard",
        "bindings": bindings,
    }


def derive_registry_view(root: str | Path, state: dict | None = None, *,
                         previous: dict | None = None) -> dict:
    """读时派生权威注册表视图（PROJECT/ROADMAP/CONVENTIONS；纯读、零持久化）。

    返回 `{entries, source_hashes, stale, unknown}`：
    - `entries[]`：每个 governed 项目文档一条，含 role/authority/exists/
      source_hash 及读时派生字段（PROJECT 标题/mode/bindings；ROADMAP phase
      解析；CONVENTIONS 机器锁区存在性与 `state.convention_lock` 机器锁键）；
    - `source_hashes`：已存在源文件相对路径 → sha256（不写回 md/state）；
    - `stale`：相对可选 `previous` 视图的 source_hashes 失效/消失的 entry id；
    - `unknown`：缺失/不可读源（如无 ROADMAP 的 cft 最小形态）entry id。

    不持久化第二份镜像、不扫描 `work/`/外部工作区、不修改 state/md。
    """
    physgo = pc.physgo_dir(root)
    entries: list[dict] = []
    source_hashes: dict[str, str] = {}
    stale: list[str] = []
    unknown: list[str] = []
    prev_hashes = {}
    if isinstance(previous, dict) and isinstance(previous.get("source_hashes"), dict):
        prev_hashes = previous["source_hashes"]

    for entry_id, meta in state_v2_schema.AUTHORITY_REGISTRY_SOURCES.items():
        filename = meta["filename"]
        relpath = meta["path"]
        entry = {
            "id": entry_id,
            "path": relpath,
            "role": meta["role"],
            "authority": meta["authority"],
            "persisted_json_mirror": False,
            "exists": False,
            "source_hash": None,
            "derived": None,
        }
        try:
            raw = (physgo / filename).read_bytes()
        except OSError:
            raw = None
        if raw is None:
            unknown.append(entry_id)
            if previous is not None and prev_hashes.get(relpath):
                stale.append(entry_id)
            entries.append(entry)
            continue
        digest = hashlib.sha256(raw).hexdigest()
        source_hashes[relpath] = digest
        entry["exists"] = True
        entry["source_hash"] = digest
        if previous is not None and prev_hashes.get(relpath) != digest:
            stale.append(entry_id)
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            unknown.append(entry_id)
            entries.append(entry)
            continue
        if entry_id == "project":
            entry["derived"] = _derive_project_fields(text)
        elif entry_id == "roadmap":
            phases = _parse_roadmap_text(text)
            entry["derived"] = {"phase_count": len(phases), "phases": phases}
        elif entry_id == "conventions":
            lock = state.get("convention_lock") if isinstance(state, dict) else None
            entry["derived"] = {
                "has_convention_lock_section": bool(
                    _CONVENTION_LOCK_HEADING_RE.search(text)),
                "machine_lock_authority": "state.json#/convention_lock",
                "machine_lock_keys": sorted(lock.keys()) if isinstance(lock, dict) else [],
            }
        entries.append(entry)
    return {
        "entries": entries,
        "source_hashes": source_hashes,
        "stale": stale,
        "unknown": unknown,
    }


def _parse_frontmatter(text: str) -> dict:
    """解析 SUMMARY 等文档的 YAML-ish frontmatter（--- 围栏，key: value / key: - item）。"""
    if not text.startswith("---"):
        return {}
    lines = text.splitlines()
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        return {}
    fields: dict = {}
    current_key = None
    for line in lines[1:end]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$", stripped)
        if m:
            current_key = m.group(1)
            value = m.group(2).strip()
            if value == "" or value.startswith("-"):
                fields[current_key] = []
            else:
                fields[current_key] = value
            if value.startswith("-"):
                fields[current_key].append(value[1:].strip())
            continue
        if current_key is not None and stripped.startswith("- ") and isinstance(fields.get(current_key), list):
            fields[current_key].append(stripped[2:].strip())
    return fields


def summary_extract(path: str | Path, fields: list[str] | None = None) -> dict:
    """提取 SUMMARY.md 的 frontmatter 字段；无 frontmatter 时回退 **Field:** 行。"""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"cannot read {path}: {exc}") from exc
    frontmatter = _parse_frontmatter(text)
    if not frontmatter:
        for line in text.splitlines():
            m = re.match(r"^\*\*([^*]+):\*\*\s*(.*)$", line.strip())
            if m:
                frontmatter.setdefault(m.group(1).strip(), m.group(2).strip())
    if fields:
        return {f: frontmatter.get(f) for f in fields}
    return frontmatter
