import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import type { SubagentHostEvent, SubagentHostPort, SubagentHostStartRequest } from "@physgo/subagents";
import { createAccountStore } from "../src/accounts.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { SessionUiStore } from "../src/session-ui-state.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==";
const secondPixel = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAD0lEQVR4nGNg+M+AQMRxAJ6jD/Flt2QIAAAAAElFTkSuQmCC";

async function delayedFixture(t: TestContext, images?: { vision: boolean }, child?: SubagentHostPort) {
	const fx = makeHarnessFixture(t);
	const gate = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	const requests: string[] = [];
	const childRequests: SubagentHostStartRequest[] = [];
	const server = createServer(async (request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const user = body.messages.filter((message: { role: string }) => message.role === "user").at(-1)?.content;
		requests.push(typeof user === "string" ? user : JSON.stringify(user));
		if (requests.length === 1) {
			arrived.resolve();
			await gate.promise;
		}
		if (response.destroyed) return;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const [delta, finish] of [
			[{ content: "SYNTHETIC_MAIN_REPLY" }, null],
			[{}, "stop"],
		] as const) {
			const chunk = {
				id: "synthetic-reply",
				object: "chat.completion.chunk",
				created: 1,
				model: "delayed-fixture-model",
				choices: [{ index: 0, delta, finish_reason: finish }],
			};
			response.write(`data: ${JSON.stringify(chunk)}\n\n`);
		}
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		gate.resolve();
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.saveCustomProvider({
		id: "delayed",
		model: "delayed-fixture-model",
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		key: "synthetic-delay-only",
	});
	await store.setDefault({ provider: "delayed", model: "delayed-fixture-model" });
	if (images) {
		const path = join(fx.hostOptions.agentDir, "models.json");
		const models = JSON.parse(readFileSync(path, "utf8"));
		models.providers.delayed.models[0].input = images.vision ? ["text", "image"] : ["text"];
		writeFileSync(path, JSON.stringify(models));
	}
	let clipboard = 0;
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		readImage: async () =>
			++clipboard % 2 === 0
				? { mimeType: "image/png", bytes: Buffer.from(secondPixel, "base64") }
				: { mimeType: "image/png", bytes: Buffer.from(pixel, "base64") },
		useModelForAgents: !!images,
		tuiMode: images?.vision === false ? "regular" : "fullscreen",
		hostOverrides: {
			...optionalFeatures,
			includeSubagents: true,
			subagentHost:
				child ??
				(images
					? undefined
					: {
							onEvent: () => () => {},
							async spawn(request) {
								childRequests.push(request);
								return { alias: request.alias, async send() {}, async stop() {} };
							},
						}),
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	return { terminal, controller, fx, requests, childRequests, arrived: arrived.promise, release: gate.resolve };
}

test("idle submissions never flash a follow-up frame on startup, new or resume", async (t) => {
	const f = await delayedFixture(t);
	f.release();
	const original = f.controller.runtime.session.id;
	async function send(text: string) {
		f.terminal.output = "";
		// Deliver input from an event-loop callback so the immediate keyboard repaint runs before promises.
		await new Promise<void>((resolve) => {
			setImmediate(() => {
				f.terminal.submit(text);
				resolve();
			});
		});
		await f.controller.whenIdle();
		assert.doesNotMatch(f.terminal.output, /Follow-up:|to edit all queued messages/);
		assert.match(f.requests.at(-1) ?? "", new RegExp(text));
	}
	await send("Initial idle message");
	await f.controller.submit("/new");
	assert.notEqual(f.controller.runtime.session.id, original);
	await send("New idle message");
	await f.controller.submit(`/resume ${original}`);
	assert.equal(f.controller.runtime.session.id, original);
	await send("Resumed idle message");
	assert.equal(f.requests.length, 3);
});

test("busy main follow-ups remain visible, cancellable and outside the transcript until sent", async (t) => {
	const f = await delayedFixture(t);
	f.terminal.submit("First main question");
	await f.arrived;
	const windowsBindings = getKeybindings().getKeys("app.message.followUp").includes("ctrl+q");
	f.terminal.key("First queued follow-up");
	f.terminal.key(windowsBindings ? "\x11" : "\x1b\r");
	await f.terminal.expect("Follow-up: First queued follow-up");
	if (windowsBindings) f.terminal.key("\x11");
	assert.equal(f.controller.isStopped(), false);
	f.terminal.submit("Second queued follow-up");
	await f.terminal.expect("Steering: Second queued follow-up");
	assert.equal(f.requests.length, 1);
	f.terminal.key("Existing editor draft");
	await f.terminal.expect("Existing editor draft");
	f.terminal.key(windowsBindings ? "\x1bq" : "\x1b[1;3A");
	await f.terminal.expect("Restored 2 queued messages to editor");
	f.terminal.columns += 2;
	f.terminal.resize();
	const restored = await f.terminal.expect("Existing editor draft");
	assert.match(restored, /Second queued follow-up[\s\S]*First queued follow-up[\s\S]*Existing editor draft/);
	f.release();
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 1);
	assert.doesNotMatch(JSON.stringify(f.controller.runtime.session.getBranch()), /queued follow-up/);
});

test("discussion opens and dispatches independently during a main turn without stealing accepted main input", async (t) => {
	const f = await delayedFixture(t);
	const origins: string[] = [];
	const settled: string[] = [];
	f.controller.runtime.events.subscribe((event) => {
		if (event.type === "turn_start") origins.push(event.origin);
		if (event.type === "agent_settled") settled.push(event.origin);
	});
	f.terminal.submit("First main question");
	await f.arrived;
	f.terminal.submit("Keep this on main");
	await f.terminal.expect("Steering: Keep this on main");
	f.terminal.submit("Second main follow-up");
	f.terminal.submit("/chat new clean");
	await f.terminal.expect("Chat #1");
	assert.equal(f.controller.runtimeHost.agentsPanel?.activeAlias(), "discuss-1");
	assert.equal(f.requests.length, 1);
	await f.controller.submit("/chat send Independent question");
	assert.equal(f.childRequests[0]?.task, "Independent question");
	assert.equal(f.childRequests[0]?.contextMode, "clean");
	assert.equal(f.requests.length, 1);
	f.release();
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 3);
	assert.match(f.requests[1] ?? "", /Keep this on main/);
	assert.match(f.requests[2] ?? "", /Second main follow-up/);
	assert.doesNotMatch(JSON.stringify(f.controller.runtime.session.getBranch()), /Independent question/);
	assert.deepEqual(origins, ["direct-human", "direct-human", "direct-human"]);
	assert.deepEqual(settled, ["direct-human"], "steering continues the same owned run");
	await f.controller.runtime.session.prompt("External system run", { origin: "system" });
	assert.equal(origins.at(-1), "system");
});

