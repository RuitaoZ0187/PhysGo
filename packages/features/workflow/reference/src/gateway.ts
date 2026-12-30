/**
 * Fixed-op gateway to the PhysGo v1.1.0 Python engine.
 *
 * Read ops, owner-write bridges (clear_dirty / append_discussion), and fixed
 * phase CLI ops use fixed argv lists built by their methods and inject a
 * minimal environment. No shell is used; model/user input is limited to
 * validated workspace cwd, phase ids, enums, and bounded text. Project writes
 * are delegated to canonical engine owner primitives (project lock + WAL
 * barrier + validation + atomic commit); this gateway is not a second writer.
 */

import path from "node:path";
import {
	safeProjectRelativePath,
	validateDiscussionDate,
	validateDiscussionId,
	validateDiscussionNote,
	validateDiscussionStatus,
	validateDiscussionSummary,
	validateDiscussionType,
	validatePhaseDescription,
	validatePhaseQuery,
	validatePhaseSubtypes,
	validatePhaseType,
	validatePlanId,
} from "./preflight.ts";
import { validateRunPlanBudget } from "./config.ts";

// Static owner-write bridge: calls physgo.status_ops.clear_dirty. No
// model-supplied code/argv; only validated cwd/phase/expectedRevision are
// passed after the static script via sys.argv.
const CLEAR_DIRTY_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import status_ops",
	"root, phase, expected = sys.argv[2], sys.argv[3], int(sys.argv[4])",
	"print(json.dumps(status_ops.clear_dirty(root, phase, expected_revision=expected), ensure_ascii=False))",
].join("\n");

const DISCUSSION_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, phase = sys.argv[2], sys.argv[3]",
	"print(json.dumps({'parsed': context_ops.parse_phase_discussion_index(root, phase), 'metrics': context_ops.discussion_metrics(root, phase)}, ensure_ascii=False))",
].join("\n");

const REVIEW_PREFLIGHT_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import content_alignment, plan_id, plan_parser, status_ops",
	"root, phase = sys.argv[2], sys.argv[3]",
	"out = {}",
	"def canon(value):",
	"    try:",
	"        return plan_id.canonical(value)",
	"    except Exception:",
	"        return None",
	"try:",
	"    raw_plan = plan_parser.parse_phase_plan(root, phase)",
	"    declared = []",
	"    for item in (raw_plan.get('declared_plans') or [])[:100]:",
	"        c = canon(item) or item",
	"        if c not in declared:",
	"            declared.append(c)",
	"    sections = []",
	"    for sec in (raw_plan.get('plan_sections') or [])[:100]:",
	"        sid = canon(sec.get('id')) or sec.get('id')",
	"        sections.append({'id': sid, 'title': sec.get('title'), 'missing': (sec.get('missing') or [])[:20], 'criteria': (sec.get('criteria') or [])[:100]})",
	"    out['plan'] = {'parsed': bool(raw_plan.get('parsed')), 'file': raw_plan.get('file'), 'declaration_consistent': raw_plan.get('declaration_consistent'), 'type_decl': raw_plan.get('type_decl') or {}, 'declared_plans': declared, 'errors': (raw_plan.get('errors') or [])[:50], 'plan_sections': sections}",
	"except Exception as exc:",
	"    out['plan'] = {'parsed': False, 'errors': [type(exc).__name__ + ': ' + str(exc)], 'declared_plans': [], 'type_decl': {'primary_type': None, 'subtypes': None}, 'declaration_consistent': None, 'plan_sections': []}",
	"status = None",
	"status_error = None",
	"try:",
	"    status = status_ops.read_phase_status(root, phase)",
	"except Exception as exc:",
	"    status_error = type(exc).__name__ + ': ' + str(exc)",
	"out['phase_status_error'] = status_error",
	"canonical_status_plans = {}",
	"if isinstance(status, dict) and isinstance(status.get('plans'), dict):",
	"    for raw_key, raw_entry in status['plans'].items():",
	"        ckey = canon(raw_key)",
	"        if not ckey:",
	"            continue",
	"        if not isinstance(raw_entry, dict):",
	"            raw_entry = {}",
	"        if ckey not in canonical_status_plans or raw_key == ckey:",
	"            canonical_status_plans[ckey] = raw_entry",
	"checks = {}",
	"keys = set(out['plan'].get('declared_plans') or []) | set(canonical_status_plans.keys())",
	"for key in sorted(keys):",
	"    entry = canonical_status_plans.get(key) or {}",
	"    readiness = None",
	"    readiness_error = None",
	"    try:",
	"        readiness = status_ops.assessment_readiness(root, phase, key, entry)",
	"    except Exception as exc:",
	"        readiness_error = type(exc).__name__ + ': ' + str(exc)",
	"        readiness = {'ready': False, 'state': 'error', 'needs_recheck': False, 'details': [readiness_error]}",
	"    section_hash = None",
	"    section_hash_error = None",
	"    try:",
	"        section_hash = status_ops.plan_section_hash(root, phase, key)",
	"    except Exception as exc:",
	"        section_hash_error = type(exc).__name__ + ': ' + str(exc)",
	"    current_inputs_hash = None",
	"    current_inputs_hash_error = None",
	"    try:",
	"        current_inputs_hash = status_ops.content_review_inputs_hash(root, phase, key)",
	"    except Exception as exc:",
	"        current_inputs_hash_error = type(exc).__name__ + ': ' + str(exc)",
	"    checks[key] = {'readiness': readiness, 'readiness_error': readiness_error, 'plan_section_hash': section_hash, 'plan_section_hash_error': section_hash_error, 'content_review_inputs_hash': current_inputs_hash, 'content_review_inputs_hash_error': current_inputs_hash_error}",
	"out['plan_checks'] = checks",
	"try:",
	"    ca = content_alignment.check_phase(root, phase)",
	"except Exception as exc:",
	"    ca = {'status': 'error', 'findings': [{'check': 'content_alignment_error', 'level': 'blocker', 'detail': type(exc).__name__ + ': ' + str(exc)}], 'plans': {}}",
	"out['content_alignment'] = {'status': ca.get('status'), 'findings': (ca.get('findings') or [])[:100]}",
	"print(json.dumps(out, ensure_ascii=False))",
].join("\n");

const DISCUSSION_APPEND_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, phase, entry_json = sys.argv[2], sys.argv[3], sys.argv[4]",
	"entry = json.loads(entry_json)",
	"print(json.dumps(context_ops.append_discussion_entry(root, phase=phase, entry=entry, actor='physgo-agent'), ensure_ascii=False))",
].join("\n");

const DISCUSSION_SUPERSEDE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, phase, discussion_id, reason = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]",
	"print(json.dumps(context_ops.supersede_discussion_entry(root, phase=phase, discussion_id=discussion_id, reason=reason, actor='physgo-agent'), ensure_ascii=False))",
].join("\n");

const DISCUSSION_POINTER_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, phase, discussion_id, summary = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]",
	"print(json.dumps(context_ops.project_context_add_discussion_pointer(root, phase=phase, discussion_id=discussion_id, summary=summary), ensure_ascii=False))",
].join("\n");

const DISCUSSION_RAW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import context_ops, project_context as pc",
	"root, phase, date, rel = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    if not rel or rel.startswith('/') or chr(92) in rel or ':' in rel:",
	"        raise ValueError('invalid raw input path')",
	"    parts = rel.split('/')",
	"    if any(p in ('', '.', '..') for p in parts):",
	"        raise ValueError('invalid raw input path')",
	"    candidate = (root_path / rel).resolve()",
	"    candidate.relative_to(root_path)",
	"    if candidate.is_symlink() or not candidate.is_file():",
	"        raise ValueError('raw input must be a regular file inside project')",
	"    raw = candidate.read_bytes()",
	"    if len(raw) > 1048576:",
	"        raise ValueError('raw input exceeds 1MiB')",
	"    content = raw.decode('utf-8')",
	"    result = context_ops.write_authorized_discussion_raw(root_path, phase=phase, source=date, content=content, confirmed_by_user=True)",
	"    print(json.dumps(result, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'discussion_raw_invalid', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const ASSESSMENT_WRITE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import project_context as pc, status_ops",
	"root, phase, plan, rel = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    if not rel or rel.startswith('/') or chr(92) in rel or ':' in rel:",
	"        raise ValueError('invalid assessment input path')",
	"    parts = rel.split('/')",
	"    if any(p in ('', '.', '..') for p in parts):",
	"        raise ValueError('invalid assessment input path')",
	"    candidate = (root_path / rel).resolve()",
	"    candidate.relative_to(root_path)",
	"    if candidate.is_symlink() or not candidate.is_file():",
	"        raise ValueError('assessment input must be a regular file inside project')",
	"    raw = candidate.read_bytes()",
	"    if len(raw) > 262144:",
	"        raise ValueError('assessment input exceeds 256KiB')",
	"    data = json.loads(raw.decode('utf-8'))",
	"    if not isinstance(data, dict):",
	"        raise ValueError('assessment input must be a JSON object')",
	"    allowed = {'status', 'source', 'evidence', 'criteria', 'provisional', 'reviewed_by'}",
	"    unknown = sorted(set(data) - allowed)",
	"    if unknown:",
	"        raise ValueError('unknown assessment field: ' + unknown[0])",
	"    result = status_ops.write_assessment(root_path, phase, plan, status=data.get('status'), source=data.get('source'), evidence=data.get('evidence'), criteria=data.get('criteria'), provisional=data.get('provisional'), reviewed_by=data.get('reviewed_by'))",
	"    print(json.dumps(result, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'written': False, 'error_code': 'assessment_input_invalid', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const ASSESSMENT_WRITE_PAYLOAD_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import status_ops",
	"root, phase, plan, payload = sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])",
	"try:",
	"    r = status_ops.write_assessment(root, phase, plan, status=payload.get('status'), source=payload.get('source'), evidence=payload.get('evidence'), criteria=payload.get('criteria'), provisional=payload.get('provisional'), reviewed_by=payload.get('reviewed_by'))",
	"    r = dict(r or {})",
	"    if 'ok' not in r:",
	"        r['ok'] = r.get('written') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'assessment_write_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const CONTEXT_APPEND_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, phase, plan, entry = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]",
	"try:",
	"    r = context_ops.append_context_entry(root, phase=phase, plan=plan, entry=entry)",
	"    if isinstance(r, dict) and 'ok' not in r:",
	"        r['ok'] = r.get('appended') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'appended': False, 'error_code': 'context_append_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const CONTEXT_OVERVIEW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import context_ops",
	"root, text = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = context_ops.update_context_overview(root, text=text)",
	"    if isinstance(r, dict) and 'ok' not in r:",
	"        r['ok'] = r.get('updated') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'updated': False, 'error_code': 'context_overview_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const STATE_PATCH_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import state_ops",
	"root, pairs = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = state_ops.state_patch(root, pairs)",
	"    r = dict(r or {})",
	"    r.setdefault('ok', True)",
	"    r.setdefault('written', True)",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'state_patch_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const STATE_DECISION_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import state_ops",
	"root, phase, summary, rationale = sys.argv[2], (sys.argv[3] or None), sys.argv[4], sys.argv[5]",
	"try:",
	"    r = state_ops.state_add_decision(root, phase=phase, summary=summary, rationale=rationale)",
	"    r = dict(r or {})",
	"    r.setdefault('ok', True)",
	"    r.setdefault('written', True)",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'state_decision_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const STATE_SET_LIST_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import state_ops",
	"root, mode, items = sys.argv[2], sys.argv[3], json.loads(sys.argv[4])",
	"try:",
	"    if mode == 'open_questions':",
	"        r = state_ops.state_set_open_questions(root, items)",
	"    else:",
	"        r = state_ops.state_set_pending_todos(root, items)",
	"    r = dict(r or {})",
	"    r.setdefault('ok', True)",
	"    r.setdefault('written', True)",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'state_set_list_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const STATE_RECORD_SESSION_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import state_ops",
	"root, stopped_at, resume_file = sys.argv[2], sys.argv[3], sys.argv[4]",
	"try:",
	"    r = state_ops.state_record_session(root, stopped_at=stopped_at, resume_file=resume_file)",
	"    r = dict(r or {})",
	"    r.setdefault('ok', True)",
	"    r.setdefault('written', True)",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'state_record_session_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const RESULT_ADD_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = convention_ops.result_add(root, result_id=payload.get('id'), description=payload.get('description'), equation=payload.get('equation'), units=payload.get('units'), validity=payload.get('validity'), phase=payload.get('phase'), verified=bool(payload.get('verified')))",
	"    r = dict(r or {})",
	"    r.setdefault('ok', True)",
	"    r.setdefault('written', True)",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'result_add_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const DEFICIENCY_ADD_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import deficiency_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = deficiency_ops.add(root, symptom=payload.get('symptom'), expected=payload.get('expected'), actual=payload.get('actual'), evidence=payload.get('evidence'), phase=payload.get('phase'), plan=payload.get('plan'), impact=payload.get('impact') or '', code=payload.get('code') or '', status=payload.get('status') or 'candidate', source=payload.get('source') or 'save-work', attribution='unknown', surface=payload.get('surface') or '', repro=payload.get('repro') or '')",
	"    if isinstance(r, dict):",
	"        r = dict(r)",
	"        if 'ok' not in r:",
	"            r['ok'] = not bool(r.get('error'))",
	"        if 'written' not in r:",
	"            r['written'] = r.get('ok') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'deficiency_add_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const RECORD_CONTENT_REVIEW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import status_ops",
	"root, phase, plan, payload = sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])",
	"try:",
	"    if payload.get('summary_md') is not None and payload.get('scope') is None and payload.get('snapshot_id') is None:",
	"        payload['scope'] = status_ops.canonical_review_scope(root, phase, plan)",
	"    r = status_ops.record_content_review(root, phase, plan, status=payload.get('status'), reviewer=payload.get('reviewer'), inputs_hash=payload.get('inputs_hash'), findings=payload.get('findings'), exemptions=payload.get('exemptions'), summary_title=payload.get('summary_title'), summary_md=payload.get('summary_md'), entry=payload.get('entry') or '', scope=payload.get('scope'), snapshot_id=payload.get('snapshot_id'))",
	"    r = dict(r or {})",
	"    if 'ok' not in r:",
	"        r['ok'] = r.get('written') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'content_review_record_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const CONTENT_REVIEW_SNAPSHOT_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import review_snapshot",
	"root, phase, plan, payload = sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])",
	"try:",
	"    body = {'summary_title': payload.get('summary_title') or '', 'summary_md': payload.get('summary_md') or '', 'entry': payload.get('entry') or ''}",
	"    include = payload.get('include')",
	"    r = review_snapshot.create_review_snapshot(root, phase=phase, plan=plan, payload=body, include=include)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except review_snapshot.ReviewSnapshotError as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': getattr(exc, 'error_code', None) or 'review_snapshot_invalid', 'error': str(exc)[:500]}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'review_snapshot_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const CLOSE_PLAN_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import status_ops",
	"root, phase, plan, payload = sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])",
	"try:",
	"    r = status_ops.close_plan(root, phase, plan, summary_title=payload.get('summary_title'), summary_md=payload.get('summary_md'), entry=payload.get('entry') or '', evidence_paths=payload.get('evidence_paths'), snapshot_id=payload.get('snapshot_id'), expected_revision=payload.get('expected_revision'))",
	"    r = dict(r or {})",
	"    if 'ok' not in r:",
	"        r['ok'] = r.get('written') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'close_plan_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const APPLY_PHASE_ACCEPTANCE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import status_ops",
	"root, phase, accepted = sys.argv[2], sys.argv[3], sys.argv[4] == 'true'",
	"try:",
	"    r = status_ops.apply_phase_acceptance(root, phase, accepted=accepted)",
	"    r = dict(r or {})",
	"    if 'ok' not in r:",
	"        r['ok'] = r.get('written') is True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'phase_acceptance_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const CONTRACT_VALIDATE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import contract_ops, project_context as pc",
	"root, rel, mode = sys.argv[2], sys.argv[3], sys.argv[4]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    parts = rel.split('/')",
	"    if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in parts):",
	"        raise ValueError('invalid contract path')",
	"    candidate = (root_path / rel).resolve()",
	"    candidate.relative_to(root_path)",
	"    if candidate.is_symlink() or not candidate.is_file():",
	"        raise ValueError('contract input must be a regular file inside project')",
	"    r = contract_ops.contract_validate(str(candidate), mode=mode)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'valid': False, 'error_code': 'contract_validate_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const CONTRACT_SET_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import contract_ops, project_context as pc, state_ops",
	"root, rel, mode = sys.argv[2], sys.argv[3], sys.argv[4]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    parts = rel.split('/')",
	"    if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in parts):",
	"        raise ValueError('invalid contract path')",
	"    candidate = (root_path / rel).resolve()",
	"    candidate.relative_to(root_path)",
	"    if candidate.is_symlink() or not candidate.is_file():",
	"        raise ValueError('contract input must be a regular file inside project')",
	"    validation = contract_ops.contract_validate(str(candidate), mode=mode)",
	"    if not isinstance(validation, dict) or validation.get('valid') is not True:",
	"        errors = validation.get('errors') if isinstance(validation, dict) else ['invalid contract']",
	"        print(json.dumps({'ok': False, 'valid': False, 'error_code': 'contract_invalid', 'error': 'contract validation failed: ' + '; '.join(str(x) for x in (errors or [])[:5]), 'errors': errors or []}, ensure_ascii=False))",
	"    else:",
	"        r = state_ops.state_set_project_contract(root_path, str(candidate))",
	"        out = dict(r or {})",
	"        out['ok'] = True",
	"        out['validation'] = {'valid': True, 'mode': mode, 'warnings': validation.get('warnings') or []}",
	"        print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'contract_set_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const CONTRACT_SUMMARY_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import contract_ops",
	"root = sys.argv[2]",
	"try:",
	"    r = contract_ops.contract_alignment_summary(root)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'contract_summary_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const CONVENTION_LIST_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root = sys.argv[2]",
	"try:",
	"    r = convention_ops.convention_list(root)",
	"    v = convention_ops.convention_vocabulary(root)",
	"    out = dict(r or {})",
	"    out['vocabulary'] = v.get('vocabulary') or {}",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'convention_list_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const CONVENTION_SET_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root, key, value = sys.argv[2], sys.argv[3], sys.argv[4]",
	"try:",
	"    r = convention_ops.convention_set(root, key, value)",
	"    out = dict(r or {})",
	"    if 'ok' not in out:",
	"        out['ok'] = not bool(out.get('error'))",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    out = {'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'convention_set_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}",
	"    print(json.dumps(out, ensure_ascii=False))",
].join("\n");

