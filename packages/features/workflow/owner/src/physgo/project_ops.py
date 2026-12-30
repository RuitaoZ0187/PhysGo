"""项目骨架生成（P5-2，new-project 自研本地版）。

`physgo project init` 生成 PhysGo/ 骨架（state.json / STATE.md / PROJECT.md /
CONVENTIONS.md / phases 等目录），替代官方 new-project staged 初始化。
引导收集（对话）与 contract 校验由 skill 正文编排（contract validate +
state set-project-contract + phase add 组合）。

v1.0.0 C2：骨架落位后默认在项目根建本地 git（已有 `.git` 或祖先工作树内则
跳过、不嵌套，但仍写项目级 `.gitignore` 托管块；`--no-git` 退出）。git 不可用
或 init 失败时回滚本次新建的 PhysGo/ 与 `.git`/`.gitignore`。
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from . import atomic_io
from . import project_context as pc
from . import tx_lock

STATE_JSON_TEMPLATE = {
    # 0.9.8（§4.1）：停建无消费者字段——project_md_updated/core_research_question/
    # current_focus/resolved_questions/performance_metrics/approximations/
    # propagated_uncertainties/blockers/paused_at/active_calculations/
    # handoff.last_result_id·recorded_by/bounded_segment/continuation.machine/
    # contract_alignment/progress_percent/current_phase_name/total_phases/
    # total_plans_in_phase 全部不再生成（loader 派生四个同名输出；
    # 旧项目非空值经 content-review 迁移 + 用户确认）
    "project_reference": {},
    "project_contract": {},
    "position": {"current_phase": None, "current_plan": None, "status": "Paused",
                 "last_activity": None, "last_activity_desc": None},
    "intermediate_results": [],
    "open_questions": [],
    "decisions": [],
    "convention_lock": {k: None for k in (
        "metric_signature", "fourier_convention", "natural_units", "gauge_choice",
        "regularization_scheme", "renormalization_scheme", "coordinate_system",
        "spin_basis", "state_normalization", "coupling_convention", "index_positioning",
        "time_ordering", "commutation_convention", "levi_civita_sign",
        "generator_normalization", "covariant_derivative_sign", "gamma_matrix_convention",
        "creation_annihilation_order")} | {"custom_conventions": {}},
    "pending_todos": [],
    "continuation": {"schema_version": 1,
                     "handoff": {"resume_file": None, "stopped_at": None,
                                 "recorded_at": None}},
    "_version": 1,
    # v1.1.0 Part7 S1.2（D7-P20）：新建项目模板默认 v2 additive schema；
    # 旧项目缺省字段按 1 legacy 只读兼容，不自动升版本。
    "state_schema_version": 2,
}

STATE_MD_TEMPLATE = """# Research State

## Current Position

**Current Phase:** none
**Current Phase Name:** none
**Total Phases:** none
**Current Plan:** none
**Total Plans in Phase:** none
**Status:** Paused
**Last Activity:** none
**Last Activity Description:** none

## Intermediate Results

None yet.

## Decisions

None yet.

## Open Questions

None yet.

## Pending Todos

None yet.
"""

CONVENTIONS_MD_TEMPLATE = """# Conventions

## Convention Lock

No conventions locked yet.
"""

CONTEXT_MD_TEMPLATE = """# 项目工作上下文（CONTEXT）

