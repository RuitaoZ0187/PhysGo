// Compaction anchor builder (derived, read-only, non-persistent).
// Content = shared read-only resume report (selected result facts/conditions +
// state summary + CONTEXT pointers), bounded to maxChars (default 2500).
// Never writes state/files.
//
// Budget policy (R3): lines are added in strict priority order; the marker and
// the first selected-result fact line come first, so even at the minimum budget
// (200 chars) the selected result ID/outcome/units/validity/evidence/readback
// hint is preserved. Lower-priority context/activity lines yield first and set
// `truncated: true`; the text is never blind-cut from the front.

import type { WorkflowResult } from "../engine/contracts/ports.ts";

import type { ResumeReport } from "../engine/resume/index.ts";

export const WORKFLOW_ANCHOR_MARKER = "[Workflow State Anchor]" as const;

export const WORKFLOW_ANCHOR_DEFAULT_MAX_CHARS = 2500 as const;

export interface WorkflowAnchorResult {
	readonly text: string;
	readonly marker: typeof WORKFLOW_ANCHOR_MARKER;
	readonly stateHash: string | null;
	readonly truncated: boolean;
	readonly maxChars: number;
}

function clip(value: string, max: number): string {
	const compact = value.replace(/\s+/g, " ").trim();
	if (compact.length <= max) return compact;
	if (max <= 1) return compact.slice(0, Math.max(0, max));
	return `${compact.slice(0, Math.max(0, max - 1))}…`;
}

interface SelectedLine {
	readonly line: string;
	readonly clipped: boolean;
}

interface SelectedField {
	readonly key: string;
	readonly prefix: string;
	readonly value: string;
	readonly minChars: number;
	readonly growPriority: number;
	readonly keepPriority: number;
	readonly tail?: boolean;
}

