// Bundled writing-kit assets with provenance and deterministic composition.
//
// Assets are bundled constants (no network/environment lookup) whose sha256 is
// computed from content; a validated kit carries per-asset and aggregate
// provenance. Composition renders the section skeleton with explicit values
// and rejects unresolved placeholders / placeholder-only content.

import { WorkflowOperationError, type WorkflowResult } from "../contracts/ports.ts";

import { fail, failFromError, failResult, okRead } from "../result.ts";

import { canonicalJson, sha256Hex } from "../storage/index.ts";

export const WRITING_KIT_PROVENANCE_SCHEMA_VERSION = "pg-writing-kit-provenance-1" as const;

export const WRITING_KIT_ID = "workflow-next-writing-kit" as const;

export const WRITING_KIT_VERSION = "1.0.0" as const;

export const WRITING_KIT_SOURCE = "bundled:workflow-next/tex/writing-kit" as const;

export const WRITING_KIT_ASSET_KINDS = ["conventions", "section-skeleton", "translation-checklist"] as const;

export type WritingKitAssetKind = (typeof WRITING_KIT_ASSET_KINDS)[number];

export const WRITING_KIT_LIMITS = {
	maxAssetBytes: 65_536,
	maxAssets: 16,
	maxTitleLength: 200,
	maxSectionContentBytes: 65_536,
	maxRenderedSectionBytes: 262_144,
	maxNotesBytes: 4_000,
	maxExistingFileBytes: 512 * 1024,
	maxPathLength: 500,
} as const;

export interface WritingKitAsset {
	readonly id: string;
	readonly version: string;
	readonly kind: WritingKitAssetKind;
	readonly title: string;
	readonly content: string;
	readonly sha256: string;
}

export interface WritingKitProvenance {
	readonly schemaVersion: typeof WRITING_KIT_PROVENANCE_SCHEMA_VERSION;
	readonly kitId: string;
	readonly version: string;
	readonly source: string;
	readonly sha256: string;
	readonly assets: readonly {
		readonly id: string;
		readonly version: string;
		readonly kind: WritingKitAssetKind;
		readonly sha256: string;
	}[];
}

export interface ValidatedWritingKit {
	readonly id: string;
	readonly version: string;
	readonly source: string;
	readonly sha256: string;
	readonly assets: readonly WritingKitAsset[];
	readonly provenance: WritingKitProvenance;
}

export interface ComposedSection {
	readonly kitId: string;
	readonly kitVersion: string;
	readonly kitSource: string;
	readonly kitSha256: string;
	readonly templateId: string;
	readonly templateVersion: string;
	readonly templateSha256: string;
	readonly sectionId: string;
	readonly title: string;
	readonly content: string;
	readonly contentSha256: string;
	readonly bytes: number;
	readonly provenance: WritingKitProvenance;
	readonly advisory: true;
	readonly acceptance: false;
}

const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const KIT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

const LOCAL_SOURCE_PATTERN = /^(?:local|inline):[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const RESERVED_SOURCE_PREFIXES = ["bundled:", "builtin:", "workflow-next:", "package:"];

const SECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const SECTION_CONTENT_PLACEHOLDERS = new Set(["sectionId", "title", "content", "notes"]);

const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

const MULTI_LINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const PLACEHOLDER_TOKEN_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

const ANY_PLACEHOLDER_RE = /\{\{[^{}]*\}\}/;

const PLACEHOLDER_MARKER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|待补|待定|占位|未填写)(?:\s*[:：].*)?$/i;

const WRITING_CONVENTIONS_CONTENT = `# Writing conventions

- Write substantive, self-contained prose; no placeholder markers such as todo or tbd.
- Preserve citation keys, reference labels, numbers, units and identifiers from the source.
- Keep terminology consistent with the translation glossary; report term conflicts instead of guessing.
- State assumptions, limits and open issues explicitly.
- Keep section structure aligned with the approved outline; do not add or drop environments silently.
- Use plain TeX commands; do not use shell escape or external command execution in the manuscript.
`;

const SECTION_SKELETON_CONTENT = `% section: {{sectionId}}
% title: {{title}}
% notes: {{notes}}

{{content}}
`;

