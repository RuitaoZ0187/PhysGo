// Secure context-transform controller (Phase 1.1 atomic group).
//
// Transformers see a frozen, sanitized projection of the current model context.
// They may keep it (`undefined`) or return an array that preserves the input
// projection prefix and appends validated, sanitized derived user messages.
// Kernel-owned system prompts, tool declarations and hidden/signature blocks
// are never exposed or mutable through this port.

import type {
	ContextTransformContext,
	ContextTransformer,
	ContextTransformPort,
	SessionPort,
	Unsubscribe,
} from "@physgo/contracts";
import { projectProjectionContent, sanitizeProjectionText } from "./branch-projection.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TRANSFORM_MESSAGES = 4_096;
const MAX_DERIVED_MESSAGES_PER_PASS = 64;
const MAX_TOTAL_DERIVED_MESSAGES = 64;
const MAX_TOTAL_DERIVED_TEXT_CHARS = 64_000;
const MAX_CLONE_DEPTH = 24;
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export interface ContextTransformControllerOptions {
	readonly getSession: () => SessionPort;
	readonly getGeneration: () => number;
	readonly subscribeGeneration?: (listener: (generation: number) => void) => Unsubscribe;
	readonly timeoutMs?: number;
}

interface TransformerEntry {
	readonly transformer: ContextTransformer;
	readonly registeredGeneration: number;
}

export interface ContextTransformController {
	readonly port: ContextTransformPort;
	readonly size: number;
	apply(messages: readonly unknown[], signal?: AbortSignal): Promise<readonly unknown[]>;
	dispose(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (value && typeof value === "object" && !seen.has(value)) {
		seen.add(value);
		if (!Object.isFrozen(value)) Object.freeze(value);
		if (Array.isArray(value)) {
			for (const item of value) deepFreeze(item, seen);
		} else {
			for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item, seen);
		}
	}
	return value;
}

function cloneAndFreezeJson(value: unknown, depth = 0): unknown {
	if (depth > MAX_CLONE_DEPTH) {
		throw new Error("[contextTransform:INVALID_RETURN] Returned value is too deeply nested.");
	}
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (Array.isArray(value)) {
		if (value.length > MAX_TRANSFORM_MESSAGES) {
			throw new Error("[contextTransform:INVALID_RETURN] Returned array is too large.");
		}
		const out: unknown[] = [];
		for (let index = 0; index < value.length; index += 1) {
			out.push(cloneAndFreezeJson(value[index], depth + 1));
		}
		return Object.freeze(out);
	}
	if (!isPlainObject(value)) {
		throw new Error("[contextTransform:INVALID_RETURN] Returned value is not JSON-compatible.");
	}
	const record = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(record)) {
		if (DANGEROUS_KEYS.has(key)) {
			throw new Error("[contextTransform:INVALID_RETURN] Returned object contains a dangerous key.");
		}
		out[key] = cloneAndFreezeJson(record[key], depth + 1);
	}
	return Object.freeze(out);
}

function canonicalEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index += 1) {
			if (!canonicalEqual(left[index], right[index])) return false;
		}
		return true;
	}
	if (!isPlainObject(left) || !isPlainObject(right)) return false;
	const leftKeys = Object.keys(left).sort();
	const rightKeys = Object.keys(right).sort();
	if (leftKeys.length !== rightKeys.length) return false;
	for (let index = 0; index < leftKeys.length; index += 1) {
		const key = leftKeys[index];
		if (key !== rightKeys[index]) return false;
		if (!canonicalEqual(left[key], right[key])) return false;
	}
	return true;
}

