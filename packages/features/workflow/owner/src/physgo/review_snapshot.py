"""review_snapshot — canonical JSON/hash vectors and review snapshot schema (v1.1.0 Part 1).

P1-C00 freezes the canonical JSON encoding, hash vectors and schema constants.
P1-C06 builds the full snapshot creation/loading/coverage implementation on top
of these helpers.  Canonical JSON rule (frozen across snapshot/record/finalize/
loader/tests):

    json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

encoded as UTF-8 with no trailing newline.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
COVERAGE_POLICY_VERSION = "v1"
SNAPSHOT_DIR_NAME = ".physgo-review-snapshots"
SNAPSHOT_ID_PREFIX = "rs-"
SNAPSHOT_SCHEMA = "physgo-review-snapshot-v1"

MAX_EVIDENCE_FILE_BYTES = 16 * 1024 * 1024
MAX_EVIDENCE_TOTAL_BYTES = 64 * 1024 * 1024

MANIFEST_REQUIRED_FIELDS = (
    "schema_version",
    "snapshot_id",
    "phase",
    "plan",
    "canonical_members",
    "included_members",
    "optional_presence",
    "files",
    "frozen_files",
    "plan_section_hash",
    "assessment_projection_hash",
    "content_review_inputs_hash",
    "evidence_versions",
    "evidence_manifest",
    "close_text_sha256",
    "created_at",
    "coverage_policy_version",
    "snapshot_sha256",
)

CLOSE_PAYLOAD_FIELDS = (
    "hash",
    "scope",
    "snapshot_id",
    "snapshot_sha256",
    "assessment_projection_hash",
    "coverage_policy_version",
    "close_text_sha256",
)

SNAPSHOT_ID_INPUT_KEYS = (
    "phase",
    "plan",
    "canonical_members",
    "included_members",
    "file_hashes",
    "close_text_sha256",
    "assessment_projection_hash",
    "content_review_inputs_hash",
    "evidence_manifest",
    "coverage_policy_version",
)


def canonical_json(obj: Any) -> str:
    """Canonical JSON text: sorted keys, compact separators, raw UTF-8."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False)


def canonical_bytes(obj: Any) -> bytes:
    return canonical_json(obj).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def canonical_sha256(obj: Any) -> str:
    return sha256_bytes(canonical_bytes(obj))


def close_text_sha256(summary_title: str, summary_md: str, entry: str) -> dict:
    """Frozen close-text hash shape ``{summary_title, summary_md, entry, combined}``."""
    combined = canonical_sha256({
        "summary_title": summary_title,
        "summary_md": summary_md,
        "entry": entry,
    })
    return {
        "summary_title": sha256_text(summary_title),
        "summary_md": sha256_text(summary_md),
        "entry": sha256_text(entry),
        "combined": combined,
    }


def snapshot_sha256(manifest: dict) -> str:
    """SHA-256 over canonical JSON of all manifest fields except itself."""
    body = {k: v for k, v in manifest.items() if k != "snapshot_sha256"}
    return canonical_sha256(body)


def compute_snapshot_id(fields: dict) -> str:
    """Deterministic snapshot id: ``rs-`` + 16 hex of canonical content hash.

    Excludes ``created_at`` and mutable state; uses only the frozen
    ``SNAPSHOT_ID_INPUT_KEYS`` content projection.
    """
    projection = {key: fields.get(key) for key in SNAPSHOT_ID_INPUT_KEYS}
    return SNAPSHOT_ID_PREFIX + canonical_sha256(projection)[:16]


def snapshot_id_from_manifest(manifest: dict) -> str:
    """Derive the content-addressed snapshot id from a manifest dict."""
    fields = {
        "phase": manifest.get("phase"),
        "plan": manifest.get("plan"),
        "canonical_members": manifest.get("canonical_members"),
        "included_members": manifest.get("included_members"),
        "file_hashes": [
            {"relpath": f.get("relpath"), "sha256": f.get("sha256"),
             "bytes": f.get("bytes")}
            for f in (manifest.get("files") or [])
            if isinstance(f, dict)
        ],
        "close_text_sha256": manifest.get("close_text_sha256"),
        "assessment_projection_hash": manifest.get("assessment_projection_hash"),
        "content_review_inputs_hash": manifest.get("content_review_inputs_hash"),
        "evidence_manifest": manifest.get("evidence_manifest"),
        "coverage_policy_version": manifest.get("coverage_policy_version"),
    }
    return compute_snapshot_id(fields)