const HEALTH_FIX_PREVIEW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import misc_ops",
	"root = sys.argv[2]",
	"try:",
	"    r = misc_ops.health_check(root, fix=True)",
	"    if isinstance(r, dict):",
	"        r['ok'] = not bool(r.get('error_code'))",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'valid': False, 'error_code': 'health_fix_preview_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const HEALTH_FIX_APPLY_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import misc_ops",
	"root, token = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = misc_ops.health_check(root, fix=True, confirm=token)",
	"    if isinstance(r, dict):",
	"        r['ok'] = bool(r.get('fix_applied') is True and not r.get('error_code'))",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'valid': False, 'error_code': 'health_fix_apply_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const REVIEW_STATUS_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, review_ops",
	"root, rel = sys.argv[2], sys.argv[3]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"        raise ValueError('review path must be a safe project-relative path')",
	"    target = (root_path / rel).resolve()",
	"    target.relative_to(root_path)",
	"    if target.is_symlink() or not target.is_dir():",
	"        raise review_ops.ReviewUsageError('review path must be a directory inside project')",
	"    r = review_ops.review_status(str(target))",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or ('review_usage_error' if type(exc).__name__ == 'ReviewUsageError' else 'review_status_failed')",
	"    print(json.dumps({'ok': False, 'valid': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const REVIEW_VALIDATE_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, review_ops",
	"root, rel, response_flag = sys.argv[2], sys.argv[3], sys.argv[4] == 'true'",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"        raise ValueError('review path must be a safe project-relative path')",
	"    target = (root_path / rel).resolve()",
	"    target.relative_to(root_path)",
	"    if target.is_symlink() or not target.is_dir():",
	"        raise review_ops.ReviewUsageError('review path must be a directory inside project')",
	"    r = review_ops.review_validate(str(target), response=(response_flag or None))",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or ('review_usage_error' if type(exc).__name__ == 'ReviewUsageError' else 'review_validate_failed')",
	"    print(json.dumps({'ok': False, 'valid': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PHASE_RESOLVE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import phase_ops",
	"root, query = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = phase_ops.phase_resolve(root, query)",
	"    out = dict(r or {})",
	"    if out.get('error') and not out.get('phase_number'):",
	"        print(json.dumps({'ok': False, 'error_code': 'phase_resolve_failed', 'error': str(out.get('error'))[:500]}, ensure_ascii=False))",
	"    else:",
	"        out['ok'] = True",
	"        print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'phase_resolve_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PHASE_REFS_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import phase_ops",
	"root, query = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = phase_ops.phase_refs(root, query)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'phase_refs_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PHASE_NEXT_DECIMAL_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import phase_ops",
	"root, query = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = phase_ops.phase_next_decimal(root, query)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'phase_next_decimal_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const REVIEW_SNAPSHOT_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, review_snapshot",
	"root, snapshot_id = sys.argv[2], sys.argv[3]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    snap = review_snapshot.load_review_snapshot(root_path, snapshot_id)",
	"    cov = review_snapshot.validate_review_coverage(root_path, snap.get('phase'), snap.get('plan'), snapshot_id)",
	"    print(json.dumps({'ok': True, 'snapshot': snap, 'coverage': cov}, ensure_ascii=False))",
	"except review_snapshot.ReviewSnapshotError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'review_snapshot_invalid', 'error': str(exc)[:500]}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'review_snapshot_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PROOF_VALIDATE_PY = [
	"import json, os, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, proof_ops",
	"root, rel = sys.argv[2], sys.argv[3]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"        raise ValueError('proof path must be a safe project-relative path')",
	"    target = (root_path / rel).resolve()",
	"    target.relative_to(root_path)",
	"    if target.is_symlink() or not target.is_file():",
	"        raise ValueError('proof path must be a regular file inside project')",
	"    os.chdir(root_path)",
	"    r = proof_ops.proof_validate(rel)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'valid': False, 'error_code': 'proof_validate_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const RESULT_PERSIST_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root, result_id = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = convention_ops.result_persist(root, result_id)",
	"    out = dict(r or {})",
	"    out['ok'] = bool(out.get('ok') is True)",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except ValueError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'result_not_found', 'error': str(exc)[:500]}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'result_persist_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PROOF_SKELETON_PY = [
	"import json, os, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, proof_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    rel = payload.get('output')",
	"    if not isinstance(rel, str) or not rel or rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"        raise ValueError('proof output must be a safe project-relative path')",
	"    target = (root_path / rel).resolve()",
	"    target.relative_to(root_path)",
	"    if target.is_symlink() or target.exists():",
	"        raise ValueError('proof output must not already exist')",
	"    os.chdir(root_path)",
	"    r = proof_ops.proof_skeleton(claim_id=payload.get('claim_id'), claim_text=payload.get('claim_text'), status=payload.get('status'), output=rel, write=True, force=False)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    out['output'] = rel",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or 'proof_skeleton_failed'",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PROOF_FINALIZE_PY = [
	"import json, os, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, proof_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    for field in ('path', 'proof_artifact_path'):",
	"        rel = payload.get(field)",
	"        if not isinstance(rel, str) or not rel or rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"            raise ValueError(field + ' must be a safe project-relative path')",
	"        target = (root_path / rel).resolve()",
	"        target.relative_to(root_path)",
	"        if target.is_symlink() or not target.is_file():",
	"            raise ValueError(field + ' must be a regular file inside project')",
	"    os.chdir(root_path)",
	"    r = proof_ops.proof_finalize(payload.get('path'), claim_id=payload.get('claim_id'), claim_text=payload.get('claim_text'), proof_artifact_path=payload.get('proof_artifact_path'))",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or 'proof_finalize_failed'",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const DOCS_AUDIT_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import doc_ops",
	"root, full = sys.argv[2], sys.argv[3] == 'true'",
	"try:",
	"    r = doc_ops.docs_audit(root, full=full)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    out['items'] = (out.get('items') or [])[:100]",
	"    out['notes'] = [str(x)[:500] for x in (out.get('notes') or [])[:20]]",
	"    out['unchecked'] = (out.get('unchecked') or [])[:50]",
	"    out['truncated_items'] = len(r.get('items') or []) > 100 if isinstance(r, dict) else False",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'docs_audit_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const RESULT_SHOW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root, result_id = sys.argv[2], (sys.argv[3] or None)",
	"try:",
	"    r = convention_ops.result_show(root, result_id)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'result_show_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const RESULT_SEARCH_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import convention_ops",
	"root, term = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = convention_ops.result_search(root, term)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'result_search_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const ROADMAP_ANALYZE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import doc_ops",
	"root = sys.argv[2]",
	"try:",
	"    r = doc_ops.roadmap_analyze(root)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'roadmap_analyze_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const DOCS_STATUS_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import doc_ops",
	"root = sys.argv[2]",
	"try:",
	"    r = doc_ops.docs_status(root)",
	"    out = dict(r or {})",
	"    out['ok'] = bool(out.get('ok', True))",
	"    out['notes'] = [str(x)[:500] for x in (out.get('notes') or [])[:20]]",
	"    out['unchecked'] = (out.get('unchecked') or [])[:50]",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'docs_status_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const DEFICIENCY_REPORT_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import deficiency_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = deficiency_ops.report(root, since=payload.get('since'))",
	"    out = dict(r or {})",
	"    root_path = Path(root).resolve()",
	"    def rel(value):",
	"        try:",
	"            return str(Path(value).resolve().relative_to(root_path))",
	"        except Exception:",
	"            return Path(value).name",
	"    if isinstance(out.get('roots'), list):",
	"        out['roots'] = [rel(item) for item in out['roots']]",
	"    for entry in out.get('entries') or []:",
	"        if isinstance(entry, dict) and isinstance(entry.get('path'), str):",
	"            entry['path'] = rel(entry['path'])",
	"    out['ok'] = bool(out.get('ok', True))",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or 'deficiency_report_failed'",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const DOCS_PREVIEW_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"import re",
	"from collections.abc import Mapping",
	"from pathlib import Path",
	"from physgo import doc_ops, docs_edit_ops, project_context as pc",
	"if hasattr(doc_ops, 'classify_path'):",
	"    _orig_classify = doc_ops.classify_path",
	"    def _classify_compat(root, relpath):",
	"        _r = _orig_classify(root, relpath)",
	"        _d = _r if isinstance(_r, Mapping) else (_r.to_dict() if hasattr(_r, 'to_dict') else _r)",
	"        if isinstance(_d, dict) and _d.get('class') == 'unknown' and re.match(r'^PhysGo/[^/]+[.]md$', relpath):",
	"            _rec = doc_ops.DocClassification(path=relpath, class_='living_doc', role='living_doc', artifact_role='living_doc', scope_level='project', owner='part2', route='docs-preview')",
	"            _rec.reasons = list(_d.get('reasons') or []) + ['compat_v1_1_0_physgo_top_level_living_doc']",
	"            _rec.bytes = _d.get('bytes'); _rec.lines = _d.get('lines'); _rec.sha256 = _d.get('sha256')",
	"            _rec.missing_refs = list(_d.get('missing_refs') or [])",
	"            _rec.unknowns = list(_d.get('unknowns') or [])",
	"            _rp = Path(root).resolve()",
	"            try:",
	"                _rec.inbound_refs = doc_ops._inbound_refs(_rp, relpath)",
	"            except Exception:",
	"                _rec.inbound_refs = ['compat_inbound_probe_failed']",
	"            try:",
	"                _ae = doc_ops._accepted_evidence_paths(_rp)",
	"            except Exception:",
	"                _ae = set()",
	"            doc_ops._finish_editability(_rec, _ae, relpath, root)",
	"            return _rec.to_dict()",
	"        return _d",
	"    doc_ops.classify_path = _classify_compat",
	"root, file_rel, op_rel = sys.argv[2], sys.argv[3], sys.argv[4]",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    for rel in (file_rel, op_rel):",
	"        if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"            raise ValueError('invalid docs path')",
	"    file_path = (root_path / file_rel).resolve()",
	"    file_path.relative_to(root_path)",
	"    op_path = (root_path / op_rel).resolve()",
	"    op_path.relative_to(root_path)",
	"    if op_path.is_symlink() or not op_path.is_file():",
	"        raise ValueError('operation file must be a regular file inside project')",
	"    raw = op_path.read_bytes()",
	"    if len(raw) > 1048576:",
	"        raise ValueError('operation JSON exceeds 1MiB')",
	"    operation = json.loads(raw.decode('utf-8'))",
	"    if not isinstance(operation, dict):",
	"        raise ValueError('operation JSON must be an object')",
	"    candidate = docs_edit_ops.preview_candidate(root_path, file=file_rel, operation=operation)",
	"    print(json.dumps({'ok': True, 'candidate': candidate, 'operationJson': json.dumps(operation, ensure_ascii=False)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'docs_preview_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const DOCS_APPLY_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"import re",
	"from collections.abc import Mapping",
	"from pathlib import Path",
	"from physgo import doc_ops, docs_edit_ops",
	"if hasattr(doc_ops, 'classify_path'):",
	"    _orig_classify = doc_ops.classify_path",
	"    def _classify_compat(root, relpath):",
	"        _r = _orig_classify(root, relpath)",
	"        _d = _r if isinstance(_r, Mapping) else (_r.to_dict() if hasattr(_r, 'to_dict') else _r)",
	"        if isinstance(_d, dict) and _d.get('class') == 'unknown' and re.match(r'^PhysGo/[^/]+[.]md$', relpath):",
	"            _rec = doc_ops.DocClassification(path=relpath, class_='living_doc', role='living_doc', artifact_role='living_doc', scope_level='project', owner='part2', route='docs-preview')",
	"            _rec.reasons = list(_d.get('reasons') or []) + ['compat_v1_1_0_physgo_top_level_living_doc']",
	"            _rec.bytes = _d.get('bytes'); _rec.lines = _d.get('lines'); _rec.sha256 = _d.get('sha256')",
	"            _rec.missing_refs = list(_d.get('missing_refs') or [])",
	"            _rec.unknowns = list(_d.get('unknowns') or [])",
	"            _rp = Path(root).resolve()",
	"            try:",
	"                _rec.inbound_refs = doc_ops._inbound_refs(_rp, relpath)",
	"            except Exception:",
	"                _rec.inbound_refs = ['compat_inbound_probe_failed']",
	"            try:",
	"                _ae = doc_ops._accepted_evidence_paths(_rp)",
	"            except Exception:",
	"                _ae = set()",
	"            doc_ops._finish_editability(_rec, _ae, relpath, root)",
	"            return _rec.to_dict()",
	"        return _d",
	"    doc_ops.classify_path = _classify_compat",
	"root, file_rel, operation_json, expected_sha, preview_id, quote, confirmed_at = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], sys.argv[7], sys.argv[8]",
	"try:",
	"    operation = json.loads(operation_json)",
	"    _orig_policy = docs_edit_ops.part2_policy_check",
	"    def _policy_compat(preview):",
	"        return _orig_policy(root, getattr(preview, 'relpath', file_rel), preview=preview)",
	"    docs_edit_ops.part2_policy_check = _policy_compat",
	"    import dataclasses",
	"    from physgo import section_ops",
	"    _orig_apply_change = section_ops.apply_change",
	"    _rootp = Path(root).resolve()",
	"    def _rel_meta(value):",
	"        if not isinstance(value, dict):",
	"            return value",
	"        out = dict(value)",
	"        p = out.get('path')",
	"        if isinstance(p, str):",
	"            try:",
	"                out['path'] = Path(p).resolve().relative_to(_rootp).as_posix()",
	"            except Exception:",
	"                pass",
	"        return out",
	"    def _apply_change_compat(root_arg, preview, **kw):",
	"        res = _orig_apply_change(root_arg, preview, **kw)",
	"        return dataclasses.replace(res, backup=_rel_meta(getattr(res, 'backup', None)), log=_rel_meta(getattr(res, 'log', None)))",
	"    section_ops.apply_change = _apply_change_compat",
	"    r = docs_edit_ops.apply(root, file=file_rel, operation=operation, expected_sha256=expected_sha, preview_id=preview_id, user_quote=quote, user_confirmed_at=confirmed_at, source='user')",
	"    out = dict(r or {})",
	"    if 'ok' not in out:",
	"        out['ok'] = bool(out.get('written') is True)",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': getattr(exc, 'error_code', None) or 'docs_apply_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const GIT_PRE_CHECK_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import git_ops, project_context as pc",
	"files = json.loads(sys.argv[3])",
	"try:",
	"    root = Path(pc.find_project_root(sys.argv[2]) or sys.argv[2]).resolve()",
	"    r = git_ops.git_pre_check(root, files)",
	"    out = dict(r or {})",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'git_pre_check_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

export const GIT_COMMIT_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import git_ops, project_context as pc",
	"message, files = sys.argv[3], json.loads(sys.argv[4])",
	"try:",
	"    root = Path(pc.find_project_root(sys.argv[2]) or sys.argv[2]).resolve()",
	"    r = git_ops.git_commit(root, message, files)",
	"    out = dict(r or {})",
	"    out['ok'] = bool(out.get('committed') is True)",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    msg = (type(exc).__name__ + ': ' + str(exc)).replace(str(Path(pc.find_project_root(sys.argv[2]) or sys.argv[2]).resolve()), '<project>')",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': 'git_commit_failed', 'error': msg[:500]}, ensure_ascii=False))",
].join("\n");

const PROJECT_INIT_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, project_ops",
	"cwd, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    base = Path(pc.find_project_root(cwd) or cwd).resolve()",
	"    rel = payload.get('dir')",
	"    if not isinstance(rel, str) or not rel or rel.startswith('/') or chr(92) in rel or ':' in rel or any(part in ('', '.', '..') for part in rel.split('/')):",
	"        raise ValueError('project dir must be a safe relative directory inside workspace')",
	"    target = (base / rel).resolve()",
	"    target.relative_to(base)",
	"    if target == base:",
	"        raise ValueError('project dir must be a subdirectory of the workspace')",
	"    if target.is_symlink():",
	"        raise ValueError('project dir must not be a symlink')",
	"    if target.exists() and (not target.is_dir() or any(target.iterdir())):",
	"        raise ValueError('project dir must be absent or an empty directory')",
	"    r = project_ops.project_init(str(target), name=payload.get('name'), mode=payload.get('mode'), git=bool(payload.get('git')))",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    out['dir'] = rel",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or ('project_init_invalid' if isinstance(exc, ValueError) else 'project_init_failed')",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const PROJECT_IGNORE_PREVIEW_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, project_ops",
	"cwd = sys.argv[2]",
	"root = None",
	"try:",
	"    found = pc.find_project_root(cwd)",
	"    if not found:",
	"        raise ValueError('not a PhysGo project')",
	"    root = Path(found).resolve()",
	"    r = project_ops.ensure_ignore(root, dry_run=True)",
	"    out = dict(r or {})",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    msg = type(exc).__name__ + ': ' + str(exc)",
	"    if root is not None:",
	"        msg = msg.replace(str(root), '<project>')",
	"    code = getattr(exc, 'error_code', None) or ('project_ignore_invalid' if isinstance(exc, ValueError) else 'project_ignore_failed')",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': msg[:500]}, ensure_ascii=False))",
].join("\n");

