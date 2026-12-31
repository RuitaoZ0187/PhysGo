#!/usr/bin/env node
// Minimal own entry for PhysGoAgent staging. It never invokes the Pi CLI bundle.

import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const DATA_FORMAT = "pg-data-1";

export function readBuildInfo() {
	const manifest = new URL("../../../manifest.json", import.meta.url);
	if (!existsSync(manifest)) return undefined;
	return JSON.parse(readFileSync(manifest, "utf8")) as {
		buildId: string;
		sourceCommit: string;
		sourceDirty: boolean | null;
		dataFormat: string;
		productVersion: string;
	};
}

const USAGE = `usage: physgo --version
       physgo doctor [--cwd <dir> --agent-dir <dir> --home-dir <dir> --tmp-dir <dir> --data-dir <dir> --old-data-dir <dir> --node <path>]
         Check --node against the running executable. Exit 0 on success, 1 on failed checks, 2 on invalid arguments.
       physgo runtime-check [--cwd <dir>] [--agent-dir <dir>]
       physgo headless-smoke --cwd <dir> --agent-dir <dir> --home-dir <dir> --tmp-dir <dir> --prompt <text> [--faux-reply <text>] [--tool-smoke]
       physgo tui --cwd <dir> --agent-dir <dir> --home-dir <dir> --tmp-dir <dir> [--faux-reply <text>] [--subagents] [--workflow read|local] [--workflow-work-dir <absolute-dir> [--workflow-worker]] [--provider <name>] [--mode text|json|rpc] [--model <pattern>] [--models <patterns>] [--system-prompt <text>] [--append-system-prompt <text>] [--use-theme <name>] [--tui-mode fullscreen|regular] [--thinking <level>] [--list-models [search]] [--name <title>] [--export <session> [output.html]] [--no-skills] [--no-context-files] [-c|-r|--session <id>|--fork <id>] [--session-action new|resume|fork --session-id <id> [--parent-session-id <id>]]
`;

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
	const command = argv[0] ?? "--help";
	if (command === "--version" || command === "version") {
		if (argv.length > 1) {
			process.stderr.write(`invalid ${command} argument: ${argv[1] ?? ""}\n${USAGE}`);
			return 2;
		}
		process.stdout.write(`physgo ${VERSION}\n`);
		return 0;
	}
	if (command === "--help" || command === "-h" || command === "help") {
		if (argv.length > 1) {
			process.stderr.write(`invalid ${command} argument: ${argv[1] ?? ""}\n${USAGE}`);
			return 2;
		}
		process.stdout.write(USAGE);
		return 0;
	}
	if (command === "headless-smoke") {
		let cwd: string | undefined;
		let agentDir: string | undefined;
		let homeDir: string | undefined;
		let tmpDir: string | undefined;
		let prompt: string | undefined;
		let fauxReply = "offline smoke ok";
		let toolSmoke = false;
		for (let index = 1; index < argv.length; index += 1) {
			const arg = argv[index];
			const value = argv[index + 1];
			if (arg === "--cwd" && value !== undefined) {
				cwd = value;
				index += 1;
			} else if (arg === "--agent-dir" && value !== undefined) {
				agentDir = value;
				index += 1;
			} else if (arg === "--home-dir" && value !== undefined) {
				homeDir = value;
				index += 1;
			} else if (arg === "--tmp-dir" && value !== undefined) {
				tmpDir = value;
				index += 1;
			} else if (arg === "--prompt" && value !== undefined) {
				prompt = value;
				index += 1;
			} else if (arg === "--faux-reply" && value !== undefined) {
				fauxReply = value;
				index += 1;
			} else if (arg === "--tool-smoke") {
				toolSmoke = true;
			} else {
				process.stderr.write(`invalid headless-smoke argument: ${arg ?? ""}\n${USAGE}`);
				return 2;
			}
		}
		if (
			cwd === undefined ||
			cwd.trim().length === 0 ||
			agentDir === undefined ||
			agentDir.trim().length === 0 ||
			homeDir === undefined ||
			homeDir.trim().length === 0 ||
			tmpDir === undefined ||
			tmpDir.trim().length === 0 ||
			prompt === undefined ||
			prompt.trim().length === 0
		) {
			process.stderr.write(
				`headless-smoke requires --cwd, --agent-dir, --home-dir, --tmp-dir and --prompt with non-empty values\n${USAGE}`,
			);
			return 2;
		}
		const resolvedCwd = resolve(cwd);
		const resolvedAgentDir = resolve(agentDir);
		const resolvedHomeDir = resolve(homeDir);
		const resolvedTmpDir = resolve(tmpDir);
		const { scienceCandidates } = await import("@physgo/permission");
		const env: NodeJS.ProcessEnv = {
			...scienceCandidates(process.env),
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: resolvedHomeDir,
			TMPDIR: resolvedTmpDir,
			...(process.env.LANG === undefined ? {} : { LANG: process.env.LANG }),
			...(process.env.PI_OFFLINE === undefined ? {} : { PI_OFFLINE: process.env.PI_OFFLINE }),
		};
		const { runHeadlessSmoke } = await import("./headless-smoke.ts");
		const result = await runHeadlessSmoke({
			cwd: resolvedCwd,
			agentDir: resolvedAgentDir,
			homeDir: resolvedHomeDir,
			tmpDir: resolvedTmpDir,
			env,
			prompt,
			fauxReply,
			toolSmoke,
		});
		process.stdout.write(`${JSON.stringify(result)}\n`);
		return result.ok ? 0 : 1;
	}
	if (command === "doctor") {
		const values: Record<string, string | undefined> = {};
		for (let index = 1; index < argv.length; index += 1) {
			const arg = argv[index];
			const value = argv[index + 1];
			if (
				arg !== undefined &&
				["--cwd", "--agent-dir", "--home-dir", "--tmp-dir", "--data-dir", "--old-data-dir", "--node"].includes(arg)
			) {
				if (!value?.trim() || value.startsWith("--")) {
					process.stderr.write(`doctor option requires a value: ${arg}\n`);
					return 2;
				}
				values[arg] = value;
				index += 1;
			} else {
				process.stderr.write(`invalid doctor argument: ${arg ?? ""}\n`);
				return 2;
			}
		}
		const cwd = resolve(values["--cwd"] ?? process.cwd());
		const dataDir = values["--data-dir"] ? resolve(values["--data-dir"]!) : undefined;
		const oldDir = values["--old-data-dir"] ? resolve(values["--old-data-dir"]!) : undefined;
		let oldStatus = "not-configured";
		if (oldDir) {
			try {
				const info = lstatSync(oldDir);
				if (info.isSymbolicLink()) oldStatus = "unsafe-link (ignored read-only)";
				else if (info.isDirectory()) {
					const entries = readdirSync(oldDir).length;
					oldStatus = `present-readonly (${entries} entries; migration not performed)`;
				} else oldStatus = "unexpected-file (ignored read-only)";
			} catch {
				oldStatus = "absent";
			}
		}
		const root = fileURLToPath(new URL("../../../", import.meta.url));
		const build = readBuildInfo();
		const displayHome = process.env.PHYSGO_DISPLAY_HOME;
		const redact = (path?: string) => {
			if (!path) return "(not provided)";
			if (displayHome && path.startsWith(`${displayHome}/`)) return `~${path.slice(displayHome.length)}`;
			return path.replace(/^\/(home|mnt\/c\/Users)\/[^/]+/, "/$1/<user>");
		};
		const check = (path: string) => {
			try {
				accessSync(path, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		};
		// Compare with the actual runtime. Doctor must not execute a user-supplied binary.
		const node = resolve(values["--node"] ?? process.execPath);
		let nodeStatus: string;
		try {
			accessSync(node, constants.X_OK);
			nodeStatus = realpathSync(node) === realpathSync(process.execPath) ? "ok" : "not the running Node";
		} catch {
			nodeStatus = "missing or not executable";
		}
		// The launcher also runs doctor before first use. Its default profile paths
		// can be pending creation, but an arbitrary missing directory is an error.
		const managed = dataDir && dirname(dataDir) === process.env.PHYSGO_DATA_ROOT ? dataDir : undefined;
		let directoriesOK = true;
		const directory = (label: string, value?: string, planned?: string, writable = true) => {
			if (!value) return `${label} (not provided)`;
			const path = resolve(value);
			let parent = path;
			try {
				if (path === planned) {
					while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false })) {
						parent = dirname(parent);
					}
				}
				if (statSync(parent).isDirectory()) {
					accessSync(parent, constants.R_OK | constants.X_OK | (writable ? constants.W_OK : 0));
					return `${label} ${redact(path)} · ${path === parent ? "ok" : "pending first use"}`;
				}
			} catch {
				// Report all invalid paths together without exposing unredacted OS errors.
			}
			directoriesOK = false;
			return `${label} ${redact(path)} · missing or inaccessible directory`;
		};
		const required = [
			"packages/ai/dist/models.generated.js",
			"packages/ai/dist/providers/data/.manifest.json",
			"packages/ai/dist/providers/data/openai.json",
			"packages/agent/dist/index.js",
			"packages/tui/dist/index.js",
			"packages/coding-agent/dist/index.js",
			"packages/features/workflow/repository-skills/SHA256SUMS",
			"packages/cli/src/subagent-worker.ts",
			"packages/cli/src/workflow-local-worker.ts",
			"packages/cli/src/interactive/research-worker.ts",
			"node_modules/mathjax/package.json",
			"node_modules/@mathjax/mathjax-newcm-font/package.json",
			"node_modules/sixel/package.json",
			"node_modules/sharp/package.json",
			...(build ? ["sbom.json", "LICENSE", "launch", "manage"] : []),
		];
		const missing = required.filter((path) => !existsSync(join(root, path)));
		if (build && !check("/usr/bin/flock")) missing.push("flock");
		const formatMarker = dataDir && join(dataDir, ".format");
		const metadataOK =
			(!build || (build.productVersion === VERSION && build.dataFormat === DATA_FORMAT)) &&
			(!formatMarker || !existsSync(formatMarker) || readFileSync(formatMarker, "utf8").trim() === DATA_FORMAT);
		const options = {
			project: "git",
			sandbox: "bwrap",
			remote: "ssh",
			tex: "pdflatex",
			pdf: "pdftoppm",
			installer: "python3",
		};
		const lines = [
			`physgo ${VERSION} · ${process.env.PHYSGO_CHANNEL ?? "source"} · ${build?.buildId ?? "unpackaged"}`,
			...(build ? [`source ${build.sourceCommit} · dirty ${build.sourceDirty ?? "unknown"}`] : []),
			`data format ${DATA_FORMAT}`,
			`entry ${redact(build ? join(root, "launch") : fileURLToPath(import.meta.url))}`,
			`node ${redact(process.execPath)} (${process.version})`,
			`node path ${redact(node)} · ${nodeStatus}`,
			directory("workspace", cwd, undefined, false),
			directory("home dir", values["--home-dir"], managed && join(managed, "user", "home")),
			directory("tmp dir", values["--tmp-dir"], managed && join(managed, "user", "tmp")),
			directory("agent dir", values["--agent-dir"], managed && join(managed, "user", "agent")),
			directory("data dir", dataDir, managed),
			`old data ${oldStatus}`,
			`required bash=${check("/bin/bash") ? "ok" : "missing"} resources=${missing.length ? `missing ${missing.join(", ")}` : "present"}`,
			...(metadataOK ? [] : ["Version or data format mismatch. Check manage status before reopening."]),
			`optional workspace scan · /usr/bin/find ${check("/usr/bin/find") ? "available" : "missing"}`,
			...Object.entries(options).map(
				([feature, tool]) =>
					`optional ${feature} · ${tool} ${["/usr/local/bin", "/usr/bin", "/bin"].some((bin) => check(join(bin, tool))) ? "available" : "missing"}`,
			),
		];
		process.stdout.write(`${lines.map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n")}\n`);
		return missing.length || !metadataOK || !check("/bin/bash") || !directoriesOK || nodeStatus !== "ok" ? 1 : 0;
	}
	if (command === "tui") {
		let cwd: string | undefined;
		let agentDir: string | undefined;
		let homeDir: string | undefined;
		let tmpDir: string | undefined;
		let fauxReply: string | undefined;
		let minimalTools = false;
		let workflowWorker = false;
		let useModelForAgents = false;
		let combined = false;
		let workflow: "read" | "local" | undefined;
		let workflowWriteRoot: string | undefined;
		let provider: string | undefined;
		let model: string | undefined;
		let modelPatterns: string[] | undefined;
		let useTheme: string | undefined;
		let tuiMode: "regular" | "fullscreen" | undefined;
		let requestedThinking: string | undefined;
		let listModelsSearch: string | undefined;
		const fileArgs: string[] = [];
		let messages: string[] = [];
		let print = false;
		let noSession = false;
		let sessionName: string | undefined;
		let noSkills = false;
		let noContextFiles = false;
		let general = false;
		let noMcp = false;
		let verbose = false;
		let systemPrompt: string | undefined;
		const additions: string[] = [];
		let exporting = false;
		let mode: "text" | "json" | "rpc" | undefined;
		const toolFilter: NonNullable<import("./host.ts").RuntimeHostOptions["toolFilter"]> = {};
		let start: { kind: "resume" } | { kind: "continue" } | { kind: "session" | "fork"; value: string } | undefined;
		let sessionAction: "new" | "resume" | "fork" | undefined;
		let sessionId: string | undefined;
		let parentSessionId: string | undefined;
		for (let index = 1; index < argv.length; index += 1) {
			const arg = argv[index];
			const value = argv[index + 1];
			if (arg === "--cwd" && value !== undefined) {
				cwd = value;
				index += 1;
			} else if (arg === "--agent-dir" && value !== undefined) {
				agentDir = value;
				index += 1;
			} else if (arg === "--home-dir" && value !== undefined) {
				homeDir = value;
				index += 1;
			} else if (arg === "--tmp-dir" && value !== undefined) {
				tmpDir = value;
				index += 1;
			} else if (arg === "--faux-reply" && value !== undefined) {
				fauxReply = value;
				index += 1;
			} else if (arg === "--general") {
				general = true;
			} else if (arg === "--no-mcp") {
				noMcp = true;
			} else if (arg === "--verbose") {
				verbose = true;
			} else if (arg === "--minimal-tools") {
				minimalTools = true;
			} else if (arg === "--combined") {
				combined = true;
			} else if (arg === "--subagents") {
				useModelForAgents = true;
			} else if (arg === "--workflow-worker") {
				workflowWorker = true;
			} else if (arg === "--workflow-work-dir" && value && isAbsolute(value) && workflowWriteRoot === undefined) {
				workflowWriteRoot = resolve(value);
				index += 1;
			} else if (arg === "--workflow" && (value === "read" || value === "local") && !workflow) {
				workflow = value;
				index += 1;
			} else if (arg === "--") {
				messages = argv.slice(index + 1);
				break;
			} else if ((arg === "--system-prompt" || arg === "--append-system-prompt") && value?.trim()) {
				if (arg === "--system-prompt") systemPrompt = value;
				else additions.push(value);
				index++;
			} else if (arg === "--export" && !start && value?.trim()) {
				exporting = true;
				start = { kind: "session", value };
				index++;
			} else if (arg === "--input-file" && value) {
				fileArgs.push(value);
				index++;
			} else if (arg === "--print" || arg === "-p") {
				print = true;
			} else if (arg === "--mode" && (value === "json" || value === "text" || value === "rpc")) {
				mode = value;
				index++;
			} else if (arg === "--offline") {
				process.env.PI_OFFLINE = "1";
			} else if (arg === "--name" || arg === "-n") {
				const name = value?.trim();
				if (!name || name.length > 160 || /[\p{Cc}\p{Cf}]/u.test(name)) {
					process.stderr.write("Use a short single-line session name\n");
					return 2;
				}
				sessionName = name;
				index++;
			} else if (arg === "--no-skills" || arg === "-ns") {
				noSkills = true;
			} else if (arg === "--no-context-files" || arg === "-nc") {
				noContextFiles = true;
			} else if (arg === "--no-session") {
				noSession = true;
			} else if (arg === "--no-tools") {
				toolFilter.noTools = true;
			} else if (arg === "--no-builtin-tools") {
				toolFilter.noBuiltinTools = true;
			} else if ((arg === "--tools" || arg === "--exclude-tools") && value?.trim()) {
				toolFilter[arg === "--tools" ? "tools" : "excludeTools"] = value
					.split(",")
					.map((item) => item.trim())
					.filter(Boolean);
				index++;
			} else if (arg === "--models" && value?.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)) {
				modelPatterns = value
					.split(",")
					.map((pattern) => pattern.trim())
					.filter(Boolean);
				index++;
			} else if (arg === "--use-theme") {
				const { isManagedTheme } = await import("./managed-settings.ts");
				if (!isManagedTheme(value)) {
					process.stderr.write("Choose a bundled theme: system, dark, light or physgo-system\n");
					return 2;
				}
				useTheme = value;
				index++;
			} else if (arg === "--tui-mode" && (value === "regular" || value === "fullscreen")) {
				tuiMode = value;
				index++;
			} else if (arg === "--thinking" && value !== undefined && requestedThinking === undefined) {
				requestedThinking = value;
				index++;
			} else if (arg === "--list-models" && listModelsSearch === undefined) {
				listModelsSearch = value !== undefined && !value.startsWith("-") ? argv[++index] : "";
			} else if ((arg === "-c" || arg === "--continue") && !start) {
				start = { kind: "continue" };
			} else if ((arg === "-r" || arg === "--resume") && !start) {
				start = { kind: "resume" };
			} else if ((arg === "--session" || arg === "--fork") && !start && value?.trim()) {
				start = { kind: arg === "--session" ? "session" : "fork", value };
				index++;
			} else if (arg === "--provider" && value !== undefined) {
				provider = value;
				index += 1;
			} else if (arg === "--model" && value !== undefined) {
				model = value;
				index += 1;
			} else if (arg === "--session-action" && value !== undefined) {
				if (value !== "new" && value !== "resume" && value !== "fork") {
					process.stderr.write(`invalid tui --session-action: ${value} (expected new|resume|fork)\n${USAGE}`);
					return 2;
				}
				sessionAction = value;
				index += 1;
			} else if (arg === "--session-id" && value !== undefined) {
				sessionId = value;
				index += 1;
			} else if (arg === "--parent-session-id" && value !== undefined) {
				parentSessionId = value;
				index += 1;
			} else {
				process.stderr.write(`invalid tui argument: ${arg ?? ""}\n${USAGE}`);
				return 2;
			}
		}
		if (
			cwd === undefined ||
			cwd.trim().length === 0 ||
			agentDir === undefined ||
			agentDir.trim().length === 0 ||
			homeDir === undefined ||
			homeDir.trim().length === 0 ||
			tmpDir === undefined ||
			tmpDir.trim().length === 0 ||
			(noSession && (start || sessionAction || parentSessionId)) ||
			(model !== undefined && !model.trim()) ||
			(start &&
				(sessionAction !== undefined ||
					parentSessionId !== undefined ||
					(sessionId !== undefined && start.kind !== "fork"))) ||
			(provider !== undefined &&
				(provider.trim().length === 0 || model === undefined || model.trim().length === 0)) ||
			(sessionAction === "resume" && (sessionId === undefined || sessionId.trim().length === 0)) ||
			(sessionAction === "fork" && (parentSessionId === undefined || parentSessionId.trim().length === 0)) ||
			(sessionAction === undefined && parentSessionId !== undefined)
		) {
			process.stderr.write(
				`tui requires --cwd, --agent-dir, --home-dir and --tmp-dir with non-empty values (--provider requires --model and session options must be compatible)\n${USAGE}`,
			);
			return 2;
		}
		if (
			exporting &&
			(print ||
				mode ||
				fileArgs.length ||
				messages.length > 1 ||
				sessionName ||
				listModelsSearch !== undefined ||
				fauxReply ||
				minimalTools ||
				workflowWorker ||
				(workflow && !workflowWriteRoot) ||
				(messages.length && (!messages[0]?.endsWith(".html") || messages[0].includes('"'))))
		) {
			process.stderr.write("Use --export SESSION [output.html] with a writable managed workspace\n");
			return 2;
		}
		if (
			mode === "rpc" &&
			(print || messages.length || fileArgs.length || start?.kind === "resume" || listModelsSearch !== undefined)
		) {
			process.stderr.write("Use --mode rpc with JSONL on stdin and no initial messages or files\n");
			return 2;
		}
		if (combined && (workflow === "read" || minimalTools || fauxReply !== undefined)) {
			process.stderr.write("combined mode requires an interactive writable session\n");
			return 2;
		}
		if (useModelForAgents && ((workflow && !combined) || fauxReply !== undefined || minimalTools)) {
			process.stderr.write("--subagents requires the general interactive product\n");
			return 2;
		}
		if (workflowWorker && (!workflowWriteRoot || workflow !== "local" || fauxReply !== undefined || minimalTools)) {
			process.stderr.write("--workflow-worker requires local workflow and a separate work directory\n");
			return 2;
		}
		if (
			fauxReply !== undefined &&
			(modelPatterns || model !== undefined || requestedThinking !== undefined || listModelsSearch !== undefined)
		) {
			process.stderr.write("Choose either a provider or --faux-reply\n");
			return 2;
		}
		if (workflowWriteRoot !== undefined && workflow !== "local") {
			process.stderr.write("--workflow-work-dir requires --workflow local\n");
			return 2;
		}
		const resolvedCwd = resolve(cwd);
		const resolvedAgentDir = resolve(agentDir);
		const resolvedHomeDir = resolve(homeDir);
		const resolvedTmpDir = resolve(tmpDir);
		const { scienceCandidates } = await import("@physgo/permission");
		const env: NodeJS.ProcessEnv = {
			...scienceCandidates(process.env),
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: resolvedHomeDir,
			TMPDIR: resolvedTmpDir,
			...(process.env.LANG === undefined ? {} : { LANG: process.env.LANG }),
			...(process.env.PI_OFFLINE === undefined ? {} : { PI_OFFLINE: process.env.PI_OFFLINE }),
			...(process.env.PHYSGO_DISPLAY_HOME ? { PHYSGO_DISPLAY_HOME: process.env.PHYSGO_DISPLAY_HOME } : {}),
			...(process.env.PHYSGO_DATA_ROOT ? { PHYSGO_DATA_ROOT: process.env.PHYSGO_DATA_ROOT } : {}),
			...(process.env.PHYSGO_PERSONAL_SKILLS ? { PHYSGO_PERSONAL_SKILLS: process.env.PHYSGO_PERSONAL_SKILLS } : {}),
			...(process.env.PHYSGO_PROJECT_SKILLS ? { PHYSGO_PROJECT_SKILLS: process.env.PHYSGO_PROJECT_SKILLS } : {}),
		};
		let thinkingLevel: import("@earendil-works/pi-coding-agent").Args["thinking"];
		if (requestedThinking !== undefined || model !== undefined || listModelsSearch !== undefined) {
			const { isValidThinkingLevel, listModels, resolveCliModel } = await import("@earendil-works/pi-coding-agent");
			if (requestedThinking !== undefined) {
				if (!isValidThinkingLevel(requestedThinking)) {
					process.stderr.write("invalid tui argument: --thinking expects off|minimal|low|medium|high|xhigh|max\n");
					return 2;
				}
				thinkingLevel = requestedThinking;
			}
			if (listModelsSearch !== undefined || model !== undefined) {
				const { createAccountStore } = await import("./accounts.ts");
				const modelRuntime = await createAccountStore(resolvedAgentDir).createAuthRuntime();
				if (listModelsSearch !== undefined) {
					await listModels(modelRuntime, listModelsSearch || undefined, AbortSignal.timeout(15_000));
					return 0;
				}
				const result = resolveCliModel({
					cliProvider: provider,
					cliModel: model,
					cliThinking: thinkingLevel,
					modelRuntime,
				});
				if (result.error || !result.model) {
					process.stderr.write(`invalid tui argument: ${result.error ?? "unknown model"}\n`);
					return 2;
				}
				if (result.warning) process.stderr.write(`${result.warning}\n`);
				provider = result.model.provider;
				model = result.model.id;
				thinkingLevel ??= result.thinkingLevel;
			}
		}
		if (start?.kind === "resume") {
			if (print || mode === "json" || mode === "rpc" || !process.stdin.isTTY || !process.stdout.isTTY) {
				process.stderr.write(
					"--resume requires an interactive terminal. Use --session ID or --continue to print.\n",
				);
				return 2;
			}
			const { selectStartupSession } = await import("./interactive/startup-resume.ts");
			sessionId = await selectStartupSession(resolvedCwd, resolvedAgentDir);
			if (!sessionId) {
				process.stdout.write("No session selected\n");
				return 0;
			}
			sessionAction = "resume";
		} else if (!noSession && (start || (sessionId !== undefined && sessionAction === undefined))) {
			const { resolveSessionStart } = await import("./session-start.ts");
			const request = start ?? { kind: "id" as const, value: sessionId! };
			const choice = await resolveSessionStart(resolvedCwd, resolvedAgentDir, request);
			sessionAction = choice.sessionAction;
			parentSessionId = choice.parentSessionId;
			if (sessionAction !== "fork") sessionId = choice.sessionId;
		}
		let scopedModels: import("@earendil-works/pi-coding-agent").ScopedModel[] | undefined;
		if (modelPatterns?.length) {
			const { resolveModelScopeWithDiagnostics } = await import("@earendil-works/pi-coding-agent");
			const { createAccountStore } = await import("./accounts.ts");
			const store = createAccountStore(resolvedAgentDir);
			const result = await resolveModelScopeWithDiagnostics(modelPatterns, await store.createAuthRuntime(), {
				signal: AbortSignal.timeout(15_000),
			});
			for (const diagnostic of result.diagnostics) process.stderr.write(`${diagnostic.message}\n`);
			if (result.scopedModels.length) {
				scopedModels = result.scopedModels;
				if (!model && (!sessionAction || sessionAction === "new")) {
					const saved = await store.getDefault();
					const first =
						scopedModels.find(({ model: m }) => m.provider === saved?.provider && m.id === saved.model) ??
						scopedModels[0]!;
					provider = first.model.provider;
					model = first.model.id;
					thinkingLevel ??= first.thinkingLevel;
				}
			}
		}
		const { runStartup } = await import("./startup.ts");
		const printing = print || mode === "json" || mode === "rpc" || !process.stdin.isTTY || !process.stdout.isTTY;
		return runStartup(
			{
				noSession,
				scopedModels,
				...(printing ? {} : { useTheme, tuiMode, verbose }),
				...(sessionName ? { sessionName } : {}),
				cwd: resolvedCwd,
				agentDir: resolvedAgentDir,
				homeDir: resolvedHomeDir,
				tmpDir: resolvedTmpDir,
				env,
				fauxReply,
				minimalTools,
				workflowWorker,
				useModelForAgents,
				hostOverrides: {
					combined,
					workflow,
					...(combined && !workflow && !general ? { workflowCommandsOnly: true } : {}),
					...(noMcp ? { noMcp: true } : {}),
					...(noSkills ? { skillsEnabled: false } : {}),
					...(noContextFiles ? { workspaceContextFiles: false } : {}),
					...(Object.keys(toolFilter).length ? { toolFilter } : {}),
					...(workflowWriteRoot ? { workflowWriteRoot } : {}),
				},
				...(provider === undefined ? {} : { provider, model }),
				...(thinkingLevel === undefined ? {} : { thinkingLevel }),
				...(sessionAction === undefined ? {} : { sessionAction }),
				...(sessionId === undefined ? {} : { sessionId }),
				...(parentSessionId === undefined ? {} : { parentSessionId }),
			},
			{ messages, fileArgs, exporting, systemPrompt, additions, mode: printing ? (mode ?? "text") : undefined },
		);
	}
	if (command !== "runtime-check") {
		process.stderr.write(`unknown command: ${command}\n${USAGE}`);
		return 2;
	}

	let cwd = process.cwd();
	let agentDir: string | undefined;
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		const value = argv[index + 1];
		if (arg === "--cwd" && value !== undefined) {
			cwd = value;
			index += 1;
		} else if (arg === "--agent-dir" && value !== undefined) {
			agentDir = value;
			index += 1;
		} else {
			process.stderr.write(`invalid runtime-check argument: ${arg ?? ""}\n${USAGE}`);
			return 2;
		}
	}

	const resolvedCwd = resolve(cwd);
	const resolvedAgentDir = resolve(agentDir ?? join(resolvedCwd, ".physgo"));
	const { createRuntime } = await import("@physgo/runtime");
	const runtime = await createRuntime({ cwd: resolvedCwd, agentDir: resolvedAgentDir });
	try {
		process.stdout.write(
			`${JSON.stringify({
				ok: true,
				sessionId: runtime.session.id,
				cwd: runtime.session.cwd,
				extensionCount: runtime.extensionCount,
			})}\n`,
		);
		return 0;
	} finally {
		await runtime.dispose();
	}
}

function isDirectRun(): boolean {
	if (process.argv[1] === undefined) {
		return false;
	}
	const entryPath = fileURLToPath(import.meta.url);
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(entryPath);
	} catch {
		return resolve(process.argv[1]) === entryPath;
	}
}

if (isDirectRun()) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(error: unknown) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		},
	);
}
