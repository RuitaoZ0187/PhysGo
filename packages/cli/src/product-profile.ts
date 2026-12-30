import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { type createAccountStore, isModelInScope, type ModelScope } from "./accounts.ts";
import type { RuntimeHost } from "./host.ts";
import { readBuildInfo, VERSION } from "./main.ts";

export const profileCommands = {
	login: "Sign in with an account or API key · /login custom [vision] for OpenAI-compatible models",
	logout: "Remove a local credential",
	model: "Select model",
	"scoped-models": "Choose models available to model and subagent selectors",
	settings: "Open settings",
	ssh: "View or change SSH settings for this profile",
	overleaf: "Bind a project with overleaf_session2 or verify Overleaf access",
	search: "Search conversations · /search [--all] [text]",
	session: "Show session, workspace and actual usage",
	copy: "Copy the last assistant reply",
	changelog: "Show PhysGo release notes · /changelog pi for Pi",
	hotkeys: "Show active keyboard shortcuts",
	tools: "Show active tools and permission policy",
};
type Selection = { provider: string; model: string };
const settingActions = ["Model", "Reasoning (session)", "Login", "Logout", "Active tools", "Session"] as const;
type SettingAction = (typeof settingActions)[number];
export interface ProfileUI {
	select(title: string, items: string[]): Promise<string | undefined>;
	input(title: string, mode?: boolean | "path"): Promise<string | undefined>;
	loginNative?(provider?: string): Promise<string | undefined>;
	logoutNative?(provider?: string): Promise<string | undefined>;
	selectModelNative?(
		provider?: string,
		initialSearchInput?: string,
	): Promise<(Selection & { persist?: boolean }) | undefined>;
	scopedModelsNative?(): Promise<void>;
	modelScope?(): Promise<ModelScope>;
	settingsNative?(): Promise<SettingAction | undefined>;
	hotkeys?(): readonly string[];
	showHotkeys?(): boolean;
	sessionInfoNative?(): boolean;
	showChangelog?(release: string): Promise<void>;
}
type ProfileContext = {
	ui: ProfileUI;
	store: ReturnType<typeof createAccountStore>;
	agentDir: string;
	cwd: string;
	current: Selection | null;
	session: AgentSession;
	tools: readonly string[];
	workflow?: string;
	sshSettings?: RuntimeHost["sshSettings"];
	overleafClientAvailable?: boolean;
	executeTool?: RuntimeHost["runtime"]["executeTool"];
	line(text: string): void;
	activate(selection: Selection | null, persist?: boolean): Promise<void>;
	copyText(text: string): Promise<void>;
};
export function isProfileCommand(text: string) {
	return text.startsWith("/") && Object.hasOwn(profileCommands, text.slice(1).split(/\s/)[0]!);
}

async function releaseNotes(pi: boolean): Promise<string | undefined> {
	if (!pi) {
		return [
			`# PhysGo ${VERSION}`,
			"",
			`Build · ${readBuildInfo()?.buildId ?? "source"}`,
			"",
			"- 主对话和 Chat 可粘贴图片，发送前可预览、删除或恢复草稿。",
			"- 支持公式排版、复制 LaTeX 原文和查看本轮文件净修改。",
			"- Workflow 精简了常驻提示。独立安装支持开发版与稳定版并存、升级和回退。",
			"",
			"Pi release notes · /changelog pi",
		].join("\n");
	}
	const path = new URL("../CHANGELOG.md", import.meta.resolve("@earendil-works/pi-coding-agent"));
	const raw = await readFile(path, "utf8").catch(() => "");
	const release = raw.split(/^## /m).find((entry) => /^\[\d/.test(entry));
	return release?.trim().replace(/^\[([^\]]+)\]/, "# Pi $1");
}

