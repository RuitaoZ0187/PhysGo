// Full v2 review capability extensions (apply op `review`):
// verify / content / deep_review / peer / handoff.
// Advisory-only reports stored under phases/<phaseDir>/reviews/ (or
// records/reviews/ for project-level handoff). Never overwrites P0 REVIEW.json,
// never writes acceptance, never dispatches peers, never performs network I/O.
// Writes are confirmed, locked, backed up, atomic and read back.

import { isPortDisabled, type WebConnectorPort } from "../contracts/connectors.ts";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { existsSync, lstatSync, readFileSync } from "../files.ts";
import { findNode, findPhaseDirectory, validatePhaseId } from "../phase/index.ts";
import {
	isPlainRecord,
	optionalString,
	parseJsonContent,
	readManagedText,
	requireString,
	requireUserOrOwner,
	stringList,
	writeManagedTextFiles,
} from "../project-state/io.ts";
import { failFromError, okCommitted, okRead } from "../result.ts";
import { computeScientificContentHash, previewReview, REVIEW_VERDICTS } from "../review/index.ts";
import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";
import {
	canonicalJson,
	formatJson,
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	withProjectLock,
} from "../storage/index.ts";

export const REVIEW_EXT_ACTIONS = ["verify", "content", "deep_review", "peer", "handoff"] as const;

export type ReviewExtAction = (typeof REVIEW_EXT_ACTIONS)[number];

export const REVIEW_REPORT_SCHEMA_VERSION = "pg-review-report-1" as const;

export const REVIEW_REPORT_RULES = ["pass", "fail", "uncovered", "waived"] as const;

export type ReviewRuleVerdict = (typeof REVIEW_REPORT_RULES)[number];

export const REVIEW_CLASSIFICATIONS = ["machine", "semantic"] as const;

export type ReviewClassification = (typeof REVIEW_CLASSIFICATIONS)[number];

export const DEEP_REVIEW_MODES = ["survey", "single"] as const;

export const PEER_MODES = ["referee", "panel"] as const;

export const PEER_SEATS = {
	single: 1,
	three: 3,
	five: 5,
} as const;

export type PeerSeatPreset = keyof typeof PEER_SEATS;

export const PEER_SEAT_PRESETS = PEER_SEATS;

export const PEER_SEAT_PRESET_NAMES = ["single", "three", "five"] as const;

export interface OnlineVerificationEntry {
	readonly claimId: string | null;
	readonly status: "verified" | "uncovered";
	readonly found: boolean;
	readonly evidenceRefs: readonly string[];
	readonly retrievedAt: string;
	readonly reason?: string;
	readonly publicInputs?: {
		readonly query?: string;
		readonly identifiers?: readonly string[];
		readonly sources?: readonly string[];
	};
}

const MAX_TEXT = 20_000;

const MAX_SUMMARY = 4_000;

const MAX_ITEMS = 256;

const MAX_REF_LENGTH = 500;

const MAX_REPORT_BYTES = 512 * 1024;

const REPORT_HASH_EXCLUDED = new Set(["reportHash", "createdAt", "updatedAt"]);

export interface ReviewExtPreview {
	readonly action: ReviewExtAction;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings?: readonly string[];
	readonly data: Record<string, unknown>;
}

interface PlannedReview {
	readonly action: ReviewExtAction;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly previewData: Record<string, unknown>;
	readonly existingReport: Record<string, unknown> | null;
	readonly targetPath: string;
	readonly logicalReport: Record<string, unknown>;
	readonly perform: (clock: ClockPort) => WorkflowResult<unknown>;
}

type PlainRecord = Record<string, unknown>;

function normalizeAction(raw: unknown): ReviewExtAction {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "review.action is required");
	}
	if (raw === "deep-review") return "deep_review";
	if ((REVIEW_EXT_ACTIONS as readonly string[]).includes(raw)) return raw as ReviewExtAction;
	throw new WorkflowOperationError("INVALID_INPUT", `review.action must be one of ${REVIEW_EXT_ACTIONS.join("|")}`);
}

function isSafeRef(value: string): boolean {
	if (value.length === 0 || value.length > MAX_REF_LENGTH || value.includes("\u0000") || value.includes("\n")) {
		return false;
	}
	if (/^https?:\/\//.test(value)) return true;
	if (/^[0-9]+(?:\.[0-9]+)*:R[1-9][0-9]*$/.test(value)) return true;
	try {
		sanitizeRelativePath(value);
		return true;
	} catch {
		return false;
	}
}

function normalizeRefValue(value: unknown, label: string): string {
	if (typeof value === "string") {
		if (!isSafeRef(value)) {
			throw new WorkflowOperationError("PATH_DENIED", `unsafe ${label} reference: ${value.slice(0, 80)}`);
		}
		return value;
	}
	if (isPlainRecord(value)) {
		const candidate = value.locator ?? value.ref ?? value.path ?? value.href;
		if (typeof candidate === "string") {
			if (!isSafeRef(candidate)) {
				throw new WorkflowOperationError("PATH_DENIED", `unsafe ${label} reference`);
			}
			return candidate;
		}
	}
	throw new WorkflowOperationError("INVALID_INPUT", `${label} entries must be strings or {locator|ref|path}`);
}

function normalizeEvidenceList(value: unknown, label = "evidence"): string[] {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") return [normalizeRefValue(value, label)];
	if (!Array.isArray(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string or array`);
	}
	if (value.length > MAX_ITEMS) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${MAX_ITEMS} items`);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const ref = normalizeRefValue(item, label);
		if (!seen.has(ref)) {
			seen.add(ref);
			out.push(ref);
		}
	}
	return out;
}

const FINDING_UNKNOWN_MARKER = /^unknown(?:\s*[:—(-].*)?$/i;

function findingFieldExplanation(item: PlainRecord, field: string): string | undefined {
	for (const candidate of [
		item[`${field}Reason`],
		item[`${field}Note`],
		item[`${field}Explanation`],
		item[`${field}_reason`],
		item[`${field}_note`],
	]) {
		if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
	}
	for (const candidate of [item.explanation, item.note, item.notes]) {
		if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
	}
	if (item.unknown === true) {
		for (const candidate of [
			item.unknownReason,
			item.unknownExplanation,
			item.unknownNote,
			item.explanation,
			item.note,
		]) {
			if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
		}
	}
	return undefined;
}

function requireStrictFindingField(
	item: PlainRecord,
	field: "locator" | "claim" | "conditions",
	aliases: readonly string[],
	fieldNotes: PlainRecord,
): string {
	let raw: unknown;
	for (const alias of aliases) {
		if (item[alias] !== undefined) {
			raw = item[alias];
			break;
		}
	}
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `finding.${field} is required and must be a string`);
	}
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `finding.${field} contains NUL`);
	}
	if (raw.length > 2000) {
		throw new WorkflowOperationError("INVALID_INPUT", `finding.${field} exceeds 2000 chars`);
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		const explanation = findingFieldExplanation(item, field);
		if (explanation === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`finding.${field} is empty and not explicitly marked unknown with an explanation`,
			);
		}
		fieldNotes[field] = explanation;
		return raw;
	}
	if (FINDING_UNKNOWN_MARKER.test(trimmed)) return raw;
	return raw;
}

function normalizeFindingsExt(
	raw: unknown,
	defaultClassification: ReviewClassification,
	options: { readonly strict?: boolean } = {},
): PlainRecord[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "findings must be an array");
	}
	if (raw.length > MAX_ITEMS) {
		throw new WorkflowOperationError("INVALID_INPUT", `findings exceeds ${MAX_ITEMS} items`);
	}
	const strict = options.strict === true;
	const out: PlainRecord[] = [];
	for (const item of raw) {
		if (typeof item === "string") {
			if (strict) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"findings entries must be objects with locator, claim and conditions fields",
				);
			}
			const message = requireString(item, "finding.message", { max: 2000 });
			out.push({ message, classification: defaultClassification });
			continue;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "findings entries must be strings or objects");
		}
		const classificationRaw = item.classification ?? item.class ?? defaultClassification;
		if (
			typeof classificationRaw !== "string" ||
			!(REVIEW_CLASSIFICATIONS as readonly string[]).includes(classificationRaw)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`finding.classification must be one of ${REVIEW_CLASSIFICATIONS.join("|")}`,
			);
		}
		const classification = classificationRaw as ReviewClassification;
		if (!strict) {
			const message = requireString(
				item.message ?? item.summary ?? item.description ?? item.text,
				"finding.message",
				{
					max: 2000,
				},
			);
			const severity = optionalString(item.severity, "finding.severity", { max: 64 });
			const locator = optionalString(item.locator ?? item.where, "finding.locator", { max: 1000 });
			const evidenceRefs =
				item.evidenceRefs !== undefined || item.evidence !== undefined
					? normalizeEvidenceList(item.evidenceRefs ?? item.evidence, "finding.evidenceRefs")
					: undefined;
			out.push({
				message,
				classification,
				...(severity !== undefined ? { severity } : {}),
				...(locator !== undefined ? { locator } : {}),
				...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
			});
			continue;
		}
		const fieldNotes: PlainRecord = {};
		const locator = requireStrictFindingField(item, "locator", ["locator", "where"], fieldNotes);
		const claim = requireStrictFindingField(item, "claim", ["claim", "originalClaim"], fieldNotes);
		const conditions = requireStrictFindingField(item, "conditions", ["conditions"], fieldNotes);
		const message = requireString(
			item.message ?? item.summary ?? item.description ?? item.text ?? claim,
			"finding.message",
			{ max: 2000 },
		);
		const severity = optionalString(item.severity, "finding.severity", { max: 64 });
		let basis: string | undefined;
		let basisRefs: string[] = [];
		if (item.basis !== undefined && item.basis !== null) {
			if (typeof item.basis === "string") {
				basis = requireString(item.basis, "finding.basis", { max: 2000 });
			} else if (Array.isArray(item.basis)) {
				basisRefs = normalizeEvidenceList(item.basis, "finding.basis");
			} else if (isPlainRecord(item.basis)) {
				const nested = item.basis;
				const textCandidate = nested.text ?? nested.reason ?? nested.summary ?? nested.note;
				const refsCandidate = nested.refs ?? nested.evidenceRefs;
				if (typeof textCandidate === "string") {
					basis = requireString(textCandidate, "finding.basis", { max: 2000 });
				}
				if (refsCandidate !== undefined) {
					basisRefs = normalizeEvidenceList(refsCandidate, "finding.basis");
				}
				if (basis === undefined && basisRefs.length === 0) {
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						"finding.basis object must contain text/reason or refs",
					);
				}
			} else {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"finding.basis must be a string, object, or array of references",
				);
			}
		}
		let evidenceRefs: string[] =
			item.evidenceRefs !== undefined || item.evidence !== undefined
				? normalizeEvidenceList(item.evidenceRefs ?? item.evidence, "finding.evidenceRefs")
				: [];
		if (basisRefs.length > 0) evidenceRefs = mergeUnique(evidenceRefs, basisRefs);
		let uncovered: boolean | string | undefined;
		if (item.uncovered !== undefined && item.uncovered !== null) {
			if (item.uncovered === true) uncovered = true;
			else if (item.uncovered === false) uncovered = undefined;
			else if (typeof item.uncovered === "string") {
				uncovered = requireString(item.uncovered, "finding.uncovered", { max: 1000 });
			} else if (isPlainRecord(item.uncovered)) {
				const reasonCandidate = item.uncovered.reason ?? item.uncovered.note ?? item.uncovered.message;
				uncovered = requireString(reasonCandidate ?? "uncovered", "finding.uncovered", { max: 1000 });
			} else {
				throw new WorkflowOperationError("INVALID_INPUT", "finding.uncovered must be boolean, string, or object");
			}
		}
		if (basis === undefined && evidenceRefs.length === 0 && uncovered === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"finding requires basis, evidenceRefs, or an explicit uncovered marker",
			);
		}
		const counterEvidence = optionalString(item.counterEvidence, "finding.counterEvidence", { max: 2000 });
		const impact = optionalString(item.impact, "finding.impact", { max: 1000 });
		const minimalRevision = optionalString(item.minimalRevision, "finding.minimalRevision", { max: 1000 });
		out.push({
			message,
			classification,
			...(severity !== undefined ? { severity } : {}),
			locator,
			claim,
			conditions,
			...(basis !== undefined ? { basis } : {}),
			...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
			...(uncovered !== undefined ? { uncovered } : {}),
			...(counterEvidence !== undefined ? { counterEvidence } : {}),
			...(impact !== undefined ? { impact } : {}),
			...(minimalRevision !== undefined ? { minimalRevision } : {}),
			...(Object.keys(fieldNotes).length > 0 ? { fieldNotes } : {}),
		});
	}
	return out;
}