# ─── P1-C06：snapshot / canonical scope / coverage ─────────────────────────

class ReviewSnapshotError(RuntimeError):
    """Fail-closed snapshot/coverage error carrying canonical ``error_code``."""

    def __init__(self, error_code: str, message: str = "",
                 **details) -> None:
        super().__init__(message or error_code)
        self.error_code = error_code
        self.details = dict(details)

    def to_dict(self) -> dict:
        return {"error_code": self.error_code, "error": str(self), **self.details}


_CANONICAL_ALWAYS = (
    "PhysGo/PROJECT.md", "PhysGo/state.json", "PhysGo/STATE.md",
    "PhysGo/CONTEXT.md",
)
_CANONICAL_OPTIONAL = (
    "PhysGo/OVERLEAF.md", "PhysGo/SERVERS.md",
)
_SELF_REF_RE = re.compile(
    r"(^|/)\.physgo-status\.json$|(^|/)\.physgo-|(^|/)\.physgo\.lock$")
_SNAPSHOT_SAFE_MAX_FILE = MAX_EVIDENCE_FILE_BYTES
_SNAPSHOT_SAFE_MAX_TOTAL = MAX_EVIDENCE_TOTAL_BYTES


def _rel_safe_file(root: Path, relpath: str) -> Path:
    if not isinstance(relpath, str) or not relpath or relpath.strip() != relpath:
        raise ReviewSnapshotError("unsafe_path", f"unsafe relpath: {relpath!r}")
    if relpath.startswith(("/", "\\", "~")) or "\\" in relpath \
            or "\x00" in relpath or relpath.startswith("//"):
        raise ReviewSnapshotError("unsafe_path", f"unsafe relpath: {relpath!r}")
    if any(p in ("", ".", "..") for p in relpath.split("/")):
        raise ReviewSnapshotError("unsafe_path", f"unsafe relpath: {relpath!r}")
    cur = root
    for part in relpath.split("/"):
        cur = cur / part
        if cur.is_symlink():
            raise ReviewSnapshotError(
                "scope_symlink_forbidden",
                f"symlink path component forbidden: {relpath}")
    try:
        cur.resolve(strict=False).relative_to(root.resolve())
    except (OSError, ValueError):
        raise ReviewSnapshotError("unsafe_path",
                                  f"path escapes project root: {relpath}") from None
    return cur


def canonical_review_scope(root: str | Path, phase: str, plan: str) -> list[str]:
    """Canonical close-level review scope (D46/C2; INV-02/03/22)."""
    from . import plan_id
    from . import project_context as pc

    rroot = Path(root).resolve()
    try:
        plan_key = plan_id.canonical(plan)
    except ValueError as exc:
        raise ReviewSnapshotError("content_review_scope_missing",
                                  f"invalid plan: {plan}") from exc
    del plan_key
    try:
        info = pc.find_phase(rroot, phase)
    except ValueError as exc:
        raise ReviewSnapshotError("content_review_scope_missing",
                                  str(exc)) from exc
    if info is None:
        raise ReviewSnapshotError("content_review_scope_missing",
                                  f"phase {phase!r} not found")
    out: list[str] = []
    required = list(_CANONICAL_ALWAYS)
    if pc.project_mode(rroot) == "standard":
        required.append("PhysGo/ROADMAP.md")
    for rel in required:
        if _SELF_REF_RE.search(rel) or ".physgo-status.json" in rel:
            raise ReviewSnapshotError("scope_self_reference", rel)
        p = _rel_safe_file(rroot, rel)
        if not p.is_file():
            raise ReviewSnapshotError("content_review_scope_missing",
                                      f"missing required scope file: {rel}")
        out.append(rel)
    phase_dir = info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    plan_candidates = (f"{phase_dir}/{padded}-PLAN.md", f"{phase_dir}/PLAN.md")
    plan_rel = next((rel for rel in plan_candidates
                     if (rroot / rel).is_file()), None)
    if plan_rel is None:
        raise ReviewSnapshotError("content_review_scope_missing",
                                  f"missing PLAN file for phase {phase}")
    _rel_safe_file(rroot, plan_rel)
    out.append(plan_rel)
    optional = list(_CANONICAL_OPTIONAL) + [
        f"{phase_dir}/{padded}-CONTEXT.md",
        f"{phase_dir}/{padded}{pc.SUMMARY_SUFFIX}",
        f"{phase_dir}/{padded}-DISCUSSION.md",
    ]
    for rel in optional:
        if _SELF_REF_RE.search(rel):
            raise ReviewSnapshotError("scope_self_reference", rel)
        p = _rel_safe_file(rroot, rel)
        if p.is_file():
            out.append(rel)
    for rel in out:
        if ".physgo-status.json" in rel or _SELF_REF_RE.search(rel):
            raise ReviewSnapshotError("scope_self_reference", rel)
    return sorted(set(out))