const TRANSLATION_CHECKLIST_CONTENT = `# Translation checklist

- Preserve every citation, reference and label key from the source.
- Keep numeric values, units and percentages unchanged.
- Apply glossary terms consistently and report conflicts in the ledger.
- Keep environment counts and section ordering aligned with the source.
- Verify that no new content was added and no source content was dropped.
- Record remaining gaps in the translation ledger without asserting acceptance.
`;

const BUILTIN_ASSET_DEFINITIONS: readonly {
	readonly id: string;
	readonly version: string;
	readonly kind: WritingKitAssetKind;
	readonly title: string;
	readonly content: string;
}[] = [
	{
		id: "writing-conventions",
		version: "1.0.0",
		kind: "conventions",
		title: "Writing conventions",
		content: WRITING_CONVENTIONS_CONTENT,
	},
	{
		id: "section-skeleton",
		version: "1.0.0",
		kind: "section-skeleton",
		title: "Section skeleton",
		content: SECTION_SKELETON_CONTENT,
	},
	{
		id: "translation-checklist",
		version: "1.0.0",
		kind: "translation-checklist",
		title: "Translation checklist",
		content: TRANSLATION_CHECKLIST_CONTENT,
	},
];

export function computeWritingKitAssetSha(content: string): string {
	return `sha256:${sha256Hex(content)}`;
}

