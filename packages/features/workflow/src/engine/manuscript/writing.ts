// tex-write operations: brief / draft / section with writing-kit provenance,
// explicit target paths, backup + atomic write + readback and confirmation.

import { WorkflowOperationError } from "../contracts/ports.ts";

import { sha256Hex } from "../storage/index.ts";

import {
	isManuscriptDepth,
	isManuscriptMode,
	MAIN_BRIEF_PATH,
	MAIN_TEX_PATH,
	MANUSCRIPT_BRIEF_SCHEMA_VERSION,
	type ManuscriptDepth,
	type ManuscriptMode,
} from "./constants.ts";

import {
	computeBaseStateHash,
	computeDigestOf,
	defaultPhaseWorkPath,
	type ManuscriptContext,
	readTextSafe,
	validateManuscriptTargetPath,
} from "./paths.ts";

import { makePreparedOperation, type PreparedManuscriptOperation } from "./prepared.ts";

import { commitManuscriptWrites } from "./storage.ts";

import { composeSectionFromKit, WRITING_KIT_PROVENANCE, writingKitCommentLine } from "./writing-kit.ts";

const MAX_WRITE_BYTES = 1_048_576;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const TEXT_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const SECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseMode(payload: Record<string, unknown>): ManuscriptMode {
	if (payload.mode === undefined) return "manuscript";
	if (!isManuscriptMode(payload.mode)) {
		throw new WorkflowOperationError("INVALID_INPUT", "mode must be one of report|tutorial|note|manuscript", {
			field: "mode",
		});
	}
	return payload.mode;
}

function parseDepth(payload: Record<string, unknown>): ManuscriptDepth {
	if (payload.depth === undefined) return "standard";
	if (!isManuscriptDepth(payload.depth)) {
		throw new WorkflowOperationError("INVALID_INPUT", "depth must be one of quick|standard|deep", {
			field: "depth",
		});
	}
	return payload.depth;
}

