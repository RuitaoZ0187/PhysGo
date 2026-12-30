/**
 * Main→codex manual approval gate.
 *
 * Every main→codex dispatch and every main send_message to codex requires a
 * fresh, credible-TUI approval bound to an immutable operation descriptor.
 * RPC/headless hasUI=true is NOT sufficient; deny/no UI/timeout fails closed.
 * Approvals are one-time tokens consumed by the runtime; changing route, mode
 * or payload changes the descriptor hash and requires a new approval.
 */
import { createHash, randomUUID } from "node:crypto";

export interface CodexGateDescriptor {
	opId: string;
	kind: "dispatch" | "send_message";
	direction: "main->codex";
	source: "main";
	sessionId: string;
	branchLeafId?: string;
	machineId?: string;
	targetAlias?: string;
	route: { provider: "openai"; model: string; thinking: string };
	mode: string;
	contextMode?: string;
	model?: string;
	reasoningEffort?: string;
	payloadHash: string;
	inboxHash?: string;
	taskChars?: number;
	contextChars?: number;
	turnsSelected?: number;
	dispatchPayloadTokens?: number;
	messageChars?: number;
	createdAt: number;
}

export interface GateApproval {
	approved: boolean;
	token?: string;
	descriptorHash?: string;
	reason?: string;
}

export interface GateContextLike {
	mode?: string;
	hasUI?: boolean;
	ui?: {
		confirm?: (title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) => Promise<boolean>;
	};
}

const approvedTokens = new Map<string, { descriptorHash: string; createdAt: number }>();
const consumedTokens = new Map<string, number>();
/** One-time approvals expire so an unconsumed token cannot be replayed much later. */
export const CODEX_APPROVAL_TTL_MS = 10 * 60_000;