function normalizeUncoveredExt(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "uncovered must be an array");
	}
	if (raw.length > MAX_ITEMS) {
		throw new WorkflowOperationError("INVALID_INPUT", `uncovered exceeds ${MAX_ITEMS} items`);
	}
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item === "string") {
			out.push(requireString(item, "uncovered", { max: 1000 }));
			continue;
		}
		if (isPlainRecord(item)) {
			const topic = requireString(item.topic ?? item.criterion ?? item.item ?? item.message, "uncovered.topic", {
				max: 500,
			});
			const reason = optionalString(item.reason, "uncovered.reason", { max: 500 });
			out.push(reason ? `${topic}: ${reason}` : topic);
			continue;
		}
		throw new WorkflowOperationError("INVALID_INPUT", "uncovered entries must be strings or objects");
	}
	return out;
}

function mergeUnique<T>(existing: readonly T[], added: readonly T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of [...existing, ...added]) {
		const key = canonicalJson(item);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}

function normalizeVerdict(raw: unknown, fallback: string): string {
	if (raw === undefined || raw === null) return fallback;
	if (
		typeof raw !== "string" ||
		raw === "acceptance" ||
		raw === "accepted" ||
		!(REVIEW_VERDICTS as readonly string[]).includes(raw)
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`verdict must be one of ${REVIEW_VERDICTS.join("|")} and never acceptance`,
		);
	}
	return raw;
}

function computeReportHash(report: PlainRecord): string {
	const unsigned: PlainRecord = {};
	for (const [key, value] of Object.entries(report)) {
		if (key === "reportHash") continue;
		unsigned[key] = value;
	}
	return `sha256:${sha256Hex(canonicalJson(unsigned))}`;
}

function logicalPart(report: PlainRecord): PlainRecord {
	const out: PlainRecord = {};
	for (const [key, value] of Object.entries(report)) {
		if (REPORT_HASH_EXCLUDED.has(key)) continue;
		out[key] = value;
	}
	return out;
}

function reportPathFor(
	_paths: StoragePaths,
	action: ReviewExtAction,
	_payload: PlainRecord,
	mode: string | undefined,
	phaseDirRelative: string | null,
): string {
	if (phaseDirRelative === null) {
		if (action !== "handoff") {
			throw new WorkflowOperationError("INVALID_INPUT", `review action ${action} requires phaseId`);
		}
		return "records/reviews/handoff.json";
	}
	if (action === "verify") return `${phaseDirRelative}/reviews/verify.json`;
	if (action === "content") return `${phaseDirRelative}/reviews/content.json`;
	if (action === "deep_review") return `${phaseDirRelative}/reviews/deep-review-${mode}.json`;
	if (action === "peer") return `${phaseDirRelative}/reviews/peer-${mode}.json`;
	return `${phaseDirRelative}/reviews/handoff.json`;
}

function readExistingReport(
	paths: StoragePaths,
	relativePath: string,
): { readonly exists: boolean; readonly raw: string | null; readonly report: PlainRecord | null } {
	const read = readManagedText(paths, relativePath);
	if (!read.exists || read.content === null) return { exists: false, raw: null, report: null };
	if (read.content.length > MAX_REPORT_BYTES) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} exceeds report size limit`);
	}
	const parsed = parseJsonContent<unknown>(read.content, relativePath, "STATE_CORRUPT");
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} must contain a JSON object`);
	}
	if (parsed.schemaVersion !== REVIEW_REPORT_SCHEMA_VERSION) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${relativePath} schemaVersion must be "${REVIEW_REPORT_SCHEMA_VERSION}"`,
		);
	}
	if (parsed.advisory !== true || parsed.acceptance !== false) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} must be advisory:true and acceptance:false`);
	}
	if (typeof parsed.reportHash === "string") {
		const expected = computeReportHash(parsed);
		if (expected !== parsed.reportHash) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} reportHash mismatch (tampered report)`);
		}
	} else {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} is missing reportHash`);
	}
	return { exists: true, raw: read.content, report: parsed };
}

function existingStale(
	existing: PlainRecord | null,
	baseStateHash: string,
	contentHash: string,
): { readonly stale: boolean; readonly reasons: readonly string[] } {
	if (existing === null) return { stale: false, reasons: [] };
	const reasons: string[] = [];
	if (existing.reviewedStateHash !== baseStateHash) {
		reasons.push("reviewedStateHash differs from current state hash");
	}
	if (existing.contentHash !== contentHash) {
		reasons.push("contentHash differs from current scientific content");
	}
	return { stale: reasons.length > 0, reasons };
}

function latestReviewBinding(paths: StoragePaths, phaseId: string | undefined): Record<string, unknown> | null {
	if (phaseId === undefined) return null;
	const preview = previewReview({ projectRoot: paths.projectRoot, phaseId });
	if (!preview.ok) {
		return { exists: false, path: null, valid: false, error: preview.error.message };
	}
	const report = preview.data;
	return {
		exists: report.latestReview.exists,
		path: report.latestReview.path,
		stale: report.latestReview.stale,
		staleReasons: report.latestReview.staleReasons,
		stateHashMatches: report.latestReview.stateHashMatches,
		validationErrors: report.latestReview.validationErrors,
		record: report.latestReviewRecord,
	};
}

function summarizeContentText(payload: PlainRecord): string | undefined {
	const raw = payload.summary ?? payload.report ?? payload.content ?? payload.notes ?? payload.text;
	if (typeof raw !== "string") return undefined;
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (collapsed.length === 0) return undefined;
	return collapsed.length <= MAX_SUMMARY ? collapsed : `${collapsed.slice(0, MAX_SUMMARY - 1)}…`;
}

function rawContentText(payload: PlainRecord): string | undefined {
	const raw = payload.report ?? payload.content;
	if (typeof raw !== "string") return undefined;
	if (raw.length > MAX_TEXT) {
		throw new WorkflowOperationError("INVALID_INPUT", `report/content exceeds ${MAX_TEXT} chars`);
	}
	if (raw.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", "report/content contains NUL");
	return raw;
}

function normalizeScope(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return [requireString(value, "scope", { max: 300 })];
	return stringList(value, "scope", { maxItems: 64, maxLength: 300 });
}

const PROVENANCE_KEYS = ["reviewerDispatchId", "reviewMode", "independenceClaimed", "sameSource"] as const;
function normalizeProvenance(payload: PlainRecord): PlainRecord | undefined {
	const source = payload.provenance;
	const out: PlainRecord = {};
	if (source !== undefined && source !== null) {
		if (!isPlainRecord(source)) throw new WorkflowOperationError("INVALID_INPUT", "provenance must be an object");
		for (const key of Object.keys(source)) {
			if (!(PROVENANCE_KEYS as readonly string[]).includes(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `provenance only allows ${PROVENANCE_KEYS.join("|")}`);
			}
		}
		Object.assign(out, source);
	}
	for (const key of PROVENANCE_KEYS) {
		if (payload[key] !== undefined) {
			if (out[key] !== undefined && out[key] !== payload[key]) {
				throw new WorkflowOperationError("INVALID_INPUT", `conflicting provenance.${key}`);
			}
			out[key] = payload[key];
		}
	}
	if (Object.keys(out).length === 0) return undefined;
	const normalized: PlainRecord = {};
	for (const key of ["reviewerDispatchId", "reviewMode"] as const) {
		if (out[key] !== undefined) {
			const text = requireString(out[key], `provenance.${key}`, {
				max: key === "reviewerDispatchId" ? 200 : 64,
			});
			if (/[\u0000-\u001f\u007f]/.test(text) || text.trim() !== text) {
				throw new WorkflowOperationError("INVALID_INPUT", `provenance.${key} must be a single-line token`);
			}
			normalized[key] = text;
		}
	}
	for (const key of ["independenceClaimed", "sameSource"] as const) {
		if (out[key] !== undefined) {
			if (typeof out[key] !== "boolean") {
				throw new WorkflowOperationError("INVALID_INPUT", `provenance.${key} must be boolean`);
			}
			normalized[key] = out[key];
		}
	}
	if (normalized.independenceClaimed === true && normalized.sameSource === true) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"provenance cannot claim independenceClaimed=true while sameSource=true",
		);
	}
	return normalized;
}

function provenanceWarning(provenance: PlainRecord | undefined): string | undefined {
	if (provenance === undefined) return undefined;
	return "provenance not verified: reviewer dispatch ledger binding is unavailable; independenceClaimed/sameSource are advisory claims only";
}

interface EvidenceVerificationCheck {
	readonly ref: string;
	readonly verified: boolean;
	readonly kind: string;
	readonly exists?: boolean;
	readonly path?: string;
	readonly sha256?: string;
	readonly bytes?: number;
	readonly reason?: string;
}

