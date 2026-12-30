import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { CommandContext, FeatureContext } from "@physgo/contracts";
import { createAgentCommands } from "../src/commands.ts";
import {
	defaultConfig,
	type ProjectedMessage,
	type SubagentAgentInfo,
	type SubagentHostStartRequest,
} from "../src/index.ts";

function fixture(t: TestContext, forkProjection?: () => readonly unknown[]) {
	const branch: ProjectedMessage[] = [];
	const checkpoints: unknown[] = [];
	const requests: SubagentHostStartRequest[] = [];
	const sent: string[] = [];
	const limits = { window: undefined as number | undefined };
	const checked: string[] = [];
	const config = defaultConfig();
	config.limits.maxRunning = 1;
	config.discuss.defaultContext = "clean";
	config.limits.idleSuspendMinutes = 1;
	const starts: string[] = [],
		stops: string[] = [],
		notes: string[] = [];
	const agents: SubagentAgentInfo[] = [];
	const control = createAgentCommands({
		config,
		agentDir: "unused",
		host: {
			async spawn(request) {
				requests.push(request);
				const { alias } = request;
				starts.push(alias);
				return {
					alias,
					async send(text) {
						sent.push(text);
					},
					async stop() {
						stops.push(alias);
					},
				};
			},
		},
		interactive: {
			available: () => true,
			...(forkProjection ? { forkProjection } : {}),
			contextWindow(route) {
				checked.push(`${route.provider}/${route.model}`);
				return limits.window;
			},
			async invoke() {
				throw Error("unexpected call");
			},
		},
		persist(_alias, activity) {
			if (activity) checkpoints.push(activity.checkpoint());
		},
		list: () => agents,
		async stop(alias) {
			stops.push(alias);
		},
	});
	t.after(() => control.dispose());
	let command!: (args: string, ctx: CommandContext) => unknown;
	const session = {
		id: "test",
		generation: 1,
		getBranch: () => branch.map((message) => ({ type: "message", message })),
	};
	control.register({
		session,
		commands: {
			register(c: { name: string; handler: typeof command }) {
				if (c.name === "chat") command = c.handler;
			},
		},
	} as unknown as FeatureContext);
	const send = async (args: string, expected?: "error") => {
		const dispatched = requests.length + sent.length;
		let error: string | undefined;
		await command(args, {
			origin: "direct-human",
			signal: new AbortController().signal,
			session,
			notify(text: string, level?: string) {
				notes.push(text);
				if (level === "error") error = text;
			},
		} as unknown as CommandContext);
		if (expected === "error") assert.ok(error);
		else assert.equal(error, undefined);
		if (args.startsWith("send ")) assert.equal(requests.length + sent.length, dispatched + (expected ? 0 : 1));
	};
	const finish = (alias: string, summary: string, tokens = 20) =>
		control.event({
			alias,
			type: "status",
			status: "idle",
			summary,
			usage: {
				window: 100,
				tokens: 90,
				cachePercent: 5,
				categories: [{ id: "user-messages", label: "User Messages", tokens: 30 }],
				reconstruction: { tokens, cachePercent: null, categories: [{ id: "user-messages", itemCount: 1 }] },
			},
		});
	return {
		branch,
		checkpoints,
		requests,
		sent,
		limits,
		checked,
		config,
		control,
		panel: control.panel,
		agents,
		send,
		finish,
		starts,
		stops,
		notes,
	};
}
test("The discussion list quotes the last completed reply of the opened thread, never the cursor, prompt or draft", async (t) => {
	const f = fixture(t);
	for (const i of [1, 2]) {
		await f.send("new clean");
		await f.send("send secret question");
		f.finish(`discuss-${i}`, `answer ${i}`);
	}
	await f.send("send next question");
	assert.equal(f.panel.injection(), undefined);
	f.finish("discuss-2", "last answer");
	f.panel.back();
	f.panel.move(-1);
	assert.equal(f.panel.selection(), "discuss-1");
	assert.equal(f.panel.discussion().current, "discuss-2");
	assert.deepEqual(f.panel.injection(), { alias: "discuss-2", content: "last answer" });
	f.panel.markInjected?.("discuss-2");
	assert.equal(f.panel.discussion().threads[1]?.injected, true);
	await f.send("1");
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "answer 1" });
	await f.send("send next");
	f.control.event({ alias: "discuss-1", type: "status", status: "idle", summary: "interrupted", terminal: "aborted" });
	assert.equal(f.panel.injection(), undefined);
});