## 总览
（新项目，尚无工作记录）
"""

# C2 托管 .gitignore 块（server-gate-interface §8.2：server-actions/ 整目录忽略、
# SERVER-ACTION.md 不忽略）。首两行逐字对齐 §8.2 模板；块标记用于幂等追加。
GITIGNORE_BLOCK_START = "# >>> physgo"
GITIGNORE_BLOCK_END = "# <<< physgo"
# v1.1.0 Part 1 A3（C08）冻结隐藏运行态清单：现有条目 + 全部 .physgo-* 运行态/
# WAL/staging/quarantine/marker（canonical §2.2 规则 6；不创建/不认 .physgo-ops）。
GITIGNORE_BLOCK_BODY = (
    "# PhysGo server-action evidence (local-only: commands/manifests/logs)",
    "PhysGo/server-actions/",
    "PhysGo/state.json.bak",
    "PhysGo/state.json.lock",
    "PhysGo/.physgo.lock",
    "PhysGo/.physgo-review-snapshots/",
    "PhysGo/.physgo-briefs/",
    "PhysGo/.physgo-tmp/",
    "PhysGo/.physgo-close-wal-*.json",
    "PhysGo/.physgo-renumber-*.json",
    "PhysGo/.physgo-purge-pending-*.json",
    "PhysGo/.physgo-archive-wal-*.json",
    "PhysGo/.physgo-init.lock",
    "PhysGo/.physgo-staging-*",
    "PhysGo/archived/.staging-*/",
    "PhysGo/archived/.wal-staging-*/",
    "PhysGo/archived/.quarantine-*/",
    "PhysGo/archived/.physgo-archive-head.json",
    "PhysGo/phases/*/work/",
    "__pycache__/",
    ".DS_Store",
    "*.aux",
    "*.log",
    "*.out",
    "*.toc",
    "*.fls",
    "*.fdb_latexmk",
    "*.synctex.gz",
    "*.blg",
    ".physgo-staging-*",
    ".physgo-init.lock",
)
GITIGNORE_BLOCK = "\n".join(
    (GITIGNORE_BLOCK_START, *GITIGNORE_BLOCK_BODY, GITIGNORE_BLOCK_END)) + "\n"


def project_init(root: str | Path, *, name: str, mode: str, git: bool = True) -> dict:
    """生成 PhysGo/ 项目骨架（P1-16：事务化）。

    staging 完整构建 + 写后校验 + 原子 rename，全程持 init 锁
    （<root>/.physgo-init.lock，PhysGo 外；B4：锁不建业务目录）：同父目录
    `.physgo-staging-<pid>-<ns>` 内写完所有骨架文件，校验通过后在锁内直接 rename
    落位（目录级原子）。并发 init 由 init 锁串行仲裁——后进入者在锁内 rename 报
    ENOTEMPTY → ValueError（already exists），恰一方成功。旧版本幽灵残留
    （PhysGo/ 只含 .physgo.lock）→ 入口自愈清理后继续。任何失败（写失败 / 校验失败 /
    落位失败）→ 清理 staging，异常原样上抛，不留半初始化目录、不误报 created。

    Args:
        root: 项目根目录（必须为空或不存在；已含 PhysGo/ 时报错）。
        name: 项目名（写入 PROJECT.md 标题与 state.json project_reference）。
        mode: "free" 或 "standard"。
        git: C2：True（默认）在项目根建本地 git；False（CLI `--no-git`）跳过。
            已有 `.git` 或位于祖先 git 工作树内则跳过、不嵌套、不改写已有
            `.git`，但仍写项目级 `.gitignore` 托管块。git 不可用或 init 失败
            → 回滚本次新建的 PhysGo/ 与 `.git`/`.gitignore`，抛 ValueError。
    """
    if mode not in ("free", "standard"):
        raise ValueError(f"mode must be free or standard, got {mode!r}")
    root = Path(root)
    project_dir = root / pc.PROJECT_DIR_NAME
    if project_dir.exists():
        if project_dir.is_dir() and _is_lock_artifact_dir(project_dir):
            _remove_lock_artifact_dir(root)  # 自愈：旧版本幽灵 PhysGo（只含 .physgo.lock）
        else:
            raise ValueError(
                f"{root}/{pc.PROJECT_DIR_NAME} already exists — refusing to overwrite")
    root.mkdir(parents=True, exist_ok=True)
    staging = root / f".physgo-staging-{os.getpid()}-{time.time_ns()}"
    try:
        staging.mkdir(parents=True, exist_ok=True)
        # 构建+校验+rename 落位全程持 init 锁（B4：锁在 PhysGo 外，不占位建 PhysGo；
        # rename 在锁内执行，并发 init 恰一方成功、另一方 already exists）
        with tx_lock.init_lock(root):
            _build_skeleton(staging, name, mode)
            _validate_skeleton(staging, name, mode)
            try:
                staging.rename(project_dir)
            except OSError as e:
                if e.errno in (errno.ENOTEMPTY, errno.EEXIST):
                    raise ValueError(
                        f"{root}/{pc.PROJECT_DIR_NAME} already exists — refusing to overwrite") from None
                raise
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        _remove_lock_artifact_dir(root)
        raise
    _fsync_dir(root)

    # C2：骨架已原子落位后再处理 git；git 侧失败回滚本次新建的 PhysGo/
    # （只删本次 rename 落位的目录，root 内用户原有文件/目录不动）。
    try:
        git_payload = _setup_project_git(root, enabled=git)
    except BaseException:
        shutil.rmtree(project_dir, ignore_errors=True)
        raise

    return {
        "created": True,
        "mode": mode,
        "project_root": str(root),
        "git": git_payload,
        "files": [
            f"{pc.PROJECT_DIR_NAME}/{pc.STATE_JSON_FILENAME}",
            f"{pc.PROJECT_DIR_NAME}/{pc.STATE_MD_FILENAME}",
            f"{pc.PROJECT_DIR_NAME}/{pc.PROJECT_FILENAME}",
            f"{pc.PROJECT_DIR_NAME}/{pc.CONVENTIONS_FILENAME}",
            f"{pc.PROJECT_DIR_NAME}/{pc.CONTEXT_FILENAME}",
        ],
        "directories": [f"{pc.PROJECT_DIR_NAME}/{d}" for d in
                        ([pc.PHASES_DIR_NAME, "reference", "project"]
                         if mode == "standard"
                         else [pc.PHASES_DIR_NAME, "reference"]) + ["server-actions", "review"]],
    }


def _setup_project_git(root: Path, *, enabled: bool) -> dict:
    """C2：按判定顺序处理项目本地 git，返回 `git` 载荷（不改动已存在的 .git）。

    判定顺序（next-session-master-plan §4 C2）：
      1. `enabled=False`（CLI `--no-git`）→ disabled；不建 .git、不写 .gitignore。
      2. `root/.git` 已存在（目录/文件/符号链接）→ exists；绝不动 `.git`，
         仍写项目级 `.gitignore` 托管块。
      3. root 位于祖先 git 工作树内 → ancestor；不嵌套，记录 toplevel，
         仍写项目级 `.gitignore` 托管块（不动祖先仓库根）。
      4. 否则 `git init -q <root>`，成功后写/更新 `.gitignore` → created。

    git 不可用或 init 失败 → 先本地回滚 `.git`/`.gitignore` 再上抛，由
    `project_init` 删除本次新建的 PhysGo/。.gitignore 写失败同样回滚。
    """
    if not enabled:
        return {"initialized": False, "reason": "disabled", "toplevel": None}
    dotgit = root / ".git"
    if dotgit.exists() or dotgit.is_symlink():
        _ensure_existing_repo_gitignore(root)
        return {"initialized": False, "reason": "exists",
                "toplevel": str(root.resolve())}
    if shutil.which("git") is None:
        raise ValueError("git unavailable; use --no-git (project init rolled back)")
    ancestor = _git_toplevel(root)
    if ancestor is not None and Path(ancestor).resolve() != root.resolve():
        _ensure_existing_repo_gitignore(root)
        return {"initialized": False, "reason": "ancestor", "toplevel": ancestor}

    before = _read_gitignore(root)
    try:
        _git_init(root)
    except BaseException:
        _remove_created_git_dir(root)
        raise
    try:
        _ensure_gitignore_block(root)
    except BaseException:
        _restore_gitignore(root, before)
        _remove_created_git_dir(root)
        raise
    return {"initialized": True, "reason": "created", "toplevel": str(root.resolve())}


def _run_git(args: list[str], *, cwd: Path | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=None if cwd is None else str(cwd),
                          capture_output=True, text=True, check=False, timeout=60)


def _git_toplevel(root: Path) -> str | None:
    """`git -C root rev-parse --show-toplevel`；不在工作树内或 git 不可用时 None。"""
    try:
        cp = _run_git(["rev-parse", "--show-toplevel"], cwd=root)
    except (OSError, subprocess.SubprocessError):
        return None
    if cp.returncode != 0:
        return None
    return cp.stdout.strip() or None


def _git_init(root: Path) -> None:
    """`git init -q <root>`；失败统一 ValueError（C2 契约文本）。"""
    try:
        cp = _run_git(["init", "-q", str(root)])
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError(f"git init failed; project init rolled back: {exc}") from None
    if cp.returncode != 0:
        detail = (cp.stderr or cp.stdout or "").strip()
        raise ValueError("git init failed; project init rolled back"
                         + (f": {detail}" if detail else ""))


def _read_gitignore(root: Path) -> bytes | None:
    """回滚快照：None = 本次运行前不存在。"""
    try:
        return (root / ".gitignore").read_bytes()
    except FileNotFoundError:
        return None


def _restore_gitignore(root: Path, before: bytes | None) -> None:
    """回滚 `.gitignore` 到本次运行前状态（不存在则删除）；尽力而为。"""
    path = root / ".gitignore"
    try:
        if before is None:
            path.unlink()
        else:
            path.write_bytes(before)
    except OSError:
        pass


def _complete_gitignore_text(existing: str) -> tuple[str, list[str]]:
    """逐行补齐 physgo 托管块缺失条目（纯内容规则；保留全部用户/原有行）。

    返回 (updated_text, added_lines)。已有块只追加缺失的 canonical 条目（在
    END 标记前，既有行顺序/字节与手写行保持）；无块按既有间距规则追加完整块；
    损坏块（只有一端/倒序/重复）→ ValueError fail-closed。
    """
    body = list(GITIGNORE_BLOCK_BODY)
    lines = existing.splitlines(keepends=True)
    start_idxs = [i for i, ln in enumerate(lines)
                  if ln.strip() == GITIGNORE_BLOCK_START]
    end_idxs = [i for i, ln in enumerate(lines)
                if ln.strip() == GITIGNORE_BLOCK_END]
    if len(start_idxs) > 1 or len(end_idxs) > 1:
        raise ValueError("malformed physgo managed block in .gitignore（重复标记）")
    if start_idxs and not end_idxs:
        raise ValueError("malformed physgo managed block in .gitignore（缺 END）")
    if end_idxs and not start_idxs:
        raise ValueError("malformed physgo managed block in .gitignore（缺 START）")
    if start_idxs and end_idxs:
        start, end = start_idxs[0], end_idxs[0]
        if end < start:
            raise ValueError("malformed physgo managed block in .gitignore（标记倒序）")
        block_lines = [ln.rstrip("\r\n") for ln in lines[start + 1:end]]
        present = set(block_lines)
        missing = [ln for ln in body if ln not in present]
        if not missing:
            return existing, []
        insert = [ln + "\n" for ln in missing]
        new_lines = lines[:end] + insert + lines[end:]
        return "".join(new_lines), missing
    # no managed block: append complete block with existing spacing rules
    if not existing:
        return GITIGNORE_BLOCK, body
    if existing.endswith("\n\n"):
        updated = existing + GITIGNORE_BLOCK
    elif existing.endswith("\n"):
        updated = existing + "\n" + GITIGNORE_BLOCK
    else:
        updated = existing + "\n\n" + GITIGNORE_BLOCK
    return updated, body


def _ensure_gitignore_block(root: Path) -> bool:
    """确保 root/.gitignore 含完整 physgo 托管块（逐行补齐/幂等）。

    不覆盖用户内容、不删既有/手写行；返回是否写入（False = 无需变更）。
    """
    path = root / ".gitignore"
    if path.is_symlink():
        raise ValueError(f"refusing symlink .gitignore: {path}")
    try:
        existing = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        existing = ""
    updated, added = _complete_gitignore_text(existing)
    if not added and updated == existing:
        return False
    atomic_io.write_text_atomic(path, updated)
    return True


def ensure_ignore(root: str | Path = ".", *, dry_run: bool = False) -> dict:
    """`physgo project ensure-ignore [--cwd] [--dry-run]`（v1.1.0 A3）。

    - dry-run：只读预览（不取写锁、零写），返回将补齐的 added 行/计划；
    - 缺省：经 canonical D37 `section_ops.preview_change/apply_change` 锁内
      备份/原子替换/回读/CAS/操作日志 + pending WAL 屏障；不执行任何 git 命令、
      不改/不删旧 tracked 文件与用户手写行；幂等重复运行零变化零写入。
    """
    from . import section_ops

    root_path = pc.find_project_root(root)
    if root_path is None:
        return {"ok": False, "dry_run": bool(dry_run), "written": False,
                "changed": False, "error_code": "E_NOT_PROJECT",
                "error": f"{Path(root).resolve()} 不在 PhysGo 项目内（缺 PhysGo/）"}
    relpath = ".gitignore"
    target = root_path / relpath
    try:
        preview = section_ops.preview_change(
            root_path, target_key="gitignore_block", relpath=relpath,
            operation="ensure_block",
            payload={"lines": list(GITIGNORE_BLOCK_BODY)},
            actor="physgo project ensure-ignore")
    except section_ops.SectionOpError as exc:
        return {"ok": False, "dry_run": bool(dry_run), "written": False,
                "changed": False, "file": str(target), "relpath": relpath,
                "error_code": exc.error_code, "error": str(exc)}
    try:
        before_text = target.read_text(encoding="utf-8") if target.is_file() else ""
    except OSError:
        before_text = ""
    _, added = _complete_gitignore_text(before_text)
    block_present = any(
        ln.strip() == GITIGNORE_BLOCK_START
        for ln in before_text.splitlines())
    changed = preview.before_sha256 != preview.after_sha256
    result = {
        "ok": True,
        "dry_run": bool(dry_run),
        "written": False,
        "changed": bool(changed),
        "file": str(target),
        "relpath": relpath,
        "block_present": bool(block_present),
        "added": list(added),
        "added_count": len(added),
        "preview_id": preview.preview_id,
        "before_sha256": preview.before_sha256,
        "after_sha256": preview.after_sha256,
        "bytes_before": preview.bytes_before,
        "bytes_after": preview.bytes_after,
        "diff": preview.diff,
    }
    if dry_run:
        return result
    if not changed:
        # 幂等无变化分支不落盘/不取写锁（整树零变化）；仍做只读 WAL 屏障，
        # pending close/phase/archive WAL fail-closed 返回 E_WAL_PENDING。
        from . import wal_guard
        try:
            wal_guard.assert_no_pending_wal(root_path, paths=[str(target)])
            wal_guard.assert_phase_writable(root_path, target)
        except wal_guard.WalPendingError as exc:
            result.update({"ok": False, "error_code": exc.error_code,
                           "error": str(exc), "kind": exc.kind,
                           "wal_paths": list(exc.wal_paths),
                           "corrupt": exc.corrupt})
            return result
        except wal_guard.PhaseArchivedError as exc:
            result.update({"ok": False, "error_code": exc.error_code,
                           "error": str(exc)})
            return result
        return result
    applied = section_ops.apply_change(root_path, preview)
    result.update({
        "ok": applied.ok,
        "written": applied.written,
        "changed": applied.written,
        "backup": applied.backup,
        "log": applied.log,
        "readback": applied.readback,
        "warnings": list(applied.warnings),
    })
    if not applied.ok:
        result["error_code"] = applied.error_code
        result["error"] = (applied.warnings[0] if applied.warnings
                           else applied.error_code)
    return result


def _ensure_existing_repo_gitignore(root: Path) -> None:
    """exists/ancestor 分支：补项目级 `.gitignore` 托管块，不动已有 `.git`。

    只写 root/.gitignore（祖先工作树内即项目级忽略文件），不改祖先仓库根。
    写失败先恢复 `.gitignore` 快照，再抛清晰 ValueError；`project_init` 随后
    删除本次新建的 PhysGo/，但不删除用户已有 `.git`。
    """
    before = _read_gitignore(root)
    try:
        _ensure_gitignore_block(root)
    except Exception as exc:
        _restore_gitignore(root, before)
        raise ValueError(
            "failed to write project .gitignore; project init rolled back "
            f"(existing repository left untouched): {exc}") from None
    except BaseException:
        _restore_gitignore(root, before)
        raise


def _remove_created_git_dir(root: Path) -> None:
    """回滚本次 `git init` 产生的 `.git`（目录或文件）；尽力而为。

    仅在 `.git` 预先不存在时调用（判定顺序保证）；不触发子进程。
    """
    dotgit = root / ".git"
    try:
        if dotgit.is_dir() and not dotgit.is_symlink():
            shutil.rmtree(dotgit)
        elif dotgit.exists() or dotgit.is_symlink():
            dotgit.unlink()
    except OSError:
        pass


def _build_skeleton(project_dir: Path, name: str, mode: str) -> None:
    """在给定目录内完整写入骨架（内容与事务化前逐字节一致）。"""
    state = json.loads(json.dumps(STATE_JSON_TEMPLATE))
    state["project_reference"]["project_name"] = name
    (project_dir / pc.STATE_JSON_FILENAME).write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n",
                                              encoding="utf-8")
    (project_dir / pc.STATE_MD_FILENAME).write_text(STATE_MD_TEMPLATE, encoding="utf-8")
    (project_dir / pc.CONVENTIONS_FILENAME).write_text(CONVENTIONS_MD_TEMPLATE, encoding="utf-8")
    (project_dir / pc.CONTEXT_FILENAME).write_text(CONTEXT_MD_TEMPLATE, encoding="utf-8")
    (project_dir / pc.PROJECT_FILENAME).write_text(
        f"# {name}\n\n- mode: {mode}\n- 主题: \n- 绑定 skill: \n", encoding="utf-8")

    # v0.8.0 批 3（账本 §7 批 3）：project init 停建 PhysGo/literature/（§1.5 废弃不白名单化）
    # v1.0.0 Workstream A（server-gate-interface §8.2）：建空 server-actions/；
    # 不预建 SERVER-ACTION.md（账本由第一次 record 懒创建）。
    # v1.0.1 P1-8：建空 review/（只建归档根，不建 rounds/R01；mkdir exist_ok 幂等）。
    for sub in (pc.PHASES_DIR_NAME, "reference", "server-actions", "review"):
        (project_dir / sub).mkdir(exist_ok=True)
    try:
        (project_dir / "server-actions").chmod(0o700)  # server-gate-interface §1.1：证据根 0700
    except OSError:
        pass  # 权限收紧尽力而为（不阻塞 init；失败仍 fail-closed 于门侧证据校验）
    if mode == "standard":
        (project_dir / "project").mkdir(exist_ok=True)
        (project_dir / pc.ROADMAP_FILENAME).write_text(
            f"# Roadmap — {name}\n\n## Milestone 1\n\n", encoding="utf-8")


def _validate_skeleton(project_dir: Path, name: str, mode: str) -> None:
    """写后校验（rename 前）：预期文件/目录齐备；state.json 可解析且 schema 最小合法
    （project_reference.project_name == name + 关键 dict 字段，对齐 state_validate
    的结构检查）；standard 模式 ROADMAP.md 存在。校验失败抛 OSError。"""
    files = [pc.STATE_JSON_FILENAME, pc.STATE_MD_FILENAME, pc.CONVENTIONS_FILENAME,
             pc.CONTEXT_FILENAME, pc.PROJECT_FILENAME]
    if mode == "standard":
        files.append(pc.ROADMAP_FILENAME)
    dirs = [pc.PHASES_DIR_NAME, "reference", "server-actions", "review"] + \
           (["project"] if mode == "standard" else [])
    missing = [f for f in files if not (project_dir / f).is_file()] + \
              [d for d in dirs if not (project_dir / d).is_dir()]
    if missing:
        raise OSError(f"project init validation failed: missing {sorted(missing)}")
    state = pc.read_json_file(project_dir / pc.STATE_JSON_FILENAME)
    if state is None:
        raise OSError("project init validation failed: state.json not a valid JSON object")
    for key in ("project_contract", "position", "convention_lock", "continuation"):
        if not isinstance(state.get(key), dict):
            raise OSError(f"project init validation failed: state.json missing dict field: {key}")
    ref = state.get("project_reference")
    if not isinstance(ref, dict) or ref.get("project_name") != name:
        raise OSError(f"project init validation failed: project_reference.project_name != {name!r}")


def _is_lock_artifact_dir(project_dir: Path) -> bool:
    """幽灵判定：PhysGo/ 存在、非空、且只含 .physgo.lock（旧版本锁占位残留）。"""
    try:
        entries = list(project_dir.iterdir())
    except OSError:
        return False
    return bool(entries) and all(entry.name == tx_lock.LOCK_FILENAME for entry in entries)


def _remove_lock_artifact_dir(root: Path) -> None:
    """清理旧版本幽灵 PhysGo（只含 .physgo.lock 的锁占位残留）：失败清理与 init 入口
    自愈复用。保证重试不被「PhysGo already exists」挡住；真实项目目录（含其他内容）
    绝不触碰。"""
    project_dir = root / pc.PROJECT_DIR_NAME
    try:
        entries = list(project_dir.iterdir())
    except OSError:
        return
    if entries and all(entry.name == tx_lock.LOCK_FILENAME for entry in entries):
        for entry in entries:
            try:
                entry.unlink()
            except OSError:
                pass
        try:
            project_dir.rmdir()
        except OSError:
            pass
    elif not entries:
        try:
            project_dir.rmdir()
        except OSError:
            pass


def _fsync_dir(path: Path) -> None:
    """目录 fsync（尽力；参照 phase_ops._wal_write 的目录 fsync 写法）。"""
    try:
        dfd = os.open(str(path), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass  # 目录 fsync 平台不可用 → rename 已完成，尽力即可
