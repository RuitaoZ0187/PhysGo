"""path_safety — 路径安全原语（SEC-01：外部路径逃逸封堵，fixup §3.1）。

所有把「外部字符串 → 文件系统路径 → 复制/删除/写入」的转换必须经 safe_relative
把关后再操作。规则（POSIX 相对路径语义，跨平台确定性）：
    - 拒绝空串 / 绝对路径 / Windows drive（C:…）/ UNC（//…）/ 反斜杠 / NUL；
    - 拒绝含 `..` 部件的相对路径（POSIXPath(…).parts 展开后检查）；
    - 拒绝隐藏前缀（如 `~`），拒绝以 `/` 开头的任何形式；
    - 最终 `(base / value).resolve()` 必须等于或位于 `base.resolve()` 内
      （resolve 跟随 symlink，含 symlink 逃逸 containment）。

检查不通过抛 ValueError（fail-closed，调用方不得继续文件操作）。
stdlib only。
"""
from __future__ import annotations

import re
from pathlib import Path

_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_WIN_SEP = "\\"


def safe_relative(base: Path, value: str) -> Path:
    """把相对路径 value 解析到 base 下；任何逃逸/非法形式抛 ValueError。

    base 可以为尚不存在的目录（复制前 mkdir）；resolve 采用非 strict 语义，
    已有 symlink 前缀会被解析后做 containment 检查。
    """
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"unsafe relative path: {value!r} (empty)")
    if value.strip() != value:
        raise ValueError(f"unsafe relative path: {value!r} (leading/trailing whitespace)")
    if "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError(f"unsafe relative path: {value!r} (control characters)")
    if value.startswith("/") or value.startswith("~"):
        raise ValueError(f"unsafe relative path: {value!r} (absolute or home-absolute)")
    if _WIN_SEP in value:
        raise ValueError(f"unsafe relative path: {value!r} (backslash not allowed; use '/')")
    if value.startswith("//") or _WIN_DRIVE_RE.match(value):
        raise ValueError(f"unsafe relative path: {value!r} (UNC or Windows drive)")
    if any(part in (".", "..") for part in value.split("/")):
        raise ValueError(f"unsafe relative path: {value!r} ('.'/'..' components not allowed)")

    base_res = base.resolve()
    target = (base / value).resolve()
    if target != base_res and base_res not in target.parents:
        raise ValueError(f"unsafe relative path: {value!r} escapes {base_res}")
    return target


def assert_relative_component(value: str, what: str = "path") -> None:
    """单路径部件校验：非空、无分隔符、无 .. /~ /驱动前缀。"""
    if not isinstance(value, str) or not value or value.strip() != value:
        raise ValueError(f"unsafe {what}: {value!r}")
    if value in (".", "..", "~"):
        raise ValueError(f"unsafe {what}: {value!r}")
    if "/" in value or _WIN_SEP in value:
        raise ValueError(f"{what} must be a single path component, got: {value!r}")
    if "\x00" in value or value.startswith(("~", "/")) or _WIN_DRIVE_RE.match(value):
        raise ValueError(f"unsafe {what}: {value!r}")