function pruneApprovalState(now: number = Date.now()): void {
	for (const [token, record] of approvedTokens) {
		if (now - record.createdAt > CODEX_APPROVAL_TTL_MS) approvedTokens.delete(token);
	}
	for (const [token, consumedAt] of consumedTokens) {
		if (now - consumedAt > CODEX_APPROVAL_TTL_MS) consumedTokens.delete(token);
	}
}

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
		.join(",")}}`;
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildCodexGateDescriptor(
	input: Omit<CodexGateDescriptor, "opId" | "direction" | "source" | "createdAt"> & {
		opId?: string;
		createdAt?: number;
	},
): CodexGateDescriptor {
	const descriptor: CodexGateDescriptor = {
		opId: input.opId ?? `gate-${randomUUID()}`,
		direction: "main->codex",
		source: "main",
		kind: input.kind,
		sessionId: input.sessionId,
		branchLeafId: input.branchLeafId,
		machineId: input.machineId,
		targetAlias: input.targetAlias,
		route: { ...input.route },
		mode: input.mode,
		contextMode: input.contextMode,
		model: input.model,
		reasoningEffort: input.reasoningEffort,
		payloadHash: input.payloadHash,
		inboxHash: input.inboxHash,
		taskChars: input.taskChars,
		contextChars: input.contextChars,
		...(input.turnsSelected !== undefined ? { turnsSelected: input.turnsSelected } : {}),
		dispatchPayloadTokens: input.dispatchPayloadTokens,
		messageChars: input.messageChars,
		createdAt: input.createdAt ?? Date.now(),
	};
	return descriptor;
}

export function gateDescriptorHash(descriptor: CodexGateDescriptor): string {
	return sha256Hex(canonicalJson(descriptor));
}

export function formatGatePreview(descriptor: CodexGateDescriptor): string {
	const lines = [
		`Operation: ${descriptor.kind === "dispatch" ? "dispatch new codex agent" : `send_message to ${descriptor.targetAlias ?? "codex"}`}`,
		`Direction: main → codex (manual approval required for every operation)`,
		`Route: ${descriptor.route.provider}/${descriptor.route.model} · effort=${descriptor.route.thinking}`,
		`Mode: ${descriptor.mode}${descriptor.contextMode ? ` · context=${descriptor.contextMode}` : ""}${descriptor.turnsSelected !== undefined ? ` · ${descriptor.turnsSelected} selected ${descriptor.turnsSelected === 1 ? "turn" : "turns"}` : ""}`,
		...(descriptor.targetAlias ? [`Target: ${descriptor.targetAlias}`] : [`Target: new codex agent`]),
		...(descriptor.dispatchPayloadTokens !== undefined
			? [
					`Payload estimate: ${descriptor.dispatchPayloadTokens} tokens (task+context+fork+inbox; excludes system/tools/future reads)`,
					`Task chars=${descriptor.taskChars ?? 0} · context chars=${descriptor.contextChars ?? 0}`,
				]
			: []),
		...(descriptor.messageChars !== undefined ? [`Message chars=${descriptor.messageChars}`] : []),
		`Payload hash: ${descriptor.payloadHash.slice(0, 16)}…`,
		...(descriptor.inboxHash ? [`Inbox hash: ${descriptor.inboxHash.slice(0, 16)}…`] : []),
		"",
		"Approve this exact one-time operation? Deny/no UI/timeout fails closed.",
	];
	return lines.join("\n");
}

export function canUseCredibleTui(ctx: GateContextLike | undefined): boolean {
	return Boolean(ctx && ctx.mode === "tui" && ctx.hasUI === true && typeof ctx.ui?.confirm === "function");
}

export async function requestCodexApproval(
	descriptor: CodexGateDescriptor,
	ctx: GateContextLike | undefined,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GateApproval> {
	if (!canUseCredibleTui(ctx)) {
		return {
			approved: false,
			reason:
				"NO_TRUSTED_TUI: codex operations require an interactive TUI approval dialog (RPC hasUI is insufficient)",
		};
	}
	if (options.signal?.aborted) {
		return { approved: false, reason: "APPROVAL_ABORTED: codex operation was aborted" };
	}
	pruneApprovalState();
	const hash = gateDescriptorHash(descriptor);
	let result: boolean | undefined;
	try {
		result = await ctx!.ui!.confirm!("Approve codex operation", formatGatePreview(descriptor), {
			timeout: options.timeoutMs ?? 120_000,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
	} catch (error) {
		return { approved: false, reason: `APPROVAL_ERROR: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (options.signal?.aborted) {
		return { approved: false, reason: "APPROVAL_ABORTED: codex operation was aborted" };
	}
	if (result !== true) {
		return { approved: false, reason: "DENIED_OR_TIMEOUT: codex operation was not approved" };
	}
	const token = `gatetok-${randomUUID()}`;
	approvedTokens.set(token, { descriptorHash: hash, createdAt: Date.now() });
	return { approved: true, token, descriptorHash: hash };
}

/** Consume a one-time approval token; rejects reused/mismatched/expired tokens. */
export function consumeCodexApproval(
	token: string | undefined,
	expectedDescriptorHash: string,
	now: number = Date.now(),
): { ok: boolean; error?: string } {
	if (!token) return { ok: false, error: "missing approval token" };
	const record = approvedTokens.get(token);
	if (!record) {
		pruneApprovalState(now);
		return {
			ok: false,
			error: consumedTokens.has(token) ? "approval token already consumed" : "unknown approval token",
		};
	}
	if (record.descriptorHash !== expectedDescriptorHash) {
		return { ok: false, error: "approval does not match current operation descriptor" };
	}
	if (now - record.createdAt > CODEX_APPROVAL_TTL_MS) {
		approvedTokens.delete(token);
		pruneApprovalState(now);
		return { ok: false, error: "approval token expired" };
	}
	approvedTokens.delete(token);
	consumedTokens.set(token, now);
	pruneApprovalState(now);
	return { ok: true };
}

/** Test/diagnostic helper: clear in-memory approval state. */
export function resetGateStateForTest(): void {
	approvedTokens.clear();
	consumedTokens.clear();
}

/** Test/diagnostic helper: expose internal approval-state table sizes. */
export function approvalStateCountsForTest(): { approved: number; consumed: number } {
	return { approved: approvedTokens.size, consumed: consumedTokens.size };
}