def _snapshot_root(root: str | Path) -> Path:
    return Path(root) / "PhysGo" / SNAPSHOT_DIR_NAME


def _snapshot_dir(root: str | Path, snapshot_id: str) -> Path:
    if not isinstance(snapshot_id, str) or not re.fullmatch(
            r"rs-[0-9a-f]{16}", snapshot_id):
        raise ReviewSnapshotError("review_snapshot_stale",
                                  f"invalid snapshot_id: {snapshot_id!r}")
    return _snapshot_root(root) / snapshot_id


def _load_status_doc(sdir: Path) -> str:
    p = sdir / "status.json"
    try:
        if not p.is_file() or p.is_symlink():
            return "active"
        doc = json.loads(p.read_text(encoding="utf-8"))
        st = doc.get("status") if isinstance(doc, dict) else None
        return st if isinstance(st, str) else "active"
    except (OSError, ValueError):
        return "active"


def _set_snapshot_status(sdir: Path, status: str) -> None:
    try:
        if sdir.is_dir() and not sdir.is_symlink():
            (sdir / "status.json").write_text(
                canonical_json({"status": status}) + "\n", encoding="utf-8")
    except OSError:
        pass


def _assessment_projection_hash(assessment) -> str:
    def _strip(obj):
        if isinstance(obj, dict):
            return {k: _strip(v) for k, v in obj.items()
                    if k not in ("updated_at", "recorded_at", "reviewed_at",
                                 "created_at", "committed_at", "stale")}
        if isinstance(obj, list):
            return [_strip(x) for x in obj]
        return obj
    if not isinstance(assessment, dict):
        return canonical_sha256({})
    proj = {}
    for key in ("status", "source", "evidence", "criteria", "provisional",
                "reviewed_by", "evidence_versions"):
        if key in assessment:
            proj[key] = _strip(assessment[key])
    return canonical_sha256(proj)


def _prepare_file_record(root: Path, relpath: str, *,
                         total: list[int]) -> dict:
    p = _rel_safe_file(root, relpath)
    if p.is_symlink():
        raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                  f"symlink rejected: {relpath}")
    if not p.is_file():
        raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                  f"not a regular file: {relpath}")
    try:
        st = p.lstat()
        if not os.path.isfile(p) or p.is_symlink():
            raise ReviewSnapshotError("snapshot_evidence_unsafe", relpath)
        if (st.st_mode & 0o444) == 0:
            raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                      f"not authorized (no read permission): {relpath}")
        if st.st_size > _SNAPSHOT_SAFE_MAX_FILE:
            raise ReviewSnapshotError("snapshot_evidence_too_large",
                                      f"file exceeds 16MiB (unread): {relpath}")
        if not os.access(p, os.R_OK):
            raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                      f"not authorized (unreadable): {relpath}")
        data = p.read_bytes()
    except OSError as exc:
        raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                  f"unreadable: {relpath}: {type(exc).__name__}") from exc
    if len(data) > _SNAPSHOT_SAFE_MAX_FILE:
        raise ReviewSnapshotError("snapshot_evidence_too_large",
                                  f"file exceeds 16MiB: {relpath}")
    total[0] += len(data)
    if total[0] > _SNAPSHOT_SAFE_MAX_TOTAL:
        raise ReviewSnapshotError("snapshot_evidence_too_large",
                                  "snapshot exceeds 64MiB")
    return {"relpath": relpath, "bytes": len(data),
            "sha256": sha256_bytes(data),
            "kind": "file", "mode": st.st_mode & 0o777}