function verifyReviewEvidenceRef(
	paths: StoragePaths,
	phaseDirRelative: string | null,
	ref: string,
): EvidenceVerificationCheck {
	if (/^https?:\/\//i.test(ref) || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(ref)) {
		return {
			ref,
			verified: false,
			kind: "url",
			exists: false,
			reason: "external reference is not fetched or verified",
		};
	}
	if (/^\d+(?:\.\d+)*:R\d+$/.test(ref)) {
		return { ref, verified: false, kind: "record", exists: false, reason: "result reference is not file-verified" };
	}
	const clean = ref.replace(/^PhysGo\//, "");
	const candidates = [clean];
	if (phaseDirRelative && !clean.startsWith("phases/")) {
		candidates.push(`${phaseDirRelative}/${clean}`);
		if (!clean.startsWith("work/")) candidates.push(`${phaseDirRelative}/work/${clean}`);
	}
	let lastReason = "evidence path not found";
	for (const relative of [...new Set(candidates)]) {
		let resolved: ReturnType<typeof resolvePathInsideRoot>;
		try {
			resolved = resolvePathInsideRoot(paths.projectRoot, relative, { allowMissing: true });
		} catch (error) {
			lastReason = error instanceof Error ? error.message : String(error);
			continue;
		}
		if (!existsSync(resolved.absolutePath)) continue;
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(resolved.absolutePath);
		} catch {
			lastReason = "evidence path is unreadable";
			continue;
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return { ref, verified: false, kind: "path", exists: true, reason: "evidence is not a regular file" };
		}
		if (stat.size > 8 * 1024 * 1024) {
			return { ref, verified: false, kind: "file", exists: true, reason: "evidence file exceeds read limit" };
		}
		const bytes = readFileSync(resolved.absolutePath);
		return {
			ref,
			verified: true,
			kind: "file",
			exists: true,
			path: resolved.relativePath,
			sha256: `sha256:${sha256Hex(bytes)}`,
			bytes: bytes.length,
		};
	}
	return { ref, verified: false, kind: "path", exists: false, reason: lastReason };
}

function attachEvidenceChecks(
	paths: StoragePaths,
	phaseDirRelative: string | null,
	criteria: readonly PlainRecord[],
): { criteria: PlainRecord[]; checks: EvidenceVerificationCheck[] } {
	const all: EvidenceVerificationCheck[] = [];
	const verified = criteria.map((item) => {
		const evidence = Array.isArray(item.evidence) ? (item.evidence as string[]) : [];
		const checks = evidence.map((ref) => verifyReviewEvidenceRef(paths, phaseDirRelative, ref));
		all.push(...checks);
		return {
			...item,
			evidenceChecks: checks,
			evidenceVerified: checks.length > 0 && checks.every((check) => check.verified),
		};
	});
	return { criteria: verified, checks: all };
}

function criteriaCounts(criteria: readonly PlainRecord[]) {
	const counts = { pass: 0, fail: 0, uncovered: 0, waived: 0 };
	for (const item of criteria) {
		const verdict = item.verdict as ReviewRuleVerdict;
		if (verdict in counts) counts[verdict] += 1;
	}
	let derivedVerdict = "pass";
	if (counts.fail > 0) derivedVerdict = "fail";
	else if (counts.uncovered > 0) derivedVerdict = "inconclusive";
	else if (counts.waived > 0) derivedVerdict = "pass_with_conditions";
	return { counts, derivedVerdict };
}

function normalizeCriteria(raw: unknown, globalEvidence: readonly string[]): PlainRecord[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "verify requires a non-empty criteria array");
	}
	if (raw.length > MAX_ITEMS) {
		throw new WorkflowOperationError("INVALID_INPUT", `criteria exceeds ${MAX_ITEMS} items`);
	}
	const explicitIds = new Set<string>();
	let hasExplicit = false;
	let hasImplicit = false;
	raw.forEach((item, index) => {
		if (typeof item === "string") {
			hasImplicit = true;
			return;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", `criteria[${index}] must be a string or object`);
		}
		const rawId = item.criterion_id ?? item.criterionId ?? item.id;
		if (rawId === undefined || rawId === null) {
			hasImplicit = true;
			return;
		}
		hasExplicit = true;
		if (typeof rawId !== "string" || !/^C\d+$/.test(rawId)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`criteria[${index}].criterion_id must match ^C\\d+$ (got ${String(rawId).slice(0, 40)})`,
			);
		}
		if (explicitIds.has(rawId)) {
			throw new WorkflowOperationError("INVALID_INPUT", `duplicate criterion_id: ${rawId}`);
		}
		explicitIds.add(rawId);
	});
	if (hasExplicit && hasImplicit) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"cannot mix explicit criterion_id entries with implicit criteria; provide ids for all entries or none",
		);
	}
	const criteria: PlainRecord[] = [];
	let auto = 0;
	raw.forEach((item, index) => {
		let criterion: string;
		let explicitVerdict: unknown;
		let evidence: string[] = [];
		let note: string | undefined;
		let waivedFlag = false;
		let providedId: string | undefined;
		let priorDerived = false;
		if (typeof item === "string") {
			criterion = requireString(item, `criteria[${index}]`, { max: 1000 });
		} else if (isPlainRecord(item)) {
			criterion = requireString(
				item.criterion ?? item.text ?? item.description ?? item.name ?? item.summary,
				`criteria[${index}]`,
				{ max: 1000 },
			);
			priorDerived = item.verdictSource === "derived";
			const rawId = item.criterion_id ?? item.criterionId ?? item.id;
			if (rawId !== undefined && rawId !== null) providedId = rawId as string;
			explicitVerdict = priorDerived ? undefined : (item.verdict ?? item.status);
			evidence = normalizeEvidenceList(
				item.evidence ?? item.evidenceRefs ?? item.locator,
				`criteria[${index}].evidence`,
			);
			note = optionalString(item.note ?? item.reason, `criteria[${index}].note`, { max: 1000 });
			waivedFlag = priorDerived ? false : item.waived === true;
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", `criteria[${index}] must be a string or object`);
		}
		const id = providedId ?? `C${++auto}`;
		let verdict: ReviewRuleVerdict;
		if (explicitVerdict !== undefined) {
			if (
				typeof explicitVerdict !== "string" ||
				!(REVIEW_REPORT_RULES as readonly string[]).includes(explicitVerdict)
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`criteria[${index}].verdict must be one of ${REVIEW_REPORT_RULES.join("|")}`,
				);
			}
			verdict = explicitVerdict as ReviewRuleVerdict;
		} else if (waivedFlag) {
			verdict = "waived";
		} else {
			// Tentative; resolved after evidence verification (never default to pass blindly).
			verdict = "uncovered";
		}
		const verdictSource = explicitVerdict !== undefined || waivedFlag ? "explicit" : "derived";
		criteria.push({
			id,
			criterion,
			verdict,
			verdictSource,
			evidence: evidence.length > 0 ? evidence : globalEvidence,
			...(note !== undefined ? { note } : {}),
		});
	});
	return criteria;
}

function normalizePlanCriteria(value: unknown): string[] {
	const planned = stringList(value, "planCriteria", { maxItems: MAX_ITEMS, maxLength: 120 });
	const seen = new Set<string>();
	for (const id of planned) {
		if (!/^C\d+$/.test(id)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`planCriteria entries must match ^C\\d+$ (got ${id.slice(0, 40)})`,
			);
		}
		if (seen.has(id)) {
			throw new WorkflowOperationError("INVALID_INPUT", `duplicate planCriteria id: ${id}`);
		}
		seen.add(id);
	}
	return planned;
}

// ---------------------------------------------------------------------------
// Optional online verification for peer/deep-review findings (public data only)
// ---------------------------------------------------------------------------

const MAX_ONLINE_CHECKS = 32;

const MAX_ONLINE_REFERENCES = 16;

const MAX_ONLINE_QUERY_LENGTH = 200;

const MAX_ONLINE_FETCH_CONTENT = 1_000_000;

const CREDENTIAL_ONLINE_PATTERN =
	/(?:authorization|bearer|basic|cookie|set-cookie|password|passwd|passcode|secret|token|credential|credentials|oauth|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|auth[_-]?token|sk-[a-z0-9_-]{3,}|ghp_[a-z0-9]{6,}|github_pat_[a-z0-9_]{6,}|akia[a-z0-9]{6,})/i;

