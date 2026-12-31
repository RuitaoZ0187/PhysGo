# 从最终数值更新报告

下面是可摘用的纯 Python 示例。只在输入可比时合组，按物理量、单位、归一化、参数范围和判据分别调用。每行用可回查的唯一来源标识、分组和十进制误差绝对值。示例采用小于等于的判据，缺测用 None。估读不进入精确极值，需另列读图误差。上界只覆盖这些已测样本，不能当作误差证明。

```python
from decimal import Decimal, ROUND_CEILING

def magnitude(value):
    x = Decimal(str(value))
    if not x.is_finite() or x < 0:
        raise ValueError("expected finite nonnegative magnitude")
    return x

def snapshot(rows, limit, scope):
    limit = magnitude(limit)
    data = tuple(rows)
    if not data or not scope or len({k for k, _, _ in data}) != len(data):
        raise ValueError("need scope and unique source IDs")
    if any(g not in ("production", "diagnostic", "visual") for _, g, _ in data):
        raise ValueError("unknown group")
    result = dict(scope=scope, limit=limit, rows=data)
    for group in ("production", "diagnostic"):
        selected = [(k, v) for k, g, v in data if g == group]
        measured = {k: magnitude(v) for k, v in selected if v is not None}
        peak = max(measured.values(), default=None)
        upper = (peak.quantize(Decimal(1).scaleb(peak.adjusted()), rounding=ROUND_CEILING)
                 if peak else peak)
        result[group] = dict(count=len(measured), observed_max=peak, upper=upper,
                             exceeds=[k for k, v in measured.items() if v > limit],
                             missing=[k for k, v in selected if v is None])
    return result

def affected(changes, missing=(), clean=False):
    # Adapt this example to actual dependencies. Only verified outputs can be reused.
    stages = {"solve": {"source", "parameters", "build"},
              "table": {"solve", "analysis", "control"},
              "plot": {"table", "style"},
              "report": {"table", "plot", "wording", "criterion"}}
    dirty = set(changes) | set(missing)
    for name, inputs in stages.items():
        if clean or dirty & inputs:
            dirty.add(name)
    return [name for name in stages if name in dirty]
```

表和图取 rows 并标注 scope，文字按同一对象的分组、样本数、上界、缺测和超标清单表述。未覆盖预期条件或组为空时不作总体断言。归一化偏差另用无量纲口径汇总。比对新旧分组，保留未变证据。估读和诊断组不替代生产结果。

示例中 control 指已经算好的对照。缺数据时按需补算。先核对来源、版本和产物，物理定义或验收变化若要求新实验，按实际依赖补入缺项。仅有措辞变化可用 affected(["wording"])。用户要求全新复跑时从干净目录验证真实入口。这个示例不执行命令，也不自动判定科学结论。