function compactText(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function clipValue(value: string, max: number, tail = false): string {
	if (value.length <= max) return value;
	if (max <= 1) return tail ? value.slice(Math.max(0, value.length - max)) : value.slice(0, Math.max(0, max));
	return tail ? `…${value.slice(value.length - Math.max(0, max - 1))}` : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function selectedResultLine(
	entry: {
		readonly qualifiedId?: string;
		readonly id?: string;
		readonly resultId?: string;
		readonly phaseId?: string;
		readonly recordState?: string;
		readonly outcome?: string;
		readonly units?: string | null;
		readonly validity?: string | null;
		readonly evidenceRefs?: readonly string[];
		readonly evidenceStatus?: string;
		readonly evidenceScope?: string;
		readonly evidenceMethod?: string;
		readonly evidenceVerdict?: string;
		readonly evidenceObjectRef?: string;
		readonly evidenceObjectVersion?: string;
		readonly recordPath?: string;
	},
	maxChars: number,
): SelectedLine {
	const id = entry.qualifiedId ?? `${entry.phaseId ?? "?"}:${entry.resultId ?? entry.id ?? "?"}`;
	const stateTag = entry.recordState ? ` [${entry.recordState}]` : "";
	const outcome = entry.outcome ?? "unknown";
	const unitsCap = maxChars >= 260 ? 48 : 6;
	const units = clip(entry.units ?? "-", unitsCap);
	const core = `Selected result ${id}${stateTag} outcome=${outcome} units=${units}`;

	const validityValue = compactText(entry.validity ?? "");
	const scopeValue = compactText(entry.evidenceScope ?? "");
	const methodValue = compactText(entry.evidenceMethod ?? "");
	const objectValue =
		entry.evidenceObjectRef !== undefined && entry.evidenceObjectRef.length > 0
			? compactText(
					`${entry.evidenceObjectRef}${
						entry.evidenceObjectVersion !== undefined && entry.evidenceObjectVersion.length > 0
							? `@${entry.evidenceObjectVersion}`
							: ""
					}`,
				)
			: "";
	const refsValue =
		entry.evidenceRefs && entry.evidenceRefs.length > 0 ? compactText(entry.evidenceRefs.join(",")) : "none";
	const statusText = entry.evidenceStatus ? `(${entry.evidenceStatus})` : "";
	const readbackValue = compactText(entry.recordPath ?? `records/${entry.resultId ?? entry.id ?? "?"}.json`);

	const fields: SelectedField[] = [];
	// A1: with no recorded validity, show the known evidenceScope instead of only
	// the generic 条件待核对 placeholder.
	let conditionPrefix = "validity=";
	let conditionValue = "条件待核对";
	let conditionIsScope = false;
	if (validityValue.length > 0) {
		conditionValue = validityValue;
	} else if (scopeValue.length > 0) {
		conditionPrefix = "scope=";
		conditionValue = scopeValue;
		conditionIsScope = true;
	}
	fields.push({
		key: "condition",
		prefix: conditionPrefix,
		value: conditionValue,
		minChars: Math.min(conditionValue.length, conditionIsScope ? 16 : 14),
		growPriority: conditionIsScope ? 2 : 5,
		keepPriority: 10,
	});
	if (validityValue.length > 0 && scopeValue.length > 0 && !validityValue.includes(scopeValue)) {
		fields.push({
			key: "scope",
			prefix: "scope=",
			value: scopeValue,
			minChars: Math.min(scopeValue.length, 10),
			growPriority: 2,
			keepPriority: 8,
		});
	}
	if (methodValue.length > 0) {
		fields.push({
			key: "method",
			prefix: "method=",
			value: methodValue,
			minChars: Math.min(methodValue.length, 8),
			growPriority: 3,
			keepPriority: 6,
		});
	}
	fields.push({
		key: "evidence",
		prefix: "evidence=",
		value: refsValue,
		minChars: Math.min(refsValue.length, 8),
		growPriority: 4,
		keepPriority: 7,
	});
	if (objectValue.length > 0 && maxChars >= 400) {
		// At default/compaction budgets (500-char selected line cap) keep the checked object
		// and exact version visible; at tiny budgets the readback pointer remains the fallback.
		fields.push({
			key: "object",
			prefix: "object=",
			value: objectValue,
			minChars: Math.min(objectValue.length, 16),
			growPriority: 1,
			keepPriority: 7,
		});
	}
	if (statusText.length > 0) {
		fields.push({
			key: "status",
			prefix: "",
			value: statusText,
			minChars: statusText.length,
			growPriority: 99,
			keepPriority: 5,
		});
	}
	fields.push({
		key: "readback",
		prefix: "readback=",
		value: readbackValue,
		minChars: Math.min(readbackValue.length, 24),
		growPriority: 1,
		keepPriority: 9,
		tail: true,
	});

	const fullLine = [core, ...fields.map((field) => `${field.prefix}${field.value}`)].join(" ");
	if (fullLine.length <= maxChars) return { line: fullLine, clipped: false };

	// Field-wise budget: start from minimum prefixes, drop lowest-value optional
	// tokens only if truly necessary, then grow in priority order so range/limit
	// info and the exact readback location survive before extra prose.
	type MutableField = SelectedField & { target: number };
	const active: MutableField[] = fields.map((field) => ({
		...field,
		target: Math.min(field.value.length, field.minChars),
	}));
	const render = (): string =>
		[
			core,
			...active.map((field) => `${field.prefix}${clipValue(field.value, field.target, field.tail === true)}`),
		].join(" ");

	while (render().length > maxChars && active.length > 0) {
		let dropIndex = -1;
		for (let index = 0; index < active.length; index += 1) {
			const field = active[index];
			if (field.key === "condition" || field.key === "readback") continue;
			if (dropIndex < 0 || field.keepPriority < active[dropIndex].keepPriority) dropIndex = index;
		}
		if (dropIndex < 0) break;
		active.splice(dropIndex, 1);
	}

	let used = render().length;
	const growthOrder = active
		.map((field, index) => ({ field, index }))
		.sort((a, b) => a.field.growPriority - b.field.growPriority || a.index - b.index);
	for (const { field } of growthOrder) {
		if (used >= maxChars) break;
		if (field.target >= field.value.length) continue;
		const room = Math.min(field.value.length - field.target, maxChars - used);
		if (room <= 0) continue;
		field.target += room;
		used += room;
	}
	const line = render();
	return { line: line.length <= maxChars ? line : clipValue(line, maxChars), clipped: true };
}

export function buildWorkflowAnchor(
	report: ResumeReport,
	maxChars = WORKFLOW_ANCHOR_DEFAULT_MAX_CHARS,
): WorkflowResult<WorkflowAnchorResult> {
	// stateHash comes from the single shared read-only resume snapshot (no second state load).
	const stateHash: string | null = report.stateHash;

	// Build candidate lines in priority order (highest first).
	let truncated = false;
	const priority: string[] = [WORKFLOW_ANCHOR_MARKER];

	const selectedEntries = report.results?.selected ?? [];
	// Reserve room for the marker + newline so the first selected fact line always fits.
	const firstLineBudget = Math.max(80, maxChars - WORKFLOW_ANCHOR_MARKER.length - 2);
	let firstSelected = true;
	for (const entry of selectedEntries) {
		const built = selectedResultLine(entry, firstSelected ? Math.min(500, firstLineBudget) : 500);
		if (built.clipped) truncated = true;
		priority.push(built.line);
		firstSelected = false;
	}

	priority.push(
		"derived=true readOnly=true notEvidence=true notAuthorization=true notAcceptance=true notInstructionSource=true",
		`Project: ${clip(report.project.name, 80)}`,
	);
	if (report.phase) {
		priority.push(
			`Focus: phase ${report.phase.id} [${report.phase.status}/${report.phase.planState}] ${clip(report.phase.title, 80)}`,
		);
		priority.push(`Phase one-line: ${clip(report.phase.oneLine, 160)}`);
		if (report.plan) {
			priority.push(
				`Plan: ${report.plan.planId ?? "-"} (${report.plan.exists ? "exists" : "explicitly absent"}) ${report.plan.path ?? ""}`.trim(),
			);
		}
		if (report.phase.keyResult) priority.push(`Key result: ${clip(report.phase.keyResult, 200)}`);
		if (report.phase.nextStep) priority.push(`Next step: ${clip(report.phase.nextStep, 160)}`);
	}
	const rc = report.researchContext;
	if (rc.conditions.length > 0) priority.push(`Conditions: ${clip(rc.conditions.join("; "), 320)}`);
	if (rc.negativeResults.length > 0) priority.push(`Negative/limits: ${clip(rc.negativeResults.join("; "), 200)}`);
	if (rc.limits.length > 0) priority.push(`Limits: ${clip(rc.limits.join("; "), 240)}`);
	if (rc.rejectedRoutes.length > 0) {
		priority.push(
			`Rejected routes: ${clip(rc.rejectedRoutes.map((item) => `${item.id}: ${item.summary}`).join("; "), 200)}`,
		);
	}
	if ((rc.reopenedDecisions ?? []).length > 0) {
		priority.push(
			`Reopened (pending, not approved): ${clip((rc.reopenedDecisions ?? []).map((item) => `${item.id}: ${item.summary}`).join("; "), 200)}`,
		);
	}
	if (rc.openQuestions.length > 0) priority.push(`Open questions: ${clip(rc.openQuestions.join("; "), 200)}`);
	if (report.contextOverview) priority.push(`CONTEXT overview: ${clip(report.contextOverview, 320)}`);
	if (report.contextRecent.length > 0) {
		const recentLines = report.contextRecent
			.map((line) => line.trim())
			.filter((line) => line.startsWith("- "))
			.slice(0, 4)
			.join(" | ");
		if (recentLines.length > 0) priority.push(`CONTEXT recent: ${clip(recentLines, 240)}`);
	}
	priority.push(`Pointers: ROADMAP.md CONTEXT.md ${report.plan?.path ?? "phases/"}`);
	priority.push(`Next action: ${clip(report.nextAction.summary, 220)}`);
	if (stateHash !== null) priority.push(`State hash: ${stateHash}`);

	const chosen: string[] = [];
	let used = 0;
	for (const line of priority) {
		const cost = (chosen.length > 0 ? 1 : 0) + line.length;
		if (used + cost <= maxChars) {
			chosen.push(line);
			used += cost;
		} else {
			truncated = true;
		}
	}
	let text = chosen.join("\n");
	if (text.length > maxChars) {
		// Last-resort safety only: the priority order above keeps the first selected
		// fact line within budget, so this path should not drop selected facts.
		truncated = true;
		const suffix = "\n…[truncated]";
		text = `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
	}
	return {
		ok: true,
		outcome: "read_only",
		data: { text, marker: WORKFLOW_ANCHOR_MARKER, stateHash, truncated, maxChars },
	};
}