const PROJECT_ENSURE_IGNORE_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import project_context as pc, project_ops",
	"cwd, payload = sys.argv[2], json.loads(sys.argv[3])",
	"root = None",
	"try:",
	"    found = pc.find_project_root(cwd)",
	"    if not found:",
	"        raise ValueError('not a PhysGo project')",
	"    root = Path(found).resolve()",
	"    expected = payload.get('previewId')",
	"    preview = project_ops.ensure_ignore(root, dry_run=True)",
	"    if not preview.get('ok') or preview.get('preview_id') != expected:",
	"        print(json.dumps({'ok': False, 'error_code': 'ignore_preview_mismatch', 'error': 'previewId does not match current .gitignore state; run workflow_read op=project_ignore_preview again'}, ensure_ascii=False))",
	"    else:",
	"        r = project_ops.ensure_ignore(root, dry_run=False)",
	"        out = dict(r or {})",
	"        out['ok'] = True",
	"        print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    msg = type(exc).__name__ + ': ' + str(exc)",
	"    if root is not None:",
	"        msg = msg.replace(str(root), '<project>')",
	"    code = getattr(exc, 'error_code', None) or ('project_ignore_invalid' if isinstance(exc, ValueError) else 'project_ignore_failed')",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': code, 'error': msg[:500]}, ensure_ascii=False))",
].join("\n");

const SERVER_PLAN_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import project_context as pc, server_gate",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    for field in ('payload_root', 'local'):",
	"        if isinstance(payload.get(field), str):",
	"            rel = payload[field]",
	"            if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"                raise ValueError(field + ' must be a safe project-relative path')",
	"            candidate = (root_path / rel).resolve()",
	"            candidate.relative_to(root_path)",
	"            payload[field] = str(candidate)",
	"    r = server_gate.plan_command(root_path, payload)",
	"    print(json.dumps({'ok': True, 'plan': r, 'planJson': json.dumps(r, ensure_ascii=False, separators=(',', ':'))}, ensure_ascii=False))",
	"except server_gate.GateError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': exc.code, 'error': exc.detail, 'denied_codes': [exc.code], 'exit_code': getattr(exc, 'exit_code', 2)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'server_plan_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const SERVER_APPROVE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import server_exec, server_gate",
	"root, plan_json, expected, quote, approved_at = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]",
	"try:",
	"    plan = json.loads(plan_json)",
	"    if not isinstance(plan, dict):",
	"        raise ValueError('plan must be a JSON object')",
	"    if plan.get('plan_sha256') != expected:",
	"        print(json.dumps({'ok': False, 'error_code': 'E_ARCHIVE_PLAN_HASH_MISMATCH', 'error': 'plan_sha256 does not match cached plan'}, ensure_ascii=False))",
	"    else:",
	"        kwargs = {}",
	"        if approved_at:",
	"            kwargs['approved_at'] = approved_at",
	"        r = server_exec.approve_plan(root, plan, quote, **kwargs)",
	"        out = dict(r or {})",
	"        if 'ok' not in out:",
	"            out['ok'] = bool(out.get('approved') is True)",
	"        print(json.dumps(out, ensure_ascii=False))",
	"except server_gate.GateError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': exc.code, 'error': exc.detail, 'denied_codes': [exc.code], 'exit_code': getattr(exc, 'exit_code', 2)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'server_approve_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const SERVER_STATUS_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import server_ops",
	"root, bundle_id = sys.argv[2], (sys.argv[3] or None)",
	"try:",
	"    r = server_ops.server_status(root, bundle_id=bundle_id)",
	"    if isinstance(r, dict):",
	"        r['ok'] = not bool(r.get('error'))",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'schema_version': 1, 'command': 'server status', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const SERVER_CHECK_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import server_ops",
	"root, bundle_id = sys.argv[2], sys.argv[3]",
	"try:",
	"    r = server_ops.server_check(root, bundle_id)",
	"    if isinstance(r, dict):",
	"        r['ok'] = not bool(r.get('error'))",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'schema_version': 1, 'command': 'server check', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const RUN_PLAN_UPDATE_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import archive_tx, atomic_io, project_context as pc, run_plan_ops, section_ops, tx_lock, wal_guard",
	"root, plan_key, patch = sys.argv[2], sys.argv[3], json.loads(sys.argv[4])",
	"budget = json.loads(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else {}",
	"try:",
	"    root_path = Path(root).resolve()",
	"    resolved = run_plan_ops.resolve(root_path, plan_key)",
	"    if not resolved.get('ok'):",
	"        print(json.dumps({'ok': False, 'error_code': resolved.get('error_code') or 'run_plan_not_found', 'error': (resolved.get('errors') or ['run-plan resolve failed'])[0], 'errors': resolved.get('errors') or []}, ensure_ascii=False))",
	"    else:",
	"        status = run_plan_ops.status(root_path, plan_key, git_probe=False)",
	"        if not status.get('ok') or status.get('blocking'):",
	"            print(json.dumps({'ok': False, 'error_code': status.get('error_code') or 'run_plan_blocked', 'error': 'run-plan status is blocked/drifted; reconcile before updating', 'errors': status.get('errors') or [], 'drift': status.get('drift') or []}, ensure_ascii=False))",
	"        else:",
	"            state_rel = f\"{status['run_dir']}/{run_plan_ops.RUN_STATE_NAME}\"",
	"            state_path = root_path / state_rel",
	"            state = json.loads(state_path.read_text(encoding='utf-8'))",
	"            if not isinstance(state, dict):",
	"                raise ValueError('RUN-STATE must be object')",
	"            if 'cursor' in patch:",
	"                cur = dict(state.get('cursor') or {})",
	"                cur.update(patch['cursor'])",
	"                if cur.get('kind') not in ('plan', 'code', 'derivation', 'mixed'):",
	"                    raise ValueError('invalid cursor.kind')",
	"                if cur.get('state') not in ('not_started', 'in_progress', 'review_pending', 'done', 'blocked'):",
	"                    raise ValueError('invalid cursor.state')",
	"                state['cursor'] = cur",
	"            if 'dispatch' in patch:",
	"                d = patch['dispatch']",
	"                dispatches = state.setdefault('dispatches', [])",
	"                if not isinstance(dispatches, list):",
	"                    raise ValueError('dispatches must be list')",
	"                existing = next((item for item in dispatches if isinstance(item, dict) and item.get('child_id') == d.get('child_id')), None)",
	"                if existing is None:",
	"                    if d.get('state') not in ('running', 'settled', 'failed', 'abandoned'):",
	"                        raise ValueError('invalid dispatch.state')",
	"                    if not d.get('slot') or not d.get('task'):",
	"                        raise ValueError('new dispatch requires slot and task')",
	"                    existing = {}",
	"                    dispatches.append(existing)",
	"                else:",
	"                    if d.get('state') is not None and d.get('state') not in ('running', 'settled', 'failed', 'abandoned'):",
	"                        raise ValueError('invalid dispatch.state')",
	"                    old_state = existing.get('state')",
	"                    new_state = d.get('state')",
	"                    if old_state == 'abandoned' and new_state not in (None, 'abandoned'):",
	"                        exc = ValueError('abandoned dispatch cannot be reopened or settled by a late result; create a new dispatch')",
	"                        exc.error_code = 'dispatch_late_result_isolated'",
	"                        raise exc",
	"                    if old_state == 'failed' and new_state in ('running', 'settled'):",
	"                        exc = ValueError('failed dispatch cannot become running/settled by a late result; create a new dispatch')",
	"                        exc.error_code = 'dispatch_late_result_isolated'",
	"                        raise exc",
	"                    if old_state == 'settled' and new_state in ('running', 'failed', 'abandoned'):",
	"                        raise ValueError('settled dispatch is terminal; state regression rejected')",
	"                for key, value in d.items():",
	"                    if value is not None:",
	"                        existing[key] = value",
	"            if budget:",
	"                dispatches_now = state.get('dispatches') or []",
	"                max_dispatches = budget.get('maxDispatches')",
	"                if max_dispatches is not None and len(dispatches_now) > max_dispatches:",
	"                    exc = ValueError(f'dispatch count {len(dispatches_now)} exceeds runPlanBudget.maxDispatches={max_dispatches}')",
	"                    exc.error_code = 'run_plan_budget_exceeded'",
	"                    raise exc",
	"                running_now = [item.get('child_id') for item in dispatches_now if isinstance(item, dict) and item.get('state') == 'running']",
	"                max_running = budget.get('maxRunning')",
	"                if max_running is not None and len(running_now) > max_running:",
	"                    exc = ValueError(f'running dispatches {len(running_now)} exceeds runPlanBudget.maxRunning={max_running}')",
	"                    exc.error_code = 'run_plan_budget_exceeded'",
	"                    raise exc",
	"            if 'checkpoint' in patch:",
	"                cp = patch['checkpoint']",
	"                checks = state.setdefault('checkpoints', [])",
	"                if not isinstance(checks, list):",
	"                    raise ValueError('checkpoints must be list')",
	"                checks.append(cp)",
	"            if 'delivery' in patch:",
	"                deliv = dict(state.get('delivery') or {})",
	"                deliv.update(patch['delivery'])",
	"                if deliv.get('status') not in ('in_progress', 'awaiting_acceptance', 'incomplete', 'blocked'):",
	"                    raise ValueError('invalid delivery.status')",
	"                state['delivery'] = deliv",
	"            report_rel = None",
	"            report_content = None",
	"            report = patch.get('report')",
	"            if isinstance(report, dict):",
	"                content = report.get('content')",
	"                if not isinstance(content, str) or not content.strip():",
	"                    raise ValueError('report.content must be non-empty string')",
	"                if report.get('delivery_status') is not None and report.get('delivery_status') not in ('in_progress', 'awaiting_acceptance', 'incomplete', 'blocked'):",
	"                    raise ValueError('invalid report.delivery_status')",
	"                report_rel = f\"{status['run_dir']}/{run_plan_ops.RUN_REPORT_NAME}\"",
	"                report_content = content if content.endswith('\\n') else content + '\\n'",
	"                deliv = dict(state.get('delivery') or {})",
	"                deliv['report'] = report_rel",
	"                if report.get('delivery_status') is not None:",
	"                    deliv['status'] = report.get('delivery_status')",
	"                state['delivery'] = deliv",
	"            if pc.project_mode(root_path) == 'free':",
	"                v_errors, v_warnings = [], []",
	"                for entry in (state.get('dispatches') or []):",
	"                    if not isinstance(entry, dict) or not entry.get('child_id') or not entry.get('slot') or not entry.get('task'):",
	"                        v_errors.append('dispatch_entry_invalid')",
	"                        continue",
	"                    if entry.get('state') not in ('running', 'settled', 'failed', 'abandoned'):",
	"                        v_errors.append('dispatch_state_invalid')",
	"                    r = run_plan_ops.validate_dispatch_entry(entry, final_close=False)",
	"                    v_errors.extend(str(x) for x in r)",
	"                    v_warnings.extend(getattr(r, 'warnings', []) or [])",
	"                validation = {'errors': v_errors, 'warnings': v_warnings}",
	"            else:",
	"                validation = run_plan_ops.validate_run_state_dispatches(state)",
	"            delivery = state.get('delivery') if isinstance(state.get('delivery'), dict) else {}",
	"            running_ids = [str(item.get('child_id')) for item in (state.get('dispatches') or []) if isinstance(item, dict) and item.get('state') == 'running'] if delivery.get('status') == 'awaiting_acceptance' else []",
	"            if running_ids:",
	"                print(json.dumps({'ok': False, 'error_code': 'run_plan_dispatch_still_running', 'error': 'cannot enter awaiting_acceptance with running dispatches: ' + ','.join(running_ids), 'running': running_ids}, ensure_ascii=False))",
	"            elif validation.get('errors'):",
	"                print(json.dumps({'ok': False, 'error_code': 'run_plan_state_invalid', 'error': 'RUN-STATE validation: ' + '; '.join(validation['errors']), 'errors': validation['errors'], 'warnings': validation.get('warnings') or []}, ensure_ascii=False))",
	"            else:",
	"                if report_content is not None:",
	"                    section_ops.write_owner_bytes(root_path, relpath=report_rel, data=report_content.encode('utf-8'), operation='write_run_report', target='run_report', actor='run_plan_ops', plan_id_value=plan_key)",
	"                section_ops.write_owner_bytes(root_path, relpath=state_rel, data=(json.dumps(state, ensure_ascii=False, indent=2) + '\\n').encode('utf-8'), operation='update_run_state', target='run_state', actor='run_plan_ops', plan_id_value=plan_key)",
	"                print(json.dumps({'ok': True, 'plan_key': plan_key, 'run_dir': status['run_dir'], 'state': state, 'report': report_rel, 'warnings': validation.get('warnings') or []}, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or 'run_plan_update_failed'",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const BRIEF_STATUS_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import brief_ops",
	"root, brief_id = sys.argv[2], sys.argv[3]",
	"def summary(record, brief_id):",
	"    keys = ('plan', 'purpose', 'role', 'task_mode', 'template_version', 'criterion', 'dispatch_mode', 'review_mode', 'milestone_risk', 'created_at', 'expires_at', 'consumed', 'consumed_at')",
	"    out = {'brief_id': brief_id, 'state': brief_ops.record_status(record)}",
	"    for key in keys:",
	"        if key in record:",
	"            out[key] = record.get(key)",
	"    for key in ('expected_submitted_sha256', 'brief_sha256'):",
	"        if key in record:",
	"            out[key] = record.get(key)",
	"    return out",
	"try:",
	"    rec = brief_ops.load_brief_record(root, brief_id, include_expired=True)",
	"    print(json.dumps({'ok': True, **summary(rec, brief_id)}, ensure_ascii=False))",
	"except brief_ops.BriefError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': exc.error_code, 'error': str(exc)[:500]}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'brief_status_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const BRIEF_LIST_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import brief_ops",
	"root, include_expired = sys.argv[2], sys.argv[3] == 'true'",
	"try:",
	"    rows = brief_ops.list_brief_records(root, include_expired=include_expired)[:50]",
	"    out = []",
	"    for row in rows:",
	"        item = {'brief_id': row.get('brief_id'), 'state': row.get('state')}",
	"        if row.get('error_code'):",
	"            item['error_code'] = row.get('error_code')",
	"        rec = row.get('record')",
	"        if isinstance(rec, dict):",
	"            for key in ('plan', 'purpose', 'role', 'task_mode', 'template_version', 'criterion', 'expires_at', 'review_mode', 'milestone_risk'):",
	"                if key in rec:",
	"                    item[key] = rec.get(key)",
	"        out.append(item)",
	"    print(json.dumps({'ok': True, 'briefs': out, 'count': len(out)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'brief_list_failed', 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