def _freeze_evidence(root: Path, staging: Path, assessment: dict,
                     total: list[int]) -> dict:
    from . import evidence as ev

    entries: list[tuple[str, str]] = []
    if isinstance(assessment, dict):
        for e in assessment.get("evidence") or []:
            if isinstance(e, str) and e:
                entries.append(("evidence", e))
        for c in assessment.get("criteria") or []:
            if isinstance(c, dict):
                for e in c.get("evidence") or []:
                    if isinstance(e, str) and e:
                        entries.append((str(c.get("criterion_id") or ""), e))
    manifest_entries: list[dict] = []
    seen: set[str] = set()
    for idx, (scope_key, locator) in enumerate(entries):
        cls = ev.classify(locator, root)
        kind = cls.get("kind")
        item: dict = {"index": idx, "scope": scope_key, "locator": locator,
                      "kind": kind, "frozen": None}
        if locator in seen:
            item["duplicate_of"] = next(
                (m["index"] for m in manifest_entries
                 if m.get("locator") == locator), None)
            manifest_entries.append(item)
            continue
        seen.add(locator)
        if kind in ("file", "dir") and cls.get("path"):
            # External evidence paths are frozen under the same safety/size/
            # symmetry rules (design: no blanket rejection; never copy a whole
            # untrusted tree without member/size limits).
            src = Path(cls["path"])
            if src.is_symlink():
                raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                          f"evidence symlink: {locator}")
            files: list[Path] = []
            if kind == "file":
                files = [src]
            else:
                for dirpath, dirnames, filenames in os.walk(src, followlinks=False):
                    for dname in list(dirnames):
                        dp = Path(dirpath) / dname
                        if dp.is_symlink():
                            raise ReviewSnapshotError(
                                "snapshot_evidence_unsafe",
                                f"evidence dir contains symlink: {locator}")
                    dirnames[:] = sorted(
                        d for d in dirnames
                        if d != ".git" and not d.startswith(".physgo-")
                        and d != ".physgo-tmp")
                    d = Path(dirpath)
                    for name in sorted(filenames):
                        files.append(d / name)
            for f in files:
                if f.is_symlink() or not f.is_file():
                    raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                              f"unsafe evidence member: {f}")
                try:
                    fst = f.lstat()
                    if (fst.st_mode & 0o444) == 0:
                        raise ReviewSnapshotError(
                            "snapshot_evidence_unsafe",
                            f"evidence not authorized (no read permission): {locator}")
                    if fst.st_size > _SNAPSHOT_SAFE_MAX_FILE:
                        raise ReviewSnapshotError(
                            "snapshot_evidence_too_large",
                            f"evidence member exceeds 16MiB (unread): {f.name}")
                    if not os.access(f, os.R_OK):
                        raise ReviewSnapshotError(
                            "snapshot_evidence_unsafe",
                            f"evidence not authorized (unreadable): {locator}")
                    data = f.read_bytes()
                except OSError as exc:
                    raise ReviewSnapshotError(
                        "snapshot_evidence_unsafe",
                        f"evidence unreadable: {type(exc).__name__}") from exc
                if len(data) > _SNAPSHOT_SAFE_MAX_FILE:
                    raise ReviewSnapshotError("snapshot_evidence_too_large",
                                              f"evidence too large: {f.name}")
                total[0] += len(data)
                if total[0] > _SNAPSHOT_SAFE_MAX_TOTAL:
                    raise ReviewSnapshotError("snapshot_evidence_too_large",
                                              "snapshot exceeds 64MiB")
                digest = sha256_bytes(data)
                if kind == "dir":
                    rel = f.name
                    try:
                        rel = f.resolve().relative_to(src.resolve()).as_posix()
                    except ValueError:
                        pass
                else:
                    rel = f.name
                safe = re.sub(r"[^A-Za-z0-9._-]", "_", rel.replace("/", "__"))
                fdir = staging / "frozen" / "evidence" / f"{idx}-{digest[:12]}"
                fdir.mkdir(parents=True, exist_ok=True)
                dest = fdir / safe
                dest.write_bytes(data)
                item.setdefault("files", []).append({
                    "member": rel, "frozen_path":
                    f"frozen/evidence/{idx}-{digest[:12]}/{safe}",
                    "sha256": digest, "bytes": len(data)})
            item["frozen"] = True
        manifest_entries.append(item)
    return {"entries": manifest_entries,
            "schema": "physgo-review-evidence-manifest-v1"}


