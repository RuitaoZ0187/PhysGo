// PURE derivation proof validation (structure + explicit user marker only).
//
// No CAS / symbolic proof engine and no acceptance: validation never grants
// acceptance and a "pass" verdict without a user marker is invalid. AI markers
// and acceptance declarations fail closed. Persistence of a proof report happens
// in review.ts only after this validation succeeds.

export const DERIVATION_PROOF_VERDICTS = ["inconclusive", "fail", "pass"] as const;

export type DerivationProofVerdict = (typeof DERIVATION_PROOF_VERDICTS)[number];

export type DerivationProofEffectiveVerdict = DerivationProofVerdict | "invalid";

export const DERIVATION_PROOF_REQUIREMENTS = ["claim", "steps", "assumptions", "limits", "verdict"] as const;

export const DERIVATION_PROOF_LIMITS = {
	maxClaimChars: 4000,
	maxListItems: 128,
	maxListItemChars: 2000,
	maxSummaryChars: 4000,
} as const;

export interface DerivationProofValidation {
	readonly valid: boolean;
	readonly accepted: false;
	readonly advisory: true;
	readonly verdict: DerivationProofEffectiveVerdict;
	readonly declaredVerdict: string | null;
	readonly userApproved: boolean;
	readonly proofUserApproved: boolean;
	readonly approvalMarker: "user" | "ai" | null;
	readonly errors: readonly string[];
	readonly warnings: readonly string[];
	readonly requirements: readonly string[];
	readonly claim: string | null;
	readonly steps: readonly string[];
	readonly assumptions: readonly string[];
	readonly limits: readonly string[];
	readonly uncovered: readonly string[];
	readonly exemptions: readonly string[];
}

type PlainRecord = Record<string, unknown>;

const PLACEHOLDER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|待补|待定|占位|未填写|\.{3,}|…+)$/i;

