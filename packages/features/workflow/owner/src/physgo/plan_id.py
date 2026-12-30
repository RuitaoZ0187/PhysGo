"""plan_id — 单一 canonical plan ID 规范化（P0-ENG-01，0.9.8）。

canonical 规则（账本 R0-11）：顶层段补零（与 phase 目录 padded 命名一致，
pc.phase_normalize 语义）+ plan 序号两位：

    "4.1-3" → "04.1-03"     "4-3" → "04-03"     "12-1" → "12-01"
    "3.1.2-7" → "03.1.2-07"

同一物理 plan 在 parser/status/context/summary/loader 全链路只有这一个 key。
- 写口全部写入 canonical（status_ops 提交前统一规范化迁移）；
- 读路径对旧形态（十进制头段不补零，如 "4.1-03"）容错：
  validate 接受可规范化的 legacy 键，但两个键规范化后冲突（同一物理 plan
  两个 key）必须报错。

本模块不依赖任何 ops 模块（仅 project_context），避免循环导入。
stdlib only。
"""

from __future__ import annotations

import re

from . import project_context as pc

_PLAN_ID_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)$")


def canonical(plan: str) -> str:
    """规范化 plan 号；非法输入抛 ValueError（不猜测、不部分接受）。"""
    if not isinstance(plan, str):
        raise ValueError(f"invalid plan id: {plan!r}（期望 NN[.dd...]-MM，如 04-01）")
    m = _PLAN_ID_RE.match(plan.strip())
    if m is None:
        raise ValueError(f"invalid plan id: {plan!r}（期望 NN[.dd...]-MM，如 04-01）")
    return f"{pc.phase_normalize(m.group(1))}-{int(m.group(2)):02d}"


def is_valid(plan: str) -> bool:
    """输入是否为合法 plan id（可规范化）。"""
    try:
        canonical(plan)
    except ValueError:
        return False
    return True
