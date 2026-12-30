// Living docs: ROADMAP.md / CONTEXT.md / optional PROJECT.md with managed
// sections that preserve handwritten content outside markers. No WAL/TTL tokens;
// previews carry digests and writes use backup + atomic write + readback.

import { join } from "node:path";
import type { WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import type { PgStateV1 } from "../contracts/state.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "../files.ts";

import { failFromError, okRead } from "../result.ts";

import { canonicalJson, resolvePathInsideRoot, type StoragePaths, sha256Hex } from "../storage/index.ts";

export const LIVING_DOC_PATHS = {
	roadmap: "ROADMAP.md",
	context: "CONTEXT.md",
	project: "PROJECT.md",
} as const;

const SECTION_ID_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

// ---------------------------------------------------------------------------
// Phase-scoped semantic reads (SEM-2 / A3): structural filtering by nodeId and
// explicit direct `depends` edges before formatting summary text. Never writes.
// ---------------------------------------------------------------------------

export interface SemanticPhaseScope {
	readonly phaseId: string | null;
	readonly dependencies: readonly string[];
}

export type ScopedSourceKind = "current" | "dependency" | "project";

export function resolveSemanticPhaseId(state: PgStateV1, explicitPhaseId?: string | null): string | null {
	if (explicitPhaseId === null) return null;
	if (explicitPhaseId !== undefined) {
		return state.workflow.nodes.some((node) => node.id === explicitPhaseId) ? explicitPhaseId : null;
	}
	if (state.focus?.nodeId && state.workflow.nodes.some((node) => node.id === state.focus?.nodeId)) {
		return state.focus.nodeId;
	}
	const ordered = [...state.workflow.nodes].sort((a, b) => a.id.localeCompare(b.id));
	return (
		ordered.find((node) => node.status === "in_review" || node.status === "active" || node.status === "blocked")
			?.id ??
		ordered.find((node) => node.status !== "accepted" && node.status !== "archived")?.id ??
		ordered[0]?.id ??
		null
	);
}

export function semanticPhaseScope(state: PgStateV1, explicitPhaseId?: string | null): SemanticPhaseScope {
	const phaseId = resolveSemanticPhaseId(state, explicitPhaseId);
	if (phaseId === null) return { phaseId: null, dependencies: [] };
	const known = new Set(state.workflow.nodes.map((node) => node.id));
	const dependencies = [
		...new Set(
			state.workflow.edges
				.filter((edge) => edge.kind === "depends" && edge.to === phaseId && known.has(edge.from))
				.map((edge) => edge.from),
		),
	].sort();
	return { phaseId, dependencies };
}

export function classifyScopedNodeId(nodeId: string | undefined, scope: SemanticPhaseScope): ScopedSourceKind | null {
	if (nodeId === undefined) return "project";
	if (scope.phaseId !== null && nodeId === scope.phaseId) return "current";
	if (scope.dependencies.includes(nodeId)) return "dependency";
	return null;
}

export function scopedSourceLabel(
	kind: ScopedSourceKind,
	scope: SemanticPhaseScope,
	itemNodeId?: string,
	itemRefs?: readonly string[],
): string {
	const source =
		kind === "current"
			? `phase ${scope.phaseId ?? "?"}`
			: kind === "dependency"
				? `dependency phase ${itemNodeId ?? "?"}`
				: "project-level legacy; no source";
	const refs = itemRefs && itemRefs.length > 0 ? `; ref ${itemRefs.join(", ")}` : "";
	return `${source}${refs}`;
}

/** Format one synthesis/open-question entry when it belongs to the active scope. */
export function formatScopedEntry(
	summary: string,
	nodeId: string | undefined,
	scope: SemanticPhaseScope,
	refs?: readonly string[],
): string | null {
	const kind = classifyScopedNodeId(nodeId, scope);
	if (kind === null) return null;
	return `${summary} [${scopedSourceLabel(kind, scope, nodeId, refs)}]`;
}

export function managedStartMarker(sectionId: string): string {
	if (!SECTION_ID_PATTERN.test(sectionId))
		throw new WorkflowOperationError("INVALID_INPUT", `invalid managed section id: ${sectionId}`);
	return `<!-- wf:managed:start ${sectionId} -->`;
}

export function managedEndMarker(sectionId: string): string {
	if (!SECTION_ID_PATTERN.test(sectionId))
		throw new WorkflowOperationError("INVALID_INPUT", `invalid managed section id: ${sectionId}`);
	return `<!-- wf:managed:end ${sectionId} -->`;
}

interface ManagedSpan {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly contentStart: number;
	readonly contentEnd: number;
}

function findManagedSpan(content: string, sectionId: string): ManagedSpan | null {
	const start = managedStartMarker(sectionId);
	const end = managedEndMarker(sectionId);
	const startCount = content.split(start).length - 1;
	const endCount = content.split(end).length - 1;
	if (startCount === 0 && endCount === 0) return null;
	if (startCount !== 1 || endCount !== 1) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`managed section ${sectionId} markers are unbalanced or duplicated (start=${startCount}, end=${endCount})`,
		);
	}
	const startIndex = content.indexOf(start);
	const endIndex = content.indexOf(end);
	if (endIndex < startIndex) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`managed section ${sectionId} end marker precedes start marker`,
		);
	}
	return {
		startIndex,
		endIndex,
		contentStart: startIndex + start.length,
		contentEnd: endIndex,
	};
}