test("Chat steers consecutive messages once each, queues and withdraws images, and drains only to the original thread", async (t) => {
	const sent: { alias: string; text: string; image?: string }[] = [];
	const attempts: string[] = [];
	let emit!: (event: SubagentHostEvent) => void;
	const steering = Promise.withResolvers<boolean>();
	const f = await delayedFixture(
		t,
		{ vision: true },
		{
			onEvent(listener) {
				emit = listener;
				return () => {};
			},
			async spawn({ alias }) {
				return {
					alias,
					async trySteer(text, signal) {
						attempts.push(text);
						if (text === "insert") return steering.promise;
						if (text === "correct units") return true;
						if (text === "restore")
							return new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false)));
						return false;
					},
					async send(text, _mode, images) {
						sent.push({ alias, text, image: images?.[0]?.data });
					},
					async stop() {},
				};
			},
		},
	);
	const panel = f.controller.runtimeHost.agentsPanel!;
	const key = (text: string) => f.terminal.key(text);
	const windows = getKeybindings().getKeys("app.message.followUp").includes("ctrl+q");
	const queue = () => key(windows ? "\x11" : "\x1b\r");
	const withdraw = () => key(windows ? "\x1bq" : "\x1b[1;3A");
	const alias = "discuss-1";
	const complete = () => emit({ type: "status", alias, status: "idle", terminal: "completed", summary: "reply" });
	await f.controller.submit("/chat new clean");
	f.terminal.submit("question");
	await f.controller.whenIdle();
	f.terminal.submit("insert");
	await f.terminal.expect("Steering: insert");
	f.terminal.submit("correct units");
	await f.terminal.expect("Steering: correct units");
	assert.equal(panel.queuedChat?.(alias)?.count, 2);
	assert.equal(panel.queuedChat?.(alias)?.steeringCount, 2);
	assert.deepEqual(attempts, ["insert"]);
	assert.doesNotMatch(panel.activity(alias).join("\n"), /insert|correct units/);
	steering.resolve(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(panel.activity(alias).filter((text) => text.includes("insert")).length, 1);
	assert.deepEqual(attempts, ["insert", "correct units"]);
	assert.equal(panel.activity(alias).filter((text) => text.includes("correct units")).length, 1);
	assert.equal(panel.queuedChat?.(alias), undefined);
	key("fig");
	key("\x16");
	await f.terminal.expect("[图 1] · Local draft");
	queue();
	await f.terminal.expect("Follow-up: fig");
	key("tail");
	withdraw();
	await f.terminal.expect("Draft restored");
	queue();
	assert.match(panel.queuedChat?.(alias)?.text ?? "", /fig\[图 1\][\s\S]*tail/);
	await f.controller.submit("/chat new clean");
	complete();
	assert.equal(panel.activeAlias(), "discuss-2");
	assert.deepEqual(sent, [{ alias, text: "fig[图 1]\n\ntail", image: pixel }]);
	await f.controller.submit("/chat 1");
	f.terminal.submit("fallback");
	await new Promise<void>((resolve) => setImmediate(resolve));
	key("after");
	queue();
	assert.equal(panel.queuedChat?.(alias)?.count, 2);
	complete();
	assert.equal(sent[1]?.text, "fallback");
	complete();
	assert.equal(sent[2]?.text, "after");
	f.terminal.submit("restore");
	withdraw();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(panel.queuedChat?.(alias), undefined);
	complete();
	assert.equal(sent.length, 3);
	assert.deepEqual(attempts, ["insert", "correct units", "fallback", "restore"]);
	key("\r");
	assert.equal(sent[3]?.text, "restore");
	key("figure");
	key("\x16");
	await f.terminal.expect("[图 2] · Local draft");
	queue();
	assert.equal(panel.queuedChat?.(alias)?.text, "figure[图 2]");
	key("new draft");
	await f.controller.submit("/chat 2");
	emit({ type: "status", alias, status: "failed", summary: "Synthetic failure" });
	await f.terminal.expect("Failed · Draft restored");
	assert.equal(panel.activeAlias(), "discuss-2");
	assert.equal(panel.queuedChat?.(alias), undefined);
	const store = new SessionUiStore({
		agentDir: f.fx.hostOptions.agentDir,
		sessionId: f.controller.runtime.session.id,
	});
	const branch = Object.values(store.snapshot().branches).find((entry) => entry.discussionDrafts?.[alias]);
	assert.equal(branch?.discussionDrafts?.[alias], "restore\n\nfigure[图 2]\n\nnew draft");
	assert.ok(branch?.imageDrafts?.[alias]?.["2"]);
	assert.equal(branch?.discussionDrafts?.["discuss-2"], undefined);
	assert.equal(f.controller.host.getMainDraft?.(), "");
	assert.equal(f.requests.length, 0);
});