const RUN_PLAN_BRIEF_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import brief_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = brief_ops.issue_brief(root, payload.get('plan'), purpose=payload.get('purpose'), role=payload.get('role'), task_mode=payload.get('task_mode'), criterion=payload.get('criterion'), ttl_seconds=payload.get('ttl_seconds', brief_ops.DEFAULT_TTL_SECONDS), dispatch_mode=payload.get('dispatch_mode') or 'fresh', reused_existing=bool(payload.get('reused_existing')), agent_id=payload.get('agent_id'), dispatch_reason=payload.get('dispatch_reason'), constraint_basis=payload.get('constraint_basis'), review_mode=payload.get('review_mode'), milestone_risk=payload.get('milestone_risk'), isolation_level=payload.get('isolation_level'))",
	"    if not isinstance(r, dict):",
	"        raise ValueError('brief result must be object')",
	"    out = dict(r)",
	"    out['ok'] = True",
	"    try:",
	"        roles_data = brief_ops.load_roles_file_for_submission(payload.get('roles_file'))",
	"        out['submission_text'] = brief_ops.expected_submission_bytes(out, out.get('prompt_text') or '', roles_data).decode('utf-8')",
	"    except Exception:",
	"        pass",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except brief_ops.BriefError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': exc.error_code, 'error': str(exc)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'brief_issue_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const RUN_PLAN_VERIFY_BRIEF_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from pathlib import Path",
	"from physgo import brief_ops, project_context as pc",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    root_path = Path(pc.find_project_root(root) or root).resolve()",
	"    prompt_bytes = None",
	"    prompt_file = None",
	"    if isinstance(payload.get('prompt_text'), str):",
	"        prompt_bytes = payload['prompt_text'].encode('utf-8')",
	"    elif isinstance(payload.get('prompt_file'), str) and payload.get('prompt_file'):",
	"        rel = payload['prompt_file']",
	"        if rel.startswith('/') or chr(92) in rel or ':' in rel or any(p in ('', '.', '..') for p in rel.split('/')):",
	"            raise ValueError('invalid prompt_file path')",
	"        candidate = (root_path / rel).resolve()",
	"        candidate.relative_to(root_path)",
	"        if candidate.is_symlink() or not candidate.is_file():",
	"            raise ValueError('prompt_file must be a regular file inside project')",
	"        if candidate.stat().st_size > 1048576:",
	"            raise ValueError('prompt_file exceeds 1MiB')",
	"        prompt_file = str(candidate)",
	"        prompt_bytes = None",
	"    else:",
	"        raise ValueError('prompt_text or prompt_file is required')",
	"    r = brief_ops.verify_brief(root_path, payload.get('brief_id'), purpose=payload.get('purpose'), role=payload.get('role'), task_mode=payload.get('task_mode'), template_version=payload.get('template_version'), prompt_file=prompt_file, prompt_bytes=prompt_bytes, route_provider=payload.get('route_provider'), route_model=payload.get('route_model'), roles_file=None, final_close=(True if payload.get('final_close') is True else None))",
	"    if isinstance(r, dict) and 'ok' not in r:",
	"        r['ok'] = True",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except brief_ops.BriefError as exc:",
	"    print(json.dumps({'ok': False, 'error_code': exc.error_code, 'error': str(exc)}, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'brief_verify_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const ARCHIVE_PHASE_PLAN_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import archive_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = archive_ops.archive_phase_plan(root, op='apply', phase=payload.get('phase'), plans=payload.get('plans'), slug=payload.get('slug'), reason=payload.get('reason') or '', merge=bool(payload.get('merge')), unaccepted_archive=bool(payload.get('unaccepted_archive')))",
	"    if isinstance(r, dict) and 'ok' not in r:",
	"        r['ok'] = not bool(r.get('error'))",
	"    print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'archive_plan_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const ARCHIVE_PHASE_PLAN_JSON_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import archive_ops",
	"root, payload = sys.argv[2], json.loads(sys.argv[3])",
	"try:",
	"    r = archive_ops.archive_phase_plan(root, op='apply', phase=payload.get('phase'), plans=payload.get('plans'), slug=payload.get('slug'), reason=payload.get('reason') or '', merge=bool(payload.get('merge')), unaccepted_archive=bool(payload.get('unaccepted_archive')))",
	"    if isinstance(r, dict) and r.get('ok') is True:",
	"        print(json.dumps({'ok': True, 'plan': r, 'planJson': json.dumps(r, ensure_ascii=False, separators=(',', ':'))}, ensure_ascii=False))",
	"    else:",
	"        print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'archive_plan_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const ARCHIVE_APPLY_JSON_PY = [
	"import json, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import archive_contract, archive_ops",
	"root, plan_json, expected, quote, approved_at = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]",
	"try:",
	"    plan = json.loads(plan_json)",
	"    if not isinstance(plan, dict):",
	"        raise ValueError('plan must be a JSON object')",
	"    computed = archive_contract.compute_plan_sha256(plan)",
	"    if plan.get('plan_sha256') != computed or computed != expected:",
	"        print(json.dumps({'ok': False, 'error_code': 'ARCHIVE_PLAN_HASH_MISMATCH', 'error': 'plan_sha256 does not match cached plan'}, ensure_ascii=False))",
	"    else:",
	"        approval = {'plan_sha256': expected, 'quote': quote, 'approved_at': approved_at}",
	"        r = archive_ops.apply_archive_plan(root, plan, approval)",
	"        if isinstance(r, dict) and 'ok' not in r:",
	"            r['ok'] = not bool(r.get('error'))",
	"        print(json.dumps(r, ensure_ascii=False))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error_code': 'archive_apply_failed', 'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False))",
].join("\n");

const PHASE_REPAIR_PREVIEW_PY = [
	"import hashlib, json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import phase_ops, project_context as pc, status_ops",
	"op, phase = sys.argv[3], sys.argv[4]",
	"root = None",
	"def canonical(value):",
	"    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()",
	"try:",
	"    found = pc.find_project_root(sys.argv[2])",
	"    if not found:",
	"        raise ValueError('not a PhysGo project')",
	"    root = Path(found).resolve()",
	"    if op == 'recover':",
	"        r = phase_ops.phase_recover(root, apply=False)",
	"    elif op == 'assign_id':",
	"        r = phase_ops.phase_assign_id(root, phase or None, apply=False)",
	"    elif op == 'migrate_ghosts':",
	"        r = status_ops.migrate_ghosts(root, phase, apply=False)",
	"    else:",
	"        raise ValueError('unknown phase repair preview op')",
	"    raw = dict(r or {})",
	"    out = dict(raw)",
	"    out['preview_id'] = canonical(raw)",
	"    out['ok'] = True",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    msg = type(exc).__name__ + ': ' + str(exc)",
	"    if root is not None:",
	"        msg = msg.replace(str(root), '<project>')",
	"    code = getattr(exc, 'error_code', None) or ('phase_repair_invalid' if isinstance(exc, ValueError) else 'phase_repair_failed')",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': msg[:500]}, ensure_ascii=False))",
].join("\n");

const PHASE_REPAIR_APPLY_PY = [
	"import hashlib, json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import phase_ops, project_context as pc, status_ops",
	"op, phase, expected = sys.argv[3], sys.argv[4], sys.argv[5]",
	"root = None",
	"def canonical(value):",
	"    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()",
	"try:",
	"    found = pc.find_project_root(sys.argv[2])",
	"    if not found:",
	"        raise ValueError('not a PhysGo project')",
	"    root = Path(found).resolve()",
	"    if op == 'recover':",
	"        dry = dict(phase_ops.phase_recover(root, apply=False) or {})",
	"    elif op == 'assign_id':",
	"        dry = dict(phase_ops.phase_assign_id(root, phase or None, apply=False) or {})",
	"    elif op == 'migrate_ghosts':",
	"        dry = dict(status_ops.migrate_ghosts(root, phase, apply=False) or {})",
	"    else:",
	"        raise ValueError('unknown phase repair apply op')",
	"    if canonical(dry) != expected:",
	"        print(json.dumps({'ok': False, 'error_code': 'phase_repair_preview_mismatch', 'error': 'previewId does not match current dry-run state; run the preview again'}, ensure_ascii=False))",
	"    else:",
	"        if op == 'recover':",
	"            pending = any(dry.get(key) for key in ('wal_plan', 'close_wal_plan', 'marker_plan', 'staging_unowned'))",
	"        else:",
	"            pending = bool(dry.get('candidates'))",
	"        if not pending:",
	"            print(json.dumps({'ok': False, 'error_code': 'phase_repair_nothing_to_apply', 'error': 'dry-run has no pending repair action'}, ensure_ascii=False))",
	"        elif op == 'recover':",
	"            r = phase_ops.phase_recover(root, apply=True)",
	"            out = dict(r or {})",
	"            out['ok'] = bool(out.get('applied')) and not out.get('recover_conflict') and not out.get('unresolved') and not out.get('purge_leftover') and not out.get('error_code')",
	"            print(json.dumps(out, ensure_ascii=False))",
	"        elif op == 'assign_id':",
	"            r = phase_ops.phase_assign_id(root, phase or None, apply=True)",
	"            out = dict(r or {})",
	"            out['ok'] = not out.get('error') and not out.get('error_code') and bool(out.get('applied'))",
	"            print(json.dumps(out, ensure_ascii=False))",
	"        else:",
	"            r = status_ops.migrate_ghosts(root, phase, apply=True)",
	"            out = dict(r or {})",
	"            out['ok'] = not out.get('error') and not out.get('error_code') and bool(out.get('applied'))",
	"            print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    msg = type(exc).__name__ + ': ' + str(exc)",
	"    if root is not None:",
	"        msg = msg.replace(str(root), '<project>')",
	"    code = getattr(exc, 'error_code', None) or ('phase_repair_invalid' if isinstance(exc, ValueError) else 'phase_repair_failed')",
	"    print(json.dumps({'ok': False, 'written': False, 'error_code': code, 'error': msg[:500]}, ensure_ascii=False))",
].join("\n");

const ARCHIVE_READ_PY = [
	"import json, sys",
	"from pathlib import Path",
	"sys.path.insert(0, sys.argv[1])",
	"from physgo import archive_ops, project_context as pc",
	"op, package, package_type, deep = sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6] == 'true'",
	"try:",
	"    found = pc.find_project_root(sys.argv[2])",
	"    if not found:",
	"        raise ValueError('not a PhysGo project')",
	"    root = Path(found).resolve()",
	"    if op == 'list':",
	"        r = archive_ops.list_archive(root, package_type=(package_type or None))",
	"    elif op == 'show':",
	"        r = archive_ops.show_package(root, package)",
	"    elif op == 'verify':",
	"        r = archive_ops.verify_package(root, package, deep=deep)",
	"    else:",
	"        raise ValueError('unknown archive read op')",
	"    out = dict(r or {})",
	"    print(json.dumps(out, ensure_ascii=False))",
	"except Exception as exc:",
	"    code = getattr(exc, 'error_code', None) or ('archive_read_invalid' if isinstance(exc, ValueError) else 'archive_read_failed')",
	"    print(json.dumps({'ok': False, 'error_code': code, 'error': (type(exc).__name__ + ': ' + str(exc))[:500]}, ensure_ascii=False))",
].join("\n");

export class WorkflowGatewayError extends Error {
	code: any;
	details: any;
	constructor(code: any, message: any, details = {}) {
		super(message);
		this.name = "WorkflowGatewayError";
		this.code = code;
		this.details = details;
	}
}

export function validatePhaseArg(phase: any) {
	const value = validatePhaseQuery(phase);
	if (!value) {
		throw new WorkflowGatewayError("PHASE_INVALID", "phase must be a valid phase query (e.g. 04 or 01.1)");
	}
	return value;
}

export function validateExpectedRevision(value: any) {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000_000) {
		throw new WorkflowGatewayError("INVALID_PARAMS", "expectedRevision must be a non-negative integer");
	}
	return value;
}

function isString(value: any) {
	return typeof value === "string";
}

function isRecord(value: any) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizedEnv() {
	return {
		PATH: "/usr/local/bin:/usr/bin:/bin",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
		PYTHONUTF8: "1",
		PYTHONIOENCODING: "utf-8",
	};
}

function mapEngineErrorText(text: any) {
	if (/not a PhysGo project|no PhysGo\/ directory/i.test(text)) return "NOT_A_PROJECT";
	if (/state\.json/i.test(text) && /(invalid|parse|corrupt|missing)/i.test(text)) return "STATE_INVALID";
	if (/phase/i.test(text) && /(not found|invalid|missing|unknown)/i.test(text)) return "PHASE_INVALID";
	return "READ_FAILED";
}

function parseEngineOutput(raw: any, op: any) {
	let parsed: any;
	try {
		parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch {
		throw new WorkflowGatewayError("ENGINE_OUTPUT_INVALID", `${op}: engine returned non-JSON output`);
	}
	if (!isRecord(parsed)) {
		throw new WorkflowGatewayError("ENGINE_OUTPUT_INVALID", `${op}: engine output must be a JSON object`);
	}
	if (isString(parsed.error) && parsed.error.length > 0) {
		const code = mapEngineErrorText(parsed.error);
		throw new WorkflowGatewayError(code, `${op}: ${parsed.error}`, { engine: parsed });
	}
	return parsed;
}

/**
 * Create a gateway bound to one explicit engine binary.
 * `runner` is injectable for unit tests: (args, options) => Promise<{stdout,stderr?}>
 */
function sanitizePathStrings(value: any, rootPath: any, depth: number = 0): any {
	if (depth > 8) return null;
	if (typeof value === "string") {
		if (rootPath && value.startsWith(`${rootPath}/`)) return value.slice(rootPath.length + 1);
		if (rootPath && value === rootPath) return ".";
		return value;
	}
	if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizePathStrings(item, rootPath, depth + 1));
	if (isRecord(value)) {
		const out: Record<string, any> = {};
		for (const [key, item] of Object.entries(value).slice(0, 100)) {
			out[key] = sanitizePathStrings(item, rootPath, depth + 1);
		}
		return out;
	}
	return value;
}

