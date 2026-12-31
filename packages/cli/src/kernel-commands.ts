import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { buildFallbackInjectionsSnapshot, buildInjectionsSnapshot } from "@physgo/context-view";
import type { Runtime } from "@physgo/runtime";
import { getConfigFilePath, writeConfigDefaults } from "@physgo/ui/context-config";
import { latestContextRequest } from "./interactive/context-capture.ts";
import type { ShowContextInjections } from "./interactive/context-injections.ts";

export const kernelCommands = {
	trust: "Save project trust decision for future sessions",
	permissions: "Check workspace & sandbox status, view or revoke session grants",
	compact: "Summarize older conversation turns",
	thinking: "Set reasoning level",
	name: "Show or change the session name",
	skills: "List installed skills",
};
export const skillAliases: Record<string, string> = {
	"physgo-code": "computation",
	"physgo-derivation": "derivation",
	"physgo-docs": "manuscript",
	"physgo-git": "connectors",
	"physgo-literature": "literature",
	"physgo-new-project": "project-state",
	"physgo-overleaf": "connectors",
	"physgo-phase": "project-state",
	"physgo-review": "review",
	"physgo-run-plan": "run-plan",
	"physgo-server": "connectors",
};
// Recognize only a leading Workflow command token. A quote, path or mention in prose is ordinary input.
export function unknownWorkflowCommand(text: string, commands: readonly { name: string }[]): string | undefined {
	const name = /^\/(wf[-:][a-zA-Z0-9_-]*)(?:\s|$)/u.exec(text)?.[1];
	if (!name || commands.some((c) => c.name === name)) return;
	const available = commands.filter((c) => c.name.startsWith("wf-")).map((c) => `/${c.name}`);
	return available.length
		? `Unknown Workflow command. Available here · ${available.join("  ")}`
		: "No Workflow commands available in this session.";
}