test("waiting follow-ups remain bound to the session active when accepted", async (t) => {
	const f = await delayedFixture(t);
	const previous = f.controller.runtime.session.id;
	f.terminal.submit("Question in previous session");
	await f.arrived;
	f.terminal.submit("Follow-up in previous session");
	const transition = f.controller.submit("/new");
	const next = f.controller.submit("Question in new session");
	f.release();
	await Promise.all([transition, next]);
	assert.equal(f.requests.length, 3);
	assert.match(f.requests[1] ?? "", /Follow-up in previous session/);
	assert.match(f.requests[2] ?? "", /Question in new session/);
	assert.notEqual(f.controller.runtime.session.id, previous);
	assert.doesNotMatch(JSON.stringify(f.controller.runtime.session.getBranch()), /previous session/);
});

test("interrupting the active main turn also cancels pending follow-ups without exiting", async (t) => {
	const f = await delayedFixture(t);
	f.terminal.submit("Interrupt this main question");
	await f.arrived;
	f.terminal.submit("Cancel my pending follow-up");
	await f.terminal.expect("Steering: Cancel my pending follow-up");
	f.terminal.key("\x03");
	await f.terminal.expect("Cancel my pending follow-up");
	f.release();
	await f.controller.whenIdle();
	assert.equal(f.controller.isStopped(), false);
	assert.equal(f.requests.length, 1);
	assert.doesNotMatch(JSON.stringify(f.controller.runtime.session.getBranch()), /Cancel my pending follow-up/);
});