export function createEngineGateway(options: any = {}) {
	const engineBin = options.engineBin;
	const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15_000;
	const maxOutputBytes = Number.isFinite(options.maxOutputBytes) ? options.maxOutputBytes : 16 * 1024 * 1024;
	const runner = typeof options.runner === "function" ? options.runner : null;
	const runPlanBudgetResult =
		options.runPlanBudget === undefined ? {} : validateRunPlanBudget(options.runPlanBudget);
	if (runPlanBudgetResult.error) {
		throw new WorkflowGatewayError("INVALID_CONFIG", runPlanBudgetResult.error);
	}
	const runPlanBudget = runPlanBudgetResult.value ?? null;

	if (!isString(engineBin) || engineBin.trim().length === 0) {
		throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "workflow.json engineBin is not configured");
	}
	if (!path.isAbsolute(engineBin)) {
		throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "workflow.json engineBin must be an absolute path");
	}

	if (!runner) throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "An explicit host runner is required");

	function safeSpawnCwd() {
		return path.dirname(engineBin);
	}

	async function run(args: any, cwd: any, runOptions: any = {}) {
		if (!isString(cwd) || cwd.trim().length === 0) {
			throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
		}
		const execOptions = {
			cwd: safeSpawnCwd(),
			env: sanitizedEnv(),
			timeout: timeoutMs,
			maxBuffer: maxOutputBytes,
			encoding: "utf8",
		};
		let stdout: any;
		try {
			const result = await runner(args, execOptions, { write: runOptions.write === true, workspace: cwd });
			stdout = isRecord(result) ? result.stdout : result;
		} catch (error: any) {
			const errorStdout = isRecord(error) && isString(error.stdout) ? error.stdout : undefined;
			const exitCode = isRecord(error) ? error.code : undefined;
			if (errorStdout) {
				let parsed = null;
				try {
					parsed = JSON.parse(errorStdout);
				} catch {
					parsed = null;
				}
				if (isRecord(parsed) && isString(parsed.error)) {
					const code = mapEngineErrorText(parsed.error);
					throw new WorkflowGatewayError(code, parsed.error, { engine: parsed });
				}
				if (
					isRecord(parsed) &&
					Array.isArray(runOptions.acceptExitCodes) &&
					runOptions.acceptExitCodes.includes(exitCode)
				) {
					stdout = errorStdout;
				}
			}
			if (stdout === undefined) {
				if (exitCode === "ENOENT" || exitCode === "EACCES" || exitCode === "EPERM") {
					throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "configured workflow engine is not executable");
				}
				if (isRecord(error) && (error.killed === true || error.signal || exitCode === "ETIMEDOUT")) {
					throw new WorkflowGatewayError("READ_FAILED", "workflow engine timed out");
				}
				const message =
					isRecord(error) && isString(error.message) ? error.message.slice(0, 300) : "engine execution failed";
				throw new WorkflowGatewayError("READ_FAILED", message);
			}
		}
		return parseEngineOutput(stdout, `${args[0] ?? "op"}${args[1] ? ` ${args[1]}` : ""}`);
	}

	function resolveEngineRoot() {
		if (!isString(options.engineRoot) || !path.isAbsolute(options.engineRoot)) {
			throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "Host engine root is unavailable");
		}
		return options.engineRoot;
	}

	async function runPythonScript(script: any, extraArgs: any, cwd: any, { write = false } = {}) {
		if (!isString(cwd) || cwd.trim().length === 0) {
			throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
		}
		const engineRoot = await resolveEngineRoot();
		const engineSrc = path.join(engineRoot, "src");
		const args = ["-I", "-B", "-X", "utf8", "-c", script, engineSrc, cwd, ...extraArgs];
		const execOptions = {
			cwd: safeSpawnCwd(),
			env: sanitizedEnv(),
			timeout: timeoutMs,
			maxBuffer: maxOutputBytes,
			encoding: "utf8",
		};
		let stdout: any;
		try {
			const result = await runner(args, execOptions, { write, workspace: cwd });
			stdout = isRecord(result) ? result.stdout : result;
		} catch (error: any) {
			const errorStdout = isRecord(error) && isString(error.stdout) ? error.stdout : undefined;
			if (errorStdout) {
				try {
					const parsed = JSON.parse(errorStdout);
					if (isRecord(parsed)) {
						if (typeof parsed.ok === "boolean" || typeof parsed.written === "boolean") return parsed;
						if (isString(parsed.error)) {
							throw new WorkflowGatewayError("PHASE_OP_FAILED", parsed.error.slice(0, 300), { engine: parsed });
						}
					}
				} catch (inner) {
					if (inner instanceof WorkflowGatewayError) throw inner;
				}
			}
			const code = isRecord(error) ? error.code : undefined;
			if (code === "ENOENT" || code === "EACCES" || code === "EPERM") {
				throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "configured workflow python/engine is not executable");
			}
			throw new WorkflowGatewayError(
				write ? "WRITE_RESULT_UNKNOWN" : "READ_FAILED",
				write
					? "owner write bridge failed or timed out; result is unknown"
					: "owner read bridge failed or timed out",
			);
		}
		let parsed: any;
		try {
			parsed = typeof stdout === "string" ? JSON.parse(stdout) : stdout;
		} catch {
			throw new WorkflowGatewayError(
				write ? "WRITE_RESULT_UNKNOWN" : "ENGINE_OUTPUT_INVALID",
				"owner bridge returned non-JSON output",
			);
		}
		if (!isRecord(parsed)) {
			throw new WorkflowGatewayError(
				write ? "WRITE_RESULT_UNKNOWN" : "ENGINE_OUTPUT_INVALID",
				"owner bridge output must be a JSON object",
			);
		}
		if (typeof parsed.ok === "boolean" || typeof parsed.written === "boolean") return parsed;
		if (isString(parsed.error)) {
			throw new WorkflowGatewayError("PHASE_OP_FAILED", parsed.error.slice(0, 300), { engine: parsed });
		}
		return parsed;
	}

	async function runPhaseOp(args: any, cwd: any) {
		if (!isString(cwd) || cwd.trim().length === 0) {
			throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
		}
		try {
			const parsed = await run(args, cwd, { write: true });
			if (isRecord(parsed) && isString(parsed.error)) {
				throw new WorkflowGatewayError("PHASE_OP_FAILED", parsed.error.slice(0, 300));
			}
			return parsed;
		} catch (error: any) {
			if (error instanceof WorkflowGatewayError) {
				if (error.code === "PHASE_OP_FAILED") throw error;
				throw new WorkflowGatewayError("PHASE_OP_FAILED", error.message.slice(0, 300), {
					causeCode: error.code,
				});
			}
			throw error;
		}
	}

	function requirePhaseType(type: any) {
		const value = validatePhaseType(type);
		if (!value) throw new WorkflowGatewayError("INVALID_PARAMS", "unknown phase type");
		return value;
	}

	function requirePhaseQuery(query: any) {
		const value = validatePhaseQuery(query);
		if (!value) throw new WorkflowGatewayError("PHASE_INVALID", "invalid phase query");
		return value;
	}

	function requireSubtypes(subtypes: any, primary: any) {
		const result = validatePhaseSubtypes(subtypes, primary);
		if (!result.ok) throw new WorkflowGatewayError("INVALID_PARAMS", result.message);
		return result.value;
	}

	function requireDescription(description: any) {
		const result = validatePhaseDescription(description);
		if (!result.ok) throw new WorkflowGatewayError("INVALID_PARAMS", result.message);
		return result.value;
	}

	function requirePlanId(plan: any) {
		const key = validatePlanId(plan);
		if (!key) throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 03-02");
		return key;
	}

	const LINE_OR_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
	const NUL_OR_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/;
	const STATE_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$/;
	const RESULT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
	const DEFICIENCY_SURFACES = ["dispatch", "roles", "skill", "preset", "tool", "model", "env"];

	function requireArchivePackageId(value: any) {
		const id = requireSingleLine(value, "archive package id", { max: 200 });
		if (!/^(?:(?:phases|records|history)\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "archive package id is invalid");
		}
		return id;
	}

	function requireSingleLine(value: any, label: any, { max = 2000, allowEmpty = false } = {}) {
		if (!isString(value)) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must be a string`);
		const trimmed = value.trim();
		if (!trimmed && !allowEmpty) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must not be empty`);
		if (trimmed.length > max) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} exceeds ${max} chars`);
		if (LINE_OR_CONTROL_RE.test(trimmed)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must be single-line without control chars`);
		}
		return trimmed;
	}

	function requireOptionalSingleLine(value: any, label: any, opts = {}) {
		if (value === undefined || value === null) return undefined;
		return requireSingleLine(value, label, opts);
	}

	function requireMultiLine(value: any, label: any, { max = 4000 } = {}) {
		if (!isString(value)) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must be a string`);
		if (value.length > max) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} exceeds ${max} chars`);
		if (NUL_OR_CONTROL_RE.test(value)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", `${label} contains control characters`);
		}
		return value;
	}

	function requireStringList(value: any, label: any, { max = 50, maxItem = 600, required = false } = {}) {
		if (value === undefined || value === null) {
			if (required) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} is required`);
			return [];
		}
		if (!Array.isArray(value)) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must be an array`);
		if (value.length > max) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} exceeds ${max} items`);
		return value.map((item, index) => requireSingleLine(item, `${label}[${index}]`, { max: maxItem }));
	}

	function requirePlainObject(value: any, label: any) {
		if (!isRecord(value)) throw new WorkflowGatewayError("INVALID_PARAMS", `${label} must be an object`);
		return value;
	}

	async function runRunPlanOp(args: any, cwd: any, acceptExitCodes: any) {
		if (!isString(cwd) || cwd.trim().length === 0) {
			throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
		}
		try {
			const parsed = await run(args, cwd, { acceptExitCodes, write: args[1] === "init" });
			if (isRecord(parsed) && isString(parsed.error)) {
				throw new WorkflowGatewayError("RUN_PLAN_FAILED", parsed.error.slice(0, 300));
			}
			return parsed;
		} catch (error: any) {
			if (error instanceof WorkflowGatewayError) {
				if (error.code === "RUN_PLAN_FAILED") throw error;
				throw new WorkflowGatewayError("RUN_PLAN_FAILED", error.message.slice(0, 300), {
					causeCode: error.code,
				});
			}
			throw error;
		}
	}

	return {
		engineBin,

		readProject(cwd: any) {
			return run(["load", "project", "--cwd", cwd], cwd);
		},

		async readPhase(cwd: any, phase: any) {
			validatePhaseArg(phase);
			return run(["load", "phase-op", phase, "--cwd", cwd], cwd);
		},

		readProgress(cwd: any) {
			return run(["progress", "json", "--cwd", cwd], cwd);
		},

		readNext(cwd: any) {
			return run(["suggest-next", "--cwd", cwd], cwd);
		},

		async readResume(cwd: any, phase: any) {
			const args = ["load", "resume-work"];
			if (phase !== undefined && phase !== null) {
				validatePhaseArg(phase);
				args.push(phase);
			}
			args.push("--cwd", cwd);
			return run(args, cwd);
		},

		readStateValidate(cwd: any) {
			return run(["state", "validate", "--cwd", cwd], cwd, { acceptExitCodes: [0, 2] });
		},

		readState(cwd: any) {
			return run(["state", "get", "--cwd", cwd], cwd);
		},

		readHealth(cwd: any) {
			return run(["health", "--cwd", cwd], cwd, { acceptExitCodes: [0, 1] });
		},

		/**
		 * Owner write op: set phase session.dirty=false via engine clear_dirty CAS.
		 * Throws WRITE_RESULT_UNKNOWN when the process ran but the outcome is not
		 * provable (timeout/malformed output/exec error after spawn).
		 */
		async clearDirty(cwd: any, phase: any, expectedRevision: any) {
			validatePhaseArg(phase);
			validateExpectedRevision(expectedRevision);
			if (!isString(cwd) || cwd.trim().length === 0) {
				throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
			}
			const engineRoot = await resolveEngineRoot();
			const engineSrc = path.join(engineRoot, "src");
			const args = ["-I", "-B", "-X", "utf8", "-c", CLEAR_DIRTY_PY, engineSrc, cwd, phase, String(expectedRevision)];
			const execOptions = {
				cwd: safeSpawnCwd(),
				env: sanitizedEnv(),
				timeout: timeoutMs,
				maxBuffer: maxOutputBytes,
				encoding: "utf8",
			};
			let stdout: any;
			try {
				const result = await runner(args, execOptions, { write: true, workspace: cwd });
				stdout = isRecord(result) ? result.stdout : result;
			} catch (error: any) {
				const errorStdout = isRecord(error) && isString(error.stdout) ? error.stdout : undefined;
				if (errorStdout) {
					try {
						const parsed = JSON.parse(errorStdout);
						if (isRecord(parsed) && typeof parsed.written === "boolean") return parsed;
						if (isRecord(parsed) && isString(parsed.error)) {
							throw new WorkflowGatewayError("WRITE_FAILED", parsed.error.slice(0, 300));
						}
					} catch (inner) {
						if (inner instanceof WorkflowGatewayError) throw inner;
					}
				}
				const code = isRecord(error) ? error.code : undefined;
				if (code === "ENOENT" || code === "EACCES" || code === "EPERM") {
					throw new WorkflowGatewayError(
						"ENGINE_UNAVAILABLE",
						"configured workflow python/engine is not executable",
					);
				}
				throw new WorkflowGatewayError(
					"WRITE_RESULT_UNKNOWN",
					"clear_dirty execution failed or timed out; result is unknown",
				);
			}
			let parsed: any;
			try {
				parsed = typeof stdout === "string" ? JSON.parse(stdout) : stdout;
			} catch {
				throw new WorkflowGatewayError(
					"WRITE_RESULT_UNKNOWN",
					"clear_dirty returned non-JSON output; result is unknown",
				);
			}
			if (!isRecord(parsed) || typeof parsed.written !== "boolean") {
				throw new WorkflowGatewayError(
					"WRITE_RESULT_UNKNOWN",
					"clear_dirty returned a malformed result; result is unknown",
				);
			}
			return parsed;
		},

		async readDiscussion(cwd: any, phase: any) {
			const query = requirePhaseQuery(phase);
			return runPythonScript(DISCUSSION_PY, [query], cwd);
		},

		async readReviewPreflight(cwd: any, phase: any) {
			validatePhaseArg(phase);
			return runPythonScript(REVIEW_PREFLIGHT_PY, [phase], cwd);
		},

		async phaseAdd(cwd: any, input: any = {}) {
			const type = requirePhaseType(input.type);
			const subtypes = requireSubtypes(input.subtypes, type);
			const description = requireDescription(input.description);
			const args = ["phase", "add", description, "--type", type];
			for (const subtype of subtypes) args.push("--subtype", subtype);
			args.push("--cwd", cwd);
			return runPhaseOp(args, cwd);
		},

		async phaseInsert(cwd: any, after: any, input: any = {}) {
			const afterQuery = requirePhaseQuery(after);
			const type = requirePhaseType(input.type);
			const subtypes = requireSubtypes(input.subtypes, type);
			const description = requireDescription(input.description);
			const args = ["phase", "insert", afterQuery, description, "--type", type];
			for (const subtype of subtypes) args.push("--subtype", subtype);
			args.push("--cwd", cwd);
			return runPhaseOp(args, cwd);
		},

		async phaseSetType(cwd: any, phase: any, input: any = {}) {
			const query = requirePhaseQuery(phase);
			const type = requirePhaseType(input.type);
			const subtypes = requireSubtypes(input.subtypes, type);
			const args = ["phase", "set-type", query, "--type", type];
			for (const subtype of subtypes) args.push("--subtype", subtype);
			args.push("--cwd", cwd);
			return runPhaseOp(args, cwd);
		},

		async phaseRemove(cwd: any, phase: any) {
			const query = requirePhaseQuery(phase);
			return runPhaseOp(["phase", "remove", query, "--cwd", cwd], cwd);
		},

		async phaseSyncPlan(cwd: any, phase: any) {
			const query = requirePhaseQuery(phase);
			return runPhaseOp(["phase", "sync-plan", query, "--cwd", cwd], cwd);
		},

		async appendDiscussion(cwd: any, phase: any, entry: any = {}) {
			const query = requirePhaseQuery(phase);
			if (!isRecord(entry)) throw new WorkflowGatewayError("INVALID_PARAMS", "discussion entry must be an object");
			const allowedKeys = new Set(["type", "status", "summary"]);
			const unknown = Object.keys(entry).filter((key) => !allowedKeys.has(key));
			if (unknown.length > 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", `unknown discussion entry field: ${unknown[0]}`);
			}
			const type = validateDiscussionType(entry.type);
			if (!type) throw new WorkflowGatewayError("INVALID_PARAMS", "invalid discussion type");
			const status = validateDiscussionStatus(entry.status);
			if (!status) throw new WorkflowGatewayError("INVALID_PARAMS", "invalid discussion status");
			const summaryResult = validateDiscussionSummary(entry.summary);
			if (!summaryResult.ok) throw new WorkflowGatewayError("INVALID_PARAMS", summaryResult.message);
			const payload: any = { type, status, summary: summaryResult.value };
			const entryJson = JSON.stringify(payload);
			if (entryJson.length > 4096) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "discussion entry payload too large");
			}
			return runPythonScript(DISCUSSION_APPEND_PY, [query, entryJson], cwd, { write: true });
		},

		async supersedeDiscussion(cwd: any, phase: any, discussionId: any, reason = "") {
			const query = requirePhaseQuery(phase);
			const id = validateDiscussionId(discussionId);
			if (!id)
				throw new WorkflowGatewayError("INVALID_PARAMS", "invalid discussion id (expected DISC-YYYY-MM-DD-NN)");
			const note = validateDiscussionNote(reason, { maxChars: 800, required: false });
			if (!note.ok) throw new WorkflowGatewayError("INVALID_PARAMS", note.message);
			return runPythonScript(DISCUSSION_SUPERSEDE_PY, [query, id, note.value], cwd, { write: true });
		},

		async addDiscussionPointer(cwd: any, phase: any, discussionId: any, summary = "") {
			const query = requirePhaseQuery(phase);
			const id = validateDiscussionId(discussionId);
			if (!id)
				throw new WorkflowGatewayError("INVALID_PARAMS", "invalid discussion id (expected DISC-YYYY-MM-DD-NN)");
			const note = validateDiscussionNote(summary, { maxChars: 400, required: false });
			if (!note.ok) throw new WorkflowGatewayError("INVALID_PARAMS", note.message);
			return runPythonScript(DISCUSSION_POINTER_PY, [query, id, note.value], cwd, { write: true });
		},

		async appendDiscussionRaw(cwd: any, phase: any, date: any, relPath: any) {
			const query = requirePhaseQuery(phase);
			const day = validateDiscussionDate(date);
			if (!day) throw new WorkflowGatewayError("INVALID_PARAMS", "invalid discussion date (expected YYYY-MM-DD)");
			const rel = safeProjectRelativePath(relPath);
			if (!rel)
				throw new WorkflowGatewayError("INVALID_PARAMS", "raw input path must be a project-relative safe path");
			return runPythonScript(DISCUSSION_RAW_PY, [query, day, rel], cwd, { write: true });
		},

		async writeAssessment(cwd: any, phase: any, plan: any, relPath: any) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			const rel = safeProjectRelativePath(relPath);
			if (!rel)
				throw new WorkflowGatewayError(
					"INVALID_PARAMS",
					"assessment input path must be a project-relative safe path",
				);
			return runPythonScript(ASSESSMENT_WRITE_PY, [query, planKey, rel], cwd, { write: true });
		},

		async appendContextEntry(cwd: any, phase: any, plan: any, entry: any) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			if (!planKey.startsWith(`${query}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "context plan does not belong to phase");
			}
			const text = requireSingleLine(entry, "context entry", { max: 1000 });
			return runPythonScript(CONTEXT_APPEND_PY, [query, planKey, text], cwd, { write: true });
		},

		async updateContextOverview(cwd: any, text: any) {
			const body = requireMultiLine(text, "context overview", { max: 4000 });
			if (body.trim().length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "context overview must not be empty");
			return runPythonScript(CONTEXT_OVERVIEW_PY, [body], cwd, { write: true });
		},

		async statePatch(cwd: any, pairs: any) {
			if (!Array.isArray(pairs) || pairs.length === 0 || pairs.length > 50) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "state patch pairs must be a non-empty array (<=50)");
			}
			const flat = [];
			for (const pair of pairs) {
				const obj = requirePlainObject(pair, "state patch pair");
				for (const key of Object.keys(obj)) {
					if (key !== "field" && key !== "value") {
						throw new WorkflowGatewayError("INVALID_PARAMS", `unknown state patch field: ${key}`);
					}
				}
				const field = requireSingleLine(obj.field, "state patch field", { max: 120 });
				if (!STATE_FIELD_RE.test(field) || field.startsWith("-")) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "state patch field is not a safe STATE.md/dot field");
				}
				const value = requireSingleLine(obj.value, "state patch value", { max: 2000, allowEmpty: true });
				flat.push(field, value);
			}
			const payload = JSON.stringify(flat);
			if (payload.length > 65536) throw new WorkflowGatewayError("INVALID_PARAMS", "state patch payload too large");
			return runPythonScript(STATE_PATCH_PY, [payload], cwd, { write: true });
		},

		async stateAddDecision(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "decision");
			let phase = null;
			if (obj.phase !== undefined && obj.phase !== null && obj.phase !== "") phase = requirePhaseQuery(obj.phase);
			const summary = requireSingleLine(obj.summary, "decision summary", { max: 1200 });
			const rationale =
				requireOptionalSingleLine(obj.rationale, "decision rationale", { max: 2000, allowEmpty: true }) ?? "";
			return runPythonScript(STATE_DECISION_PY, [phase ?? "", summary, rationale], cwd, { write: true });
		},

		async stateSetOpenQuestions(cwd: any, items: any) {
			const values = requireStringList(items, "open questions", { max: 50, maxItem: 600, required: true });
			const payload = JSON.stringify(values);
			if (payload.length > 65536)
				throw new WorkflowGatewayError("INVALID_PARAMS", "open questions payload too large");
			return runPythonScript(STATE_SET_LIST_PY, ["open_questions", payload], cwd, { write: true });
		},

		async stateSetPendingTodos(cwd: any, items: any) {
			const values = requireStringList(items, "pending todos", { max: 50, maxItem: 600, required: true });
			const payload = JSON.stringify(values);
			if (payload.length > 65536)
				throw new WorkflowGatewayError("INVALID_PARAMS", "pending todos payload too large");
			return runPythonScript(STATE_SET_LIST_PY, ["pending_todos", payload], cwd, { write: true });
		},

		async stateRecordSession(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "record session");
			for (const key of Object.keys(obj)) {
				if (key !== "stoppedAt" && key !== "resumeFile") {
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown recordSession field: ${key}`);
				}
			}
			const stoppedAt = requireSingleLine(obj.stoppedAt, "recordSession.stoppedAt", { max: 600 });
			let resumeFile = "PhysGo/CONTEXT.md";
			if (obj.resumeFile !== undefined) {
				if (obj.resumeFile !== "PhysGo/CONTEXT.md") {
					throw new WorkflowGatewayError("INVALID_PARAMS", "recordSession.resumeFile must be PhysGo/CONTEXT.md");
				}
				resumeFile = obj.resumeFile;
			}
			return runPythonScript(STATE_RECORD_SESSION_PY, [stoppedAt, resumeFile], cwd, { write: true });
		},

		async addResult(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "result");
			for (const key of Object.keys(obj)) {
				if (!["id", "description", "equation", "units", "validity", "phase", "verified"].includes(key)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown result field: ${key}`);
				}
			}
			if (!isString(obj.id) || !RESULT_ID_RE.test(obj.id.trim())) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "result id is invalid");
			}
			const payload: any = {
				id: obj.id.trim(),
				description: requireSingleLine(obj.description, "result description", { max: 2000 }),
			};
			for (const key of ["equation", "units", "validity"]) {
				if (obj[key] !== undefined) {
					payload[key] = requireSingleLine(obj[key], `result ${key}`, { max: 600, allowEmpty: true });
				}
			}
			if (obj.phase !== undefined && obj.phase !== null && obj.phase !== "") {
				payload.phase = requirePhaseQuery(obj.phase);
			}
			if (obj.verified !== undefined) {
				if (typeof obj.verified !== "boolean")
					throw new WorkflowGatewayError("INVALID_PARAMS", "result verified must be boolean");
				payload.verified = obj.verified;
			}
			const json = JSON.stringify(payload);
			if (json.length > 32768) throw new WorkflowGatewayError("INVALID_PARAMS", "result payload too large");
			return runPythonScript(RESULT_ADD_PY, [json], cwd, { write: true });
		},

		async addDeficiency(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "deficiency");
			const allowed = [
				"symptom",
				"expected",
				"actual",
				"evidence",
				"phase",
				"plan",
				"impact",
				"code",
				"surface",
				"repro",
				"status",
				"source",
			];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown deficiency field: ${key}`);
			}
			const payload: any = {};
			for (const key of ["symptom", "expected", "actual", "evidence"]) {
				payload[key] = requireSingleLine(obj[key], `deficiency ${key}`, { max: 2000 });
			}
			for (const key of ["impact", "code", "repro"]) {
				if (obj[key] !== undefined)
					payload[key] = requireSingleLine(obj[key], `deficiency ${key}`, { max: 2000, allowEmpty: true });
			}
			if (obj.phase !== undefined && obj.phase !== null && obj.phase !== "")
				payload.phase = requirePhaseQuery(obj.phase);
			if (obj.plan !== undefined && obj.plan !== null && obj.plan !== "") payload.plan = requirePlanId(obj.plan);
			if (payload.plan && !payload.phase)
				throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency plan requires phase");
			if (payload.plan && !payload.plan.startsWith(`${payload.phase}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency plan does not belong to phase");
			}
			if (obj.surface !== undefined) {
				if (!DEFICIENCY_SURFACES.includes(obj.surface)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency surface is invalid");
				}
				payload.surface = obj.surface;
			}
			if (obj.status !== undefined) {
				if (obj.status !== "candidate" && obj.status !== "open") {
					throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency status must be candidate|open");
				}
				payload.status = obj.status;
			}
			if (obj.source !== undefined) {
				if (!["user", "save-work", "run-plan", "code-review", "derivation-review"].includes(obj.source)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency source is invalid");
				}
				payload.source = obj.source;
			}
			const json = JSON.stringify(payload);
			if (json.length > 65536) throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency payload too large");
			return runPythonScript(DEFICIENCY_ADD_PY, [json], cwd, { write: true });
		},

		async writeAssessmentPayload(cwd: any, phase: any, plan: any, input = {}) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			if (!planKey.startsWith(`${query}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "assessment plan does not belong to phase");
			}
			const obj = requirePlainObject(input, "assessment payload");
			const allowed = ["status", "source", "evidence", "criteria", "provisional", "reviewed_by"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown assessment field: ${key}`);
			}
			const payload: any = {
				status: requireSingleLine(obj.status, "assessment status", { max: 40 }),
				source: requireSingleLine(obj.source, "assessment source", { max: 120 }),
				evidence: requireStringList(obj.evidence, "assessment evidence", { max: 50, maxItem: 300, required: true }),
			};
			if (payload.evidence.length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "assessment evidence must be non-empty");
			if (obj.criteria !== undefined) {
				if (!Array.isArray(obj.criteria) || obj.criteria.length === 0 || obj.criteria.length > 50) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "assessment criteria must be a non-empty array (<=50)");
				}
				payload.criteria = obj.criteria.map((item: any, i: any) => {
					const c = requirePlainObject(item, `assessment criteria[${i}]`);
					for (const k of Object.keys(c)) {
						if (!["criterion_id", "status", "evidence", "reviewed_by"].includes(k)) {
							throw new WorkflowGatewayError("INVALID_PARAMS", `unknown assessment criterion field: ${k}`);
						}
					}
					const out: any = {
						criterion_id: requireSingleLine(c.criterion_id, `assessment criteria[${i}].criterion_id`, {
							max: 120,
						}),
						status: requireSingleLine(c.status, `assessment criteria[${i}].status`, { max: 40 }),
						evidence: requireStringList(c.evidence, `assessment criteria[${i}].evidence`, {
							max: 20,
							maxItem: 300,
							required: true,
						}),
					};
					if (out.evidence.length === 0)
						throw new WorkflowGatewayError(
							"INVALID_PARAMS",
							`assessment criteria[${i}].evidence must be non-empty`,
						);
					if (c.reviewed_by !== undefined) {
						out.reviewed_by = requireSingleLine(c.reviewed_by, `assessment criteria[${i}].reviewed_by`, {
							max: 120,
						});
					}
					return out;
				});
			}
			if (obj.provisional !== undefined) {
				if (typeof obj.provisional !== "boolean")
					throw new WorkflowGatewayError("INVALID_PARAMS", "assessment provisional must be boolean");
				payload.provisional = obj.provisional;
			}
			if (obj.reviewed_by !== undefined) {
				payload.reviewed_by = requireSingleLine(obj.reviewed_by, "assessment reviewed_by", { max: 120 });
			}
			const json = JSON.stringify(payload);
			if (json.length > 65536) throw new WorkflowGatewayError("INVALID_PARAMS", "assessment payload too large");
			return runPythonScript(ASSESSMENT_WRITE_PAYLOAD_PY, [query, planKey, json], cwd, { write: true });
		},

		async contractValidate(cwd: any, relPath: any, mode = "final") {
			const rel = safeProjectRelativePath(relPath);
			if (!rel)
				throw new WorkflowGatewayError("INVALID_PARAMS", "contract path must be a safe project-relative path");
			if (mode !== "draft" && mode !== "final")
				throw new WorkflowGatewayError("INVALID_PARAMS", "contract mode must be draft|final");
			return runPythonScript(CONTRACT_VALIDATE_PY, [rel, mode], cwd, { write: false });
		},

		async contractSet(cwd: any, relPath: any, mode = "final") {
			const rel = safeProjectRelativePath(relPath);
			if (!rel)
				throw new WorkflowGatewayError("INVALID_PARAMS", "contract path must be a safe project-relative path");
			if (mode !== "draft" && mode !== "final")
				throw new WorkflowGatewayError("INVALID_PARAMS", "contract mode must be draft|final");
			return runPythonScript(CONTRACT_SET_PY, [rel, mode], cwd, { write: true });
		},

		async contractSummary(cwd: any) {
			return runPythonScript(CONTRACT_SUMMARY_PY, [], cwd, { write: false });
		},

		async conventionList(cwd: any) {
			return runPythonScript(CONVENTION_LIST_PY, [], cwd, { write: false });
		},

		async conventionSet(cwd: any, key: any, value: any) {
			const k = requireSingleLine(key, "convention key", { max: 80 });
			if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(k)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "convention key is invalid");
			}
			const v = requireSingleLine(value, "convention value", { max: 500 });
			return runPythonScript(CONVENTION_SET_PY, [k, v], cwd, { write: true });
		},

		async healthFixPreview(cwd: any) {
			return runPythonScript(HEALTH_FIX_PREVIEW_PY, [], cwd, { write: false });
		},

		async healthFixApply(cwd: any, confirmationToken: any) {
			const token = requireSingleLine(confirmationToken, "health fix confirmationToken", { max: 4096 });
			return runPythonScript(HEALTH_FIX_APPLY_PY, [token], cwd, { write: true });
		},

		async reviewStatus(cwd: any, relPath: any) {
			const rel = safeProjectRelativePath(relPath);
			if (!rel) throw new WorkflowGatewayError("INVALID_PARAMS", "review path must be a safe project-relative path");
			const result = await runPythonScript(REVIEW_STATUS_PY, [rel], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async reviewValidate(cwd: any, relPath: any, response = false) {
			const rel = safeProjectRelativePath(relPath);
			if (!rel) throw new WorkflowGatewayError("INVALID_PARAMS", "review path must be a safe project-relative path");
			if (typeof response !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "review response flag must be boolean");
			const result = await runPythonScript(REVIEW_VALIDATE_PY, [rel, String(response)], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async proofSkeleton(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "proof skeleton input");
			const allowed = ["claimId", "claimText", "status", "output"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `unknown proof skeleton field: ${key}`);
			}
			const claimId = requireSingleLine(obj.claimId, "proof claimId", { max: 120 });
			const claimText = requireMultiLine(obj.claimText, "proof claimText", { max: 8000 });
			if (claimText.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "proof claimText must not be empty");
			if (obj.status !== "gaps_found" && obj.status !== "human_needed") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "proof skeleton status must be gaps_found|human_needed");
			}
			const output = safeProjectRelativePath(obj.output);
			if (!output) throw new WorkflowGatewayError("INVALID_PARAMS", "proof output must be a safe project-relative path");
			const result = await runPythonScript(PROOF_SKELETON_PY, [JSON.stringify({ claim_id: claimId, claim_text: claimText, status: obj.status, output })], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async proofFinalize(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "proof finalize input");
			const allowed = ["path", "claimId", "claimText", "proofArtifactPath"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `unknown proof finalize field: ${key}`);
			}
			const pathRel = safeProjectRelativePath(obj.path);
			if (!pathRel) throw new WorkflowGatewayError("INVALID_PARAMS", "proof path must be a safe project-relative path");
			const artifactRel = safeProjectRelativePath(obj.proofArtifactPath);
			if (!artifactRel) throw new WorkflowGatewayError("INVALID_PARAMS", "proofArtifactPath must be a safe project-relative path");
			const claimId = requireSingleLine(obj.claimId, "proof claimId", { max: 120 });
			const claimText = requireMultiLine(obj.claimText, "proof claimText", { max: 8000 });
			if (claimText.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "proof claimText must not be empty");
			const result = await runPythonScript(PROOF_FINALIZE_PY, [JSON.stringify({ path: pathRel, claim_id: claimId, claim_text: claimText, proof_artifact_path: artifactRel })], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async proofValidate(cwd: any, relPath: any) {
			const rel = safeProjectRelativePath(relPath);
			if (!rel) throw new WorkflowGatewayError("INVALID_PARAMS", "proof path must be a safe project-relative path");
			const result = await runPythonScript(PROOF_VALIDATE_PY, [rel], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async resultPersist(cwd: any, resultId: any) {
			const rid = requireSingleLine(resultId, "result id", { max: 80 });
			if (!RESULT_ID_RE.test(rid)) throw new WorkflowGatewayError("INVALID_PARAMS", "result id is invalid");
			return runPythonScript(RESULT_PERSIST_PY, [rid], cwd, { write: true });
		},

		async phaseResolve(cwd: any, query: any) {
			const q = requireSingleLine(query, "phase query", { max: 80 });
			const result = await runPythonScript(PHASE_RESOLVE_PY, [q], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseRefs(cwd: any, phase: any) {
			const query = requirePhaseQuery(phase);
			const result = await runPythonScript(PHASE_REFS_PY, [query], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseNextDecimal(cwd: any, after: any) {
			const query = requirePhaseQuery(after);
			const result = await runPythonScript(PHASE_NEXT_DECIMAL_PY, [query], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async projectInit(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "project init input");
			const allowed = ["dir", "name", "mode", "git"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `unknown project init field: ${key}`);
			}
			const dir = safeProjectRelativePath(obj.dir);
			if (!dir) throw new WorkflowGatewayError("INVALID_PARAMS", "project dir must be a safe relative directory inside workspace");
			const name = requireSingleLine(obj.name, "project name", { max: 200 });
			if (obj.mode !== "free" && obj.mode !== "standard") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "project mode must be free|standard");
			}
			if (obj.git !== undefined && typeof obj.git !== "boolean") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "project git must be boolean");
			}
			const payload = { dir, name, mode: obj.mode, git: obj.git === undefined ? true : obj.git };
			const result = await runPythonScript(PROJECT_INIT_PY, [JSON.stringify(payload)], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseRecoverPreview(cwd: any) {
			const result = await runPythonScript(PHASE_REPAIR_PREVIEW_PY, ["recover", ""], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseAssignIdPreview(cwd: any, phase: any) {
			let query = "";
			if (phase !== undefined && phase !== null && phase !== "") query = validatePhaseArg(phase);
			const result = await runPythonScript(PHASE_REPAIR_PREVIEW_PY, ["assign_id", query], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseMigrateGhostsPreview(cwd: any, phase: any) {
			const query = validatePhaseArg(phase);
			const result = await runPythonScript(PHASE_REPAIR_PREVIEW_PY, ["migrate_ghosts", query], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseRecoverApply(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "phase repair apply input");
			const allowed = ["previewId"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown phase repair apply field: ${key}`);
			}
			const previewId = requireSingleLine(obj.previewId, "phase repair previewId", { max: 64 });
			const result = await runPythonScript(PHASE_REPAIR_APPLY_PY, ["recover", "", previewId], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseAssignIdApply(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "phase repair apply input");
			const allowed = ["phase", "previewId"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown phase repair apply field: ${key}`);
			}
			let query = "";
			if (obj.phase !== undefined && obj.phase !== null && obj.phase !== "") query = validatePhaseArg(obj.phase);
			const previewId = requireSingleLine(obj.previewId, "phase repair previewId", { max: 64 });
			const result = await runPythonScript(PHASE_REPAIR_APPLY_PY, ["assign_id", query, previewId], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async phaseMigrateGhostsApply(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "phase repair apply input");
			const allowed = ["phase", "previewId"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown phase repair apply field: ${key}`);
			}
			const query = validatePhaseArg(obj.phase);
			const previewId = requireSingleLine(obj.previewId, "phase repair previewId", { max: 64 });
			const result = await runPythonScript(PHASE_REPAIR_APPLY_PY, ["migrate_ghosts", query, previewId], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async projectIgnorePreview(cwd: any) {
			const result = await runPythonScript(PROJECT_IGNORE_PREVIEW_PY, [], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async projectEnsureIgnore(cwd: any, input: any = {}) {
			const obj = requirePlainObject(input, "project ignore input");
			const allowed = ["previewId"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown project ignore field: ${key}`);
			}
			const previewId = requireSingleLine(obj.previewId, "project ignore previewId", { max: 64 });
			const result = await runPythonScript(PROJECT_ENSURE_IGNORE_PY, [JSON.stringify({ previewId })], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async resultShow(cwd: any, resultId: any) {
			let rid = "";
			if (resultId !== undefined && resultId !== null && resultId !== "") {
				rid = requireSingleLine(resultId, "result id", { max: 80 });
				if (!RESULT_ID_RE.test(rid)) throw new WorkflowGatewayError("INVALID_PARAMS", "result id is invalid");
			}
			const result = await runPythonScript(RESULT_SHOW_PY, [rid], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async resultSearch(cwd: any, term: any) {
			const q = requireSingleLine(term, "result search term", { max: 200 });
			const result = await runPythonScript(RESULT_SEARCH_PY, [q], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async docsAudit(cwd: any, full = false) {
			if (typeof full !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "docs audit full must be boolean");
			const result = await runPythonScript(DOCS_AUDIT_PY, [String(full)], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async roadmapAnalyze(cwd: any) {
			const result = await runPythonScript(ROADMAP_ANALYZE_PY, [], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async docsStatus(cwd: any) {
			return runPythonScript(DOCS_STATUS_PY, [], cwd, { write: false });
		},

		async deficiencyReport(cwd: any, since: any) {
			let day = "";
			if (since !== undefined && since !== null && since !== "") {
				day = requireSingleLine(since, "deficiency since", { max: 32 });
				if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "deficiency since must be YYYY-MM-DD");
				}
			}
			const payload = JSON.stringify({ since: day || null });
			return runPythonScript(DEFICIENCY_REPORT_PY, [payload], cwd, { write: false });
		},

		async docsPreview(cwd: any, fileRel: any, operationRel: any) {
			const file = safeProjectRelativePath(fileRel);
			if (!file) throw new WorkflowGatewayError("INVALID_PARAMS", "docs file must be a safe project-relative path");
			const opRel = safeProjectRelativePath(operationRel);
			if (!opRel)
				throw new WorkflowGatewayError("INVALID_PARAMS", "docs operationPath must be a safe project-relative path");
			return runPythonScript(DOCS_PREVIEW_PY, [file, opRel], cwd, { write: false });
		},

		async docsApply(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "docs apply input");
			const file = safeProjectRelativePath(obj.file);
			if (!file) throw new WorkflowGatewayError("INVALID_PARAMS", "docs file must be a safe project-relative path");
			if (
				typeof obj.operationJson !== "string" ||
				obj.operationJson.length === 0 ||
				obj.operationJson.length > 1048576
			) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "docs operationJson must be bounded non-empty string");
			}
			const expected = String(obj.expectedSha256 ?? "");
			if (!/^[0-9a-f]{64}$/i.test(expected))
				throw new WorkflowGatewayError("INVALID_PARAMS", "docs expectedSha256 must be 64 hex");
			const previewId = requireSingleLine(obj.previewId, "docs previewId", { max: 200 });
			const quote = requireSingleLine(obj.approvalQuote, "docs approval quote", { max: 2000 });
			const at = requireSingleLine(obj.confirmedAt, "docs confirmedAt", { max: 80 });
			return runPythonScript(
				DOCS_APPLY_PY,
				[file, obj.operationJson, expected.toLowerCase(), previewId, quote, at],
				cwd,
				{ write: true },
			);
		},

		async gitPreCheck(cwd: any, files: any) {
			if (!Array.isArray(files) || files.length === 0 || files.length > 100) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "git_pre_check files must be a non-empty array (<=100)");
			}
			const safeFiles = files.map((item, i) => {
				const rel = safeProjectRelativePath(item);
				if (!rel)
					throw new WorkflowGatewayError(
						"INVALID_PARAMS",
						`git_pre_check files[${i}] must be a safe project-relative path`,
					);
				return rel;
			});
			return runPythonScript(GIT_PRE_CHECK_PY, [JSON.stringify(safeFiles)], cwd, { write: false });
		},

		async gitCommit(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "git commit input");
			const allowed = ["message", "files"];
			const unknown = Object.keys(obj).find((key) => !allowed.includes(key));
			if (unknown) throw new WorkflowGatewayError("INVALID_PARAMS", `unknown git commit field: ${unknown}`);
			const message = requireMultiLine(obj.message, "git commit message", { max: 4000 });
			if (message.trim().length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "git commit message must not be empty");
			if (!Array.isArray(obj.files) || obj.files.length === 0 || obj.files.length > 100) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "git commit files must be a non-empty array (<=100)");
			}
			const safeFiles = obj.files.map((item: any, i: any) => {
				const rel = safeProjectRelativePath(item);
				if (!rel)
					throw new WorkflowGatewayError(
						"INVALID_PARAMS",
						`git commit files[${i}] must be a safe project-relative path`,
					);
				return rel;
			});
			return runPythonScript(GIT_COMMIT_PY, [message, JSON.stringify(safeFiles)], cwd, { write: true });
		},

		async serverPlan(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "server plan request");
			const ops = [
				"upload",
				"download",
				"remote-modify",
				"control-edit",
				"delete-quarantine",
				"restore",
				"backup",
				"job-submit",
				"job-stop",
				"job-cancel",
			];
			const allowed = [
				"op",
				"server",
				"target",
				"files",
				"payload_root",
				"overwrite",
				"action",
				"src",
				"dst",
				"file_mode",
				"local",
				"remote",
				"edits",
				"edits_text",
				"from_plan",
				"scheduler",
				"script",
				"job_class",
				"resources",
				"queue_evidence",
				"queue_evidence_text",
				"pid",
				"job_id",
				"limits",
				"existing_targets",
				"control_affects_computation",
				"expires_at",
			];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown server plan field: ${key}`);
			}
			if (!ops.includes(obj.op)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", `serverPlan op must be one of ${ops.join("|")}`);
			}
			const payload: any = { op: obj.op };
			payload.server = requireSingleLine(obj.server, "server code", { max: 64 });
			if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(payload.server))
				throw new WorkflowGatewayError("INVALID_PARAMS", "server code is invalid");
			payload.target = requireSingleLine(obj.target, "server target", { max: 500 });
			if (obj.payload_root !== undefined) {
				const rel = safeProjectRelativePath(obj.payload_root);
				if (!rel)
					throw new WorkflowGatewayError("INVALID_PARAMS", "payload_root must be a safe project-relative path");
				payload.payload_root = rel;
			}
			if (obj.local !== undefined) {
				const rel = safeProjectRelativePath(obj.local);
				if (!rel) throw new WorkflowGatewayError("INVALID_PARAMS", "local must be a safe project-relative path");
				payload.local = rel;
			}
			if (obj.files !== undefined) {
				if (!Array.isArray(obj.files))
					throw new WorkflowGatewayError("INVALID_PARAMS", "server files must be an array");
				if (obj.files.length > 1000) throw new WorkflowGatewayError("INVALID_PARAMS", "server files exceeds 1000");
				payload.files = obj.files.map((item: any, i: any) => {
					if (typeof item !== "string" || item.length === 0 || item.length > 300 || /[\x00-\x1f\x7f]/.test(item)) {
						throw new WorkflowGatewayError("INVALID_PARAMS", `server files[${i}] is invalid`);
					}
					return item;
				});
			}
			for (const boolKey of ["overwrite", "control_affects_computation"]) {
				if (obj[boolKey] !== undefined) {
					if (typeof obj[boolKey] !== "boolean")
						throw new WorkflowGatewayError("INVALID_PARAMS", `server ${boolKey} must be boolean`);
					payload[boolKey] = obj[boolKey];
				}
			}
			if (obj.pid !== undefined) {
				if (!Number.isInteger(obj.pid))
					throw new WorkflowGatewayError("INVALID_PARAMS", "server pid must be integer");
				payload.pid = obj.pid;
			}
			for (const key of allowed) {
				if (
					[
						"op",
						"server",
						"target",
						"payload_root",
						"local",
						"files",
						"overwrite",
						"control_affects_computation",
						"pid",
					].includes(key)
				)
					continue;
				if (obj[key] !== undefined) payload[key] = obj[key];
			}
			let serialized: any;
			try {
				serialized = JSON.stringify(payload);
			} catch {
				throw new WorkflowGatewayError("INVALID_PARAMS", "server plan request is not JSON-serializable");
			}
			if (typeof serialized !== "string" || serialized.length > 262144) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "server plan request exceeds 256KiB");
			}
			const result = await runPythonScript(SERVER_PLAN_PY, [serialized], cwd, { write: false });
			if (isRecord(result) && result.ok === true && isRecord(result.plan)) {
				const rootPath = cwd.replace(/\/+$/, "");
				result.plan = { ...sanitizePathStrings(result.plan, rootPath), ok: true };
			}
			return result;
		},

		async serverApprove(cwd: any, planJson: any, expectedPlanSha256: any, approvalQuote: any, approvedAt: any) {
			if (typeof planJson !== "string" || planJson.length === 0 || planJson.length > 524288) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "server planJson must be bounded non-empty string");
			}
			if (!/^[0-9a-f]{64}$/i.test(String(expectedPlanSha256 ?? ""))) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "server expectedPlanSha256 must be 64 hex");
			}
			const quote = requireSingleLine(approvalQuote, "server approval quote", { max: 1000 });
			const at =
				approvedAt === undefined || approvedAt === null
					? ""
					: requireSingleLine(approvedAt, "server approvedAt", { max: 80 });
			return runPythonScript(SERVER_APPROVE_PY, [planJson, expectedPlanSha256.toLowerCase(), quote, at], cwd, {
				write: true,
			});
		},

		async serverStatus(cwd: any, bundleId: any) {
			let bid = "";
			if (bundleId !== undefined && bundleId !== null && bundleId !== "") {
				bid = requireSingleLine(bundleId, "server bundleId", { max: 64 });
				if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(bid)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "server bundleId must match ^[a-z0-9][a-z0-9-]{2,63}$");
				}
			}
			return runPythonScript(SERVER_STATUS_PY, [bid], cwd, { write: false });
		},

		async serverCheck(cwd: any, bundleId: any) {
			const bid = requireSingleLine(bundleId, "server bundleId", { max: 64 });
			if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(bid)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "server bundleId must match ^[a-z0-9][a-z0-9-]{2,63}$");
			}
			return runPythonScript(SERVER_CHECK_PY, [bid], cwd, { write: false });
		},

		async runPlanUpdate(cwd: any, plan: any, patch = {}) {
			const planKey = requirePlanId(plan);
			const obj = requirePlainObject(patch, "run-plan patch");
			const allowed = ["cursor", "dispatch", "checkpoint", "delivery", "report"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown run_plan_update field: ${key}`);
			}
			if (!allowed.some((key) => obj[key] !== undefined)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_update requires at least one field");
			}
			if (obj.cursor !== undefined) {
				if (!isRecord(obj.cursor))
					throw new WorkflowGatewayError("INVALID_PARAMS", "run-plan cursor must be object");
				const cur: any = {};
				const allowedCur = ["kind", "id", "state"];
				for (const key of Object.keys(obj.cursor)) {
					if (!allowedCur.includes(key))
						throw new WorkflowGatewayError("INVALID_PARAMS", `unknown cursor field: ${key}`);
				}
				if (obj.cursor.kind !== undefined) {
					const kind = requireSingleLine(obj.cursor.kind, "cursor.kind", { max: 40 });
					if (!["plan", "code", "derivation", "mixed"].includes(kind))
						throw new WorkflowGatewayError("INVALID_PARAMS", "invalid cursor.kind");
					cur.kind = kind;
				}
				if (obj.cursor.id !== undefined) {
					if (obj.cursor.id !== null && (typeof obj.cursor.id !== "string" || obj.cursor.id.length > 120))
						throw new WorkflowGatewayError("INVALID_PARAMS", "invalid cursor.id");
					cur.id = obj.cursor.id;
				}
				if (obj.cursor.state !== undefined) {
					const state = requireSingleLine(obj.cursor.state, "cursor.state", { max: 40 });
					if (!["not_started", "in_progress", "review_pending", "done", "blocked"].includes(state))
						throw new WorkflowGatewayError("INVALID_PARAMS", "invalid cursor.state");
					cur.state = state;
				}
				obj.cursor = cur;
			}
			if (obj.dispatch !== undefined) {
				if (!isRecord(obj.dispatch))
					throw new WorkflowGatewayError("INVALID_PARAMS", "run-plan dispatch must be object");
				const d: any = {};
				const map: any = {
					childId: "child_id",
					slot: "slot",
					task: "task",
					state: "state",
					briefId: "brief_id",
					purpose: "purpose",
					role: "role",
					taskMode: "task_mode",
					dispatchMode: "dispatch_mode",
					reusedExisting: "reused_existing",
					agentId: "agent_id",
					dispatchReason: "dispatch_reason",
					constraintBasis: "constraint_basis",
					reviewMode: "review_mode",
					milestoneRisk: "milestone_risk",
					isolationLevel: "isolation_level",
					leakRisk: "leak_risk",
					usage: "usage",
				};
				for (const key of Object.keys(obj.dispatch)) {
					const target = map[key];
					if (!target) throw new WorkflowGatewayError("INVALID_PARAMS", `unknown dispatch field: ${key}`);
					const value = obj.dispatch[key];
					if (value === undefined) continue;
					if (target === "reused_existing") {
						if (typeof value !== "boolean")
							throw new WorkflowGatewayError("INVALID_PARAMS", "dispatch.reusedExisting must be boolean");
						d[target] = value;
					} else if (target === "usage") {
						if (!isRecord(value))
							throw new WorkflowGatewayError("INVALID_PARAMS", "dispatch.usage must be object");
						d[target] = value;
					} else {
						const text = requireSingleLine(String(value ?? ""), `dispatch.${key}`, {
							max: 600,
							allowEmpty: key !== "task",
						});
						if (text.length > 0) d[target] = text;
					}
				}
				if (d.child_id === undefined)
					throw new WorkflowGatewayError("INVALID_PARAMS", "dispatch.childId is required");
				obj.dispatch = d;
			}
			if (obj.checkpoint !== undefined) {
				if (!isRecord(obj.checkpoint))
					throw new WorkflowGatewayError("INVALID_PARAMS", "run-plan checkpoint must be object");
				for (const key of Object.keys(obj.checkpoint)) {
					if (!["valid", "evidence", "at"].includes(key))
						throw new WorkflowGatewayError("INVALID_PARAMS", `unknown checkpoint field: ${key}`);
				}
				if (typeof obj.checkpoint.valid !== "boolean")
					throw new WorkflowGatewayError("INVALID_PARAMS", "checkpoint.valid must be boolean");
				if (!Array.isArray(obj.checkpoint.evidence) || obj.checkpoint.evidence.length > 50) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "checkpoint.evidence must be array (<=50)");
				}
				const evidence = obj.checkpoint.evidence.map((item: any, i: any) =>
					requireSingleLine(item, `checkpoint.evidence[${i}]`, { max: 500 }),
				);
				const cp: any = { valid: obj.checkpoint.valid, evidence };
				if (obj.checkpoint.at !== undefined)
					cp.at = requireSingleLine(obj.checkpoint.at, "checkpoint.at", { max: 80 });
				obj.checkpoint = cp;
			}
			if (obj.delivery !== undefined) {
				if (!isRecord(obj.delivery))
					throw new WorkflowGatewayError("INVALID_PARAMS", "run-plan delivery must be object");
				const del: any = {};
				for (const key of Object.keys(obj.delivery)) {
					if (!["status", "report"].includes(key))
						throw new WorkflowGatewayError("INVALID_PARAMS", `unknown delivery field: ${key}`);
				}
				if (obj.delivery.status !== undefined) {
					const status = requireSingleLine(obj.delivery.status, "delivery.status", { max: 40 });
					if (!["in_progress", "awaiting_acceptance", "incomplete", "blocked"].includes(status))
						throw new WorkflowGatewayError("INVALID_PARAMS", "invalid delivery.status");
					del.status = status;
				}
				if (obj.delivery.report !== undefined) {
					if (obj.delivery.report !== null)
						del.report =
							safeProjectRelativePath(obj.delivery.report) ??
							(() => {
								throw new WorkflowGatewayError(
									"INVALID_PARAMS",
									"delivery.report must be project-relative path or null",
								);
							})();
					else del.report = null;
				}
				obj.delivery = del;
			}
			if (obj.report !== undefined) {
				if (!isRecord(obj.report))
					throw new WorkflowGatewayError("INVALID_PARAMS", "run-plan report must be object");
				for (const key of Object.keys(obj.report)) {
					if (!["content", "deliveryStatus"].includes(key))
						throw new WorkflowGatewayError("INVALID_PARAMS", `unknown report field: ${key}`);
				}
				const content = requireMultiLine(obj.report.content, "report.content", { max: 200000 });
				if (content.trim().length === 0)
					throw new WorkflowGatewayError("INVALID_PARAMS", "report.content must not be empty");
				const rp: any = { content };
				if (obj.report.deliveryStatus !== undefined) {
					const status = requireSingleLine(obj.report.deliveryStatus, "report.deliveryStatus", { max: 40 });
					if (!["in_progress", "awaiting_acceptance", "incomplete", "blocked"].includes(status))
						throw new WorkflowGatewayError("INVALID_PARAMS", "invalid report.deliveryStatus");
					rp.delivery_status = status;
				}
				obj.report = rp;
			}
			const json = JSON.stringify(obj);
			if (json.length > 300000)
				throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_update payload too large");
			const args = [planKey, json];
			if (runPlanBudget) args.push(JSON.stringify(runPlanBudget));
			return runPythonScript(RUN_PLAN_UPDATE_PY, args, cwd, { write: true });
		},

		async runPlanBrief(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "run-plan brief input");
			const allowed = [
				"plan",
				"purpose",
				"role",
				"taskMode",
				"criterion",
				"ttl",
				"dispatchMode",
				"reusedExisting",
				"agentId",
				"dispatchReason",
				"constraintBasis",
				"reviewMode",
				"milestoneRisk",
				"isolationLevel",
				"rolesFile",
			];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown run_plan_brief field: ${key}`);
			}
			const planKey = requirePlanId(obj.plan);
			const payload: any = { plan: planKey };
			const purpose = requireSingleLine(obj.purpose, "brief purpose", { max: 40 });
			if (!["execute", "blind", "audit", "evidence"].includes(purpose)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "brief purpose must be execute|blind|audit|evidence");
			}
			payload.purpose = purpose;
			if (obj.role !== undefined) {
				const role = requireSingleLine(obj.role, "brief role", { max: 40 });
				if (!["worker", "thinker", "reviewer"].includes(role))
					throw new WorkflowGatewayError("INVALID_PARAMS", "brief role must be worker|thinker|reviewer");
				payload.role = role;
			}
			if (obj.taskMode !== undefined) {
				const mode = requireSingleLine(obj.taskMode, "brief taskMode", { max: 40 });
				if (!["artifact", "evidence"].includes(mode))
					throw new WorkflowGatewayError("INVALID_PARAMS", "brief taskMode must be artifact|evidence");
				payload.task_mode = mode;
			}
			if (obj.criterion !== undefined)
				payload.criterion = requireSingleLine(obj.criterion, "brief criterion", { max: 40 });
			if (obj.ttl !== undefined) {
				if (!Number.isInteger(obj.ttl) || obj.ttl < 30 || obj.ttl > 86400)
					throw new WorkflowGatewayError("INVALID_PARAMS", "brief ttl must be integer 30..86400");
				payload.ttl_seconds = obj.ttl;
			}
			if (obj.dispatchMode !== undefined) {
				const mode = requireSingleLine(obj.dispatchMode, "brief dispatchMode", { max: 40 });
				if (!["fresh", "fork", "continue"].includes(mode))
					throw new WorkflowGatewayError("INVALID_PARAMS", "brief dispatchMode must be fresh|fork|continue");
				payload.dispatch_mode = mode;
			}
			if (obj.reusedExisting !== undefined) {
				if (typeof obj.reusedExisting !== "boolean")
					throw new WorkflowGatewayError("INVALID_PARAMS", "brief reusedExisting must be boolean");
				payload.reused_existing = obj.reusedExisting;
			}
			for (const [key, target] of [
				["agentId", "agent_id"],
				["dispatchReason", "dispatch_reason"],
				["constraintBasis", "constraint_basis"],
				["reviewMode", "review_mode"],
				["milestoneRisk", "milestone_risk"],
				["isolationLevel", "isolation_level"],
				["rolesFile", "roles_file"],
			]) {
				if (obj[key] !== undefined)
					payload[target] = requireSingleLine(obj[key], `brief ${key}`, { max: 600, allowEmpty: true });
			}
			const json = JSON.stringify(payload);
			if (json.length > 32768) throw new WorkflowGatewayError("INVALID_PARAMS", "brief payload too large");
			return runPythonScript(RUN_PLAN_BRIEF_PY, [json], cwd, { write: true });
		},

		async runPlanVerifyBrief(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "verify-brief input");
			const allowed = [
				"briefId",
				"purpose",
				"role",
				"taskMode",
				"templateVersion",
				"promptText",
				"promptFile",
				"routeProvider",
				"routeModel",
				"finalClose",
			];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown verify_brief field: ${key}`);
			}
			const payload: any = {
				brief_id: requireSingleLine(obj.briefId, "verify-brief briefId", { max: 80 }),
				purpose: requireSingleLine(obj.purpose, "verify-brief purpose", { max: 40 }),
				role: requireSingleLine(obj.role, "verify-brief role", { max: 40 }),
				task_mode: requireSingleLine(obj.taskMode, "verify-brief taskMode", { max: 40 }),
				template_version: requireSingleLine(obj.templateVersion, "verify-brief templateVersion", { max: 40 }),
			};
			if (obj.promptText !== undefined) {
				if (typeof obj.promptText !== "string" || obj.promptText.length === 0 || obj.promptText.length > 1048576) {
					throw new WorkflowGatewayError(
						"INVALID_PARAMS",
						"verify-brief promptText must be a bounded non-empty string",
					);
				}
				payload.prompt_text = obj.promptText;
			} else if (obj.promptFile !== undefined) {
				const rel = safeProjectRelativePath(obj.promptFile);
				if (!rel)
					throw new WorkflowGatewayError(
						"INVALID_PARAMS",
						"verify-brief promptFile must be a safe project-relative path",
					);
				payload.prompt_file = rel;
			} else {
				throw new WorkflowGatewayError("INVALID_PARAMS", "verify-brief requires promptText or promptFile");
			}
			for (const [key, target] of [
				["routeProvider", "route_provider"],
				["routeModel", "route_model"],
			]) {
				if (obj[key] !== undefined)
					payload[target] = requireSingleLine(obj[key], `verify-brief ${key}`, { max: 200, allowEmpty: true });
			}
			if (obj.finalClose !== undefined) {
				if (typeof obj.finalClose !== "boolean")
					throw new WorkflowGatewayError("INVALID_PARAMS", "verify-brief finalClose must be boolean");
				payload.final_close = obj.finalClose;
			}
			const json = JSON.stringify(payload);
			if (json.length > 1200000) throw new WorkflowGatewayError("INVALID_PARAMS", "verify-brief payload too large");
			return runPythonScript(RUN_PLAN_VERIFY_BRIEF_PY, [json], cwd, { write: false });
		},

		async archivePhasePlan(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "archive plan input");
			const allowed = ["phase", "plans", "slug", "reason", "merge", "unacceptedArchive"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown archive plan field: ${key}`);
			}
			const phase = requirePhaseQuery(obj.phase);
			const payload: any = { phase };
			if (obj.plans !== undefined) {
				if (!Array.isArray(obj.plans) || obj.plans.length === 0 || obj.plans.length > 50) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "archive plans must be a non-empty array (<=50)");
				}
				payload.plans = obj.plans.map((item: any, i: any) => {
					const key = requirePlanId(item);
					if (!key.startsWith(`${phase}-`))
						throw new WorkflowGatewayError("INVALID_PARAMS", `archive plan[${i}] does not belong to phase`);
					return key;
				});
			}
			if (obj.slug !== undefined) {
				const slug = requireSingleLine(obj.slug, "archive slug", { max: 64 });
				if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(slug)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "archive slug is invalid");
				}
				payload.slug = slug;
			}
			if (obj.reason !== undefined)
				payload.reason = requireSingleLine(obj.reason, "archive reason", { max: 600, allowEmpty: true });
			for (const key of ["merge", "unacceptedArchive"]) {
				if (obj[key] !== undefined) {
					if (typeof obj[key] !== "boolean")
						throw new WorkflowGatewayError("INVALID_PARAMS", `archive ${key} must be boolean`);
					payload[key === "unacceptedArchive" ? "unaccepted_archive" : key] = obj[key];
				}
			}
			const json = JSON.stringify(payload);
			if (json.length > 32768) throw new WorkflowGatewayError("INVALID_PARAMS", "archive plan payload too large");
			return runPythonScript(ARCHIVE_PHASE_PLAN_PY, [json], cwd, { write: false });
		},

		async archivePhasePlanJson(cwd: any, input = {}) {
			const obj = requirePlainObject(input, "archive plan input");
			const allowed = ["phase", "plans", "slug", "reason", "merge", "unacceptedArchive"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown archive plan field: ${key}`);
			}
			const phase = requirePhaseQuery(obj.phase);
			const payload: any = { phase };
			if (obj.plans !== undefined) {
				if (!Array.isArray(obj.plans) || obj.plans.length === 0 || obj.plans.length > 50) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "archive plans must be a non-empty array (<=50)");
				}
				payload.plans = obj.plans.map((item: any, i: any) => {
					const key = requirePlanId(item);
					if (!key.startsWith(`${phase}-`))
						throw new WorkflowGatewayError("INVALID_PARAMS", `archive plan[${i}] does not belong to phase`);
					return key;
				});
			}
			if (obj.slug !== undefined) {
				const slug = requireSingleLine(obj.slug, "archive slug", { max: 64 });
				if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(slug))
					throw new WorkflowGatewayError("INVALID_PARAMS", "archive slug is invalid");
				payload.slug = slug;
			}
			if (obj.reason !== undefined)
				payload.reason = requireSingleLine(obj.reason, "archive reason", { max: 600, allowEmpty: true });
			for (const key of ["merge", "unacceptedArchive"]) {
				if (obj[key] !== undefined) {
					if (typeof obj[key] !== "boolean")
						throw new WorkflowGatewayError("INVALID_PARAMS", `archive ${key} must be boolean`);
					payload[key === "unacceptedArchive" ? "unaccepted_archive" : key] = obj[key];
				}
			}
			const json = JSON.stringify(payload);
			if (json.length > 32768) throw new WorkflowGatewayError("INVALID_PARAMS", "archive plan payload too large");
			return runPythonScript(ARCHIVE_PHASE_PLAN_JSON_PY, [json], cwd, { write: false });
		},

		async archiveApplyPlanJson(
			cwd: any,
			planJson: any,
			expectedPlanSha256: any,
			approvalQuote: any,
			approvedAt: any,
		) {
			if (typeof planJson !== "string" || planJson.length === 0 || planJson.length > 524288) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "archive planJson must be a bounded non-empty string");
			}
			const expected = String(expectedPlanSha256 ?? "");
			if (!/^[0-9a-f]{64}$/i.test(expected)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "archive expectedPlanSha256 must be a 64-char sha256");
			}
			const quote = requireSingleLine(approvalQuote, "archive approval quote", { max: 1000 });
			const at = requireSingleLine(approvedAt, "archive approvedAt", { max: 80 });
			return runPythonScript(ARCHIVE_APPLY_JSON_PY, [planJson, expected.toLowerCase(), quote, at], cwd, {
				write: true,
			});
		},

		async archiveList(cwd: any, packageType: any) {
			let type = "";
			if (packageType !== undefined && packageType !== null && packageType !== "") {
				type = requireSingleLine(packageType, "archive packageType", { max: 40 });
				if (!["phase", "records", "history"].includes(type)) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "archive packageType must be phase|records|history");
				}
			}
			const result = await runPythonScript(ARCHIVE_READ_PY, ["list", "", type, "false"], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async archiveShow(cwd: any, packageId: any) {
			const id = requireArchivePackageId(packageId);
			const result = await runPythonScript(ARCHIVE_READ_PY, ["show", id, "", "false"], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async archiveVerify(cwd: any, packageId: any, deep = false) {
			const id = requireArchivePackageId(packageId);
			if (typeof deep !== "boolean") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "archive verify deep must be boolean");
			}
			const result = await runPythonScript(ARCHIVE_READ_PY, ["verify", id, "", String(deep)], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async applyPhaseAcceptance(cwd: any, phase: any, accepted: any) {
			const query = requirePhaseQuery(phase);
			if (typeof accepted !== "boolean") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "phase acceptance accepted must be boolean");
			}
			return runPythonScript(APPLY_PHASE_ACCEPTANCE_PY, [query, String(accepted)], cwd, { write: true });
		},

		async reviewSnapshot(cwd: any, snapshotId: any) {
			const id = requireSingleLine(snapshotId, "snapshot id", { max: 40 });
			if (!/^rs-[0-9a-f]{16}$/.test(id)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "snapshotId must match rs-<16 hex>");
			}
			const result = await runPythonScript(REVIEW_SNAPSHOT_PY, [id], cwd, { write: false });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				return { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async contentReviewSnapshot(cwd: any, phase: any, plan: any, input = {}) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			if (!planKey.startsWith(`${query}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "content review snapshot plan does not belong to phase");
			}
			const obj = requirePlainObject(input, "content review snapshot");
			const allowed = ["summaryTitle", "summaryMd", "entry", "include"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown content review snapshot field: ${key}`);
			}
			const payload: any = {
				summary_title: requireSingleLine(obj.summaryTitle, "snapshot summaryTitle", { max: 300 }),
				summary_md: requireMultiLine(obj.summaryMd, "snapshot summaryMd", { max: 8000 }),
			};
			if (payload.summary_md.trim().length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "snapshot summaryMd must not be empty");
			payload.entry =
				obj.entry === undefined
					? ""
					: requireSingleLine(obj.entry, "snapshot entry", { max: 1000, allowEmpty: true });
			if (obj.include !== undefined) {
				if (!Array.isArray(obj.include) || obj.include.length > 100) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "snapshot include must be an array (<=100)");
				}
				payload.include = obj.include.map((item: any, i: any) => {
					const rel = safeProjectRelativePath(item);
					if (!rel)
						throw new WorkflowGatewayError(
							"INVALID_PARAMS",
							`snapshot include[${i}] must be a safe project-relative path`,
						);
					return rel;
				});
			}
			const json = JSON.stringify(payload);
			if (json.length > 65536)
				throw new WorkflowGatewayError("INVALID_PARAMS", "content review snapshot payload too large");
			let result = await runPythonScript(CONTENT_REVIEW_SNAPSHOT_PY, [query, planKey, json], cwd, { write: true });
			if (isRecord(result) && result.ok === true) {
				const rootPath = cwd.replace(/\/+$/, "");
				result = { ...sanitizePathStrings(result, rootPath), ok: true };
			}
			return result;
		},

		async recordContentReview(cwd: any, phase: any, plan: any, input = {}) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			if (!planKey.startsWith(`${query}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "content review plan does not belong to phase");
			}
			const obj = requirePlainObject(input, "content review");
			const allowed = [
				"status",
				"reviewer",
				"inputsHash",
				"findings",
				"exemptions",
				"summaryTitle",
				"summaryMd",
				"entry",
				"scope",
				"snapshotId",
			];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown content review field: ${key}`);
			}
			const status = requireSingleLine(obj.status, "content review status", { max: 40 });
			const reviewer = requireSingleLine(obj.reviewer, "content review reviewer", { max: 120 });
			const payload: any = { status, reviewer };
			if (obj.inputsHash !== undefined) {
				const h = requireSingleLine(obj.inputsHash, "content review inputsHash", { max: 128 });
				payload.inputs_hash = h;
			}
			for (const [key, target] of [
				["findings", "findings"],
				["exemptions", "exemptions"],
			]) {
				if (obj[key] !== undefined) {
					if (!Array.isArray(obj[key]) || obj[key].length > 50) {
						throw new WorkflowGatewayError("INVALID_PARAMS", `content review ${key} must be an array (<=50)`);
					}
					for (let i = 0; i < obj[key].length; i += 1) {
						const item = requirePlainObject(obj[key][i], `content review ${key}[${i}]`);
						const fields = key === "findings" ? ["finding_id", "check", "detail"] : ["finding_id", "reason"];
						for (const f of Object.keys(item)) {
							if (!fields.includes(f))
								throw new WorkflowGatewayError("INVALID_PARAMS", `unknown content review ${key} field: ${f}`);
						}
						for (const f of fields) {
							requireSingleLine(item[f], `content review ${key}[${i}].${f}`, {
								max: 600,
								allowEmpty: f === "detail",
							});
						}
					}
					payload[target] = obj[key];
				}
			}
			if (obj.summaryTitle !== undefined)
				payload.summary_title = requireSingleLine(obj.summaryTitle, "content review summaryTitle", { max: 300 });
			if (obj.summaryMd !== undefined)
				payload.summary_md = requireMultiLine(obj.summaryMd, "content review summaryMd", { max: 8000 });
			if (obj.entry !== undefined)
				payload.entry = requireSingleLine(obj.entry, "content review entry", { max: 1000, allowEmpty: true });
			if (obj.scope !== undefined) {
				if (!Array.isArray(obj.scope) || obj.scope.length > 100) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "content review scope must be an array (<=100)");
				}
				payload.scope = obj.scope.map((item: any, i: any) => {
					const rel = safeProjectRelativePath(item);
					if (!rel)
						throw new WorkflowGatewayError(
							"INVALID_PARAMS",
							`content review scope[${i}] must be a safe project-relative path`,
						);
					return rel;
				});
			}
			if (obj.snapshotId !== undefined)
				payload.snapshot_id = requireSingleLine(obj.snapshotId, "content review snapshotId", { max: 120 });
			const json = JSON.stringify(payload);
			if (json.length > 131072) throw new WorkflowGatewayError("INVALID_PARAMS", "content review payload too large");
			return runPythonScript(RECORD_CONTENT_REVIEW_PY, [query, planKey, json], cwd, { write: true });
		},

		async closePlan(cwd: any, phase: any, plan: any, input = {}) {
			const query = requirePhaseQuery(phase);
			const planKey = requirePlanId(plan);
			if (!planKey.startsWith(`${query}-`)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "close plan does not belong to phase");
			}
			const obj = requirePlainObject(input, "close plan");
			const allowed = ["summaryTitle", "summaryMd", "entry", "evidencePaths", "snapshotId", "expectedRevision"];
			for (const key of Object.keys(obj)) {
				if (!allowed.includes(key))
					throw new WorkflowGatewayError("INVALID_PARAMS", `unknown close plan field: ${key}`);
			}
			const payload: any = {
				summary_title: requireSingleLine(obj.summaryTitle, "close summaryTitle", { max: 300 }),
				summary_md: requireMultiLine(obj.summaryMd, "close summaryMd", { max: 8000 }),
			};
			if (payload.summary_md.trim().length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "close summaryMd must not be empty");
			if (obj.entry !== undefined)
				payload.entry = requireSingleLine(obj.entry, "close entry", { max: 1000, allowEmpty: true });
			if (obj.evidencePaths !== undefined) {
				if (!Array.isArray(obj.evidencePaths) || obj.evidencePaths.length > 50) {
					throw new WorkflowGatewayError("INVALID_PARAMS", "close evidencePaths must be an array (<=50)");
				}
				payload.evidence_paths = obj.evidencePaths.map((item: any, i: any) => {
					const rel = safeProjectRelativePath(item);
					if (!rel)
						throw new WorkflowGatewayError(
							"INVALID_PARAMS",
							`close evidencePaths[${i}] must be a safe project-relative path`,
						);
					return rel;
				});
			}
			if (obj.snapshotId !== undefined)
				payload.snapshot_id = requireSingleLine(obj.snapshotId, "close snapshotId", { max: 120 });
			if (obj.expectedRevision !== undefined) {
				if (
					!Number.isInteger(obj.expectedRevision) ||
					obj.expectedRevision < 0 ||
					obj.expectedRevision > 1_000_000_000
				) {
					throw new WorkflowGatewayError(
						"INVALID_PARAMS",
						"close expectedRevision must be a non-negative integer",
					);
				}
				payload.expected_revision = obj.expectedRevision;
			}
			const json = JSON.stringify(payload);
			if (json.length > 131072) throw new WorkflowGatewayError("INVALID_PARAMS", "close plan payload too large");
			return runPythonScript(CLOSE_PLAN_PY, [query, planKey, json], cwd, { write: true });
		},

		async briefStatus(cwd: any, briefId: any) {
			const bid = requireSingleLine(briefId, "brief id", { max: 64 });
			if (!/^b-[0-9a-f]{16}$/.test(bid) && !/^b-[A-Za-z0-9._-]{1,64}$/.test(bid)) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "brief id is invalid");
			}
			return runPythonScript(BRIEF_STATUS_PY, [bid], cwd, { write: false });
		},

		async briefList(cwd: any, includeExpired = false) {
			if (typeof includeExpired !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "brief includeExpired must be boolean");
			return runPythonScript(BRIEF_LIST_PY, [String(includeExpired)], cwd, { write: false });
		},

		async runPlanResolve(cwd: any, plan: any) {
			const key = requirePlanId(plan);
			return runRunPlanOp(["run-plan", "resolve", key, "--cwd", cwd], cwd, [0, 1]);
		},

		async runPlanStatus(cwd: any, plan: any) {
			const key = requirePlanId(plan);
			return runRunPlanOp(["run-plan", "status", key, "--cwd", cwd], cwd, [0, 2]);
		},

		async runPlanInit(cwd: any, plan: any) {
			const key = requirePlanId(plan);
			return runRunPlanOp(["run-plan", "init", key, "--cwd", cwd], cwd, [0, 1]);
		},
	};
}
