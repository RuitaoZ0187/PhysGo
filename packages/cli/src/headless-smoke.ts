// Phase 3 native CLI headless smoke: own entry + isolated host composition +
// offline faux provider. Never invokes the Pi CLI bundle or extension loader.

import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentSettleOutcome } from "@physgo/contracts";
import type { Runtime } from "@physgo/runtime";
import { createRuntimeHost, type RuntimeHostOptions } from "./host.ts";

export interface HeadlessSmokeOptions {
	readonly cwd: string;
	readonly agentDir: string;
	readonly prompt: string;
	readonly fauxReply: string;
	/** Drive one offline todo_write tool call through the native gated runtime. */
	readonly toolSmoke?: boolean;
	readonly homeDir: string;
	readonly tmpDir: string;
	/** Optional explicit clean env; defaults to a minimal PATH/HOME/TMPDIR env (never process.env). */
	readonly env?: NodeJS.ProcessEnv;
	/** Optional prompt runner seam (defaults to runtime.session.prompt(prompt)). */
	readonly promptRunner?: (runtime: Runtime) => Promise<void>;
	readonly hostOverrides?: Omit<RuntimeHostOptions, "cwd" | "agentDir" | "homeDir" | "tmpDir" | "env" | "session">;
}

export interface HeadlessSmokeResult {
	/** True only when the task reached a completed settlement (not merely "probe ran"). */
	readonly ok: boolean;
	/** Explicit task terminal outcome; empty/error/aborted/unknown are not success. */
	readonly taskOutcome: AgentSettleOutcome | "unknown";
	/** Final redacted settlement event observed for this task, if any. */
	readonly settled: {
		readonly outcome: AgentSettleOutcome;
		readonly aborted: boolean;
		readonly generation: number;
		readonly origin: string;
		readonly error?: string;
	} | null;
	readonly sessionId: string;
	readonly cwd: string;
	readonly extensionCount: number;
	readonly featureIds: readonly string[];
	readonly activeToolNames: readonly string[];
	readonly assistantText: string;
	readonly eventTypes: readonly string[];
	readonly toolEvents: readonly {
		readonly toolName: string;
		readonly toolCallId: string;
		readonly isError: boolean;
	}[];
}

export async function runHeadlessSmoke(options: HeadlessSmokeOptions): Promise<HeadlessSmokeResult> {
	if (typeof options.cwd !== "string" || options.cwd.trim().length === 0) {
		throw new Error("headless-smoke cwd is required");
	}
	if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
		throw new Error("headless-smoke agentDir is required");
	}
	if (typeof options.prompt !== "string" || options.prompt.trim().length === 0) {
		throw new Error("headless-smoke prompt is required");
	}
	if (typeof options.fauxReply !== "string") {
		throw new Error("headless-smoke fauxReply must be a string");
	}
	if (typeof options.homeDir !== "string" || options.homeDir.trim().length === 0) {
		throw new Error("headless-smoke homeDir is required");
	}
	if (typeof options.tmpDir !== "string" || options.tmpDir.trim().length === 0) {
		throw new Error("headless-smoke tmpDir is required");
	}

	const credentials = new InMemoryCredentialStore();
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		packagedCatalog: true,
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	if (model === undefined) {
		throw new Error("offline faux model was not registered");
	}
	if (options.toolSmoke === true) {
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"todo_write",
						{ todos: [{ content: "offline smoke todo", status: "pending" }] },
						{ id: "offline-tool-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(options.fauxReply),
		]);
	} else {
		faux.setResponses([fauxAssistantMessage(options.fauxReply)]);
	}

	const homeDir = options.homeDir;
	const tmpDir = options.tmpDir;
	const env =
		options.env ??
		Object.freeze({
			PATH: "/usr/bin:/bin",
			HOME: homeDir,
			TMPDIR: tmpDir,
		});
	let host: Awaited<ReturnType<typeof createRuntimeHost>> | undefined;
	try {
		host = await createRuntimeHost({
			...(options.hostOverrides ?? {}),
			cwd: options.cwd,
			agentDir: options.agentDir,
			env,
			homeDir,
			tmpDir,
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				...(options.toolSmoke === true ? { tools: ["todo_write"] } : {}),
			},
		});
		const eventTypes: string[] = [];
		const toolEvents: { toolName: string; toolCallId: string; isError: boolean }[] = [];
		let assistantText = "";
		const observed: { settled: HeadlessSmokeResult["settled"] } = { settled: null };
		const unsubscribe = host.runtime.events.subscribe((event) => {
			eventTypes.push(event.type);
			if (event.type === "assistant_text_delta") assistantText += event.delta;
			if (event.type === "tool_end") {
				toolEvents.push({
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					isError: event.isError,
				});
			}
			if (event.type === "agent_settled") {
				observed.settled = {
					outcome: event.outcome,
					aborted: event.aborted,
					generation: event.generation,
					origin: event.origin,
					...(event.error === undefined ? {} : { error: event.error }),
				};
			}
		});
		try {
			if (options.promptRunner !== undefined) await options.promptRunner(host.runtime);
			else await host.runtime.session.prompt(options.prompt);
		} finally {
			unsubscribe();
		}
		const settled = observed.settled;
		const taskOutcome = settled?.outcome ?? "unknown";
		return {
			ok: taskOutcome === "completed",
			taskOutcome,
			settled,
			sessionId: host.runtime.session.id,
			cwd: host.runtime.session.cwd,
			extensionCount: host.runtime.extensionCount,
			featureIds: host.runtime.featureIds,
			activeToolNames: host.runtime.activeToolNames,
			assistantText,
			eventTypes,
			toolEvents,
		};
	} finally {
		if (host !== undefined) await host.dispose();
	}
}