const CREDENTIAL_ASSIGN_ONLINE_PATTERN =
	/(?:^|[\s?&;:,=/'"`(])(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|cookie|session|api[_-]?key|apikey|key)\s*[:=])/i;

const USERINFO_URL_ONLINE_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;

const USERINFO_BARE_ONLINE_PATTERN = /[^\s@/:]+:[^\s@/]+@[A-Za-z0-9.-]+/;

const LOCAL_PATH_ONLINE_PATTERN =
	/(?:\/(?:home|Users|tmp|var|etc|mnt|opt|private|root|workspace|data|srv)\/|~[\\/]|[A-Za-z]:[\\/]|file:\/\/|(?:^|[\s?&;:,=/'"`(])(?:project|PhysGo|state|phases|records|references|work)\/|\.(?:tex|bib|aux|log|csv|json|npz|npy|py|ipynb|md|txt|docx?|xlsx?)\b)/i;

const URL_LOCAL_PATH_ONLINE_PATTERN =
	/(?:\/(?:home|Users|tmp|var|etc|mnt|opt|private|root|workspace|data|srv)\/|~[\\/]|file:\/\/|(?:^|[\s?&;:,=/'"`(])(?:project|PhysGo|state|phases|records|references|work)\/|\.(?:tex|bib|aux|log|csv|json|npz|npy|py|ipynb|md|txt|docx?|xlsx?)\b)/i;

const MANUSCRIPT_QUERY_INDICATOR_PATTERN =
	/\b(?:we|our|i|this|these|those|show|shows|shown|figure|fig|table|equation|eq|section|paper|manuscript|draft|unpublished|results?|conclusion|discussion|abstract|methodology|hereby|here|while|however|therefore)\b/i;

const PUBLIC_QUERY_CHARS_AND_LENGTH = /^[\p{L}\p{N}\s'-]+$/u;

interface NormalizedOnlineCheck {
	readonly claimId?: string;
	readonly query?: string;
	readonly identifiers: readonly string[];
	readonly sources: readonly string[];
}

interface OnlineCollection {
	readonly requested: boolean;
	readonly entries: readonly OnlineVerificationEntry[];
	readonly uncovered: readonly string[];
	readonly labels: readonly string[];
}

interface PublicReferenceLookup {
	readonly kind: "doi" | "arxiv" | "url";
	readonly value: string;
	readonly method: "verify" | "fetch";
}

function normalizeOnlineReferences(raw: unknown, label: string): string[] {
	if (raw === undefined || raw === null) return [];
	if (typeof raw === "string") return [requireString(raw, label, { max: 2000 })];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string or array`);
	}
	if (raw.length > MAX_ONLINE_REFERENCES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${MAX_ONLINE_REFERENCES} items`);
	}
	return raw.map((item, index) => requireString(item, `${label}[${index}]`, { max: 2000 }));
}

function normalizeOnlineSources(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [];
	const items = Array.isArray(raw) ? raw : [raw];
	if (items.length > MAX_ONLINE_REFERENCES) {
		throw new WorkflowOperationError("INVALID_INPUT", `onlineChecks.sources exceeds ${MAX_ONLINE_REFERENCES} items`);
	}
	const out: string[] = [];
	for (const [index, item] of items.entries()) {
		if (typeof item === "string") {
			out.push(requireString(item, `onlineChecks.sources[${index}]`, { max: 2000 }));
			continue;
		}
		if (isPlainRecord(item)) {
			const candidate = item.url ?? item.href ?? item.identifier ?? item.doi ?? item.arxiv;
			out.push(requireString(candidate, `onlineChecks.sources[${index}]`, { max: 2000 }));
			continue;
		}
		throw new WorkflowOperationError("INVALID_INPUT", "onlineChecks.sources entries must be strings or public refs");
	}
	return out;
}

function normalizeOnlineChecks(payload: PlainRecord): NormalizedOnlineCheck[] {
	const raw = payload.onlineChecks;
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "onlineChecks must be an array");
	}
	if (raw.length > MAX_ONLINE_CHECKS) {
		throw new WorkflowOperationError("INVALID_INPUT", `onlineChecks exceeds ${MAX_ONLINE_CHECKS} items`);
	}
	const out: NormalizedOnlineCheck[] = [];
	for (const [index, item] of raw.entries()) {
		if (typeof item === "string") {
			if (item.trim().length === 0) {
				throw new WorkflowOperationError("INVALID_INPUT", "onlineChecks entries must not be empty");
			}
			out.push({
				query: requireString(item, `onlineChecks[${index}]`, { max: 4000 }),
				identifiers: [],
				sources: [],
			});
			continue;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "onlineChecks entries must be objects or strings");
		}
		const claimId = optionalString(item.claimId ?? item.id, `onlineChecks[${index}].claimId`, { max: 128 });
		if (
			claimId !== undefined &&
			(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(claimId) || hasUnsafeOnlineMaterial(claimId, false))
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`onlineChecks[${index}].claimId must be a safe public identifier`,
			);
		}
		const query = optionalString(item.query, `onlineChecks[${index}].query`, { max: 4000 });
		const identifiers = normalizeOnlineReferences(item.identifiers, `onlineChecks[${index}].identifiers`);
		const sources = normalizeOnlineSources(item.sources);
		if (query === undefined && identifiers.length === 0 && sources.length === 0) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`onlineChecks[${index}] requires query, identifiers, or sources`,
			);
		}
		out.push({
			...(claimId !== undefined ? { claimId } : {}),
			...(query !== undefined ? { query } : {}),
			identifiers,
			sources,
		});
	}
	return out;
}

function decodeScreenedOnlineText(value: string): string | null {
	let current = value;
	for (let index = 0; index < 3; index += 1) {
		let next: string;
		try {
			next = decodeURIComponent(current);
		} catch {
			return null;
		}
		if (next === current) break;
		current = next;
	}
	if (/%[0-9a-fA-F]{2}/.test(current)) return null;
	return current;
}

function hasUnsafeOnlineMaterial(raw: string, urlLike: boolean): boolean {
	const decoded = decodeScreenedOnlineText(raw);
	if (decoded === null) return true;
	if (/[\u0000-\u001f\u007f]/.test(decoded)) return true;
	if (decoded.includes("\\")) return true;
	if (CREDENTIAL_ONLINE_PATTERN.test(decoded) || CREDENTIAL_ASSIGN_ONLINE_PATTERN.test(decoded)) return true;
	if (USERINFO_URL_ONLINE_PATTERN.test(decoded) || USERINFO_BARE_ONLINE_PATTERN.test(decoded)) return true;
	const localPattern = urlLike ? URL_LOCAL_PATH_ONLINE_PATTERN : LOCAL_PATH_ONLINE_PATTERN;
	if (localPattern.test(decoded)) return true;
	if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(decoded)) return true;
	return false;
}

export function isSafePublicQuery(raw: string): boolean {
	const decoded = decodeScreenedOnlineText(raw);
	if (decoded === null) return false;
	const query = decoded.trim();
	if (query.length === 0 || query.length > MAX_ONLINE_QUERY_LENGTH) return false;
	if (/[\u0000-\u001f\u007f]/.test(query)) return false;
	if (
		query.includes("/") ||
		query.includes("\\") ||
		query.includes("~") ||
		query.includes("@") ||
		query.includes("=")
	) {
		return false;
	}
	if (!PUBLIC_QUERY_CHARS_AND_LENGTH.test(query)) return false;
	if (query.split(/\s+/).length > 10) return false;
	if (MANUSCRIPT_QUERY_INDICATOR_PATTERN.test(query)) return false;
	if (hasUnsafeOnlineMaterial(raw, false)) return false;
	return true;
}

function isPrivateHost(host: string): boolean {
	const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		normalized.length === 0 ||
		normalized === "localhost" ||
		normalized === "0.0.0.0" ||
		normalized === "::1" ||
		normalized.endsWith(".local")
	) {
		return true;
	}
	if (/^127\./.test(normalized) || /^10\./.test(normalized) || /^192\.168\./.test(normalized)) return true;
	if (/^169\.254\./.test(normalized)) return true;
	if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(normalized)) return true;
	return false;
}