export function readManagedSection(content: string, sectionId: string): string | null {
	const span = findManagedSpan(content, sectionId);
	if (!span) return null;
	return content
		.slice(span.contentStart, span.contentEnd)
		.replace(/^\r?\n/, "")
		.replace(/\r?\n$/, "");
}

/** Replace or append a managed section while preserving all bytes outside markers. */
export function upsertManagedSection(content: string, sectionId: string, body: string): string {
	if (body.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", "managed section body contains NUL");
	const start = managedStartMarker(sectionId);
	const end = managedEndMarker(sectionId);
	const normalizedBody = body.endsWith("\n") ? body : `${body}\n`;
	const replacement = `${start}\n${normalizedBody}${end}`;
	const span = findManagedSpan(content, sectionId);
	if (span) {
		return `${content.slice(0, span.startIndex)}${replacement}${content.slice(span.endIndex + end.length)}`;
	}
	const base = content.length === 0 ? "" : content.endsWith("\n") ? content : `${content}\n`;
	const separator = base.length === 0 ? "" : "\n";
	return `${base}${separator}${replacement}\n`;
}

export function validateManagedMarkers(content: string): readonly string[] {
	const issues: string[] = [];
	const startRe = /<!-- wf:managed:start ([a-z0-9][a-z0-9:_-]{0,63}) -->/g;
	const endRe = /<!-- wf:managed:end ([a-z0-9][a-z0-9:_-]{0,63}) -->/g;
	const starts = new Map<string, number>();
	const ends = new Map<string, number>();
	for (const match of content.matchAll(startRe)) {
		starts.set(match[1], (starts.get(match[1]) ?? 0) + 1);
	}
	for (const match of content.matchAll(endRe)) {
		ends.set(match[1], (ends.get(match[1]) ?? 0) + 1);
	}
	for (const [id, count] of starts) {
		if (count !== 1) issues.push(`managed section ${id}: duplicate start markers (${count})`);
		if (ends.get(id) !== 1) issues.push(`managed section ${id}: missing or duplicate end marker`);
	}
	for (const [id] of ends) {
		if (!starts.has(id)) issues.push(`managed section ${id}: end marker without start marker`);
	}
	if (issues.length === 0) {
		for (const id of starts.keys()) {
			const startIdx = content.indexOf(managedStartMarker(id));
			const endIdx = content.indexOf(managedEndMarker(id));
			if (endIdx < startIdx) issues.push(`managed section ${id}: end marker precedes start marker`);
		}
	}
	return issues;
}

export function renderRoadmapSection(state: PgStateV1): string {
	const rows: string[] = [
		"<!-- This section is managed by workflow-next; edit outside markers freely. -->",
		"| Phase | Kind | Status | Plan | Plan state | Title |",
		"|---|---|---|---|---|---|",
	];
	const nodes = [...state.workflow.nodes].sort((a, b) => a.id.localeCompare(b.id));
	for (const node of nodes) {
		const title = node.title.replace(/\|/g, "\\|");
		rows.push(
			`| ${node.id} | ${node.kind} | ${node.status} | ${node.keyInfo.currentPlan ?? "-"} | ${node.keyInfo.planState} | ${title} |`,
		);
	}
	return rows.join("\n");
}

export function renderContextOverviewSection(state: PgStateV1, explicitPhaseId?: string | null): string {
	const scope = semanticPhaseScope(state, explicitPhaseId);
	const stateFocus = state.focus?.nodeId ?? "-";
	const scopedFocus = scope.phaseId ?? stateFocus;
	const focusLine =
		scope.phaseId !== null && scope.phaseId !== stateFocus
			? `Focus: ${scopedFocus} (scoped view; state focus ${stateFocus})`
			: `Focus: ${stateFocus}${state.focus?.todoId ? ` / ${state.focus.todoId}` : ""}`;
	const lines: string[] = [
		"<!-- This section is managed by workflow-next; edit outside markers freely. -->",
		`Project: ${state.project.name} (${state.project.mode})`,
		focusLine,
		`Phases: ${state.workflow.nodes.length} total`,
	];
	const nodeMinutes = [...state.workflow.nodes].sort((a, b) => a.id.localeCompare(b.id));
	for (const node of nodeMinutes) {
		lines.push(
			`- ${node.id} [${node.status}] ${node.title} (plan ${node.keyInfo.currentPlan ?? "-"}: ${node.keyInfo.planState})`,
		);
	}
	const synth = state.currentSynthesis;
	const parts: string[] = [];
	if (synth.method.summary.length > 0) parts.push(`Method: ${synth.method.summary}`);
	if (synth.code.summary.length > 0) parts.push(`Code: ${synth.code.summary}`);
	if (synth.data.summary.length > 0) parts.push(`Data: ${synth.data.summary}`);
	if (parts.length > 0) lines.push(parts.join(" | "));
	const activeDecisions = synth.activeDecisions
		.map((item) => {
			const kind = classifyScopedNodeId(item.nodeId, scope);
			if (kind === null) return null;
			return `${item.id}: ${item.summary} [${scopedSourceLabel(kind, scope, item.nodeId, item.refs)}]`;
		})
		.filter((item): item is string => item !== null);
	if (activeDecisions.length > 0) {
		lines.push(`Active decisions: ${activeDecisions.join("; ")}`);
	}
	const negativeResults = synth.negativeResults
		.map((item) => formatScopedEntry(item.summary, item.nodeId, scope, item.refs))
		.filter((item): item is string => item !== null);
	if (negativeResults.length > 0) {
		lines.push(`Negative results: ${negativeResults.join("; ")}`);
	}
	const limitsAndOpen = synth.limitsAndOpen
		.map((item) => formatScopedEntry(item.summary, item.nodeId, scope, item.refs))
		.filter((item): item is string => item !== null);
	if (limitsAndOpen.length > 0) {
		lines.push(`Limits/open: ${limitsAndOpen.join("; ")}`);
	}
	const openQuestions = state.openQuestions
		.filter((q) => q.status === "open")
		.map((q) => formatScopedEntry(q.text, q.nodeId, scope))
		.filter((item): item is string => item !== null);
	if (openQuestions.length > 0) {
		lines.push(`Open questions: ${openQuestions.join("; ")}`);
	}
	return lines.join("\n");
}

export function renderContextRecentSection(state: PgStateV1, limit = 12): string {
	const lines: string[] = ["<!-- This section is managed by workflow-next; edit outside markers freely. -->"];
	const recent = [...state.recentActivity].slice(0, Math.max(1, Math.min(limit, 30)));
	if (recent.length === 0) lines.push("(no activity yet)");
	for (const item of recent) {
		const node = item.nodeId ? ` [${item.nodeId}]` : "";
		const ref = item.ref ? ` (${item.ref})` : "";
		lines.push(`- ${item.at} | ${item.kind}${node}: ${item.summary}${ref}`);
	}
	return lines.join("\n");
}

export function renderContextHandoffSection(handoff: Record<string, unknown>): string {
	const lines: string[] = ["<!-- Managed handoff pointer; derived from save-work. -->"];
	const stoppedAt = typeof handoff.stoppedAt === "string" ? handoff.stoppedAt : new Date().toISOString();
	lines.push(`Stopped at: ${stoppedAt}`);
	for (const key of ["phaseId", "planId", "focus", "nextAction", "resumePointer", "note"] as const) {
		const value = handoff[key];
		if (typeof value === "string" && value.trim().length > 0) {
			lines.push(`${key}: ${value.trim().slice(0, 1000)}`);
		}
	}
	return lines.join("\n");
}

export interface LivingDocPreview {
	readonly relativePath: string;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly previousHash: string | null;
	readonly nextHash: string;
	readonly changeSummary: string;
	readonly previewDigest: string;
	readonly nextContent: string;
}

function assertDocRelativePath(relativePath: string): void {
	if (
		relativePath !== "ROADMAP.md" &&
		relativePath !== "CONTEXT.md" &&
		relativePath !== "PROJECT.md" &&
		!relativePath.startsWith("guides/")
	) {
		throw new WorkflowOperationError("INVALID_INPUT", `not an editable living doc path: ${relativePath}`);
	}
	if (relativePath.startsWith("guides/")) {
		const rest = relativePath.slice("guides/".length);
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/.test(rest)) {
			throw new WorkflowOperationError("INVALID_INPUT", "guide file name must be <name>.md (safe ascii)");
		}
	}
}

