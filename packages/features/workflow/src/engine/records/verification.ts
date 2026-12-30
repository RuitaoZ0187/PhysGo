// Deterministic, read-only evidence grading for record `verified=machine-checked` (R2).
//
// Boundaries:
// - Local filesystem reads only (inside the project root); never network, process,
//   or file writes. Callers may invoke this from read-only resume/inspect paths.
// - A machine-checked claim must trace to a readable same-version structured check
//   record: schemaVersion "pg-check-record-1", kind "machine-check", checked object
//   ref+version (sha256 of the current object bytes), method, scope, readable output
//   and a passed|failed verdict.
// - Plain paths, URLs, model self-reports, free-text notes, stale/old-version logs
//   and exit-code-0 logs are NOT sufficient evidence. They are graded distinctly so
//   reads can show the gap without rewriting historical records.

import { createHash } from "node:crypto";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync, readFileSync, statSync } from "../files.ts";

import { resolvePathInsideRoot, type StoragePaths } from "../storage/index.ts";

export const CHECK_RECORD_SCHEMA_VERSION = "pg-check-record-1" as const;

export const EVIDENCE_STATUSES = ["unverified", "pending", "missing", "stale", "ran", "passed", "failed"] as const;

export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export type CheckVerdict = "passed" | "failed";

export interface EvidenceRefAssessment {
	readonly ref: string;
	readonly status: EvidenceStatus;
	readonly detail: string;
	readonly scope?: string;
	readonly method?: string;
	readonly verdict?: CheckVerdict;
	readonly objectRef?: string;
	readonly objectVersion?: string;
	readonly contentHash?: string;
}

export interface EvidenceAssessment {
	readonly status: EvidenceStatus;
	readonly detail: string;
	readonly checks: readonly EvidenceRefAssessment[];
	readonly warnings: readonly string[];
	readonly scope?: string;
	readonly method?: string;
	readonly verdict?: CheckVerdict;
}

const MAX_EVIDENCE_BYTES = 512 * 1024;

const MAX_CHECKED_OBJECT_BYTES = 8 * 1024 * 1024;

const OBJECT_REF_PATTERN = /^[A-Za-z0-9._/-]+$/;

const EXIT_ZERO_PATTERN = /(?:exit(?:\s+code|\s+status)?\s*[:=]?\s*0\b|\[exit\s+0\])/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Bytes(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function outputReadable(value: unknown): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	if (isPlainObject(value)) return Object.keys(value).length > 0;
	return false;
}

function readBoundedEvidence(
	paths: StoragePaths,
	ref: string,
):
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly status: EvidenceStatus; readonly detail: string } {
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
		if (!existsSync(resolved.absolutePath)) {
			return { ok: false, status: "missing", detail: `evidence file not found: ${ref}` };
		}
		const stat = statSync(resolved.absolutePath);
		if (!stat.isFile()) {
			return { ok: false, status: "missing", detail: `evidence path is not a regular file: ${ref}` };
		}
		if (stat.size > MAX_EVIDENCE_BYTES) {
			return { ok: false, status: "pending", detail: `evidence file exceeds ${MAX_EVIDENCE_BYTES} bytes: ${ref}` };
		}
		return { ok: true, text: readFileSync(resolved.absolutePath, "utf8") };
	} catch {
		return { ok: false, status: "pending", detail: `evidence ref cannot be resolved safely: ${ref}` };
	}
}

