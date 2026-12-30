"""plan_parser — 统一 PLAN 解析（0.9.0-b1，fixup §4.1）。

解析 `<NN>-PLAN.md`（或 PLAN.md）为机器可消费结构；消费方统一走本模块
（health 声明行检查、0.9-b2 acceptance key 绑定、save-work/verify-work 判定建议、
loader phase 视图 plans_declared），禁止各 skill/模块用 grep/自然语言自判 PLAN。

语义（fail-closed、不猜测）：
- 文件缺失/不可读/空文本 → parsed:false + errors；
- `##`/`###` NN-MM plan 小节（写口模板为 `###`，`##` 兼容既有，0.9.3-b1；
  其余标题层级不识别）：标题号归一化（顶层补零、十进制保留）；同号重复 → error；
  每节五行字段（大目标/小目标（验证点）/工作路径/方法指引/完成标准，含别名）——
  缺失或值为空 → parsed:false + errors（缺哪行指哪行）；字段值 = label 行行内
  内容 + 其后连续 `- `/`* ` 项目符号行的聚合（0.9.3-b1，v0.9.3-fixup.md §3-b1）；
- 无 plan 小节（骨架态/规划前）→ parsed:true + declared_plans=[]（不报错，见注 1）；
- 声明行 `> primary_type: <T> [(+ subtypes: <t1>, <t2>)]` 解析 type_decl；
  declaration_consistent 由 parse_phase_plan 与 .physgo-phase.json 比对得出
  （meta 缺失 → None：声明行不是权威，不猜）。

注 1：parsed 只判"已声明条目是否机器可读"；空骨架是合法中间态（0.9-b2 acceptance
只接受 declared_plans 内的 key）。
stdlib only。
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

from . import plan_id
from . import project_context as pc
from . import status_ops

# ##/### NN-MM plan 小节（0.9.3-b1：写口模板 h3 + 兼容既有 h2；h1/h4+ 不识别）
_PLAN_ID_RE = re.compile(r"^#{2,3}\s+([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)\s*(.*)$")
_DECL_RE = re.compile(
    r"^\s*>\s*primary_type\s*:\s*([A-Za-z_]+)\s*(?:\(\+\s*subtypes\s*:\s*([^)]*)\))?\s*$")
_TITLE_PREFIX_RE = re.compile(r"^(?:0\d|[1-9]\d?)(?:\.\d+)*-\d{1,2}\s+")

# 五行字段规范标签 + 别名（最长优先匹配；值取首个 ：/: 后内容）
_FIELD_ALIASES = {
    "大目标": "big_goal",
    "小目标（验证点）": "small_goals",
    "小目标验证点": "small_goals",
    "小目标": "small_goals",
    "工作路径": "work_path",
    "方法指引": "method",
    "方法": "method",
    "完成标准": "completion",
}
_CANONICAL_FIELDS = ("big_goal", "small_goals", "work_path", "method", "completion")
_FIELD_LINE_RE = re.compile(r"^\s*(?:-\s+)?(?:\*\*)?([^*：:\n]+?)(?:\*\*)?\s*[：:]\s*(.*)$")
# 值聚合：字段 label 行后紧随的项目符号行（遇字段行/空行/小节边界终止）
_BULLET_LINE_RE = re.compile(r"^\s*[-*]\s+\S")
# 显式 criterion 编号：行首 "C3" / "3." / "3、" / "3)" / "3:" 形态
_CRITERION_ID_RE = re.compile(r"^(?:C)?(\d+)\s*[.、:)：]\s*(.+)$")


def _parse_criteria(text: str) -> list[dict]:
    """完成标准 → 稳定 criterion 列表（0.9.8 P0-ENG-03）。

    每个非空行一条（剥离 bullet 前缀）；显式编号行（"C3: xxx" / "3. xxx"）用其编号，
    否则按出现顺序自动分配 C1..Cn。编号重复由调用方（parse_plan_text）报错。
    """
    criteria: list[dict] = []
    auto = 0
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        stripped = re.sub(r"^[-*]\s+", "", stripped).strip()
        if not stripped:
            continue
        m = _CRITERION_ID_RE.match(stripped)
        if m:
            criteria.append({"id": f"C{int(m.group(1))}", "text": m.group(2).strip()})
        else:
            auto += 1
            criteria.append({"id": f"C{auto}", "text": stripped})
    return criteria


def _normalize_plan_id(num_part: str, mm_part: str) -> str:
    """规范化 plan 键（canonical 顶层段补零 + MM 两位；plan_id.py，P0-ENG-01）。"""
    return plan_id.canonical(f"{num_part}-{mm_part}")


def parse_plan_text(text: str) -> dict:
    """纯文本解析（不读盘）；供 parse_phase_plan 与单测直接使用。"""
    errors: list[str] = []
    if text is None or not text.strip():
        return {"parsed": False, "errors": ["PLAN 空文件/无内容"], "declared_plans": [],
                "type_decl": {"primary_type": None, "subtypes": None},
                "declaration_consistent": None, "plan_sections": []}
    # 声明行（文件头；仅第一处生效）
    decl = {"primary_type": None, "subtypes": None}
    for line in text.splitlines()[:30]:
        m = _DECL_RE.match(line)
        if m:
            decl = {"primary_type": m.group(1), "subtypes": None}
            if m.group(2):
                subs = [s.strip() for s in m.group(2).split(",") if s.strip()]
                decl["subtypes"] = subs if subs else None
            break
    # plan 小节切分
    lines = text.splitlines()
    sections: list[tuple[int, str]] = []  # (heading idx, raw)
    idxs = [i for i, ln in enumerate(lines) if _PLAN_ID_RE.match(ln.strip())]
    for k, i in enumerate(idxs):
        end = idxs[k + 1] if k + 1 < len(idxs) else len(lines)
        sections.append((i, end))
    declared: list[str] = []
    plan_sections: list[dict] = []
    seen: set[str] = set()
    for start, end in sections:
        head = lines[start].strip()
        m = _PLAN_ID_RE.match(head)
        plan_id = _normalize_plan_id(m.group(1), m.group(2))
        title = _TITLE_PREFIX_RE.sub("", (m.group(3) or "").strip(), count=1)
        if plan_id in seen:
            errors.append(f"重复 plan 小节 {plan_id}")
            continue
        seen.add(plan_id)
        declared.append(plan_id)
        fields: dict[str, str] = {}
        i = start + 1
        while i < end:
            ln = lines[i]
            fm = _FIELD_LINE_RE.match(ln)
            if not fm:
                i += 1
                continue
            label = fm.group(1).strip()
            canonical = _FIELD_ALIASES.get(label)
            if canonical is None:
                i += 1
                continue
            if canonical in fields:
                errors.append(f"{plan_id}: 五行字段 {label} 重复")
                i += 1
                continue
            # 值聚合：label 行后连续项目符号行并入本字段值；下一字段行/空行/边界终止
            # （不吞 `- **大目标**：…` 风格的下一字段行）
            value = fm.group(2).strip()
            j = i + 1
            while j < end:
                nxt = lines[j]
                if not _BULLET_LINE_RE.match(nxt):
                    break
                fm2 = _FIELD_LINE_RE.match(nxt)
                if fm2 is not None and _FIELD_ALIASES.get(fm2.group(1).strip()):
                    break
                value = f"{value}\n{nxt.strip()}" if value else nxt.strip()
                j += 1
            fields[canonical] = value
            i = j
        missing = [c for c in _CANONICAL_FIELDS if c not in fields or not fields[c].strip()]
        if missing:
            errors.append(f"{plan_id}: 五行缺字段 {missing}")
        criteria = _parse_criteria(fields.get("completion", ""))
        seen_cids: set[str] = set()
        for crit in criteria:
            if crit["id"] in seen_cids:
                errors.append(f"{plan_id}: criterion ID 重复 {crit['id']}")
            seen_cids.add(crit["id"])
        body_lines = [ln.rstrip() for ln in lines[start:end]]
        while body_lines and not body_lines[-1].strip():
            body_lines.pop()
        plan_sections.append({"id": plan_id, "title": title, "fields": fields,
                              "missing": missing, "criteria": criteria,
                              "canonical_text": "\n".join(body_lines)})
    parsed = not errors
    return {"parsed": parsed, "errors": errors, "declared_plans": declared,
            "type_decl": decl, "declaration_consistent": None,
            "shared_hash": hashlib.sha256("\n".join(
                ln.rstrip() for ln in lines[:idxs[0]]).rstrip().encode()).hexdigest() if idxs else None,
            "plan_sections": plan_sections}


def check_declared_plan(root: str | Path, phase: str, plan: str) -> dict:
    """plan-ID/PLAN 声明验证器（P0-CA-02，0.9.8）——CONTEXT/SUMMARY/promote 三写口
    统一入口。返回 {ok, canonical, declared, error_code, error}：

    - plan 非法 → error_code='invalid_plan_id'；
    - PLAN 缺失/不可解析/phase 不存在 → error_code='missing_plan'（fail-closed，
      宽松写移入显式迁移模式，正常生产写口必须严格）；
    - plan ∉ declared → error_code='undeclared_plan'；
    - 否则 ok=True + canonical。
    本函数只读、零写盘。
    """
    try:
        plan_key = plan_id.canonical(plan)
    except ValueError as exc:
        return {"ok": False, "canonical": None, "declared": [],
                "error_code": "invalid_plan_id", "error": str(exc)}
    parsed = parse_phase_plan(root, phase)
    if not parsed.get("parsed"):
        return {"ok": False, "canonical": plan_key,
                "declared": parsed.get("declared_plans") or [],
                "error_code": "missing_plan",
                "error": f"PLAN 缺失/不可解析（{'; '.join(parsed.get('errors') or [])[:200]}）"
                         f"——声明集不可用，写口拒绝（fail-closed；迁移请走显式迁移模式）"}
    declared = parsed.get("declared_plans") or []
    if plan_key not in declared:
        return {"ok": False, "canonical": plan_key, "declared": declared,
                "error_code": "undeclared_plan",
                "error": f"plan {plan_key!r} 不在 PLAN 声明集 {declared} 内"
                         f"（未声明不猜测；typo 请核对声明集）"}
    return {"ok": True, "canonical": plan_key, "declared": declared,
            "error_code": None, "error": None}


def parse_phase_plan(root: str | Path, phase: str) -> dict:
    """解析 phase 的 PLAN 文件（含与 .physgo-phase.json 的声明一致性比对）。

    找不到 PLAN 文件 → parsed:false + errors（不猜测）；meta 缺失/损坏 →
    declaration_consistent:null（声明行不是权威，比对无从谈起）。
    """
    info = pc.find_phase(root, phase)
    if info is None:
        return {"parsed": False, "errors": [f"phase {phase!r} not found"],
                "declared_plans": [], "type_decl": {"primary_type": None, "subtypes": None},
                "declaration_consistent": None, "plan_sections": []}
    phase_dir = Path(root) / info["phase_dir"]
    padded = info.get("padded_phase") or pc.phase_normalize(phase)
    plan_path = phase_dir / f"{padded}-PLAN.md"
    if not plan_path.is_file():
        plan_path = phase_dir / "PLAN.md"
    if not plan_path.is_file():
        return {"parsed": False, "errors": [f"PLAN 文件缺失: {phase_dir}"],
                "declared_plans": [], "type_decl": {"primary_type": None, "subtypes": None},
                "declaration_consistent": None, "plan_sections": []}
    try:
        text = plan_path.read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        return {"parsed": False, "errors": [f"PLAN 不可读: {e}"],
                "declared_plans": [], "type_decl": {"primary_type": None, "subtypes": None},
                "declaration_consistent": None, "plan_sections": []}
    result = parse_plan_text(text)
    result["file"] = f"{info['phase_dir']}/{plan_path.name}"
    meta = status_ops.read_phase_meta(root, phase)
    decl_type = result["type_decl"]["primary_type"]
    if meta is None or not meta.get("primary_type"):
        result["declaration_consistent"] = None
    else:
        result["declaration_consistent"] = decl_type == meta.get("primary_type")
    return result
