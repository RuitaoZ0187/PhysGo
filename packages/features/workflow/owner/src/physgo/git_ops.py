"""git 操作（P5 命令层）：pre-check / commit。

自研封装：commit 消息规范 + 收窄文件清单 + 预检（路径存在、仓库存在、变更确认）。
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from .path_safety import safe_relative

# git 内置空树对象哈希（根提交 diff 基准，P0-03 提交集合校验）
_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


def _git(cwd: str | Path, *args: str) -> subprocess.CompletedProcess:
    # 显式 UTF-8：git 输出为 UTF-8，text=True 默认按 locale 解码不可靠
    return subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True,
                          encoding="utf-8", errors="replace")


def _is_git_repo(root: str | Path) -> bool:
    proc = _git(root, "rev-parse", "--is-inside-work-tree")
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def _is_tracked(root: str | Path, f: str) -> bool:
    """f 是否仍在 index（tracked）；用于把工作树已删的 tracked 文件按删除处理。"""
    proc = _git(root, "ls-files", "--error-unmatch", "--", f)
    return proc.returncode == 0


def _resolve_paths(root: str | Path, files: list[str]) -> tuple[list[str], list[str]]:
    """把请求路径收窄为 resolved（存在或 tracked 删除）/ missing。

    路径安全（P0-03，参照 path_safety.safe_relative 语义）：空串、控制字符、
    绝对路径、含 `..` 部件、resolve 后越出仓库根的路径直接抛 ValueError（fail-closed）。
    文件在工作树不存在但仍在 index（tracked）→ 计入 resolved，按删除处理。
    """
    resolved: list[str] = []
    missing: list[str] = []
    for f in files:
        safe_relative(Path(root), f)  # 非法/逃逸路径 → ValueError
        path = Path(root) / f
        if path.is_dir():
            raise ValueError(f"git commit 不支持目录路径（请逐文件列出）: {f!r}")
        if path.exists():
            resolved.append(f)
        elif _is_tracked(root, f):
            resolved.append(f)  # tracked deletion：工作树已删，index 仍记录
        else:
            missing.append(f)
    return resolved, missing


def git_pre_check(root: str | Path, files: list[str]) -> dict:
    if not _is_git_repo(root):
        return {"ok": False, "error": "not a git repository", "issues": ["not a git repo"]}
    resolved, missing = _resolve_paths(root, files)
    issues = [f"missing path: {m}" for m in missing]
    status = _git(root, "status", "--porcelain")
    return {
        "ok": not issues,
        "issues": issues,
        "resolved_files": resolved,
        "uncommitted": [line for line in status.stdout.splitlines() if line.strip()][:50],
    }


def git_commit(root: str | Path, message: str, files: list[str]) -> dict:
    """提交指定的文件集合，严格收窄（P0-03）：commit 只含请求路径。

    - `git commit --only`：本 commit 只取这些路径的工作树内容；index 中其他
      预 stage 内容保持 staged、不进入本 commit。对已被 stage 过部分内容的文件，
      --only 提交其工作树全量内容（期望语义：提交这个文件当前内容）。
    - 提交后 diff-tree 校验实际集合 == 请求集合；不符即抛 ValueError
      （fail loud，不做自动改写/amend）。
    """
    if not message or not message.strip():
        raise ValueError("commit message required")
    if not _is_git_repo(root):
        raise ValueError("not a git repository (run git init first)")
    resolved, missing = _resolve_paths(root, files)
    if missing:
        raise ValueError(f"cannot commit missing paths: {', '.join(missing)}")
    if not resolved:
        raise ValueError("no files to commit (--files required)")
    add = _git(root, "add", "--", *resolved)
    if add.returncode != 0:
        raise ValueError(f"git add failed: {add.stderr.strip()}")
    commit = _git(root, "commit", "--only", "-m", message, "--", *resolved)
    if commit.returncode != 0:
        raise ValueError(f"git commit failed: {commit.stderr.strip()}")
    # 提交后校验：实际提交集合必须与请求完全一致（根提交与空树比对）
    parent = _git(root, "rev-parse", "HEAD^")
    base = parent.stdout.strip() if parent.returncode == 0 else _EMPTY_TREE
    changed = _git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", base, "HEAD")
    actual = {line for line in changed.stdout.splitlines() if line.strip()}
    if actual != set(resolved):
        raise ValueError(
            f"git commit set mismatch: actually committed {sorted(actual)!r}, "
            f"requested {sorted(set(resolved))!r}")
    return {"committed": True, "files": resolved, "summary": commit.stdout.strip()}
