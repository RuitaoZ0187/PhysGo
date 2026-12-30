// Historical renderer fixture. The controller, policy and session lifecycle under test are shared.

import type { RuntimeEvent, SessionBranchEntry } from "@physgo/contracts";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { createNativeAppHost } from "../../../ui/test/archive/native-app-host.ts";
import type { RuntimeHost } from "../../src/host.ts";
import { createController, type NativeTuiOptions, type ViewOptions } from "../../src/native-tui.ts";

export type { NativeTuiOptions } from "../../src/native-tui.ts";

function branchMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const rawBlock of content) {
		if (!rawBlock || typeof rawBlock !== "object") continue;
		const block = rawBlock as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("");
}

function branchToTranscriptLines(entries: readonly SessionBranchEntry[]): string[] {
	const lines: string[] = [];
	const toolNames = new Map<string, string>();
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message === undefined) continue;
		const message = entry.message;
		if (message.role === "user") {
			const text = branchMessageText(message.content);
			if (text.trim().length > 0) lines.push(`you: ${text}`);
			continue;
		}
		if (message.role === "assistant") {
			if (Array.isArray(message.content)) {
				for (const rawBlock of message.content) {
					if (!rawBlock || typeof rawBlock !== "object") continue;
					const block = rawBlock as { type?: unknown; text?: unknown; id?: unknown; name?: unknown };
					if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
						lines.push(`assistant: ${block.text}`);
					} else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
						toolNames.set(block.id, block.name);
					}
				}
			} else {
				const text = branchMessageText(message.content);
				if (text.trim().length > 0) lines.push(`assistant: ${text}`);
			}
			continue;
		}
		if (message.role === "toolResult") {
			const toolName =
				message.toolName ?? (message.toolCallId ? toolNames.get(message.toolCallId) : undefined) ?? "tool";
			lines.push(`tool ${toolName}: ${message.isError ? "error" : "ok"}`);
		}
	}
	return lines;
}

export async function createNativeTuiController(options: NativeTuiOptions) {
	const result = await createController(options, (init: ViewOptions) => {
		const spike = createNativeAppHost(init);
		const offlineFaux = !options.provider;
		const bannerLine = offlineFaux
			? "PhysGo native TUI (offline smoke)"
			: `PhysGo native TUI (${options.provider}/${options.model})`;
		const baseTranscript = [
			bannerLine,
			"Type a prompt, /new, /resume <id>, /fork [id], /clear or /quit · native editor",
		];
		let transcript: string[] = [...baseTranscript];
		let assistantLineIndex = -1;
		function handleRuntimeEvent(event: RuntimeEvent): void {
			if (event.type === "assistant_text_delta") {
				if (assistantLineIndex < 0) {
					transcript.push("assistant: ");
					assistantLineIndex = transcript.length - 1;
				}
				transcript[assistantLineIndex] = `${transcript[assistantLineIndex] ?? ""}${event.delta}`;
				spike.setTranscript(transcript);
			} else if (event.type === "tool_end") {
				transcript.push(`tool ${event.toolName}: ${event.isError ? "error" : "ok"}`);
				assistantLineIndex = -1;
				spike.setTranscript(transcript);
			} else if (event.type === "command_notice") {
				assistantLineIndex = -1;
				transcript.push(`notice [${event.level}]: ${redactRuntimeErrorText(event.message)}`);
				spike.setTranscript(transcript);
				spike.requestRender();
			} else if (event.type === "agent_settled") {
				assistantLineIndex = -1;
				if (event.outcome === "error") {
					transcript.push(`error: ${redactRuntimeErrorText(event.error ?? "model request failed")}`);
					spike.setTranscript(transcript);
				} else if (event.outcome === "empty") {
					transcript.push("error: model returned an empty response");
					spike.setTranscript(transcript);
				}
				spike.requestRender();
			}
		}

		return Object.assign(spike, {
			event: handleRuntimeEvent,
			bind(runtimeHost: RuntimeHost, _session: unknown, label?: string) {
				const built = runtimeHost;
				const modelLabel = init.model;
				if (label) spike.invalidateSession("session changed", built.runtime.session.generation);
				spike.setSessionInfo({
					sessionId: runtimeHost.runtime.session.id,
					model: modelLabel,
					thinking: "off",
				});
				transcript = [...baseTranscript, ...branchToTranscriptLines(runtimeHost.runtime.session.getBranch())];

				if (label) transcript.push(`session: ${label} ${built.runtime.session.id}`);
				assistantLineIndex = -1;
				spike.setTranscript(transcript);
			},
			line(text: string) {
				transcript.push(text);
				assistantLineIndex = -1;
				spike.setTranscript(transcript);
				spike.requestRender();
			},
			clear() {
				transcript = [bannerLine];
				assistantLineIndex = -1;
				spike.clearNotifications();
				spike.setTranscript(transcript);
			},
			prompt(text: string) {
				transcript.push(`you: ${text}`);
				assistantLineIndex = -1;
				spike.setTranscript(transcript);
			},
		});
	});
	return {
		get runtime() {
			return result.runtime;
		},
		get runtimeHost() {
			return result.runtimeHost;
		},
		host: result.host,
		submit: result.submit,
		stop: result.stop,
		whenIdle: result.whenIdle,
		waitForExit: result.waitForExit,
		isStopped: result.isStopped,
		getExitCode: result.getExitCode,
		render: (width?: number) => result.host.render(width),
		start() {
			result.host.start();
		},
	};
}
export type NativeTuiController = Awaited<ReturnType<typeof createNativeTuiController>>;
