"""servers_table — SERVERS.md 拓扑表解析与拓扑值白名单（单一事实源）。

从 `scripts/physgo/servers-validate.py` 逐字迁移（docs/design/server-gate-interface.md
§8.1：移动不是复制；正则/白名单只在本模块出现一次）。脚本降为薄 CLI，保留同名
模块级导出，stdout/stderr/exit 0/1/2 逐字不变。

白名单（POSIX 保守子集，防远程命令注入）：
  alias：^[A-Za-z0-9._-]+$（单 token）
  path ：绝对路径（/ 或 ~/ 开头），其余字符限 [A-Za-z0-9._~/+-]；禁空白、
         shell 元字符、引号、换行、控制字符、`..` 部件；~/ 展开后不得为 ~ 本身
  tree ：^[A-Za-z0-9._-]+$（单部件，禁 /）

`row_hash`（§4.2）：整行全部单元格（NFC + strip + 折叠 ASCII 空白）以 U+001F 连接
后取 sha256；表头与列名文本不参与。任何单元格变化都会改变 hash。

`parse_topology_cells`：与 `parse_servers_table` 共用同一扫描循环，额外保留每行
全部单元格（含额外列），供 server_ops 校验 alias_row_hash。

stdlib only。
"""
from __future__ import annotations

import hashlib
import re
import unicodedata
from pathlib import Path

_ALIAS_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_TREE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_PATH_OK_CHARS_RE = re.compile(r"^[A-Za-z0-9._~/+-]+$")
_PATH_FORBIDDEN = set(";|&$`\"'<>*? \t\n\r")

_ASCII_WS_RE = re.compile(r"[ \t]+")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")


def validate_alias(value: str) -> tuple[bool, str]:
    if not isinstance(value, str) or not value:
        return False, f"alias 为空: {value!r}"
    if value.startswith("-"):
        return False, f"alias 不得以 '-' 开头（ssh 会解析为选项前缀）: {value!r}"
    if value in (".", ".."):
        return False, f"alias 不得为 '.'/'..': {value!r}"
    if not _ALIAS_RE.fullmatch(value):
        return False, f"alias 含白名单外字符（限 [A-Za-z0-9._-]，单 token）: {value!r}"
    return True, ""


def validate_tree(value: str) -> tuple[bool, str]:
    if not isinstance(value, str) or not value:
        return False, f"tree 为空: {value!r}"
    if value in (".", ".."):
        return False, f"tree 不得为 '.'/'..'（拼入远程路径可越界）: {value!r}"
    if not _TREE_RE.fullmatch(value):
        return False, f"tree 含白名单外字符（限 [A-Za-z0-9._-]，单部件禁 /）: {value!r}"
    return True, ""


def validate_path(value: str) -> tuple[bool, str]:
    if not isinstance(value, str) or not value:
        return False, f"path 为空: {value!r}"
    if not (value.startswith("/") or value.startswith("~/")):
        return False, f"path 必须为绝对路径（/ 或 ~/ 开头）: {value!r}"
    if any(ch in _PATH_FORBIDDEN for ch in value):
        return False, f"path 含空白/shell 元字符/引号: {value!r}"
    if not _PATH_OK_CHARS_RE.fullmatch(value):
        return False, f"path 含白名单外字符（限 [A-Za-z0-9._~/+-]）: {value!r}"
    if value == "~":
        return False, f"path 不得为 ~ 本身: {value!r}"
    body = value[2:] if value.startswith("~/") else value[1:]
    parts = [p for p in body.split("/") if p]
    if any(p in (".", "..") for p in parts):
        return False, f"path 含 '.'/'..' 部件: {value!r}"
    # symlink 逃逸不适用（校验的是远端路径字符串）；本地若可展开则顺带防 ~ 逃逸
    try:
        expanded = str(Path(value).expanduser())
        if expanded == "~":
            return False, f"path 展开后为 ~ 本身: {value!r}"
    except (OSError, RuntimeError):
        return False, f"path 无法解析: {value!r}"
    return True, ""


