import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	createMcpService,
	createToolSearchToolDefinition,
	type LoadedMcpConfig,
	loadMcpConfig,
	loadMcpRuntime,
	type McpToolDefinition,
	type McpTransportFactory,
	updateMcpServerConfig,
} from "@earendil-works/pi-coding-agent";
import type { Feature, FeatureContext, PermissionDecision, PermissionRequest, Unsubscribe } from "@physgo/contracts";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { endpoint } from "./router.ts";
import { selectProductTools } from "./tool-selection.ts";

type Filter = Parameters<typeof selectProductTools>[1];
type Runtime = Awaited<ReturnType<typeof loadMcpRuntime>>;
const searchName = "tool_search";
const resources = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ");
function profileText(file: string) {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024 || st.uid !== process.getuid?.() || st.mode & 0o022)
			throw new Error("Check MCP profile ownership and permissions");
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

// Only the explicitly selected profile supplies servers. Never evaluate shell references in settings.
function profile(dir: string, workspace: string) {
	const override = join(dir, "mcp-project-" + createHash("sha256").update(workspace).digest("hex") + ".json");
	const readOverride = () => (lstatSync(override, { throwIfNoEntry: false }) ? profileText(override) : undefined);
	let project: string | undefined;
	const file = join(dir, "mcp.json");
	let snapshot = "";
	let config: LoadedMcpConfig = { servers: [], errors: [] };
	try {
		if (existsSync(file)) {
			if (realpathSync(dir) !== dir) throw new Error();
			snapshot = profileText(file);
			project = readOverride();
			config = loadMcpConfig({
				agentDir: dir,
				cwd: dir,
				projectTrusted: false,
				globalText: snapshot,
				profileOverrides: { path: override, text: project ?? "{}" },
			});
			if (config.errors.length)
				config = { servers: [], errors: ["Check mcp.json and project overrides in the current profile."] };
		}
	} catch {
		config = { servers: [], errors: ["Cannot read a private, regular mcp.json for this profile."] };
	}
	const save = (name: string, local: boolean, patch: Parameters<typeof updateMcpServerConfig>[2]) => {
		const lock = `${file}.lock`;
		mkdirSync(lock, { mode: 0o700 });
		const next = join(lock, "mcp.json");
		try {
			const target = local ? override : file;
			if (!snapshot || snapshot !== profileText(file) || project !== readOverride())
				throw new Error("The server configuration changed. Reload before editing.");
			writeFileSync(next, local ? (project ?? "{}") : snapshot, { mode: 0o600, flag: "wx" });
			updateMcpServerConfig(next, name, patch, { override: local });
			const updated = profileText(next);
			if (profileText(file) !== snapshot || project !== readOverride())
				throw new Error("The server configuration changed. Reload before editing.");
			renameSync(next, target);
			if (local) project = updated;
			else snapshot = updated;
		} finally {
			if (existsSync(next)) unlinkSync(next);
			rmdirSync(lock);
		}
	};
	return { file, config, save };
}

function transport(runtime: Runtime, dir: string, sandbox: boolean): McpTransportFactory {
	return ({ config }, _cwd, authProvider) => {
		if ("url" in config) {
			return new runtime.StreamableHttpTransport({ url: config.url, headers: config.headers, authProvider });
		}
		if (!sandbox) throw new Error("MCP stdio requires the local sandbox.");
		// No inherited environment, working tree, agent directory, writable host mounts or network.
		const args = [
			"--die-with-parent",
			"--unshare-all",
			"--new-session",
			"--ro-bind",
			"/usr",
			"/usr",
			"--symlink",
			"usr/bin",
			"/bin",
			"--symlink",
			"usr/lib",
			"/lib",
			"--symlink",
			"usr/lib64",
			"/lib64",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--tmpfs",
			"/tmp",
			"--dir",
			"/work",
			"--dir",
			"/home/mcp",
			"--ro-bind",
			process.execPath,
			"/runtime/node",
		];
		const servers = join(dir, "mcp-servers");
		if (existsSync(servers)) {
			if (!lstatSync(servers).isDirectory() || realpathSync(servers) !== servers)
				throw new Error("Invalid MCP program directory");
			args.push("--ro-bind", servers, "/servers");
		}
		args.push(
			"--chdir",
			config.cwd ?? "/work",
			"--clearenv",
			"--setenv",
			"PATH",
			"/runtime:/usr/bin:/bin",
			"--setenv",
			"HOME",
			"/home/mcp",
			"--setenv",
			"LANG",
			"C.UTF-8",
		);
		for (const [key, value] of Object.entries(config.env ?? {})) args.push("--setenv", key, value);
		args.push("--", config.command, ...(config.args ?? []));
		return new runtime.StdioTransport({
			command: "/usr/bin/bwrap",
			args,
			cwd: "/",
			inheritEnv: false,
			stderr: "pipe",
		});
	};
}

