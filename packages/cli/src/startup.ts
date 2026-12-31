import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type AgentSession, buildInitialMessage, runPrintMode, runRpcMode } from "@earendil-works/pi-coding-agent";
import type { BackgroundFeature } from "@physgo/background";
import type { CommandNoticeLevel } from "@physgo/contracts";
import { UNAVAILABLE_QUESTION_PORT } from "@physgo/contracts";
import { type Runtime, redactRuntimeErrorText } from "@physgo/runtime";
import type { RuntimeHost } from "./host.ts";
import { resolveSkill, unknownWorkflowCommand } from "./kernel-commands.ts";
import {
	createController,
	createNativeTuiController,
	type InteractionView,
	type NativeTuiOptions,
} from "./native-tui.ts";
import { bySessionOrder, sessionCommands } from "./session-commands.ts";

interface StartupInput {
	messages: string[];
	fileArgs: string[];
	mode?: "text" | "json" | "rpc";
	exporting?: boolean;
	systemPrompt?: string;
	additions?: string[];
}

async function readInputFile(runtime: Runtime, path: string) {
	if (!runtime.activeToolNames.includes("read")) throw new Error("File input requires an enabled read tool");
	const result = await runtime.executeTool("read", { path });
	const details = result.details as { path?: string; truncated?: boolean } | undefined;
	const body = result.content[0]?.text;
	if (result.isError || !details?.path || details.truncated !== false || body === undefined || body.includes("\0"))
		throw new Error("Cannot attach file. Check read permissions, size and text format.");
	return { path: details.path, body: body.replace(/^\uFEFF/, "") };
}

async function readInputFiles(runtime: Runtime, paths: string[]) {
	let text = "";
	for (const input of paths) {
		const { body, path } = await readInputFile(runtime, input);
		if (body) text += `<file name="${path}">\n${body}\n</file>\n`;
	}
	return text;
}

// A CLI argument or a pipe may come from another program. Only the editor
// can assert direct-human provenance for commands and permission changes.
function startupPrompt(runtime: Runtime, text: string) {
	const warning = unknownWorkflowCommand(text, runtime.commands);
	if (warning) throw new Error(warning);
	if (!text.startsWith("/skill:")) return text;
	const expanded = resolveSkill(text, runtime);
	if (!expanded) throw new Error("Unknown skill. Use /skills.");
	return expanded;
}

async function prompt(runtime: Runtime, text: string) {
	await runtime.session.prompt(startupPrompt(runtime, text), { origin: "system" });
}

export function serializePrintEvent(event: unknown): string {
	return JSON.stringify(event, (key, value) => {
		if (
			/^(?:thinkingSignature|thoughtSignature|encrypted_content|signature|headers|apiKey|authorization|access_token|refresh_token)$/i.test(
				key,
			)
		)
			return undefined;
		if (value && typeof value === "object") {
			if (value.role === "system") return { role: "system", content: "[redacted]", timestamp: value.timestamp };
			if (typeof value.type === "string" && /^(?:thinking|reasoning|redacted_thinking)(?:_|$)/.test(value.type))
				return { type: value.type, redacted: true };
		}
		if (key === "errorMessage" || (key === "error" && typeof value === "string"))
			return redactRuntimeErrorText(value);
		return value;
	});
}

// One-shot print hosts otherwise dispose their attached children as soon as the last
// model response finishes. Keep signal handling and JSON event delivery active while draining.
export async function drainBashJobs(
	host: RuntimeHost,
	report: (event: {
		type: "background_job";
		jobId: string;
		status: string;
		exitCode: number | null;
		stopReason?: string;
	}) => void,
	previous?: ReadonlySet<string>,
) {
	const feature = host.features.find((f): f is BackgroundFeature => f.id === "background" && "manager" in f);
	if (!feature) return;
	const manager = feature.manager;
	const jobs = manager
		.jobsForSession(host.runtime.session.id)
		.filter((j) => !j.remoteJobId && !j.detached && (previous ? !previous.has(j.id) : j.handedOff));
	if (!jobs.length) return;
	await new Promise<void>((resolve) => {
		const check = () => {
			for (const job of [...jobs]) {
				if (job.status === "running" || job.status === "stopping") continue;
				jobs.splice(jobs.indexOf(job), 1);
				report({
					type: "background_job",
					jobId: job.id,
					status: job.status,
					exitCode: job.exitCode ?? null,
					...(job.stopReason ? { stopReason: job.stopReason } : {}),
				});
			}
			if (!jobs.length) {
				unsubscribe();
				resolve();
			}
		};
		const unsubscribe = manager.subscribe(check);
		check();
	});
}

