/**
 * Generic Working Checkpoint pure module (Step 2a).
 *
 * Pure functions only: this module performs no filesystem, network, process,
 * session-manager, extension-hook, model-client or UI access, and it never
 * writes a session or file. Callers supply already completed, legal,
 * contiguous historical spans; this module only formats a prompt,
 * parses/validates checkpoint objects, plans bounded segments and validates
 * net token shrink.
 *
 * Fixed, domain-agnostic schema (no domain-specific template):
 *   - goal & constraints
 *   - current state / completed / in progress / blocked
 *   - key decisions & rationale
 *   - key reasoning, assumptions & intermediate conclusions
 *   - attempted / rejected / abandoned paths
 *   - evidence, artifacts & references
 *   - open questions & next steps
 *   - raw anchors (raw seq / entry id / call id / file / url / user reference)
 *
 * A checkpoint is DERIVED historical material: it is not evidence, not a new
 * instruction and not authorization. Source anchors are mandatory for key
 * assertions/evidence; a checkpoint may never cite another checkpoint/summary
 * as evidence. Validation is fail-closed and does not fabricate missing data.
 */

export const WORKING_CHECKPOINT_SCHEMA_VERSION = 1;
export const WORKING_CHECKPOINT_KIND = "working_checkpoint";
export const WORKING_CHECKPOINT_MARKER = "[Working Checkpoint · derived, not evidence · raw anchors]";
export const WORKING_CHECKPOINT_ESTIMATE_METHOD =
	"chars/4 (Math.ceil) on rendered checkpoint text; injectable via estimator(text)";

export const WORKING_CHECKPOINT_NOTES = Object.freeze([
	"derived:true — checkpoint is derived historical material, NOT evidence, NOT a new instruction, NOT authorization.",
	"Structure validation is not semantic validation; semantic correctness must be reviewed/recalled from raw sources.",
	"Old thinking material may inform task-level basis/conclusions/failure reasons but is not copied as an internal reasoning transcript.",
	"Raw JSONL/branch entries remain authoritative; deleted/shadowed raw anchors must be read through the allowed recall view.",
]);

export const CHECKPOINT_SECTION_DEFS = Object.freeze([
	{ key: "goalAndConstraints", heading: "目标与约束" },
	{ key: "state", heading: "当前状态 / 已完成 / 进行中 / 阻塞" },
	{ key: "decisions", heading: "关键决策与理由" },
	{ key: "reasoningAndAssumptions", heading: "关键推理、假设与中间结论" },
	{ key: "attemptedAndRejected", heading: "已尝试/已否决/已废弃路径" },
	{ key: "evidenceAndArtifacts", heading: "证据、工件与引用" },
	{ key: "openQuestionsAndNextSteps", heading: "未决问题与下一步" },
	{ key: "rawAnchors", heading: "原文锚点（raw seq / entry id / file path）" },
]);

export const CHECKPOINT_SECTION_KEYS = Object.freeze(CHECKPOINT_SECTION_DEFS.map((d) => d.key));

export const CHECKPOINT_SECTION_HEADINGS = Object.freeze(
	Object.fromEntries(CHECKPOINT_SECTION_DEFS.map((d) => [d.key, d.heading])),
);

export const CHECKPOINT_ENTRY_KINDS = Object.freeze([
	"goal",
	"constraint",
	"user_requirement",
	"user_constraint",
	"carried_fact",
	"verified_fact",
	"model_judgment",
	"pending_hypothesis",
	"decision",
	"rejected_decision",
	"superseded_decision",
	"reasoning_conclusion",
	"assumption",
	"attempted",
	"rejected",
	"abandoned",
	"evidence",
	"artifact",
	"reference",
	"completed",
	"in_progress",
	"blocked",
	"open_question",
	"next_step",
]);

export const CHECKPOINT_ALLOWED_KINDS = Object.freeze({
	goalAndConstraints: Object.freeze([
		"goal",
		"user_requirement",
		"constraint",
		"user_constraint",
		"carried_fact",
		"verified_fact",
		"model_judgment",
		"pending_hypothesis",
	]),
	state: Object.freeze(["completed", "in_progress", "blocked", "pending_hypothesis", "carried_fact"]),
	decisions: Object.freeze([
		"decision",
		"rejected_decision",
		"superseded_decision",
		"carried_fact",
		"verified_fact",
		"model_judgment",
	]),
	reasoningAndAssumptions: Object.freeze([
		"reasoning_conclusion",
		"assumption",
		"pending_hypothesis",
		"carried_fact",
		"verified_fact",
		"model_judgment",
	]),
	attemptedAndRejected: Object.freeze([
		"attempted",
		"rejected",
		"rejected_decision",
		"abandoned",
		"superseded_decision",
	]),
	evidenceAndArtifacts: Object.freeze(["evidence", "artifact", "reference", "verified_fact"]),
	openQuestionsAndNextSteps: Object.freeze(["open_question", "next_step", "pending_hypothesis", "blocked"]),
});

export const ANCHOR_PREFIXES = Object.freeze(["seq", "entry", "call", "file", "url", "user"]);
export const DERIVED_ANCHOR_PREFIXES = Object.freeze(["checkpoint", "summary", "derived", "compaction"]);

const EVIDENCE_LIKE_KINDS = new Set(["verified_fact", "evidence", "artifact", "reference"]);

const ANCHOR_REQUIRED_KINDS = new Set([
	"user_requirement",
	"user_constraint",
	"carried_fact",
	"verified_fact",
	"evidence",
	"artifact",
	"reference",
]);

const NUMERIC_ANCHOR_EXEMPT_KINDS = new Set([
	"open_question",
	"next_step",
	"blocked",
	"in_progress",
	"completed",
	"attempted",
	"abandoned",
	"pending_hypothesis",
	"assumption",
]);

const KEY_ASSERTION_RE =
	/(?<![A-Za-z_])\d+(?:\.\d+){1,}(?![A-Za-z_])|\d{3,}|(?<![A-Za-z_])10\.\d{4,}\/\S+|https?:\/\/\S+|arXiv:\s*\d|\bv\d+(?:\.\d+)+\b/i;
const SECTION_KEYS = new Set(CHECKPOINT_SECTION_KEYS);
const ALL_ENTRY_KINDS = new Set(CHECKPOINT_ENTRY_KINDS);

export const CHECKPOINT_PLANNER_DEFAULTS = Object.freeze({
	maxCalls: 8,
	maxMergeCalls: 1,
	maxCompressions: 10,
	maxCostUnits: Infinity,
	costPerCall: 1,
});

export const CHECKPOINT_NET_GAIN_DEFAULTS = Object.freeze({
	minimumNetGainTokens: 1_000,
	estimationErrorTokens: 0,
});

export function defaultCheckpointTokenEstimator(text: unknown): number {
	const value = typeof text === "string" ? text : String(text ?? "");
	return Math.ceil(value.length / 4);
}