function classifyPublicReference(raw: string, mode: "identifier" | "source"): PublicReferenceLookup | null {
	const value = raw.trim();
	if (value.length === 0 || value.length > MAX_REF_LENGTH) return null;
	const decoded = decodeScreenedOnlineText(value);
	if (decoded === null) return null;
	if (/[\u0000-\u001f\u007f\s]/.test(value) || /[\u0000-\u001f\u007f\s]/.test(decoded)) return null;
	if (value.includes("\\") || decoded.includes("\\")) return null;
	if (
		value.startsWith("~") ||
		value.startsWith("/") ||
		decoded.startsWith("~") ||
		decoded.startsWith("/") ||
		/^[A-Za-z]:/.test(value) ||
		/^file:/i.test(value) ||
		/^data:/i.test(value)
	) {
		return null;
	}
	if (/^https?:\/\//i.test(value)) {
		if (hasUnsafeOnlineMaterial(value, true)) return null;
		let parsed: URL;
		try {
			parsed = new URL(value);
		} catch {
			return null;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username.length > 0 || parsed.password.length > 0) return null;
		if (USERINFO_URL_ONLINE_PATTERN.test(decoded)) return null;
		if (isPrivateHost(parsed.hostname)) return null;
		for (const component of [parsed.pathname, parsed.search, parsed.hash]) {
			if (component.length > 0 && hasUnsafeOnlineMaterial(component, true)) return null;
		}
		if (/[?&=]/.test(parsed.pathname) || /[#]/.test(parsed.pathname)) return null;
		return { kind: "url", value, method: mode === "source" ? "fetch" : "verify" };
	}
	if (/^10\.\d{4,9}\/[A-Za-z0-9._;()/:-]+$/.test(value)) {
		if (hasUnsafeOnlineMaterial(value, true) || /[?#&=]/.test(decoded)) return null;
		return { kind: "doi", value, method: "verify" };
	}
	if (/^(?:arXiv:)?(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i.test(value)) {
		if (hasUnsafeOnlineMaterial(value, true) || /[?#&=]/.test(decoded)) return null;
		return { kind: "arxiv", value, method: "verify" };
	}
	return null;
}

function isSafePublicEvidenceRef(ref: string): boolean {
	return classifyPublicReference(ref, "identifier") !== null;
}

function urlsNormalizedEqual(left: string, right: string): boolean {
	try {
		const a = new URL(left);
		const b = new URL(right);
		return a.href === b.href;
	} catch {
		return false;
	}
}

function portFailureReason(result: unknown, label: string): string | undefined {
	if (!isPlainRecord(result) || typeof result.ok !== "boolean") return `${label} returned an invalid result`;
	if (result.ok === false) {
		const code =
			isPlainRecord(result.error) && typeof result.error.code === "string" ? result.error.code : "IO_FAILED";
		return `${label} failed (${code})`;
	}
	return undefined;
}

function publicInputsOf(
	query: string | undefined,
	identifiers: readonly PublicReferenceLookup[],
	sources: readonly PublicReferenceLookup[],
): OnlineVerificationEntry["publicInputs"] | undefined {
	const out: {
		query?: string;
		identifiers?: string[];
		sources?: string[];
	} = {};
	if (query !== undefined) out.query = query;
	if (identifiers.length > 0) out.identifiers = identifiers.map((item) => item.value);
	if (sources.length > 0) out.sources = sources.map((item) => item.value);
	return Object.keys(out).length > 0 ? out : undefined;
}

async function runOnlineChecks(
	web: WebConnectorPort | undefined,
	checks: readonly NormalizedOnlineCheck[],
	clock: ClockPort,
): Promise<OnlineCollection> {
	const entries: OnlineVerificationEntry[] = [];
	const uncovered: string[] = [];
	const labels = checks.map((check, index) => check.claimId ?? `online-check-${index + 1}`);
	const available = !isPortDisabled(web);
	for (const [index, check] of checks.entries()) {
		const label = labels[index]!;
		const now = clock.now();
		const decodedQuery = check.query !== undefined ? decodeScreenedOnlineText(check.query) : null;
		const safeQueryRaw =
			decodedQuery !== null && check.query !== undefined && isSafePublicQuery(check.query)
				? decodedQuery.trim()
				: undefined;
		const queryRejected = check.query !== undefined && safeQueryRaw === undefined;
		const identifierLookups: PublicReferenceLookup[] = [];
		const sourceLookups: PublicReferenceLookup[] = [];
		let unsafeRefs = false;
		for (const identifier of check.identifiers) {
			const lookup = classifyPublicReference(identifier, "identifier");
			if (lookup) identifierLookups.push(lookup);
			else unsafeRefs = true;
		}
		for (const source of check.sources) {
			const lookup = classifyPublicReference(source, "source");
			if (lookup) sourceLookups.push(lookup);
			else unsafeRefs = true;
		}
		if (!available) {
			const reason = web ? "web connector disabled" : "web connector unavailable/offline";
			const entry: OnlineVerificationEntry = {
				claimId: check.claimId ?? null,
				status: "uncovered",
				found: false,
				evidenceRefs: [],
				retrievedAt: now,
				reason,
			};
			entries.push(entry);
			uncovered.push(`${label}: online verification uncovered (${reason})`);
			continue;
		}
		if (queryRejected || unsafeRefs) {
			const reason = "unsafe or local-only input withheld; not sent";
			const entry: OnlineVerificationEntry = {
				claimId: check.claimId ?? null,
				status: "uncovered",
				found: false,
				evidenceRefs: [],
				retrievedAt: now,
				reason,
			};
			entries.push(entry);
			uncovered.push(`${label}: online verification uncovered (${reason})`);
			continue;
		}
		const hasPublicInputs = safeQueryRaw !== undefined || identifierLookups.length > 0 || sourceLookups.length > 0;
		if (!hasPublicInputs) {
			const reason = "no public identifier/URL to check";
			const entry: OnlineVerificationEntry = {
				claimId: check.claimId ?? null,
				status: "uncovered",
				found: false,
				evidenceRefs: [],
				retrievedAt: now,
				reason,
			};
			entries.push(entry);
			uncovered.push(`${label}: online verification uncovered (${reason})`);
			continue;
		}
		let allVerified = true;
		let foundAny = false;
		let retrievedAt = now;
		const evidenceRefs: string[] = [];
		const reasons: string[] = [];
		if (safeQueryRaw !== undefined) {
			try {
				const result = await web!.search({ query: safeQueryRaw });
				const failure = portFailureReason(result, "web search");
				if (failure !== undefined) {
					allVerified = false;
					reasons.push(failure);
				} else if (isPlainRecord(result) && result.ok === true && isPlainRecord(result.data)) {
					const hits = Array.isArray(result.data.hits) ? result.data.hits : [];
					if (hits.length > 0) {
						if (typeof result.data.fetchedAt === "string" && result.data.fetchedAt.length > 0) {
							retrievedAt = result.data.fetchedAt;
						}
						const safeRefs: string[] = [];
						for (const hit of hits.slice(0, 5)) {
							if (!isPlainRecord(hit)) continue;
							const ref =
								typeof hit.url === "string" && hit.url.length > 0
									? hit.url
									: typeof hit.doi === "string" && hit.doi.length > 0
										? `https://doi.org/${hit.doi}`
										: typeof hit.arxiv === "string" && hit.arxiv.length > 0
											? `arXiv:${hit.arxiv}`
											: undefined;
							if (ref !== undefined && isSafePublicEvidenceRef(ref)) safeRefs.push(ref);
						}
						if (safeRefs.length > 0) {
							foundAny = true;
							evidenceRefs.push(...safeRefs);
						} else {
							allVerified = false;
							reasons.push("no public evidence refs returned");
						}
					} else {
						allVerified = false;
						reasons.push("no public search hits");
					}
				}
			} catch {
				allVerified = false;
				reasons.push("web search failed");
			}
		}
		const runLookup = async (lookup: PublicReferenceLookup): Promise<void> => {
			try {
				if (lookup.method === "fetch") {
					const result = await web!.fetchUrl({ url: lookup.value });
					const failure = portFailureReason(result, "web fetch");
					if (failure !== undefined) {
						allVerified = false;
						reasons.push(failure);
					} else if (isPlainRecord(result) && result.ok === true && isPlainRecord(result.data)) {
						const data = result.data;
						const content = data.content;
						if (
							typeof content !== "string" ||
							content.trim().length === 0 ||
							content.length > MAX_ONLINE_FETCH_CONTENT
						) {
							allVerified = false;
							reasons.push("web fetch returned missing/invalid content");
						} else if (
							data.url !== undefined &&
							(typeof data.url !== "string" || !urlsNormalizedEqual(data.url, lookup.value))
						) {
							allVerified = false;
							reasons.push("web fetch returned mismatched url");
						} else {
							foundAny = true;
							if (typeof data.fetchedAt === "string" && data.fetchedAt.length > 0) {
								retrievedAt = data.fetchedAt;
							}
							evidenceRefs.push(lookup.value);
						}
					} else if (isPlainRecord(result) && result.ok === true) {
						allVerified = false;
						reasons.push("web fetch returned invalid result");
					}
				} else {
					const result = await web!.verifyIdentifier({ identifier: lookup.value, kind: lookup.kind });
					const failure = portFailureReason(result, "web verification");
					if (failure !== undefined) {
						allVerified = false;
						reasons.push(failure);
					} else if (
						isPlainRecord(result) &&
						result.ok === true &&
						isPlainRecord(result.data) &&
						result.data.found === true
					) {
						foundAny = true;
						if (typeof result.data.fetchedAt === "string" && result.data.fetchedAt.length > 0) {
							retrievedAt = result.data.fetchedAt;
						}
						evidenceRefs.push(lookup.value);
					} else if (isPlainRecord(result) && result.ok === true) {
						allVerified = false;
						reasons.push("identifier not found");
					}
				}
			} catch {
				allVerified = false;
				reasons.push("web connector failed");
			}
		};
		for (const lookup of identifierLookups) await runLookup(lookup);
		for (const lookup of sourceLookups) await runLookup(lookup);
		const dedupedRefs = [...new Set(evidenceRefs)];
		const status: OnlineVerificationEntry["status"] =
			allVerified && foundAny && dedupedRefs.length > 0 ? "verified" : "uncovered";
		const publicInputs = publicInputsOf(safeQueryRaw, identifierLookups, sourceLookups);
		if (status === "verified") {
			entries.push({
				claimId: check.claimId ?? null,
				status,
				found: true,
				evidenceRefs: dedupedRefs,
				retrievedAt,
				...(publicInputs ? { publicInputs } : {}),
			});
		} else {
			const reason = reasons.length > 0 ? reasons.join("; ") : "online verification uncovered";
			entries.push({
				claimId: check.claimId ?? null,
				status,
				found: foundAny,
				evidenceRefs: dedupedRefs,
				retrievedAt,
				reason,
				...(publicInputs ? { publicInputs } : {}),
			});
			uncovered.push(`${label}: online verification uncovered (${reason})`);
		}
	}
	return { requested: checks.length > 0, entries, uncovered, labels };
}

function unavailableOnlineCollection(
	checks: readonly NormalizedOnlineCheck[],
	clock: ClockPort,
	web: WebConnectorPort | undefined,
): OnlineCollection {
	const entries: OnlineVerificationEntry[] = [];
	const uncovered: string[] = [];
	const labels = checks.map((check, index) => check.claimId ?? `online-check-${index + 1}`);
	const reason = web ? "web connector disabled" : "web connector unavailable/offline";
	for (const [index, check] of checks.entries()) {
		const label = labels[index]!;
		entries.push({
			claimId: check.claimId ?? null,
			status: "uncovered",
			found: false,
			evidenceRefs: [],
			retrievedAt: clock.now(),
			reason,
		});
		uncovered.push(`${label}: online verification uncovered (${reason})`);
	}
	return { requested: checks.length > 0, entries, uncovered, labels };
}

function stripOnlineVolatile(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripOnlineVolatile);
	if (isPlainRecord(value)) {
		const out: PlainRecord = {};
		for (const [key, child] of Object.entries(value)) {
			if (key === "retrievedAt") continue;
			out[key] = stripOnlineVolatile(child);
		}
		return out;
	}
	return value;
}

function isOnlineDerivedUncovered(item: unknown): boolean {
	return typeof item === "string" && /online verification uncovered/i.test(item);
}

/**
 * Normalize online results out of the confirmation digest so a preview
 * without a web port and an apply with a web port plan the same operation.
 * Stored report content/reportHash still carry the actual online result.
 */
function stripOnlineForDigest(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripOnlineForDigest);
	if (isPlainRecord(value)) {
		const out: PlainRecord = {};
		for (const [key, child] of Object.entries(value)) {
			if (key === "retrievedAt" || key === "onlineVerification") continue;
			if (key === "uncovered") {
				if (Array.isArray(child)) {
					out[key] = child.map(stripOnlineForDigest).filter((item) => !isOnlineDerivedUncovered(item));
				} else if (!isOnlineDerivedUncovered(child)) {
					out[key] = stripOnlineForDigest(child);
				}
				continue;
			}
			out[key] = stripOnlineForDigest(child);
		}
		return out;
	}
	return value;
}

function onlineEntryMergeKey(entry: PlainRecord): string {
	if (typeof entry.claimId === "string" && entry.claimId.length > 0) return `claim:${entry.claimId}`;
	return canonicalJson(stripOnlineVolatile(entry));
}

function buildReviewPlan(
	paths: StoragePaths,
	action: ReviewExtAction,
	payload: PlainRecord,
	clock: ClockPort,
	onlineInput?: OnlineCollection,
): PlannedReview {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const phaseIdInput = optionalString(payload.phaseId, "phaseId", { max: 32 });
	let phaseId: string | undefined;
	let node: ReturnType<typeof findNode> = null;
	let phaseDirRelative: string | null = null;
	if (phaseIdInput !== undefined) {
		validatePhaseId(phaseIdInput);
		node = findNode(loaded.state, phaseIdInput);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseIdInput}`);
		const dir = findPhaseDirectory(paths, phaseIdInput);
		if (!dir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseIdInput}`);
		phaseId = phaseIdInput;
		phaseDirRelative = dir.relativePath;
	} else if (action !== "handoff") {
		throw new WorkflowOperationError("INVALID_INPUT", `review action ${action} requires phaseId`);
	}
	const contentHash =
		node !== null
			? computeScientificContentHash(paths, loaded.state, node)
			: `sha256:${sha256Hex(formatJson(loaded.state))}`;
	const modeRaw =
		action === "deep_review"
			? (payload.mode ?? "single")
			: action === "peer"
				? (payload.mode ?? "referee")
				: undefined;
	let mode: string | undefined;
	if (action === "deep_review") {
		if (typeof modeRaw !== "string" || !(DEEP_REVIEW_MODES as readonly string[]).includes(modeRaw)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`deep_review.mode must be one of ${DEEP_REVIEW_MODES.join("|")}`,
			);
		}
		mode = modeRaw;
	}
	if (action === "peer") {
		if (typeof modeRaw !== "string" || !(PEER_MODES as readonly string[]).includes(modeRaw)) {
			throw new WorkflowOperationError("INVALID_INPUT", `peer.mode must be one of ${PEER_MODES.join("|")}`);
		}
		mode = modeRaw;
	}
	const targetPath = reportPathFor(paths, action, payload, mode, phaseDirRelative);
	const existingInfo = readExistingReport(paths, targetPath);
	const existing = existingInfo.report;
	const stale = existingStale(existing, baseStateHash, contentHash);
	const existingFindings = existing && Array.isArray(existing.findings) ? (existing.findings as PlainRecord[]) : [];
	const existingUncovered = existing && Array.isArray(existing.uncovered) ? (existing.uncovered as string[]) : [];
	const existingCriteria = existing && Array.isArray(existing.criteria) ? (existing.criteria as PlainRecord[]) : [];
	const existingWaived = existing && Array.isArray(existing.waived) ? (existing.waived as string[]) : [];
	const existingOnlineVerification =
		existing && Array.isArray(existing.onlineVerification) ? (existing.onlineVerification as PlainRecord[]) : [];

	const globalEvidence = normalizeEvidenceList(payload.evidence, "evidence");
	const newFindings = normalizeFindingsExt(payload.findings, action === "verify" ? "machine" : "semantic", {
		strict: action !== "verify",
	});
	const findings = mergeUnique(existingFindings, newFindings);
	const newUncovered = normalizeUncoveredExt(payload.uncovered);
	const onlineUncoveredFromNew = onlineInput?.uncovered ?? [];
	const hasOnlinePayload = payload.onlineChecks !== undefined && payload.onlineChecks !== null;
	const onlineLabels = new Set<string>(onlineInput?.labels ?? []);
	for (const entry of onlineInput?.entries ?? []) {
		if (typeof entry.claimId === "string" && entry.claimId.length > 0) onlineLabels.add(entry.claimId);
	}
	const filteredExistingUncovered =
		hasOnlinePayload && onlineLabels.size > 0
			? existingUncovered.filter((item) => {
					if (typeof item !== "string") return true;
					const match = /^([^:]+): online verification uncovered \(/.exec(item);
					return match === null || !onlineLabels.has(match[1]!);
				})
			: existingUncovered;
	const uncovered = mergeUnique(mergeUnique(filteredExistingUncovered, newUncovered), onlineUncoveredFromNew);
	let onlineVerification: PlainRecord[] | undefined;
	if (hasOnlinePayload) {
		const newEntries = (onlineInput?.entries ?? []) as unknown as PlainRecord[];
		const newKeys = new Set(newEntries.map(onlineEntryMergeKey));
		const kept = existingOnlineVerification.filter((entry, index) => {
			const entryLabel =
				typeof entry.label === "string" && entry.label.length > 0
					? entry.label
					: typeof entry.claimId === "string" && entry.claimId.length > 0
						? entry.claimId
						: `online-check-${index + 1}`;
			if (onlineLabels.has(entryLabel)) return false;
			return !newKeys.has(onlineEntryMergeKey(entry));
		});
		onlineVerification = [...kept, ...newEntries];
	} else if (existingOnlineVerification.length > 0) {
		onlineVerification = [...existingOnlineVerification];
	} else if (onlineInput !== undefined && onlineInput.entries.length > 0) {
		onlineVerification = [...(onlineInput.entries as unknown as PlainRecord[])];
	}
	const rawWaived =
		payload.waived === undefined ? [] : stringList(payload.waived, "waived", { maxItems: 128, maxLength: 500 });
	const waived = mergeUnique(existingWaived, rawWaived);
	const kind =
		optionalString(payload.kind, "kind", { max: 64 }) ??
		(action === "content" ? "content" : action === "verify" ? "general" : action);
	const reviewer = optionalString(payload.reviewer, "reviewer", { max: 200 });
	const scope = normalizeScope(payload.scope);
	const provenance = normalizeProvenance(payload);
	const payloadStaleReasons =
		payload.staleReasons === undefined
			? []
			: stringList(payload.staleReasons, "staleReasons", { maxItems: 64, maxLength: 500 });
	const staleReasonList = mergeUnique(stale.reasons, payloadStaleReasons);
	const limitations =
		payload.limitations === undefined
			? undefined
			: stringList(payload.limitations, "limitations", { maxItems: 64, maxLength: 4000 });
	const unresolvedList =
		payload.unresolved === undefined
			? undefined
			: stringList(payload.unresolved, "unresolved", { maxItems: 64, maxLength: 4000 });
	const outcomeRaw = optionalString(payload.outcome, "outcome", { max: 64 });
	if (outcomeRaw !== undefined && /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u.test(outcomeRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "outcome must be a single-line string within 64 chars");
	}
	const outcome = outcomeRaw;
	const contentText = rawContentText(payload);
	let summary =
		summarizeContentText(payload) ?? (typeof existing?.summary === "string" ? existing.summary : undefined);

	let logical: PlainRecord = {
		schemaVersion: REVIEW_REPORT_SCHEMA_VERSION,
		action,
		kind,
		advisory: true,
		acceptance: false,
		phaseId: phaseId ?? null,
		reviewedStateHash: baseStateHash,
		contentHash,
		findings,
		uncovered,
		...(reviewer !== undefined ? { reviewer } : {}),
		...(scope !== undefined ? { scope } : {}),
		...(provenance !== undefined ? { provenance, provenanceVerified: false } : {}),
		...(limitations !== undefined ? { limitations } : {}),
		...(unresolvedList !== undefined ? { unresolved: unresolvedList } : {}),
		...(outcome !== undefined ? { outcome } : {}),
		...(staleReasonList.length > 0 ? { staleReasons: [...staleReasonList] } : {}),
		...(onlineVerification !== undefined ? { onlineVerification } : {}),
	};

	if (action === "verify") {
		const criteriaRaw =
			payload.criteria !== undefined ? payload.criteria : existingCriteria.length > 0 ? existingCriteria : undefined;
		if (criteriaRaw === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"verify requires criteria (or an existing report with criteria)",
			);
		}
		if (payload.criteria !== undefined && existingCriteria.length > 0 && Array.isArray(payload.criteria)) {
			const hasImplicit = payload.criteria.some(
				(item) =>
					typeof item === "string" ||
					(isPlainRecord(item) && (item.criterion_id ?? item.criterionId ?? item.id) === undefined),
			);
			const existingHasIds = existingCriteria.some(
				(old) => isPlainRecord(old) && (old.id ?? old.criterion_id ?? old.criterionId) !== undefined,
			);
			if (hasImplicit && existingHasIds) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"cannot mix implicit criteria with existing explicit criterion ids; provide criterion_id for all entries",
				);
			}
		}
		const normalizedCriteria = normalizeCriteria(criteriaRaw, globalEvidence);
		const payloadCriterionIds = new Set<string>();
		let criteria: PlainRecord[];
		if (payload.criteria !== undefined) {
			for (const item of normalizedCriteria) payloadCriterionIds.add(String(item.id));
			if (existingCriteria.length > 0) {
				const merged = new Map<string, PlainRecord>();
				for (const old of existingCriteria) {
					if (isPlainRecord(old)) merged.set(String(old.id), old);
				}
				for (const item of normalizedCriteria) merged.set(String(item.id), item);
				criteria = [...merged.values()];
			} else {
				criteria = normalizedCriteria;
			}
		} else {
			criteria = normalizedCriteria;
		}
		const checked = attachEvidenceChecks(paths, phaseDirRelative, criteria);
		criteria = checked.criteria.map((item) => {
			const id = String(item.id);
			const verdictSource = item.verdictSource === "derived" ? "derived" : "explicit";
			let verdict = item.verdict as ReviewRuleVerdict;
			if (verdictSource === "derived") {
				verdict = item.evidenceVerified === true ? "pass" : "uncovered";
			} else if (!payloadCriterionIds.has(id) && verdict === "pass" && item.evidenceVerified !== true) {
				// A merged/old criterion whose evidence no longer verifies cannot keep its pass claim.
				verdict = "uncovered";
			}
			return { ...item, verdict, verdictSource };
		});
		let plannedPlanCriteria: string[] | undefined;
		if (payload.planCriteria !== undefined) {
			plannedPlanCriteria = normalizePlanCriteria(payload.planCriteria);
			const ids = criteria.map((item) => String(item.id));
			const idSet = new Set(ids);
			if (
				plannedPlanCriteria.length !== ids.length ||
				plannedPlanCriteria.some((id) => !idSet.has(id)) ||
				ids.some((id) => !plannedPlanCriteria?.includes(id))
			) {
				throw new WorkflowOperationError("INVALID_INPUT", "criteria must align with planCriteria C* ids");
			}
		}
		const counted = criteriaCounts(criteria);
		const derivedVerdict = counted.derivedVerdict;
		const finalChecks = checked.checks;
		const allVerified = criteria.length > 0 && criteria.every((item) => item.evidenceVerified === true);
		const verdictRank: Readonly<Record<string, number>> = {
			pass: 0,
			pass_with_conditions: 1,
			conditional: 1,
			inconclusive: 2,
			fail: 3,
			negative: 3,
			blocked: 3,
		};
		let verdict: string;
		if (payload.verdict !== undefined) {
			verdict = normalizeVerdict(payload.verdict, derivedVerdict);
			if ((verdictRank[verdict] ?? 3) < (verdictRank[derivedVerdict] ?? 3)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`verdict ${verdict} contradicts criteria-derived verdict ${derivedVerdict}; uplift is not allowed`,
				);
			}
		} else {
			let computed = derivedVerdict;
			if (computed === "pass" && !allVerified) computed = "inconclusive";
			const existingVerdict =
				typeof existing?.verdict === "string" && (REVIEW_VERDICTS as readonly string[]).includes(existing.verdict)
					? existing.verdict
					: undefined;
			verdict =
				existingVerdict !== undefined && (verdictRank[existingVerdict] ?? 3) > (verdictRank[computed] ?? 3)
					? existingVerdict
					: computed;
		}
		const criterionUncovered = criteria
			.filter((item) => item.verdict === "uncovered")
			.map((item) => String(item.criterion));
		const criterionWaived = criteria
			.filter((item) => item.verdict === "waived")
			.map((item) => String(item.criterion));
		logical = {
			...logical,
			mode: "verify",
			verdict,
			summary:
				summary ??
				`verify-work: ${counted.counts.pass} pass, ${counted.counts.fail} fail, ${counted.counts.uncovered} uncovered, ${counted.counts.waived} waived`,
			criteria,
			criteriaCounts: counted.counts,
			...(plannedPlanCriteria !== undefined ? { planCriteria: plannedPlanCriteria } : {}),
			evidenceVerification: {
				checks: finalChecks,
				allVerified,
			},
			evidence: globalEvidence,
			uncovered: mergeUnique(uncovered, criterionUncovered),
			waived: mergeUnique(waived, criterionWaived),
			...(contentText !== undefined ? { content: contentText } : {}),
		};
	} else if (action === "content") {
		if (
			summary === undefined &&
			contentText === undefined &&
			findings.length === 0 &&
			uncovered.length === 0 &&
			existing === null
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"content review requires summary, report/content, findings, or uncovered",
			);
		}
		const verdict = normalizeVerdict(payload.verdict, (existing?.verdict as string | undefined) ?? "inconclusive");
		logical = {
			...logical,
			mode: "content-review",
			verdict,
			summary: summary ?? "content review (semantic, advisory)",
			...(contentText !== undefined ? { content: contentText } : {}),
		};
	} else if (action === "deep_review") {
		const target = optionalString(payload.target ?? payload.topic, "deep_review.target", { max: 500 });
		if (
			summary === undefined &&
			contentText === undefined &&
			findings.length === 0 &&
			uncovered.length === 0 &&
			target === undefined &&
			existing === null
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"deep_review requires summary/report/findings/target (or an existing report)",
			);
		}
		const verdict = normalizeVerdict(payload.verdict, (existing?.verdict as string | undefined) ?? "inconclusive");
		logical = {
			...logical,
			mode,
			verdict,
			summary: summary ?? `deep-review (${mode})`,
			...(target !== undefined ? { target } : {}),
			...(contentText !== undefined ? { content: contentText } : {}),
			...(payload.files !== undefined ? { files: normalizeEvidenceList(payload.files, "files") } : {}),
		};
	} else if (action === "peer") {
		const matchingSeatPreset = (raw: unknown, label: string): { name: PeerSeatPreset; seats: number } | undefined => {
			if (raw === undefined || raw === null) return undefined;
			if (typeof raw === "string") {
				if ((PEER_SEAT_PRESET_NAMES as readonly string[]).includes(raw)) {
					const name = raw as PeerSeatPreset;
					return { name, seats: PEER_SEATS[name] };
				}
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`${label} must be one of ${PEER_SEAT_PRESET_NAMES.join("|")}`,
				);
			}
			if (typeof raw === "number") {
				const found = (Object.entries(PEER_SEATS) as [PeerSeatPreset, number][]).find(([, seats]) => seats === raw);
				if (!found) {
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						`${label} must be one of ${Object.values(PEER_SEATS).join("|")} (single|three|five)`,
					);
				}
				return { name: found[0], seats: raw };
			}
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`${label} must be a seat preset name (${PEER_SEAT_PRESET_NAMES.join("|")}) or seats number`,
			);
		};
		const payloadPreset = matchingSeatPreset(payload.seatPreset ?? payload.seatMode, "peer.seatPreset");
		const payloadSeats = matchingSeatPreset(payload.seats ?? payload.seatCount, "peer.seats");
		if (payloadPreset && payloadSeats && payloadPreset.name !== payloadSeats.name) {
			throw new WorkflowOperationError("INVALID_INPUT", "peer.seatPreset and peer.seats disagree");
		}
		let effectivePreset = payloadPreset ?? payloadSeats;
		if (effectivePreset === undefined && existing?.seatPreset !== undefined) {
			effectivePreset = matchingSeatPreset(existing.seatPreset, "existing peer.seatPreset");
		}
		if (effectivePreset === undefined && existing?.seats !== undefined) {
			effectivePreset = matchingSeatPreset(existing.seats, "existing peer.seats");
		}
		const assignmentsRaw = payload.assignments ?? existing?.assignments;
		const existingAssignments =
			existing && Array.isArray(existing.assignments) ? (existing.assignments as PlainRecord[]) : [];
		const assignments: PlainRecord[] = [...existingAssignments];
		if (Array.isArray(assignmentsRaw)) {
			if (assignmentsRaw.length > 64) {
				throw new WorkflowOperationError("INVALID_INPUT", "assignments exceeds 64 entries");
			}
			const seenReviewers = new Set(assignments.map((item) => String(item.reviewerId)));
			const seenSeats = new Set<string>();
			for (const existingAssignment of assignments) {
				if (typeof existingAssignment.seat === "string" && existingAssignment.seat.length > 0) {
					seenSeats.add(existingAssignment.seat);
				}
			}
			for (const item of assignmentsRaw) {
				if (typeof item === "string") {
					const reviewerId = requireString(item, "assignment", { max: 128 });
					if (seenReviewers.has(reviewerId)) continue;
					seenReviewers.add(reviewerId);
					assignments.push({ reviewerId, role: "reviewer", status: "assigned_advisory" });
					continue;
				}
				if (!isPlainRecord(item)) {
					throw new WorkflowOperationError("INVALID_INPUT", "assignments entries must be strings or objects");
				}
				const reviewerId = requireString(
					item.reviewerId ?? item.reviewer ?? item.id ?? item.name,
					"assignment.reviewerId",
					{ max: 128 },
				);
				if (seenReviewers.has(reviewerId)) continue;
				seenReviewers.add(reviewerId);
				const role = optionalString(item.role, "assignment.role", { max: 64 }) ?? "reviewer";
				const seatRaw = optionalString(item.seat, "assignment.seat", { max: 64 });
				let seat: string | undefined;
				if (seatRaw !== undefined) {
					if (/[\u0000-\u001f\u007f]/.test(seatRaw)) {
						throw new WorkflowOperationError("INVALID_INPUT", "assignment.seat contains control characters");
					}
					seat = seatRaw.trim();
					if (seat.length === 0) seat = undefined;
					if (seat !== undefined) {
						if (seenSeats.has(seat)) {
							throw new WorkflowOperationError("INVALID_INPUT", `duplicate assignment seat: ${seat}`);
						}
						seenSeats.add(seat);
					}
				}
				const focus = optionalString(item.focus ?? item.scope, "assignment.focus", { max: 300 });
				assignments.push({
					reviewerId,
					role,
					status: "assigned_advisory",
					...(seat !== undefined ? { seat } : {}),
					...(focus !== undefined ? { focus } : {}),
				});
			}
		} else if (assignmentsRaw !== undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "assignments must be an array");
		}
		const quorumRaw = payload.quorum ?? existing?.quorum;
		let quorum: number | undefined;
		if (quorumRaw !== undefined) {
			if (typeof quorumRaw !== "number" || !Number.isInteger(quorumRaw) || quorumRaw < 1 || quorumRaw > 32) {
				throw new WorkflowOperationError("INVALID_INPUT", "quorum must be an integer 1..32");
			}
			quorum = quorumRaw;
		}
		if (effectivePreset !== undefined) {
			if (assignments.length > 0 && assignments.length !== effectivePreset.seats) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`assignments count (${assignments.length}) must match seat preset ${effectivePreset.name} (${effectivePreset.seats} seats)`,
				);
			}
			if (quorum === undefined) quorum = effectivePreset.seats;
			if (quorum > effectivePreset.seats) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`quorum ${quorum} exceeds seat preset ${effectivePreset.name} (${effectivePreset.seats} seats)`,
				);
			}
		}
		if (quorum !== undefined && assignments.length > 0 && quorum > assignments.length) {
			throw new WorkflowOperationError("INVALID_INPUT", "quorum exceeds assignments count");
		}
		const freshContextRaw = payload.freshContext ?? existing?.freshContext ?? true;
		if (typeof freshContextRaw !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", "freshContext must be boolean");
		}
		let packet: unknown;
		const packetInput = payload.packet ?? existing?.packet;
		if (packetInput !== undefined) {
			if (isPlainRecord(packetInput)) {
				if (packetInput.acceptance !== undefined && packetInput.acceptance !== false) {
					throw new WorkflowOperationError("INVALID_INPUT", "peer packet must never set acceptance");
				}
				if (packetInput.advisory !== undefined && packetInput.advisory !== true) {
					throw new WorkflowOperationError("INVALID_INPUT", "peer packet must be advisory: true");
				}
				packet = { ...packetInput, advisory: true, acceptance: false };
			} else if (typeof packetInput === "string") {
				packet = {
					schemaVersion: "pg-peer-packet-1",
					summary: requireString(packetInput, "packet", { max: MAX_TEXT }),
					advisory: true,
					acceptance: false,
				};
			} else {
				throw new WorkflowOperationError("INVALID_INPUT", "packet must be an object or string");
			}
			if (JSON.stringify(packet).length > MAX_REPORT_BYTES / 2) {
				throw new WorkflowOperationError("INVALID_INPUT", "packet exceeds size limit");
			}
		} else {
			packet = {
				schemaVersion: "pg-peer-packet-1",
				phaseId: phaseId ?? null,
				mode,
				advisory: true,
				acceptance: false,
				reviewedStateHash: baseStateHash,
				contentHash,
				...(summary !== undefined ? { summary } : {}),
				...(contentText !== undefined ? { content: contentText } : {}),
				...(scope !== undefined ? { scope } : {}),
				...(payload.files !== undefined ? { files: normalizeEvidenceList(payload.files, "files") } : {}),
			};
		}
		if (
			summary === undefined &&
			contentText === undefined &&
			assignments.length === 0 &&
			payload.packet === undefined &&
			payload.quorum === undefined &&
			payload.seatPreset === undefined &&
			payload.seatMode === undefined &&
			payload.seats === undefined &&
			payload.seatCount === undefined &&
			findings.length === 0 &&
			uncovered.length === 0 &&
			existing === null
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"peer review requires packet, assignments, quorum, or summary",
			);
		}
		const verdict = normalizeVerdict(payload.verdict, (existing?.verdict as string | undefined) ?? "inconclusive");
		logical = {
			...logical,
			mode,
			verdict,
			summary: summary ?? `peer review packet (${mode}, advisory; not dispatched)`,
			packet,
			assignments,
			...(quorum !== undefined ? { quorum } : {}),
			...(effectivePreset !== undefined ? { seatPreset: effectivePreset.name, seats: effectivePreset.seats } : {}),
			freshContext: freshContextRaw,
			dispatched: false,
			autoAccepted: false,
		};
	} else {
		// handoff
		const rawHandoff = payload.handoff;
		if (isPlainRecord(rawHandoff)) {
			if (rawHandoff.acceptance !== undefined && rawHandoff.acceptance !== false) {
				throw new WorkflowOperationError("INVALID_INPUT", "handoff must never set acceptance");
			}
			if (rawHandoff.advisory !== undefined && rawHandoff.advisory !== true) {
				throw new WorkflowOperationError("INVALID_INPUT", "handoff must be advisory: true");
			}
		} else if (rawHandoff !== undefined && typeof rawHandoff !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "handoff must be an object or string");
		}
		const pointersRaw = payload.pointer ?? payload.pointers ?? payload.files;
		const pointers = pointersRaw !== undefined ? normalizeEvidenceList(pointersRaw, "pointers") : existing?.pointers;
		const handoffObject: PlainRecord = {
			...(existing && isPlainRecord(existing.handoff) ? existing.handoff : {}),
			...(isPlainRecord(rawHandoff) ? rawHandoff : {}),
			schemaVersion: "pg-review-handoff-1",
			kind: "review-handoff",
			advisory: true,
			acceptance: false,
			...(phaseId !== undefined ? { phaseId } : {}),
			stateHash: baseStateHash,
			reviewedStateHash: baseStateHash,
			contentHash,
			...(summary !== undefined ? { summary } : {}),
			...(typeof rawHandoff === "string" ? { notes: requireString(rawHandoff, "handoff", { max: MAX_TEXT }) } : {}),
			...(payload.topic !== undefined ? { topic: requireString(payload.topic, "topic", { max: 500 }) } : {}),
			...(payload.notes !== undefined ? { notes: requireString(payload.notes, "notes", { max: MAX_TEXT }) } : {}),
			...(pointers !== undefined ? { pointers: normalizeEvidenceList(pointers, "pointers") } : {}),
			...(scope !== undefined ? { scope } : {}),
			findings,
			uncovered,
		};
		const substantive =
			summary !== undefined ||
			rawHandoff !== undefined ||
			payload.notes !== undefined ||
			payload.topic !== undefined ||
			pointers !== undefined ||
			findings.length > 0 ||
			uncovered.length > 0 ||
			existing !== null;
		if (!substantive) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"handoff requires handoff/summary/topic/notes/pointers (or an existing report)",
			);
		}
		logical = {
			...logical,
			mode: "handoff",
			verdict: "inconclusive",
			summary: summary ?? (typeof handoffObject.topic === "string" ? handoffObject.topic : "review handoff"),
			handoff: handoffObject,
		};
	}

	if (summary === undefined && typeof logical.summary === "string") summary = logical.summary;
	if (summary === undefined) summary = `${action} report`;
	summary = requireString(summary, "summary", { max: MAX_SUMMARY });
	logical = { ...logical, summary };

	const logicalSerialized = JSON.stringify(logical);
	if (logicalSerialized.length > MAX_REPORT_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", "review report exceeds size limit");
	}
	if (
		existing !== null &&
		canonicalJson(stripOnlineVolatile(logicalPart(existing))) === canonicalJson(stripOnlineVolatile(logical))
	) {
		if (Array.isArray(existing.onlineVerification) && Array.isArray(logical.onlineVerification)) {
			logical = { ...logical, onlineVerification: existing.onlineVerification };
		}
	}
	const sameAsExisting = existing !== null && canonicalJson(logicalPart(existing)) === canonicalJson(logical);
	const changed = !sameAsExisting;
	const digestChanged =
		existing === null ||
		canonicalJson(stripOnlineForDigest(logicalPart(existing))) !== canonicalJson(stripOnlineForDigest(logical));
	const previewDigest = computeDigest({
		action: `review.${action}`,
		baseStateHash,
		reportPath: targetPath,
		existingHash: existingInfo.raw === null ? null : sha256Hex(existingInfo.raw),
		logical: stripOnlineForDigest(logical),
		changed: digestChanged,
	});
	const latestReview = phaseId !== undefined ? latestReviewBinding(paths, phaseId) : null;
	const warnings: string[] = [];
	if (existing !== null) {
		warnings.push(
			stale.stale
				? `existing report ${targetPath} is stale: ${stale.reasons.join("; ")}`
				: `existing report ${targetPath} is bound to current state/content (continuing)`,
		);
	}
	if (latestReview && Array.isArray((latestReview as PlainRecord).validationErrors)) {
		const errors = (latestReview as PlainRecord).validationErrors as unknown[];
		if (errors.length > 0)
			warnings.push("latest REVIEW.json is invalid/corrupt; review report never overwrites REVIEW.json");
	}
	const provenanceWarn = provenanceWarning(provenance);
	if (provenanceWarn !== undefined) warnings.push(provenanceWarn);
	const timestamp = clock.now();
	const report: PlainRecord = {
		...logical,
		...(existingInfo.report !== null && !changed && typeof existingInfo.report.createdAt === "string"
			? { createdAt: existingInfo.report.createdAt }
			: { createdAt: timestamp }),
		updatedAt: changed ? timestamp : ((existingInfo.report?.updatedAt as string | undefined) ?? timestamp),
	};
	const reportWithHash: PlainRecord = { ...report, reportHash: computeReportHash(report) };
	const _reportContent = formatJson(reportWithHash);
	const previewData = {
		action,
		reportPath: targetPath,
		targetPath,
		relativePath: targetPath,
		recordPath: targetPath,
		changed,
		report: reportWithHash,
		staleBefore: stale.stale,
		existing: {
			exists: existing !== null,
			stale: stale.stale,
			staleReasons: stale.reasons,
			path: existing !== null ? targetPath : null,
		},
		latestReview,
		advisory: true,
		acceptance: false,
		stateHash: baseStateHash,
		reviewedStateHash: baseStateHash,
		contentHash,
		...(mode !== undefined ? { mode } : {}),
		...(phaseId !== undefined ? { phaseId } : {}),
	};
	return {
		action,
		previewDigest,
		baseStateHash,
		summary: changed
			? `write advisory review report ${targetPath} (${action}${mode ? `/${mode}` : ""})`
			: `review report ${targetPath} is already up to date (advisory, no change)`,
		changed,
		warnings,
		previewData,
		existingReport: existingInfo.report,
		targetPath,
		logicalReport: logical,
		perform: (c) => {
			const performedAt = nowIso(c);
			const nextReport: PlainRecord = {
				...logical,
				...(existingInfo.report !== null && !changed && typeof existingInfo.report.createdAt === "string"
					? { createdAt: existingInfo.report.createdAt }
					: { createdAt: performedAt }),
				updatedAt: changed ? performedAt : ((existingInfo.report?.updatedAt as string | undefined) ?? performedAt),
			};
			const nextWithHash: PlainRecord = { ...nextReport, reportHash: computeReportHash(nextReport) };
			if (!changed) {
				return okRead({ ...previewData, report: nextWithHash, changed: false }, warnings);
			}
			const write = writeManagedTextFiles(
				paths,
				[{ relativePath: targetPath, content: formatJson(nextWithHash) }],
				c,
			);
			// Validate the JSON we just wrote (readback exact already checked by writer).
			const readBack = readManagedText(paths, targetPath);
			if (!readBack.exists || readBack.content === null) {
				throw new WorkflowOperationError("IO_FAILED", `review report readback missing: ${targetPath}`);
			}
			const parsedBack = parseJsonContent<PlainRecord>(readBack.content, targetPath, "STATE_CORRUPT");
			if (parsedBack.advisory !== true || parsedBack.acceptance !== false) {
				throw new WorkflowOperationError("IO_FAILED", "review report readback failed advisory/acceptance check");
			}
			if (parsedBack.reportHash !== computeReportHash(parsedBack)) {
				throw new WorkflowOperationError("IO_FAILED", "review report readback failed reportHash check");
			}
			return okCommitted(
				{
					action,
					reportPath: targetPath,
					targetPath,
					relativePath: targetPath,
					recordPath: targetPath,
					reportHash: nextWithHash.reportHash,
					report: nextWithHash,
					changed: true,
					advisory: true,
					acceptance: false,
					staleBefore: stale.stale,
					existing: previewData.existing,
					stateHash: baseStateHash,
					reviewedStateHash: baseStateHash,
					contentHash,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
					latestReview,
					...(phaseId !== undefined ? { phaseId } : {}),
					...(mode !== undefined ? { mode } : {}),
				},
				warnings,
			);
		},
	};
}