function parseTitle(value: unknown, field = "title"): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a string`, { field });
	}
	if (CONTROL_CHAR_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} contains control characters`, { field });
	}
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be 1..200 characters`, { field });
	}
	return trimmed;
}

function normalizeIntakeValue(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") {
		if (TEXT_CONTROL_PATTERN.test(value)) {
			throw new WorkflowOperationError("INVALID_INPUT", `intake ${label} contains control characters`);
		}
		const trimmed = value.trim();
		if (trimmed.length === 0) return undefined;
		if (trimmed.length > 4_000) {
			throw new WorkflowOperationError("INVALID_INPUT", `intake ${label} exceeds 4000 characters`);
		}
		return trimmed;
	}
	if (Array.isArray(value)) {
		const parts = value.map((item, index) => {
			if (typeof item !== "string") {
				throw new WorkflowOperationError("INVALID_INPUT", `intake ${label}[${index}] must be a string`);
			}
			return normalizeIntakeValue(item, `${label}[${index}]`) ?? "";
		});
		const joined = parts.filter((part) => part.length > 0).join("; ");
		return joined.length > 0 ? joined.slice(0, 4_000) : undefined;
	}
	throw new WorkflowOperationError("INVALID_INPUT", `intake ${label} must be a string or string[]`);
}

const INTAKE_KEY_MAP: Readonly<Record<string, string>> = {
	objective: "objective",
	goal: "objective",
	target: "objective",
	purpose: "objective",
	目标: "objective",
	scope: "scope",
	范围: "scope",
	audience: "audience",
	readers: "audience",
	reader: "audience",
	读者: "audience",
	venue: "venue",
	materials: "materials",
	assets: "materials",
	sourceMaterials: "materials",
	素材: "materials",
	forbiddenChanges: "forbiddenChanges",
	forbidden: "forbiddenChanges",
	doNotChange: "forbiddenChanges",
	constraints: "forbiddenChanges",
	禁止改动项: "forbiddenChanges",
	禁止改动: "forbiddenChanges",
	notes: "notes",
	备注: "notes",
};

function parseIntake(value: unknown): Readonly<Record<string, string>> | null {
	if (value === undefined) return null;
	if (typeof value === "string") {
		const text = normalizeIntakeValue(value, "text");
		return text !== undefined ? { objective: text } : null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "intake must be a string or object", { field: "intake" });
	}
	const out: Record<string, string> = {};
	for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
		const label = INTAKE_KEY_MAP[rawKey] ?? rawKey;
		const normalized = normalizeIntakeValue(rawValue, label);
		if (normalized !== undefined) out[label] = normalized;
	}
	return Object.keys(out).length > 0 ? out : null;
}

function renderIntakeBrief(input: {
	readonly title: string;
	readonly mode: ManuscriptMode;
	readonly depth: ManuscriptDepth;
	readonly intake: Readonly<Record<string, string>> | null;
	readonly brief: string;
}): string {
	if (input.brief.trim().length > 0) return input.brief.replace(/\r\n?/g, "\n").trimEnd();
	if (input.intake === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "write_brief requires brief or intake");
	}
	const lines: string[] = [`# ${input.title}`, "", `Mode: ${input.mode} · Depth: ${input.depth}`, ""];
	const labels: Readonly<Record<string, string>> = {
		objective: "Objective / 目标",
		scope: "Scope / 范围",
		audience: "Audience / 读者",
		venue: "Venue",
		materials: "Materials / 素材",
		forbiddenChanges: "Forbidden changes / 禁止改动项",
		notes: "Notes / 备注",
	};
	for (const [key, label] of Object.entries(labels)) {
		const value = input.intake[key];
		if (value !== undefined && value.length > 0) {
			lines.push(`## ${label}`, "", value, "");
		}
	}
	for (const [key, value] of Object.entries(input.intake)) {
		if (labels[key] !== undefined) continue;
		lines.push(`## ${key}`, "", value, "");
	}
	if (input.depth === "quick") {
		lines.push("## Quick plan", "", "- Draft concise sections; preserve citations/numbers/units.", "");
	} else if (input.depth === "standard") {
		lines.push(
			"## Checklist",
			"",
			"- Confirm conclusion strength, figures/tables, numbers/units and citations.",
			"- Keep terminology consistent with the glossary; report gaps instead of guessing.",
			"",
		);
	} else {
		lines.push(
			"## Deep checklist",
			"",
			"- Outline sections and evidence chain (claim -> source -> data/derivation -> figure/table).",
			"- Record assumptions, approximation order, validity range and unresolved limits.",
			"- Verify citation keys/reference labels, table column/unit consistency and report numbers.",
			"- Run deterministic review/audit after drafting; compile and visual review remain explicit boundaries.",
			"",
		);
	}
	return lines.join("\n").trimEnd();
}

function wrapProvenanceHeader(text: string, extension: ".tex" | ".md", extraLines: readonly string[]): string {
	const comment = writingKitCommentLine();
	if (extension === ".tex") {
		const header = [`% ${comment}`, ...extraLines.map((line) => `% ${line}`)];
		return `${header.join("\n")}\n\n${text.trimEnd()}\n`;
	}
	const header = [`<!-- ${comment}`, ...extraLines.map((line) => `    ${line}`), "-->"];
	return `${header.join("\n")}\n\n${text.trimEnd()}\n`;
}

function parseExpectedHash(value: unknown): string | null {
	if (value === undefined) return null;
	if (typeof value !== "string" || value.length === 0 || value.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", "expectedHash must be a bounded string", {
			field: "expectedHash",
		});
	}
	return value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
}

function assertExpectedHash(existing: string | null, expectedHash: string | null, path: string): void {
	if (expectedHash === null) return;
	const actual = existing === null ? null : sha256Hex(existing);
	if (actual !== expectedHash) {
		throw new WorkflowOperationError("CONFLICT", "expectedHash does not match current target file", {
			path,
			expected: expectedHash,
			actual,
		});
	}
}

