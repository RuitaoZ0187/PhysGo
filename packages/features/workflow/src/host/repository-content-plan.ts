import { normalizeMerge } from "../engine/save-work/merge.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { normalizeAssessments } from "./repository-assessment.ts";
import { deficienciesSchema, normalizeDeficiencies } from "./repository-deficiency.ts";
import { normalizeFindings } from "./repository-findings.ts";
import type { Row } from "./repository-plan.ts";
import { normalizeContentReviews } from "./repository-review.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

export class SavePlanError extends Error {
	readonly reason: string;
	constructor(reason: string, message: string) {
		super(message);
		this.reason = reason;
	}
}
export function expectSave(
	value: unknown,
	message = "Invalid or unsupported save_content field",
	code = "INVALID_PLAN",
): asserts value {
	if (!value) throw new SavePlanError(code, message);
}
function closed(value: unknown, keys: string[]): asserts value is Row {
	expectSave(isPlainObject(value) && Object.keys(value).every((k) => keys.includes(k)));
}
function line(value: unknown, limit: number) {
	expectSave(
		typeof value === "string" &&
			!!value.trim() &&
			value.trim().length <= limit &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
	);
	return value.trim();
}
function phaseId(v: unknown) {
	const raw = line(v, 32);
	expectSave(/^\d{1,3}(?:\.\d{1,3}){0,4}$/.test(raw));
	const phase = normalizePhaseNumber(raw);
	expectSave(phase);
	return phase;
}
function planId(v: unknown, phase: string) {
	const raw = line(v, 36);
	expectSave(/^\d{1,3}(?:\.\d{1,3}){0,4}-\d{1,2}$/.test(raw));
	const plan = normalizePlanKey(raw);
	expectSave(plan?.startsWith(`${phase}-`) && !plan.endsWith("-00"));
	return plan!;
}
function normalizeT6(value: unknown) {
	closed(value, ["dispositions", "attestations"]);
	const out: Row = {};
	if (value.dispositions !== undefined) {
		expectSave(Array.isArray(value.dispositions) && value.dispositions.length <= 500);
		out.dispositions = value.dispositions.map((d: unknown) => {
			closed(d, ["key", "status", "reason"]);
			return {
				key: line(d.key, 400),
				status: line(d.status, 40),
				...(d.reason !== undefined ? { reason: line(d.reason, 600) } : {}),
			};
		});
	}
	if (value.attestations !== undefined) {
		expectSave(isPlainObject(value.attestations) && Object.keys(value.attestations).length <= 50);
		out.attestations = Object.fromEntries(Object.entries(value.attestations).map(([key, v]) => [key, line(v, 600)]));
	}
	return out;
}
function normalizeState(value: unknown, phase: string) {
	closed(value, ["patches", "decisions", "results", "openQuestions", "pendingTodos", "recordSession"]);
	const out = normalizeFindings(value, phase);
	for (const key of ["openQuestions", "pendingTodos"]) {
		const items = value[key];
		if (items === undefined) continue;
		expectSave(Array.isArray(items) && items.length <= 50);
		out[key] = items.map((v) => line(v, 600));
	}
	const session = value.recordSession;
	if (session !== undefined) {
		closed(session, ["stoppedAt", "resumeFile"]);
		expectSave(session.resumeFile === undefined || session.resumeFile === "PhysGo/CONTEXT.md");
		out.recordSession = {
			stoppedAt: line(session.stoppedAt, 600),
			...(session.resumeFile ? { resumeFile: session.resumeFile } : {}),
		};
	}
	return out;
}
function normalizeContext(value: unknown, phase: string) {
	closed(value, ["entries", "overview"]);
	const out: { entries?: { phase: string; plan: string; entry: string }[]; overview?: string } = {};
	if (value.entries !== undefined) {
		expectSave(Array.isArray(value.entries) && value.entries.length <= 50);
		if (value.entries.length)
			out.entries = value.entries.map((v: unknown) => {
				closed(v, ["phase", "plan", "entry"]);
				expectSave(phaseId(v.phase) === phase, "Context entries must refer to the focus phase.");
				return { phase, plan: planId(v.plan, phase), entry: line(v.entry, 1000) };
			});
	}
	if (value.overview !== undefined) {
		const s = value.overview;
		expectSave(
			typeof s === "string" &&
				s.length <= 8000 &&
				!!s.trim() &&
				!/[\p{Cc}\p{Cs}\p{Cf}\p{Zp}\p{Zl}]/u.test(s.replace(/\r?\n|\t/g, "")) &&
				!/^\s*(?:#{1,6}\s|~~~)/m.test(s) &&
				!s.includes(String.fromCharCode(96).repeat(3)),
		);
		out.overview = s;
	}
	return out;
}
function normalizeClosures(raw: unknown, phase: string) {
	expectSave(Array.isArray(raw) && raw.length <= 10, "Expected up to ten plan closures.");
	const seen = new Set<string>();
	return raw.map((item) => {
		closed(item, ["phase", "plan", "summaryTitle", "summaryMd", "entry", "evidencePaths", "snapshotId"]);
		const plan = planId(item.plan, phase);
		expectSave(
			(item.phase === undefined || phaseId(item.phase) === phase) && !seen.has(plan),
			"Duplicate or unrelated plan closure.",
		);
		seen.add(plan);
		const summaryTitle = line(item.summaryTitle, 300);
		const summaryMd = item.summaryMd;
		expectSave(
			typeof summaryMd === "string" &&
				summaryMd.length <= 8000 &&
				summaryMd.trim() &&
				!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(summaryMd.replace(/\r?\n|\t/g, "")),
			"Invalid plan summary.",
		);
		const entry = item.entry === undefined ? undefined : item.entry === "" ? "" : line(item.entry, 1000);
		let evidencePaths: string[] | undefined;
		if (item.evidencePaths !== undefined) {
			expectSave(Array.isArray(item.evidencePaths) && item.evidencePaths.length <= 30);
			evidencePaths = item.evidencePaths.map((p) => {
				const path = line(p, 300);
				expectSave(
					!/[\\:]/u.test(path) && path.split("/").every((v) => v && !v.startsWith(".") && !v.startsWith("~")),
					"Invalid evidence path.",
				);
				return path;
			});
		}
		const snapshotId = item.snapshotId === undefined ? undefined : line(item.snapshotId, 120);
		expectSave(!snapshotId || /^rs-[0-9a-f]{16}$/.test(snapshotId), "Invalid snapshot id.");
		return {
			phase,
			plan,
			summaryTitle,
			summaryMd,
			...(entry !== undefined ? { entry } : {}),
			...(evidencePaths ? { evidencePaths } : {}),
			...(snapshotId ? { snapshotId } : {}),
		};
	});
}
const hex = /^[\da-f]{64}$/i;
export function normalizeContent(input: unknown) {
	closed(input, ["op", "savePlan"]);
	expectSave(input.op === "save_content" && validateNoForbiddenKeys(input).ok);
	const p = input.savePlan;
	closed(p, [
		"phase",
		"kind",
		"schemaVersion",
		"focusPlan",
		"preconditions",
		"merge",
		"state",
		"context",
		"deficiencies",
		"assessments",
		"contentReviews",
		"close",
		"phaseAcceptance",
		"t6",
		"clearDirty",
		"contentHash",
	]);
	expectSave(
		(p.kind === undefined || p.kind === "save_content_plan") &&
			(p.schemaVersion === undefined || p.schemaVersion === 1),
	);
	const phase = phaseId(p.phase);
	const pre = p.preconditions;
	closed(pre, ["phaseRevision", "dirty", "stateDigest", "stateValid", "stateDiverged", "mirrorSyncPending"]);
	const rev = pre.phaseRevision;
	const merge = p.merge === undefined ? undefined : normalizeMerge(p.merge);
	if (p.close !== undefined || p.phaseAcceptance !== undefined)
		expectSave(
			[p.context, p.state, p.merge, p.assessments, p.contentReviews, p.deficiencies].every((v) => v === undefined),
			"Save changes and request acceptance separately.",
		);
	const decisionOnly =
		Array.isArray(p.close) &&
		p.close.length === 1 &&
		!p.clearDirty &&
		[p.context, p.state, p.assessments, p.contentReviews, p.deficiencies, p.phaseAcceptance].every(
			(v) => v === undefined,
		);
	expectSave(
		typeof rev === "number" &&
			Number.isInteger(rev) &&
			rev >= 0 &&
			rev <= 1e9 &&
			(pre.dirty === true || ((merge || decisionOnly) && pre.dirty === false)),
	);
	if (merge)
		expectSave(
			!p.close && p.phaseAcceptance === undefined && !p.assessments && !p.contentReviews && !p.state,
			"Use merge changes for State. Keep plan and phase decisions separate.",
		);
	const preconditions: Row = { phaseRevision: rev, dirty: pre.dirty };
	if (pre.stateDigest !== undefined) {
		expectSave(typeof pre.stateDigest === "string" && hex.test(pre.stateDigest));
		preconditions.stateDigest = pre.stateDigest.toLowerCase();
	}
	for (const k of ["stateValid", "stateDiverged", "mirrorSyncPending"]) {
		if (pre[k] === undefined) continue;
		expectSave(pre[k] === (k === "stateValid"), "State preconditions indicate a blocker.");
		preconditions[k] = pre[k];
	}
	const state = p.state === undefined ? {} : normalizeState(p.state, phase);
	const context = p.context === undefined ? {} : normalizeContext(p.context, phase);
	const deficiencies = p.deficiencies === undefined ? [] : normalizeDeficiencies(p.deficiencies);
	const assessments = p.assessments === undefined ? [] : normalizeAssessments(p.assessments, phase);
	const contentReviews = p.contentReviews === undefined ? [] : normalizeContentReviews(p.contentReviews, phase);
	const close = p.close === undefined ? [] : normalizeClosures(p.close, phase);
	expectSave(p.phaseAcceptance === undefined || typeof p.phaseAcceptance === "boolean");
	const t6 = p.t6 === undefined ? {} : normalizeT6(p.t6);
	expectSave(p.clearDirty === undefined || typeof p.clearDirty === "boolean");
	expectSave(
		merge?.changes.length ||
			deficiencies.length ||
			assessments.length ||
			contentReviews.length ||
			close.length ||
			p.phaseAcceptance !== undefined ||
			Object.keys(state).length ||
			Object.keys(context).length ||
			p.clearDirty === true,
		"No save actions requested",
	);
	const normalized = {
		schemaVersion: 1,
		kind: "save_content_plan",
		phase,
		...(p.focusPlan !== undefined ? { focusPlan: planId(p.focusPlan, phase) } : {}),
		preconditions,
		...(merge ? { merge } : {}),
		...(p.state !== undefined ? { state } : {}),
		...(p.context !== undefined ? { context } : {}),
		...(deficiencies.length ? { deficiencies } : {}),
		...(assessments.length ? { assessments } : {}),
		...(contentReviews.length ? { contentReviews } : {}),
		...(close.length ? { close } : {}),
		...(p.phaseAcceptance !== undefined ? { phaseAcceptance: p.phaseAcceptance } : {}),
		...(Object.keys(t6).length ? { t6 } : {}),
		...(p.clearDirty !== undefined ? { clearDirty: p.clearDirty } : {}),
	};
	const contentHash = sha256Hex(JSON.stringify(normalized));
	expectSave(
		p.contentHash === undefined || (typeof p.contentHash === "string" && p.contentHash.toLowerCase() === contentHash),
		"Proposed hash does not match the normalized save plan.",
		"CONTENT_HASH_MISMATCH",
	);
	return {
		op: "save_content" as const,
		opId: `sc-${contentHash.slice(0, 32)}`,
		contentHash,
		normalized,
		revision: rev,
	};
}
export type ContentChange = ReturnType<typeof normalizeContent>;
const assessmentStatus = { type: "string", enum: ["pass", "fail", "inconclusive"] };
const evidence = { type: "array", minItems: 1, maxItems: 50, items: { type: "string", maxLength: 300 } };
const scopeKeys = { phase: { type: "string" }, plan: { type: "string" } };
export const reviewFields = {
	summaryTitle: { type: "string", maxLength: 300 },
	summaryMd: { type: "string", maxLength: 8000 },
	entry: { type: "string", maxLength: 1000 },
	scope: { type: "array", maxItems: 100, items: { type: "string" } },
	snapshotId: { type: "string", pattern: "^rs-[0-9a-f]{16}$" },
	reviewer: { type: "string" },
	inputsHash: { type: "string" },
	findings: {
		type: "array",
		items: {
			type: "object",
			required: ["finding_id", "check"],
			properties: { finding_id: { type: "string" }, check: { type: "string" }, detail: { type: "string" } },
			additionalProperties: false,
		},
	},
	exemptions: {
		type: "array",
		items: {
			type: "object",
			required: ["finding_id", "reason"],
			properties: { finding_id: { type: "string" }, reason: { type: "string" } },
			additionalProperties: false,
		},
	},
};
export const reviewStatus = {
	type: "string",
	enum: ["pass", "fail", "inconclusive", "blocked", "pass_with_exemptions"],
};
const judgementFields = {
	assessments: {
		type: "array",
		maxItems: 20,
		items: {
			type: "object",
			additionalProperties: false,
			required: ["plan", "source", "status", "evidence"],
			properties: {
				...scopeKeys,
				status: assessmentStatus,
				source: { type: "string", enum: ["mechanical", "ai-assisted"] },
				provisional: { type: "boolean" },
				reviewed_by: { type: "string" },
				evidence,
				criteria: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["criterion_id", "status", "evidence"],
						properties: {
							criterion_id: { type: "string" },
							status: assessmentStatus,
							evidence,
							reviewed_by: { type: "string" },
						},
					},
				},
			},
		},
	},
	contentReviews: {
		type: "array",
		maxItems: 10,
		items: {
			type: "object",
			required: ["plan", "status", "reviewer"],
			additionalProperties: false,
			properties: { ...scopeKeys, ...reviewFields, status: reviewStatus },
		},
	},
};
export const savePlanSchema = {
	type: "object",
	additionalProperties: false,
	required: ["phase", "preconditions"],
	description:
		"After save_plan, submit the proposed changes, current preconditions and reviewed candidate dispositions. Only propose close or phaseAcceptance for an explicit human decision. Approval is requested separately.",
	properties: {
		schemaVersion: { type: "integer", enum: [1] },
		kind: { type: "string", enum: ["save_content_plan"] },
		phase: { type: "string" },
		focusPlan: { type: "string" },
		close: {
			type: "array",
			maxItems: 10,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["plan", "summaryTitle", "summaryMd"],
				properties: {
					...scopeKeys,
					summaryTitle: reviewFields.summaryTitle,
					summaryMd: reviewFields.summaryMd,
					entry: reviewFields.entry,
					snapshotId: reviewFields.snapshotId,
					evidencePaths: { type: "array", maxItems: 30, items: { type: "string", maxLength: 300 } },
				},
			},
		},
		phaseAcceptance: {
			type: "boolean",
			description:
				"Decide the entire phase only on explicit human request. True requires every declared plan to be closed.",
		},
		merge: {
			type: "object",
			description:
				"Reviewed Save Work: id, selection, baseVersion, summary, changes [{section, text, id?, phase?, status?, refs?, reason?}]. Confirm the focused project. No acceptance.",
		},
		preconditions: {
			type: "object",
			required: ["phaseRevision", "dirty"],
			properties: {
				phaseRevision: { type: "integer" },
				dirty: { type: "boolean" },
				stateDigest: { type: "string" },
				stateValid: { type: "boolean" },
				stateDiverged: { type: "boolean" },
				mirrorSyncPending: { type: "boolean" },
			},
			additionalProperties: false,
		},
		context: {
			type: "object",
			additionalProperties: false,
			properties: {
				entries: {
					type: "array",
					maxItems: 50,
					items: {
						type: "object",
						required: ["phase", "plan", "entry"],
						properties: {
							phase: { type: "string" },
							plan: { type: "string" },
							entry: { type: "string", maxLength: 1000 },
						},
						additionalProperties: false,
					},
				},
				overview: { type: "string", maxLength: 8000 },
			},
		},
		state: {
			type: "object",
			additionalProperties: false,
			description: "Present complete replacement lists and every proposed change before approval.",
			properties: {
				patches: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["field", "value"],
						properties: {
							field: { type: "string", enum: ["Last Activity", "Last Activity Description", "Status"] },
							value: { type: "string" },
						},
					},
				},
				decisions: {
					type: "array",
					maxItems: 20,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["summary"],
						properties: { phase: { type: "string" }, summary: { type: "string" }, rationale: { type: "string" } },
					},
				},
				results: {
					type: "array",
					maxItems: 20,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["id", "description"],
						properties: {
							id: { type: "string" },
							phase: { type: "string" },
							description: { type: "string" },
							equation: { type: "string" },
							units: { type: "string" },
							validity: { type: "string" },
							verified: { type: "boolean" },
						},
					},
				},
				openQuestions: { type: "array", maxItems: 50, items: { type: "string", maxLength: 600 } },
				pendingTodos: { type: "array", maxItems: 50, items: { type: "string", maxLength: 600 } },
				recordSession: {
					type: "object",
					additionalProperties: false,
					required: ["stoppedAt"],
					properties: {
						stoppedAt: { type: "string" },
						resumeFile: { type: "string", enum: ["PhysGo/CONTEXT.md"] },
					},
				},
			},
		},
		deficiencies: deficienciesSchema,
		...judgementFields,
		t6: {
			type: "object",
			additionalProperties: false,
			properties: {
				dispositions: {
					type: "array",
					maxItems: 500,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["key", "status"],
						properties: {
							key: { type: "string" },
							status: {
								type: "string",
								enum: ["accepted", "superseded", "irrelevant-with-reason", "unresolved"],
							},
							reason: { type: "string" },
						},
					},
				},
				attestations: {
					type: "object",
					description: "Map reviewed gaps to nonempty explanations. Never assume indirect writes were checked.",
					additionalProperties: { type: "string" },
				},
			},
		},
		clearDirty: { type: "boolean" },
		contentHash: { type: "string" },
	},
};