function nowIso(clock: ClockPort): string {
	return clock.now();
}

function validateConfirm(raw: unknown): ConfirmBinding {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	if (typeof raw.previewDigest !== "string" || raw.previewDigest.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation previewDigest is required");
	}
	if (typeof raw.baseStateHash !== "string" || raw.baseStateHash.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation baseStateHash is required");
	}
	return { previewDigest: raw.previewDigest, baseStateHash: raw.baseStateHash };
}

interface ReviewExtBaseInput {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly clock?: ClockPort;
	readonly web?: WebConnectorPort;
}

function previewResultOf(planned: PlannedReview): WorkflowResult<ReviewExtPreview> {
	const preview: ReviewExtPreview = {
		action: planned.action,
		previewDigest: planned.previewDigest,
		baseStateHash: planned.baseStateHash,
		summary: planned.summary,
		changed: planned.changed,
		...(planned.warnings.length > 0 ? { warnings: planned.warnings } : {}),
		data: planned.previewData,
	};
	return okRead(preview, planned.warnings);
}

function previewReviewExtSync(input: ReviewExtBaseInput): WorkflowResult<ReviewExtPreview> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = normalizeAction(input.action);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const checks = normalizeOnlineChecks(input.payload);
		const online = unavailableOnlineCollection(checks, clock, input.web);
		const planned = buildReviewPlan(paths, action, input.payload, clock, online);
		return previewResultOf(planned);
	} catch (error) {
		return failFromError(error);
	}
}