export async function createMcpFeature(dir: string, filter: Filter, sandbox: boolean, workspace: string) {
	const { file, config, save } = profile(dir, workspace);
	// Account credentials belong to the Pi provider login and never go to a configured MCP endpoint.
	config.servers = config.servers.filter(({ name, config: entry }) => {
		if (!("url" in entry)) return true;
		try {
			endpoint(entry.url);
			if (
				!entry.auth &&
				!entry.oauth?.clientSecret &&
				!Object.values(entry.headers ?? {}).some((s) => s.startsWith("!") || s.includes("${"))
			)
				return true;
		} catch {}
		config.errors.push(
			`Unsupported endpoint or credentials for ${name}. Use HTTPS or loopback and literal MCP headers or interactive OAuth.`,
		);
		return false;
	});
	const catalog = new Map<string, McpToolDefinition>();
	const active = new Map<string, Unsubscribe>();
	const enabled = (name: string) => selectProductTools([name], filter).includes(name);
	const notices: string[] = [];
	let sendNotice: ((message: string) => void) | undefined;
	const ui = {
		notify: (message: string) => {
			const safe = redactRuntimeErrorText(message, 1200);
			if (sendNotice) sendNotice(safe);
			else if (notices.length < 8) notices.push(safe);
		},
	};
	let context: FeatureContext | undefined;
	let closed = false;
	if (config.servers.length) {
		try {
			if (process.env.PI_CODING_AGENT_DIR !== dir) throw new Error();
			const auth = join(dir, "mcp-auth.json");
			if (lstatSync(auth, { throwIfNoEntry: false })) profileText(auth);
		} catch {
			config.servers = [];
			config.errors.push("Check the isolated MCP account directory and mcp-auth.json permissions.");
		}
	}
	const providers = config.servers.length ? await loadMcpRuntime() : undefined;
	function remove(name: string) {
		active.get(name)?.();
		active.delete(name);
	}
	function declare(name: string) {
		const tool = catalog.get(name);
		if (!tool || !context || active.has(name) || closed) return;
		const off = context.tools.register({
			name,
			label: clean(tool.label),
			description: clean(tool.description),
			parameters: { ...tool.parameters },
			executionMode: "sequential",
			async execute(call, input) {
				if (closed || catalog.get(name) !== tool || call.signal?.aborted) throw new Error("MCP tool unavailable");
				try {
					await service.beforeTool(
						{ toolName: name, input: input as Record<string, unknown> },
						{ signal: call.signal },
					);
					if (closed || catalog.get(name) !== tool || call.signal?.aborted) throw new Error("MCP tool changed");
					const result = await tool.execute(call.toolCallId, input as Record<string, unknown>, call.signal);
					return {
						content: result.content.map((item) => ({
							type: "text" as const,
							text: item.type === "text" ? item.text : "[MCP image]",
						})),
						details: result.details,
						isError: result.isError,
					};
				} catch {
					return {
						isError: true,
						content: [
							{
								type: "text" as const,
								text: "MCP call did not complete. The outcome is unknown. Check the server before taking further action. Do not replay.",
							},
						],
					};
				}
			},
		});
		active.set(name, off);
	}
	const discovery = createToolSearchToolDefinition({
		tools: {
			getAllTools: () => [...catalog.values()].map((t) => ({ ...t, exposure: t.exposure ?? "direct" })),
			getActiveTools: () => [...active.keys()],
			setActiveTools: (names) => {
				for (const name of names) declare(name);
			},
		},
	});
	const service = createMcpService(
		{
			registerTool(tool) {
				if (closed || !enabled(tool.name)) return;
				remove(tool.name);
				catalog.delete(tool.name);
				if (tool.exposure === "hidden") return;
				catalog.set(tool.name, tool);
				if (tool.exposure === "direct") declare(tool.name);
				else if (context) enableSearch(context);
			},
			getAllTools: () =>
				[...catalog.values(), ...(active.has(searchName) ? [discovery] : [])].map((t) => ({
					...t,
					exposure: t.exposure ?? "direct",
				})),
			getActiveTools: () => [...active.keys()],
		},
		{
			emptyMessage: `No MCP servers configured. Add them to ${file}.`,
			logPath: false,
			retryRequests: false,
			...(providers ? { createTransport: transport(providers, dir, sandbox) } : {}),
			codemodeDescription: "use tool_search or choose direct",
			projectSaveDescription: "project setting in user profile",
			updateConfig: (entry, patch) => save(entry.name, !!entry.override, patch),
		},
	);
	const search = enabled(searchName);
	function enableSearch(ctx: FeatureContext) {
		if (!search || active.has(searchName) || closed) return;
		active.set(
			searchName,
			ctx.tools.register({
				name: searchName,
				description: discovery.description,
				parameters: { ...discovery.parameters },
				async execute(call, input) {
					await service.beforeTool(
						{ toolName: searchName, input: input as Record<string, unknown> },
						{ signal: call.signal },
					);
					if (closed || call.signal?.aborted) throw new Error("Search cancelled");
					return discovery.execute(call.toolCallId, input as { query: string; limit?: number });
				},
			}),
		);
	}
	const feature: Feature = {
		id: "mcp",
		register(ctx) {
			context = ctx;
			ctx.commands.register({
				name: "mcp",
				description: service.command.description,
				async handler(args, command) {
					if (args.trim())
						return command.notify("Use /mcp in the interactive terminal to manage connections.", "warning");
					command.notify(redactRuntimeErrorText(await service.status(), 4096));
				},
			});
			if (
				config.servers.some(
					({ config }) =>
						config.enabled !== false &&
						[config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})].some(
							(value) => value === "codemode" || value === "deferred",
						),
				)
			)
				enableSearch(ctx);
			service.start(config, { cwd: "/work", ui });
		},
		async dispose() {
			closed = true;
			sendNotice = undefined;
			context = undefined;
			active.clear();
			catalog.clear();
			await service.shutdown();
		},
	};
	return {
		feature,
		command: service.command,
		allowlist: config.servers.length ? ["mcp__*", ...resources, ...(search ? [searchName] : [])] : [],
		owns: (name: string) => active.has(name),
		attachNotify(fn: (message: string) => void) {
			sendNotice = fn;
			for (const message of notices.splice(0)) fn(message);
		},
		async ready(signal?: AbortSignal) {
			await service.waitForDirectServers({ ui }, signal);
		},
		decide(request: PermissionRequest): PermissionDecision {
			const { toolName: name, toolCallId } = request;
			if (!active.has(name) || closed) return { action: "deny", reason: "MCP tool is unavailable" };
			if (name === searchName) return { action: "allow" };
			const body = JSON.stringify(request.input, null, 2).replace(
				/[\p{Cf}\u007f-\u009f]/gu,
				(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
			);
			if (body.length > 8192) return { action: "deny", reason: "MCP arguments exceed the review limit" };
			return {
				action: "ask",
				approval: {
					requestId: `mcp-${crypto.randomUUID()}`,
					toolName: name,
					toolCallId,
					title: `Allow one MCP call to ${name}?`,
					body: `The configured server receives these arguments and may change external data.\n${body}`,
				},
			};
		},
	};
}
export type ManagedMcp = Awaited<ReturnType<typeof createMcpFeature>>;