export function computeWritingKitSha(
	assets: readonly {
		readonly id: string;
		readonly version: string;
		readonly kind: string;
		readonly sha256: string;
	}[],
): string {
	const canonical = assets
		.map((asset) => ({
			id: asset.id,
			version: asset.version,
			kind: asset.kind,
			sha256: asset.sha256,
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
	return `sha256:${sha256Hex(canonicalJson(canonical))}`;
}

const BUILTIN_ASSETS: readonly WritingKitAsset[] = Object.freeze(
	BUILTIN_ASSET_DEFINITIONS.map((definition) =>
		Object.freeze({
			...definition,
			sha256: computeWritingKitAssetSha(definition.content),
		}),
	),
);

export const WRITING_KIT_SHA256 = computeWritingKitSha(BUILTIN_ASSETS);

function buildProvenance(
	kitId: string,
	version: string,
	source: string,
	sha256: string,
	assets: readonly WritingKitAsset[],
): WritingKitProvenance {
	return Object.freeze({
		schemaVersion: WRITING_KIT_PROVENANCE_SCHEMA_VERSION,
		kitId,
		version,
		source,
		sha256,
		assets: Object.freeze(
			assets.map((asset) =>
				Object.freeze({
					id: asset.id,
					version: asset.version,
					kind: asset.kind,
					sha256: asset.sha256,
				}),
			),
		),
	});
}

export const WRITING_KIT_PROVENANCE: WritingKitProvenance = buildProvenance(
	WRITING_KIT_ID,
	WRITING_KIT_VERSION,
	WRITING_KIT_SOURCE,
	WRITING_KIT_SHA256,
	BUILTIN_ASSETS,
);

export const WRITING_KIT: ValidatedWritingKit = Object.freeze({
	id: WRITING_KIT_ID,
	version: WRITING_KIT_VERSION,
	source: WRITING_KIT_SOURCE,
	sha256: WRITING_KIT_SHA256,
	assets: BUILTIN_ASSETS,
	provenance: WRITING_KIT_PROVENANCE,
});

const KIT_INPUT_KEYS = new Set(["source", "id", "version", "sha256", "assets"]);

const KIT_ASSET_INPUT_KEYS = new Set(["id", "version", "kind", "title", "content", "sha256"]);

const COMPOSE_INPUT_KEYS = new Set(["kitSource", "sectionId", "title", "content", "notes"]);

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(record: PlainRecord, allowed: ReadonlySet<string>, context: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${context} contains unsupported field: ${key}`, {
				context,
				field: key,
			});
		}
	}
}

function isPlaceholderOnly(text: string): boolean {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return true;
	return lines.every((line) => PLACEHOLDER_MARKER_PATTERN.test(line));
}

function hasPlaceholderLine(text: string): boolean {
	return text.split(/\r?\n/).some((line) => {
		const trimmed = line.trim();
		return trimmed.length > 0 && PLACEHOLDER_MARKER_PATTERN.test(trimmed);
	});
}

function validateLocalKitSource(source: unknown): string {
	if (typeof source !== "string" || source.length === 0 || source.length > 128) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit source must be a bounded string", {
			field: "source",
			reason: "WRITING_KIT_SOURCE_INVALID",
		});
	}
	if (source.includes("\u0000") || SINGLE_LINE_CONTROL_RE.test(source)) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit source contains control characters", {
			field: "source",
			reason: "WRITING_KIT_SOURCE_INVALID",
		});
	}
	const lower = source.toLowerCase();
	if (
		source.includes("://") ||
		source.startsWith("/") ||
		source.includes("..") ||
		RESERVED_SOURCE_PREFIXES.some((prefix) => lower.startsWith(prefix))
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"explicit writing kit source must not spoof a bundled source or locator",
			{ field: "source", reason: "WRITING_KIT_SOURCE_FORGED" },
		);
	}
	if (!LOCAL_SOURCE_PATTERN.test(source)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"explicit writing kit source must use local:<label> or inline:<label>",
			{ field: "source", reason: "WRITING_KIT_SOURCE_INVALID" },
		);
	}
	return source;
}

function validateAssetContent(content: unknown, kind: WritingKitAssetKind): string {
	if (typeof content !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset content must be a string", {
			field: "content",
			reason: "WRITING_KIT_ASSET_INVALID",
		});
	}
	if (Buffer.byteLength(content, "utf8") > WRITING_KIT_LIMITS.maxAssetBytes) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`writing kit asset exceeds ${WRITING_KIT_LIMITS.maxAssetBytes} bytes`,
			{ field: "content", reason: "WRITING_KIT_ASSET_TOO_LARGE" },
		);
	}
	if (content.includes("\u0000") || MULTI_LINE_CONTROL_RE.test(content)) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset contains control characters", {
			field: "content",
			reason: "WRITING_KIT_ASSET_INVALID",
		});
	}
	if (content.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset content must not be empty", {
			field: "content",
			reason: "WRITING_KIT_TEMPLATE_PLACEHOLDER",
		});
	}
	if (isPlaceholderOnly(content) || hasPlaceholderLine(content)) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset must not be placeholder-only", {
			field: "content",
			reason: "WRITING_KIT_TEMPLATE_PLACEHOLDER",
		});
	}
	if (kind === "section-skeleton") {
		const tokens: string[] = [];
		const re = new RegExp(PLACEHOLDER_TOKEN_RE.source, "g");
		for (const match of content.matchAll(re)) {
			const name = match[1];
			if (!SECTION_CONTENT_PLACEHOLDERS.has(name)) {
				throw new WorkflowOperationError("INVALID_INPUT", `skeleton uses unsupported placeholder: ${name}`, {
					field: "content",
					reason: "WRITING_KIT_PLACEHOLDER_INVALID",
				});
			}
			tokens.push(name);
		}
		let remainder = content;
		for (const token of new Set(tokens)) {
			remainder = remainder.replace(new RegExp(`\\{\\{\\s*${token}\\s*\\}\\}`, "g"), "");
		}
		if (remainder.includes("{{") || remainder.includes("}}") || ANY_PLACEHOLDER_RE.test(remainder)) {
			throw new WorkflowOperationError("INVALID_INPUT", "skeleton contains malformed placeholder syntax", {
				field: "content",
				reason: "WRITING_KIT_PLACEHOLDER_INVALID",
			});
		}
		if (!tokens.includes("content")) {
			throw new WorkflowOperationError("INVALID_INPUT", "section skeleton must include {{content}}", {
				field: "content",
				reason: "WRITING_KIT_PLACEHOLDER_MISSING",
			});
		}
	} else if (content.includes("{{") || content.includes("}}")) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"non-template writing kit assets must not contain placeholders",
			{ field: "content", reason: "WRITING_KIT_PLACEHOLDER_INVALID" },
		);
	}
	return content;
}

function validateExplicitWritingKit(record: PlainRecord): ValidatedWritingKit {
	const source = validateLocalKitSource(record.source);
	if (typeof record.id !== "string" || !ASSET_ID_PATTERN.test(record.id)) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit id has invalid format", {
			field: "id",
			reason: "WRITING_KIT_INVALID",
		});
	}
	if (typeof record.version !== "string" || !KIT_VERSION_PATTERN.test(record.version)) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit version must be a semantic version", {
			field: "version",
			reason: "WRITING_KIT_INVALID",
		});
	}
	if (!Array.isArray(record.assets) || record.assets.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "writing kit assets must be a non-empty array", {
			field: "assets",
			reason: "WRITING_KIT_ASSET_MISSING",
		});
	}
	if (record.assets.length > WRITING_KIT_LIMITS.maxAssets) {
		throw new WorkflowOperationError("INVALID_INPUT", `writing kit assets exceed ${WRITING_KIT_LIMITS.maxAssets}`, {
			field: "assets",
			reason: "WRITING_KIT_INVALID",
		});
	}
	const assets: WritingKitAsset[] = [];
	const seenIds = new Set<string>();
	for (let index = 0; index < record.assets.length; index += 1) {
		const raw: unknown = record.assets[index];
		const itemPath = `assets[${index}]`;
		if (!isPlainRecord(raw)) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset must be an object", {
				field: itemPath,
				reason: "WRITING_KIT_ASSET_INVALID",
			});
		}
		checkKeys(raw, KIT_ASSET_INPUT_KEYS, itemPath);
		if (typeof raw.id !== "string" || !ASSET_ID_PATTERN.test(raw.id)) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset id has invalid format", {
				field: `${itemPath}.id`,
				reason: "WRITING_KIT_ASSET_INVALID",
			});
		}
		if (seenIds.has(raw.id)) {
			throw new WorkflowOperationError("INVALID_INPUT", `duplicate writing kit asset id: ${raw.id}`, {
				field: `${itemPath}.id`,
				reason: "WRITING_KIT_ASSET_DUPLICATE",
			});
		}
		seenIds.add(raw.id);
		if (typeof raw.version !== "string" || !KIT_VERSION_PATTERN.test(raw.version)) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset version is invalid", {
				field: `${itemPath}.version`,
				reason: "WRITING_KIT_ASSET_INVALID",
			});
		}
		if (typeof raw.kind !== "string" || !(WRITING_KIT_ASSET_KINDS as readonly string[]).includes(raw.kind)) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset kind is unsupported", {
				field: `${itemPath}.kind`,
				reason: "WRITING_KIT_ASSET_INVALID",
			});
		}
		const kind = raw.kind as WritingKitAssetKind;
		if (
			typeof raw.title !== "string" ||
			raw.title.trim().length === 0 ||
			raw.title.length > WRITING_KIT_LIMITS.maxTitleLength ||
			SINGLE_LINE_CONTROL_RE.test(raw.title)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit asset title is invalid", {
				field: `${itemPath}.title`,
				reason: "WRITING_KIT_ASSET_INVALID",
			});
		}
		const content = validateAssetContent(raw.content, kind);
		const computedSha = computeWritingKitAssetSha(content);
		if (raw.sha256 !== undefined) {
			if (typeof raw.sha256 !== "string" || raw.sha256 !== computedSha) {
				throw new WorkflowOperationError("CONFLICT", "writing kit asset sha256 does not match content", {
					field: `${itemPath}.sha256`,
					reason: "WRITING_KIT_SHA_MISMATCH",
					expected: computedSha,
					assetId: raw.id,
				});
			}
		}
		assets.push(
			Object.freeze({
				id: raw.id,
				version: raw.version,
				kind,
				title: raw.title.trim(),
				content,
				sha256: computedSha,
			}),
		);
	}
	const kitSha = computeWritingKitSha(assets);
	if (record.sha256 !== undefined) {
		if (typeof record.sha256 !== "string" || record.sha256 !== kitSha) {
			throw new WorkflowOperationError("CONFLICT", "writing kit sha256 does not match assets", {
				field: "sha256",
				reason: "WRITING_KIT_SHA_MISMATCH",
				expected: kitSha,
			});
		}
	}
	const provenance = buildProvenance(record.id, record.version, source, kitSha, assets);
	return Object.freeze({
		id: record.id,
		version: record.version,
		source,
		sha256: kitSha,
		assets: Object.freeze(assets),
		provenance,
	});
}

export function validateWritingKitSource(input?: unknown): WorkflowResult<ValidatedWritingKit> {
	try {
		if (input === undefined) return okRead<ValidatedWritingKit>(WRITING_KIT);
		if (!isPlainRecord(input)) {
			throw new WorkflowOperationError("INVALID_INPUT", "writing kit source must be an object");
		}
		checkKeys(input, KIT_INPUT_KEYS, "writing kit source");
		const assetsProvided = Object.hasOwn(input, "assets") && input.assets !== undefined;
		if (!assetsProvided) {
			const source = input.source;
			if (typeof source !== "string") {
				throw new WorkflowOperationError("INVALID_INPUT", "writing kit source must be a string", {
					field: "source",
					reason: "WRITING_KIT_SOURCE_INVALID",
				});
			}
			const lower = source.toLowerCase();
			if (
				source.includes("://") ||
				source.startsWith("/") ||
				source.includes("..") ||
				RESERVED_SOURCE_PREFIXES.some((prefix) => lower.startsWith(prefix))
			) {
				throw new WorkflowOperationError("INVALID_INPUT", "writing kit source is not a bundled source", {
					field: "source",
					reason: "WRITING_KIT_SOURCE_FORGED",
				});
			}
			if (source !== "bundled" && source !== WRITING_KIT_SOURCE) {
				throw new WorkflowOperationError("INVALID_INPUT", "writing kit source is not bundled", {
					field: "source",
					reason: "WRITING_KIT_SOURCE_INVALID",
				});
			}
			if (input.id !== undefined && input.id !== WRITING_KIT_ID) {
				throw new WorkflowOperationError("INVALID_INPUT", "bundled writing kit id mismatch", {
					field: "id",
					reason: "WRITING_KIT_ID_MISMATCH",
				});
			}
			if (input.version !== undefined && input.version !== WRITING_KIT_VERSION) {
				throw new WorkflowOperationError("INVALID_INPUT", "bundled writing kit version mismatch", {
					field: "version",
					reason: "WRITING_KIT_VERSION_MISMATCH",
				});
			}
			if (input.sha256 !== undefined && input.sha256 !== WRITING_KIT_SHA256) {
				throw new WorkflowOperationError("CONFLICT", "bundled writing kit sha256 mismatch", {
					field: "sha256",
					reason: "WRITING_KIT_SHA_MISMATCH",
					expected: WRITING_KIT_SHA256,
				});
			}
			return okRead<ValidatedWritingKit>(WRITING_KIT);
		}
		return okRead<ValidatedWritingKit>(validateExplicitWritingKit(input));
	} catch (error) {
		return failFromError<ValidatedWritingKit>(error);
	}
}

function requireSingleLine(value: unknown, field: string, maxLength: number, reason: string): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a string`, { field, reason });
	}
	if (value.includes("\u0000") || SINGLE_LINE_CONTROL_RE.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a single line without control characters`, {
			field,
			reason,
		});
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be non-empty`, { field, reason });
	}
	if (trimmed.length > maxLength) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${maxLength} characters`, {
			field,
			reason: "WRITING_KIT_FIELD_TOO_LARGE",
		});
	}
	return trimmed;
}

function requireSectionContent(value: unknown, field: string): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a string`, {
			field,
			reason: "WRITING_KIT_SECTION_INVALID",
		});
	}
	if (Buffer.byteLength(value, "utf8") > WRITING_KIT_LIMITS.maxSectionContentBytes) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`${field} exceeds ${WRITING_KIT_LIMITS.maxSectionContentBytes} bytes`,
			{ field, reason: "WRITING_KIT_SECTION_TOO_LARGE" },
		);
	}
	if (value.includes("\u0000") || MULTI_LINE_CONTROL_RE.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} contains forbidden control characters`, {
			field,
			reason: "WRITING_KIT_SECTION_INVALID",
		});
	}
	if (value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be non-empty`, {
			field,
			reason: "WRITING_KIT_SECTION_INVALID",
		});
	}
	if (isPlaceholderOnly(value) || hasPlaceholderLine(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must not be placeholder-only`, {
			field,
			reason: "WRITING_KIT_CONTENT_PLACEHOLDER",
		});
	}
	return value;
}

function requireNotes(value: unknown, field: string): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a string`, {
			field,
			reason: "WRITING_KIT_SECTION_INVALID",
		});
	}
	if (Buffer.byteLength(value, "utf8") > WRITING_KIT_LIMITS.maxNotesBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${WRITING_KIT_LIMITS.maxNotesBytes} bytes`, {
			field,
			reason: "WRITING_KIT_FIELD_TOO_LARGE",
		});
	}
	if (value.includes("\u0000") || MULTI_LINE_CONTROL_RE.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} contains forbidden control characters`, {
			field,
			reason: "WRITING_KIT_SECTION_INVALID",
		});
	}
	return value;
}