async function previewReviewExtAsync(input: ReviewExtBaseInput): Promise<WorkflowResult<ReviewExtPreview>> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = normalizeAction(input.action);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const checks = normalizeOnlineChecks(input.payload);
		const online = isPortDisabled(input.web)
			? unavailableOnlineCollection(checks, clock, input.web)
			: await runOnlineChecks(input.web, checks, clock);
		const planned = buildReviewPlan(paths, action, input.payload, clock, online);
		return previewResultOf(planned);
	} catch (error) {
		return failFromError(error);
	}
}

export function previewReviewExt(
	input: Omit<ReviewExtBaseInput, "web"> & { readonly web?: undefined },
): WorkflowResult<ReviewExtPreview>;
export function previewReviewExt(
	input: ReviewExtBaseInput & { readonly web: WebConnectorPort },
): WorkflowResult<ReviewExtPreview> | Promise<WorkflowResult<ReviewExtPreview>>;
export function previewReviewExt(
	input: ReviewExtBaseInput,
): WorkflowResult<ReviewExtPreview> | Promise<WorkflowResult<ReviewExtPreview>> {
	if (input.web !== undefined && !isPortDisabled(input.web)) {
		const rawChecks = isPlainRecord(input.payload) ? input.payload.onlineChecks : undefined;
		if (Array.isArray(rawChecks) && rawChecks.length > 0) return previewReviewExtAsync(input);
	}
	return previewReviewExtSync(input);
}

