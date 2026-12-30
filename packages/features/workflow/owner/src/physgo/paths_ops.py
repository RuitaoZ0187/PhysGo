"""v0.8.0 规范 10 §A — paths schema 引擎推断（批 2：`physgo paths --json` 数据源）。

权威：docs/specs/10-paths-manifest-platform.md §A。
- A.1 定稿 schema：`resolve_paths()` 输出字段逐字按定稿表，键序固定；
- A.2：全部字段 engine 推断、不新增配置面；绑定形态 =
  install.sh 内嵌环境变量 PHYSGO_DIR（推断链第一步）；
  DSH home 推断链 = 显式参数 > $DSH_HOME > $HOME/.dsh（默认布局向后兼容）；
- 路径类字段一律返回绝对路径字符串、不断言存在性（A.1）；
  install_root 两步皆失败 → 抛 PathsError（fail-closed，A.3）；
- A.4：registry 相对路径常量本模块单一定义，禁止双份硬编码；
- 无副作用：纯查询，不写任何文件（A.3）。

测试契约：resolve_paths 参数缺省读环境变量，显式传参即覆盖（单测注入，
不破坏生产语义——缺省值 = 规范推断链原值）。
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

SCHEMA_VERSION = 1

# A.4：仓库内相对路径单一定义（批 2 最小接口 linter 可做一致性检查）
SKILL_CATALOG_REL = "registry/skill-catalog.json"
ROUTING_REGISTRY_REL = "registry/routing-registry.json"


class PathsError(ValueError):
    """install_root 解析失败（A.3 fail-closed）：环境变量缺失且模块路径不可上溯。

    继承 ValueError：沿用 cli 现有异常通道（catch ValueError → stdout
    {"error": ...} + exit 1），路径失败不裸 traceback。
    """


def _absolute(raw: str) -> str:
    """绝对路径字符串（expanduser + resolve；不检查存在性）。"""
    return str(Path(raw).expanduser().resolve())


def _home_value(home: str | os.PathLike | None) -> str | None:
    """HOME 解析：显式参数 > 环境变量；缺失/空白 → None（A.1 null 条件）。"""
    if home is None:
        home = os.environ.get("HOME")
    if home is not None and not isinstance(home, str):
        home = os.fspath(home)
    if not home or not home.strip():
        return None
    return _absolute(home)


def _dsh_home_value(dsh_home: str | None, resolved_home: str | None) -> str | None:
    """DSH home 解析：显式参数 > $DSH_HOME > $HOME/.dsh；皆缺失 → None。

    统一 skills 目录与 PhysGo 配置/版本化根的来源，
    与 install.sh / deploy-lib.sh 同一推断链（默认 HOME 布局向后兼容）。
    """
    if dsh_home is None:
        dsh_home = os.environ.get("DSH_HOME")
    if dsh_home is not None and not isinstance(dsh_home, str):
        dsh_home = os.fspath(dsh_home)
    if dsh_home and dsh_home.strip():
        return _absolute(dsh_home)
    if resolved_home is None:
        return None
    return str(Path(resolved_home) / ".dsh")


def _infer_install_root(physgo_dir: str | None) -> str:
    """A.1 推断链：① PHYSGO_DIR（install.sh shim 内嵌绑定）② 模块路径上溯。

    ② = `src/physgo` 包路径上溯至仓库根：对 paths_ops.py 文件即
    parents[2]（== 包目录 src/physgo 的 parents[1]）；模块存在即仓库根
    成立，对结果不做存在性判定。两步皆失败 → PathsError（fail-closed）。
    """
    if physgo_dir is None:
        physgo_dir = os.environ.get("PHYSGO_DIR")
    if physgo_dir and physgo_dir.strip():
        return _absolute(physgo_dir)
    try:
        return str(Path(__file__).resolve().parents[2])
    except (OSError, RuntimeError) as exc:  # 理论兜底：模块存在即仓库根成立
        raise PathsError(
            "install_root cannot be resolved: PHYSGO_DIR unset and "
            f"module path unavailable ({exc})"
        ) from exc


def resolve_paths(*, home: str | None = None,
                  dsh_home: str | None = None,
                  physgo_dir: str | None = None) -> dict:
    """paths schema（规范 10 §A.1 定稿表，键序固定）。

    DSH home 推断链：显式参数 > $DSH_HOME > $HOME/.dsh；skills_dir /
    config_root 均由它派生（默认布局向后兼容）。
    参数缺省读环境变量（生产语义）；显式传参仅用于测试注入，不改变推断链。
    Raises:
        PathsError: install_root 两步皆失败（A.3）。
    """
    resolved_home = _home_value(home)
    resolved_dsh_home = _dsh_home_value(dsh_home, resolved_home)
    install_root = _infer_install_root(physgo_dir)

    # executable：shutil.which("physgo") 首个命中 → 否则 install_root/bin/physgo（存在时）→ null
    executable = shutil.which("physgo")
    if executable:
        executable = _absolute(executable)
    else:
        shim = Path(install_root) / "bin" / "physgo"
        executable = str(shim) if shim.is_file() else None

    # skills_dir / config_root：$DSH_HOME 派生（默认 ~/.dsh），不检查存在性
    skills_dir = str(Path(resolved_dsh_home) / "skills") if resolved_dsh_home else None
    config_root = str(Path(resolved_dsh_home) / "physgo") if resolved_dsh_home else None

    return {
        "schema_version": SCHEMA_VERSION,
        "executable": executable,
        "install_root": install_root,
        "skills_dir": skills_dir,
        "skill_catalog": str(Path(install_root) / SKILL_CATALOG_REL),
        "routing_registry": str(Path(install_root) / ROUTING_REGISTRY_REL),
        "config_root": config_root,
    }