export async function runStartup(
	options: NativeTuiOptions,
	{ messages, fileArgs, mode, exporting, systemPrompt, additions = [] }: StartupInput,
): Promise<number> {
	let stdinContent: string | undefined;
	if (!exporting && mode !== "rpc" && !process.stdin.isTTY) {
		process.stdin.setEncoding("utf8");
		let input = "";
		for await (const chunk of process.stdin) input += chunk;
		stdinContent = input.trim() || undefined;
	}
	let kernel: AgentSession | undefined;
	let boundHost: RuntimeHost | undefined;
	let notify: ((message: string, level: CommandNoticeLevel) => void) | undefined;
	const base = options.hostOverrides;
	options = {
		...options,
		hostOverrides: {
			...base,
			featureFactories: [
				...(base?.featureFactories ?? []),
				() =>
					sessionCommands(
						() => {
							if (!boundHost) throw new Error("No active session");
							return boundHost;
						},
						{ headless: !!mode, workflow: base?.workflow, work: base?.workflowWriteRoot },
					),
			],
		},
	};
	const line = (text: string) => {
		process.stderr.write(`${redactRuntimeErrorText(text)}\n`);
	};
	const view: InteractionView = {
		portsForGeneration: () => ({
			approvalPort: {
				async requestApproval({ requestId }) {
					return { requestId, status: "unavailable" };
				},
			},
			decisionPort: {
				async request({ requestId }) {
					return { requestId, action: "deny" };
				},
			},
			questionPort: UNAVAILABLE_QUESTION_PORT,
			notificationPort: {
				async notify(message) {
					// Attached completions have a structured stdout event in drainBashJobs.
					const details = message.details as
						| { reason?: string; remoteJobId?: string; detached?: boolean }
						| undefined;
					if (
						message.source === "background" &&
						details?.reason === "finished" &&
						!details.detached &&
						!details.remoteJobId
					)
						return;
					line(message.source + " (untrusted): " + message.content);
				},
			},
		}),
		bind(host, session) {
			boundHost = host;
			kernel = session;
		},
		event(event) {
			if (event.type === "command_notice") {
				if (notify) notify(redactRuntimeErrorText(event.message, 2048), event.level);
				else line(event.message);
			}
		},
		line,
		clear() {},
		start() {},
		dispose() {},
		setCommands() {},
		setEditorSubmitHandler() {},
	};
	// Obtain the same permission snapshot as /export, without running the source
	// session's hooks or appending model and thinking changes to its transcript.
	if (exporting) {
		const { sessionId, sessionAction, cwd, agentDir, hostOverrides } = options;
		const root = hostOverrides?.workflow ? hostOverrides.workflowWriteRoot : cwd;
		if (!root || !sessionId || sessionAction !== "resume") throw new Error("Select a managed session to export");
		const { openProductSession } = await import("./session-lifecycle.ts");
		const { exportSession } = await import("./session-transfer.ts");
		const source = openProductSession({ cwd, agentDir, action: "resume", sessionId });
		const controller = await createController(
			{ ...options, noSession: true, sessionId: undefined, sessionAction: undefined },
			() => view,
		);
		try {
			const { workspace, configError, tmpDirError, secrets } = controller.runtimeHost.permission.snapshot;
			if (!workspace || configError || tmpDirError) throw new Error("Invalid export workspace");
			const path = exportSession(source.manager, root, messages.length ? `"${messages[0]}"` : "", secrets);
			process.stdout.write(`Exported to: ${path}\n`);
			return 0;
		} finally {
			await controller.stop();
		}
	}
	// Resolve prompt files once, before opening or naming a persistent session. As in Pi,
	// values that do not name a file are literal. The default loader never reads them itself.
	if (systemPrompt || additions.length) {
		let reader: Awaited<ReturnType<typeof createController>> | undefined;
		const resolveInput = async (value: string) => {
			if (!existsSync(resolve(options.cwd, value))) return value;
			reader ??= await createController(
				{
					...options,
					noSession: true,
					sessionName: undefined,
					sessionId: undefined,
					sessionAction: undefined,
					parentSessionId: undefined,
				},
				() => view,
			);
			return (await readInputFile(reader.runtime, value)).body;
		};
		try {
			const identity = systemPrompt ? await resolveInput(systemPrompt) : undefined;
			const promptAdditions = [];
			for (const item of additions) promptAdditions.push(await resolveInput(item));
			options = {
				...options,
				hostOverrides: {
					...options.hostOverrides,
					...(identity?.trim() ? { systemIdentity: identity } : {}),
					promptAdditions,
				},
			};
		} finally {
			await reader?.stop();
		}
	}
	// Skip temporary controllers used solely for exports or reading prompt files.
	if (!base?.noMcp) options = { ...options, hostOverrides: { ...options.hostOverrides, managedMcp: true } };
	const controller = mode ? await createController(options, () => view) : await createNativeTuiController(options);
	try {
		if (mode === "rpc") {
			if (!kernel) throw new Error("Missing managed session");
			return await runRpcMode({
				managed: true,
				setNotify(send) {
					notify = send;
				},
				get session() {
					return kernel!;
				},
				get commands() {
					return [...controller.runtime.commands].sort(bySessionOrder);
				},
				transition: (command) => controller.transitionRpc(command),
				serialize: serializePrintEvent,
				async prompt(text, opts) {
					const runtime = controller.runtime;
					await runtime.promptFromRpc(startupPrompt(runtime, text), opts);
				},
				abort: () => controller.runtime.session.abort(),
				dispose: () => controller.stop(),
			});
		}
		if (!mode) await controller.start();
		const fileText = await readInputFiles(controller.runtime, fileArgs);
		const { initialMessage } = buildInitialMessage({ parsed: { messages }, fileText, stdinContent });
		if (mode) {
			if (!kernel) throw new Error("Missing managed session");
			return await runManagedPrint(controller.runtimeHost, kernel, () => controller.stop(), {
				initialMessage,
				messages,
				mode,
			});
		}
		for (const text of [initialMessage, ...messages]) {
			if (controller.isStopped()) break;
			if (text) await prompt(controller.runtime, text);
		}
		return await controller.waitForExit();
	} catch (error) {
		await controller.stop();
		throw error;
	}
}

