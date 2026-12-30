import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GOAL_GUIDANCE } from "@physgo/goal";
import { createRuntimeHost } from "../src/host.ts";

test("goal guidance is a single Pi section only for sessions with the active tool", async () => {
	const fx = makeFixture("goal-guidance");
	const host = await createRuntimeHost({
		...fx,
		env: { HOME: fx.homeDir, TMPDIR: fx.tmpDir },
		includeWebResearch: false,
		includeSubagents: false,
		session: { tools: ["goal"] },
	});
	try {
		const prompt = host.runtime.systemPrompt;
		assert.ok(prompt.includes(`<goal>\n${GOAL_GUIDANCE}\n</goal>`));
		assert.equal(prompt.split(GOAL_GUIDANCE).length, 2);
		assert.doesNotMatch(prompt, /workflow_apply|background action=run|delegate only concrete/);
	} finally {
		await host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

const IDENTITY_A =
	"You are PhysGo Agent, a research assistant for physics. Work on the user's current question and use tools and research methods only when needed.\n" +
	"Judge independently from evidence. Explain material errors or counterexamples. When challenged, recheck and revise or stand firm without flattery.\n" +
	"Distinguish facts, assumptions and inferences. Check units, direction of change and all acceptance criteria against source data. Report actual checks, scope and uncertainty.\n" +
	"Verify low-cost questions within the user's authorization first. When a remaining choice affects the research direction or conclusion, explain the options, impact and recommendation, and let the user decide.\n" +
	"At a meaningful milestone, if a concrete next step or a save/handoff is clearly useful, give one brief suggestion rather than repeating the request. Describe only real checks and actions.";
const IDENTITY_B = "You are PhysGo Agent. Help the user with physics research accurately and efficiently.";

function makeFixture(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir };
}

test("system prompt uses minimal PhysGo identity with explicit active tool descriptions/rules and no Pi docs", async () => {
	const fx = makeFixture("prompt-identity");
	const env = { HOME: fx.homeDir, TMPDIR: fx.tmpDir };
	const host = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		includeSubagents: false,
		includeWebResearch: false,
		session: { tools: ["todo_write", "read"] },
	});
	try {
		const prompt = host.runtime.systemPrompt;
		assert.equal(prompt.startsWith(IDENTITY_A), true);
		assert.equal(prompt.includes("coding assistant running inside pi"), false);
		assert.equal(prompt.includes("Pi documentation"), false);
		assert.match(prompt, /Available tools:/);
		assert.doesNotMatch(prompt, /<goal>|Goal management:|workflow_read is read-only/);
		assert.match(prompt, /- todo_write:/);
		assert.match(prompt, /- read:/);
		const todo = host.runtime.tools.find((t) => t.name === "todo_write")!;
		assert.ok(todo.promptSnippet && prompt.includes("- todo_write: " + todo.promptSnippet));
		assert.ok(todo.description.length > todo.promptSnippet.length);
		assert.ok(!prompt.includes(todo.description));
		assert.equal(prompt.split(IDENTITY_A).length - 1, 1);
	} finally {
		await host.dispose();
	}
	const shortHost = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		systemIdentity: IDENTITY_B,
		includeSubagents: false,
		includeWebResearch: false,
		session: { tools: ["todo_write", "read"] },
	});
	try {
		const prompt = shortHost.runtime.systemPrompt;
		assert.equal(prompt.startsWith(IDENTITY_B), true);
		assert.equal(prompt.includes("research assistant for physics"), false);
		assert.match(prompt, /Available tools:/);
	} finally {
		await shortHost.dispose();
	}
	const noTools = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		includeSubagents: false,
		includeWebResearch: false,
	});
	try {
		const prompt = noTools.runtime.systemPrompt;
		assert.equal(prompt.startsWith(IDENTITY_A), true);
		assert.equal(prompt.includes("Available tools:"), false);
		assert.equal(prompt.includes("coding assistant running inside pi"), false);
	} finally {
		await noTools.dispose();
	}
	rmSync(fx.root, { recursive: true, force: true });
});

test("Tool recommendations follow the active selection in the compact catalog", async (t) => {
	const fx = makeFixture("catalog");
	t.after(() => rmSync(fx.root, { recursive: true, force: true }));
	for (const active of [false, true]) {
		const host = await createRuntimeHost({
			...fx,
			env: { HOME: fx.homeDir, TMPDIR: fx.tmpDir },
			combined: true,
			productTools: true,
			includeWebResearch: false,
			session: {
				tools: [
					"read",
					"bash",
					...(active
						? ["grep", "session_search", "todo_write", "ask_user_question", "send_message", "list_agents"]
						: []),
				],
			},
		});
		try {
			const prompt = host.runtime.systemPrompt;
			for (const name of ["read", "bash"]) assert.ok(prompt.includes("- " + name + ":"));
			for (const name of [
				"grep",
				"session_search",
				"todo_write",
				"ask_user_question",
				"send_message",
				"list_agents",
			]) {
				assert.equal(host.runtime.activeToolNames.includes(name), active, name);
				assert.equal(prompt.includes(name), active, name);
				if (!active || name === "grep" || name === "session_search") continue;
				const item = host.runtime.tools.find((t) => t.name === name)!;
				assert.ok(item.promptSnippet && item.description.length > item.promptSnippet.length, name);
				assert.ok(prompt.includes("- " + name + ": " + item.promptSnippet), name);
				assert.ok(!prompt.includes(item.description), name);
			}
		} finally {
			await host.dispose();
		}
	}
});
