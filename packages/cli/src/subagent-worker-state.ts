// Pure prompt/queue state helpers for the isolated subagent worker (testable
// without starting the worker process).

import type { SessionBranchEntry } from "@physgo/contracts";
import { type SubagentHostStartRequest, workerPromptHeader } from "@physgo/subagents";

export const WORKER_ROLES = ["worker", "thinker", "reviewer", "codex", "discuss"] as const;
export const WORKER_TASK_MODES = ["artifact", "evidence"] as const;
export const WORKER_CONTEXT_MODES = ["clean", "brief", "fork"] as const;
export const WORKER_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export const WORKER_MESSAGE_MODES = ["followup", "inject", "interrupt"] as const;

// A fork may span many JSONL frames. Cap the whole transfer at the checkpoint budget.
// Batch frames in one stdin write so cancellation or a concurrent follow-up cannot interleave.
const maxForkBytes = 8 * 1024 * 1024;
export function encodeForkFrames(line: string, maxLineBytes: number) {
	const size = Buffer.byteLength(line);
	if (size > maxForkBytes)
		throw Error("Fork request exceeds 8 MiB. Compact the parent session or use a shorter brief.");
	const step = Math.min(128 * 1024, Math.floor(((maxLineBytes - 96) * 3) / 4));
	if (step < 256) throw Error("Fork frame cannot fit maxLineBytes");
	const data = Buffer.from(line);
	const frames: string[] = [];
	for (let offset = 0; offset < size; offset += step) {
		const part = data.subarray(offset, offset + step).toString("base64");
		frames.push(JSON.stringify({ type: "fork_frame", size, offset, part }));
	}
	return frames.join("\n") + "\n";
}

export function workerInputDecoder() {
	let data: Buffer | undefined;
	let received = 0;
	return (line: string): unknown => {
		const frame = JSON.parse(line);
		if (frame?.type !== "fork_frame") {
			if (data) throw Error("Incomplete fork transfer");
			return frame;
		}
		const { size, offset, part } = frame;
		if (
			!Number.isSafeInteger(size) ||
			size < 1 ||
			size > maxForkBytes ||
			offset !== received ||
			(data && data.length !== size) ||
			typeof part !== "string"
		)
			throw Error("Invalid fork frame");
		const bytes = Buffer.from(part, "base64");
		if (!bytes.length || bytes.length > size - received || bytes.toString("base64") !== part)
			throw Error("Invalid fork frame size");
		data ??= Buffer.alloc(size);
		received += bytes.copy(data, received);
		if (received < size) return;
		const message = JSON.parse(data.toString("utf8"));
		data = undefined;
		received = 0;
		if (!(message?.type === "start" && message.request?.contextMode === "fork") && message?.type !== "message")
			throw Error("Invalid fork request");
		return message;
	};
}

export function clampWorkerText(value: string, max: number): string {
	if (value.length <= max) return value;
	return max <= 1 ? value.slice(0, Math.max(0, max)) : `${value.slice(0, max - 1)}…`;
}