function evaluateStructuredCheck(paths: StoragePaths, ref: string, text: string): EvidenceRefAssessment {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		if (EXIT_ZERO_PATTERN.test(text)) {
			return {
				ref,
				status: "ran",
				detail: "readable log only shows the script exited 0; no structured check verdict",
			};
		}
		return { ref, status: "pending", detail: "referenced file is not a structured machine-check record" };
	}
	if (
		!isPlainObject(parsed) ||
		parsed.schemaVersion !== CHECK_RECORD_SCHEMA_VERSION ||
		parsed.kind !== "machine-check"
	) {
		return {
			ref,
			status: "pending",
			detail: `referenced JSON is not a ${CHECK_RECORD_SCHEMA_VERSION} machine-check record`,
		};
	}
	const object = isPlainObject(parsed.object) ? parsed.object : null;
	const objectRef = nonEmptyString(object?.ref);
	const objectVersion = nonEmptyString(object?.version);
	const method = nonEmptyString(parsed.method);
	const scope = nonEmptyString(parsed.scope);
	const verdict: CheckVerdict | null =
		parsed.verdict === "passed" || parsed.verdict === "failed" ? parsed.verdict : null;
	if (
		objectRef === null ||
		objectVersion === null ||
		method === null ||
		scope === null ||
		verdict === null ||
		!outputReadable(parsed.output)
	) {
		return {
			ref,
			status: "pending",
			detail:
				"structured check record is incomplete (requires object.ref, object.version, method, scope, readable output, verdict passed|failed)",
		};
	}
	if (!OBJECT_REF_PATTERN.test(objectRef)) {
		return {
			ref,
			status: "pending",
			detail: `structured check record object.ref is unsafe: ${objectRef}`,
			objectVersion,
		};
	}
	try {
		const resolvedObject = resolvePathInsideRoot(paths.projectRoot, objectRef, { allowMissing: true });
		if (!existsSync(resolvedObject.absolutePath) || !statSync(resolvedObject.absolutePath).isFile()) {
			return {
				ref,
				status: "missing",
				detail: `checked object not found: ${objectRef}`,
				scope,
				method,
				verdict,
				objectRef,
				objectVersion,
			};
		}
		if (statSync(resolvedObject.absolutePath).size > MAX_CHECKED_OBJECT_BYTES) {
			return {
				ref,
				status: "pending",
				detail: `checked object exceeds ${MAX_CHECKED_OBJECT_BYTES} bytes: ${objectRef}`,
				scope,
				method,
				verdict,
				objectRef,
				objectVersion,
			};
		}
		const currentHash = sha256Bytes(readFileSync(resolvedObject.absolutePath));
		if (objectVersion !== `sha256:${currentHash}`) {
			return {
				ref,
				status: "stale",
				detail: `check output is for an older object version of ${objectRef} (stale)`,
				scope,
				method,
				verdict,
				objectRef,
				objectVersion,
			};
		}
		return {
			ref,
			status: verdict,
			detail: `same-version machine check (${scope}): ${verdict}`,
			scope,
			method,
			verdict,
			objectRef,
			objectVersion,
		};
	} catch {
		return { ref, status: "pending", detail: `structured check record object ref cannot be resolved: ${objectRef}` };
	}
}

function assessEvidenceRef(paths: StoragePaths, ref: string): EvidenceRefAssessment {
	if (/^https?:\/\//i.test(ref)) {
		return { ref, status: "pending", detail: "URL references cannot be verified locally (pending)" };
	}
	if (/^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(ref)) {
		return { ref, status: "pending", detail: "result pointer is not a machine-check output (pending)" };
	}
	const read = readBoundedEvidence(paths, ref);
	if (!read.ok) return { ref, status: read.status, detail: read.detail };
	const contentHash = `sha256:${sha256Bytes(read.text)}`;
	return { ...evaluateStructuredCheck(paths, ref, read.text), contentHash };
}

export function assessRecordEvidence(
	paths: StoragePaths,
	input: { readonly verified: string; readonly evidenceRefs: readonly string[] },
): EvidenceAssessment {
	if (input.verified !== "machine-checked") {
		return { status: "unverified", detail: "not machine-checked", checks: [], warnings: [] };
	}
	const refs = input.evidenceRefs ?? [];
	if (refs.length === 0) {
		return {
			status: "pending",
			detail: "machine-checked requires evidenceRefs to a readable same-version check record",
			checks: [],
			warnings: ["machine-checked without evidenceRefs; evidence pending"],
		};
	}
	const checks = refs.map((ref) => assessEvidenceRef(paths, ref));
	const byStatus = (status: EvidenceStatus) => checks.filter((check) => check.status === status);
	const warnings = checks
		.filter((check) => check.status !== "passed" && check.status !== "failed")
		.map((check) => `${check.ref}: ${check.status} (${check.detail})`);
	let status: EvidenceStatus;
	let chosen: EvidenceRefAssessment;
	if (byStatus("failed").length > 0) {
		status = "failed";
		chosen = byStatus("failed")[0];
	} else if (byStatus("passed").length > 0) {
		status = "passed";
		chosen = byStatus("passed")[0];
	} else if (byStatus("stale").length > 0) {
		status = "stale";
		chosen = byStatus("stale")[0];
	} else if (byStatus("missing").length > 0) {
		status = "missing";
		chosen = byStatus("missing")[0];
	} else if (byStatus("ran").length > 0) {
		status = "ran";
		chosen = byStatus("ran")[0];
	} else {
		status = "pending";
		chosen = checks[0];
	}
	return {
		status,
		detail: chosen.detail,
		checks,
		warnings,
		...(chosen.scope !== undefined ? { scope: chosen.scope } : {}),
		...(chosen.method !== undefined ? { method: chosen.method } : {}),
		...(chosen.verdict !== undefined ? { verdict: chosen.verdict } : {}),
	};
}

export function machineCheckedEvidenceEstablished(assessment: EvidenceAssessment): boolean {
	return assessment.status === "passed" || assessment.status === "failed";
}

/** Throw the frozen R2 error when a new machine-checked request lacks valid evidence. */
export function requireMachineCheckedEvidence(assessment: EvidenceAssessment): void {
	if (machineCheckedEvidenceEstablished(assessment)) return;
	throw new WorkflowOperationError(
		"INVALID_INPUT",
		`machine-checked requires valid same-version check evidence (status=${assessment.status}: ${assessment.detail}); save with verified="unverified" if the check is not established`,
		{ evidenceStatus: assessment.status },
	);
}