export async function runProfileCommand(text: string, ctx: ProfileContext) {
	const { ui, store, current, session, line } = ctx;
	const choose = async <T>(title: string, values: readonly T[], display: (v: T) => string) => {
		const items = values.map((v) => display(v).replace(/[\p{Cc}\p{Cf}]/gu, " "));
		if (!items.length) {
			line("No choices available. Use /login to configure a provider.");
			return;
		}
		const picked = await ui.select(title, items);
		if (picked !== undefined) return values[items.indexOf(picked)];
	};
	let [cmd, arg, extra] = text.split(/\s+/);
	if (cmd === "/search") return searchConversations(ctx, text.slice(cmd.length).trim());
	const vision = /^\/login\s+custom\s+vision$/u.test(text);
	if (cmd === "/changelog") {
		if ((arg && arg !== "pi") || extra) {
			line("Usage: /changelog [pi]");
			return;
		}
		const notes = await releaseNotes(arg === "pi");
		if (!notes) {
			line("No packaged Pi release notes found.");
			return;
		}
		if (ui.showChangelog) await ui.showChangelog(notes);
		else for (const paragraph of notes.split(/\n(?=- )|\n\n+/)) line(paragraph);
		return;
	}
	if ((extra && cmd !== "/model" && !vision) || (arg && !["/login", "/logout", "/model"].includes(cmd!))) {
		line(cmd === "/login" ? "Use /login and enter the key only in the masked field." : `Usage: ${cmd}`);
		return;
	}
	if (cmd === "/ssh") {
		const { configureSsh } = await import("./ssh-settings.ts");
		await configureSsh(ctx, ui.select, line);
		return;
	}
	if (cmd === "/overleaf") {
		const { configureOverleaf } = await import("./overleaf-settings.ts");
		await configureOverleaf(ctx);
		return;
	}
	const label = current ? `${current.provider}/${current.model}` : "No model · /login";
	if (cmd === "/settings") {
		const chosen = ui.settingsNative
			? await ui.settingsNative()
			: await ui.select(`Settings · ${label}`, [...settingActions]);
		if (!chosen) return;
		if (chosen === "Reasoning (session)") {
			if (!current) {
				line("Choose a model first with /login or /model.");
				return;
			}
			const level = await choose(
				`Reasoning · ${session.thinkingLevel}`,
				session.getAvailableThinkingLevels(),
				(s) => s,
			);
			if (level) {
				session.setThinkingLevel(level, { persist: false });
				line(`Reasoning: ${session.thinkingLevel}`);
			}
			return;
		}
		cmd = chosen === "Active tools" ? "/tools" : `/${chosen.toLowerCase()}`;
	}
	if (cmd === "/scoped-models") {
		await ui.scopedModelsNative?.();
		return;
	}
	if (cmd === "/session") {
		if (ui.sessionInfoNative?.()) return;
		const stats = session.getSessionStats();
		const name = session.sessionManager.getSessionName();
		const { input, output, cacheRead, cacheWrite, total } = stats.tokens;
		line(
			[
				"Session Info",
				`Session ${stats.sessionId}`,
				...(name ? [`Name · ${name}`] : []),
				`File · ${stats.sessionFile ? basename(stats.sessionFile) : "In-memory"}`,
				ctx.cwd,
				label,
				`Workflow: ${ctx.workflow ?? "off"}`,
				`Messages · ${stats.totalMessages} total · ${stats.userMessages} user · ${stats.assistantMessages} assistant`,
				`Tools · ${stats.toolCalls} calls · ${stats.toolResults} results`,
				`Tokens · ${total} total · ${input + cacheRead + cacheWrite} input · ${output} output`,
				`Cache · ${cacheRead} read · ${cacheWrite} written`,
				`Cost · $${stats.cost.toFixed(3)}`,
				"/new · /resume · /fork",
			].join("\n"),
		);
		return;
	}
	if (cmd === "/copy") {
		const reply = session.getLastAssistantText();
		if (!reply) {
			line("No agent messages to copy yet.");
			return;
		}
		try {
			await ctx.copyText(reply);
			line("Copied last agent message to clipboard");
		} catch {
			line("Clipboard unavailable.");
		}
		return;
	}
	if (cmd === "/hotkeys") {
		if (ui.showHotkeys?.()) return;
		line(["Keyboard shortcuts", ...(ui.hotkeys?.() ?? [])].join("\n"));
		return;
	}
	if (cmd === "/tools") {
		line(
			[
				"Active tools",
				ctx.tools.join(", ") || "None",
				ctx.tools.includes("bash")
					? "Workspace permissions apply."
					: "Workspace permissions apply. Direct shell input is disabled.",
			].join("\n"),
		);
		return;
	}

	const providers = await store.listProviders();
	const configured = providers.filter((p) => p.authType);
	const modelScope = () => ui.modelScope?.() ?? store.getModelScope();
	async function pickModel(provider: string) {
		if (ui.selectModelNative) return (await ui.selectModelNative(provider))?.model;
		const scope = await modelScope();
		const models = (await store.listModels(provider)).filter((model) => isModelInScope(scope, provider, model.id));
		const choice = await choose(`Select model · ${provider}`, models, (m) => m.id);
		return choice?.id;
	}
	if (cmd === "/logout") {
		if (!ui.logoutNative) {
			line("Native account sign-out is unavailable.");
			return;
		}
		const id = await ui.logoutNative(arg);
		if (!id) return;
		if (current?.provider === id) await ctx.activate(null);
		line(`Logged out · ${id} · /login to reconnect`);
		return;
	}
	if (cmd === "/model") {
		if (ui.selectModelNative) {
			const query = text.slice(cmd.length).trim();
			const separator = query.indexOf("/");
			if (separator > 0 && configured.some((p) => p.id === query.slice(0, separator))) {
				const provider = query.slice(0, separator);
				const model = query.slice(separator + 1);
				const scope = await modelScope();
				if (
					!isModelInScope(scope, provider, model) &&
					(await store.listModels(provider)).some((m) => m.id === model)
				) {
					line("Model is outside the current model scope. Use /scoped-models.");
					return;
				}
			}
			const selection = await ui.selectModelNative(undefined, query || undefined);
			if (selection) {
				const { provider, model, persist } = selection;
				await ctx.activate({ provider, model }, persist === true);
				if (!persist) line(`Model: ${model}`);
			}
			return;
		}
		const provider = arg
			? configured.find((p) => p.id === arg.split("/")[0])
			: await choose("Select provider", configured, (p) => p.id);
		if (!provider) {
			if (arg) line("Use /login to configure this provider first.");
			return;
		}
		const model = arg?.includes("/") ? arg.slice(provider.id.length + 1) : await pickModel(provider.id);
		if (!model) return;
		if (!isModelInScope(await modelScope(), provider.id, model)) {
			line("Model is outside the current model scope. Use /scoped-models.");
			return;
		}
		if (!(await store.listModels(provider.id)).some((m) => m.id === model)) {
			line("Unknown model. Use /model.");
			return;
		}
		await ctx.activate({ provider: provider.id, model }, false);
		return;
	}
	if (arg !== "custom") {
		if (!ui.loginNative) {
			line("Native account sign-in is unavailable.");
			return;
		}
		const id = await ui.loginNative(arg);
		if (!id) return;
		line(`Credentials saved · ${id}`);
		const model = current?.provider === id ? current.model : await pickModel(id);
		if (model) await ctx.activate({ provider: id, model });
		return;
	}

	{
		const provider = await ui.input("Provider ID · choose a unique name");
		if (!provider) return;
		const baseUrl = await ui.input("Base URL · include /v1 if required");
		if (!baseUrl) return;
		const url = new URL(baseUrl);
		if (
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!(
				url.protocol === "https:" ||
				(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
			)
		) {
			line("Use HTTPS or loopback HTTP without credentials or query parameters.");
			return;
		}
		const model = await ui.input(vision ? "Model ID · Text and image input" : "Model ID");
		if (!model) return;
		const key = await ui.input(`API key · ${url.origin} · hidden`, true);
		if (!key) return;
		await store.saveCustomProvider({ id: provider, model, baseUrl, key, vision });
		await ctx.activate({ provider, model });
		return;
	}
}

type ConversationHit = {
	sessionId: string;
	sessionName: string | null;
	sessionDate: string;
	timestamp: string | null;
	chat?: string;
	harness?: string;
	workspace?: string;
	role: string;
	snippet: string;
	entryId: string;
	matchOffset: number;
};
function displayText(value: string) {
	return value
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

async function searchConversations(ctx: ProfileContext, initial: string) {
	const all = /^--all(?:\s|$)/.test(initial);
	if (all) initial = initial.slice(5).trim();
	const { ui, executeTool, line } = ctx;
	if (!executeTool || !ctx.tools.includes("session_search")) {
		line("Search unavailable · 当前会话没有启用 session_search。");
		return;
	}
	const query =
		initial ||
		(
			await ui.input(
				all
					? "Search conversations · All\n搜索全部工作区和已导入对话。"
					: "Search conversations\n输入关键词查询当前工作区，跨项目用 /search --all。",
				"path",
			)
		)?.trim();
	if (!query) return;
	if (query.length > 512) {
		line("Search · 关键词过长，请缩短到 512 个字符以内。");
		return;
	}
	async function run<T>(args: Record<string, unknown>): Promise<T | undefined> {
		try {
			const result = await executeTool!("session_search", all ? { ...args, scope: "all" } : args);
			const part = result.content[0];
			if (part?.type === "text" && !result.isError) {
				const body = JSON.parse(part.text);
				if (body.ok) return body;
			}
		} catch {
			/* Keep private history out of diagnostics. */
		}
		line("Search unavailable · 无法读取历史或记录已变化，请重新搜索。");
		return undefined;
	}
	const cursors: string[] = [];
	for (;;) {
		const cursor = cursors.at(-1);
		const page = await run<{ hits: ConversationHit[]; coverage: { complete: boolean }; nextCursor: string | null }>({
			op: "search",
			query,
			limit: 4,
			...(cursor ? { cursor } : {}),
		});
		if (!page) return;
		const source = (hit: ConversationHit) =>
			[(hit.timestamp || hit.sessionDate).slice(0, 10), hit.harness, hit.workspace, hit.chat ?? "Main", hit.role]
				.filter(Boolean)
				.join(" · ");
		const items = page.hits.map((hit, i) => {
			const snippet = displayText(hit.snippet);
			const index = snippet.toLowerCase().indexOf(displayText(query).toLowerCase());
			const start = Math.max(0, Array.from(snippet.slice(0, Math.max(0, index))).length - 8);
			return `${i + 1}. ${source(hit)}  ${start ? "…" : ""}${truncateToWidth(Array.from(snippet).slice(start).join(""), 42)}`;
		});
		if (page.nextCursor) items.push("Next results");
		if (cursor) items.push("Previous results");
		items.push("Close");
		const status = page.coverage.complete ? "" : " · Partial";
		const heading = `Search conversations\nPage ${cursors.length + 1}${status} · ${truncateToWidth(displayText(query), 55)}${page.hits.length ? "" : " · No matches"}`;
		for (;;) {
			const picked = await ui.select(heading, items);
			if (!picked || picked === "Close") return;
			if (picked === "Next results" && page.nextCursor) {
				cursors.push(page.nextCursor);
				break;
			}
			if (picked === "Previous results") {
				cursors.pop();
				break;
			}
			const hit = page.hits[items.indexOf(picked)];
			if (!hit) return;
			const limit = 180;
			const origin = Math.max(0, hit.matchOffset - 48);
			let offset = origin;
			for (;;) {
				const part = await run<{ text: string; nextOffset: number | null }>({
					op: "read",
					sessionId: hit.sessionId,
					entryId: hit.entryId,
					offset,
					limit: offset < origin ? Math.min(limit, origin - offset) : limit,
				});
				if (!part) return;
				const name = truncateToWidth(displayText(hit.sessionName || hit.sessionId.slice(0, 8)), 30);
				const choices = ["Back to results"];
				if (part.nextOffset !== null) choices.push("Next text");
				if (offset > 0) choices.push("Previous text");
				const action = await ui.select(
					`Saved message\n${source(hit)} · ${name}\n${displayText(part.text)}`,
					choices,
				);
				if (action === "Previous text") {
					offset = Math.max(0, offset - limit);
				} else if (action === "Next text" && part.nextOffset !== null) {
					offset = part.nextOffset;
				} else break;
			}
		}
	}
}