export function composeSectionFromKit(input: unknown): WorkflowResult<ComposedSection> {
	try {
		if (!isPlainRecord(input)) {
			throw new WorkflowOperationError("INVALID_INPUT", "composeSectionFromKit input must be an object");
		}
		checkKeys(input, COMPOSE_INPUT_KEYS, "composeSectionFromKit input");
		const kitResult = validateWritingKitSource(input.kitSource);
		if (!kitResult.ok) {
			return failResult<ComposedSection>(kitResult.error, kitResult.outcome, kitResult.warnings);
		}
		const kit = kitResult.data;
		const sectionId = requireSingleLine(input.sectionId, "sectionId", 64, "WRITING_KIT_SECTION_INVALID");
		if (!SECTION_ID_PATTERN.test(sectionId)) {
			throw new WorkflowOperationError("INVALID_INPUT", "sectionId has invalid format", {
				field: "sectionId",
				reason: "WRITING_KIT_SECTION_INVALID",
			});
		}
		const title = requireSingleLine(
			input.title,
			"title",
			WRITING_KIT_LIMITS.maxTitleLength,
			"WRITING_KIT_SECTION_INVALID",
		);
		if (isPlaceholderOnly(title) || PLACEHOLDER_MARKER_PATTERN.test(title)) {
			throw new WorkflowOperationError("INVALID_INPUT", "title must not be a placeholder", {
				field: "title",
				reason: "WRITING_KIT_CONTENT_PLACEHOLDER",
			});
		}
		const content = requireSectionContent(input.content, "content");
		const notes = input.notes === undefined ? "" : requireNotes(input.notes, "notes");
		const skeleton = kit.assets.find((asset) => asset.kind === "section-skeleton");
		if (skeleton === undefined) {
			return fail<ComposedSection>(
				"NOT_FOUND",
				"writing kit has no section-skeleton asset",
				{ reason: "WRITING_KIT_SKELETON_MISSING", kitId: kit.id },
				"not_committed",
			);
		}
		const values: Readonly<Record<string, string>> = { sectionId, title, content, notes };
		const re = new RegExp(PLACEHOLDER_TOKEN_RE.source, "g");
		const rendered = skeleton.content.replace(re, (_match, name: string) => values[name] ?? "");
		if (ANY_PLACEHOLDER_RE.test(rendered) || rendered.includes("{{") || rendered.includes("}}")) {
			throw new WorkflowOperationError("INVALID_INPUT", "composed section contains an unresolved placeholder", {
				reason: "WRITING_KIT_PLACEHOLDER_UNRESOLVED",
			});
		}
		if (Buffer.byteLength(rendered, "utf8") > WRITING_KIT_LIMITS.maxRenderedSectionBytes) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`composed section exceeds ${WRITING_KIT_LIMITS.maxRenderedSectionBytes} bytes`,
				{ reason: "WRITING_KIT_SECTION_TOO_LARGE" },
			);
		}
		const composed: ComposedSection = {
			kitId: kit.id,
			kitVersion: kit.version,
			kitSource: kit.source,
			kitSha256: kit.sha256,
			templateId: skeleton.id,
			templateVersion: skeleton.version,
			templateSha256: skeleton.sha256,
			sectionId,
			title,
			content: rendered,
			contentSha256: `sha256:${sha256Hex(rendered)}`,
			bytes: Buffer.byteLength(rendered, "utf8"),
			provenance: kit.provenance,
			advisory: true,
			acceptance: false,
		};
		return okRead<ComposedSection>(composed);
	} catch (error) {
		return failFromError<ComposedSection>(error);
	}
}

export function writingKitCommentLine(): string {
	return `writing-kit: ${WRITING_KIT_ID}@${WRITING_KIT_VERSION} source=${WRITING_KIT_SOURCE} sha256=${WRITING_KIT_SHA256}`;
}