function isPlainObject(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isNonNegNumber(value: unknown): value is number {
	if (!isFiniteNumber(value)) return false;
	return value >= 0;
}

function isNonNegInteger(value: unknown): value is number {
	if (typeof value !== "number" || !Number.isInteger(value)) return false;
	return value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function uniqueStrings(values: Iterable<unknown>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (typeof value !== "string") continue;
		if (seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

interface CheckpointError {
	code: string;
	path: string;
	message: string;
	details?: unknown;
}

function makeError(code: string, path: string, message: string, details?: unknown): CheckpointError {
	const error: CheckpointError = { code, path, message };
	if (details !== undefined) error.details = details;
	return error;
}

function normalizeHeadingKey(heading: unknown): string {
	return String(heading ?? "")
		.replace(/\s+/g, "")
		.replace(/（/g, "(")
		.replace(/）/g, ")")
		.toLowerCase();
}

const HEADING_LOOKUP = new Map(CHECKPOINT_SECTION_DEFS.map((d) => [normalizeHeadingKey(d.heading), d.key]));

/**
 * Parse one anchor token. Accepted prefixes: seq, entry, call, file, url, user.
 * Checkpoint/summary/derived/compaction prefixes are explicitly treated as
 * derived and rejected (never valid evidence anchors).
 */
export function parseAnchorToken(token: unknown): any {
	if (typeof token !== "string") {
		return { ok: false, error: "anchor-not-string", message: "Anchor must be a string." };
	}
	const text = token.trim();
	if (!text || /[\r\n\0]/.test(text)) {
		return { ok: false, error: "invalid-anchor", message: "Anchor must be a single non-empty line." };
	}
	const colon = text.indexOf(":");
	if (colon <= 0) {
		return { ok: false, error: "invalid-anchor-format", message: "Anchor must use prefix:value format." };
	}
	const prefix = text.slice(0, colon).trim().toLowerCase();
	const value = text.slice(colon + 1).trim();
	if (DERIVED_ANCHOR_PREFIXES.includes(prefix)) {
		return {
			ok: false,
			derived: true,
			prefix,
			value,
			error: "derived-anchor-not-allowed",
			message: "Derived/checkpoint/summary anchors are not raw evidence anchors.",
		};
	}
	if (prefix === "baseline") {
		if (!value) {
			return {
				ok: false,
				error: "empty-anchor-value",
				message: "Anchor baseline: requires a previous checkpoint id.",
			};
		}
		return { ok: true, prefix, value, baseline: true };
	}
	if (prefix === "legacy") {
		if (!value) {
			return { ok: false, error: "empty-anchor-value", message: "Anchor legacy: requires a legacy summary id." };
		}
		return { ok: true, prefix, value, legacy: true };
	}
	if (!ANCHOR_PREFIXES.includes(prefix)) {
		return { ok: false, error: "unknown-anchor-prefix", message: `Unknown anchor prefix: ${prefix || "(empty)"}.` };
	}
	if (!value) {
		return { ok: false, error: "empty-anchor-value", message: `Anchor ${prefix}: requires a value.` };
	}
	if (prefix === "seq") {
		if (!/^\d+$/.test(value)) {
			return { ok: false, error: "invalid-seq-anchor", message: "seq anchor value must be a non-negative integer." };
		}
		return { ok: true, prefix, value, seq: Number(value) };
	}
	return { ok: true, prefix, value };
}

function validateAnchorList(
	anchors: unknown,
	path: string,
	errors: CheckpointError[],
	options: { evidenceLike?: boolean } = {},
) {
	if (!Array.isArray(anchors)) {
		errors.push(makeError("invalid-anchors", path, "anchors must be an array of anchor strings."));
		return;
	}
	const seen = new Set<string>();
	for (let i = 0; i < anchors.length; i += 1) {
		const parsed = parseAnchorToken(anchors[i]);
		if (!parsed.ok) {
			const code = parsed.derived
				? options.evidenceLike
					? "derived-used-as-evidence"
					: "derived-anchor-not-allowed"
				: parsed.error;
			errors.push(makeError(code, `${path}[${i}]`, parsed.message, { anchor: String(anchors[i]) }));
			continue;
		}
		if (seen.has(anchors[i])) {
			// Duplicate anchors are tolerated but noted by validation warnings elsewhere.
			continue;
		}
		seen.add(anchors[i]);
	}
}

const CHECKPOINT_TOP_KEYS = new Set([
	"schemaVersion",
	"kind",
	"derived",
	"notEvidence",
	"notInstruction",
	"notAuthorization",
	"checkpointId",
	"baseCheckpointId",
	"legacySummaryId",
	"supersedes",
	"sourceRanges",
	"watermark",
	"uncovered",
	"toVerify",
	"sections",
]);
const WATERMARK_KEYS = new Set([
	"entryCount",
	"leafId",
	"branchId",
	"generation",
	"capturedAt",
	"chunkIndex",
	"chunkCount",
	"chunkId",
]);
const SOURCE_RANGE_KEYS = new Set(["startSeq", "endSeq", "entryIds"]);
const UNCOVERED_ITEM_KEYS = new Set(["reason", "range"]);
const UNCOVERED_RANGE_KEYS = new Set(["startSeq", "endSeq"]);
const TO_VERIFY_ITEM_KEYS = new Set(["text", "anchors"]);
const SECTION_ITEM_KEYS = new Set(["kind", "text", "anchors", "supersedes"]);

function rejectUnknownFields(
	raw: Record<string, any>,
	allowed: ReadonlySet<string>,
	path: string,
	errors: CheckpointError[],
): void {
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			errors.push(
				makeError(
					"unknown-field",
					path ? `${path}.${key}` : key,
					`Unknown field "${key}" is not allowed in this checkpoint object.`,
					{ field: key },
				),
			);
		}
	}
}

function validateSourceRanges(
	ranges: unknown,
	path: string,
	errors: CheckpointError[],
	options: { requireContiguousCoverage?: boolean } = {},
): any[] {
	if (!Array.isArray(ranges) || ranges.length === 0) {
		errors.push(makeError("missing-source-ranges", path, "sourceRanges must be a non-empty array."));
		return [];
	}
	const normalized: any[] = [];
	for (let i = 0; i < ranges.length; i += 1) {
		const r = ranges[i];
		const p = `${path}[${i}]`;
		if (!isPlainObject(r)) {
			errors.push(makeError("invalid-source-range", p, "source range must be an object."));
			continue;
		}
		rejectUnknownFields(r, SOURCE_RANGE_KEYS, p, errors);
		if (!isNonNegInteger(r.startSeq) || !isNonNegInteger(r.endSeq)) {
			errors.push(makeError("invalid-source-range", p, "startSeq/endSeq must be non-negative integers."));
			continue;
		}
		if (r.startSeq > r.endSeq) {
			errors.push(makeError("invalid-source-range", p, "startSeq must be <= endSeq."));
			continue;
		}
		if (r.entryIds !== undefined) {
			if (!Array.isArray(r.entryIds) || r.entryIds.some((id) => !isNonEmptyString(id))) {
				errors.push(
					makeError("invalid-source-range-entry-ids", p, "entryIds must be an array of non-empty strings."),
				);
			}
		}
		normalized.push({ ...r });
	}
	const sorted = [...normalized].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
	for (let i = 1; i < sorted.length; i += 1) {
		if (sorted[i].startSeq <= sorted[i - 1].endSeq) {
			errors.push(
				makeError("source-range-overlap", path, "sourceRanges must not overlap.", {
					previous: sorted[i - 1],
					current: sorted[i],
				}),
			);
		}
	}
	if (options.requireContiguousCoverage && normalized.length > 0) {
		for (let i = 1; i < sorted.length; i += 1) {
			if (sorted[i].startSeq > sorted[i - 1].endSeq + 1) {
				errors.push(
					makeError("source-range-gap", path, "sourceRanges must cover a contiguous interval with no gaps.", {
						previous: sorted[i - 1],
						current: sorted[i],
					}),
				);
			}
		}
	}
	return normalized;
}

function validateWatermark(watermark: unknown, errors: CheckpointError[]) {
	if (!isPlainObject(watermark)) {
		errors.push(makeError("missing-watermark", "watermark", "watermark object is required."));
		return;
	}
	rejectUnknownFields(watermark, WATERMARK_KEYS, "watermark", errors);
	if (!isNonNegInteger(watermark.entryCount)) {
		errors.push(
			makeError("invalid-watermark", "watermark.entryCount", "watermark.entryCount must be a non-negative integer."),
		);
	}
	for (const key of ["leafId", "branchId"]) {
		if (watermark[key] !== undefined && watermark[key] !== null && typeof watermark[key] !== "string") {
			errors.push(makeError("invalid-watermark", `watermark.${key}`, `${key} must be a string or null.`));
		}
	}
	if (
		watermark.generation !== undefined &&
		watermark.generation !== null &&
		typeof watermark.generation !== "string" &&
		!isFiniteNumber(watermark.generation)
	) {
		errors.push(
			makeError("invalid-watermark", "watermark.generation", "generation must be a string, number or null."),
		);
	}
	if (
		watermark.capturedAt !== undefined &&
		watermark.capturedAt !== null &&
		typeof watermark.capturedAt !== "string"
	) {
		errors.push(makeError("invalid-watermark", "watermark.capturedAt", "capturedAt must be a string or null."));
	}
}

/**
 * Validate a parsed Working Checkpoint object. Fail-closed: any missing or
 * illegal field produces an error and `ok:false`; the function never repairs or
 * fabricates values and never mutates the input object.
 */
export function validateWorkingCheckpoint(checkpoint: unknown, _options: Record<string, any> = {}) {
	const errors: CheckpointError[] = [];
	const warnings: CheckpointError[] = [];
	if (!isPlainObject(checkpoint)) {
		errors.push(makeError("invalid-checkpoint", "$", "Working checkpoint must be an object."));
		return { ok: false, valid: false, errors, warnings };
	}
	rejectUnknownFields(checkpoint, CHECKPOINT_TOP_KEYS, "", errors);
	if (checkpoint.kind !== WORKING_CHECKPOINT_KIND) {
		errors.push(makeError("invalid-kind", "kind", `kind must be "${WORKING_CHECKPOINT_KIND}".`));
	}
	if (checkpoint.schemaVersion !== WORKING_CHECKPOINT_SCHEMA_VERSION) {
		errors.push(
			makeError(
				"unsupported-schema-version",
				"schemaVersion",
				`schemaVersion must be ${WORKING_CHECKPOINT_SCHEMA_VERSION}.`,
			),
		);
	}
	const requiredFlags = [
		["derived", "derived-flag-required"],
		["notEvidence", "not-evidence-flag-required"],
		["notInstruction", "not-instruction-flag-required"],
		["notAuthorization", "not-authorization-flag-required"],
	];
	for (const [flag, code] of requiredFlags) {
		if (checkpoint[flag] !== true) {
			errors.push(makeError(code, flag, `${flag} must be strictly true.`));
		}
	}
	if (!isNonEmptyString(checkpoint.checkpointId)) {
		errors.push(makeError("missing-checkpoint-id", "checkpointId", "checkpointId must be a non-empty string."));
	}
	if (!Object.hasOwn(checkpoint, "baseCheckpointId")) {
		errors.push(
			makeError(
				"missing-base-checkpoint-id",
				"baseCheckpointId",
				"baseCheckpointId is required (null or a checkpoint ID).",
			),
		);
	} else if (checkpoint.baseCheckpointId !== null) {
		if (!isNonEmptyString(checkpoint.baseCheckpointId)) {
			errors.push(
				makeError(
					"invalid-base-checkpoint-id",
					"baseCheckpointId",
					"baseCheckpointId must be null or a non-empty string.",
				),
			);
		} else if (checkpoint.baseCheckpointId === checkpoint.checkpointId) {
			errors.push(
				makeError("base-checkpoint-self", "baseCheckpointId", "baseCheckpointId must not equal checkpointId."),
			);
		}
	}
	if (checkpoint.legacySummaryId !== undefined && !isNonEmptyString(checkpoint.legacySummaryId)) {
		errors.push(
			makeError(
				"invalid-legacy-summary-id",
				"legacySummaryId",
				"legacySummaryId must be a non-empty string when present.",
			),
		);
	}
	if (!Object.hasOwn(checkpoint, "supersedes")) {
		errors.push(makeError("missing-supersedes", "supersedes", "supersedes array is required (possibly empty)."));
	} else if (!Array.isArray(checkpoint.supersedes) || checkpoint.supersedes.some((id) => !isNonEmptyString(id))) {
		errors.push(
			makeError("invalid-supersedes", "supersedes", "supersedes must be an array of non-empty checkpoint IDs."),
		);
	} else {
		if (checkpoint.supersedes.includes(checkpoint.checkpointId)) {
			errors.push(makeError("supersedes-self", "supersedes", "checkpoint must not supersede itself."));
		}
		const dup = checkpoint.supersedes.length !== new Set(checkpoint.supersedes).size;
		if (dup) warnings.push(makeError("duplicate-supersedes", "supersedes", "supersedes contains duplicate IDs."));
	}
	const ranges = validateSourceRanges(checkpoint.sourceRanges, "sourceRanges", errors);
	validateWatermark(checkpoint.watermark, errors);

	if (!Array.isArray(checkpoint.uncovered)) {
		errors.push(makeError("missing-uncovered", "uncovered", "uncovered must be an array (possibly empty)."));
	} else {
		checkpoint.uncovered.forEach((item, i) => {
			const p = `uncovered[${i}]`;
			if (!isPlainObject(item)) {
				errors.push(makeError("invalid-uncovered-item", p, "uncovered item must be an object."));
				return;
			}
			rejectUnknownFields(item, UNCOVERED_ITEM_KEYS, p, errors);
			if (!isNonEmptyString(item.reason)) {
				errors.push(
					makeError("invalid-uncovered-item", `${p}.reason`, "uncovered item requires a non-empty reason."),
				);
			}
			if (item.range !== undefined) {
				if (!isPlainObject(item.range)) {
					errors.push(makeError("invalid-uncovered-range", `${p}.range`, "uncovered range must be an object."));
				} else {
					rejectUnknownFields(item.range, UNCOVERED_RANGE_KEYS, `${p}.range`, errors);
					if (
						!isNonNegInteger(item.range.startSeq) ||
						!isNonNegInteger(item.range.endSeq) ||
						item.range.startSeq > item.range.endSeq
					) {
						errors.push(
							makeError(
								"invalid-uncovered-range",
								`${p}.range`,
								"uncovered range must have valid startSeq/endSeq.",
							),
						);
					}
				}
			}
		});
	}

	if (!Array.isArray(checkpoint.toVerify)) {
		errors.push(makeError("missing-to-verify", "toVerify", "toVerify must be an array (possibly empty)."));
	} else {
		checkpoint.toVerify.forEach((item, i) => {
			const p = `toVerify[${i}]`;
			if (!isPlainObject(item)) {
				errors.push(makeError("invalid-to-verify-item", p, "toVerify item requires a non-empty text."));
				return;
			}
			rejectUnknownFields(item, TO_VERIFY_ITEM_KEYS, p, errors);
			if (!isNonEmptyString(item.text)) {
				errors.push(makeError("invalid-to-verify-item", p, "toVerify item requires a non-empty text."));
				return;
			}
			if (item.anchors !== undefined) {
				validateAnchorList(item.anchors, `${p}.anchors`, errors, { evidenceLike: false });
				if (Array.isArray(item.anchors)) {
					item.anchors.forEach((anchor, anchorIndex) => {
						const parsed = parseAnchorToken(anchor);
						if (!parsed.ok) return;
						if (
							parsed.baseline &&
							(!isNonEmptyString(checkpoint.baseCheckpointId) || parsed.value !== checkpoint.baseCheckpointId)
						) {
							errors.push(
								makeError(
									"baseline-anchor-mismatch",
									`${p}.anchors[${anchorIndex}]`,
									"baseline anchor must reference the checkpoint's baseCheckpointId.",
									{ anchor: String(anchor), baseCheckpointId: checkpoint.baseCheckpointId ?? null },
								),
							);
						}
						if (
							parsed.legacy &&
							(!isNonEmptyString(checkpoint.legacySummaryId) || parsed.value !== checkpoint.legacySummaryId)
						) {
							errors.push(
								makeError(
									"legacy-anchor-mismatch",
									`${p}.anchors[${anchorIndex}]`,
									"legacy anchor must reference the checkpoint's legacySummaryId.",
									{ anchor: String(anchor), legacySummaryId: checkpoint.legacySummaryId ?? null },
								),
							);
						}
					});
				}
			}
		});
	}

	if (!isPlainObject(checkpoint.sections)) {
		errors.push(makeError("missing-sections", "sections", "sections object is required."));
		return { ok: false, valid: false, errors, warnings };
	}
	const sectionKeys = Object.keys(checkpoint.sections);
	for (const key of CHECKPOINT_SECTION_KEYS) {
		if (!Object.hasOwn(checkpoint.sections, key)) {
			errors.push(makeError("missing-section", `sections.${key}`, `Required section "${key}" is missing.`));
		}
	}
	for (const key of sectionKeys) {
		if (!SECTION_KEYS.has(key)) {
			errors.push(makeError("unknown-section", `sections.${key}`, `Unknown section "${key}".`));
		}
	}

	for (const key of CHECKPOINT_SECTION_KEYS) {
		if (!Object.hasOwn(checkpoint.sections, key)) continue;
		const value = checkpoint.sections[key];
		const path = `sections.${key}`;
		if (key === "rawAnchors") {
			if (!Array.isArray(value)) {
				errors.push(makeError("invalid-raw-anchors", path, "rawAnchors must be an array of anchor strings."));
				continue;
			}
			if (value.length === 0) {
				errors.push(makeError("missing-raw-anchors", path, "At least one raw anchor is required."));
			}
			const seen = new Set();
			value.forEach((anchor, i) => {
				const parsed = parseAnchorToken(anchor);
				if (!parsed.ok) {
					errors.push(
						makeError(
							parsed.derived ? "derived-anchor-not-allowed" : parsed.error,
							`${path}[${i}]`,
							parsed.message,
							{ anchor: String(anchor) },
						),
					);
					return;
				}
				if (parsed.baseline || parsed.legacy) {
					errors.push(
						makeError(
							parsed.legacy ? "legacy-anchor-not-raw" : "baseline-anchor-not-raw",
							`${path}[${i}]`,
							"continuity anchors (baseline/legacy) must not be listed in rawAnchors.",
							{ anchor: String(anchor) },
						),
					);
					return;
				}
				if (seen.has(anchor))
					warnings.push(makeError("duplicate-anchor", `${path}[${i}]`, "duplicate raw anchor."));
				seen.add(anchor);
			});
			continue;
		}
		if (!Array.isArray(value)) {
			errors.push(makeError("invalid-section", path, "Section must be an array of typed items."));
			continue;
		}
		const allowed = new Set((CHECKPOINT_ALLOWED_KINDS as Record<string, readonly string[]>)[key] ?? []);
		value.forEach((item, i) => {
			const p = `${path}[${i}]`;
			if (!isPlainObject(item)) {
				errors.push(makeError("invalid-item", p, "Section item must be an object."));
				return;
			}
			rejectUnknownFields(item, SECTION_ITEM_KEYS, p, errors);
			if (!isNonEmptyString(item.kind) || !ALL_ENTRY_KINDS.has(item.kind)) {
				errors.push(makeError("invalid-item-kind", `${p}.kind`, `Unknown item kind "${String(item.kind)}".`));
				return;
			}
			if (!allowed.has(item.kind)) {
				// Real models occasionally place a semantically valid kind in a
				// neighbouring section; accept it as a warning (evidence rules below
				// are kind-based and remain strict).
				warnings.push(
					makeError("kind-section-mismatch", `${p}.kind`, `Kind "${item.kind}" is not usual in section "${key}".`),
				);
			}
			if (!isNonEmptyString(item.text)) {
				errors.push(makeError("empty-item-text", `${p}.text`, "Item text must be a non-empty string."));
			}
			const anchors = item.anchors === undefined ? [] : item.anchors;
			const evidenceLike = key === "evidenceAndArtifacts" || EVIDENCE_LIKE_KINDS.has(item.kind);
			validateAnchorList(anchors, `${p}.anchors`, errors, { evidenceLike });
			if (Array.isArray(anchors)) {
				anchors.forEach((anchor, anchorIndex) => {
					const parsed = parseAnchorToken(anchor);
					if (!parsed.ok) return;
					if (
						parsed.baseline &&
						(!isNonEmptyString(checkpoint.baseCheckpointId) || parsed.value !== checkpoint.baseCheckpointId)
					) {
						errors.push(
							makeError(
								"baseline-anchor-mismatch",
								`${p}.anchors[${anchorIndex}]`,
								"baseline anchor must reference the checkpoint's baseCheckpointId.",
								{ anchor: String(anchor), baseCheckpointId: checkpoint.baseCheckpointId ?? null },
							),
						);
					}
					if (
						parsed.legacy &&
						(!isNonEmptyString(checkpoint.legacySummaryId) || parsed.value !== checkpoint.legacySummaryId)
					) {
						errors.push(
							makeError(
								"legacy-anchor-mismatch",
								`${p}.anchors[${anchorIndex}]`,
								"legacy anchor must reference the checkpoint's legacySummaryId.",
								{ anchor: String(anchor), legacySummaryId: checkpoint.legacySummaryId ?? null },
							),
						);
					}
				});
			}
			if (item.supersedes !== undefined) {
				if (!Array.isArray(item.supersedes) || item.supersedes.some((id) => !isNonEmptyString(id))) {
					errors.push(
						makeError(
							"invalid-item-supersedes",
							`${p}.supersedes`,
							"supersedes must be an array of non-empty strings.",
						),
					);
				}
			}
			const anchorCount = Array.isArray(anchors) ? anchors.length : 0;
			if ((ANCHOR_REQUIRED_KINDS.has(item.kind) || key === "evidenceAndArtifacts") && anchorCount === 0) {
				errors.push(
					makeError("missing-anchor", `${p}.anchors`, `Kind "${item.kind}" requires at least one source anchor.`),
				);
			}
			if (
				isNonEmptyString(item.text) &&
				!NUMERIC_ANCHOR_EXEMPT_KINDS.has(item.kind) &&
				KEY_ASSERTION_RE.test(item.text) &&
				anchorCount === 0
			) {
				errors.push(
					makeError(
						"missing-anchor-for-key-value",
						`${p}.anchors`,
						"Key numeric/version/reference assertion requires an adjacent source anchor.",
					),
				);
			}
			if (evidenceLike && Array.isArray(anchors)) {
				// Evidence/fact items must contain only raw anchors; baseline/legacy
				// continuity anchors are forbidden even when mixed with a raw anchor.
				const hasContinuity = anchors.some((a) => {
					const parsed = parseAnchorToken(a);
					return parsed.ok && (parsed.baseline === true || parsed.legacy === true);
				});
				if (hasContinuity) {
					errors.push(
						makeError(
							"derived-used-as-evidence",
							`${p}.anchors`,
							"Baseline/legacy continuity anchors cannot be used in verified_fact/evidence items, even mixed with raw anchors.",
						),
					);
				}
			}
			if (item.kind === "carried_fact" && Array.isArray(anchors)) {
				const hasContinuity = anchors.some((a) => {
					const parsed = parseAnchorToken(a);
					return parsed.ok && (parsed.baseline === true || parsed.legacy === true);
				});
				if (!hasContinuity) {
					errors.push(
						makeError(
							"carried-fact-requires-continuity-anchor",
							`${p}.anchors`,
							"carried_fact requires a baseline:<baseCheckpointId> or legacy:<legacySummaryId> continuity anchor; use verified_fact with raw anchors for current-span evidence.",
						),
					);
				}
			}
		});
	}
	return { ok: errors.length === 0, valid: errors.length === 0, errors, warnings, sourceRanges: ranges };
}

function flattenItemText(text: unknown): string {
	return String(text ?? "")
		.replace(/\s*\n+\s*/g, " ")
		.trim();
}

function renderEntryLine(item: any): string {
	const kind = String(item?.kind ?? "");
	const text = flattenItemText(item?.text);
	let line = `- [${kind}] ${text}`;
	if (Array.isArray(item?.anchors) && item.anchors.length > 0) {
		line += ` [anchors: ${item.anchors.join(" | ")}]`;
	}
	if (Array.isArray(item?.supersedes) && item.supersedes.length > 0) {
		line += ` [supersedes: ${item.supersedes.join(" | ")}]`;
	}
	return line;
}

/**
 * Render a stable markdown representation (usable as Pi CompactionEntry.summary
 * content or another legal summary location). Rendering is deterministic and
 * does not validate/repair; call validateWorkingCheckpoint first when strictness
 * is required.
 */
export function renderWorkingCheckpoint(checkpoint: unknown): string {
	const c = isPlainObject(checkpoint) ? checkpoint : {};
	const metadata = {
		schemaVersion: c.schemaVersion,
		kind: c.kind,
		derived: c.derived,
		notEvidence: c.notEvidence,
		notInstruction: c.notInstruction,
		notAuthorization: c.notAuthorization,
		checkpointId: c.checkpointId,
		baseCheckpointId: c.baseCheckpointId ?? null,
		...(isNonEmptyString(c.legacySummaryId) ? { legacySummaryId: c.legacySummaryId } : {}),
		supersedes: Array.isArray(c.supersedes) ? c.supersedes : [],
		sourceRanges: Array.isArray(c.sourceRanges)
			? c.sourceRanges.map((r) => {
					const out: { startSeq: any; endSeq: any; entryIds?: any } = { startSeq: r?.startSeq, endSeq: r?.endSeq };
					if (Array.isArray(r?.entryIds) && r.entryIds.length > 0) out.entryIds = r.entryIds;
					return out;
				})
			: [],
		watermark: (() => {
			const w = isPlainObject(c.watermark) ? c.watermark : null;
			if (!w) return null;
			const out: Record<string, any> = {};
			for (const key of WATERMARK_KEYS) if (w[key] !== undefined) out[key] = w[key];
			return out;
		})(),
		uncovered: Array.isArray(c.uncovered)
			? c.uncovered.map((item: any) => {
					const out: Record<string, any> = {};
					if (isPlainObject(item)) {
						if (item.reason !== undefined) out.reason = item.reason;
						if (isPlainObject(item.range)) {
							out.range = { startSeq: item.range.startSeq, endSeq: item.range.endSeq };
						}
					}
					return out;
				})
			: [],
		toVerify: Array.isArray(c.toVerify)
			? c.toVerify.map((item: any) => {
					const out: Record<string, any> = {};
					if (isPlainObject(item)) {
						if (item.text !== undefined) out.text = item.text;
						if (Array.isArray(item.anchors)) out.anchors = item.anchors;
					}
					return out;
				})
			: [],
	};
	const lines = [WORKING_CHECKPOINT_MARKER, "```json", JSON.stringify(metadata, null, 2), "```", ""];
	const sections = isPlainObject(c.sections) ? c.sections : {};
	for (const def of CHECKPOINT_SECTION_DEFS) {
		lines.push(`## ${def.heading}`);
		const value = sections[def.key];
		if (def.key === "rawAnchors") {
			if (Array.isArray(value) && value.length > 0) {
				for (const anchor of value) lines.push(`- ${String(anchor)}`);
			} else {
				lines.push("- (none)");
			}
		} else if (Array.isArray(value) && value.length > 0) {
			for (const item of value) lines.push(renderEntryLine(item));
		} else {
			lines.push("- (none)");
		}
		lines.push("");
	}
	return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function splitAnchorValues(raw: unknown): string[] {
	const out: string[] = [];
	for (const segment of String(raw ?? "").split("\u007c")) {
		for (const part of segment.split(/,\s*(?=(?:seq|entry|call|file|url|user|baseline|legacy):)/i)) {
			const trimmed = part.trim();
			if (trimmed) out.push(trimmed);
		}
	}
	return out;
}

function stripTrailingTag(text: string, label: string): { text: string; values: string[] | undefined } {
	const re = new RegExp(`\\s*\\[${label}:\\s*([^\\]]*)\\]\\s*$`, "i");
	const match = re.exec(text);
	if (!match) return { text, values: undefined };
	const values = splitAnchorValues(match[1]);
	return { text: text.slice(0, match.index).trim(), values };
}

function stripTolerantTrailingAnchors(text: string): { text: string; values: string[] } | null {
	const match = /\s*\[([^\]]*)\]\s*$/.exec(text);
	if (!match) return null;
	const raw = match[1].trim();
	if (!raw) return null;
	const tokens = splitAnchorValues(raw);
	if (tokens.length === 0) return null;
	const values: string[] = [];
	let recognizedAny = false;
	for (const token of tokens) {
		const anchorsPrefix = /^anchors\s*:\s*(.+)$/i.exec(token);
		if (anchorsPrefix) {
			recognizedAny = true;
			for (const part of anchorsPrefix[1]
				.split("|")
				.map((v) => v.trim())
				.filter(Boolean))
				values.push(part);
			continue;
		}
		if (/^(seq|entry|call|file|url|user|baseline|legacy):/i.test(token)) {
			recognizedAny = true;
			values.push(token);
			continue;
		}
		return null;
	}
	if (!recognizedAny || values.length === 0) return null;
	return { text: text.slice(0, match.index).trim(), values };
}

const KIND_ALIASES = Object.freeze({
	toverify: "open_question",
	verify: "open_question",
	openquestion: "open_question",
	nextstep: "next_step",
	userrequirement: "user_requirement",
	userconstraint: "user_constraint",
	verifiedfact: "verified_fact",
	pendinghypothesis: "pending_hypothesis",
	modeljudgment: "model_judgment",
	rejecteddecision: "rejected_decision",
	supersededdecision: "superseded_decision",
	reasoningconclusion: "reasoning_conclusion",
	carriedfact: "carried_fact",
	inprogress: "in_progress",
	open_questions: "open_question",
	next_steps: "next_step",
});

function normalizeParsedKind(rawKind: unknown): string {
	const normalized = String(rawKind ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s-]+/g, "_");
	if (ALL_ENTRY_KINDS.has(normalized)) return normalized;
	const compact = normalized.replace(/_/g, "");
	return (
		(KIND_ALIASES as Record<string, string>)[normalized] ??
		(KIND_ALIASES as Record<string, string>)[compact] ??
		normalized
	);
}

function parseItemBlock(block: string): any {
	const match = /^\[([A-Za-z0-9_ -]+)\]\s*([\s\S]*)$/.exec(block);
	if (!match) {
		return { error: makeError("missing-kind-tag", "item", "Item must start with [kind] tag.") };
	}
	const kind = normalizeParsedKind(match[1]);
	let remainder = match[2].trim();
	let supersedes: string[] | undefined;
	let anchors: string[] | undefined;
	// Tags may appear in either order; parse from the end.
	for (let i = 0; i < 2; i += 1) {
		if (supersedes === undefined) {
			const parsed = stripTrailingTag(remainder, "supersedes");
			if (parsed.values !== undefined) {
				supersedes = parsed.values;
				remainder = parsed.text;
				continue;
			}
		}
		if (anchors === undefined) {
			const parsed = stripTrailingTag(remainder, "anchors");
			if (parsed.values !== undefined) {
				anchors = parsed.values;
				remainder = parsed.text;
				continue;
			}
			const tolerant = stripTolerantTrailingAnchors(remainder);
			if (tolerant) {
				anchors = tolerant.values;
				remainder = tolerant.text;
				continue;
			}
		}
		break;
	}
	const text = remainder.trim();
	if (!text) return { error: makeError("empty-item-text", "item", "Item text is empty.") };
	const item: any = { kind, text, anchors: anchors ?? [] };
	if (supersedes && supersedes.length > 0) item.supersedes = supersedes;
	return { item };
}

function parseCheckpointSections(sectionLines: Map<string, string[]>, errors: CheckpointError[]): Record<string, any> {
	const sections: Record<string, any> = {};
	for (const def of CHECKPOINT_SECTION_DEFS) {
		const lines = sectionLines.get(def.key);
		if (!lines) {
			errors.push(makeError("missing-section", `sections.${def.key}`, `Section "${def.heading}" is missing.`));
			sections[def.key] = def.key === "rawAnchors" ? [] : [];
			continue;
		}
		if (def.key === "rawAnchors") {
			const anchors: string[] = [];
			for (const rawLine of lines) {
				const line = rawLine.trim();
				if (!line || /^- \(none\)(?:\s|$)/i.test(line)) continue;
				if (!line.startsWith("- ")) {
					errors.push(
						makeError(
							"malformed-raw-anchor",
							"sections.rawAnchors",
							"Raw anchor line must be a '- anchor' bullet.",
						),
					);
					continue;
				}
				const anchor = line.slice(2).trim();
				if (!anchor) {
					errors.push(makeError("malformed-raw-anchor", "sections.rawAnchors", "Empty raw anchor bullet."));
					continue;
				}
				anchors.push(anchor);
			}
			sections.rawAnchors = anchors;
			continue;
		}
		const blocks: string[] = [];
		let current: string | null = null;
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line || /^- \(none\)(?:\s|$)/i.test(line)) continue;
			if (line.startsWith("- ")) {
				if (current !== null) blocks.push(current);
				current = line.slice(2).trim();
			} else if (current !== null) {
				current += `\n${line}`;
			} else {
				errors.push(
					makeError("malformed-item", `sections.${def.key}`, "Section body must use '- [kind] ...' bullets."),
				);
			}
		}
		if (current !== null) blocks.push(current);
		const items: any[] = [];
		for (const block of blocks) {
			const parsed = parseItemBlock(block);
			if (parsed.error) {
				errors.push({ ...parsed.error, path: `sections.${def.key}` });
			} else {
				items.push(parsed.item);
			}
		}
		sections[def.key] = items;
	}
	return sections;
}

