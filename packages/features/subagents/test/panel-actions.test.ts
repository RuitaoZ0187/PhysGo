import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { CommandContext, FeatureContext, ToolResult } from "@physgo/contracts";
import { createAgentCommands, PANEL_START_ROLES } from "../src/commands.ts";
import { defaultConfig } from "../src/config.ts";
import type { SubagentAgentInfo } from "../src/feature.ts";

function success(payload: Record<string, unknown>): ToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

function agent(alias: string, role: "worker" | "thinker" | "reviewer", status: SubagentAgentInfo["status"]) {
	return {
		alias,
		taskId: alias,
		role,
		taskMode: "artifact",
		contextMode: "clean",
		status,
		route: { provider: "test", model: "fixture", thinking: "off" },
		createdAt: 0,
	} as SubagentAgentInfo;
}

function fixture(
	t: TestContext,
	options: {
		maxRunning?: number;
		invoke: (name: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
	},
) {
	const config = defaultConfig();
	config.limits.maxRunning = options.maxRunning ?? 4;
	const agents: SubagentAgentInfo[] = [];
	const invokes: Array<{ name: string; input: Record<string, unknown>; signal: AbortSignal }> = [];
	const stops: string[] = [];
	const notes: Array<{ text: string; level?: string }> = [];
	const handlers = new Map<string, (args: string, ctx: CommandContext) => unknown>();
	let invokeImpl = options.invoke;
	const control = createAgentCommands({
		config,
		agentDir: "unused",
		host: {
			async spawn() {
				throw Error("unexpected spawn");
			},
		},
		interactive: {
			available: () => true,
			async invoke(name, input, signal) {
				invokes.push({ name, input, signal });
				return await invokeImpl(name, input, signal);
			},
		},
		list: () => agents,
		async stop(alias) {
			stops.push(alias);
			const index = agents.findIndex((item) => item.alias === alias);
			if (index >= 0) (agents[index] as { status: SubagentAgentInfo["status"] }).status = "offline";
		},
	});
	t.after(() => control.dispose());
	control.register({
		commands: {
			register(command: { name: string; handler: (args: string, ctx: CommandContext) => unknown }) {
				handlers.set(command.name, command.handler);
				return () => {};
			},
		},
	} as unknown as FeatureContext);
	const command = async (args: string) => {
		const handler = handlers.get("subagent");
		assert.ok(handler);
		const context = {
			origin: "direct-human",
			signal: new AbortController().signal,
			session: { id: "session-main", getBranch: () => [] },
			notify: (text: string, level?: string) => notes.push({ text, level }),
		} as unknown as CommandContext;
		await handler(args, context);
	};
	return {
		config,
		agents,
		invokes,
		stops,
		notes,
		panel: control.panel,
		command,
		setInvoke(fn: typeof invokeImpl) {
			invokeImpl = fn;
		},
	};
}

test("Panel start and /subagent start share role scope and exact dispatch params", async (t) => {
	assert.deepEqual([...PANEL_START_ROLES], ["worker", "thinker", "reviewer"]);
	const h = fixture(t, {
		invoke: async () => success({ alias: "reviewer-1", role: "reviewer", reused: false, status: "running" }),
	});
	assert.deepEqual(await h.panel.start("reviewer", "inspect task"), { ok: true, alias: "reviewer-1" });
	assert.equal(h.invokes.length, 1);
	assert.equal(h.invokes[0]?.name, "subagent");
	assert.deepEqual(h.invokes[0]?.input, {
		role: "reviewer",
		task: "inspect task",
		task_mode: "evidence",
		context_mode: "clean",
	});
	assert.ok(h.invokes[0]?.signal instanceof AbortSignal);

	await h.command("start thinker analyze");
	assert.equal(h.invokes.length, 2);
	assert.deepEqual(h.invokes[1]?.input, {
		role: "thinker",
		task: "analyze",
		task_mode: "evidence",
		context_mode: "clean",
	});
	assert.match(h.notes.at(-1)?.text ?? "", /reviewer-1/);

	assert.deepEqual(await h.panel.start("discuss" as never, "x"), {
		ok: false,
		error: "Error: SUBAGENT_INVALID_ROLE: role must be worker, thinker or reviewer",
	});
	const blank = await h.panel.start("worker", "   ");
	assert.equal(blank.ok, false);
	if (!blank.ok) assert.match(blank.error, /SUBAGENT_INVALID_TASK/);
	assert.equal(h.invokes.length, 2);
});

test("Panel start deduplicates the same pending start and enforces maxRunning before invoke", async (t) => {
	let release!: (result: ToolResult) => void;
	const pending = new Promise<ToolResult>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	const h = fixture(t, {
		maxRunning: 1,
		invoke: async (name, input) => {
			if (name === "subagent") {
				calls += 1;
				if (calls === 1) return await pending;
			}
			return success({ alias: `${String(input.role)}-1` });
		},
	});
	const first = h.panel.start("worker", "same task");
	const second = h.panel.start("worker", "same task");
	const other = h.panel.start("thinker", "other task");
	assert.equal(h.invokes.length, 1);
	const otherResult = await other;
	assert.equal(otherResult.ok, false);
	if (!otherResult.ok) assert.match(otherResult.error, /maxRunning limit \(1\) reached/);
	assert.equal(h.invokes.length, 1);
	release(success({ alias: "worker-1" }));
	const [a, b] = await Promise.all([first, second]);
	assert.deepEqual(a, { ok: true, alias: "worker-1" });
	assert.deepEqual(b, { ok: true, alias: "worker-1" });
	assert.equal(h.invokes.length, 1);

	const third = await h.panel.start("worker", "same task");
	assert.deepEqual(third, { ok: true, alias: "worker-1" });
	assert.equal(h.invokes.length, 2);

	h.agents.push(agent("worker-2", "worker", "running"));
	const before = h.invokes.length;
	const blocked = await h.panel.start("thinker", "blocked task");
	assert.equal(blocked.ok, false);
	if (!blocked.ok) assert.match(blocked.error, /maxRunning limit \(1\) reached/);
	assert.equal(h.invokes.length, before);
	await h.command("start reviewer blocked by limit");
	assert.equal(h.invokes.length, before);
	assert.match(h.notes.at(-1)?.text ?? "", /maxRunning limit/);
	assert.equal(h.notes.at(-1)?.level, "error");
});

test("Panel send/stop and /subagent send/stop share the command path; inject mode stays explicit", async (t) => {
	const h = fixture(t, {
		invoke: async (name, input) =>
			name === "send_message"
				? success({ to: input.to, mode: input.mode, delivered: true, status: "running" })
				: success({ alias: "worker-1" }),
	});
	h.agents.push(agent("worker-1", "worker", "running"));
	await h.panel.send("worker-1", "latest note", "inject");
	assert.equal(h.invokes.at(-1)?.name, "send_message");
	assert.deepEqual(h.invokes.at(-1)?.input, { to: "worker-1", message: "latest note", mode: "inject" });
	await h.panel.stop("worker-1");
	assert.deepEqual(h.stops, ["worker-1"]);
	assert.match(h.panel.activity("worker-1").join(" "), /Stopped worker-1/);
	await assert.rejects(h.panel.send("worker-1", "after stop", "inject"));

	h.agents.push(agent("worker-2", "worker", "running"));
	await h.command("stop worker-2");
	assert.deepEqual(h.stops, ["worker-1", "worker-2"]);
	assert.match(h.panel.activity("worker-2").join(" "), /Stopped worker-2/);
	assert.match(h.notes.at(-1)?.text ?? "", /Stopped worker-2/);

	h.agents.push(agent("worker-3", "worker", "idle"));
	await h.command("send worker-3 follow up text");
	assert.deepEqual(h.invokes.at(-1)?.input, {
		to: "worker-3",
		message: "follow up text",
		mode: "followup",
	});
	const before = h.invokes.length;
	await assert.rejects(h.panel.send("worker-3", "", "interrupt"));
	await assert.rejects(h.panel.send("worker-3", "   ", "inject"));
	assert.equal(h.invokes.length, before);
});
