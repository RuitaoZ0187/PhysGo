"""contract 校验与对齐（P5 命令层）。

本地化 schema（比官方精简但覆盖核心）：scope/question+in_scope、claims、
deliverables、references、acceptance_tests、forbidden_proxies。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from . import project_context as pc

_REQUIRED_TOP = ("scope",)
_REQUIRED_SCOPE = ("question", "in_scope")
_CLAIM_REQUIRED = ("id", "statement")
_DELIVERABLE_REQUIRED = ("id", "path")


def _load_contract_text(source: str) -> str:
    if source == "-":
        return sys.stdin.read()
    try:
        return Path(source).read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"cannot read contract file {source}: {exc}") from exc


def contract_validate(source: str, *, mode: str = "draft") -> dict:
    """校验 contract JSON（文件或 stdin '-'）。返回 {valid, errors, warnings}。"""
    try:
        contract = json.loads(_load_contract_text(source))
    except ValueError as exc:
        return {"valid": False, "errors": [f"not valid JSON: {exc}"], "warnings": []}
    if not isinstance(contract, dict):
        return {"valid": False, "errors": ["contract must be a JSON object"], "warnings": []}

    errors: list[str] = []
    warnings: list[str] = []
    for key in _REQUIRED_TOP:
        if not isinstance(contract.get(key), dict):
            errors.append(f"missing dict field: {key}")
    scope = contract.get("scope")
    if isinstance(scope, dict):
        for key in _REQUIRED_SCOPE:
            if not scope.get(key):
                errors.append(f"scope.{key} missing or empty")
        if not isinstance(scope.get("in_scope"), list):
            errors.append("scope.in_scope must be a list")
    claims = contract.get("claims")
    if claims is not None:
        if not isinstance(claims, list):
            errors.append("claims must be a list")
        else:
            for claim in claims:
                if not isinstance(claim, dict):
                    errors.append("claims entry must be an object")
                    continue
                for key in _CLAIM_REQUIRED:
                    if not claim.get(key):
                        errors.append(f"claim missing field: {key}")
    deliverables = contract.get("deliverables")
    if deliverables is not None:
        if not isinstance(deliverables, list):
            errors.append("deliverables must be a list")
        else:
            for d in deliverables:
                if not isinstance(d, dict):
                    errors.append("deliverables entry must be an object")
                    continue
                for key in _DELIVERABLE_REQUIRED:
                    if not d.get(key):
                        errors.append(f"deliverable missing field: {key}")
    references = contract.get("references")
    if references is not None:
        if not isinstance(references, list):
            errors.append("references must be a list")
        else:
            for ref in references:
                if isinstance(ref, dict) and not ref.get("id"):
                    errors.append("reference entry missing field: id")
    for key in ("acceptance_tests", "forbidden_proxies", "links", "uncertainty_markers"):
        value = contract.get(key)
        if value is not None and not isinstance(value, (list, dict)):
            errors.append(f"{key} must be a list or dict")
    # 0.9.8（P1-ENG-06）：引用完整性——ID 唯一、claim→deliverable/test 引用闭合、
    # deliverable path 安全（绝对路径/.. 逃逸）。draft=warning、final=error。
    integrity: list[str] = []
    claims = contract.get("claims") if isinstance(contract.get("claims"), list) else []
    deliverables = contract.get("deliverables") if isinstance(contract.get("deliverables"), list) else []
    tests = contract.get("acceptance_tests") if isinstance(contract.get("acceptance_tests"), list) else []
    deliverable_ids = {d.get("id") for d in deliverables
                       if isinstance(d, dict) and d.get("id")}
    test_ids = {t.get("id") for t in tests if isinstance(t, dict) and t.get("id")}
    for kind, items in (("claim", claims), ("deliverable", deliverables),
                        ("acceptance_test", tests)):
        seen: set = set()
        for item in items:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            if item["id"] in seen:
                integrity.append(f"duplicate {kind} id: {item['id']!r}")
            seen.add(item["id"])
    for claim in claims:
        if not isinstance(claim, dict):
            continue
        for ref in claim.get("deliverables") or []:
            if ref not in deliverable_ids:
                integrity.append(f"claim {claim.get('id')!r} dangling deliverable ref: {ref!r}")
        for ref in claim.get("acceptance_tests") or []:
            if ref not in test_ids:
                integrity.append(f"claim {claim.get('id')!r} dangling acceptance_test ref: {ref!r}")
    for d in deliverables:
        if not isinstance(d, dict):
            continue
        path = d.get("path")
        if isinstance(path, str) and path:
            p = Path(path)
            if p.is_absolute() or ".." in p.parts:
                integrity.append(f"deliverable {d.get('id')!r} unsafe path: {path!r}"
                                 f"（绝对路径/.. 逃逸）")
    if mode == "final":
        errors.extend(integrity)
    else:
        warnings.extend(integrity)
    return {
        "valid": not errors,
        "mode": mode,
        "schema_version": contract.get("schema_version"),
        "errors": errors,
        "warnings": warnings,
    }


def contract_alignment_summary(root: str | Path) -> dict:
    """claims ↔ deliverables / acceptance_tests 覆盖对齐（verify-work 用）。"""
    state = pc.read_state_json(root)
    contract = state.get("project_contract") if state else None
    if not isinstance(contract, dict):
        return {"exists": False, "claims": []}
    claims = contract.get("claims")
    deliverables = contract.get("deliverables")
    tests = contract.get("acceptance_tests")
    if not isinstance(claims, list):
        claims = []
    deliverable_ids = {d.get("id") for d in deliverables if isinstance(d, dict)} if isinstance(deliverables, list) else set()
    test_ids = {t.get("id") for t in tests if isinstance(t, dict)} if isinstance(tests, list) else set()
    rows = []
    for claim in claims:
        if not isinstance(claim, dict):
            continue
        claim_deliverables = [d for d in (claim.get("deliverables") or []) if d in deliverable_ids]
        claim_tests = [t for t in (claim.get("acceptance_tests") or []) if t in test_ids]
        uncovered_deliverables = [d for d in (claim.get("deliverables") or []) if d not in deliverable_ids]
        uncovered_tests = [t for t in (claim.get("acceptance_tests") or []) if t not in test_ids]
        rows.append({
            "claim_id": claim.get("id"),
            "statement": claim.get("statement"),
            "deliverables_covered": claim_deliverables,
            "deliverables_uncovered": uncovered_deliverables,
            "acceptance_tests_covered": claim_tests,
            "acceptance_tests_uncovered": uncovered_tests,
            # S2-7：complete = 声明项全部有覆盖（含无 uncovered）
            "complete": (bool(claim.get("deliverables")) and bool(claim.get("acceptance_tests"))
                         and not uncovered_deliverables and not uncovered_tests),
        })
    return {"exists": True, "claim_count": len(rows), "claims": rows}