function projectMessageForView(raw: unknown): Readonly<Record<string, unknown>> {
	if (!isPlainObject(raw) || typeof raw.role !== "string") {
		return deepFreeze({ role: "unknown", content: "[redacted]" });
	}
	const role = raw.role;
	if (role === "system") {
		return deepFreeze({ role: "system", content: "[redacted-system]" });
	}
	if (role === "user" || role === "assistant") {
		const content = projectProjectionContent(raw.content);
		return deepFreeze({ role, ...(content === undefined ? {} : { content }) });
	}
	if (role === "toolResult") {
		const content = projectProjectionContent(raw.content);
		return deepFreeze({
			role: "toolResult",
			...(typeof raw.toolCallId === "string" ? { toolCallId: raw.toolCallId } : {}),
			...(typeof raw.toolName === "string" ? { toolName: raw.toolName } : {}),
			...(raw.isError === true ? { isError: true } : {}),
			...(content === undefined ? {} : { content }),
		});
	}
	return deepFreeze({ role, content: "[redacted]" });
}

function buildSanitizedView(messages: readonly unknown[]): readonly unknown[] {
	return Object.freeze(messages.map((message) => projectMessageForView(message)));
}

function normalizeDerivedContent(raw: unknown): unknown {
	if (typeof raw === "string") {
		const sanitized = sanitizeProjectionText(raw);
		if (sanitized.length === 0) {
			throw new Error("[contextTransform:INVALID_RETURN] Derived message content is empty.");
		}
		return sanitized;
	}
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
		throw new Error("[contextTransform:INVALID_RETURN] Derived message content must be a string or text blocks.");
	}
	const blocks: Array<Record<string, unknown>> = [];
	for (const block of raw) {
		if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") {
			throw new Error("[contextTransform:INVALID_RETURN] Derived messages may contain only text blocks.");
		}
		for (const key of Object.keys(block)) {
			if (key !== "type" && key !== "text") {
				throw new Error("[contextTransform:INVALID_RETURN] Derived text blocks contain unknown fields.");
			}
		}
		blocks.push(Object.freeze({ type: "text", text: sanitizeProjectionText(block.text) }));
	}
	if (blocks.every((block) => block.text === "")) {
		throw new Error("[contextTransform:INVALID_RETURN] Derived message content is empty.");
	}
	return Object.freeze(blocks);
}

function validateDerivedMessage(raw: unknown): Readonly<Record<string, unknown>> {
	if (!isPlainObject(raw)) {
		throw new Error("[contextTransform:INVALID_RETURN] Derived message must be a plain object.");
	}
	for (const key of Object.keys(raw)) {
		if (key !== "role" && key !== "content") {
			throw new Error("[contextTransform:INVALID_RETURN] Derived message contains unknown fields.");
		}
	}
	if (raw.role !== "user") {
		throw new Error("[contextTransform:INVALID_RETURN] Derived messages must be user messages.");
	}
	return deepFreeze({
		role: "user",
		content: normalizeDerivedContent(raw.content),
	});
}

export function createReadOnlySessionView(session: SessionPort): SessionPort {
	const readOnlyError = () => new Error("[session:READ_ONLY] This session view is read-only.");
	const view: SessionPort = Object.freeze({
		get id() {
			return session.id;
		},
		get generation() {
			return session.generation;
		},
		cwd: session.cwd,
		getBranch: () => session.getBranch(),
		appendCustomEntry: () => {
			throw readOnlyError();
		},
		subscribe: () => {
			throw readOnlyError();
		},
		prompt: async () => {
			throw readOnlyError();
		},
		abort: async () => {
			throw readOnlyError();
		},
	});
	return view;
}

function derivedTextLength(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (Array.isArray(content)) {
		let total = 0;
		for (const block of content) {
			if (isPlainObject(block) && typeof block.text === "string") total += block.text.length;
		}
		return total;
	}
	return 0;
}

function cloneDerivedForModel(derived: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const content = derived.content;
	if (typeof content === "string") {
		return { role: "user", content, timestamp: Date.now() };
	}
	if (Array.isArray(content)) {
		return {
			role: "user",
			content: content.map((block) => ({ ...(block as Record<string, unknown>) })),
			timestamp: Date.now(),
		};
	}
	return { role: "user", content: "", timestamp: Date.now() };
}