export async function applyReviewExt(input: {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
	readonly web?: WebConnectorPort;
}): Promise<WorkflowResult<unknown>> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = normalizeAction(input.action);
		const actor = requireUserOrOwner(input.actor, `review.${action} apply`);
		const confirm = validateConfirm(input.confirm);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const checks = normalizeOnlineChecks(input.payload);
		const online = isPortDisabled(input.web)
			? unavailableOnlineCollection(checks, clock, input.web)
			: await runOnlineChecks(input.web, checks, clock);
		const pre = buildReviewPlan(paths, action, input.payload, clock, online);
		const reportWaived =
			(Array.isArray(pre.logicalReport.waived) && pre.logicalReport.waived.length > 0) ||
			(Array.isArray(pre.logicalReport.criteria) &&
				pre.logicalReport.criteria.some((item) => isPlainRecord(item) && item.verdict === "waived"));
		const payloadWaived = Array.isArray(input.payload.waived) && input.payload.waived.length > 0;
		if ((reportWaived || payloadWaived) && actor.kind !== "user") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`review.${action} with waived criteria/list requires a host user actor (owner/AI rejected)`,
				{ actorKind: actor.kind },
			);
		}
		if (confirm.baseStateHash !== pre.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "confirmation baseStateHash does not match current state", {
				currentStateHash: pre.baseStateHash,
			});
		}
		if (confirm.previewDigest !== pre.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "confirmation previewDigest does not match review preview");
		}
		if (!pre.changed) return pre.perform(clock);
		return await withProjectLock(
			paths,
			`review.${action}`,
			async () => {
				const fresh = buildReviewPlan(paths, action, input.payload, clock, online);
				if (fresh.baseStateHash !== confirm.baseStateHash) {
					throw new WorkflowOperationError("CONFLICT", "state changed after confirmation; baseStateHash mismatch");
				}
				if (fresh.previewDigest !== confirm.previewDigest) {
					throw new WorkflowOperationError(
						"CONFLICT",
						"reports/files changed after confirmation; previewDigest mismatch",
					);
				}
				if (!fresh.changed) return fresh.perform(clock);
				return fresh.perform(clock);
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}