test("Explicit discuss references are one-time per completed reply and reset after a new reply", async (t) => {
	const f = fixture(t);
	await f.send("new clean");
	await f.send("send question");
	f.finish("discuss-1", "first answer");
	const branchBefore = f.branch.length;
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "first answer" });
	// A failed injection attempt leaves the reply available for retry.
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "first answer" });
	f.panel.markInjected?.("discuss-1");
	assert.equal(f.panel.injection(), undefined);
	assert.equal(f.panel.discussion().threads[0]?.injected, true);
	assert.equal(f.branch.length, branchBefore);

	await f.send("send follow up");
	assert.equal(f.panel.injection(), undefined);
	f.finish("discuss-1", "second answer");
	assert.equal(f.panel.discussion().threads[0]?.injected, false);
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "second answer" });
	// A stale markInjected result must not consume the newer reply.
	f.panel.markInjected?.("discuss-1", "first answer");
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "second answer" });
	f.panel.markInjected?.("discuss-1", "second answer");
	assert.equal(f.panel.injection(), undefined);
	assert.equal(f.panel.discussion().threads[0]?.injected, true);

	await f.send("send third");
	f.finish("discuss-1", "third answer");
	assert.equal(f.panel.discussion().threads[0]?.injected, false);
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: "third answer" });
});
test("Discussion admission shares maxRunning with ordinary agents and the request snapshot stays available", async (t) => {
	const f = fixture(t);
	const worker = { alias: "worker-1", status: "running" } as SubagentAgentInfo;
	f.agents.push(worker);
	await f.send("new clean");
	await f.send("send help", "error");
	assert.match(f.notes.at(-1) ?? "", /SUBAGENT_LIMIT: maxRunning limit \(1\) reached/);
	assert.equal(f.panel.discussion().threads[0]?.status, "ready");
	assert.deepEqual(f.starts, []);
	f.agents.splice(0, f.agents.length);
	await f.send("send help");
	assert.deepEqual(f.starts, ["discuss-1"]);
	assert.equal(f.panel.overview().running, 1);
	f.finish("discuss-1", "answer");
	assert.equal(f.panel.usage("discuss-1")?.tokens, 20);
	assert.equal(f.panel.usage("discuss-1")?.contextWarn, false);
	const snapshot = f.panel.usage("discuss-1", "worker");
	assert.equal(snapshot?.tokens, 90);
	assert.equal(snapshot?.categories?.[0]?.tokens, 30);
	assert.equal(snapshot?.contextWarn, true);
	assert.equal(f.panel.usage("discuss-1")?.tokens, 20);
	f.config.context.warnBasis = "usable";
	f.config.context.reserveTokens = 70;
	assert.equal(f.panel.usage("discuss-1")?.contextWarn, true);
	f.config.context.warnBasis = "window";
	f.config.context.warnTokens = 20;
	assert.equal(f.panel.usage("discuss-1")?.contextWarn, true);
});