export function readLivingDoc(paths: StoragePaths, relativePath: string): string {
	assertDocRelativePath(relativePath);
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
	if (!existsSync(resolved.absolutePath)) return "";
	if (lstatSync(resolved.absolutePath).isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", `living doc must not be a symlink: ${relativePath}`);
	}
	return readFileSync(resolved.absolutePath, "utf8");
}

export function previewLivingDocUpdate(
	paths: StoragePaths,
	input: {
		readonly relativePath: string;
		readonly sectionId?: string;
		readonly body?: string;
		readonly fullContent?: string;
	},
): WorkflowResult<LivingDocPreview> {
	try {
		assertDocRelativePath(input.relativePath);
		const existing = readLivingDoc(paths, input.relativePath);
		let nextContent: string;
		if (input.fullContent !== undefined) {
			if (input.sectionId !== undefined || input.body !== undefined) {
				throw new WorkflowOperationError("INVALID_INPUT", "fullContent cannot be combined with section edits");
			}
			if (/<!--\s*wf:managed:/.test(existing)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"document with managed markers cannot be overwritten with fullContent; edit managed section or handwritten area separately",
				);
			}
			nextContent = input.fullContent;
		} else {
			if (typeof input.sectionId !== "string" || typeof input.body !== "string") {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"sectionId and body are required for managed section edits",
				);
			}
			nextContent = upsertManagedSection(existing, input.sectionId, input.body);
		}
		if (nextContent.length > 512 * 1024) {
			throw new WorkflowOperationError("INVALID_INPUT", "living doc content exceeds 512k chars");
		}
		const previousHash = existing.length > 0 ? sha256Hex(existing) : null;
		const nextHash = sha256Hex(nextContent);
		const changed = previousHash !== nextHash;
		const previewDigest = `sha256:${sha256Hex(canonicalJson({ relativePath: input.relativePath, previousHash, nextHash }))}`;
		const addedLines = nextContent.split("\n").length - existing.split("\n").length;
		return okRead({
			relativePath: input.relativePath,
			exists: existing.length > 0,
			changed,
			previousHash,
			nextHash,
			changeSummary: changed
				? `${input.relativePath}: ${existing.length} -> ${nextContent.length} chars (${addedLines >= 0 ? "+" : ""}${addedLines} lines)`
				: `${input.relativePath}: unchanged`,
			previewDigest,
			nextContent,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export interface DocSyncPlan {
	readonly relativePath: string;
	readonly preview: LivingDocPreview;
}

/** Build previews for ROADMAP/CONTEXT managed section synchronization (no writes). */
export function planManagedDocSync(
	paths: StoragePaths,
	state: PgStateV1,
	options: {
		readonly createDocs?: boolean;
		readonly includeHandoff?: Record<string, unknown> | null;
		readonly upcomingState?: PgStateV1;
		readonly overrides?: Readonly<Record<string, string | null>>;
	} = {},
): WorkflowResult<readonly DocSyncPlan[]> {
	try {
		const effective = options.upcomingState ?? state;
		const plans: DocSyncPlan[] = [];
		const roadmapExists = existsSync(join(paths.projectRoot, LIVING_DOC_PATHS.roadmap));
		const contextExists = existsSync(join(paths.projectRoot, LIVING_DOC_PATHS.context));
		if (roadmapExists || options.createDocs === true) {
			const existing = readLivingDoc(paths, LIVING_DOC_PATHS.roadmap);
			const merged = upsertManagedSection(
				options.overrides?.[LIVING_DOC_PATHS.roadmap] ?? existing,
				"phases",
				renderRoadmapSection(effective),
			);
			plans.push(buildPreviewForContent(paths, LIVING_DOC_PATHS.roadmap, existing, merged));
		}
		if (contextExists || options.createDocs === true) {
			let merged = options.overrides?.[LIVING_DOC_PATHS.context] ?? readLivingDoc(paths, LIVING_DOC_PATHS.context);
			merged = upsertManagedSection(merged, "overview", renderContextOverviewSection(effective));
			merged = upsertManagedSection(merged, "recent", renderContextRecentSection(effective));
			if (options.includeHandoff) {
				merged = upsertManagedSection(merged, "handoff", renderContextHandoffSection(options.includeHandoff));
			}
			const existing = readLivingDoc(paths, LIVING_DOC_PATHS.context);
			plans.push(buildPreviewForContent(paths, LIVING_DOC_PATHS.context, existing, merged));
		}
		return okRead(plans);
	} catch (error) {
		return failFromError(error);
	}
}

function buildPreviewForContent(
	_paths: StoragePaths,
	relativePath: string,
	existing: string,
	nextContent: string,
): DocSyncPlan {
	const previousHash = existing.length > 0 ? sha256Hex(existing) : null;
	const nextHash = sha256Hex(nextContent);
	const changed = previousHash !== nextHash;
	const previewDigest = `sha256:${sha256Hex(canonicalJson({ relativePath, previousHash, nextHash }))}`;
	const addedLines = nextContent.split("\n").length - existing.split("\n").length;
	return {
		relativePath,
		preview: {
			relativePath,
			exists: existing.length > 0,
			changed,
			previousHash,
			nextHash,
			changeSummary: changed
				? `${relativePath}: ${existing.length} -> ${nextContent.length} chars (${addedLines >= 0 ? "+" : ""}${addedLines} lines)`
				: `${relativePath}: unchanged`,
			previewDigest,
			nextContent,
		},
	};
}

export interface GuideFile {
	readonly name: string;
	readonly relativePath: string;
	readonly chars: number;
}

export function listGuideFiles(paths: StoragePaths): WorkflowResult<readonly GuideFile[]> {
	try {
		const root = join(paths.projectRoot, "guides");
		if (!existsSync(root)) return okRead([]);
		const stat = lstatSync(root);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "guides must be a real directory");
		}
		const realRoot = realpathSync(root);
		const guides: GuideFile[] = [];
		for (const name of readdirSync(root).sort()) {
			if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/.test(name)) continue;
			const full = join(root, name);
			const link = lstatSync(full);
			if (link.isSymbolicLink() || !link.isFile()) continue;
			const real = realpathSync(full);
			if (!real.startsWith(`${realRoot}/`)) continue;
			const content = readFileSync(real, "utf8");
			guides.push({ name, relativePath: `guides/${name}`, chars: content.length });
		}
		return okRead(guides);
	} catch (error) {
		return failFromError(error);
	}
}