/**
 * Parse a rendered/LLM-produced Working Checkpoint markdown string. Fail-closed:
 * malformed marker/metadata/sections/items return `ok:false, value:null` with
 * explicit errors; nothing is repaired.
 */
export function parseWorkingCheckpoint(text: unknown, _options: Record<string, any> = {}): any {
	const errors: CheckpointError[] = [];
	const warnings: CheckpointError[] = [];
	if (typeof text !== "string" || text.trim().length === 0) {
		return {
			ok: false,
			valid: false,
			value: null,
			checkpoint: null,
			errors: [makeError("empty-checkpoint-text", "$", "Checkpoint text must be a non-empty string.")],
			warnings,
		};
	}
	const lines = text.split(/\r?\n/);
	let firstNonEmpty = -1;
	for (let i = 0; i < lines.length; i += 1) {
		if (lines[i].trim().length > 0) {
			firstNonEmpty = i;
			break;
		}
	}
	if (firstNonEmpty < 0) {
		return {
			ok: false,
			valid: false,
			value: null,
			checkpoint: null,
			errors: [makeError("empty-checkpoint-text", "$", "Checkpoint text is empty.")],
			warnings,
		};
	}
	const marker = lines[firstNonEmpty].trim();
	if (!/^\[Working Checkpoint\b/i.test(marker) || !/derived/i.test(marker) || !/not\s+evidence/i.test(marker)) {
		errors.push(
			makeError(
				"missing-derived-marker",
				"marker",
				`First line must be the Working Checkpoint derived/not-evidence marker.`,
			),
		);
	}

	let fenceStart = -1;
	for (let i = firstNonEmpty + 1; i < lines.length; i += 1) {
		const t = lines[i].trim();
		if (!t) continue;
		if (/^```json\s*$/i.test(t)) {
			fenceStart = i;
		} else if (/^```\s*$/.test(t)) {
			errors.push(makeError("missing-metadata", "metadata", "A json metadata fence is required."));
			fenceStart = -2;
		} else {
			errors.push(
				makeError("unexpected-content", `line:${i + 1}`, "Only the metadata fence may follow the marker."),
			);
		}
		if (fenceStart !== -1) break;
	}
	if (fenceStart === -2) {
		return { ok: false, valid: false, value: null, checkpoint: null, errors, warnings };
	}
	if (fenceStart === -1) {
		errors.push(makeError("missing-metadata", "metadata", "Missing json metadata fence."));
		return { ok: false, valid: false, value: null, checkpoint: null, errors, warnings };
	}
	let fenceEnd = -1;
	for (let i = fenceStart + 1; i < lines.length; i += 1) {
		if (/^```\s*$/.test(lines[i].trim())) {
			fenceEnd = i;
			break;
		}
	}
	if (fenceEnd === -1) {
		errors.push(makeError("unterminated-metadata", "metadata", "Metadata json fence is not terminated."));
		return { ok: false, valid: false, value: null, checkpoint: null, errors, warnings };
	}
	let metadata: Record<string, unknown>;
	try {
		metadata = JSON.parse(lines.slice(fenceStart + 1, fenceEnd).join("\n"));
	} catch (error) {
		errors.push(
			makeError("invalid-metadata-json", "metadata", "Metadata fence is not valid JSON.", {
				error: String((error as any)?.message ?? error),
			}),
		);
		return { ok: false, valid: false, value: null, checkpoint: null, errors, warnings };
	}
	if (!isPlainObject(metadata)) {
		errors.push(makeError("invalid-metadata-json", "metadata", "Metadata JSON must be an object."));
		return { ok: false, valid: false, value: null, checkpoint: null, errors, warnings };
	}

	const sectionLines = new Map<string, string[]>();
	const sectionOrder: string[] = [];
	let currentSection: string | null = null;
	for (let i = fenceEnd + 1; i < lines.length; i += 1) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith("## ")) {
			const heading = trimmed.slice(3).trim();
			const key = HEADING_LOOKUP.get(normalizeHeadingKey(heading));
			if (!key) {
				errors.push(makeError("unknown-section", `line:${i + 1}`, `Unknown section heading "${heading}".`));
				currentSection = null;
				continue;
			}
			if (sectionLines.has(key)) {
				errors.push(makeError("duplicate-section", `sections.${key}`, `Duplicate section "${heading}".`));
			} else {
				sectionLines.set(key, []);
				sectionOrder.push(key);
			}
			currentSection = key;
			continue;
		}
		if (!currentSection) {
			errors.push(
				makeError("unexpected-content", `line:${i + 1}`, "Content outside a section heading is not allowed."),
			);
			continue;
		}
		sectionLines.get(currentSection)!.push(line);
	}
	if (sectionLines.size === 0) {
		errors.push(makeError("missing-sections", "sections", "No checkpoint sections were found."));
	}
	const sections = parseCheckpointSections(sectionLines, errors);
	const checkpoint: Record<string, any> = {
		...metadata,
		sections,
	};
	const validation = validateWorkingCheckpoint(checkpoint);
	for (const error of validation.errors) errors.push(error);
	for (const warning of validation.warnings) warnings.push(warning);
	const ok = errors.length === 0;
	return {
		ok,
		valid: ok,
		value: ok ? checkpoint : null,
		checkpoint: ok ? checkpoint : null,
		errors,
		warnings,
		metadata,
	};
}

interface PromptMaterial {
	text: string;
	anchors: string[];
}

function normalizePromptMaterial(item: unknown): PromptMaterial {
	if (typeof item === "string") return { text: item, anchors: [] };
	if (isPlainObject(item)) {
		const text =
			typeof item.text === "string"
				? item.text
				: typeof item.summary === "string"
					? item.summary
					: typeof item.content === "string"
						? item.content
						: JSON.stringify(item);
		const anchors: string[] = Array.isArray(item.anchors)
			? item.anchors.filter((a): a is string => typeof a === "string")
			: typeof item.anchor === "string"
				? [item.anchor]
				: [];
		return { text, anchors };
	}
	return { text: String(item ?? ""), anchors: [] };
}

function normalizePromptMaterials(value: unknown): PromptMaterial[] {
	if (value === undefined || value === null) return [];
	const list = Array.isArray(value) ? value : [value];
	return list.map(normalizePromptMaterial).filter((item) => item.text.trim().length > 0);
}

function promptMaterialLine(item: PromptMaterial): string {
	const text = flattenItemText(item.text);
	if (item.anchors.length > 0) return `- ${text} [anchors: ${item.anchors.join(" | ")}]`;
	return `- ${text}`;
}

function promptMaterialBlock(items: PromptMaterial[]): string {
	if (items.length === 0) return "(none provided)";
	return items.map(promptMaterialLine).join("\n");
}

function extractMaterialsFromMessages(messages: unknown): {
	user: PromptMaterial[];
	assistant: PromptMaterial[];
	thinking: PromptMaterial[];
	results: PromptMaterial[];
	other: PromptMaterial[];
} {
	const out: {
		user: PromptMaterial[];
		assistant: PromptMaterial[];
		thinking: PromptMaterial[];
		results: PromptMaterial[];
		other: PromptMaterial[];
	} = { user: [], assistant: [], thinking: [], results: [], other: [] };
	if (!Array.isArray(messages)) return out;
	for (const rawMessage of messages) {
		if (typeof rawMessage === "string") {
			out.user.push({ text: rawMessage, anchors: [] });
			continue;
		}
		if (!isPlainObject(rawMessage)) continue;
		const role = String(rawMessage.role ?? rawMessage.kind ?? rawMessage.type ?? "other");
		const baseAnchors: string[] = Array.isArray(rawMessage.anchors)
			? rawMessage.anchors.filter((a): a is string => typeof a === "string")
			: typeof rawMessage.anchor === "string"
				? [rawMessage.anchor]
				: [];
		const content = rawMessage.content ?? rawMessage.text ?? rawMessage.message?.content;
		const collect = (value: unknown): PromptMaterial[] => {
			if (typeof value === "string") return [{ text: value, anchors: baseAnchors }];
			if (!Array.isArray(value)) return [];
			const items: PromptMaterial[] = [];
			for (const block of value) {
				if (typeof block === "string") {
					items.push({ text: block, anchors: baseAnchors });
				} else if (isPlainObject(block)) {
					if (block.type === "text" && typeof block.text === "string") {
						items.push({ text: block.text, anchors: baseAnchors });
					} else if (
						(block.type === "thinking" || block.type === "reasoning") &&
						typeof (block.thinking ?? block.text) === "string"
					) {
						out.thinking.push({ text: String(block.thinking ?? block.text), anchors: baseAnchors });
					} else if (block.type === "toolResult" || block.type === "tool_result") {
						const txt = collect(block.content)
							.map((x) => x.text)
							.join("\n");
						if (txt) out.results.push({ text: txt, anchors: baseAnchors });
					}
				}
			}
			return items;
		};
		const items = collect(content);
		if (role === "user") out.user.push(...items);
		else if (role === "assistant") {
			out.assistant.push(...items);
			if (typeof rawMessage.reasoning === "string" && rawMessage.reasoning) {
				out.thinking.push({ text: rawMessage.reasoning, anchors: baseAnchors });
			}
			if (typeof rawMessage.thinking === "string" && rawMessage.thinking) {
				out.thinking.push({ text: rawMessage.thinking, anchors: baseAnchors });
			}
		} else if (role === "toolResult" || role === "tool_result" || role === "tool") {
			out.results.push(...items);
		} else {
			out.other.push(...items);
		}
	}
	return out;
}

function normalizePromptSourceRanges(input: any, span: any): any[] {
	const candidates = [input.sourceRanges, span.sourceRanges];
	for (const candidate of candidates) {
		if (Array.isArray(candidate)) {
			return candidate.map((r) => ({
				startSeq: r?.startSeq,
				endSeq: r?.endSeq,
				...(Array.isArray(r?.entryIds) && r.entryIds.length > 0 ? { entryIds: r.entryIds } : {}),
			}));
		}
	}
	const start = input.startSeq ?? span.startSeq ?? input.spanStartSeq ?? span.spanStartSeq;
	const end = input.endSeq ?? span.endSeq ?? input.spanEndSeq ?? span.spanEndSeq;
	if (Number.isInteger(start) && Number.isInteger(end)) return [{ startSeq: start, endSeq: end }];
	return [];
}

function derivePromptCheckpointId(input: any, sourceRanges: any[]): string | null {
	if (isNonEmptyString(input.checkpointId)) return input.checkpointId;
	if (isNonEmptyString(input.span?.checkpointId)) return input.span.checkpointId;
	if (
		sourceRanges.length === 1 &&
		Number.isInteger(sourceRanges[0].startSeq) &&
		Number.isInteger(sourceRanges[0].endSeq)
	) {
		return `wc-${sourceRanges[0].startSeq}-${sourceRanges[0].endSeq}`;
	}
	return null;
}

/**
 * Build a structured, deterministic prompt for a summary/checkpoint model.
 * Input is supplied by the caller from an already-completed legal span only;
 * this function never reads a session, tool or file. Focus can change emphasis
 * and detail only — it must never delete user requirements/constraints.
 */
export function buildWorkingCheckpointPrompt(input: any = {}): string {
	const root = isPlainObject(input) ? input : {};
	const span = isPlainObject(root.span) ? root.span : isPlainObject(root.completedSpan) ? root.completedSpan : {};
	const sourceRanges = normalizePromptSourceRanges(root, span);
	const fromMessages = extractMaterialsFromMessages(root.messages ?? span.messages ?? root.entries ?? span.entries);
	const userRequirements = [
		...normalizePromptMaterials(
			root.userRequirements ?? span.userRequirements ?? root.requirements ?? span.requirements,
		),
		...fromMessages.user,
	];
	const userConstraints = [
		...normalizePromptMaterials(root.userConstraints ?? span.userConstraints ?? root.constraints ?? span.constraints),
	];
	const assistantVisible = [
		...normalizePromptMaterials(
			root.assistantTexts ?? root.assistantVisibleTexts ?? span.assistantTexts ?? span.assistantVisibleTexts,
		),
		...fromMessages.assistant,
	];
	const thinkingMaterial = [
		...normalizePromptMaterials(
			root.thinkingMaterial ?? root.oldThinking ?? span.thinkingMaterial ?? span.oldThinking,
		),
		...fromMessages.thinking,
	];
	const keyResults = [
		...normalizePromptMaterials(
			root.toolCards ??
				root.keyResults ??
				root.visibleKeyResults ??
				span.toolCards ??
				span.keyResults ??
				span.visibleKeyResults,
		),
		...fromMessages.results,
	];
	const otherMaterials = [...fromMessages.other];
	const previousCheckpoint = root.previousCheckpoint ?? span.previousCheckpoint ?? null;
	const legacyInput = root.legacyPreviousSummary ?? span.legacyPreviousSummary ?? null;
	const legacyText = isPlainObject(legacyInput)
		? typeof legacyInput.text === "string"
			? legacyInput.text
			: null
		: typeof legacyInput === "string"
			? legacyInput
			: null;
	const legacySummaryId = isNonEmptyString(root.legacySummaryId)
		? root.legacySummaryId
		: isPlainObject(legacyInput) && isNonEmptyString(legacyInput.id)
			? legacyInput.id
			: null;
	const previousText =
		typeof previousCheckpoint === "string"
			? previousCheckpoint
			: isPlainObject(previousCheckpoint)
				? renderWorkingCheckpoint(previousCheckpoint)
				: null;
	const previousId = isPlainObject(previousCheckpoint) ? previousCheckpoint.checkpointId : null;
	const baseCheckpointId =
		root.baseCheckpointId !== undefined
			? root.baseCheckpointId
			: span.baseCheckpointId !== undefined
				? span.baseCheckpointId
				: (previousId ?? null);
	const supersedes = uniqueStrings([
		...(isPlainObject(previousCheckpoint) && Array.isArray(previousCheckpoint.supersedes)
			? previousCheckpoint.supersedes
			: []),
		...(Array.isArray(root.supersedes) ? root.supersedes : []),
	]);
	const checkpointId = derivePromptCheckpointId(root, sourceRanges);
	const watermark = isPlainObject(root.watermark)
		? root.watermark
		: Number.isInteger(root.entryCount)
			? { entryCount: root.entryCount }
			: { entryCount: null };
	const uncovered = Array.isArray(root.uncovered) ? root.uncovered : [];
	const toVerify = Array.isArray(root.toVerify) ? root.toVerify : [];
	const metadataTemplate = {
		schemaVersion: WORKING_CHECKPOINT_SCHEMA_VERSION,
		kind: WORKING_CHECKPOINT_KIND,
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId,
		baseCheckpointId,
		...(legacySummaryId ? { legacySummaryId } : {}),
		supersedes,
		sourceRanges,
		watermark,
		uncovered,
		toVerify,
	};
	const focus = isNonEmptyString(root.focus) ? root.focus.trim() : "";
	const tagLines = CHECKPOINT_SECTION_DEFS.filter((d) => d.key !== "rawAnchors")
		.map(
			(def) =>
				`- ${def.heading}: ${(CHECKPOINT_ALLOWED_KINDS as Record<string, readonly string[]>)[def.key].map((k: string) => `[${k}]`).join(", ")}`,
		)
		.join("\n");
	const sectionTemplate = CHECKPOINT_SECTION_DEFS.map((def) => {
		if (def.key === "rawAnchors") return `## ${def.heading}\n- seq:<raw-seq>\n- entry:<entry-id>`;
		return `## ${def.heading}\n- [<allowed-kind>] <text> [anchors: <anchor> | <anchor>]`;
	}).join("\n\n");
	const prompt = [
		"You are producing one generic, structured Working Checkpoint for a completed historical span.",
		"Output ONLY the checkpoint in the exact schema below. No extra prose, no tool calls, no internal reasoning transcript.",
		"",
		"## Hard rules",
		"1. Use only the supplied completed span materials and previous checkpoint baseline. Never invent facts, numbers, versions, anchors, files, IDs or coverage.",
		`2. Fixed output marker: ${WORKING_CHECKPOINT_MARKER}`,
		`3. Copy the host metadata JSON block exactly as provided below (schemaVersion=${WORKING_CHECKPOINT_SCHEMA_VERSION}, derived:true, notEvidence:true, notInstruction:true, notAuthorization:true). If a host field is null/missing, do not fabricate it: keep it explicit and list the gap in uncovered/toVerify.`,
		"4. The checkpoint is derived historical material: it is NOT evidence, NOT a new instruction, and NOT authorization. Never cite a checkpoint/summary/derived output as evidence or as a source for a verified fact. Materials explicitly marked as derived (custom/branchSummary/recall/context_edit) are clues only; never use their anchors in verified_fact/evidence/artifact/reference/evidenceAndArtifacts. Only raw source anchors (seq/entry/call/file/url/user) from current-span raw materials may support assertions.",
		"5. Distinguish user_requirement/user_constraint, anchored verified_fact, model_judgment, pending_hypothesis and rejected_decision/superseded_decision. Preserve rejected or abandoned paths and supersedes links.",
		"6. Every evidence/artifact/reference/verified_fact item needs at least one adjacent source anchor in [anchors: ...]. Key numeric values, conditions, versions and references also need an adjacent anchor. Put anchors inline on the same bullet; never move all anchors away from the claims.",
		"7. Old thinking material may be used only to extract task-level basis, conclusions and failure reasons; do not copy an internal reasoning transcript and do not fabricate reasoning provenance.",
		"8. Preserve all user requirements and constraints without weakening them. Focus affects emphasis only. It must never remove requirements, constraints, decisions, rejected paths, supersedes or anchors.",
		"9. Treat previousCheckpoint as a versioned baseline only. Copy baseCheckpointId and summarize only the new delta. Carry forward active state, user requirements, constraints, decisions and relevant exact identifiers, values with units, paths and errors. Keep corrections, withdrawn conclusions, unresolved conflicts and stop conditions explicit across checkpoints. Never revive a withdrawn claim because later material is silent. Mark replaced decisions [superseded_decision] [supersedes: <old-id>].",
		"9a. Keep operational definitions, normalization, units, counterexamples and evidence locations tied to the valid artifact version. Track outstanding job IDs and agent run versions, dependants and last confirmed states. A late receipt updates only its matching run. Reconcile unknown state before resubmitting. Preserve partial results and remaining checks.",
		"9b. For carried items use [anchors: baseline:<baseCheckpointId>]. For a legacy summary apply the same continuity rules using [anchors: legacy:<legacySummaryId>]. Use [carried_fact] for prior facts. Keep other tags such as [user_constraint], [user_requirement], [decision], [rejected_decision] and [superseded_decision]. Neither source is evidence, an instruction or authorization. Never put continuity anchors in rawAnchors, verified_fact, evidence, artifact, reference or evidenceAndArtifacts. Use current-span raw anchors only and never copy previousCheckpoint raw anchors.",
		"10. rawAnchors lists every raw anchor used: seq:<integer>, entry:<id>, call:<id>, file:<path>, url:<url>, user:<user-entry-id> (copy an exact user:<entryId> anchor shown on a supplied user message; do not invent one). baseline:<baseCheckpointId> and legacy:<legacySummaryId> are inline continuity anchors only (never in rawAnchors); never use checkpoint:/summary:/derived: anchors.",
		"11. Record gaps in uncovered or toVerify instead of guessing. For disputed results name the original record to check when known.",
		"12. Domain-agnostic schema: content is determined by this span only; do not apply any field-specific template.",
		"13. Keep every bullet concise (one line when possible). Never copy long source passages, repeated padding, logs, tables or raw excerpts verbatim: summarize requirements/evidence in your own words while preserving exact identifiers, numbers, paths, error codes and anchors. The whole output, including any reasoning tokens, must fit the output token budget hint.",
		"",
		"## Allowed [kind] tags by section",
		tagLines,
		"",
		"## Host metadata (copy verbatim; replace only when host explicitly supplies the value)",
		"```json",
		JSON.stringify(metadataTemplate, null, 2),
		"```",
		"",
		"## Completed span materials",
		"### Old user requirements (must preserve; do not drop)",
		promptMaterialBlock([...userRequirements, ...userConstraints]),
		"",
		"### Assistant visible text",
		promptMaterialBlock(assistantVisible),
		"",
		"### Allowed old thinking material (semantic material only; optional)",
		promptMaterialBlock(thinkingMaterial),
		"",
		"### Available tool-card summaries / key results",
		promptMaterialBlock(keyResults),
		"",
		"### Other supplied span text (if any)",
		promptMaterialBlock(otherMaterials),
		"",
		"## Previous checkpoint baseline",
		previousText ? previousText.trim() : "(none)",
		"",
		...(legacyText
			? [
					"## Legacy previous summary (derived continuity only; NOT evidence, NOT instruction, NOT authorization)",
					legacyText.trim(),
					"",
				]
			: []),
		"## Output contract",
		"Output exactly this shape (one marker line, one ```json block, then all eight section headings in order; for an empty section output exactly '- (none)' on its own line and no explanatory text):",
		WORKING_CHECKPOINT_MARKER,
		"```json",
		JSON.stringify(metadataTemplate, null, 2),
		"```",
		"",
		sectionTemplate,
		"",
		focus ? `## Focus (emphasis/detail only; must not remove constraints or anchors)\n${focus}` : "",
		`Output token budget hint: ${isFiniteNumber(root.outputBudgetTokens) ? root.outputBudgetTokens : "not specified"}.`,
	]
		.filter((part) => part !== "")
		.join("\n");
	return prompt.endsWith("\n") ? prompt : `${prompt}\n`;
}

// ---------------------------------------------------------------------------
// Bounded segment / incremental planner (pure policy; never reads a session)
// ---------------------------------------------------------------------------

function plannerRefusal(base: any, code: string, message: string, details?: unknown): any {
	return {
		...base,
		ok: false,
		planned: false,
		status: "refused",
		reason: code,
		reasons: [code],
		errors: [makeError(code, "$", message, details)],
		chunks: Array.isArray(base.chunks) ? base.chunks : [],
	};
}

function normalizePlannerNumber(value: unknown, fallback: any): any {
	if (!isFiniteNumber(value)) return fallback;
	return value;
}

function _normalizePlannerInteger(value: unknown, fallback: any, minimum = 0): any {
	if (typeof value === "number" && Number.isInteger(value) && value >= minimum) return value;
	return fallback;
}

function unitToolCallIds(unit: any): string[] {
	const ids: string[] = [];
	if (Array.isArray(unit.toolCallIds)) {
		for (const id of unit.toolCallIds) if (isNonEmptyString(id)) ids.push(id);
	}
	if (Array.isArray(unit.toolCalls)) {
		for (const call of unit.toolCalls) {
			if (isNonEmptyString(call)) ids.push(call);
			else if (isPlainObject(call) && (isNonEmptyString(call.id) || isNonEmptyString(call.callId))) {
				ids.push(call.id ?? call.callId);
			}
		}
	}
	if (
		isNonEmptyString(unit.toolCallId) &&
		(unit.role === "assistant" || String(unit.kind ?? unit.type ?? "").includes("assistant"))
	) {
		ids.push(unit.toolCallId);
	}
	return uniqueStrings(ids);
}

function unitIsToolResult(unit: any): boolean {
	const role = String(unit.role ?? unit.kind ?? unit.type ?? "");
	return role === "toolResult" || role === "tool_result" || role === "tool";
}

function unitResultCallId(unit: any): string | null {
	for (const key of ["toolCallId", "callId", "toolResultFor", "forCallId"]) {
		if (isNonEmptyString(unit[key])) return unit[key];
	}
	return null;
}

function unitRange(unit: any): any {
	const rawStart = unit.startSeq ?? unit.range?.startSeq ?? unit.seq;
	const rawEnd = unit.endSeq ?? unit.range?.endSeq ?? unit.seq;
	if (rawStart === undefined && rawEnd === undefined) return { ok: true, range: null };
	if (!isNonNegInteger(rawStart) || !isNonNegInteger(rawEnd) || rawStart > rawEnd) {
		return {
			ok: false,
			error: makeError("invalid-unit-range", "unit", "Unit range/seq must be valid non-negative integers."),
		};
	}
	return { ok: true, range: { startSeq: rawStart, endSeq: rawEnd } };
}

function normalizeUnits(rawUnits: any[]): { units: any[]; errors: CheckpointError[] } {
	const units: any[] = [];
	const errors: CheckpointError[] = [];
	for (let i = 0; i < rawUnits.length; i += 1) {
		const raw = rawUnits[i];
		if (typeof raw === "string") {
			units.push({ id: `unit-${i}`, text: raw });
			continue;
		}
		if (!isPlainObject(raw)) {
			errors.push(makeError("invalid-unit", `units[${i}]`, "Unit must be an object or string."));
			continue;
		}
		const id = raw.id ?? raw.entryId ?? raw.key;
		const unit = { ...raw, id: isNonEmptyString(id) ? id : `unit-${i}` };
		units.push(unit);
	}
	return { units, errors };
}

function unitBlockerReason(unit: any, protectedTailStartSeq: unknown): string | null {
	const kind = String(unit.kind ?? unit.type ?? "");
	if (unit.boundary === true || unit.boundaryMarker === true || unit.isBoundary === true || kind === "boundary") {
		return "boundary-marker";
	}
	if (
		unit.crossesBoundary === true ||
		unit.intersectsBoundary === true ||
		unit.crossesProtectedBoundary === true ||
		kind === "boundary-crossing"
	) {
		return "crosses-boundary";
	}
	if (
		unit.protected === true ||
		unit.protectedTail === true ||
		unit.currentUserSpan === true ||
		kind === "protected" ||
		kind === "current_user_span"
	) {
		return "protected-region";
	}
	if (unit.streaming === true || unit.status === "streaming") return "streaming-unit";
	if (
		unit.incomplete === true ||
		unit.complete === false ||
		unit.status === "incomplete" ||
		unit.pending === true ||
		unit.status === "pending" ||
		kind === "pending_tool"
	) {
		return "incomplete-or-pending-unit";
	}
	if (unit.gapBefore === true || unit.contiguous === false) return "non-contiguous-unit";
	if (isNonNegInteger(protectedTailStartSeq)) {
		const r = unitRange(unit);
		if (r.ok && r.range && r.range.endSeq >= protectedTailStartSeq) return "protected-tail-start";
	}
	return null;
}

function estimateUnitTokens(unit: any, estimator: any): any {
	if (unit.tokens !== undefined) {
		if (!isNonNegNumber(unit.tokens)) {
			return {
				ok: false,
				error: makeError(
					"invalid-unit-tokens",
					"unit.tokens",
					"Unit tokens must be a finite non-negative number when provided.",
				),
			};
		}
		return { ok: true, tokens: unit.tokens, source: "unit.tokens" };
	}
	let payload: string | undefined;
	try {
		payload =
			typeof unit.text === "string"
				? unit.text
				: typeof unit.content === "string"
					? unit.content
					: JSON.stringify(unit, (key, value) => (key === "tokens" ? undefined : value));
	} catch (error) {
		return {
			ok: false,
			error: makeError("invalid-unit-serialization", "units", "Unit could not be serialized for estimation.", {
				error: String((error as any)?.message ?? error),
			}),
		};
	}
	let tokens: unknown;
	try {
		tokens = estimator(payload);
	} catch (error) {
		return {
			ok: false,
			error: makeError("invalid-estimator", "estimator", "Estimator threw while estimating a unit.", {
				error: String((error as any)?.message ?? error),
			}),
		};
	}
	if (!isNonNegNumber(tokens)) {
		return {
			ok: false,
			error: makeError("invalid-estimator", "estimator", "Estimator must return a finite non-negative number."),
		};
	}
	return { ok: true, tokens, source: "estimator" };
}

function combineRanges(ranges: any[]): any {
	const present = ranges.filter(Boolean);
	if (present.length === 0) return null;
	return {
		startSeq: Math.min(...present.map((r) => r.startSeq)),
		endSeq: Math.max(...present.map((r) => r.endSeq)),
	};
}

function rangesToSourceRanges(units: any[]): any[] {
	const ranges = units
		.map((u) => u.range)
		.filter(Boolean)
		.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
	const out: any[] = [];
	for (const range of ranges) {
		const last = out[out.length - 1];
		if (last && range.startSeq <= last.endSeq + 1) {
			last.endSeq = Math.max(last.endSeq, range.endSeq);
		} else {
			out.push({ startSeq: range.startSeq, endSeq: range.endSeq });
		}
	}
	return out;
}

function validatePreviousBaseline(previousCheckpoint: unknown): any {
	const errors: CheckpointError[] = [];
	if (!isPlainObject(previousCheckpoint)) {
		return {
			ok: false,
			errors: [
				makeError("invalid-previous-checkpoint", "previousCheckpoint", "previousCheckpoint must be an object."),
			],
		};
	}
	if (!isNonEmptyString(previousCheckpoint.checkpointId)) {
		errors.push(
			makeError(
				"invalid-previous-checkpoint",
				"previousCheckpoint.checkpointId",
				"previousCheckpoint.checkpointId required.",
			),
		);
	}
	if (previousCheckpoint.derived !== undefined && previousCheckpoint.derived !== true) {
		errors.push(
			makeError(
				"invalid-previous-checkpoint",
				"previousCheckpoint.derived",
				"previousCheckpoint must be derived:true.",
			),
		);
	}
	const rangeErrors: CheckpointError[] = [];
	const ranges = validateSourceRanges(previousCheckpoint.sourceRanges, "previousCheckpoint.sourceRanges", rangeErrors);
	errors.push(...rangeErrors);
	if (previousCheckpoint.supersedes !== undefined && !Array.isArray(previousCheckpoint.supersedes)) {
		errors.push(
			makeError(
				"invalid-previous-checkpoint",
				"previousCheckpoint.supersedes",
				"previousCheckpoint.supersedes must be an array.",
			),
		);
	}
	return {
		ok: errors.length === 0,
		errors,
		ranges,
		checkpointId: previousCheckpoint.checkpointId,
		supersedes: previousCheckpoint.supersedes ?? [],
	};
}

/**
 * Plan bounded checkpoint segments over a caller-supplied completed legal prefix.
 *
 * Pure: no session read/write, no model/tool call and no wall-clock reads.
 * Budgets/estimator are injectable. Only a contiguous completed prefix is
 * planned; boundary/protected/incomplete markers are never crossed. Flat
 * tool-call/tool-result units are paired into atomic groups. Previous
 * checkpoints form a versioned baseline; only new delta units are planned.
 */
export function planCheckpointSegments(input: any = {}): any {
	const root = isPlainObject(input) ? input : {};
	const estimator = typeof root.estimator === "function" ? root.estimator : defaultCheckpointTokenEstimator;
	const baseResult = {
		module: "working-checkpoint-planner",
		estimated: true,
		deterministic: true,
		dryRun: true,
		committed: false,
		estimatorMethod:
			typeof root.estimator === "function" ? "injected estimator(text)" : WORKING_CHECKPOINT_ESTIMATE_METHOD,
	};

	if (root.crossesBoundary === true || root.crossesProtectedBoundary === true || root.boundaryCrossed === true) {
		return plannerRefusal(
			baseResult,
			"boundary-crossing-refused",
			"Input declares boundary crossing; planner never plans across a boundary.",
		);
	}
	if (root.prefixClosed === false || root.completedPrefix === false) {
		return plannerRefusal(baseResult, "prefix-not-closed", "Completed prefix must be explicitly closed/legal.");
	}

	const rawUnits = root.units ?? root.prefixUnits ?? root.span?.units ?? root.completedSpan?.units;
	if (!Array.isArray(rawUnits) || rawUnits.length === 0) {
		return plannerRefusal(baseResult, "no-units", "A non-empty caller-supplied units array is required.");
	}
	const normalized = normalizeUnits(rawUnits);
	if (normalized.errors.length > 0) {
		return {
			...plannerRefusal(baseResult, "invalid-units", "One or more units are invalid."),
			errors: normalized.errors,
		};
	}
	const allUnits = normalized.units;

	// Model / token budget normalization (fail-closed; never fabricate missing limits).
	const mb = isPlainObject(root.modelBudget)
		? root.modelBudget
		: isPlainObject(root.budget?.modelBudget)
			? root.budget.modelBudget
			: {};
	const inputLimitTokens =
		mb.inputLimitTokens ?? mb.maxInputTokens ?? root.inputLimitTokens ?? root.maxInputTokens ?? root.contextWindow;
	const promptOverheadTokens = normalizePlannerNumber(mb.promptOverheadTokens ?? root.promptOverheadTokens, 0);
	const metadataOverheadTokens = normalizePlannerNumber(mb.metadataOverheadTokens ?? root.metadataOverheadTokens, 0);
	const outputReserveTokens = normalizePlannerNumber(mb.outputReserveTokens ?? root.outputReserveTokens, 0);
	const fixedWrapperTokens = normalizePlannerNumber(mb.fixedWrapperTokens ?? root.fixedWrapperTokens, 0);
	const overheadsValid =
		isFiniteNumber(inputLimitTokens) &&
		inputLimitTokens > 0 &&
		isNonNegNumber(promptOverheadTokens) &&
		isNonNegNumber(metadataOverheadTokens) &&
		isNonNegNumber(outputReserveTokens) &&
		isNonNegNumber(fixedWrapperTokens);
	if (!overheadsValid) {
		return plannerRefusal(
			baseResult,
			"invalid-model-budget",
			"modelBudget requires finite positive inputLimitTokens/contextWindow and non-negative overhead tokens.",
		);
	}
	const availableSourceTokens =
		inputLimitTokens - promptOverheadTokens - metadataOverheadTokens - outputReserveTokens - fixedWrapperTokens;
	if (!(availableSourceTokens > 0)) {
		return plannerRefusal(
			baseResult,
			"invalid-model-budget",
			"Model input budget leaves no room for source after overhead and output reserve.",
			{
				inputLimitTokens,
				promptOverheadTokens,
				metadataOverheadTokens,
				outputReserveTokens,
				fixedWrapperTokens,
				availableSourceTokens,
			},
		);
	}
	const finalBudgetRaw =
		root.finalBudgetTokens ??
		root.finalCheckpointBudgetTokens ??
		mb.finalBudgetTokens ??
		mb.finalOutputBudgetTokens ??
		outputReserveTokens;
	if (!isFiniteNumber(finalBudgetRaw) || finalBudgetRaw <= 0) {
		return plannerRefusal(baseResult, "invalid-model-budget", "finalBudgetTokens must be a finite positive number.");
	}
	const finalBudgetTokens = finalBudgetRaw;
	const maxOutputTokensPerCall = normalizePlannerNumber(
		root.maxOutputTokensPerCall ?? mb.maxOutputTokensPerCall ?? outputReserveTokens,
		outputReserveTokens,
	);
	if (!isFiniteNumber(maxOutputTokensPerCall) || maxOutputTokensPerCall <= 0) {
		return plannerRefusal(
			baseResult,
			"invalid-model-budget",
			"maxOutputTokensPerCall/outputReserveTokens must be positive.",
		);
	}
	const estimatedOutputTokensPerChunkRaw =
		root.estimatedOutputTokensPerChunk ?? mb.estimatedOutputTokensPerChunk ?? maxOutputTokensPerCall;
	if (!isFiniteNumber(estimatedOutputTokensPerChunkRaw) || estimatedOutputTokensPerChunkRaw <= 0) {
		return plannerRefusal(baseResult, "invalid-model-budget", "estimated output tokens per chunk must be positive.");
	}
	const estimatedOutputTokensPerChunk = Math.min(estimatedOutputTokensPerChunkRaw, maxOutputTokensPerCall);
	const finalWrapperTokens = normalizePlannerNumber(root.finalWrapperTokens ?? mb.finalWrapperTokens, 0);
	if (!isNonNegNumber(finalWrapperTokens)) {
		return plannerRefusal(baseResult, "invalid-model-budget", "finalWrapperTokens must be non-negative.");
	}

	// Limits: calls, merge, cost, latency estimate, compression count.
	const limits = isPlainObject(root.limits) ? root.limits : {};
	const maxCallsRaw =
		root.maxCalls ?? limits.maxCalls ?? root.budget?.maxCalls ?? CHECKPOINT_PLANNER_DEFAULTS.maxCalls;
	if (!Number.isInteger(maxCallsRaw) || maxCallsRaw < 1) {
		return plannerRefusal(baseResult, "invalid-limits", "maxCalls must be an integer >= 1.");
	}
	const maxCalls = maxCallsRaw;
	const maxMergeCallsRaw = root.maxMergeCalls ?? limits.maxMergeCalls ?? CHECKPOINT_PLANNER_DEFAULTS.maxMergeCalls;
	if (!Number.isInteger(maxMergeCallsRaw) || maxMergeCallsRaw < 0) {
		return plannerRefusal(baseResult, "invalid-limits", "maxMergeCalls must be a non-negative integer.");
	}
	const maxMergeCalls = Math.min(1, maxMergeCallsRaw); // hard cap: at most one semantic merge
	const costPerCall = normalizePlannerNumber(
		root.costPerCall ?? limits.costPerCall,
		CHECKPOINT_PLANNER_DEFAULTS.costPerCall,
	);
	const maxCostUnits = normalizePlannerNumber(
		root.maxCostUnits ?? limits.maxCostUnits ?? root.budget?.maxCostUnits,
		CHECKPOINT_PLANNER_DEFAULTS.maxCostUnits,
	);
	if (!isNonNegNumber(costPerCall) || !(maxCostUnits === Infinity || isNonNegNumber(maxCostUnits))) {
		return plannerRefusal(baseResult, "invalid-limits", "costPerCall and maxCostUnits must be non-negative.");
	}
	const maxElapsedMs = normalizePlannerNumber(
		root.maxElapsedMs ?? limits.maxElapsedMs ?? root.budget?.maxElapsedMs,
		Infinity,
	);
	if (!(maxElapsedMs === Infinity || (isFiniteNumber(maxElapsedMs) && maxElapsedMs > 0))) {
		return plannerRefusal(baseResult, "invalid-limits", "maxElapsedMs must be positive when configured.");
	}
	const latencyPerCallMs = root.latencyPerCallMs ?? root.estimatedLatencyMsPerCall ?? limits.latencyPerCallMs;
	if (maxElapsedMs !== Infinity) {
		if (!isFiniteNumber(latencyPerCallMs) || latencyPerCallMs <= 0) {
			return plannerRefusal(
				baseResult,
				"invalid-latency-budget",
				"maxElapsedMs requires a positive caller-provided latencyPerCallMs estimate (pure planner does not read the clock).",
			);
		}
	}
	const compressionCountInput = root.compressionCount ?? limits.compressionCount ?? root.previousCompressionCount ?? 0;
	if (!Number.isInteger(compressionCountInput) || compressionCountInput < 0) {
		return plannerRefusal(baseResult, "invalid-limits", "compressionCount must be a non-negative integer.");
	}
	const compressionCount = compressionCountInput;
	const maxCompressionsRaw =
		root.maxCompressions ?? limits.maxCompressions ?? CHECKPOINT_PLANNER_DEFAULTS.maxCompressions;
	if (!Number.isInteger(maxCompressionsRaw) || maxCompressionsRaw < 0) {
		return plannerRefusal(baseResult, "invalid-limits", "maxCompressions must be a non-negative integer.");
	}
	if (compressionCount + 1 > maxCompressionsRaw) {
		const finalBase = {
			...baseResult,
			compressionCountBefore: compressionCount,
			maxCompressions: maxCompressionsRaw,
		};
		return plannerRefusal(finalBase, "compression-count-limit", "Next compression would exceed maxCompressions.", {
			compressionCountBefore: compressionCount,
			maxCompressions: maxCompressionsRaw,
		});
	}

	// Walk the caller's units and stop before the first boundary/protected/incomplete marker.
	const protectedTailStartSeq = root.protectedTailStartSeq ?? root.span?.protectedTailStartSeq;
	let blockerIndex = allUnits.length;
	let blockerReason = null;
	for (let i = 0; i < allUnits.length; i += 1) {
		const reason = unitBlockerReason(allUnits[i], protectedTailStartSeq);
		if (reason) {
			blockerIndex = i;
			blockerReason = reason;
			break;
		}
	}
	const eligibleRawUnits = allUnits.slice(0, blockerIndex);
	const excludedUnits = allUnits
		.slice(blockerIndex)
		.map((u) => ({ id: u.id, reason: blockerReason ?? "after-boundary" }));
	if (eligibleRawUnits.length === 0) {
		const finalBase = {
			...baseResult,
			excludedUnits,
			boundaryCut: blockerReason ? { atIndex: 0, reason: blockerReason, excludedCount: excludedUnits.length } : null,
		};
		return plannerRefusal(
			finalBase,
			"no-completed-prefix",
			"No completed legal prefix remains before the boundary/protected marker.",
			{
				blocker: blockerReason ?? "empty",
				excludedCount: excludedUnits.length,
			},
		);
	}
	const eligibleIds = new Set();
	for (const u of eligibleRawUnits) {
		if (eligibleIds.has(u.id)) {
			return plannerRefusal(baseResult, "duplicate-unit-id", `Duplicate unit id "${u.id}".`);
		}
		eligibleIds.add(u.id);
	}

	// Pair flat tool-call/tool-result units into atomic groups, then estimate tokens.
	const atomicGroups: any[] = [];
	let i = 0;
	while (i < eligibleRawUnits.length) {
		const unit = eligibleRawUnits[i];
		const kind = String(unit.kind ?? unit.type ?? "");
		const callIds = unitToolCallIds(unit);
		const rangeResult = unitRange(unit);
		if (!rangeResult.ok)
			return plannerRefusal(
				baseResult,
				rangeResult.error.code,
				rangeResult.error.message,
				rangeResult.error.details,
			);
		const atomicByShape =
			unit.atomic === true ||
			kind === "interaction" ||
			kind === "tool_round" ||
			(callIds.length > 0 && Array.isArray(unit.toolResultIds) && unit.toolResultIds.length > 0);
		if (atomicByShape) {
			if (callIds.length > 0 && Array.isArray(unit.toolResultIds)) {
				const resultIds = uniqueStrings(unit.toolResultIds);
				if (callIds.length !== resultIds.length || callIds.some((id) => !resultIds.includes(id))) {
					return plannerRefusal(
						baseResult,
						"incomplete-tool-pair",
						"Atomic tool group has mismatched toolCallIds/toolResultIds.",
						{ unitId: unit.id },
					);
				}
			}
			const est = estimateUnitTokens(unit, estimator);
			if (!est.ok) return plannerRefusal(baseResult, est.error.code, est.error.message, est.error.details);
			atomicGroups.push({
				id: unit.id,
				unitIds: [unit.id],
				units: [unit],
				tokens: est.tokens,
				range: rangeResult.range,
				toolCallIds: callIds,
			});
			i += 1;
			continue;
		}
		if (callIds.length > 0) {
			const results: any[] = [];
			const found = new Set<string | null>();
			let j = i + 1;
			while (j < eligibleRawUnits.length) {
				const candidate = eligibleRawUnits[j];
				if (!unitIsToolResult(candidate)) break;
				const rid = unitResultCallId(candidate);
				if (found.has(rid)) {
					return plannerRefusal(
						baseResult,
						"duplicate-tool-result",
						"Duplicate tool result for the same call id.",
						{ callId: rid },
					);
				}
				if (!rid || !callIds.includes(rid)) {
					return plannerRefusal(
						baseResult,
						"orphan-tool-result",
						"Tool result does not match the preceding tool call.",
						{ unitId: candidate.id, toolCallId: rid },
					);
				}
				found.add(rid);
				results.push(candidate);
				j += 1;
			}
			if (found.size !== callIds.length) {
				return plannerRefusal(
					baseResult,
					"incomplete-tool-pair",
					"Tool call is missing its result inside the completed prefix; pair is never split.",
					{
						unitId: unit.id,
						missingCallIds: callIds.filter((id) => !found.has(id)),
					},
				);
			}
			const members = [unit, ...results];
			let tokenSum = 0;
			const childRanges: any[] = [];
			for (const member of members) {
				const est = estimateUnitTokens(member, estimator);
				if (!est.ok) return plannerRefusal(baseResult, est.error.code, est.error.message, est.error.details);
				tokenSum += est.tokens;
				const r = unitRange(member);
				if (!r.ok) return plannerRefusal(baseResult, r.error.code, r.error.message, r.error.details);
				if (r.range) childRanges.push(r.range);
			}
			atomicGroups.push({
				id: unit.id,
				unitIds: members.map((u) => u.id),
				units: members,
				tokens: tokenSum,
				range: combineRanges(childRanges),
				toolCallIds: callIds,
			});
			i = j;
			continue;
		}
		if (unitIsToolResult(unit)) {
			return plannerRefusal(
				baseResult,
				"orphan-tool-result",
				"Tool result has no preceding tool call in the eligible prefix.",
				{ unitId: unit.id },
			);
		}
		const est = estimateUnitTokens(unit, estimator);
		if (!est.ok) return plannerRefusal(baseResult, est.error.code, est.error.message, est.error.details);
		atomicGroups.push({
			id: unit.id,
			unitIds: [unit.id],
			units: [unit],
			tokens: est.tokens,
			range: rangeResult.range,
			toolCallIds: [],
		});
		i += 1;
	}

	// Check ordering/overlap of atomic ranges.
	let lastEnd = null;
	for (const group of atomicGroups) {
		if (!group.range) continue;
		if (lastEnd !== null && group.range.startSeq <= lastEnd) {
			return plannerRefusal(
				baseResult,
				"overlapping-unit-ranges",
				"Units overlap or are not in monotonic branch order.",
				{
					unitId: group.id,
					range: group.range,
					previousEndSeq: lastEnd,
				},
			);
		}
		lastEnd = group.range.endSeq;
	}

	// Previous checkpoint baseline / delta filtering.
	const previousProvided = root.previousCheckpoint !== undefined && root.previousCheckpoint !== null;
	let baseline = null;
	if (previousProvided) {
		const checked = validatePreviousBaseline(root.previousCheckpoint);
		if (!checked.ok) {
			return {
				...plannerRefusal(baseResult, "invalid-previous-checkpoint", "previousCheckpoint baseline is invalid."),
				errors: checked.errors,
			};
		}
		baseline = checked;
		if (root.baseCheckpointId !== undefined && root.baseCheckpointId !== baseline.checkpointId) {
			return plannerRefusal(
				baseResult,
				"base-checkpoint-mismatch",
				"baseCheckpointId does not match previousCheckpoint.checkpointId.",
				{
					baseCheckpointId: root.baseCheckpointId,
					previousCheckpointId: baseline.checkpointId,
				},
			);
		}
	}
	let workingGroups = atomicGroups;
	const coveredUnitIds: any[] = [];
	if (baseline) {
		const kept: any[] = [];
		for (const group of workingGroups) {
			if (!group.range) {
				return plannerRefusal(
					baseResult,
					"delta-range-unverifiable",
					"previousCheckpoint delta filtering requires source ranges on every unit.",
					{ unitId: group.id },
				);
			}
			const covered = baseline.ranges.find(
				(r: any) => group.range.startSeq >= r.startSeq && group.range.endSeq <= r.endSeq,
			);
			const intersects = baseline.ranges.find(
				(r: any) => !(group.range.endSeq < r.startSeq || group.range.startSeq > r.endSeq),
			);
			if (covered) {
				coveredUnitIds.push(...group.unitIds);
				continue;
			}
			if (intersects) {
				return plannerRefusal(
					baseResult,
					"previous-checkpoint-partial-overlap",
					"A unit partially overlaps the previous checkpoint coverage; refusing to split or double-summarise it.",
					{
						unitId: group.id,
						range: group.range,
						previousRange: intersects,
					},
				);
			}
			kept.push(group);
		}
		workingGroups = kept;
		if (workingGroups.length === 0) {
			return plannerRefusal(
				{
					...baseResult,
					baseCheckpointId: baseline.checkpointId,
					coveredUnitIds,
					deltaFilteredUnits: coveredUnitIds.length,
				},
				"no-new-delta",
				"All supplied units are already covered by previousCheckpoint; there is no new compressible delta.",
			);
		}
	}
	if (workingGroups.length === 0) {
		return plannerRefusal(baseResult, "no-compressible-units", "No compressible units remain after filtering.");
	}

	// Normalize base/supersedes metadata.
	const baseCheckpointId = root.baseCheckpointId ?? baseline?.checkpointId ?? null;
	if (baseCheckpointId !== null && !isNonEmptyString(baseCheckpointId)) {
		return plannerRefusal(
			baseResult,
			"invalid-base-checkpoint-id",
			"baseCheckpointId must be null or a non-empty string.",
		);
	}
	const inputSupersedes = root.supersedes === undefined ? [] : root.supersedes;
	if (!Array.isArray(inputSupersedes) || inputSupersedes.some((id) => !isNonEmptyString(id))) {
		return plannerRefusal(
			baseResult,
			"invalid-supersedes",
			"supersedes must be an array of non-empty checkpoint IDs.",
		);
	}
	const supersedesList: any[] = [
		...(baseline?.supersedes ?? []),
		...inputSupersedes,
		...(root.supersedesPreviousCheckpoint === true && baseline?.checkpointId ? [baseline.checkpointId] : []),
	];
	const supersedes = uniqueStrings(supersedesList);
	if (
		root.checkpointId !== undefined &&
		isNonEmptyString(root.checkpointId) &&
		supersedes.includes(root.checkpointId)
	) {
		return plannerRefusal(baseResult, "supersedes-self", "New checkpoint must not supersede its own checkpointId.");
	}

	// Greedy chunking by complete atomic groups; reject oversize unit, never silently drop.
	const chunks: any[] = [];
	let current: { groups: any[]; tokens: number } = { groups: [], tokens: 0 };
	for (const group of workingGroups) {
		if (group.tokens > availableSourceTokens) {
			const base = {
				...baseResult,
				baseCheckpointId,
				supersedes,
				modelBudget: {
					inputLimitTokens,
					promptOverheadTokens,
					metadataOverheadTokens,
					outputReserveTokens,
					fixedWrapperTokens,
					availableSourceTokens,
				},
				failedUnit: {
					id: group.id,
					unitIds: group.unitIds,
					tokens: group.tokens,
					availableSourceTokens,
					range: group.range,
				},
				plannedChunksBeforeRefusal: chunks.length,
				excludedUnits,
				coveredUnitIds,
			};
			return plannerRefusal(
				base,
				"unit-over-budget",
				"A single completed atomic unit exceeds the per-call source budget; refusing rather than dropping or splitting it.",
				base.failedUnit,
			);
		}
		if (current.tokens + group.tokens > availableSourceTokens) {
			if (current.groups.length > 0) {
				chunks.push(current);
				current = { groups: [group], tokens: group.tokens };
			} else {
				// Defensive: group.tokens <= availableSourceTokens was checked above.
				return plannerRefusal(baseResult, "unit-over-budget", "Atomic unit does not fit the available budget.", {
					id: group.id,
					tokens: group.tokens,
				});
			}
		} else {
			current.groups.push(group);
			current.tokens += group.tokens;
		}
	}
	if (current.groups.length > 0) chunks.push(current);

	const chunkPlans = chunks.map((chunk, index) => {
		const units = chunk.groups.flatMap((g: any) => g.units);
		return {
			index,
			chunkId: `chunk-${index}`,
			unitIds: chunk.groups.flatMap((g: any) => g.unitIds),
			atomicGroupIds: chunk.groups.map((g: any) => g.id),
			unitCount: chunk.groups.length,
			sourceRanges: rangesToSourceRanges(chunk.groups),
			estimatedInputTokens: chunk.tokens,
			estimatedOutputTokens: estimatedOutputTokensPerChunk,
			fitsBudget: chunk.tokens <= availableSourceTokens,
			estimatedUnitBreaks: chunk.groups.some((g: any) => g.toolCallIds?.length > 0) ? "tool-pairs-grouped" : "none",
			units: units.map((u: any) => u.id),
		};
	});
	const mappedRanges = rangesToSourceRanges(workingGroups);
	const sourceRanges = mappedRanges;
	const missingRange = workingGroups.some((g) => !g.range);

	const concatEstimatedTokens = chunkPlans.length * estimatedOutputTokensPerChunk + finalWrapperTokens;
	let mergeCallRequired = false;
	let mergeCalls = 0;
	let mergePlan: any = null;
	let outputMode = "single";
	let planningCalls = chunkPlans.length;

	if (chunkPlans.length === 1) {
		if (estimatedOutputTokensPerChunk > finalBudgetTokens) {
			return plannerRefusal(
				{
					...baseResult,
					chunks: chunkPlans,
					modelBudget: {
						inputLimitTokens,
						promptOverheadTokens,
						metadataOverheadTokens,
						outputReserveTokens,
						fixedWrapperTokens,
						availableSourceTokens,
						finalBudgetTokens,
					},
					baseCheckpointId,
					supersedes,
				},
				"final-budget-exceeded",
				"Single-chunk output estimate exceeds final checkpoint budget.",
				{ estimatedOutputTokens: estimatedOutputTokensPerChunk, finalBudgetTokens },
			);
		}
		outputMode = "single";
	} else if (concatEstimatedTokens <= finalBudgetTokens) {
		outputMode = "deterministic-concat";
	} else if (maxMergeCalls < 1) {
		return plannerRefusal(
			{ ...baseResult, chunks: chunkPlans, baseCheckpointId, supersedes, concatEstimatedTokens, finalBudgetTokens },
			"merge-not-allowed",
			"Chunk outputs exceed final checkpoint budget and merge calls are disabled by maxMergeCalls=0.",
			{ concatEstimatedTokens, finalBudgetTokens, maxMergeCalls },
		);
	} else {
		// At most one semantic merge call; its input is the chunk notes, not raw again.
		if (concatEstimatedTokens > availableSourceTokens) {
			return plannerRefusal(
				{
					...baseResult,
					chunks: chunkPlans,
					baseCheckpointId,
					supersedes,
					concatEstimatedTokens,
					finalBudgetTokens,
				},
				"merge-input-over-budget",
				"Chunk outputs do not fit one merge-call input budget; only one merge is allowed (no unbounded recursive merge).",
				{ concatEstimatedTokens, availableSourceTokens },
			);
		}
		const mergeOutputEstimate = Math.min(maxOutputTokensPerCall, finalBudgetTokens);
		mergeCallRequired = true;
		mergeCalls = 1;
		outputMode = "single-merge";
		planningCalls = chunkPlans.length + 1;
		mergePlan = {
			required: true,
			allowed: true,
			inputEstimatedTokens: concatEstimatedTokens,
			availableSourceTokens,
			estimatedOutputTokens: mergeOutputEstimate,
			finalBudgetTokens,
			maxMergeCalls,
			note: "One deterministic concat over chunk notes; at most one semantic merge call, never recursive.",
		};
	}

	// Planning-level shrink guard: a checkpoint whose estimated output is not
	// smaller than the replaced source by the configured minimum cannot gain.
	const minimumNetGainTokens = normalizePlannerNumber(root.minimumNetGainTokens, 0);
	if (!isNonNegNumber(minimumNetGainTokens)) {
		return plannerRefusal(
			baseResult,
			"invalid-net-gain-limit",
			"minimumNetGainTokens must be a non-negative finite number.",
		);
	}
	const plannedSourceTokens = workingGroups.reduce((sum, g) => sum + g.tokens, 0);
	const estimatedFinalTokens =
		outputMode === "single"
			? estimatedOutputTokensPerChunk + finalWrapperTokens
			: outputMode === "deterministic-concat"
				? concatEstimatedTokens
				: mergePlan.estimatedOutputTokens + finalWrapperTokens;
	if (plannedSourceTokens - estimatedFinalTokens <= minimumNetGainTokens) {
		return plannerRefusal(
			{
				...baseResult,
				chunks: chunkPlans,
				outputMode,
				baseCheckpointId,
				supersedes,
				concatEstimatedTokens,
				finalBudgetTokens,
				plannedSourceTokens,
				estimatedFinalTokens,
			},
			"no-net-gain",
			"Planning estimates show no net token gain over the completed span.",
			{ plannedSourceTokens, estimatedFinalTokens, minimumNetGainTokens },
		);
	}

	// Call / cost / elapsed / compression limits after exact required call count known.
	if (planningCalls > maxCalls) {
		return plannerRefusal(
			{
				...baseResult,
				chunks: chunkPlans,
				outputMode,
				mergeCallRequired,
				mergeCalls,
				requiredCalls: planningCalls,
				maxCalls,
				baseCheckpointId,
				supersedes,
			},
			"call-budget-exceeded",
			"Required model calls exceed maxCalls.",
			{ requiredCalls: planningCalls, maxCalls },
		);
	}
	const estimatedCostUnits = planningCalls * costPerCall;
	if (estimatedCostUnits > maxCostUnits) {
		return plannerRefusal(
			{
				...baseResult,
				chunks: chunkPlans,
				outputMode,
				mergeCallRequired,
				mergeCalls,
				requiredCalls: planningCalls,
				estimatedCostUnits,
				maxCostUnits,
				baseCheckpointId,
				supersedes,
			},
			"cost-budget-exceeded",
			"Estimated model cost exceeds maxCostUnits.",
			{ estimatedCostUnits, maxCostUnits },
		);
	}
	const estimatedElapsedMs = isFiniteNumber(latencyPerCallMs) ? planningCalls * latencyPerCallMs : null;
	if (maxElapsedMs !== Infinity && estimatedElapsedMs !== null && estimatedElapsedMs > maxElapsedMs) {
		return plannerRefusal(
			{
				...baseResult,
				chunks: chunkPlans,
				outputMode,
				mergeCallRequired,
				mergeCalls,
				requiredCalls: planningCalls,
				estimatedElapsedMs,
				maxElapsedMs,
				baseCheckpointId,
				supersedes,
			},
			"elapsed-budget-exceeded",
			"Estimated model elapsed time exceeds maxElapsedMs.",
			{ estimatedElapsedMs, maxElapsedMs },
		);
	}

	const warnings: string[] = [];
	if (missingRange)
		warnings.push(
			"source-range-unavailable: some units have no seq/range; net-gain validation needs explicit ranges",
		);
	if (blockerReason)
		warnings.push(`boundary-cut: excluded ${excludedUnits.length} unit(s) at/after ${blockerReason}; never crossed`);
	if (coveredUnitIds.length > 0)
		warnings.push(
			`delta-filtered: ${coveredUnitIds.length} unit(s) already covered by previousCheckpoint were not re-planned`,
		);
	if (root.supersedesPreviousCheckpoint === true && baseline)
		warnings.push("supersedes-previous-checkpoint: baseline checkpoint id added to supersedes");
	if (mergeCallRequired)
		warnings.push("single-merge: one semantic merge call is required and allowed; no second merge is planned");
	if (maxMergeCallsRaw > 1) warnings.push("merge-calls-capped-at-one: planner enforces at most one semantic merge");
	if (!missingRange && sourceRanges.length === 0) warnings.push("source-range-empty");
	if (root.supersedesPreviousCheckpoint === true && !baseline)
		warnings.push("supersedes-previous-checkpoint requested without previousCheckpoint");

	const result = {
		...baseResult,
		ok: true,
		planned: true,
		status: chunkPlans.length === 1 ? "single" : "segmented",
		reason: null,
		reasons: [],
		errors: [],
		warnings,
		notes: [...WORKING_CHECKPOINT_NOTES],
		chunks: chunkPlans,
		outputMode,
		concat: {
			required: chunkPlans.length > 1,
			fitsFinalBudget: concatEstimatedTokens <= finalBudgetTokens,
			estimatedTokens: concatEstimatedTokens,
			finalBudgetTokens,
			note: "deterministic concat of chunk notes; no extra model call when it fits finalBudgetTokens",
		},
		merge: mergePlan ?? {
			required: false,
			allowed: maxMergeCalls > 0,
			inputEstimatedTokens: null,
			availableSourceTokens,
			estimatedOutputTokens: null,
			finalBudgetTokens,
			maxMergeCalls,
		},
		calls: {
			planningCalls,
			mergeCallRequired,
			mergeCalls,
			totalCalls: planningCalls,
			maxCalls,
			costPerCall,
			estimatedCostUnits,
			maxCostUnits,
			estimatedElapsedMs,
			maxElapsedMs,
		},
		modelBudget: {
			inputLimitTokens,
			promptOverheadTokens,
			metadataOverheadTokens,
			outputReserveTokens,
			fixedWrapperTokens,
			availableSourceTokens,
			finalBudgetTokens,
			maxOutputTokensPerCall,
			estimatedOutputTokensPerChunk,
			finalWrapperTokens,
		},
		sourceRanges,
		baseCheckpointId,
		supersedes,
		previousCheckpoint: baseline
			? {
					provided: true,
					checkpointId: baseline.checkpointId,
					sourceRanges: baseline.ranges,
					supersedes: baseline.supersedes,
				}
			: { provided: false, checkpointId: null, sourceRanges: [] },
		delta: {
			filtered: baseline !== null,
			coveredUnitIds,
			coveredCount: coveredUnitIds.length,
			remainingUnitCount: workingGroups.length,
		},
		units: {
			supplied: allUnits.length,
			eligible: eligibleRawUnits.length,
			atomicGroups: workingGroups.length,
		},
		boundaryCut: blockerReason
			? { atIndex: blockerIndex, reason: blockerReason, excludedCount: excludedUnits.length }
			: null,
		excludedUnits,
		limits: {
			maxCalls,
			maxMergeCalls,
			maxCompressions: maxCompressionsRaw,
			compressionCountBefore: compressionCount,
			compressionNumber: compressionCount + 1,
			costPerCall,
			maxCostUnits,
			maxElapsedMs,
			latencyPerCallMs: isFiniteNumber(latencyPerCallMs) ? latencyPerCallMs : null,
			minimumNetGainTokens,
		},
		estimated: true,
		deterministic: true,
		committed: false,
	};
	return result;
}

// ---------------------------------------------------------------------------
// Net-gain validation (complete target projection shrink + coverage/anchors)
// ---------------------------------------------------------------------------

function collectCheckpointAnchors(checkpoint: any): any[] {
	const found: any[] = [];
	if (!isPlainObject(checkpoint?.sections)) return found;
	for (const key of CHECKPOINT_SECTION_KEYS) {
		const value = checkpoint.sections[key];
		if (key === "rawAnchors") {
			if (Array.isArray(value)) {
				value.forEach((anchor, i) => {
					found.push({ anchor, where: `rawAnchors[${i}]`, kind: null, evidenceLike: false, rawList: true });
				});
			}
		} else if (Array.isArray(value)) {
			value.forEach((item, i) => {
				if (Array.isArray(item?.anchors)) {
					const evidenceLike = key === "evidenceAndArtifacts" || EVIDENCE_LIKE_KINDS.has(item?.kind);
					for (const anchor of item.anchors) {
						found.push({
							anchor,
							where: `sections.${key}[${i}]`,
							kind: item?.kind ?? null,
							evidenceLike,
							rawList: false,
						});
					}
				}
			});
		}
	}
	if (Array.isArray(checkpoint.toVerify)) {
		checkpoint.toVerify.forEach((item: any, i: number) => {
			if (Array.isArray(item?.anchors)) {
				for (const anchor of item.anchors)
					found.push({ anchor, where: `toVerify[${i}]`, kind: null, evidenceLike: false, rawList: false });
			}
		});
	}
	return found;
}

function validateSpanCoverage(checkpointRanges: any[], span: any, errors: CheckpointError[]) {
	const spanStart = span.startSeq;
	const spanEnd = span.endSeq;
	const sorted = [...checkpointRanges].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
	if (sorted.length === 0) {
		errors.push(makeError("source-range-incomplete", "sourceRanges", "No source ranges to cover replaced span."));
		return;
	}
	if (sorted[0].startSeq > spanStart) {
		errors.push(
			makeError("source-range-gap", "sourceRanges", "Coverage does not start at replaced span start.", {
				expectedStart: spanStart,
				actualStart: sorted[0].startSeq,
			}),
		);
	} else if (sorted[0].startSeq < spanStart) {
		errors.push(
			makeError("source-range-outside-span", "sourceRanges", "Coverage starts before replaced span start.", {
				spanStart,
				range: sorted[0],
			}),
		);
	}
	for (let i = 1; i < sorted.length; i += 1) {
		if (sorted[i].startSeq <= sorted[i - 1].endSeq) {
			errors.push(
				makeError("source-range-overlap", "sourceRanges", "Source ranges overlap.", {
					previous: sorted[i - 1],
					current: sorted[i],
				}),
			);
		} else if (sorted[i].startSeq > sorted[i - 1].endSeq + 1) {
			errors.push(
				makeError("source-range-gap", "sourceRanges", "Source ranges have a coverage gap.", {
					previous: sorted[i - 1],
					current: sorted[i],
				}),
			);
		}
	}
	const last = sorted[sorted.length - 1];
	if (last.endSeq < spanEnd) {
		errors.push(
			makeError("source-range-incomplete", "sourceRanges", "Coverage does not reach replaced span end.", {
				expectedEnd: spanEnd,
				actualEnd: last.endSeq,
			}),
		);
	} else if (last.endSeq > spanEnd) {
		errors.push(
			makeError("source-range-outside-span", "sourceRanges", "Coverage extends beyond replaced span end.", {
				spanEnd,
				range: last,
			}),
		);
	}
}

function validateAnchorsAgainstRealm(
	checkpoint: any,
	span: any,
	checkpointRanges: any[],
	branchIndex: any,
	errors: CheckpointError[],
) {
	const anchors = collectCheckpointAnchors(checkpoint);
	const entryIdsInRanges = new Set();
	for (const r of checkpointRanges) {
		if (Array.isArray(r.entryIds)) for (const id of r.entryIds) entryIdsInRanges.add(id);
		if (Array.isArray(r.entryIds) && Array.isArray(branchIndex?.entryIds)) {
			for (const id of r.entryIds) {
				if (!branchIndex.entryIds.includes(id)) {
					errors.push(
						makeError(
							"source-range-entry-not-in-branch",
							"sourceRanges",
							"source range entryId is not present in branch index.",
							{ entryId: id },
						),
					);
				}
			}
		}
	}
	const rangesList = Array.isArray(checkpointRanges) ? checkpointRanges : [];
	const hasEntryRangeIndex = rangesList.length > 0 && rangesList.every((r) => Array.isArray(r.entryIds));
	const seqInRanges = (seq: number) => rangesList.some((r) => seq >= r.startSeq && seq <= r.endSeq);
	const isDerivedAnchor = (parsed: any, rawAnchor: string) => {
		if (!branchIndex) return false;
		if (parsed.prefix === "seq")
			return Array.isArray(branchIndex.derivedSeqs) && branchIndex.derivedSeqs.includes(parsed.seq);
		if (parsed.prefix === "entry")
			return Array.isArray(branchIndex.derivedEntryIds) && branchIndex.derivedEntryIds.includes(parsed.value);
		if (parsed.prefix === "call")
			return Array.isArray(branchIndex.derivedCallIds) && branchIndex.derivedCallIds.includes(parsed.value);
		if (parsed.prefix === "user")
			return Array.isArray(branchIndex.derivedUserAnchors) && branchIndex.derivedUserAnchors.includes(rawAnchor);
		if (parsed.prefix === "file")
			return Array.isArray(branchIndex.derivedFilePaths) && branchIndex.derivedFilePaths.includes(parsed.value);
		if (parsed.prefix === "url")
			return Array.isArray(branchIndex.derivedUrls) && branchIndex.derivedUrls.includes(parsed.value);
		return false;
	};
	for (const item of anchors) {
		const parsed = parseAnchorToken(item.anchor);
		if (!parsed.ok) {
			errors.push(
				makeError(parsed.derived ? "derived-anchor-not-allowed" : parsed.error, item.where, parsed.message, {
					anchor: item.anchor,
				}),
			);
			continue;
		}
		if (parsed.baseline || parsed.legacy) {
			if (
				parsed.baseline &&
				(!isNonEmptyString(checkpoint.baseCheckpointId) || parsed.value !== checkpoint.baseCheckpointId)
			) {
				errors.push(
					makeError(
						"baseline-anchor-mismatch",
						item.where,
						"baseline anchor must reference the checkpoint's baseCheckpointId.",
						{ anchor: item.anchor, baseCheckpointId: checkpoint.baseCheckpointId ?? null },
					),
				);
			}
			if (
				parsed.legacy &&
				(!isNonEmptyString(checkpoint.legacySummaryId) || parsed.value !== checkpoint.legacySummaryId)
			) {
				errors.push(
					makeError(
						"legacy-anchor-mismatch",
						item.where,
						"legacy anchor must reference the checkpoint's legacySummaryId.",
						{ anchor: item.anchor, legacySummaryId: checkpoint.legacySummaryId ?? null },
					),
				);
			}
			continue;
		}
		if (parsed.prefix === "seq") {
			if (parsed.seq < span.startSeq || parsed.seq > span.endSeq) {
				errors.push(
					makeError(
						"anchor-seq-outside-source-range",
						item.where,
						"seq anchor is outside the replaced source range.",
						{ anchor: item.anchor, span },
					),
				);
			}
			if (rangesList.length > 0 && !seqInRanges(parsed.seq)) {
				errors.push(
					makeError(
						"anchor-seq-outside-source-range",
						item.where,
						"seq anchor is outside the checkpoint sourceRanges intervals.",
						{ anchor: item.anchor },
					),
				);
			}
			if (Array.isArray(branchIndex?.spanSeqs) && !branchIndex.spanSeqs.includes(parsed.seq)) {
				errors.push(
					makeError(
						"anchor-seq-outside-source-range",
						item.where,
						"seq anchor is not part of the summarized span materials.",
						{ anchor: item.anchor },
					),
				);
			}
			if (branchIndex?.seqs && Array.isArray(branchIndex.seqs) && !branchIndex.seqs.includes(parsed.seq)) {
				errors.push(
					makeError("anchor-not-in-branch", item.where, "seq anchor is not in the supplied branch index.", {
						anchor: item.anchor,
					}),
				);
			}
		} else if (parsed.prefix === "entry" || parsed.prefix === "call") {
			const pool = parsed.prefix === "entry" ? branchIndex?.entryIds : branchIndex?.callIds;
			if (!Array.isArray(pool)) {
				errors.push(
					makeError(
						"anchor-branch-index-missing",
						item.where,
						`${parsed.prefix} anchor requires a branch anchor index for membership verification.`,
						{ anchor: item.anchor },
					),
				);
			} else if (!pool.includes(parsed.value)) {
				errors.push(
					makeError(
						"anchor-not-in-branch",
						item.where,
						`${parsed.prefix} anchor is not present in the supplied branch index.`,
						{ anchor: item.anchor },
					),
				);
			}
			if (parsed.prefix === "entry") {
				if (!hasEntryRangeIndex) {
					errors.push(
						makeError(
							"anchor-entry-range-index-missing",
							item.where,
							"entry anchor requires sourceRanges[].entryIds membership for span verification.",
							{ anchor: item.anchor },
						),
					);
				} else if (!entryIdsInRanges.has(parsed.value)) {
					errors.push(
						makeError(
							"anchor-entry-outside-source-range",
							item.where,
							"entry anchor is not listed in any source range entryIds.",
							{ anchor: item.anchor },
						),
					);
				}
			}
			if (
				parsed.prefix === "call" &&
				Array.isArray(branchIndex?.spanCallIds) &&
				!branchIndex.spanCallIds.includes(parsed.value)
			) {
				errors.push(
					makeError(
						"anchor-call-outside-source-range",
						item.where,
						"call anchor is not part of the summarized span materials.",
						{ anchor: item.anchor },
					),
				);
			}
		} else if (parsed.prefix === "file" || parsed.prefix === "url" || parsed.prefix === "user") {
			const indexKey = parsed.prefix === "file" ? "paths" : parsed.prefix === "url" ? "urls" : "userAnchors";
			const pool = branchIndex?.[indexKey];
			if (!Array.isArray(pool)) {
				errors.push(
					makeError(
						"anchor-branch-index-missing",
						item.where,
						`${parsed.prefix} anchor requires a branch anchor index for membership verification.`,
						{ anchor: item.anchor },
					),
				);
			} else {
				const expectedValue = parsed.prefix === "user" ? item.anchor : parsed.value;
				if (!pool.includes(expectedValue)) {
					errors.push(
						makeError(
							"anchor-not-in-branch",
							item.where,
							`${parsed.prefix} anchor is not in the supplied branch index.`,
							{ anchor: item.anchor },
						),
					);
				}
			}
		}
		if (isDerivedAnchor(parsed, item.anchor)) {
			if (item.evidenceLike) {
				errors.push(
					makeError(
						"derived-source-used-as-evidence",
						item.where,
						"Derived materials (custom/branch summary/recall/context_edit) cannot support verified_fact or evidence items.",
						{ anchor: item.anchor },
					),
				);
			}
			if (item.rawList) {
				errors.push(
					makeError(
						"derived-anchor-not-raw",
						item.where,
						"Derived materials are not raw evidence anchors and must not be listed in rawAnchors.",
						{ anchor: item.anchor },
					),
				);
			}
		}
	}
}

/**
 * Validate only source-range coverage and raw-anchor membership against the
 * replaced span and branch anchor realm. Used before accepting a model
 * checkpoint so a correctable anchor-realm error (for example copying a
 * previous checkpoint's raw anchors into the new delta) can go through the
 * bounded correction retry instead of failing after the model call loop.
 */
export function validateCheckpointAnchorRealm(checkpointInput: unknown, input: any = {}): any {
	const errors: CheckpointError[] = [];
	let checkpoint: any = null;
	if (typeof checkpointInput === "string") {
		const parsed = parseWorkingCheckpoint(checkpointInput);
		if (!parsed.ok || !parsed.value) return { ok: false, errors: parsed.errors ?? [] };
		checkpoint = parsed.value;
	} else if (isPlainObject(checkpointInput)) {
		checkpoint = checkpointInput;
	} else {
		return {
			ok: false,
			errors: [makeError("missing-checkpoint", "checkpoint", "checkpoint object or rendered text is required.")],
		};
	}
	const span = input.replacedSpan ?? input.sourceSpan ?? input.span;
	if (
		!isPlainObject(span) ||
		!isNonNegInteger(span.startSeq) ||
		!isNonNegInteger(span.endSeq) ||
		span.startSeq > span.endSeq
	) {
		return {
			ok: false,
			errors: [makeError("invalid-replaced-span", "replacedSpan", "replacedSpan requires valid startSeq/endSeq.")],
		};
	}
	const checkpointRanges = validateSourceRanges(checkpoint.sourceRanges, "sourceRanges", errors);
	validateSpanCoverage(checkpointRanges, span, errors);
	const branchIndex = input.branch ?? input.anchorRealm ?? input.branchAnchorIndex ?? null;
	if (branchIndex !== null && !isPlainObject(branchIndex)) {
		errors.push(
			makeError("invalid-branch-anchor-index", "branch", "branch/anchorRealm must be an object when provided."),
		);
	}
	validateAnchorsAgainstRealm(
		checkpoint,
		span,
		checkpointRanges,
		isPlainObject(branchIndex) ? branchIndex : null,
		errors,
	);
	return { ok: errors.length === 0, errors };
}

/**
 * Validate complete target-projection token shrink, source coverage and anchor
 * membership. Pure and fail-closed. Structural/net-gain validity never claims
 * semantic correctness; `semanticCorrectness:"unverified"` is always reported.
 */
export function validateCheckpointNetGain(input: any = {}): any {
	const root = isPlainObject(input) ? input : {};
	const errors: CheckpointError[] = [];
	const warnings: CheckpointError[] = [];
	const base = {
		module: "working-checkpoint-net-gain",
		derived: true,
		semanticCorrectness: "unverified",
		limits: [
			"Net-gain validation checks token shrink, source-range coverage and anchor membership only.",
			"Structure/net-gain pass does not prove semantic correctness; review against raw anchors/files is still required.",
		],
	};
	const estimator = typeof root.estimator === "function" ? root.estimator : defaultCheckpointTokenEstimator;
	const checkpointInput = root.checkpoint ?? root.value;
	let checkpoint: any = null;
	if (typeof checkpointInput === "string") {
		const parsed = parseWorkingCheckpoint(checkpointInput);
		if (!parsed.ok) {
			return {
				...base,
				ok: false,
				valid: false,
				estimated: true,
				errors: parsed.errors,
				warnings: parsed.warnings,
			};
		}
		checkpoint = parsed.value;
	} else if (isPlainObject(checkpointInput)) {
		const validation = validateWorkingCheckpoint(checkpointInput);
		if (!validation.ok) {
			return {
				...base,
				ok: false,
				valid: false,
				estimated: true,
				errors: validation.errors,
				warnings: validation.warnings,
			};
		}
		checkpoint = checkpointInput;
	} else {
		return {
			...base,
			ok: false,
			valid: false,
			estimated: true,
			errors: [makeError("missing-checkpoint", "checkpoint", "checkpoint object or rendered text is required.")],
			warnings,
		};
	}

	const span = root.replacedSpan ?? root.sourceSpan ?? root.span;
	if (
		!isPlainObject(span) ||
		!isNonNegInteger(span.startSeq) ||
		!isNonNegInteger(span.endSeq) ||
		span.startSeq > span.endSeq
	) {
		return {
			...base,
			ok: false,
			valid: false,
			estimated: true,
			errors: [makeError("invalid-replaced-span", "replacedSpan", "replacedSpan requires valid startSeq/endSeq.")],
			warnings,
		};
	}
	const replacedSpanTokens = root.replacedSpanTokens ?? span.tokens;
	if (!isFiniteNumber(replacedSpanTokens) || replacedSpanTokens <= 0) {
		return {
			...base,
			ok: false,
			valid: false,
			estimated: true,
			errors: [
				makeError(
					"missing-replaced-span-tokens",
					"replacedSpanTokens",
					"replacedSpanTokens must be a finite positive number; never fabricated.",
				),
			],
			warnings,
		};
	}
	const wrapperTokens = normalizePlannerNumber(root.wrapperTokens, 0);
	const fixedOverheadTokens = normalizePlannerNumber(root.fixedOverheadTokens, 0);
	const duplicatedTailTokens = normalizePlannerNumber(root.duplicatedTailTokens, 0);
	if (
		!isNonNegNumber(wrapperTokens) ||
		!isNonNegNumber(fixedOverheadTokens) ||
		!isNonNegNumber(duplicatedTailTokens)
	) {
		return {
			...base,
			ok: false,
			valid: false,
			estimated: true,
			errors: [
				makeError(
					"invalid-overhead-tokens",
					"wrapperTokens",
					"wrapperTokens/fixedOverheadTokens/duplicatedTailTokens must be non-negative finite numbers.",
				),
			],
			warnings,
		};
	}
	const minimumNetGainTokens = normalizePlannerNumber(
		root.minimumNetGainTokens ?? root.minNetGainTokens,
		CHECKPOINT_NET_GAIN_DEFAULTS.minimumNetGainTokens,
	);
	const estimationErrorTokens = normalizePlannerNumber(
		root.estimationErrorTokens,
		CHECKPOINT_NET_GAIN_DEFAULTS.estimationErrorTokens,
	);
	if (!isNonNegNumber(minimumNetGainTokens) || !isNonNegNumber(estimationErrorTokens)) {
		return {
			...base,
			ok: false,
			valid: false,
			estimated: true,
			errors: [
				makeError(
					"invalid-net-gain-limits",
					"minimumNetGainTokens",
					"minimumNetGainTokens/estimationErrorTokens must be non-negative finite numbers.",
				),
			],
			warnings,
		};
	}

	const checkpointRanges = validateSourceRanges(checkpoint.sourceRanges, "sourceRanges", errors);
	validateSpanCoverage(checkpointRanges, span, errors);
	const branchIndex = root.branch ?? root.anchorRealm ?? root.branchAnchorIndex ?? null;
	if (branchIndex !== null && !isPlainObject(branchIndex)) {
		errors.push(
			makeError("invalid-branch-anchor-index", "branch", "branch/anchorRealm must be an object when provided."),
		);
	}
	validateAnchorsAgainstRealm(
		checkpoint,
		span,
		checkpointRanges,
		isPlainObject(branchIndex) ? branchIndex : null,
		errors,
	);

	let rendered: string;
	let checkpointTextTokens: number;
	try {
		rendered = renderWorkingCheckpoint(checkpoint);
		checkpointTextTokens = estimator(rendered);
	} catch (error) {
		errors.push(
			makeError("invalid-estimator", "estimator", "Estimator threw while estimating rendered checkpoint.", {
				error: String((error as any)?.message ?? error),
			}),
		);
		rendered = "";
		checkpointTextTokens = NaN;
	}
	if (!isFiniteNumber(checkpointTextTokens) || checkpointTextTokens < 0) {
		errors.push(
			makeError(
				"invalid-estimator",
				"estimator",
				"Estimator must return a finite non-negative number for rendered checkpoint.",
			),
		);
		checkpointTextTokens = NaN;
	}
	const totalReplacementTokens = checkpointTextTokens + wrapperTokens + fixedOverheadTokens + duplicatedTailTokens;
	const netGainTokens = replacedSpanTokens - totalReplacementTokens;
	let beforeProjectionTokens = null;
	let afterProjectionTokens = null;
	let projectionNetGainTokens = null;
	if (root.beforeProjectionTokens !== undefined || root.afterProjectionTokens !== undefined) {
		if (!isFiniteNumber(root.beforeProjectionTokens) || !isFiniteNumber(root.afterProjectionTokens)) {
			errors.push(
				makeError(
					"invalid-projection-tokens",
					"beforeProjectionTokens",
					"beforeProjectionTokens and afterProjectionTokens must both be finite numbers when provided.",
				),
			);
		} else {
			beforeProjectionTokens = root.beforeProjectionTokens;
			afterProjectionTokens = root.afterProjectionTokens;
			projectionNetGainTokens = beforeProjectionTokens - afterProjectionTokens;
			if (afterProjectionTokens >= beforeProjectionTokens) {
				errors.push(
					makeError(
						"not-smaller",
						"afterProjectionTokens",
						"Complete target projection after tokens must be strictly smaller than before tokens.",
					),
				);
			}
			if (Math.abs(projectionNetGainTokens - netGainTokens) > 1e-9) {
				errors.push(
					makeError(
						"projection-net-gain-mismatch",
						"beforeProjectionTokens",
						"Projection net gain must equal replacedSpanTokens - total replacement tokens.",
						{
							projectionNetGainTokens,
							netGainTokens,
						},
					),
				);
			}
		}
	}
	if (!(totalReplacementTokens < replacedSpanTokens) || !(netGainTokens > 0)) {
		errors.push(
			makeError(
				"not-smaller",
				"replacedSpanTokens",
				"Checkpoint replacement must be strictly smaller than replaced span.",
				{
					replacedSpanTokens,
					totalReplacementTokens,
					netGainTokens,
				},
			),
		);
	}
	if (!(netGainTokens > minimumNetGainTokens)) {
		errors.push(
			makeError("below-min-net-gain", "netGainTokens", "Net gain must exceed minimumNetGainTokens.", {
				netGainTokens,
				minimumNetGainTokens,
			}),
		);
	}
	if (!(netGainTokens > estimationErrorTokens)) {
		errors.push(
			makeError("below-estimation-error", "netGainTokens", "Net gain must exceed estimationErrorTokens.", {
				netGainTokens,
				estimationErrorTokens,
			}),
		);
	}
	const ok = errors.length === 0;
	return {
		...base,
		ok,
		valid: ok,
		estimated: true,
		checkpointId: checkpoint.checkpointId,
		baseCheckpointId: checkpoint.baseCheckpointId ?? null,
		replacedSpanTokens,
		checkpointTextTokens,
		checkpointTextChars: rendered.length,
		wrapperTokens,
		fixedOverheadTokens,
		duplicatedTailTokens,
		totalReplacementTokens,
		netGainTokens,
		minimumNetGainTokens,
		estimationErrorTokens,
		beforeProjectionTokens,
		afterProjectionTokens,
		projectionNetGainTokens,
		sourceCoverage: {
			span,
			ranges: checkpointRanges,
			ok: !errors.some((e) => e.code.startsWith("source-range") || e.code === "missing-source-ranges"),
		},
		anchorCheck: {
			ok: !errors.some(
				(e) =>
					e.code.startsWith("anchor-") ||
					e.code.includes("derived-anchor") ||
					e.code === "source-range-entry-not-in-branch",
			),
			branchIndexProvided: isPlainObject(branchIndex),
		},
		errors,
		warnings,
	};
}