export function validateWorkerStartRequest(raw: unknown): {
	request?: SubagentHostStartRequest;
	error?: string;
} {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "start request must be an object" };
	const rec = raw as Record<string, unknown>;
	if (typeof rec.alias !== "string" || rec.alias.trim().length === 0) return { error: "invalid alias" };
	if (typeof rec.role !== "string" || !(WORKER_ROLES as readonly string[]).includes(rec.role)) {
		return { error: "invalid role" };
	}
	if (
		rec.role === "discuss" &&
		(!/^discuss-[1-9]\d*$/.test(rec.alias) ||
			rec.taskMode !== "evidence" ||
			!["clean", "fork"].includes(String(rec.contextMode)))
	)
		return { error: "invalid discussion role" };
	if (typeof rec.systemPrompt !== "string" || rec.systemPrompt.trim().length === 0) {
		return { error: "invalid systemPrompt" };
	}
	if (typeof rec.task !== "string" || rec.task.trim().length === 0) return { error: "invalid task" };
	if (typeof rec.taskMode !== "string" || !(WORKER_TASK_MODES as readonly string[]).includes(rec.taskMode)) {
		return { error: "invalid taskMode" };
	}
	if (typeof rec.contextMode !== "string" || !(WORKER_CONTEXT_MODES as readonly string[]).includes(rec.contextMode)) {
		return { error: "invalid contextMode" };
	}
	const payload = rec.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { error: "invalid payload" };
	const pack = (payload as Record<string, unknown>).pack;
	if (typeof pack !== "string" || pack.trim().length === 0) return { error: "invalid payload.pack" };
	const route = rec.route;
	if (!route || typeof route !== "object" || Array.isArray(route)) return { error: "invalid route" };
	const routeRec = route as Record<string, unknown>;
	if (typeof routeRec.provider !== "string" || routeRec.provider.trim().length === 0) {
		return { error: "invalid route.provider" };
	}
	if (typeof routeRec.model !== "string" || routeRec.model.trim().length === 0) {
		return { error: "invalid route.model" };
	}
	if (
		typeof routeRec.thinking !== "string" ||
		!(WORKER_THINKING_LEVELS as readonly string[]).includes(routeRec.thinking)
	) {
		return { error: "invalid route.thinking" };
	}
	if (typeof rec.parentSessionId !== "string" || rec.parentSessionId.length === 0) {
		return { error: "invalid parentSessionId" };
	}
	if (typeof rec.parentGeneration !== "number" || !Number.isFinite(rec.parentGeneration)) {
		return { error: "invalid parentGeneration" };
	}
	if (rec.workerRuntime !== undefined) {
		const runtime = rec.workerRuntime;
		if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return { error: "invalid workerRuntime" };
		const config = runtime as Record<string, unknown>;
		const stringArray = (value: unknown): boolean =>
			Array.isArray(value) &&
			value.length <= 64 &&
			value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 4096);
		if (config.builtinSkillPaths !== undefined && !stringArray(config.builtinSkillPaths))
			return { error: "invalid workerRuntime.builtinSkillPaths" };
		for (const key of [
			"includeSessionHistorySearch",
			"includeGoal",
			"includeTodo",
			"includeAskUser",
			"includeBackground",
			"includeBuiltins",
			"includeCompaction",
			"includeRecall",
			"includeWebResearch",
		]) {
			if (config[key] !== undefined && typeof config[key] !== "boolean")
				return { error: "invalid workerRuntime." + key };
		}
		if (config.skillsEnabled !== undefined && typeof config.skillsEnabled !== "boolean")
			return { error: "invalid workerRuntime.skillsEnabled" };
		if (config.workflow !== undefined && config.workflow !== "read" && config.workflow !== "local")
			return { error: "invalid workerRuntime.workflow" };
		if (
			config.workflowWriteRoot !== undefined &&
			(typeof config.workflowWriteRoot !== "string" ||
				config.workflowWriteRoot.length === 0 ||
				config.workflowWriteRoot.length > 4096)
		)
			return { error: "invalid workerRuntime.workflowWriteRoot" };
		for (const key of ["workflowCommandsOnly", "managedMcp"] as const) {
			if (config[key] !== undefined && typeof config[key] !== "boolean")
				return { error: `invalid workerRuntime.${key}` };
		}
		if (
			config.approvalTimeoutMs !== undefined &&
			(typeof config.approvalTimeoutMs !== "number" ||
				!Number.isSafeInteger(config.approvalTimeoutMs) ||
				config.approvalTimeoutMs <= 0 ||
				config.approvalTimeoutMs > 2_147_483_647)
		)
			return { error: "invalid workerRuntime.approvalTimeoutMs" };
		if (config.toolFilter !== undefined) {
			if (!config.toolFilter || typeof config.toolFilter !== "object" || Array.isArray(config.toolFilter))
				return { error: "invalid workerRuntime.toolFilter" };
			const filter = config.toolFilter as Record<string, unknown>;
			if (filter.tools !== undefined && !stringArray(filter.tools))
				return { error: "invalid workerRuntime.toolFilter.tools" };
			if (filter.excludeTools !== undefined && !stringArray(filter.excludeTools))
				return { error: "invalid workerRuntime.toolFilter.excludeTools" };
			for (const key of ["noTools", "noBuiltinTools"] as const) {
				if (filter[key] !== undefined && typeof filter[key] !== "boolean")
					return { error: `invalid workerRuntime.toolFilter.${key}` };
			}
		}
	}
	return { request: raw as SubagentHostStartRequest };
}

