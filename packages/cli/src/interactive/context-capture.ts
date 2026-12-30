import { createHash } from "node:crypto";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { AgentSession, CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import {
	type CapturedRequest,
	captureRequest,
	NO_PAYLOAD_REASON,
	PayloadGuard,
	type RequestMessage,
	type RequestSnapshot,
	SnapshotBuilder,
} from "@physgo/context-view";
import { redactRuntimeErrorText } from "@physgo/runtime";

const captureLifetimeMs = 2 * 60_000;
const credentials =
	/^(?:authorization|api[_-]?key|password|client[_-]?secret|access[_-]?token|refresh[_-]?token|secret)$/iu;
export interface CaptureEnvironment {
	readonly modelKey: string;
	readonly toolsKey: string;
	readonly promptHash: string;
}
interface CapturedInfo {
	readonly snapshot: RequestSnapshot;
	readonly capturedAt: number;
	readonly environment?: CaptureEnvironment;
}
const readers = new WeakMap<AgentSession, () => CapturedInfo | undefined>();

export function latestContextRequest(session: AgentSession): RequestSnapshot | undefined {
	return readers.get(session)?.()?.snapshot;
}

export function latestContextRequestInfo(session: AgentSession): CapturedInfo | undefined {
	return readers.get(session)?.();
}

function sanitizedData(value: unknown, key = ""): unknown {
	if (credentials.test(key)) return "[REDACTED]";
	if (typeof value === "string") return redactRuntimeErrorText(value, 12_000);
	if (Array.isArray(value)) return value.map((item) => sanitizedData(item));
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([name, child]) => [redactRuntimeErrorText(name, 400), sanitizedData(child, name)]),
	);
}

export function createContextCapture() {
	let session: AgentSession | undefined;
	let unsubscribe: (() => void) | undefined;
	let expires: NodeJS.Timeout | undefined;
	let latest: RequestSnapshot | undefined;
	let latestAt: number | undefined;
	let count = 0;
	let pending:
		| {
				id: number;
				sessionId: string;
				leaf: string | null;
				verifiedLeaf?: string | null;
				request?: CapturedRequest;
				pairModel?: CapturedRequest["requestModel"];
				environment?: CaptureEnvironment;
				paired: boolean;
				confirmed: boolean;
		  }
		| undefined;

	const builder = new SnapshotBuilder({
		publish(snapshot) {
			if (snapshot.id === pending?.id) {
				// SnapshotBuilder owns the short-lived raw diff. The retained view gets a sanitized copy.
				latest = sanitizedData(snapshot) as RequestSnapshot;
				latestAt = Date.now();
			}
		},
	});
	const guard = new PayloadGuard({
		publisher: builder,
		blockImages: () => session?.settingsManager.getBlockImages() === true,
	});

	function clear() {
		if (expires) clearTimeout(expires);
		expires = undefined;
		pending = undefined;
		latest = undefined;
		latestAt = undefined;
		builder.clear();
		guard.clear();
	}

	function read(): CapturedInfo | undefined {
		if (!session || !pending || !latest) return undefined;
		const manager = session.sessionManager;
		const leaf = manager.getLeafId();
		const captureLeaf = pending.leaf;
		const branch = manager.getBranch();
		const captureIndex = captureLeaf === null ? -1 : branch.findIndex(({ id }) => id === captureLeaf);
		if (
			manager.getSessionId() !== pending.sessionId ||
			captureLeaf === null ||
			(captureIndex < 0 && pending.verifiedLeaf !== leaf) ||
			(captureIndex >= 0 && branch.slice(captureIndex + 1).some((entry) => entry.type === "compaction"))
		) {
			clear();
			return undefined;
		}
		pending.verifiedLeaf = leaf;
		return {
			snapshot: latest,
			capturedAt: latestAt ?? Date.now(),
			...(pending.environment ? { environment: pending.environment } : {}),
		};
	}

	function attach(owner: AgentSession) {
		session = owner;
		readers.set(owner, read);
		unsubscribe = owner.subscribe((event) => {
			const active = pending;
			if (!active) return;
			if (
				(event.type === "message_start" || event.type === "message_end") &&
				event.message.role === "assistant" &&
				active.paired &&
				!active.confirmed
			) {
				active.confirmed = true;
				active.request = undefined;
				const message = event.message;
				guard.confirm(
					active.id,
					{ api: message.api, provider: message.provider, model: message.model },
					(provider, id) => {
						const payloadModel = active.pairModel;
						if (payloadModel?.provider === provider && payloadModel.id === id) return payloadModel;
						return owner.modelRuntime.getModel(provider, id);
					},
				);
			}
			if (event.type !== "agent_settled") return;
			active.request = undefined;
			active.pairModel = undefined;
			if (!active.paired) {
				builder.settleGuard(active.id, { status: "incomplete", reason: NO_PAYLOAD_REASON });
				builder.release(active.id);
			} else if (!active.confirmed) {
				guard.finishUnconfirmed(active.id);
			}
		});
	}

	const observe: NonNullable<CreateAgentSessionOptions["nativeObserveAgentRequest"]> = (model, context) => {
		if (!session) return;
		clear();
		const manager = session.sessionManager;
		const request = captureRequest({
			id: ++count,
			origin: "real-turn",
			messages: context.messages,
			sessionManager: manager,
			effectivePrompt: getCurrentSystemPrompt(context.messages),
			probe: { filterMessages: (messages: readonly RequestMessage[]) => messages },
			requestModel: model,
		});
		const id = request.id;
		const activeTools = Array.isArray(session.getActiveToolNames?.()) ? [...session.getActiveToolNames()].sort() : [];
		const environment: CaptureEnvironment = {
			modelKey: JSON.stringify([model.provider ?? null, model.id ?? null, model.api ?? null]),
			toolsKey: activeTools.join("\u0000"),
			promptHash: createHash("sha256")
				.update(String(session.systemPrompt ?? ""))
				.digest("hex"),
		};
		pending = {
			id,
			sessionId: manager.getSessionId(),
			leaf: request.baseline.leafId,
			request,
			environment,
			paired: false,
			confirmed: false,
		};
		builder.build(request);
		expires = setTimeout(clear, captureLifetimeMs);
		expires.unref();
		return (payload, payloadModel) => {
			const active = pending;
			if (active?.id !== id || !active.request) return;
			if (active.paired) {
				// A provider can retry or reroute before the assistant starts. Compare its latest payload.
				guard.clear();
				active.paired = false;
				builder.settleGuard(id, { status: "pending" });
			}
			guard.accept(active.request, payload);
			active.paired = true;
			active.pairModel = {
				provider: payloadModel.provider,
				id: payloadModel.id,
				api: payloadModel.api,
				input: [...payloadModel.input],
				compat: payloadModel.compat,
			};
		};
	};

	function dispose() {
		unsubscribe?.();
		unsubscribe = undefined;
		if (session) readers.delete(session);
		session = undefined;
		clear();
	}

	return { attach, observe, dispose };
}
