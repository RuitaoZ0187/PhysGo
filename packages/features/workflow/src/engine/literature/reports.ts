// Deterministic report hashing, tamper validation and phase scanning helpers
// shared by claim-report, citation-audit and survey-candidate files.

import { WorkflowOperationError } from "../contracts/ports.ts";

import { canonicalJson, type StoragePaths, sha256Hex } from "../storage/index.ts";

import { listSafeProjectDirectory, readSafeProjectText } from "./paths.ts";

export const LITERATURE_REPORT_LIMITS = {
	maxReportBytes: 512 * 1024,
	maxSurveyBytes: 512 * 1024,
} as const;

export function computeReportHash(report: object): string {
	return `sha256:${sha256Hex(canonicalJson(report))}`;
}

export function unsignedReport(report: Record<string, unknown>): Record<string, unknown> {
	const unsigned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(report)) {
		if (key !== "reportHash") unsigned[key] = value;
	}
	return unsigned;
}

export function withReportHash<T extends Record<string, unknown>>(unsigned: T): T & { readonly reportHash: string } {
	return { ...unsigned, reportHash: computeReportHash(unsigned) };
}

export interface StoredReportValidation {
	readonly valid: boolean;
	readonly tamperDetected: boolean;
	readonly errors: readonly string[];
	readonly report: Record<string, unknown> | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateStoredReport(
	raw: unknown,
	expected: {
		readonly kind: string;
		readonly schemaVersion: string;
		readonly requireAcceptanceFalse?: boolean;
	},
): StoredReportValidation {
	const errors: string[] = [];
	if (!isPlainRecord(raw)) {
		return {
			valid: false,
			tamperDetected: false,
			errors: ["report must be a JSON object"],
			report: null,
		};
	}
	if (raw.schemaVersion !== expected.schemaVersion) {
		errors.push(`schemaVersion must be "${expected.schemaVersion}"`);
	}
	if (raw.kind !== expected.kind) {
		errors.push(`kind must be "${expected.kind}"`);
	}
	if (raw.advisory !== true) errors.push("advisory must be true");
	if (expected.requireAcceptanceFalse !== false && raw.acceptance !== false) {
		errors.push("acceptance must be false (reports never write acceptance)");
	}
	if (typeof raw.reportHash !== "string" || raw.reportHash.length === 0) {
		errors.push("reportHash is required");
	} else {
		const computed = computeReportHash(unsignedReport(raw));
		if (computed !== raw.reportHash) {
			errors.push("REPORT_HASH_MISMATCH: reportHash does not match canonical report content");
		}
	}
	const tamperDetected =
		errors.length > 0 ||
		(typeof raw.reportHash === "string" && computeReportHash(unsignedReport(raw)) !== raw.reportHash);
	return {
		valid: errors.length === 0,
		tamperDetected,
		errors,
		report: errors.length === 0 ? raw : null,
	};
}

export function parseStoredReportFile(
	paths: StoragePaths,
	relativePath: string,
	expected: {
		readonly kind: string;
		readonly schemaVersion: string;
		readonly maxBytes?: number;
	},
): {
	readonly exists: boolean;
	readonly raw: unknown;
	readonly content: string | null;
	readonly validation: StoredReportValidation | null;
} {
	const read = readSafeProjectText(paths, relativePath, {
		maxBytes: expected.maxBytes ?? LITERATURE_REPORT_LIMITS.maxReportBytes,
		allowMissing: true,
	});
	if (!read.exists || read.content === null) {
		return { exists: false, raw: null, content: null, validation: null };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(read.content);
	} catch {
		return {
			exists: true,
			raw: null,
			content: read.content,
			validation: {
				valid: false,
				tamperDetected: true,
				errors: ["report file is not valid JSON"],
				report: null,
			},
		};
	}
	const validation = validateStoredReport(parsed, expected);
	return { exists: true, raw: parsed, content: read.content, validation };
}

export function listPhaseRelativeDirectories(
	paths: StoragePaths,
): readonly { readonly phaseId: string; readonly relativePath: string }[] {
	const entries = listSafeProjectDirectory(paths, "phases", { maxEntries: 200 });
	const phases: { readonly phaseId: string; readonly relativePath: string }[] = [];
	for (const entry of entries) {
		if (entry.kind === "symlink") {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`phase directory must not be a symlink: ${entry.relativePath}`,
			);
		}
		if (entry.kind !== "directory") continue;
		const match = /^((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?)-/.exec(entry.name);
		if (!match) continue;
		phases.push({ phaseId: match[1], relativePath: entry.relativePath });
	}
	phases.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	return phases;
}
