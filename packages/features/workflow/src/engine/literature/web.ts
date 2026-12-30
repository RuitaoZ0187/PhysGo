// Disabled-by-default web connector discovery actions (search / watch).
//
// Boundaries:
// - No direct network/process/Pi imports; the ONLY external path is the
//   host-injected WebConnectorPort from contracts/connectors.ts.
// - Config connectors.web.enabled must be true AND a non-disabled host port
//   must exist; otherwise DISABLED fail-closed with zero writes and zero
//   external calls. Offline mode never fabricates live search results.
// - Preview performs zero network calls; apply performs exactly one port
//   search call and reports timeouts/failures/unknown honestly.
// - Search results are host-port supplied; real live network verification
//   remains BLOCKED in this testbed (liveVerified stays false).

import type { WebConnectorPort, WebSearchHit } from "../contracts/connectors.ts";

import { isPortDisabled } from "../contracts/connectors.ts";

import {
	type ClockPort,
	type ConfirmBinding,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import { readReferenceLibrary } from "../references/index.ts";

import { fail, failResult, okRead } from "../result.ts";

import { computeDigest, loadStateOrThrow } from "../state/owner.ts";

import type { StoragePaths } from "../storage/index.ts";

export const LITERATURE_WEB_LIMITS = {
	maxQueryChars: 300,
	maxSourceChars: 64,
	maxLimit: 50,
	defaultSearchLimit: 10,
	defaultWatchLimit: 20,
	defaultTimeoutMs: 2_000,
	minTimeoutMs: 10,
	maxTimeoutMs: 30_000,
} as const;

export interface WebActionContext {
	readonly enabled: boolean;
	readonly port?: WebConnectorPort;
}

export interface WebActionInput {
	readonly paths: StoragePaths;
	readonly action: "search" | "watch";
	readonly payload: Record<string, unknown>;
	readonly web: WebActionContext;
	readonly clock: ClockPort;
}

interface ParsedWebRequest {
	readonly action: "search" | "watch";
	readonly query: string;
	readonly limit: number;
	readonly source?: string;
	readonly window?: Record<string, unknown>;
	readonly timeoutMs: number;
	readonly mode?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function disabledError(reason: string): WorkflowOperationError {
	return new WorkflowOperationError(
		"DISABLED",
		`web connector unavailable (${reason}); offline mode does not fabricate live literature results (zero writes)`,
		{ connector: "web", disabled: true, blocked: true, liveBlocked: true, reason },
	);
}

export function assertWebConnectorEnabled(web: WebActionContext): WebConnectorPort {
	if (!web || web.enabled !== true) throw disabledError("disabled in config (default)");
	if (isPortDisabled(web.port)) throw disabledError("host port unavailable/disabled");
	return web.port as WebConnectorPort;
}

function parseWebRequest(action: "search" | "watch", payload: Record<string, unknown>): ParsedWebRequest {
	const mode = typeof payload.mode === "string" ? payload.mode : undefined;
	if (mode === "offline" || mode === "offline_only") {
		throw disabledError("offline mode cannot fabricate live search/watch results");
	}
	const rawQuery = action === "search" ? payload.query : (payload.query ?? payload.topic);
	if (typeof rawQuery !== "string" || rawQuery.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${action} requires a non-empty query`, { field: "query" });
	}
	const query = rawQuery.trim();
	if (query.length > LITERATURE_WEB_LIMITS.maxQueryChars) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`query exceeds ${LITERATURE_WEB_LIMITS.maxQueryChars} characters`,
			{ field: "query" },
		);
	}
	if (query.includes("\u0000") || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(query)) {
		throw new WorkflowOperationError("INVALID_INPUT", "query must not contain control characters", {
			field: "query",
		});
	}
	let limit: number =
		action === "search" ? LITERATURE_WEB_LIMITS.defaultSearchLimit : LITERATURE_WEB_LIMITS.defaultWatchLimit;
	if (payload.limit !== undefined) {
		if (
			typeof payload.limit !== "number" ||
			!Number.isInteger(payload.limit) ||
			payload.limit < 1 ||
			payload.limit > LITERATURE_WEB_LIMITS.maxLimit
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`limit must be an integer 1..${LITERATURE_WEB_LIMITS.maxLimit}`,
				{
					field: "limit",
				},
			);
		}
		limit = payload.limit;
	}
	let source: string | undefined;
	const rawSource = payload.source;
	if (rawSource !== undefined) {
		if (
			typeof rawSource !== "string" ||
			rawSource.trim().length === 0 ||
			rawSource.trim().length > LITERATURE_WEB_LIMITS.maxSourceChars ||
			/[\u0000-\u001f\u007f]/.test(rawSource)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "source must be a bounded non-empty label", {
				field: "source",
			});
		}
		source = rawSource.trim();
	}
	let window: Record<string, unknown> | undefined;
	if (payload.window !== undefined) {
		if (!isPlainRecord(payload.window)) {
			throw new WorkflowOperationError("INVALID_INPUT", "window must be an object", { field: "window" });
		}
		window = { ...payload.window };
	}
	let timeoutMs: number = LITERATURE_WEB_LIMITS.defaultTimeoutMs;
	const timeoutRaw = window?.timeoutMs;
	if (timeoutRaw !== undefined) {
		if (
			typeof timeoutRaw !== "number" ||
			!Number.isInteger(timeoutRaw) ||
			timeoutRaw < LITERATURE_WEB_LIMITS.minTimeoutMs ||
			timeoutRaw > LITERATURE_WEB_LIMITS.maxTimeoutMs
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`window.timeoutMs must be an integer ${LITERATURE_WEB_LIMITS.minTimeoutMs}..${LITERATURE_WEB_LIMITS.maxTimeoutMs}`,
				{ field: "window.timeoutMs" },
			);
		}
		timeoutMs = timeoutRaw;
	}
	return {
		action,
		query,
		limit,
		...(source !== undefined ? { source } : {}),
		...(window !== undefined ? { window: { ...window, timeoutMs } } : {}),
		timeoutMs,
		...(mode !== undefined ? { mode } : {}),
	};
}

function baseStateHashOrNull(paths: StoragePaths): string | null {
	try {
		return loadStateOrThrow(paths).stateHash;
	} catch (error) {
		if (error instanceof WorkflowOperationError && error.code === "NOT_FOUND") return null;
		throw error;
	}
}

export interface PreparedLiteratureWeb {
	readonly action: "search" | "watch";
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly summary: string;
	readonly apply: (confirm: ConfirmBinding) => Promise<WorkflowResult<unknown>>;
}

function webPreviewDigest(request: ParsedWebRequest, baseStateHash: string | null): string {
	return computeDigest({
		op: "literature.web.preview-v1",
		action: request.action,
		query: request.query,
		limit: request.limit,
		source: request.source ?? null,
		mode: request.mode ?? null,
		window: request.window ?? null,
		baseStateHash,
	});
}

export function prepareLiteratureWebAction(input: WebActionInput): PreparedLiteratureWeb {
	// Validate availability and request shape at preview time (zero external calls).
	const port = assertWebConnectorEnabled(input.web);
	const request = parseWebRequest(input.action, input.payload);
	const baseStateHash = baseStateHashOrNull(input.paths);
	const previewDigest = webPreviewDigest(request, baseStateHash);
	const summary =
		request.action === "search"
			? `web search query="${request.query.slice(0, 80)}" limit=${request.limit} via host-injected WebConnectorPort (live network testbed BLOCKED)`
			: `one-shot literature watch query="${request.query.slice(0, 80)}" limit=${request.limit} via host-injected WebConnectorPort (live network testbed BLOCKED)`;
	return {
		action: request.action,
		previewDigest,
		baseStateHash,
		summary,
		apply: async (confirm) =>
			executeWebAction({
				paths: input.paths,
				port,
				request,
				baseStateHash,
				previewDigest,
				confirm,
				clock: input.clock,
			}),
	};
}

async function callSearch(
	port: WebConnectorPort,
	request: ParsedWebRequest,
): Promise<WorkflowResult<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>> {
	const input = {
		query: request.query,
		limit: request.limit,
		...(request.source !== undefined ? { source: request.source } : {}),
	};
	let raced: unknown;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeoutPromise = new Promise<{ readonly __timeout: true }>((resolve) => {
			timer = setTimeout(() => resolve({ __timeout: true }), request.timeoutMs);
		});
		raced = await Promise.race([port.search(input), timeoutPromise]);
	} catch (error) {
		if (error instanceof WorkflowOperationError) {
			return fail<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
				error.code,
				`web connector search failed: ${error.message}`,
				error.details,
				"not_committed",
			);
		}
		return fail<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
			"IO_FAILED",
			`web connector search failed: ${error instanceof Error ? error.message : String(error)}`,
			{ connector: "web" },
			"unknown",
		);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
	if (isPlainRecord(raced) && raced.__timeout === true) {
		return fail<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
			"IO_FAILED",
			`web connector search timed out after ${request.timeoutMs}ms (outcome unknown; no retry)`,
			{ connector: "web", timeoutMs: request.timeoutMs },
			"unknown",
		);
	}
	if (!isPlainRecord(raced) || typeof raced.ok !== "boolean") {
		return fail<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
			"IO_FAILED",
			"web connector returned an invalid result shape",
			{ connector: "web" },
			"unknown",
		);
	}
	if (raced.ok !== true) {
		const rawError = isPlainRecord(raced.error) ? raced.error : {};
		const code =
			typeof rawError.code === "string" &&
			[
				"INVALID_INPUT",
				"IO_FAILED",
				"DISABLED",
				"CONFLICT",
				"NOT_FOUND",
				"SCHEMA_INVALID",
				"PATH_DENIED",
				"LOCKED",
				"CONFIRM_REQUIRED",
				"STATE_CORRUPT",
				"MIGRATION_BLOCKED",
				"UNAUTHORIZED",
			].includes(rawError.code)
				? (rawError.code as
						| "INVALID_INPUT"
						| "IO_FAILED"
						| "DISABLED"
						| "CONFLICT"
						| "NOT_FOUND"
						| "SCHEMA_INVALID"
						| "PATH_DENIED"
						| "LOCKED"
						| "CONFIRM_REQUIRED"
						| "STATE_CORRUPT"
						| "MIGRATION_BLOCKED"
						| "UNAUTHORIZED")
				: "IO_FAILED";
		const message =
			typeof rawError.message === "string" && rawError.message.length > 0
				? `web connector search failed: ${rawError.message}`
				: "web connector search failed";
		const outcome = raced.outcome === "unknown" ? "unknown" : "not_committed";
		return failResult<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
			{
				code,
				message,
				details: {
					connector: "web",
					...(rawError.details && isPlainRecord(rawError.details) ? rawError.details : {}),
				},
			},
			outcome,
		);
	}
	const data = isPlainRecord(raced.data) ? raced.data : null;
	if (!data || !Array.isArray(data.hits)) {
		return fail<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>(
			"IO_FAILED",
			"web connector search result is missing hits[]",
			{ connector: "web" },
			"unknown",
		);
	}
	const fetchedAt =
		typeof data.fetchedAt === "string" && data.fetchedAt.length > 0
			? data.fetchedAt
			: request.timeoutMs > 0
				? new Date().toISOString()
				: "";
	const hits = data.hits.slice(0, request.limit) as readonly WebSearchHit[];
	return okRead({ hits, fetchedAt });
}

function normalizeHit(hit: unknown): Record<string, unknown> | null {
	if (!isPlainRecord(hit)) return null;
	const title = typeof hit.title === "string" ? hit.title : "";
	if (title.length === 0) return null;
	const out: Record<string, unknown> = {
		title,
		authors: Array.isArray(hit.authors) ? hit.authors.filter((a): a is string => typeof a === "string") : [],
		source: typeof hit.source === "string" ? hit.source : "unknown",
		fetchedAt: typeof hit.fetchedAt === "string" ? hit.fetchedAt : "",
	};
	for (const field of ["year", "venue", "doi", "arxiv", "url", "abstract"] as const) {
		if (hit[field] !== undefined) out[field] = hit[field];
	}
	return out;
}

async function executeWebAction(input: {
	readonly paths: StoragePaths;
	readonly port: WebConnectorPort;
	readonly request: ParsedWebRequest;
	readonly baseStateHash: string | null;
	readonly previewDigest: string;
	readonly confirm: ConfirmBinding;
	readonly clock: ClockPort;
}): Promise<WorkflowResult<unknown>> {
	if (input.confirm.baseStateHash !== input.baseStateHash) {
		return fail("CONFLICT", "confirmation baseStateHash does not match current state", {
			currentStateHash: input.baseStateHash,
		});
	}
	const currentBaseStateHash = baseStateHashOrNull(input.paths);
	const currentPreviewDigest = webPreviewDigest(input.request, currentBaseStateHash);
	if (
		input.confirm.previewDigest !== input.previewDigest ||
		input.previewDigest !== currentPreviewDigest ||
		currentBaseStateHash !== input.baseStateHash
	) {
		return fail("CONFLICT", "confirmation preview/base-state does not match current preview (zero external call)", {
			currentPreviewDigest,
			currentStateHash: currentBaseStateHash,
		});
	}
	const call = await callSearch(input.port, input.request);
	if (!call.ok) return call;
	const hits = call.data.hits.map(normalizeHit).filter((hit): hit is Record<string, unknown> => hit !== null);
	if (input.request.action === "search") {
		return okRead(
			{
				action: "search",
				query: input.request.query,
				limit: input.request.limit,
				...(input.request.source !== undefined ? { source: input.request.source } : {}),
				hits,
				count: hits.length,
				fetchedAt: call.data.fetchedAt,
				connector: "web",
				executedViaHostPort: true,
				offlineOnly: false,
				liveVerified: false,
				realNetworkVerified: false,
				networkStatus: "host-port-only; live network tests are BLOCKED in this testbed",
				notesAreNotEvidence: true,
			},
			["web results are host-port supplied; real live network verification is BLOCKED in this testbed"],
		);
	}
	// Watch: one-shot. Annotate hits against the existing reference library.
	const knownTokens = new Set<string>();
	try {
		const library = readReferenceLibrary(input.paths, { includeContents: false, limit: 200 });
		if (library.ok) {
			for (const entry of library.data.entries) {
				if (entry.doi) knownTokens.add(`doi:${entry.doi.toLowerCase()}`);
				if (entry.arxiv) knownTokens.add(`arxiv:${entry.arxiv.toLowerCase()}`);
				knownTokens.add(`key:${entry.key.toLowerCase()}`);
			}
		}
	} catch {
		// read-only annotation is best effort; never fail watch because library is missing
	}
	const annotated = hits.map((hit) => {
		const doi =
			typeof hit.doi === "string"
				? hit.doi
						.trim()
						.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
						.toLowerCase()
				: "";
		const arxiv = typeof hit.arxiv === "string" ? hit.arxiv.trim().toLowerCase() : "";
		const known =
			(doi.length > 0 && knownTokens.has(`doi:${doi}`)) || (arxiv.length > 0 && knownTokens.has(`arxiv:${arxiv}`));
		return { ...hit, alreadyKnown: known };
	});
	const newHits = annotated.filter((hit) => hit.alreadyKnown !== true);
	return okRead(
		{
			action: "watch",
			query: input.request.query,
			limit: input.request.limit,
			...(input.request.source !== undefined ? { source: input.request.source } : {}),
			...(input.request.window !== undefined ? { window: input.request.window } : {}),
			hits: annotated,
			count: annotated.length,
			newCount: newHits.length,
			newHits,
			fetchedAt: call.data.fetchedAt,
			connector: "web",
			executedViaHostPort: true,
			offlineOnly: false,
			liveVerified: false,
			realNetworkVerified: false,
			networkStatus: "host-port-only; live network tests are BLOCKED in this testbed",
			notesAreNotEvidence: true,
		},
		["watch is a one-shot host-port query; real live network verification is BLOCKED in this testbed"],
	);
}