test("the host uses FIFO when a running turn cannot safely accept direct-human steering", async (t) => {
	const f = await delayedFixture(t);
	const origins: string[] = [];
	f.controller.runtime.events.subscribe((event) => {
		if (event.type === "turn_start") origins.push(event.origin);
	});
	const system = f.controller.runtime.session.prompt("Active system turn", { origin: "system" });
	await f.arrived;
	assert.equal(await f.controller.runtime.trySteer("Cannot change run origin", new AbortController().signal), false);
	f.terminal.submit("Run after the system turn");
	await f.terminal.expect("Follow-up: Run after the system turn");
	assert.equal(f.requests.length, 1);
	f.release();
	await system;
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 2);
	assert.match(f.requests[1] ?? "", /Run after the system turn/);
	assert.deepEqual(origins, ["system", "direct-human"]);
});

test("image paste, preview, deletion, dequeue and branch recovery deliver only selected screenshots in editor order", async (t) => {
	const f = await delayedFixture(t, { vision: true });
	const key = (data: string) => f.terminal.key(data);
	f.terminal.submit("Check convergence");
	await f.arrived;
	key("计算图");
	key("\x16");
	await f.terminal.expect("[图 1]");
	key("与");
	key("\x16");
	await f.terminal.expect("[图 2]");
	key("\x1b[17~");
	await f.terminal.expect("Zoom");
	key("\x1b");
	key("\x7f");
	key("日志");
	assert.equal(f.controller.host.getMainDraft?.(), "计算图[图 1]与日志");
	key("\r");
	await f.terminal.expect("Follow-up:");
	assert.equal(f.requests.length, 1);
	key(getKeybindings().getKeys("app.message.dequeue").includes("alt+q") ? "\x1bq" : "\x1b[1;3A");
	assert.equal(f.controller.host.getMainDraft?.(), "计算图[图 1]与日志");
	f.release();
	await f.controller.whenIdle();
	const id = f.controller.runtime.session.id;
	await f.controller.submit("/new");
	assert.equal(f.controller.host.getMainDraft?.(), "");
	await f.controller.submit(`/resume ${id}`);
	assert.equal(f.controller.host.getMainDraft?.(), "计算图[图 1]与日志");
	const dir = join(f.fx.hostOptions.agentDir, "physgo", "images");
	const first = readdirSync(dir)
		.map((name) => join(dir, name))
		.find((file) => readFileSync(file, "utf8") === pixel);
	assert.ok(first);
	writeFileSync(first, secondPixel);
	key("\r");
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 1, "a changed draft must not submit a substitute image or a partial message");
	assert.equal(f.controller.host.getMainDraft?.(), "计算图[图 1]与日志");
	writeFileSync(first, pixel);
	key("\r");
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 2);
	const body = JSON.parse(f.requests[1]!);
	assert.equal(body[0].text, "计算图[图 1]与日志");
	assert.equal(body.length, 2);
	assert.equal(body[1].image_url.url, `data:image/png;base64,${pixel}`);
	assert.equal(f.controller.host.getMainDraft?.(), "");
	await f.controller.submit("/chat new clean");
	f.terminal.output = "";
	key("侧问核对");
	key("\x16");
	await f.terminal.expect("Local draft");
	key("\x1b[D"); // Move over the atomic marker and insert the next image before it.
	key("\x16");
	await f.terminal.expect("Local draft");
	key("\r");
	await f.controller.whenIdle();
	for (let i = 0; i < 200 && f.requests.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal(f.requests.length, 3, f.terminal.output.slice(-500));
	const chat = JSON.parse(f.requests[2]!);
	assert.match(chat[0].text, /侧问核对/);
	assert.equal(chat.length, 3);
	assert.equal(chat[1].image_url.url, `data:image/png;base64,${secondPixel}`);
	assert.equal(chat[2].image_url.url, `data:image/png;base64,${pixel}`);
	assert.doesNotMatch(JSON.stringify(f.controller.runtime.session.getBranch()), /侧问核对/);
});