// Only explicit actions omit sibling instructions. Shared sections stay in place.
const sections = new Map<string, Record<string, string>>([
	["connectors", { overleaf: "### 1) Overleaf", ssh: "### 2) SSH", git: "### 3) git" }],
	[
		"manuscript",
		{ write: "## tex-write", review: "## tex-review", compile: "## tex-review", translate: "## tex-translate" },
	],
	[
		"literature",
		{ discover: "### discover", ingest: "### ingest", verify: "### verify", synthesize: "### synthesize" },
	],
]);
function scopedSkill(text: string, item: Runtime["skills"][number], runtime: Runtime) {
	const actions = sections.get(item.name);
	const args = text.slice(7 + item.name.length).trim();
	const key = /^--action\s+([a-z]+)(?:\s|$)/.exec(args)?.[1];
	if (item.source !== "builtin" || !actions || !key || !Object.hasOwn(actions, key)) return text;
	try {
		const method = readFileSync(item.filePath, "utf8")
			.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
			.trim();
		// An explicit managed action needs the shared method and just its section of the bundled guide.
		const split = item.name === "literature" || item.name === "manuscript";
		if (split && !runtime.tools.some((tool) => tool.name === "workflow_read")) return text;
		const guide = join(item.baseDir, "WORKFLOW.md");
		if (
			split &&
			(!lstatSync(guide).isFile() || realpathSync(guide) !== join(realpathSync(item.baseDir), "WORKFLOW.md"))
		)
			return text;
		const source = split ? method + "\n\n" + readFileSync(guide, "utf8") : method;
		const parts = source.split(/(?=^#{2,3} )/m);
		const headings = [...new Set(Object.values(actions))];
		if (!headings.every((h) => parts.filter((p) => p.startsWith(h)).length === 1)) return text;
		const body = parts.filter((p) => !headings.some((h) => p.startsWith(h) && h !== actions[key])).join("");
		return (
			'<skill name="' +
			item.name +
			'" location="' +
			item.filePath +
			'">\nReferences are relative to ' +
			item.baseDir +
			".\nOnly " +
			key +
			(split
				? ". For a different action consult WORKFLOW.md first.\n\n"
				: ". For a different action consult the full SKILL.md first.\n\n") +
			body.trim() +
			"\n</skill>\n\n" +
			args
		);
	} catch {
		return text;
	}
}
export function resolveSkill(text: string, runtime: Runtime): string | undefined {
	const [skill] = text.slice(7).split(/\s/);
	if (!skill) return;
	const item = runtime.skills.find((s) => s.name === skill);
	if (item) return scopedSkill(text, item, runtime);
	const canonical = Object.hasOwn(skillAliases, skill) ? skillAliases[skill] : skill;
	if (!runtime.skills.some((item) => item.name === canonical)) return;
	if (skill === canonical) return text;
	const intent = skill.slice("physgo-".length);
	return `/skill:${canonical} Requested task: ${intent}. Respect configured capabilities, project permissions and user confirmations.${text.slice(7 + skill.length)}`;
}
export type ThinkingChoice = { level: AgentSession["thinkingLevel"]; persist: boolean };
export async function runKernelCommand(
	text: string,
	session: AgentSession,
	runtime: Runtime,
	agentDir: string,
	select: (title: string, items: string[]) => Promise<string | undefined>,
	line: (text: string) => void,
	showContextInjections?: ShowContextInjections,
	selectThinking?: () => Promise<ThinkingChoice | undefined>,
) {
	const cmd = text.split(/\s/)[0]!;
	const arg = text.slice(cmd.length).trim();
	if (cmd === "/name") {
		if (arg) {
			if (/[\p{Cc}\p{Cf}]/u.test(arg) || arg.length > 160) throw new Error("Use a short single-line session name");
			session.setSessionName(arg);
		}
		line(
			arg
				? `Session name set: ${session.sessionName ?? arg}`
				: session.sessionName
					? `Session name: ${session.sessionName}`
					: "Usage: /name <name>",
		);
		return;
	}
	if (cmd === "/compact") {
		if (!session.model) {
			line("No model · /login");
			return;
		}
		// Pi renders compaction_end itself. Keep errors raised before that event visible.
		let reported = false;
		const detach = session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual") reported = true;
		});
		try {
			await runtime.compact(arg || undefined);
		} catch (error) {
			if (!reported) throw error;
		} finally {
			detach();
		}
		return;
	}
	if (cmd === "/thinking") {
		const levels = session.getAvailableThinkingLevels();
		const choice = !arg && selectThinking ? await selectThinking() : undefined;
		const selected = arg || (selectThinking ? choice?.level : await select("Thinking Level", levels));
		if (!selected) return;
		const level = levels.find((candidate) => candidate === selected.toLowerCase());
		if (!level) {
			line(`error: Unknown thinking level "${selected}". Available levels: ${levels.join(", ")}.`);
			return;
		}
		const persist = choice?.persist === true;
		session.setThinkingLevel(level, { persist });
		line(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
		return;
	}
	if (cmd === "/skills") {
		line(
			runtime.skills
				.map((s) => {
					const source = s.source && s.source !== "builtin" ? ` [${s.source}: ${s.baseDir}]` : "";
					const group = s.source === "builtin" ? sections.get(s.name) : undefined;
					const hint = group ? "  [--action " + Object.keys(group).join("|") + "]" : "";
					return "/skill:" + s.name + source + "  " + s.description + hint;
				})
				.join("\n") || "No skills loaded",
		);
		return;
	}
	if (cmd !== "/context") throw new Error("Unknown command");
	if (arg === "config") {
		const path = getConfigFilePath(agentDir);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (realpathSync(agentDir) !== agentDir || (stat && (!stat.isFile() || stat.nlink !== 1)))
			throw new Error("Unsafe Context configuration path");
		const result = writeConfigDefaults(path);
		line(`Context config ${result.type} · ${path}`);
		return;
	}
	if (arg !== "injections") {
		line("Usage: /context [usage|injections|config]");
		return;
	}
	const activeToolNames = session.getActiveToolNames();
	const input = {
		systemPrompt: session.systemPrompt,
		options: { cwd: runtime.session.cwd, selectedTools: activeToolNames },
		allTools: session.getAllTools(),
		activeToolNames,
	};
	const capture = latestContextRequest(session);
	const snapshot = capture
		? buildInjectionsSnapshot({
				...input,
				snapshot: capture,
				entries: session.sessionManager.getEntries(),
				filterMessages: (messages) => messages,
			})
		: buildFallbackInjectionsSnapshot(input);
	if (!snapshot.groups.some((group) => group.items.length)) {
		line("No active injections.");
		return;
	}
	if (showContextInjections) await showContextInjections(snapshot, capture);
	else line("Context injections require an interactive terminal.");
}