export async function runManagedPrint(
	host: RuntimeHost,
	kernel: AgentSession,
	dispose: () => Promise<void>,
	input: { initialMessage?: string; messages: string[]; mode: "text" | "json" },
) {
	const manager = host.features.find((f): f is BackgroundFeature => f.id === "background" && "manager" in f)?.manager;
	const previous = new Set(manager?.jobsForSession(host.runtime.session.id).map((j) => j.id));
	const receipts: string[] = [];
	let promptsLeft = input.messages.length + (input.initialMessage ? 1 : 0);
	const code = await runPrintMode(
		{
			managed: true,
			session: kernel,
			dispose,
			async prompt(text) {
				await prompt(host.runtime, text);
				if (--promptsLeft === 0)
					await drainBashJobs(
						host,
						(event) => {
							if (input.mode === "json") receipts.push(serializePrintEvent(event));
							else
								process.stderr.write(
									"Background job " +
										event.jobId +
										" " +
										event.status +
										" (" +
										(event.stopReason ?? "unknown") +
										")\n",
								);
						},
						previous,
					);
			},
			errorText: (err) => redactRuntimeErrorText(err),
			serialize: serializePrintEvent,
		},
		input,
	);
	// The kernel redirects ordinary stdout while it owns the JSON stream.
	for (const receipt of receipts) process.stdout.write(receipt + "\n");
	return code;
}