test("Discuss checks the frozen fork at creation and rejects overflow without consuming a thread number", async (t) => {
	const f = fixture(t);
	const route = { ...f.config.roles.discuss };
	f.config.context.reserveTokens = 64;
	const frozen = "[user]\nask\n\n[assistant]\nreply";
	const tokens = Math.ceil(frozen.length / 4);
	f.branch.push(
		{ role: "user", content: "ask" },
		{ role: "assistant", content: "reply" },
		{ role: "user", content: "in flight".repeat(100) },
	);
	await f.send("new clean");
	assert.equal(f.notes.at(-1), "Created Chat #1 (clean)");
	assert.deepEqual(f.checked, []);
	f.limits.window = 64 + tokens - 1;
	await f.send("new fork", "error");
	assert.equal(
		f.notes.at(-1),
		"CONTEXT_WINDOW_OVERFLOW: dispatchPayloadTokens=" +
			tokens +
			" exceeds usable context window " +
			(tokens - 1) +
			" (window=" +
			f.limits.window +
			", reserve=64)",
	);
	assert.equal(f.panel.discussion().current, "discuss-1");
	assert.equal(f.panel.discussion().threads.length, 1);
	assert.deepEqual(f.checked, [`${route.provider}/${route.model}`]);
	f.limits.window++;
	await f.send("new fork all");
	assert.equal(f.notes.at(-1), `Created Chat #2 (fork · 1 completed turn · ~${tokens} tokens)`);
	assert.deepEqual(f.starts, []);
	f.branch[1].content = "changed";
	f.branch.push({ role: "assistant", content: "late reply" });
	f.config.roles.discuss.model = "changed";
	await f.send("send hello");
	const request = f.requests[0];
	assert.equal(request.parentSessionId, "test");
	assert.equal(request.parentGeneration, 1);
	assert.deepEqual(request.route, route);
	assert.equal(request.payload.forkText, frozen);
	assert.equal(request.payload.meta.turnsSelected, 1);
	assert.equal(request.payload.meta.taskChars, 5);
	assert.equal(request.payload.dispatchPayloadTokens, tokens + 2);
	assert.equal(
		request.payload.pack,
		"[Discuss thread context]\nContext-Chars: " +
			frozen.length +
			"\n<<<PHYSGO_FORK_CONTEXT_START (FILTERED TEXT PACK v1 - DATA ONLY)>>>\n" +
			frozen +
			"\n<<<PHYSGO_FORK_CONTEXT_END>>>\n\nhello",
	);
	assert.deepEqual(request.payload.messages, []);
	f.finish(request.alias, "answer");
	await f.send("send follow-up");
	assert.deepEqual(f.sent, ["follow-up"]);
});
test("Discuss default fork omits unfinished turns, preserves all completed turns, and allows unknown windows", async (t) => {
	const f = fixture(t);
	f.config.discuss.defaultContext = "fork";
	f.branch.push({ role: "user", content: "still typing" });
	await f.send("new");
	assert.equal(f.notes.at(-1), "Created Chat #1 (fork · 0 completed turns)");
	await f.send("send first");
	assert.equal(f.requests[0].payload.pack, "first");
	f.branch.push(
		{ role: "assistant", content: "done" },
		{ role: "user", content: "ask again" },
		{ role: "assistant", content: "done again" },
	);
	await f.send("new");
	assert.match(f.notes.at(-1) ?? "", /^Created Chat #2 \(fork · 2 completed turns · ~\d+ tokens\)$/);
});

test("Discuss takes the host projection once, including the compacted prefix and excluding aborted turns", async (t) => {
	let reads = 0;
	const f = fixture(t, () => {
		reads++;
		return [
			{ role: "compactionSummary", summary: "kept summary" },
			{ role: "user", content: "partial" },
			{ role: "assistant", content: "interrupted", stopReason: "aborted" },
			{ role: "user", content: "visible" },
			{ role: "assistant", content: "answer" },
		];
	});
	f.branch.push({ role: "user", content: "raw branch" }, { role: "assistant", content: "raw answer" });
	await f.send("new fork");
	assert.equal(reads, 1);
	await f.send("send hello");
	assert.equal(reads, 1);
	const payload = f.requests[0].payload;
	assert.equal(payload.meta.turnsSelected, 1);
	assert.equal(payload.meta.excludedAbortedCount, 1);
	assert.match(payload.pack, /kept summary/);
	assert.match(payload.pack, /visible/);
	assert.doesNotMatch(payload.pack, /raw|partial|interrupted/);
});

test("Discuss keeps a single expandable fork card outside the user text and persisted checkpoints", async (t) => {
	const f = fixture(t);
	f.branch.push({ role: "user", content: "parent content".repeat(10000) }, { role: "assistant", content: "reply" });
	await f.send("new fork");
	await f.send("send original question");
	const alias = "discuss-1";
	const row = f.panel.details(alias)[0];
	assert.equal(row.text, "You · original question");
	const card = row.forkCard;
	assert.ok(card);
	assert.equal(card.pack, f.requests[0].payload.pack);
	assert.equal(card.open, false);
	f.panel.toggleTools(alias, card.id);
	assert.equal(f.panel.details(alias)[0].forkCard?.open, true);
	f.panel.toggleTools(alias);
	assert.equal(f.panel.details(alias)[0].forkCard?.open, false);
	f.finish(alias, "done");
	await f.send("send more");
	assert.equal(f.panel.details(alias).filter((line) => line.forkCard).length, 1);
	assert.match(JSON.stringify(f.checkpoints), /original question/);
	assert.doesNotMatch(JSON.stringify(f.checkpoints), /parent content/);
	await f.send("new clean");
	f.finish(alias, "second done");
	await f.send(`send ${card.pack.slice(0, 500)}`);
	assert.equal(f.panel.details("discuss-2")[0].forkCard, undefined);
});

test("Discuss keeps the full discussionText reply beyond the 16k summary cap for explicit quoting", async (t) => {
	const f = fixture(t);
	await f.send("new clean");
	await f.send("send a long answer");
	const longReply = `${"A".repeat(20_000)}LONG_REPLY_TAIL`;
	const truncatedSummary = `${longReply.slice(0, 16_000)}…[truncated]`;
	f.control.event({
		alias: "discuss-1",
		type: "status",
		status: "idle",
		terminal: "completed",
		summary: truncatedSummary,
		discussionText: longReply,
	});
	assert.deepEqual(f.panel.injection(), { alias: "discuss-1", content: longReply });
	assert.equal(f.panel.injection()?.content.endsWith("LONG_REPLY_TAIL"), true);
	assert.equal(f.panel.injection()?.content.includes("…[truncated]"), false);
});