test("Image-only Ctrl+V and Alt+V submissions deliver real image blocks in Main and Chat", async (t) => {
	const f = await delayedFixture(t, { vision: true });
	f.release();
	const key = (data: string) => f.terminal.key(data);
	key("\x16");
	await f.terminal.expect("Local draft");
	assert.match(f.controller.host.getMainDraft?.() ?? "", /^\[图 \d+\]$/u);
	key("\r");
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 1, f.terminal.output.slice(-600));
	const main = JSON.parse(f.requests[0]!);
	assert.equal(main[1]?.image_url?.url, `data:image/png;base64,${pixel}`);
	await f.controller.submit("/chat new clean");
	key(getKeybindings().getKeys("app.clipboard.pasteImage").includes("alt+v") ? "\x1bv" : "\x16");
	await f.terminal.expect("Local draft");
	key("\r");
	await f.controller.whenIdle();
	for (let i = 0; i < 200 && f.requests.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal(f.requests.length, 2, f.terminal.output.slice(-600));
	const chat = JSON.parse(f.requests[1]!);
	assert.equal(chat[1]?.image_url?.url, `data:image/png;base64,${secondPixel}`);
});

test("Slow screenshot pastes keep their original position and a deleted placeholder stays cancelled", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const screenshot = { mimeType: "image/png", bytes: Buffer.from(pixel, "base64") };
	let clipboard = Promise.withResolvers<typeof screenshot>();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		readImage: () => clipboard.promise,
		hostOverrides: { ...optionalFeatures, includeSubagents: true },
	});
	t.after(() => controller.stop());
	await controller.start();
	for (const alias of ["main", "discuss-1"]) {
		if (alias !== "main") await controller.submit("/chat new clean");
		const draft = () => {
			if (alias === "main") return controller.host.getMainDraft?.();
			const store = new SessionUiStore({
				agentDir: fx.hostOptions.agentDir,
				sessionId: controller.runtime.session.id,
			});
			return Object.values(store.snapshot().branches).find((entry) => entry.discussionDrafts?.[alias])
				?.discussionDrafts?.[alias];
		};
		clipboard = Promise.withResolvers<typeof screenshot>();
		terminal.key("BEFORE");
		terminal.key("\x16");
		terminal.key("AFTER");
		assert.equal(draft(), "BEFOREAFTER");
		clipboard.resolve(screenshot);
		const marker = alias === "main" ? "[图 1]" : "[图 2]";
		await terminal.expect(`${marker} · Local draft`);
		const expected = `BEFORE${marker}AFTER`;
		assert.equal(draft(), expected);
		clipboard = Promise.withResolvers<typeof screenshot>();
		terminal.key("\x16");
		terminal.key("\x7f");
		clipboard.resolve(screenshot);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(draft(), expected);
	}
});

test("/paste-image is a local draft action in either editor and explains empty or failed reads", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	let reads = 0;
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		readImage: async () => {
			if (++reads === 1) return null;
			if (reads === 2) throw Error("Synthetic image bridge unavailable");
			return { mimeType: "image/png", bytes: Buffer.from(pixel, "base64") };
		},
		hostOverrides: { ...optionalFeatures, includeSubagents: true },
	});
	t.after(() => controller.stop());
	await controller.start();
	const paste = () => terminal.submit("/paste-image");
	paste();
	await terminal.expect("剪贴板中未读取到图片");
	paste();
	await terminal.expect("Synthetic image bridge unavailable");
	paste();
	await terminal.expect("Local draft");
	assert.equal(controller.host.getMainDraft?.(), "[图 1]");
	await controller.submit("/chat new clean");
	paste();
	await terminal.expect("[图 2]");
	assert.equal(reads, 4);
	assert.equal(controller.host.getMainDraft?.(), "[图 1]");
	assert.deepEqual(controller.runtimeHost.agentsPanel?.activity("discuss-1"), []);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /paste-image/);
});

test("text-only model rejects an image before dispatch and keeps the draft for explicit removal", async (t) => {
	const f = await delayedFixture(t, { vision: false });
	f.release();
	f.terminal.key("Text only");
	f.terminal.key("\x16");
	await f.terminal.expect("[图 1]");
	f.terminal.key("\r");
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 0);
	assert.equal(f.controller.host.getMainDraft?.(), "Text only[图 1]");
	f.terminal.key("\x7f");
	f.terminal.key("\r");
	await f.controller.whenIdle();
	assert.equal(f.requests.length, 1);
	assert.deepEqual(JSON.parse(f.requests[0]!), [{ type: "text", text: "Text only" }]);
});
