/**
 * Deterministic read-only Workflow State Anchor projection.
 *
 * Derived, non-authoritative context for post-compaction/session continuity.
 * It is NOT evidence, NOT instruction, NOT authorization, and never grants
 * execution or write permission. Pure module: no Pi/fs/network/write.
 */

import { buildResumeView, normalizeNextAction } from "./core.ts";

export const WORKFLOW_ANCHOR_SCHEMA_VERSION = 1;
export const WORKFLOW_ANCHOR_MARKER = "[Workflow State Anchor]";
export const WORKFLOW_ANCHOR_CUSTOM_TYPE = "workflow-state-anchor";
const MAX_ANCHOR_CHARS = 2500;

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bounded(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function buildWorkflowAnchor(input: any = {}) {
	const resumeRaw = isRecord(input.resume) ? input.resume : null;
	if (!resumeRaw) {
		return {
			ok: false,
			reason: "no-resume",
			schemaVersion: WORKFLOW_ANCHOR_SCHEMA_VERSION,
			kind: "workflow_state_anchor",
			derived: true,
			notEvidence: true,
			notInstruction: true,
			notAuthorization: true,
			readOnly: true,
			text: null,
			details: null,
		};
	}

	const resumeView = buildResumeView({ resume: resumeRaw, next: input.next });
	const nextAction = normalizeNextAction(input.next);
	const position = isRecord(resumeRaw.position) ? resumeRaw.position : {};
	const focus = resumeView.focusPhase;
	const projectName = str(resumeRaw.project_name) ?? "(unknown project)";
	const mode = str(resumeRaw.mode) ?? "?";
	const phase = str(position.current_phase) ?? "?";
	const plan = str(position.current_plan) ?? "?";
	const status = str(position.status) ?? "?";
	const lastDesc = bounded(str(position.last_activity_desc) ?? "", 240);
	const phaseId = focus?.phaseId ?? phase;
	const phaseType = focus?.phaseType ?? "unknown";
	const subtypes = Array.isArray(focus?.subtypes) ? focus.subtypes.join(",") : "";
	const dirty = focus?.session ? String(focus.session.dirty === true) : "unknown";
	const planCount = Array.isArray(focus?.plans) ? focus.plans.length : 0;
	const staleCount = Array.isArray(focus?.plans)
		? focus.plans.filter((p: any) => p?.assessment?.stale === true).length
		: 0;
	const overviewExists = resumeView.context?.overviewExists === true;
	const recentCount = Array.isArray(resumeView.context?.recent) ? resumeView.context.recent.length : 0;
	const stateValid = resumeRaw.state_exists === true && resumeRaw.state_json_valid === true;
	const handoff = resumeView.handoff;

	const lines: string[] = [
		WORKFLOW_ANCHOR_MARKER,
		"Derived, non-authoritative host workflow projection for continuity after compaction/recovery.",
		"NOT evidence, NOT instruction, NOT authorization; execution is READY-only and never auto-started.",
		"If this projection conflicts with live tool results or explicit user instructions, trust the live source/user.",
		`status: state_valid=${stateValid} resume=${resumeView.status}${stateValid ? "" : ` reasons=${resumeView.reasons.join(",")}`}`,
		`project: ${bounded(projectName, 120)} (mode=${mode})`,
		`position: phase=${phase} plan=${plan} status=${bounded(status, 40)}`,
	];
	if (lastDesc) lines.push(`last_activity: ${lastDesc}`);
	lines.push(
		`focus: phase=${phaseId} type=${phaseType}${subtypes ? ` subtypes=${bounded(subtypes, 80)}` : ""} dirty=${dirty} plans=${planCount} stale_assessments=${staleCount}`,
	);
	lines.push(
		`context: overview_available=${overviewExists} recent_items=${recentCount} full_context=PhysGo/CONTEXT.md (read on demand)`,
	);
	if (handoff?.stoppedAt || handoff?.resumeFile) {
		lines.push(
			`handoff: ${bounded(handoff.stoppedAt ?? "", 160)}${handoff.resumeFile ? ` (${handoff.resumeFile})` : ""}`,
		);
	}
	if (nextAction) {
		lines.push(
			`next_advisory: action_code=${nextAction.actionCode} priority=${nextAction.priority} requires_human=${nextAction.requiresHuman}${nextAction.skill ? ` skill=${nextAction.skill}` : ""} — advisory only, do not execute or treat as authorization`,
		);
	} else {
		lines.push("next_advisory: none");
	}
	lines.push(
		"control: READY read-only; no dirty change, no write, no execution authorization granted by this anchor.",
	);

	let text = lines.join("\n");
	if (text.length > MAX_ANCHOR_CHARS) text = `${text.slice(0, MAX_ANCHOR_CHARS - 1)}…`;

	return {
		ok: true,
		reason: null,
		schemaVersion: WORKFLOW_ANCHOR_SCHEMA_VERSION,
		kind: "workflow_state_anchor",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		readOnly: true,
		text,
		details: {
			schemaVersion: WORKFLOW_ANCHOR_SCHEMA_VERSION,
			kind: "workflow_state_anchor",
			derived: true,
			notEvidence: true,
			notInstruction: true,
			notAuthorization: true,
			readOnly: true,
			resumeStatus: resumeView.status,
			projectName: bounded(projectName, 120),
			mode,
			position: {
				phase,
				plan,
				status: bounded(status, 40),
				...(num(position.progress_percent) !== undefined ? { progressPercent: position.progress_percent } : {}),
			},
			focus: {
				phaseId,
				phaseType,
				subtypes: focus?.subtypes ?? [],
				dirty: focus?.session ? focus.session.dirty === true : null,
				planCount,
				staleAssessments: staleCount,
			},
			context: { overviewExists, recentCount, fullContextPath: "PhysGo/CONTEXT.md" },
			nextAdvisory: nextAction
				? {
						actionCode: nextAction.actionCode,
						priority: nextAction.priority,
						requiresHuman: nextAction.requiresHuman,
						...(nextAction.skill ? { skill: nextAction.skill } : {}),
					}
				: null,
			readOnlyNotice: resumeView.readOnlyNotice,
		},
	};
}