def create_review_snapshot(root, *, phase, plan, payload: dict,
                           include: list[str] | None = None,
                           cwd=None) -> dict:
    """Locked wrapper: snapshot writes require project lock + WAL barrier."""
    from . import tx_lock
    from . import wal_guard
    rroot = Path(root).resolve()
    with tx_lock.project_lock(rroot):
        try:
            wal_guard.assert_no_pending_wal(rroot)
        except wal_guard.WalPendingError as exc:
            raise ReviewSnapshotError(exc.error_code, str(exc),
                                      kind=exc.kind,
                                      wal_paths=exc.wal_paths,
                                      corrupt=exc.corrupt) from None
        return _create_review_snapshot_locked(
            rroot, phase=phase, plan=plan, payload=payload,
            include=include, cwd=cwd)


def _create_review_snapshot_locked(root, *, phase, plan, payload: dict,
                                   include: list[str] | None = None,
                                   cwd=None) -> dict:
    """Create (or idempotently reuse) a deterministic frozen review snapshot."""
    from . import evidence as ev
    from . import plan_id
    from . import status_ops

    del cwd
    rroot = Path(root).resolve()
    try:
        plan_key = plan_id.canonical(plan)
    except ValueError as exc:
        raise ReviewSnapshotError("content_review_scope_missing",
                                  str(exc)) from exc
    if not isinstance(payload, dict):
        raise ReviewSnapshotError("review_payload_mismatch",
                                  "payload must be a dict")
    summary_title = payload.get("summary_title", "")
    summary_md = payload.get("summary_md", "")
    entry = payload.get("entry", "")
    if not isinstance(summary_title, str) or not isinstance(summary_md, str) \
            or not isinstance(entry, str):
        raise ReviewSnapshotError("review_payload_mismatch",
                                  "payload fields must be strings")
    canonical_members = canonical_review_scope(rroot, phase, plan_key)
    included_members = []
    if include is not None:
        if not isinstance(include, list):
            raise ReviewSnapshotError("snapshot_evidence_unsafe",
                                      "include must be a list")
        for rel in include:
            if not isinstance(rel, str):
                raise ReviewSnapshotError("snapshot_evidence_unsafe", "include")
            if rel in canonical_members:
                continue
            if ".physgo-status.json" in rel or _SELF_REF_RE.search(rel):
                raise ReviewSnapshotError("scope_self_reference", rel)
            _rel_safe_file(rroot, rel)
            included_members.append(rel)
    included_members = sorted(set(included_members))
    total = [0]
    files: list[dict] = []
    for rel in canonical_members + included_members:
        files.append(_prepare_file_record(rroot, rel, total=total))
    plan_section_hash = status_ops.plan_section_hash(rroot, phase, plan_key) or ""
    try:
        status = status_ops.read_phase_status(rroot, phase)
    except Exception:
        status = {}
    entry_obj = (status.get("plans") or {}).get(plan_key) if isinstance(status, dict) else {}
    assessment = entry_obj.get("assessment") if isinstance(entry_obj, dict) else None
    assessment_hash = _assessment_projection_hash(assessment)
    inputs_hash = status_ops.content_review_inputs_hash(rroot, phase, plan_key)
    close_hashes = close_text_sha256(summary_title, summary_md, entry)
    # evidence manifest/freeze in staging (created before snapshot id? manifest
    # entries do not include timestamps so deterministic enough).
    staging = rroot / "PhysGo" / ".physgo-tmp" / f"snapshot-staging-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, mode=0o700, exist_ok=True)
    try:
        evidence_manifest = _freeze_evidence(rroot, staging, assessment, total)
        file_hashes = [{"relpath": f["relpath"], "sha256": f["sha256"],
                        "bytes": f["bytes"]} for f in files]
        sid_fields = {
            "phase": status_ops.pc.phase_normalize(phase),
            "plan": plan_key,
            "canonical_members": canonical_members,
            "included_members": included_members,
            "file_hashes": file_hashes,
            "close_text_sha256": close_hashes,
            "assessment_projection_hash": assessment_hash,
            "content_review_inputs_hash": inputs_hash,
            "evidence_manifest": evidence_manifest,
            "coverage_policy_version": COVERAGE_POLICY_VERSION,
        }
        snapshot_id = compute_snapshot_id(sid_fields)
        sdir = _snapshot_dir(rroot, snapshot_id)
        if sdir.is_dir() and not sdir.is_symlink() \
                and (sdir / "manifest.json").is_file():
            loaded = load_review_snapshot(rroot, snapshot_id)
            return {**loaded, "created": False, "reused": True,
                    "snapshot_dir": str(sdir)}
        # mark previous same phase/plan active snapshots superseded
        sroot = _snapshot_root(rroot)
        if sroot.is_dir() and not sroot.is_symlink():
            for old in sorted(sroot.iterdir()):
                if old.is_symlink() or not old.is_dir() or old == sdir:
                    continue
                try:
                    old_manifest = json.loads(
                        (old / "manifest.json").read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if isinstance(old_manifest, dict) \
                        and old_manifest.get("phase") == sid_fields["phase"] \
                        and old_manifest.get("plan") == plan_key \
                        and _load_status_doc(old) in ("active", "consumed"):
                    _set_snapshot_status(old, "superseded")
        manifest = {
            "schema_version": SCHEMA_VERSION,
            "snapshot_id": snapshot_id,
            "phase": sid_fields["phase"],
            "plan": plan_key,
            "canonical_members": canonical_members,
            "included_members": included_members,
            "optional_presence": {
                rel: (rroot / rel).is_file()
                for rel in list(_CANONICAL_OPTIONAL) + [
                    f"{status_ops.pc.find_phase(rroot, phase)['phase_dir']}/"
                    f"{status_ops.pc.find_phase(rroot, phase)['padded_phase']}-DISCUSSION.md"]
            },
            "files": files,
            "frozen_files": sorted(f["relpath"] for f in files),
            "plan_section_hash": plan_section_hash,
            "assessment_projection_hash": assessment_hash,
            "content_review_inputs_hash": inputs_hash,
            "evidence_versions": (ev.version_index(assessment)
                                  if isinstance(assessment, dict) else {}),
            "evidence_manifest": evidence_manifest,
            "close_text_sha256": close_hashes,
            "created_at": __import__("datetime").datetime.now().astimezone().isoformat(
                timespec="seconds"),
            "coverage_policy_version": COVERAGE_POLICY_VERSION,
        }
        manifest["snapshot_sha256"] = snapshot_sha256(manifest)
        frozen_dir = staging / "frozen" / "scope"
        frozen_dir.mkdir(parents=True, exist_ok=True)
        for rec in files:
            dest = staging / "frozen" / "scope" / rec["relpath"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(rroot / rec["relpath"], dest)
        (staging / "manifest.json").write_text(
            canonical_json(manifest) + "\n", encoding="utf-8")
        (staging / "status.json").write_text(
            canonical_json({"status": "active"}) + "\n", encoding="utf-8")
        sdir.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(staging, 0o700)
        os.replace(staging, sdir)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return {**manifest, "status": "active", "created": True, "reused": False,
            "snapshot_dir": str(sdir)}


def load_review_snapshot(root, snapshot_id: str) -> dict:
    """Load and verify snapshot manifest integrity (immutable manifest)."""
    rroot = Path(root).resolve()
    sdir = _snapshot_dir(rroot, snapshot_id)
    if sdir.is_symlink() or not sdir.is_dir():
        raise ReviewSnapshotError("content_review_coverage_required",
                                  f"snapshot not found: {snapshot_id}")
    mp = sdir / "manifest.json"
    if mp.is_symlink() or not mp.is_file():
        raise ReviewSnapshotError("content_review_coverage_required",
                                  f"snapshot manifest missing: {snapshot_id}")
    try:
        manifest = json.loads(mp.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ReviewSnapshotError("content_review_coverage_required",
                                  f"snapshot manifest corrupt: {exc}") from exc
    if not isinstance(manifest, dict) or manifest.get("snapshot_id") != snapshot_id:
        raise ReviewSnapshotError("content_review_coverage_required",
                                  "snapshot manifest id mismatch")
    stored = manifest.get("snapshot_sha256")
    if not isinstance(stored, str) or stored != snapshot_sha256(manifest):
        raise ReviewSnapshotError("content_review_coverage_required",
                                  "snapshot manifest hash mismatch")
    for key in MANIFEST_REQUIRED_FIELDS:
        if key not in manifest:
            raise ReviewSnapshotError("content_review_coverage_required",
                                      f"snapshot manifest missing {key}")
    out = dict(manifest)
    out["status"] = _load_status_doc(sdir)
    out["snapshot_dir"] = str(sdir)
    return out


def mark_snapshot_status(root, snapshot_id: str, status: str) -> bool:
    """Advance snapshot lifecycle status (idempotent; never downgrades)."""
    order = {"active": 0, "superseded": 1, "consumed": 2}
    try:
        sdir = _snapshot_dir(Path(root).resolve(), snapshot_id)
        if not sdir.is_dir() or sdir.is_symlink():
            return False
        current = _load_status_doc(sdir)
        if order.get(status, 0) < order.get(current, 0) and status != "consumed":
            return False
        _set_snapshot_status(sdir, status)
        return True
    except ReviewSnapshotError:
        return False


def validate_review_coverage(root, phase, plan, snapshot_id: str,
                             canonical_current: list[str] | None = None) -> dict:
    """Validate snapshot still matches current canonical scope (dual-end gate)."""
    from . import plan_id
    from . import project_context as pc

    rroot = Path(root).resolve()
    try:
        manifest = load_review_snapshot(rroot, snapshot_id)
    except ReviewSnapshotError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": str(exc), "snapshot_id": snapshot_id}
    try:
        plan_key = plan_id.canonical(plan)
    except ValueError as exc:
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": str(exc), "snapshot_id": snapshot_id}
    if manifest.get("phase") != pc.phase_normalize(phase) \
            or manifest.get("plan") != plan_key:
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": "snapshot phase/plan mismatch", "snapshot_id": snapshot_id}
    try:
        current = (list(canonical_current) if canonical_current is not None
                   else canonical_review_scope(rroot, phase, plan_key))
    except ReviewSnapshotError as exc:
        return {"ok": False, "error_code": exc.error_code,
                "error": str(exc), "snapshot_id": snapshot_id}
    if current != manifest.get("canonical_members"):
        src = (None if canonical_current is None
               else "explicit canonical_current")
        del src
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": "canonical review scope changed since snapshot",
                "snapshot_id": snapshot_id,
                "snapshot_canonical_members": manifest.get("canonical_members"),
                "current_canonical_members": current}
    # current assessment projection/inputs must match snapshot (else stale)
    from . import status_ops
    try:
        status = status_ops.read_phase_status(rroot, phase)
        entry = (status.get("plans") or {}).get(plan_key) or {}
        assessment = entry.get("assessment")
    except Exception:
        assessment = None
    ahash = _assessment_projection_hash(assessment)
    if ahash != manifest.get("assessment_projection_hash"):
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": "assessment projection changed since snapshot",
                "snapshot_id": snapshot_id}
    try:
        current_inputs = status_ops.content_review_inputs_hash(
            rroot, phase, plan_key)
    except Exception as exc:
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": f"content review inputs unreadable: {exc}",
                "snapshot_id": snapshot_id}
    if current_inputs != manifest.get("content_review_inputs_hash"):
        return {"ok": False, "error_code": "review_snapshot_stale",
                "error": "content_review_inputs_hash changed since snapshot",
                "snapshot_id": snapshot_id,
                "snapshot_inputs_hash": manifest.get("content_review_inputs_hash"),
                "current_inputs_hash": current_inputs}
    return {"ok": True, "snapshot_id": snapshot_id,
            "snapshot_sha256": manifest["snapshot_sha256"],
            "canonical_members": list(manifest["canonical_members"]),
            "assessment_projection_hash": manifest["assessment_projection_hash"],
            "content_review_inputs_hash": manifest["content_review_inputs_hash"],
            "close_text_sha256": manifest["close_text_sha256"],
            "coverage_policy_version": manifest["coverage_policy_version"],
            "status": manifest.get("status", "active")}