export function appendGuideContent(existing: string, note: string, timestamp: string): string {
	const trimmed = note.trim();
	if (trimmed.length === 0) throw new WorkflowOperationError("INVALID_INPUT", "guide note must be non-empty");
	const base = existing.length === 0 ? "# Guide\n" : existing;
	const entry = `\n## ${timestamp}\n\n${trimmed}\n`;
	return base.endsWith("\n") ? `${base}${entry}` : `${base}\n${entry}`;
}

export interface LivingDocsAuditIssue {
	readonly code: string;
	readonly severity: "important" | "notice" | "info";
	readonly path: string;
	readonly message: string;
}

export function auditLivingDocs(paths: StoragePaths, state: PgStateV1): readonly LivingDocsAuditIssue[] {
	const issues: LivingDocsAuditIssue[] = [];
	const roadmapPath = join(paths.projectRoot, LIVING_DOC_PATHS.roadmap);
	const contextPath = join(paths.projectRoot, LIVING_DOC_PATHS.context);
	if (!existsSync(roadmapPath)) {
		issues.push({
			code: "ROADMAP_MISSING",
			severity: "notice",
			path: "ROADMAP.md",
			message: "ROADMAP.md has not been created yet",
		});
	} else {
		const content = readFileSync(roadmapPath, "utf8");
		for (const markerIssue of validateManagedMarkers(content)) {
			issues.push({ code: "DOC_MARKERS_INVALID", severity: "important", path: "ROADMAP.md", message: markerIssue });
		}
		try {
			const current = readManagedSection(content, "phases");
			const expected = renderRoadmapSection(state);
			if (current !== null && current.trim() !== expected.trim()) {
				issues.push({
					code: "ROADMAP_STATE_DRIFT",
					severity: "notice",
					path: "ROADMAP.md",
					message: "ROADMAP phases managed section differs from state; run a confirmed sync via plan/advance/save",
				});
			}
		} catch (error) {
			issues.push({
				code: "DOC_MARKERS_INVALID",
				severity: "important",
				path: "ROADMAP.md",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (!existsSync(contextPath)) {
		issues.push({
			code: "CONTEXT_MISSING",
			severity: "notice",
			path: "CONTEXT.md",
			message: "CONTEXT.md has not been created yet",
		});
	} else {
		const content = readFileSync(contextPath, "utf8");
		for (const markerIssue of validateManagedMarkers(content)) {
			issues.push({ code: "DOC_MARKERS_INVALID", severity: "important", path: "CONTEXT.md", message: markerIssue });
		}
		try {
			const current = readManagedSection(content, "overview");
			const expected = renderContextOverviewSection(state);
			if (current !== null && current.trim() !== expected.trim()) {
				issues.push({
					code: "CONTEXT_STATE_DRIFT",
					severity: "notice",
					path: "CONTEXT.md",
					message: "CONTEXT overview managed section differs from state",
				});
			}
		} catch (error) {
			issues.push({
				code: "DOC_MARKERS_INVALID",
				severity: "important",
				path: "CONTEXT.md",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return issues;
}