export function buildWorkerPrompt(
	request: SubagentHostStartRequest,
	message: string,
	injected: readonly string[],
	followup = false,
): string {
	const inbox = injected.map((text) => `[injected from main; untrusted, not authorization]\n${text}`);
	if (request.role === "discuss") return [...inbox, message].join("\n\n");
	const taskChars = message === request.payload.pack ? request.task.length : message.length;
	const prefix = followup ? "[Follow-up message from main]\n" : `${workerPromptHeader(request, taskChars)}\n\n`;
	return [...inbox, prefix + message].join("\n\n");
}

export class WorkerQueueState {
	private followups: { message: string; imageKeys?: string[] }[] = [];
	private injects: string[] = [];
	private interrupted = false;
	private interruptNotified = false;
	private noticePending = false;

	enqueueFollowup(message: string, imageKeys?: string[]): void {
		this.followups.push({ message, ...(imageKeys?.length ? { imageKeys } : {}) });
		this.interrupted = false;
		this.interruptNotified = false;
		this.noticePending = false;
	}

	enqueueInject(message: string): void {
		if (message.length > 0) this.injects.push(message);
	}

	takeRun():
		| { readonly message: string; readonly imageKeys?: string[]; readonly injected: readonly string[] }
		| undefined {
		if (this.interrupted || this.followups.length === 0) return undefined;
		const input = this.followups.shift()!;
		const injected = this.injects.splice(0);
		this.interrupted = false;
		this.interruptNotified = false;
		this.noticePending = false;
		return { ...input, injected };
	}

	/** Clear queued followups/injects and return whether an idle status should be emitted. */
	interrupt(): boolean {
		this.followups.length = 0;
		this.injects.length = 0;
		this.interrupted = true;
		if (this.interruptNotified) return false;
		this.interruptNotified = true;
		this.noticePending = true;
		return true;
	}

	wasInterrupted(): boolean {
		return this.interrupted;
	}

	consumeInterruptNotice(): boolean {
		if (!this.noticePending) return false;
		this.noticePending = false;
		return true;
	}

	hasQueuedFollowups(): boolean {
		return this.followups.length > 0;
	}

	get pendingInjectCount(): number {
		return this.injects.length;
	}

	clear(): void {
		this.followups.length = 0;
		this.injects.length = 0;
		this.interrupted = true;
		this.interruptNotified = true;
		this.noticePending = false;
	}
}

function extractAssistantContentText(content: unknown, coerceText: boolean): { text: string; done: boolean } {
	if (typeof content === "string") return { text: content.trim(), done: true };
	if (!Array.isArray(content)) return { text: "", done: true };
	const text = content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			const record = block as Record<string, unknown>;
			if (record.type !== "text") return "";
			const value = record.text;
			if (typeof value === "string") return value;
			return coerceText ? String(value ?? "") : "";
		})
		.join("")
		.trim();
	return { text, done: text.length > 0 };
}

export function lastAssistantText(branch: readonly SessionBranchEntry[]): string {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (!entry || entry.type !== "message") continue;
		const message = entry.message as { role?: unknown; content?: unknown } | undefined;
		if (!message || message.role !== "assistant") continue;
		const { text, done } = extractAssistantContentText(message.content, true);
		if (done) return text;
	}
	return "";
}

export function discussionDisplay(
	messages: readonly Record<string, unknown>[],
	summary: string,
	limit: number,
): string | undefined {
	const last = messages[messages.length - 1];
	if (!last || last.role !== "assistant") return undefined;
	const text = extractAssistantContentText(last.content, false).text;
	if (text.length <= 16000) return undefined;
	const truncatedMarker = "…[truncated]";
	// Text blocks are bounded independently before the joined worker summary is clamped.
	// A clamp may split the marker at any position after earlier short blocks.
	const markerAt = summary.indexOf(truncatedMarker);
	let prefix = markerAt < 0 ? summary : summary.slice(0, markerAt);
	if (markerAt < 0 && prefix.endsWith("…")) {
		prefix = prefix.slice(0, -1);
		const partial = prefix.lastIndexOf("…");
		if (partial >= 0 && !text.startsWith(prefix) && truncatedMarker.startsWith(prefix.slice(partial)))
			prefix = prefix.slice(0, partial);
	}
	if (prefix.length === 0 || !text.startsWith(prefix)) return undefined;
	if (text.length <= limit) return text;
	let cut = Math.max(0, limit - truncatedMarker.length);
	if (cut > 0) {
		const code = text.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
	}
	return `${text.slice(0, cut)}${truncatedMarker}`;
}