def _scan_servers_tables(text: str, *, with_cells: bool):
    """共用扫描循环（拓扑表 + 状态表）。

    with_cells=False（legacy `parse_servers_table`）：返回 (rows, trees)，rows 为
    `{code, alias, host, path}` 或 `{"parse_error": ...}`（拓扑/状态表解析失败都进
    rows，保持 validator 的错误编号与文案逐字不变）。
    with_cells=True（`parse_topology_cells`）：返回 (rows_cells, trees, problems)，
    rows_cells 每项含 `cells` + 前四列；解析失败进 problems（控制字符/列数不足）。
    """
    rows: list[dict] = []
    trees: list[str] = []
    problems: list[str] = []
    in_topology = False
    in_status = False
    header_done = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("## 服务器拓扑"):
            in_topology, in_status = True, False
            header_done = False
            continue
        if stripped.startswith("## 最近项目状态"):
            in_topology, in_status = False, True
            header_done = False
            continue
        if stripped.startswith("## ") and not stripped.startswith("## 服务器拓扑") \
                and not stripped.startswith("## 最近项目状态"):
            in_topology = in_status = False
            continue
        if not stripped.startswith("|"):
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if in_topology:
            if not header_done and any(c == "代号" for c in cells):
                header_done = True
                continue
            if header_done and all(re.fullmatch(r"-{3,}", c or "-") or not c
                                   for c in cells):
                continue  # 分隔行（| --- | --- |）
            if header_done:
                if len(cells) < 4:
                    # fail-closed：列数不足的表格行（换行注入会拆行）不得静默丢弃
                    rows.append({"parse_error": stripped[:80]})
                    problems.append(f"拓扑表行解析失败（列数不足，可能含换行注入）："
                                    f"{stripped[:80]}")
                    continue
                if with_cells:
                    if any(_CONTROL_CHARS_RE.search(c) for c in cells):
                        problems.append(f"拓扑表行含控制字符：{stripped[:80]}")
                        continue
                    rows.append({"cells": cells, "code": cells[0], "alias": cells[1],
                                 "host": cells[2], "path": cells[3]})
                else:
                    rows.append({"code": cells[0], "alias": cells[1], "host": cells[2],
                                 "path": cells[3]})
        elif in_status:
            if not header_done and any(c == "计算树" for c in cells):
                header_done = True
                continue
            if header_done and all(re.fullmatch(r"-{3,}", c or "-") or not c
                                   for c in cells):
                continue
            if header_done:
                if not cells or not cells[0] or len(cells) < 2:
                    rows.append({"parse_error": stripped[:80]})
                    problems.append(f"状态表行解析失败（列数不足）：{stripped[:80]}")
                    continue
                trees.append(cells[0])
    return rows, trees, problems


def parse_servers_table(text: str) -> tuple[list[dict], list[str]]:
    """解析 SERVERS.md：拓扑表（代号/ssh 别名/host/项目路径/…）行 + 状态表
    计算树列。返回 (rows, tree_names)。解析宽松——漏行/格式漂移按 fail-closed
    报告（不猜测），不抛异常。"""
    rows, trees, _ = _scan_servers_tables(text, with_cells=False)
    return rows, trees


def parse_topology_cells(text: str) -> tuple[list[dict], list[str], list[str]]:
    """解析拓扑表并保留整行单元格（§4.2/§8.1）。

    返回 (rows_cells, trees, problems)：
      rows_cells 每项 `{"cells": [...], "code": ..., "alias": ..., "host": ...,
      "path": ...}`；`problems` 为解析错误（列数不足、控制字符），fail-closed
      由调用方拒绝；`trees` 与 parse_servers_table 同源同值。
    """
    return _scan_servers_tables(text, with_cells=True)


def norm_cell(value: str) -> str:
    """单元格规范化：NFC + strip + 折叠 ASCII 空白（只折叠空格/TAB）。"""
    s = unicodedata.normalize("NFC", value).strip()
    return _ASCII_WS_RE.sub(" ", s)


def row_hash(cells: list[str]) -> str:
    """§4.2 alias_row_hash：整行单元格 U+001F 连接后 sha256（小写 hex）。"""
    row_text = "\x1f".join(norm_cell(c) for c in cells)
    return hashlib.sha256(row_text.encode("utf-8")).hexdigest()