export type PreviousTransformContext = (
	messages: readonly unknown[],
	signal?: AbortSignal,
) => readonly unknown[] | Promise<readonly unknown[]>;

/**
 * Compose the kernel's existing transformContext chain (hidden declarations,
 * forced prompt) with the secure feature-transform controller. The previous
 * chain always runs first; its output must be an array and is passed to the
 * controller, whose append-only validation preserves the existing prefix.
 */
export function composeTransformContext(
	previous: PreviousTransformContext | undefined,
	controller: ContextTransformController,
): (messages: readonly unknown[], signal?: AbortSignal) => Promise<readonly unknown[]> {
	return async (messages, signal) => {
		const transformed = previous ? await previous(messages, signal) : messages;
		if (!Array.isArray(transformed)) {
			throw new Error("[contextTransform:INVALID_PREVIOUS] Previous transformContext returned a non-array.");
		}
		return controller.apply(transformed, signal);
	};
}

export function createContextTransformController(
	options: ContextTransformControllerOptions,
): ContextTransformController {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error("invalid context transform timeout");
	}
	const transformers: TransformerEntry[] = [];
	const activeControllers = new Set<AbortController>();
	let disposed = false;

	const port: ContextTransformPort = Object.freeze({
		register(transformer: ContextTransformer): Unsubscribe {
			if (disposed) throw new Error("[contextTransform:DISPOSED] Context transform controller is disposed.");
			if (typeof transformer !== "function") {
				throw new Error("[contextTransform:INVALID_TRANSFORMER] Transformer must be a function.");
			}
			const entry: TransformerEntry = { transformer, registeredGeneration: options.getGeneration() };
			transformers.push(entry);
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				const index = transformers.indexOf(entry);
				if (index !== -1) transformers.splice(index, 1);
			};
		},
	});

	async function invokeTransformer(
		transformer: ContextTransformer,
		view: readonly unknown[],
		sessionView: SessionPort,
		parentSignal: AbortSignal | undefined,
		generation: number,
	): Promise<readonly unknown[] | undefined> {
		const callController = new AbortController();
		activeControllers.add(callController);
		let timedOut = false;
		let abortError: Error | undefined;
		let abortReject: ((error: Error) => void) | undefined;
		const abortPromise = new Promise<never>((_, reject) => {
			abortReject = reject;
		});
		const onCallAbort = () => {
			abortError = new Error(
				timedOut
					? "[contextTransform:TIMEOUT] Context transformer timed out."
					: "[contextTransform:ABORTED] Context transformer was aborted.",
			);
			abortReject?.(abortError);
		};
		callController.signal.addEventListener("abort", onCallAbort, { once: true });
		const onParentAbort = () => callController.abort();
		if (parentSignal?.aborted) callController.abort();
		else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
		const timer = setTimeout(() => {
			timedOut = true;
			callController.abort();
		}, timeoutMs);
		const context: ContextTransformContext = Object.freeze({
			session: sessionView,
			generation,
			signal: callController.signal,
		});
		try {
			const transformPromise = Promise.resolve().then(() => transformer(view, context));
			transformPromise.catch(() => {});
			const result = await Promise.race([transformPromise, abortPromise]);
			return result;
		} catch (error) {
			if (error === abortError) throw error;
			throw new Error(`[contextTransform:ERROR] ${errorMessage(error)}`);
		} finally {
			clearTimeout(timer);
			callController.signal.removeEventListener("abort", onCallAbort);
			parentSignal?.removeEventListener("abort", onParentAbort);
			activeControllers.delete(callController);
		}
	}

	return {
		port,
		get size(): number {
			return transformers.length;
		},
		async apply(messages: readonly unknown[], signal?: AbortSignal): Promise<readonly unknown[]> {
			if (disposed) throw new Error("[contextTransform:DISPOSED] Context transform controller is disposed.");
			if (signal?.aborted) {
				throw new Error("[contextTransform:ABORTED] Context transform was aborted before starting.");
			}
			const generation = options.getGeneration();
			const snapshot = transformers
				.filter((entry) => entry.registeredGeneration === generation)
				.map((entry) => entry.transformer);
			if (snapshot.length === 0) return messages;
			const session = options.getSession();
			const sessionView = createReadOnlySessionView(session);
			let view = buildSanitizedView(messages);
			const derived: Readonly<Record<string, unknown>>[] = [];
			let totalDerivedChars = 0;
			const requestController = new AbortController();
			const onParentAbort = () => requestController.abort();
			if (signal?.aborted) requestController.abort();
			else signal?.addEventListener("abort", onParentAbort, { once: true });
			const unsubGeneration = options.subscribeGeneration?.((nextGeneration) => {
				if (nextGeneration !== generation) requestController.abort();
			});
			const failIfStale = (): void => {
				if (disposed) throw new Error("[contextTransform:DISPOSED] Context transform controller is disposed.");
				if (signal?.aborted) {
					throw new Error("[contextTransform:ABORTED] Context transform was aborted.");
				}
				if (options.getGeneration() !== generation) {
					throw new Error(
						"[contextTransform:SESSION_CHANGED] Session generation changed during context transform.",
					);
				}
			};
			try {
				for (const transformer of snapshot) {
					failIfStale();
					let result: readonly unknown[] | undefined;
					try {
						result = await invokeTransformer(
							transformer,
							view,
							sessionView,
							requestController.signal,
							generation,
						);
					} catch (error) {
						if (options.getGeneration() !== generation) {
							throw new Error(
								"[contextTransform:SESSION_CHANGED] Session generation changed during context transform.",
							);
						}
						if (disposed)
							throw new Error("[contextTransform:DISPOSED] Context transform controller is disposed.");
						if (signal?.aborted) {
							throw new Error("[contextTransform:ABORTED] Context transform was aborted.");
						}
						throw error;
					}
					failIfStale();
					if (result === undefined) continue;
					if (!Array.isArray(result)) {
						throw new Error("[contextTransform:INVALID_RETURN] Transformer must return an array or undefined.");
					}
					const frozenResult = cloneAndFreezeJson(result) as readonly unknown[];
					if (frozenResult.length < view.length) {
						throw new Error("[contextTransform:MODIFIED_PREFIX] Transformer removed existing context messages.");
					}
					for (let index = 0; index < view.length; index += 1) {
						if (!canonicalEqual(frozenResult[index], view[index])) {
							throw new Error(
								"[contextTransform:MODIFIED_PREFIX] Transformer modified existing context messages.",
							);
						}
					}
					const extras = frozenResult.slice(view.length);
					if (extras.length > MAX_DERIVED_MESSAGES_PER_PASS) {
						throw new Error("[contextTransform:INVALID_RETURN] Transformer appended too many derived messages.");
					}
					if (extras.length === 0) continue;
					const validated = extras.map((item) => validateDerivedMessage(item));
					if (derived.length + validated.length > MAX_TOTAL_DERIVED_MESSAGES) {
						throw new Error("[contextTransform:INVALID_RETURN] Derived message budget exceeded.");
					}
					for (const message of validated) totalDerivedChars += derivedTextLength(message.content);
					if (totalDerivedChars > MAX_TOTAL_DERIVED_TEXT_CHARS) {
						throw new Error("[contextTransform:INVALID_RETURN] Derived message budget exceeded.");
					}
					derived.push(...validated);
					view = Object.freeze([...view, ...validated]);
				}
				if (derived.length === 0) return messages;
				return [...messages, ...derived.map((item) => cloneDerivedForModel(item))];
			} finally {
				unsubGeneration?.();
				signal?.removeEventListener("abort", onParentAbort);
			}
		},
		dispose(): void {
			disposed = true;
			transformers.length = 0;
			for (const controller of [...activeControllers]) controller.abort();
			activeControllers.clear();
		},
	};
}