const PROOF_INPUT_KEYS = new Set([
	"claim",
	"steps",
	"assumptions",
	"limits",
	"verdict",
	"uncovered",
	"exemptions",
	"proofMarker",
	"approvalMarker",
	"approvedBy",
	"approved_by",
	"userApproved",
	"user_approved",
	"approval",
	"nodeKind",
	"node_kind",
	"advisory",
	"acceptance",
	"accepted",
	"mode",
	"summary",
]);

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDefined(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function stripBullet(line: string): string {
	return line
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
		.trim();
}

function isPlaceholderText(value: string): boolean {
	const cleaned = stripBullet(value)
		.toLowerCase()
		.replace(/[。.!！?？:：]+$/g, "")
		.trim();
	return cleaned.length === 0 || PLACEHOLDER_PATTERN.test(cleaned);
}

function parseProofList(
	raw: unknown,
	field: string,
	options: { readonly required: boolean; readonly allowEmpty: boolean },
	errors: string[],
): string[] {
	if (raw === undefined) {
		if (options.required) errors.push(`missing required proof field: ${field}`);
		return [];
	}
	if (typeof raw !== "string" && !Array.isArray(raw)) {
		errors.push(`proof field ${field} must be a string or string array`);
		return [];
	}
	const rawItems: unknown[] = typeof raw === "string" ? [raw] : raw;
	const values: string[] = [];
	for (const item of rawItems) {
		if (typeof item !== "string") {
			errors.push(`proof field ${field} entries must be strings`);
			continue;
		}
		if (item.includes("\u0000")) {
			errors.push(`proof field ${field} must not contain NUL`);
			continue;
		}
		for (const rawLine of item.split(/\r?\n/)) {
			const stripped = stripBullet(rawLine);
			if (stripped.length === 0) continue;
			if (isPlaceholderText(stripped)) {
				errors.push(`proof field ${field} is placeholder-only`);
				continue;
			}
			if (stripped.length > DERIVATION_PROOF_LIMITS.maxListItemChars) {
				errors.push(`proof field ${field} entry exceeds ${DERIVATION_PROOF_LIMITS.maxListItemChars} chars`);
				continue;
			}
			values.push(stripped);
		}
	}
	if (values.length > DERIVATION_PROOF_LIMITS.maxListItems) {
		errors.push(`proof field ${field} exceeds ${DERIVATION_PROOF_LIMITS.maxListItems} items`);
	}
	if (!options.allowEmpty && values.length === 0 && !errors.some((error) => error.includes(`proof field ${field}`))) {
		errors.push(`proof field ${field} must contain at least one entry`);
	}
	return values;
}

function normalizeApprover(raw: string): "user" | "ai" | "invalid" {
	const normalized = raw.trim().toLowerCase();
	if (
		/(?:^|[\s:_-])(ai|assistant|model|agent|bot|llm)(?:$|[\s:_-])/.test(normalized) ||
		normalized.includes("模型") ||
		normalized.includes("助手")
	) {
		return "ai";
	}
	if (
		/(?:^|[\s:_-])(user|human|approved)(?:$|[\s:_-])/.test(normalized) ||
		normalized.includes("用户") ||
		normalized.includes("人工") ||
		normalized === "explicit_user" ||
		normalized === "user-approved" ||
		normalized === "user_approved"
	) {
		return "user";
	}
	return "invalid";
}

function normalizeApprovalStatus(raw: string): "approved" | "pending" | "rejected" | "invalid" {
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收")) return "invalid";
	if (["approved", "approve", "批准", "已批准"].includes(normalized)) return "approved";
	if (["pending", "pending_user", "pending-user", "draft", "awaiting", "待批准", "草稿"].includes(normalized)) {
		return "pending";
	}
	if (["rejected", "reject", "拒绝", "已拒绝"].includes(normalized)) return "rejected";
	return "invalid";
}

function parseProofApproval(
	input: PlainRecord,
	errors: string[],
	warnings: string[],
): { readonly marker: "user" | "ai" | null; readonly markerPresent: boolean } {
	let approver: "user" | "ai" | "invalid" | undefined;
	let userFlag: boolean | undefined;
	let approvalStatus: string | undefined;
	const markerKeys = ["proofMarker", "approvalMarker", "approvedBy", "approved_by"].filter((key) =>
		hasDefined(input, key),
	);
	if (markerKeys.length > 1) {
		const values = markerKeys.map((key) => input[key]);
		const normalized = values.map((value) => (typeof value === "string" ? normalizeApprover(value) : "invalid"));
		if (normalized.some((value) => value !== normalized[0])) {
			errors.push("conflicting proof approval marker aliases");
			return { marker: null, markerPresent: false };
		}
	}
	if (markerKeys.length > 0) {
		const raw = input[markerKeys[0]];
		if (typeof raw !== "string" || raw.trim().length === 0) {
			errors.push("proof approval marker must be a non-empty string (user|ai)");
		} else {
			approver = normalizeApprover(raw);
			if (approver === "invalid") errors.push(`unsupported proof approver: ${raw}`);
		}
	}
	const flagKeys = ["userApproved", "user_approved"].filter((key) => hasDefined(input, key));
	if (flagKeys.length > 1) errors.push("duplicate userApproved aliases");
	if (flagKeys.length > 0) {
		const raw = input[flagKeys[0]];
		if (typeof raw !== "boolean") errors.push("proof userApproved must be a boolean");
		else userFlag = raw;
	}
	if (hasDefined(input, "approval")) {
		const rawApproval = input.approval;
		if (!isPlainRecord(rawApproval)) {
			errors.push("proof approval must be an object");
		} else {
			const allowedKeys = new Set([
				"status",
				"approvedBy",
				"approved_by",
				"approvalMarker",
				"proofMarker",
				"userApproved",
				"user_approved",
			]);
			for (const key of Object.keys(rawApproval)) {
				if (!allowedKeys.has(key)) errors.push(`unsupported proof approval field: ${key}`);
			}
			if (hasDefined(rawApproval, "status")) {
				if (typeof rawApproval.status !== "string" || rawApproval.status.trim().length === 0) {
					errors.push("proof approval.status must be a non-empty string");
				} else {
					approvalStatus = rawApproval.status.trim();
				}
			}
			const objMarkerKeys = ["approvalMarker", "proofMarker", "approvedBy", "approved_by"].filter((key) =>
				hasDefined(rawApproval, key),
			);
			if (objMarkerKeys.length > 0) {
				const raw = rawApproval[objMarkerKeys[0]];
				if (typeof raw !== "string" || raw.trim().length === 0) {
					errors.push("proof approval.approvedBy must be a non-empty string");
				} else {
					const normalized = normalizeApprover(raw);
					if (normalized === "invalid") errors.push(`unsupported proof approver: ${raw}`);
					else if (approver !== undefined && approver !== normalized) {
						errors.push("conflicting proof approver declarations");
					} else {
						approver = normalized;
					}
				}
			}
			const objFlagKeys = ["userApproved", "user_approved"].filter((key) => hasDefined(rawApproval, key));
			if (objFlagKeys.length > 0) {
				const raw = rawApproval[objFlagKeys[0]];
				if (typeof raw !== "boolean") errors.push("proof approval.userApproved must be a boolean");
				else if (userFlag !== undefined && userFlag !== raw) {
					errors.push("conflicting proof userApproved declarations");
				} else {
					userFlag = raw;
				}
			}
		}
	}
	if (approvalStatus !== undefined) {
		const normalized = normalizeApprovalStatus(approvalStatus);
		if (normalized === "invalid") {
			if (approvalStatus.toLowerCase().includes("accept") || approvalStatus.includes("验收")) {
				errors.push("proof approval must not declare acceptance");
			} else {
				errors.push(`unsupported proof approval status: ${approvalStatus}`);
			}
		} else if (normalized === "approved") {
			if (approver !== "user" && userFlag !== true) {
				errors.push("proof approval status approved requires approvedBy: user or userApproved: true");
			}
		} else if (approver === "user" || userFlag === true) {
			errors.push("proof user approval marker conflicts with non-approved approval status");
		}
	}
	if (approver === "ai") {
		errors.push("proof approval marker cannot be ai (AI cannot self-approve proof pass)");
	}
	const markerPresent = approver === "user" || userFlag === true;
	if (markerPresent && approvalStatus !== undefined) {
		const normalized = normalizeApprovalStatus(approvalStatus);
		if (normalized !== "approved") {
			warnings.push("proof user approval marker conflicts with non-approved status");
		}
	}
	return {
		marker: approver === "ai" ? "ai" : markerPresent ? "user" : null,
		markerPresent: markerPresent && approver !== "ai",
	};
}

/** Pure minimal proof validation; pass verdict requires an explicit user marker. */
export function validateDerivationProof(input: unknown): DerivationProofValidation {
	const errors: string[] = [];
	const warnings: string[] = [];
	const baseInvalid = (declaredVerdict: string | null = null): DerivationProofValidation => ({
		valid: false,
		accepted: false,
		advisory: true,
		verdict: "invalid",
		declaredVerdict,
		userApproved: false,
		proofUserApproved: false,
		approvalMarker: null,
		errors,
		warnings,
		requirements: [...DERIVATION_PROOF_REQUIREMENTS],
		claim: null,
		steps: [],
		assumptions: [],
		limits: [],
		uncovered: [],
		exemptions: [],
	});
	if (!isPlainRecord(input)) {
		errors.push("derivation proof input must be an object");
		return baseInvalid();
	}
	for (const key of Object.keys(input)) {
		if (key === "accepted" || key === "acceptance" || key === "accept") {
			if (input[key] !== false) {
				errors.push("proof record must not declare acceptance; validation never writes acceptance");
			}
			continue;
		}
		if (!PROOF_INPUT_KEYS.has(key)) errors.push(`unsupported proof field: ${key}`);
	}
	if (hasDefined(input, "advisory") && input.advisory !== true) {
		errors.push("proof report must be advisory: true");
	}
	const nodeKindValue = input.nodeKind ?? input.node_kind;
	if (nodeKindValue !== undefined) {
		if (typeof nodeKindValue !== "string" || nodeKindValue.trim().length === 0) {
			errors.push("proof nodeKind must be a non-empty string");
		} else if (nodeKindValue !== "derivation") {
			errors.push(`derivation proof requires node type derivation, got ${nodeKindValue}`);
		}
	}

	let claim: string | null = null;
	if (!hasDefined(input, "claim")) errors.push("missing required proof field: claim");
	else if (typeof input.claim !== "string") errors.push("proof field claim must be a string");
	else if (input.claim.includes("\u0000")) errors.push("proof field claim must not contain NUL");
	else if (input.claim.trim().length === 0) errors.push("proof field claim must be non-empty");
	else if (isPlaceholderText(input.claim)) errors.push("proof field claim is placeholder-only");
	else if (input.claim.length > DERIVATION_PROOF_LIMITS.maxClaimChars) {
		errors.push(`proof field claim exceeds ${DERIVATION_PROOF_LIMITS.maxClaimChars} chars`);
	} else {
		claim = input.claim.trim();
	}

	const steps = parseProofList(input.steps, "steps", { required: true, allowEmpty: false }, errors);
	const assumptions = parseProofList(input.assumptions, "assumptions", { required: true, allowEmpty: true }, errors);
	const limits = parseProofList(input.limits, "limits", { required: true, allowEmpty: true }, errors);
	const uncovered = parseProofList(input.uncovered, "uncovered", { required: false, allowEmpty: true }, errors);
	const exemptions = parseProofList(input.exemptions, "exemptions", { required: false, allowEmpty: true }, errors);
	if (assumptions.length === 0 && hasDefined(input, "assumptions")) {
		warnings.push("proof declares no assumptions");
	}
	if (limits.length === 0 && hasDefined(input, "limits")) {
		warnings.push("proof declares no limits");
	}

	let declaredVerdict: string | null = null;
	let verdict: DerivationProofEffectiveVerdict = "invalid";
	if (!hasDefined(input, "verdict")) {
		errors.push("missing required proof field: verdict");
	} else if (typeof input.verdict !== "string") {
		errors.push("proof field verdict must be a string");
	} else {
		declaredVerdict = input.verdict;
		const normalized = input.verdict.trim().toLowerCase();
		if (normalized.includes("accept") || normalized.includes("验收")) {
			errors.push("proof verdict must not declare acceptance; only inconclusive, fail, or pass");
		} else if (!(DERIVATION_PROOF_VERDICTS as readonly string[]).includes(normalized)) {
			errors.push(`unsupported proof verdict: ${input.verdict}; expected inconclusive, fail, or pass`);
		} else {
			verdict = normalized as DerivationProofVerdict;
		}
	}

	const approval = parseProofApproval(input, errors, warnings);
	if (declaredVerdict !== null && verdict !== "invalid") {
		if (verdict === "pass" && !approval.markerPresent) {
			errors.push(
				"pass verdict requires explicit user approval marker (proofMarker: user, approvedBy: user, or userApproved: true)",
			);
		}
		if (verdict !== "pass" && approval.markerPresent) {
			warnings.push("proof user approval marker is ignored for non-pass verdict");
		}
	}
	const valid = errors.length === 0;
	const effectiveVerdict: DerivationProofEffectiveVerdict = valid ? (verdict as DerivationProofVerdict) : "invalid";
	if (valid && effectiveVerdict === "pass" && approval.markerPresent) {
		warnings.push("proof pass is user-marker validated only; acceptance requires a separate confirmed close");
	}
	const userApproved = valid && effectiveVerdict === "pass" && approval.markerPresent;
	return {
		valid,
		accepted: false,
		advisory: true,
		verdict: effectiveVerdict,
		declaredVerdict,
		userApproved,
		proofUserApproved: userApproved,
		approvalMarker: approval.marker,
		errors,
		warnings,
		requirements: [...DERIVATION_PROOF_REQUIREMENTS],
		claim,
		steps,
		assumptions,
		limits,
		uncovered,
		exemptions,
	};
}