function extensionForWrite(path: string): ".tex" | ".md" {
	return path.toLowerCase().endsWith(".md") ? ".md" : ".tex";
}

function requireContentText(value: unknown, field = "content"): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a non-empty string`, { field });
	}
	if (value.includes("\u0000") || TEXT_CONTROL_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} contains forbidden control characters`, { field });
	}
	if (Buffer.byteLength(value, "utf8") > MAX_WRITE_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${MAX_WRITE_BYTES} bytes`, { field });
	}
	return value.replace(/\r\n?/g, "\n");
}

function phaseIdOf(payload: Record<string, unknown>): string | undefined {
	return typeof payload.phaseId === "string" && payload.phaseId.length > 0 ? payload.phaseId : undefined;
}

interface WritePlan {
	readonly action: "write_brief" | "write_draft" | "write_section";
	readonly path: string;
	readonly content: string;
	readonly existing: string | null;
	readonly mode: ManuscriptMode;
	readonly depth: ManuscriptDepth;
	readonly title: string;
	readonly section?: {
		readonly sectionId: string;
		readonly title: string;
		readonly contentSha256: string;
		readonly provenance: typeof WRITING_KIT_PROVENANCE;
	};
	readonly briefSource?: string;
}

function previewForWrites(ctx: ManuscriptContext, plan: WritePlan) {
	const baseStateHash = computeBaseStateHash(ctx, [plan.path]);
	const previewDigest = computeDigestOf({
		action: plan.action,
		path: plan.path,
		mode: plan.mode,
		depth: plan.depth,
		title: plan.title,
		contentSha256: `sha256:${sha256Hex(plan.content)}`,
		section: plan.section?.sectionId ?? null,
		baseStateHash,
	});
	const changed = plan.existing !== plan.content;
	const summary = changed
		? `${plan.action} ${plan.mode}/${plan.depth} -> ${plan.path} (${Buffer.byteLength(plan.content, "utf8")} bytes; writing-kit ${WRITING_KIT_PROVENANCE.sha256.slice(0, 18)}…; overwrite creates backup)`
		: `${plan.action} ${plan.mode}/${plan.depth} -> ${plan.path}: unchanged (0 writes)`;
	return {
		preview: { previewDigest, baseStateHash, summary },
		confirmExtra: changed
			? `Writes ${plan.path} with backup/atomic/readback; phase reports never replace the main manuscript automatically and no acceptance is written.`
			: undefined,
	};
}

function applyWritePlan(ctx: ManuscriptContext, plan: WritePlan) {
	const changed = plan.existing !== plan.content;
	const commit = changed
		? commitManuscriptWrites(ctx, [{ relativePath: plan.path, content: plan.content, mode: 0o644 }], {
				action: plan.action,
				reason: "tex-write",
			})
		: { changed: false, files: [], readBackOk: true as const };
	const data = {
		changed: commit.changed,
		path: plan.path,
		targetPath: plan.path,
		mode: plan.mode,
		depth: plan.depth,
		title: plan.title,
		contentSha256: `sha256:${sha256Hex(plan.content)}`,
		bytes: Buffer.byteLength(plan.content, "utf8"),
		writingKit: WRITING_KIT_PROVENANCE,
		...(plan.section !== undefined ? { section: plan.section } : {}),
		...(plan.briefSource !== undefined ? { briefSource: plan.briefSource } : {}),
		...(commit.changed && "backupRef" in commit && commit.backupRef !== undefined
			? { backupRef: commit.backupRef, backupId: commit.backupId }
			: {}),
		files: commit.files,
		readBackOk: true as const,
		advisory: true as const,
		acceptance: false as const,
	};
	return commit.changed
		? { ok: true as const, outcome: "committed" as const, data }
		: { ok: true as const, outcome: "read_only" as const, data };
}

export function prepareWriteBrief(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	const phaseId = phaseIdOf(payload);
	const mode = parseMode(payload);
	const depth = parseDepth(payload);
	const title = parseTitle(payload.title) ?? "Manuscript brief";
	const intake = parseIntake(payload.intake);
	const briefText = typeof payload.brief === "string" ? payload.brief : "";
	if (briefText.length > MAX_WRITE_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", "brief exceeds maximum size");
	}
	if (payload.brief !== undefined && typeof payload.brief !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "brief must be a string");
	}
	const renderedBrief = renderIntakeBrief({ title, mode, depth, intake, brief: briefText });
	const rawPath =
		payload.path ?? (phaseId !== undefined ? defaultPhaseWorkPath(ctx, phaseId, "main.brief.md") : MAIN_BRIEF_PATH);
	const path = validateManuscriptTargetPath(ctx, rawPath, {
		...(phaseId !== undefined ? { phaseId } : {}),
		allowedExtensions: [".md", ".tex"],
	});
	const expectedHash = parseExpectedHash(payload.expectedHash);
	const existing = readTextSafe(ctx, path, { allowMissing: true, maxBytes: MAX_WRITE_BYTES });
	assertExpectedHash(existing, expectedHash, path);
	const ext = extensionForWrite(path);
	const content = wrapProvenanceHeader(renderedBrief, ext, [
		`${MANUSCRIPT_BRIEF_SCHEMA_VERSION} mode=${mode} depth=${depth} title=${title}`,
		...(intake !== null ? [`intake=${Object.keys(intake).sort().join(",")}`] : []),
	]);
	return makePreparedOperation<WritePlan>(
		ctx,
		"write_brief",
		() => {
			const plan: WritePlan = {
				action: "write_brief",
				path,
				content,
				existing,
				mode,
				depth,
				title,
				...(intake !== null ? { briefSource: Object.keys(intake).sort().join(",") } : {}),
			};
			const preview = previewForWrites(ctx, plan);
			return {
				preview: preview.preview,
				...(preview.confirmExtra !== undefined ? { confirmExtra: preview.confirmExtra } : {}),
				plan,
			};
		},
		(plan) => applyWritePlan(ctx, plan) as never,
	);
}

export function prepareWriteDraft(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	const phaseId = phaseIdOf(payload);
	const mode = parseMode(payload);
	const depth = parseDepth(payload);
	const title = parseTitle(payload.title) ?? "Untitled manuscript";
	const contentBody = requireContentText(payload.content, "content");
	const rawPath =
		payload.path ?? (phaseId !== undefined ? defaultPhaseWorkPath(ctx, phaseId, "draft.tex") : MAIN_TEX_PATH);
	const path = validateManuscriptTargetPath(ctx, rawPath, {
		...(phaseId !== undefined ? { phaseId } : {}),
		allowedExtensions: [".tex", ".md"],
	});
	const expectedHash = parseExpectedHash(payload.expectedHash);
	const existing = readTextSafe(ctx, path, { allowMissing: true, maxBytes: MAX_WRITE_BYTES });
	assertExpectedHash(existing, expectedHash, path);
	const briefNote = typeof payload.brief === "string" ? payload.brief.trim().slice(0, 500) : undefined;
	const content = wrapProvenanceHeader(contentBody, extensionForWrite(path), [
		`mode=${mode} depth=${depth} title=${title}`,
		...(briefNote !== undefined && briefNote.length > 0 ? [`brief=${briefNote.replace(/\s+/g, " ")}`] : []),
	]);
	return makePreparedOperation<WritePlan>(
		ctx,
		"write_draft",
		() => {
			const plan: WritePlan = {
				action: "write_draft",
				path,
				content,
				existing,
				mode,
				depth,
				title,
			};
			const preview = previewForWrites(ctx, plan);
			return {
				preview: preview.preview,
				...(preview.confirmExtra !== undefined ? { confirmExtra: preview.confirmExtra } : {}),
				plan,
			};
		},
		(plan) => applyWritePlan(ctx, plan) as never,
	);
}

export function prepareWriteSection(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	const phaseId = phaseIdOf(payload);
	const mode = parseMode(payload);
	const depth = parseDepth(payload);
	const rawSection = payload.section;
	if (typeof rawSection !== "string" || !SECTION_ID_PATTERN.test(rawSection)) {
		throw new WorkflowOperationError("INVALID_INPUT", "section must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}", {
			field: "section",
		});
	}
	const sectionId = rawSection;
	const title = parseTitle(payload.title) ?? sectionId;
	const contentBody = requireContentText(payload.content, "content");
	const notes =
		payload.notes === undefined
			? undefined
			: typeof payload.notes === "string" && payload.notes.trim().length === 0
				? ""
				: requireContentText(payload.notes, "notes");
	const composedResult = composeSectionFromKit({
		sectionId,
		title,
		content: contentBody,
		...(notes !== undefined ? { notes } : {}),
	});
	if (!composedResult.ok) {
		throw new WorkflowOperationError(
			composedResult.error.code,
			composedResult.error.message,
			composedResult.error.details,
		);
	}
	const composed = composedResult.data;
	const rawPath =
		payload.path ??
		(phaseId !== undefined
			? defaultPhaseWorkPath(ctx, phaseId, `section-${sectionId}.tex`)
			: `project/sections/${sectionId}.tex`);
	const path = validateManuscriptTargetPath(ctx, rawPath, {
		...(phaseId !== undefined ? { phaseId } : {}),
		allowedExtensions: [".tex"],
	});
	const expectedHash = parseExpectedHash(payload.expectedHash);
	const existing = readTextSafe(ctx, path, { allowMissing: true, maxBytes: MAX_WRITE_BYTES });
	assertExpectedHash(existing, expectedHash, path);
	const startMarker = `% section: ${sectionId}`;
	const endMarker = `% end-section: ${sectionId}`;
	let nextContent = composed.content;
	if (existing !== null) {
		const startIdx = existing.indexOf(startMarker);
		if (startIdx >= 0) {
			const endIdx = existing.indexOf(endMarker, startIdx);
			if (endIdx >= 0) {
				const endLineEnd = existing.indexOf("\n", endIdx);
				const after = endLineEnd >= 0 ? endLineEnd + 1 : existing.length;
				nextContent = `${existing.slice(0, startIdx)}${composed.content.trimEnd()}\n${endMarker}\n${existing.slice(after)}`;
			} else {
				const dedicated =
					path.includes("/sections/") ||
					path.toLowerCase().endsWith(`/${sectionId}.tex`) ||
					existing.trimStart().startsWith(startMarker);
				if (dedicated) {
					nextContent = `${composed.content.trimEnd()}\n${endMarker}\n`;
				} else {
					nextContent = `${existing.trimEnd()}\n\n${composed.content.trimEnd()}\n${endMarker}\n`;
				}
			}
		} else {
			const dedicated = path.includes("/sections/") && path.toLowerCase().endsWith(`/${sectionId}.tex`);
			if (dedicated) {
				nextContent = `${composed.content.trimEnd()}\n${endMarker}\n`;
			} else {
				nextContent = `${existing.trimEnd()}\n\n${composed.content.trimEnd()}\n${endMarker}\n`;
			}
		}
	}
	return makePreparedOperation<WritePlan>(
		ctx,
		"write_section",
		() => {
			const plan: WritePlan = {
				action: "write_section",
				path,
				content: nextContent,
				existing,
				mode,
				depth,
				title,
				section: {
					sectionId: composed.sectionId,
					title: composed.title,
					contentSha256: composed.contentSha256,
					provenance: composed.provenance,
				},
			};
			const preview = previewForWrites(ctx, plan);
			return {
				preview: preview.preview,
				...(preview.confirmExtra !== undefined ? { confirmExtra: preview.confirmExtra } : {}),
				plan,
			};
		},
		(plan) => applyWritePlan(ctx, plan) as never,
	);
}
