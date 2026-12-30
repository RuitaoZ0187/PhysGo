import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ASK_USER_RECORD_CUSTOM_TYPE, reconstructAskUserRecords, summarizeAskUserRecords } from "@physgo/ask-user";
import type { ToolResult } from "@physgo/contracts";
import { createAccountStore } from "../src/accounts.ts";
import { createInteractiveView } from "../src/interactive/view.ts";
import { createController, createNativeTuiController, type NativeTuiController } from "../src/native-tui.ts";
import { renameWorkspaceSession } from "../src/session-browser.ts";
import { modelSelectionFromBranch, SessionContextStore } from "../src/session-context-state.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { SessionUiStore } from "../src/session-ui-state.ts";
import { FakeTerminal, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

const REPLY = "synthetic acceptance reply";
const QUESTION_TOOL = "ask_user_question";
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function acceptanceOverrides(extra: Record<string, unknown> = {}) {
	return {
		includeSubagents: false,
		includeWebResearch: false,
		goalFeatureOptions: { autoRound: false },
		probeSandbox: () => ({ ok: true as const, message: "synthetic fixture" }),
		...extra,
	};
}

const FAUX_TOOLS = ["read", "todo_write", "goal", QUESTION_TOOL] as const;

async function installProviders(agentDir: string, ids: readonly string[] = ["first", "second"]): Promise<void> {
	const store = createAccountStore(agentDir);
	for (const id of ids) {
		await store.saveCustomProvider({
			id,
			model: `${id}-fixture`,
			baseUrl: "https://example.test/v1",
			key: "synthetic-provider-key",
		});
	}
	const modelsPath = join(agentDir, "models.json");
	const catalog = JSON.parse(readFileSync(modelsPath, "utf8")) as {
		providers: Record<string, { models: Array<Record<string, unknown>> }>;
	};
	for (const id of ids) catalog.providers[id]!.models[0]!.reasoning = true;
	writeFileSync(modelsPath, JSON.stringify(catalog));
	await store.setDefault({ provider: ids[0]!, model: `${ids[0]!}-fixture` });
}

async function fauxController(
	fx: ReturnType<typeof makeHarnessFixture>,
	t: TestContext,
	options: {
		terminal?: FakeTerminal;
		sessionAction?: "new" | "resume" | "fork";
		sessionId?: string;
		parentSessionId?: string;
		now?: () => number;
		hostOverrides?: Record<string, unknown>;
	} = {},
): Promise<{ controller: NativeTuiController; terminal: FakeTerminal }> {
	const terminal = options.terminal ?? new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		tools: [...FAUX_TOOLS],
		sessionAction: options.sessionAction ?? "new",
		...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
		...(options.now === undefined ? {} : { now: options.now }),
		hostOverrides: acceptanceOverrides(options.hostOverrides),
	});
	t.after(() => controller.stop());
	await controller.start();
	return { controller, terminal };
}

async function productController(
	fx: ReturnType<typeof makeHarnessFixture>,
	t: TestContext,
	options: {
		terminal?: FakeTerminal;
		sessionAction?: "new" | "resume" | "fork";
		sessionId?: string;
		hostOverrides?: Record<string, unknown>;
	} = {},
): Promise<{ controller: NativeTuiController; terminal: FakeTerminal }> {
	const terminal = options.terminal ?? new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: options.sessionAction ?? "new",
		...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		hostOverrides: acceptanceOverrides(options.hostOverrides),
	});
	t.after(() => controller.stop());
	await controller.start();
	return { controller, terminal };
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await delay(10);
	}
	assert.fail(`timed out waiting for: ${label}`);
}

function branchJson(controller: NativeTuiController): string {
	return JSON.stringify(controller.runtime.session.getBranch());
}

function branchRecords(controller: NativeTuiController) {
	return reconstructAskUserRecords(controller.runtime.session.getBranch() as never);
}

function branchUserTexts(controller: NativeTuiController): string[] {
	const texts: string[] = [];
	for (const entry of controller.runtime.session.getBranch() as readonly {
		type?: string;
		message?: { role?: string; content?: unknown };
	}[]) {
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		const content = entry.message.content;
		if (typeof content === "string") texts.push(content);
		else if (Array.isArray(content)) {
			texts.push(
				content
					.map((block) => (block && typeof block === "object" && (block as { text?: string }).text) || "")
					.join(""),
			);
		}
	}
	return texts;
}

function sessionFileFor(agentDir: string, sessionId: string): string {
	const sessionsDir = join(agentDir, "sessions");
	const matches = readdirSync(sessionsDir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(sessionsDir, name))
		.filter((path) => {
			const first = readFileSync(path, "utf8")
				.split("\n")
				.find((line) => line.length > 0);
			if (!first) return false;
			try {
				return (JSON.parse(first) as { id?: string }).id === sessionId;
			} catch {
				return false;
			}
		});
	assert.equal(matches.length, 1, `expected exactly one session file for ${sessionId}`);
	return matches[0]!;
}

function recordsFromSessionFile(path: string) {
	const entries = readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as unknown);
	return reconstructAskUserRecords(entries as never);
}

function resultText(result: ToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function askTool(questions: unknown[], options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
	return {
		questions,
		...(options.signal === undefined ? {} : { signal: options.signal }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
	};
}

function typeKeys(terminal: FakeTerminal, text: string): void {
	for (const char of text) terminal.key(char);
}

async function answerActiveDialog(terminal: FakeTerminal, key = "\r"): Promise<void> {
	// The opening key guard rejects keydowns at or before the dialog open time.
	await delay(20);
	terminal.key(key);
}

const QUESTION_ONE = {
	questions: [{ id: "q1", question: "First concurrent question", options: [{ label: "Alpha" }, { label: "Beta" }] }],
};

const QUESTION_TWO = {
	questions: [{ id: "q2", question: "Second concurrent question", options: [{ label: "Gamma" }] }],
};

// ---------------------------------------------------------------------------
// A05: ask_user_question feature + broker + native dialog integration
// ---------------------------------------------------------------------------

test("A05 real ask_user_question queues concurrent questions, shows source, and answers independently", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const first = controller.runtime.executeTool(QUESTION_TOOL, QUESTION_ONE, { timeoutMs: 20_000 });
	const firstFrame = await terminal.expect("First concurrent question");
	assert.match(firstFrame, /Source: main/);
	const second = controller.runtime.executeTool(QUESTION_TOOL, QUESTION_TWO, { timeoutMs: 20_000 });
	await delay(60);
	assert.equal(
		terminal.output.includes("Second concurrent question"),
		false,
		"second question must queue, not render",
	);
	// The first panel is still the active one while the second is queued.
	assert.equal(
		controller.runtime.session
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === ASK_USER_RECORD_CUSTOM_TYPE).length >= 2,
		true,
		"both feature records should be appended as pending",
	);

	await answerActiveDialog(terminal);
	const firstResult = await first;
	assert.notEqual(firstResult.isError, true, resultText(firstResult));
	assert.deepEqual(JSON.parse(resultText(firstResult)), { answers: [{ id: "q1", selected: ["Alpha"] }] });
	assert.equal((firstResult.details as { cancelled?: boolean }).cancelled, false);

	const secondFrame = await terminal.expect("Second concurrent question");
	assert.doesNotMatch(secondFrame, /First concurrent question/);
	await answerActiveDialog(terminal);
	const secondResult = await second;
	assert.notEqual(secondResult.isError, true, resultText(secondResult));
	assert.deepEqual(JSON.parse(resultText(secondResult)), { answers: [{ id: "q2", selected: ["Gamma"] }] });
	assert.equal((secondResult.details as { cancelled?: boolean }).cancelled, false);

	const records = branchRecords(controller);
	assert.equal(records.length, 2);
	const statuses = records.map((record) => record.status).sort();
	assert.deepEqual(statuses, ["answered", "answered"]);
});

test("A05 real ask_user_question merges same-content concurrent questions into one panel for all waiters", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const payload = {
		questions: [
			{
				id: "shared",
				question: "Shared concurrent question",
				options: [{ label: "Safe" }, { label: "Fast" }],
			},
		],
	};
	const first = controller.runtime.executeTool(QUESTION_TOOL, payload, { timeoutMs: 20_000 });
	const frame = await terminal.expect("Shared concurrent question");
	assert.match(frame, /Source: main/);
	terminal.output = "";
	const second = controller.runtime.executeTool(QUESTION_TOOL, payload, { timeoutMs: 20_000 });
	await delay(60);
	assert.equal(
		terminal.output.includes("Shared concurrent question"),
		false,
		"merged question must not mount a second panel",
	);
	await answerActiveDialog(terminal);
	const [firstResult, secondResult] = await Promise.all([first, second]);
	assert.notEqual(firstResult.isError, true, resultText(firstResult));
	assert.notEqual(secondResult.isError, true, resultText(secondResult));
	const expected = JSON.stringify({ answers: [{ id: "shared", selected: ["Safe"] }] });
	assert.equal(resultText(firstResult), expected);
	assert.equal(resultText(secondResult), expected);
	const records = branchRecords(controller);
	assert.equal(records.length, 2);
	assert.ok(records.every((record) => record.status === "answered"));
});

test("A05 queued waiter abort only cancels that waiter while the active dialog continues", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const active = controller.runtime.executeTool(QUESTION_TOOL, QUESTION_ONE, { timeoutMs: 20_000 });
	await terminal.expect("First concurrent question");
	const abort = new AbortController();
	const queued = controller.runtime.executeTool(QUESTION_TOOL, QUESTION_TWO, {
		signal: abort.signal,
		timeoutMs: 20_000,
	});
	await delay(50);
	abort.abort();
	const abortedResult = await queued;
	assert.equal(abortedResult.isError, true, "aborted queued waiter must fail closed");
	// The active panel must remain mounted and answerable.
	await answerActiveDialog(terminal);
	const activeResult = await active;
	assert.notEqual(activeResult.isError, true, resultText(activeResult));
	assert.deepEqual(JSON.parse(resultText(activeResult)), { answers: [{ id: "q1", selected: ["Alpha"] }] });

	await waitUntil("queued waiter cancellation record", () =>
		branchRecords(controller).some(
			(record) => record.requestId.includes("nested-2") && record.status === "cancelled",
		),
	);
	const records = branchRecords(controller);
	const answered = records.filter((record) => record.status === "answered");
	assert.equal(answered.length, 1);
	assert.equal(answered[0]!.requestId.includes("nested-1"), true);
});

test("A05 Ctrl+L defers with a draft and persists the draft snapshot in ask-user-state", async (t) => {
	const fx = makeHarnessFixture(t);
	const firstRun = await fauxController(fx, t);
	const sessionId = firstRun.controller.runtime.session.id;
	assert.match(sessionId, SESSION_ID_PATTERN);
	const pending = firstRun.controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{
					id: "q1",
					question: "Deferred draft question",
					options: [{ label: "Alpha" }, { label: "Beta" }],
					multi_select: true,
				},
			],
		},
		{ timeoutMs: 20_000 },
	);
	await firstRun.terminal.expect("Deferred draft question");
	// Tab on the focused option selects it and opens the inline note editor (not guarded).
	firstRun.terminal.key("\t");
	typeKeys(firstRun.terminal, "draft-note");
	firstRun.terminal.key("\x0c"); // Ctrl+L: answer later
	const deferredResult = await pending;
	assert.equal(deferredResult.isError, true, resultText(deferredResult));
	assert.match(resultText(deferredResult), /ASK_DEFERRED/);
	const details = deferredResult.details as { deferred?: boolean; cancelled?: boolean; reason?: string };
	assert.equal(details.deferred, true);
	assert.equal(details.cancelled, false);
	assert.equal(details.reason, "deferred");
	// Ctrl+L must close the panel: a fresh question renders immediately instead of queueing.
	firstRun.terminal.output = "";
	const probe = firstRun.controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "probe", question: "Panel closed probe question", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await firstRun.terminal.expect("Panel closed probe question");
	await answerActiveDialog(firstRun.terminal, "\x03"); // Ctrl+C cancels the probe
	const probeResult = await probe;
	assert.equal(probeResult.isError, true);
	assert.match(resultText(probeResult), /ASK_CANCELLED/);

	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	const deferredRecords = recordsFromSessionFile(sessionFile);
	const deferredRecord = deferredRecords.find(
		(record) => record.questions[0]?.question === "Deferred draft question",
	)!;
	assert.ok(deferredRecord);
	assert.equal(deferredRecord.sessionId, sessionId);
	assert.equal(deferredRecord.source, "main");
	assert.equal(deferredRecord.status, "deferred");
	const draft = deferredRecord.draft as
		| {
				phase?: string;
				editorDraft?: string;
				drafts?: Array<{ selected?: string[] }>;
		  }
		| undefined;
	// Spec: the broker must persist the draft snapshot into ask-user-state on defer.
	assert.ok(draft, "broker must persist the draft on the ask-user-state record");
	assert.equal(draft.phase, "note");
	assert.equal(draft.editorDraft, "draft-note");
	assert.deepEqual(draft.drafts?.[0]?.selected, ["Alpha"]);
});

test("A05 restart resume restores a deferred question and delivers the answer into the main line", async (t) => {
	const fx = makeHarnessFixture(t);
	const firstRun = await fauxController(fx, t);
	const sessionId = firstRun.controller.runtime.session.id;
	const pending = firstRun.controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{
					id: "q1",
					question: "Restored after restart question",
					options: [{ label: "Alpha" }, { label: "Beta" }],
				},
			],
		},
		{ timeoutMs: 20_000 },
	);
	await firstRun.terminal.expect("Restored after restart question");
	firstRun.terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const deferredRecord = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId)).find(
		(record) => record.status === "deferred" && record.questions[0]?.question === "Restored after restart question",
	)!;
	assert.ok(deferredRecord);
	await firstRun.controller.stop();

	const secondRun = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	const resumedFrame = await secondRun.terminal.expect("Resumed session");
	assert.doesNotMatch(
		resumedFrame,
		/SESSION_CHANGED|Session file changed externally/,
		"records written by PhysGo itself must not be flagged as external changes",
	);
	const dialogFrame = await secondRun.terminal.expect("Restored after restart question");
	assert.match(dialogFrame, /Restored after restart question/);
	await answerActiveDialog(secondRun.terminal);
	await waitUntil("answered ask-user record after restore", () =>
		branchRecords(secondRun.controller).some(
			(record) => record.recordId === deferredRecord.recordId && record.status === "answered",
		),
	);
	const answeredRecord = branchRecords(secondRun.controller).find(
		(record) => record.recordId === deferredRecord.recordId,
	);
	assert.ok(answeredRecord?.answers?.[0]?.selected.includes("Alpha"), JSON.stringify(answeredRecord));
	await waitUntil("answer delivered as a new user message on the main line", () =>
		branchUserTexts(secondRun.controller).some(
			(text) => text.includes("Answers to previously deferred question") && text.includes('"Alpha"'),
		),
	);
	const answerMessage = branchUserTexts(secondRun.controller).find((text) =>
		text.includes("Answers to previously deferred question"),
	)!;
	assert.match(answerMessage, /not authorization for unrelated actions/);
	assert.match(answerMessage, /record /);
	await waitUntil("branch contains assistant reply", () => branchJson(secondRun.controller).includes(REPLY));
});

test("A05 /questions restores a deferred question and draft in product mode", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const { controller, terminal } = await productController(fx, t);
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{
					id: "q1",
					question: "Product deferred question",
					options: [{ label: "Alpha" }, { label: "Beta" }],
				},
			],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Product deferred question");
	terminal.key("\t");
	typeKeys(terminal, "product-draft");
	terminal.key("\x0c");
	const deferred = await pending;
	assert.equal(deferred.isError, true);
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const recordBefore = branchRecords(controller).find((record) => record.source === "main")!;
	assert.equal(recordBefore.status, "deferred");
	await delay(30);
	terminal.output = "";
	await controller.submit("/questions");
	await terminal.expect("Product deferred question");
	const currentlyDeferred = branchRecords(controller).find((record) => record.recordId === recordBefore.recordId);
	assert.equal(currentlyDeferred?.status, "deferred");
	// Press Ctrl+L again to leave the restored dialog without invoking a model turn.
	await delay(20);
	terminal.key("\x0c");
	await delay(100);
	const deferredAfter = branchRecords(controller).find((record) => record.recordId === recordBefore.recordId)!;
	assert.equal(deferredAfter.status, "deferred");
	// Spec: draft must be preserved in the ask-user-state record and restored in the dialog.
	assert.equal((deferredAfter.draft as { editorDraft?: string } | undefined)?.editorDraft, "product-draft");
});

test("A05 /new parks an active question as deferred with its draft, /resume restores it, and answer reaches the main line", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionA = controller.runtime.session.id;
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{
					id: "q1",
					question: "Question parked by new",
					options: [{ label: "Alpha" }, { label: "Beta" }],
				},
			],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Question parked by new");
	terminal.key("\t");
	typeKeys(terminal, "parked-draft");
	const switching = controller.submit("/new");
	const parkedResult = await pending;
	assert.equal(parkedResult.isError, true);
	assert.match(resultText(parkedResult), /ASK_DEFERRED/);
	assert.match(resultText(parkedResult), /session-switch/);
	await switching;
	assert.notEqual(controller.runtime.session.id, sessionA);
	assert.equal(terminal.output.includes("BUSY"), false);
	const parkedRecord = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionA)).find(
		(record) => record.sessionId === sessionA,
	)!;
	assert.ok(parkedRecord);
	assert.equal(parkedRecord.status, "deferred");

	terminal.output = "";
	await controller.submit(`/resume ${sessionA}`);
	const resumeFrame0 = await terminal.expect("Resumed session");
	assert.doesNotMatch(
		resumeFrame0,
		/Session file changed externally|SESSION_CHANGED/,
		"internal ask-user records must not flag external changes",
	);
	assert.equal(controller.runtime.session.id, sessionA);
	const restoredFrame = await terminal.expect("Question parked by new");
	assert.doesNotMatch(restoredFrame, /BUSY/);
	await answerActiveDialog(terminal);
	await waitUntil("resumed answer becomes branch user message", () =>
		branchUserTexts(controller).some(
			(text) => text.includes("Answers to previously deferred question") && text.includes('"Alpha"'),
		),
	);
	const answered = branchRecords(controller).find((record) => record.recordId === parkedRecord.recordId);
	assert.equal(answered?.status, "answered");
});

test("A05 /new park preserves the draft in the session A ask-user-state record", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionA = controller.runtime.session.id;
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{
					id: "q1",
					question: "Question parked with draft",
					options: [{ label: "Alpha" }, { label: "Beta" }],
				},
			],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Question parked with draft");
	terminal.key("\t");
	typeKeys(terminal, "park-draft-text");
	const switching = controller.submit("/new");
	const parked = await pending;
	assert.match(resultText(parked), /ASK_DEFERRED/);
	await switching;
	const record = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionA)).find(
		(entry) => entry.questions[0]?.question === "Question parked with draft",
	)!;
	assert.ok(record);
	assert.equal(record.status, "deferred");
	const draft = record.draft as { editorDraft?: string; phase?: string } | undefined;
	assert.ok(draft, "parkQuestions must retain the draft on the session A ask-user-state record");
	assert.equal(draft.phase, "note");
	assert.equal(draft.editorDraft, "park-draft-text");
});

test("A05 /fork does not inherit or deliver pending questions from the parent session", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const parentId = controller.runtime.session.id;
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [{ id: "q1", question: "Parent-only pending question", options: [{ label: "Alpha" }] }],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Parent-only pending question");
	terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const parentRecord = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, parentId))[0]!;
	assert.equal(parentRecord.status, "deferred");

	terminal.output = "";
	await controller.submit(`/fork ${parentId}`);
	const childId = controller.runtime.session.id;
	assert.notEqual(childId, parentId);
	await delay(80);
	assert.equal(terminal.output.includes("Parent-only pending question"), false);
	const childRecords = branchRecords(controller);
	assert.equal(
		childRecords.some(
			(record) => record.sessionId === childId && record.status !== "answered" && record.sessionId !== undefined,
		),
		false,
		JSON.stringify(childRecords),
	);
	// Even the parent record copied into the fork branch stays owned by the parent session.
	for (const record of childRecords) assert.equal(record.sessionId, parentId);
	await controller.stop();

	// Restarting the forked child must not reopen the parent's pending question.
	const restarted = await fauxController(fx, t, { sessionAction: "resume", sessionId: childId });
	await delay(120);
	assert.equal(restarted.terminal.output.includes("Parent-only pending question"), false);
	assert.deepEqual(
		branchUserTexts(restarted.controller).filter((text) => text.includes("Answers to previously")),
		[],
	);
	assert.ok(restarted.controller.runtime.session.id === childId);
});

test("A05 /tree navigation does not reopen a deferred question from a later leaf", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	// Build two conversation turns so /tree has an earlier branch point.
	await controller.submit("first turn question");
	await controller.submit("second turn question");
	await controller.submit("third turn question");
	await controller.whenIdle();
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [{ id: "q1", question: "Tree leaf pending question", options: [{ label: "Alpha" }] }],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Tree leaf pending question");
	terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const beforeBranchJson = branchJson(controller);
	const leafWithRecord = controller.runtime.session.getBranch().at(-1)?.id;
	assert.ok(leafWithRecord);

	terminal.output = "";
	const treeSubmit = controller.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x1b[A");
	terminal.key("\r");
	await terminal.expect("Summarize branch?");
	terminal.key("\r"); // No summary
	await treeSubmit;
	await controller.whenIdle();
	await delay(120);
	const afterLeaf = controller.runtime.session.getBranch().at(-1)?.id;
	assert.notEqual(afterLeaf, leafWithRecord);
	assert.equal(
		terminal.output.includes("Tree leaf pending question"),
		false,
		"earlier leaf must not show later pending question",
	);
	assert.equal(branchJson(controller).includes("Tree leaf pending question"), false);
	assert.equal(
		branchJson(controller).includes("Answers to previously deferred question"),
		false,
		"old leaf must not deliver an answer",
	);
	assert.notEqual(beforeBranchJson, branchJson(controller));
});

test("A05 /goal edit and /goal clear revoke pending/deferred question records so old answers cannot be delivered", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const { controller, terminal } = await productController(fx, t);
	await controller.submit('/goal create "goal before question"');
	await terminal.expect("Goal created");

	const firstPending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q1", question: "Goal-revoked question", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Goal-revoked question");
	terminal.key("\x0c");
	const firstDeferred = await firstPending;
	assert.match(resultText(firstDeferred), /ASK_DEFERRED/);
	const firstRecord = branchRecords(controller).find((record) => record.status === "deferred")!;
	assert.ok(firstRecord);

	await controller.submit('/goal edit "goal after question"');
	await terminal.expect("Goal updated");
	const revokedAfterEdit = branchRecords(controller).find((record) => record.recordId === firstRecord.recordId)!;
	assert.equal(revokedAfterEdit.status, "revoked");
	assert.equal(revokedAfterEdit.reason, "goal-changed");
	assert.equal(summarizeAskUserRecords(controller.runtime.session.getBranch() as never).deferred.length, 0);

	terminal.output = "";
	await controller.submit("/questions");
	await terminal.expect("No pending questions in this session.");
	await delay(80);
	assert.equal(terminal.output.includes("Goal-revoked question"), false);
	assert.equal(
		branchUserTexts(controller).some((text) => text.includes("Answers to previously deferred question")),
		false,
	);

	const secondPending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q2", question: "Goal-cleared question", options: [{ label: "Beta" }] }] },
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Goal-cleared question");
	terminal.key("\x0c");
	const secondDeferred = await secondPending;
	assert.match(resultText(secondDeferred), /ASK_DEFERRED/);
	const secondRecord = branchRecords(controller).find(
		(record) => record.requestId !== firstRecord.requestId && record.status === "deferred",
	)!;
	await controller.submit("/goal clear");
	await terminal.expect("Goal cleared.");
	const revokedAfterClear = branchRecords(controller).find((record) => record.recordId === secondRecord.recordId)!;
	assert.equal(revokedAfterClear.status, "revoked");
	assert.equal(revokedAfterClear.reason, "goal-changed");

	// Restarting the session must not reopen or deliver the revoked questions.
	const sessionId = controller.runtime.session.id;
	await controller.stop();
	const records = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId));
	assert.equal(records.filter((record) => record.status === "revoked").length, 2);
	const restarted = await productController(fx, t, { sessionAction: "resume", sessionId });
	await delay(120);
	assert.equal(restarted.terminal.output.includes("Goal-revoked question"), false);
	assert.equal(restarted.terminal.output.includes("Goal-cleared question"), false);
	assert.equal(restarted.terminal.output.includes("Answers to previously deferred question"), false);
});

test("A05 creating a fresh Goal does not revoke a deferred question", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const { controller, terminal } = await productController(fx, t);
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q1", question: "Pre-goal question", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Pre-goal question");
	terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const record = branchRecords(controller).find((entry) => entry.status === "deferred")!;
	assert.ok(record);
	terminal.output = "";
	await controller.submit('/goal create "fresh unrelated goal"');
	await terminal.expect("Goal created");
	const still = branchRecords(controller).find((entry) => entry.recordId === record.recordId)!;
	assert.equal(still.status, "deferred");
	terminal.output = "";
	await controller.submit("/questions");
	await terminal.expect("Pre-goal question");
});

test("A05 keyboard dialog guards same-time Enter, has no default countdown, supports multi-select/custom text and Ctrl+K skip", async (t) => {
	const fx = makeHarnessFixture(t);
	const clock = { now: 1_000 };
	const { controller, terminal } = await fauxController(fx, t, { now: () => clock.now });
	const multi = controller.runtime.executeTool(
		QUESTION_TOOL,
		askTool([
			{
				id: "q1",
				question: "Guarded multi question",
				options: [{ label: "Alpha" }, { label: "Beta" }],
				multi_select: true,
			},
		]),
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Guarded multi question");
	// Same timestamp as dialog open: the fresh-key guard must reject this Enter.
	terminal.key("\r");
	const guardFrame = await terminal.expect("问题刚出现。请再按 Enter 确认。");
	assert.match(guardFrame, /Guarded multi question/);
	assert.equal(terminal.output.includes("Guarded multi question"), false);
	let settled = false;
	void multi.then(() => {
		settled = true;
	});
	await delay(30);
	assert.equal(settled, false, "same-timestamp Enter must not submit");
	clock.now += 1;
	terminal.key(" "); // toggle Alpha (multi-select)
	terminal.key("\x1b[B"); // move to Beta
	terminal.key(" "); // toggle Beta
	terminal.key("\r"); // submit
	const multiResult = await multi;
	assert.notEqual(multiResult.isError, true, resultText(multiResult));
	assert.deepEqual(JSON.parse(resultText(multiResult)), { answers: [{ id: "q1", selected: ["Alpha", "Beta"] }] });

	// Free-text answer with no listed options; no default timeout while waiting.
	const free = controller.runtime.executeTool(
		QUESTION_TOOL,
		askTool([{ id: "q2", question: "Free input question", options: [] }]),
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Free input question");
	let freeSettled = false;
	void free.then(() => {
		freeSettled = true;
	});
	await delay(150);
	assert.equal(freeSettled, false, "question must wait without a default countdown");
	typeKeys(terminal, "custom answer");
	await delay(10);
	clock.now += 1;
	terminal.key("\r");
	const freeResult = await free;
	assert.notEqual(freeResult.isError, true, resultText(freeResult));
	assert.deepEqual(JSON.parse(resultText(freeResult)), {
		answers: [{ id: "q2", selected: [], custom: "custom answer" }],
	});

	// Ctrl+K skips an empty answer and advances, then settles on the next question.
	const skip = controller.runtime.executeTool(
		QUESTION_TOOL,
		askTool([
			{ id: "s1", question: "Skip this question", options: [{ label: "One" }] },
			{ id: "s2", question: "Answer this question", options: [{ label: "Two" }] },
		]),
		{ timeoutMs: 20_000 },
	);
	const skipFrame = await terminal.expect("Skip this question");
	assert.match(skipFrame, /Question 1\/2/);
	assert.match(skipFrame, /Skip this question/);
	let skipSettled = false;
	void skip.then(() => {
		skipSettled = true;
	});
	terminal.key("\x0b"); // Ctrl+K
	const secondFrame = await terminal.expect("Question 2/2");
	assert.match(secondFrame, /Answer this question/);
	await delay(20);
	assert.equal(skipSettled, false);
	clock.now += 1;
	terminal.key("\r");
	const skipResult = await skip;
	assert.notEqual(skipResult.isError, true, resultText(skipResult));
	assert.deepEqual(JSON.parse(resultText(skipResult)), {
		answers: [
			{ id: "s1", selected: [] },
			{ id: "s2", selected: ["Two"] },
		],
	});
});

test("A05 mixed batch handles option, multi-select and free-text questions in one request", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const batch = controller.runtime.executeTool(
		QUESTION_TOOL,
		askTool([
			{ id: "m1", question: "Mixed single question", options: [{ label: "Alpha" }, { label: "Beta" }] },
			{
				id: "m2",
				question: "Mixed multi question",
				options: [{ label: "X" }, { label: "Y" }],
				multi_select: true,
			},
			{ id: "m3", question: "Mixed free question", options: [] },
		]),
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Mixed single question");
	await delay(20);
	terminal.key("\r");
	const multiFrame = await terminal.expect("Mixed multi question");
	assert.match(multiFrame, /Question 2\/3/);
	await delay(20);
	terminal.key(" ");
	terminal.key("\x1b[B");
	terminal.key(" ");
	terminal.key("\r");
	const freeFrame = await terminal.expect("Mixed free question");
	assert.match(freeFrame, /Question 3\/3/);
	await delay(20);
	typeKeys(terminal, "free answer");
	await delay(10);
	terminal.key("\r");
	const result = await batch;
	assert.notEqual(result.isError, true, resultText(result));
	assert.deepEqual(JSON.parse(resultText(result)), {
		answers: [
			{ id: "m1", selected: ["Alpha"] },
			{ id: "m2", selected: ["X", "Y"] },
			{ id: "m3", selected: [], custom: "free answer" },
		],
	});
});

test("A05 long deferred drafts round trip without truncation and invalid /goal edit does not revoke them", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const { controller, terminal } = await productController(fx, t);
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q1", question: "Long draft question", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Long draft question");
	terminal.key("\t");
	const longDraft = "长".repeat(1400);
	typeKeys(terminal, longDraft);
	terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);

	// Invalid /goal edit (no replacement objective) must not revoke pending drafts.
	terminal.output = "";
	await controller.submit("/goal edit");
	await waitUntil("invalid goal edit error", () => terminal.output.includes("Goal editing requires"));
	const stillDeferred = branchRecords(controller).find(
		(record) => record.questions[0]?.question === "Long draft question",
	);
	assert.equal(stillDeferred?.status, "deferred");
	const draft = stillDeferred?.draft as { editorDraft?: string } | undefined;
	assert.equal(draft?.editorDraft, longDraft);
	assert.equal(draft?.editorDraft?.includes("…[truncated]"), false);
});

test("A05 stopping while a question dialog is active cancels it without reopening, and keeps the draft", async (t) => {
	const fx = makeHarnessFixture(t);
	const first = await fauxController(fx, t);
	const sessionId = first.controller.runtime.session.id;
	const pending = first.controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q1", question: "Stop-active question", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await first.terminal.expect("Stop-active question");
	first.terminal.key("\t");
	typeKeys(first.terminal, "draft-before-stop");
	await first.controller.stop();
	await pending;
	const records = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId));
	const record = records.find((item) => item.questions[0]?.question === "Stop-active question");
	assert.equal(record?.status, "cancelled");
	assert.equal((record?.draft as { editorDraft?: string } | undefined)?.editorDraft, "draft-before-stop");

	const restarted = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	await delay(150);
	assert.equal(restarted.terminal.output.includes("Stop-active question"), false);
	assert.equal(restarted.controller.host.hasPendingQuestions?.() ?? false, false);
});

test("A05 restoring a deferred question, editing the draft, and stopping keeps the final record on the persisted leaf", async (t) => {
	const fx = makeHarnessFixture(t);
	const first = await fauxController(fx, t);
	const sessionId = first.controller.runtime.session.id;
	const pending = first.controller.runtime.executeTool(
		QUESTION_TOOL,
		{ questions: [{ id: "q1", question: "Deferred then stopped", options: [{ label: "Alpha" }] }] },
		{ timeoutMs: 20_000 },
	);
	await first.terminal.expect("Deferred then stopped");
	first.terminal.key("\t");
	typeKeys(first.terminal, "ORIGDRAFT");
	first.terminal.key("\x0c");
	await pending;
	await first.controller.stop();

	const restored = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	const restoredFrame = await restored.terminal.expect("Deferred then stopped");
	assert.match(restoredFrame, /ORIGDRAFT/, "restored dialog must show the saved draft before new input");
	await delay(30);
	// The restored dialog starts in the previous phase; type additional draft text and stop.
	typeKeys(restored.terminal, "EXTRA");
	await restored.controller.stop();
	const entries = readFileSync(sessionFileFor(fx.hostOptions.agentDir, sessionId), "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { type?: string; id?: string });
	const records = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId));
	const record = records.find((item) => item.questions[0]?.question === "Deferred then stopped");
	assert.equal(record?.status, "cancelled");
	const draft = JSON.stringify(record?.draft ?? {});
	assert.match(draft, /ORIGDRAFT/);
	assert.match(draft, /EXTRA/);
	const leafState = JSON.parse(
		readFileSync(join(fx.hostOptions.agentDir, "physgo", "session-context", `${sessionId}.json`), "utf8"),
	) as { leaf?: { id?: string | null } };
	assert.equal(leafState.leaf?.id, entries.at(-1)?.id);

	const restartedAgain = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	await delay(150);
	assert.equal(restartedAgain.terminal.output.includes("Deferred then stopped"), false);
});

// ---------------------------------------------------------------------------
// A06: persistent session lock, drafts, leaf/model state, return summary,
// external-change protection and cross-session search
// ---------------------------------------------------------------------------

// A06 tests appended below.

test("A06 one writer per session: second terminal views read-only, forks to writable, and /resume to locked session opens read-only", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const firstRun = await fauxController(fx, t);
	const sessionA = firstRun.controller.runtime.session.id;
	const sessionFileA = sessionFileFor(fx.hostOptions.agentDir, sessionA);
	const originalBytes = readFileSync(sessionFileA);

	// A second terminal on the same session opens read-only instead of failing hard.
	const viewerTerminal = new FakeTerminal();
	const { controller: viewer } = await productController(fx, t, {
		terminal: viewerTerminal,
		sessionAction: "resume",
		sessionId: sessionA,
	});
	const lockFrame = await viewerTerminal.expect("SESSION_LOCKED");
	assert.match(lockFrame, /read-only/);
	assert.equal(viewer.runtime.session.id, sessionA);
	viewerTerminal.output = "";
	await viewer.submit("read-only prompt must not write");
	await waitUntil("read-only refusal shown", () => viewerTerminal.output.includes("open read-only"));
	assert.equal(
		branchUserTexts(viewer as never).some((text) => text.includes("read-only prompt")),
		false,
	);
	assert.deepEqual(
		readFileSync(sessionFileA),
		originalBytes,
		"read-only viewer must not append to the writer session",
	);
	viewerTerminal.output = "";
	viewerTerminal.submit("!echo READONLY_BANG_MARKER");
	await waitUntil("read-only direct shell refusal", () => viewerTerminal.output.includes("read-only"));
	await delay(50);
	assert.equal(branchJson(viewer).includes("bashExecution"), false);
	assert.deepEqual(readFileSync(sessionFileA), originalBytes, "read-only viewer must reject direct shell writes");
	await viewer.submit(`/fork ${sessionA}`);
	await waitUntil("forked session becomes writable", () => viewer.runtime.session.id !== sessionA);
	const forkedId = viewer.runtime.session.id;
	viewerTerminal.output = "";
	await viewer.submit('/goal create "viewer fork writable"');
	await waitUntil("forked session accepts writes", () => viewerTerminal.output.includes("Goal created"));
	assert.notEqual(viewer.runtime.session.id, sessionA);
	assert.deepEqual(readFileSync(sessionFileA), originalBytes);
	await viewer.stop();

	// /resume to a locked session from another writable session opens read-only with the lock hint.
	const secondRun = await fauxController(fx, t);
	const sessionB = secondRun.controller.runtime.session.id;
	assert.notEqual(sessionB, sessionA);
	secondRun.terminal.output = "";
	await secondRun.controller.submit(`/resume ${sessionA}`);
	await waitUntil("read-only resume hint", () => secondRun.terminal.output.includes("SESSION_LOCKED"));
	const lockedFrame = secondRun.terminal.output;
	assert.match(lockedFrame, /SESSION_LOCKED/);
	assert.match(lockedFrame, /\/fork/);
	assert.match(lockedFrame, /read-only/);
	assert.equal(secondRun.controller.runtime.session.id, sessionA);
	assert.deepEqual(readFileSync(sessionFileA), originalBytes);
	await secondRun.controller.submit("/new");
	assert.notEqual(secondRun.controller.runtime.session.id, sessionA);
	assert.notEqual(secondRun.controller.runtime.session.id, forkedId);

	await firstRun.controller.stop();
	const thirdRun = await fauxController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	await thirdRun.terminal.expect("Resumed session");
	thirdRun.terminal.output = "";
	await thirdRun.controller.submit("writable after release");
	await waitUntil("released session accepts writes", () =>
		branchUserTexts(thirdRun.controller).some((text) => text.includes("writable after release")),
	);
});

test("A06 drafts are isolated per session, restored across /new, /resume and restart, and report missing attachments", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionA = controller.runtime.session.id;
	const missingPath = join(fx.root, `physgo-missing-${process.pid}.png`);
	const draftText = `alpha draft ${missingPath}`;
	typeKeys(terminal, draftText);
	await waitUntil("draft typed into A editor", () => controller.host.getMainDraft?.() === draftText);
	controller.host.flushSessionDrafts?.();
	const leafA = controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const storeA = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionA });
	assert.equal(storeA.get(leafA)?.draft?.text, draftText);

	await controller.submit("/new");
	const sessionB = controller.runtime.session.id;
	assert.notEqual(sessionB, sessionA);
	assert.equal(controller.host.getMainDraft?.(), "");
	const storeB = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionB });
	assert.equal(storeB.get(), undefined);

	terminal.output = "";
	await controller.submit(`/resume ${sessionA}`);
	assert.equal(controller.runtime.session.id, sessionA);
	await waitUntil("draft restored on /resume", () => controller.host.getMainDraft?.() === draftText);
	// The resume transcript must surface the missing draft attachment (view warning or return summary).
	await waitUntil("missing attachment warning on /resume", () =>
		terminal.output.includes("Missing attachments: 1 draft attachment(s) are missing"),
	);
	assert.match(terminal.output, /Missing attachments/);

	await controller.stop();
	const restarted = await fauxController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	await delay(150);
	const restartedContext = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionA });
	const restartedBranchLeaf = restarted.controller.runtime.session.getBranch().at(-1)?.id ?? null;
	assert.equal(
		restarted.controller.host.getMainDraft?.(),
		draftText,
		`draft must restore after restart (saved leaf ${leafA}; context leaf ${restartedContext.getLeaf()}; branch leaf ${restartedBranchLeaf})`,
	);
	await waitUntil("missing attachment warning after restart", () =>
		restarted.terminal.output.includes("Missing attachments: 1 draft attachment(s) are missing"),
	);
});

test("A06 sending a main draft clears it from the pre-send leaf sidecar", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionId = controller.runtime.session.id;
	const text = "sent draft should clear";
	typeKeys(terminal, text);
	await waitUntil("draft typed", () => controller.host.getMainDraft?.() === text);
	controller.host.flushSessionDrafts?.();
	const oldLeaf = controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const store = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	assert.equal(store.get(oldLeaf)?.draft?.text, text);
	typeKeys(terminal, " plus fast edit");
	terminal.key("\r");
	await controller.whenIdle();
	await waitUntil("prompt accepted", () =>
		branchUserTexts(controller).some((entry) => entry.includes(`${text} plus fast edit`)),
	);
	await delay(180);
	const afterStore = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	assert.equal(afterStore.get(oldLeaf)?.draft, undefined);
});

test("A06 read-only viewer restoring a discussion draft does not rewrite session-ui sidecar", async (t) => {
	const fx = makeHarnessFixture(t);
	const first = await fauxController(fx, t);
	await first.controller.submit("seed discussion lock");
	await first.controller.whenIdle();
	const sessionId = first.controller.runtime.session.id;
	const leaf = first.controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const store = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	store.saveDiscussionDraft(leaf, "discuss-1", "SAVED_DISCUSS_DRAFT");
	const uiPath = join(fx.hostOptions.agentDir, "physgo", "session-ui", `${sessionId}.json`);
	const before = readFileSync(uiPath);
	const mtime = statSync(uiPath).mtimeMs;
	const viewer = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	await viewer.terminal.expect("SESSION_LOCKED");
	await delay(180);
	assert.deepEqual(readFileSync(uiPath), before);
	assert.equal(statSync(uiPath).mtimeMs, mtime);
});

test("A06 /tree leaf persistence keeps branch draft isolation and restores the saved leaf after restart", async (t) => {
	const fx = makeHarnessFixture(t);
	const firstRun = await fauxController(fx, t);
	const controller = firstRun.controller;
	const terminal = firstRun.terminal;
	const sessionId = controller.runtime.session.id;
	await controller.submit("first tree prompt");
	await controller.submit("second tree prompt");
	await controller.whenIdle();
	const entries = controller.runtime.session
		.getBranch()
		.filter(
			(entry) => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"),
		);
	assert.ok(entries.length >= 4, JSON.stringify(entries));
	const earlierLeaf = entries[1]!.id;
	const currentLeaf = entries.at(-1)!.id;
	assert.notEqual(earlierLeaf, currentLeaf);

	typeKeys(terminal, "draft-at-latest-leaf");
	await waitUntil("latest leaf draft typed", () => controller.host.getMainDraft?.() === "draft-at-latest-leaf");
	controller.host.flushSessionDrafts?.();
	const ui = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	assert.equal(ui.get(currentLeaf)?.draft?.text, "draft-at-latest-leaf");
	assert.equal(ui.get(earlierLeaf), undefined);

	// Navigate the real Session Tree two rows up to the first assistant entry (an earlier leaf).
	terminal.output = "";
	const treeSubmit = controller.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x1b[A");
	terminal.key("\x1b[A");
	terminal.key("\r");
	await terminal.expect("Summarize branch?");
	terminal.key("\r"); // "No summary"
	await treeSubmit;
	await controller.whenIdle();
	const branchNow = controller.runtime.session
		.getBranch()
		.filter(
			(entry) => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"),
		);
	assert.equal(branchNow.at(-1)?.id, earlierLeaf);
	assert.equal(controller.host.getMainDraft?.(), "", "earlier leaf must not show the later leaf draft");
	typeKeys(terminal, "draft-at-earlier-leaf");
	await waitUntil("earlier leaf draft typed", () => controller.host.getMainDraft?.() === "draft-at-earlier-leaf");
	controller.host.flushSessionDrafts?.();
	const uiAfter = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	assert.equal(uiAfter.get(earlierLeaf)?.draft?.text, "draft-at-earlier-leaf");
	assert.equal(uiAfter.get(currentLeaf)?.draft?.text, "draft-at-latest-leaf");
	const contextStore = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId });
	assert.equal(contextStore.getLeaf(), earlierLeaf);
	await controller.stop();

	const restarted = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	await waitUntil(
		"tree leaf draft restored after restart",
		() => restarted.controller.host.getMainDraft?.() === "draft-at-earlier-leaf",
	);
	const restartedEntries = restarted.controller.runtime.session
		.getBranch()
		.filter(
			(entry) => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"),
		);
	assert.equal(restartedEntries.at(-1)?.id, earlierLeaf);
	assert.equal(
		new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId }).get(earlierLeaf)?.draft?.text,
		"draft-at-earlier-leaf",
	);
});

test("A06 model and thinking selection persists per session/branch sidecar, restores across switches, and is summarized", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first", "second"]);
	const { controller, terminal } = await productController(fx, t);
	const sessionA = controller.runtime.session.id;
	assert.match(sessionA, SESSION_ID_PATTERN);
	terminal.output = "";
	await controller.submit("/model second/second-fixture");
	const modelFrame = await terminal.expect("Updated model");
	assert.match(modelFrame, /second\/second-fixture/);
	terminal.output = "";
	await controller.submit("/thinking high");
	const thinkingFrame = await terminal.expect("Thinking level: high");
	assert.match(thinkingFrame, /Thinking level: high/);

	const leafA = controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const sidecarA = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionA });
	assert.deepEqual(sidecarA.getModel(leafA), {
		provider: "second",
		model: "second-fixture",
		thinking: "high",
	});

	terminal.output = "";
	await controller.submit("/new");
	const sessionB = controller.runtime.session.id;
	assert.notEqual(sessionB, sessionA);
	const newFrame = await terminal.expect("New session");
	assert.match(newFrame, /first\/first-fixture/);
	assert.match(newFrame, /second\/second-fixture → first\/first-fixture/);
	assert.match(newFrame, /thinking: high → medium/);
	const leafB = controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const sidecarB = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionB });
	assert.deepEqual(sidecarB.getModel(leafB), {
		provider: "first",
		model: "first-fixture",
		thinking: "medium",
	});

	terminal.output = "";
	await controller.submit(`/resume ${sessionA}`);
	const resumedFrame = await terminal.expect("Resumed session");
	assert.match(resumedFrame, /second\/second-fixture/);
	assert.match(resumedFrame, /thinking: .*high/);
	assert.match(resumedFrame, /first\/first-fixture → second\/second-fixture/);
	const resumedLeaf = controller.runtime.session.getBranch().at(-1)?.id ?? null;
	const sidecarAResumed = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId: sessionA });
	assert.deepEqual(sidecarAResumed.getModel(resumedLeaf), {
		provider: "second",
		model: "second-fixture",
		thinking: "high",
	});

	await controller.stop();
	const restarted = await productController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	const restartFrame = await restarted.terminal.expect("Resumed session");
	assert.match(restartFrame, /second\/second-fixture/);
	assert.match(restartFrame, /thinking: high/);

	// Branch fallback: a session whose sidecar is absent still restores model/thinking from model_change entries.
	const seeded = openProductSession({
		cwd: fx.hostOptions.cwd,
		agentDir: fx.hostOptions.agentDir,
		action: "new",
	});
	seeded.manager.appendModelChange("second", "second-fixture");
	seeded.manager.appendThinkingLevelChange("high");
	const branchSelection = modelSelectionFromBranch(seeded.manager.getBranch() as never);
	assert.deepEqual(branchSelection, { provider: "second", model: "second-fixture", thinking: "high" });
	const fallback = await productController(fx, t, {
		sessionAction: "resume",
		sessionId: seeded.sessionId,
	});
	const fallbackFrame = await fallback.terminal.expect("Resumed session");
	assert.match(fallbackFrame, /second\/second-fixture/);
	assert.match(fallbackFrame, /thinking: high/);
});

test("A06 branch fallback ignores another branch sessionModel when the leaf has no sidecar model", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first", "second"]);
	const seeded = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	seeded.manager.appendMessage({ role: "user", content: "branch model seed", timestamp: Date.now() });
	seeded.manager.appendModelChange("first", "first-fixture");
	seeded.manager.appendThinkingLevelChange("low");
	const sidecar = new SessionContextStore({ agentDir: fx.hostOptions.agentDir, sessionId: seeded.sessionId });
	sidecar.saveModel("some-other-leaf", { provider: "second", model: "second-fixture", thinking: "high" });
	const resumed = await productController(fx, t, { sessionAction: "resume", sessionId: seeded.sessionId });
	const frame = await resumed.terminal.expect("Resumed session");
	assert.match(frame, /first\/first-fixture/);
	assert.match(frame, /thinking: low/);
	assert.doesNotMatch(frame, /second\/second-fixture/);
});

test("A06 resume return summary reports model, goal (active disarmed), todos, pending questions, draft and missing attachments", async (t) => {
	const fx = makeHarnessFixture(t);
	const seeded = openProductSession({
		cwd: fx.hostOptions.cwd,
		agentDir: fx.hostOptions.agentDir,
		action: "new",
	});
	const seedTodos = [
		{ content: "pending seed item", status: "pending" as const },
		{ content: "active seed item", status: "in_progress" as const },
		{ content: "done seed item", status: "completed" as const },
	];
	seeded.manager.appendMessage({
		role: "toolResult",
		toolCallId: "todo-seed-1",
		toolName: "todo_write",
		content: [{ type: "text", text: "seed todos stored" }],
		details: {
			todos: seedTodos,
			counts: { pending: 1, inProgress: 1, completed: 1 },
			revision: 1,
		},
		isError: false,
		timestamp: Date.now(),
	});
	const sessionId = seeded.sessionId;
	const seed = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	seed.terminal.output = "";
	await seed.controller.submit("/goal Resume summary goal");
	await seed.terminal.expect("Goal created");
	const pending = seed.controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [{ id: "q1", question: "Summary pending question", options: [{ label: "Alpha" }] }],
		},
		{ timeoutMs: 20_000 },
	);
	await seed.terminal.expect("Summary pending question");
	seed.terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const missingPath = join(fx.root, `summary-missing-${process.pid}.png`);
	const draftText = `summary draft ${missingPath}`;
	seed.controller.host.setSessionDraft?.(draftText);
	await waitUntil("summary draft typed", () => seed.controller.host.getMainDraft?.() === draftText);
	seed.controller.host.flushSessionDrafts?.();
	await seed.controller.stop();

	const summaryTerminal = new FakeTerminal();
	Object.assign(summaryTerminal, { rows: 140, columns: 220 });
	const resumed = await fauxController(fx, t, { sessionAction: "resume", sessionId, terminal: summaryTerminal });
	const summaryFrame = await resumed.terminal.expect("Resumed session");
	assert.match(summaryFrame, /Session: /);
	assert.match(summaryFrame, /Model: faux\/faux-1 · thinking: off/);
	assert.match(summaryFrame, /Todo: 1 pending, 1 in progress, 1 completed/);
	assert.match(summaryFrame, /Goal "Resume summary goal"/);
	assert.match(summaryFrame, /active but disarmed after reopening\/switching/);
	assert.match(summaryFrame, /Pending questions \(待答\): 1/);
	assert.match(summaryFrame, /待答: 1 pending\/deferred question\(s\) await your confirmation/);
	assert.match(summaryFrame, /Draft: unsent draft present/);
	assert.match(summaryFrame, /Missing attachments: 1/);
	assert.match(summaryFrame, /1 draft attachment\(s\) are missing/);
	assert.match(summaryFrame, /not opened automatically/);
});

test("A06 external session-file changes are detected and never overwritten (resume after stop, valid line)", async (t) => {
	const fx = makeHarnessFixture(t);
	const firstRun = await fauxController(fx, t);
	const sessionId = firstRun.controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	await firstRun.controller.submit("initial prompt before external change");
	await firstRun.controller.whenIdle();
	await firstRun.controller.stop();
	const externalMessage = "EXTERNAL_VALID_LINE_MARKER";
	const existingLines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter((line) => line.length > 0);
	const last = JSON.parse(existingLines.at(-1)!) as { id?: string };
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id: "external-valid-1",
			parentId: last.id ?? null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: externalMessage, timestamp: Date.now() },
		})}\n`,
	);
	const externalSnapshot = readFileSync(sessionFile, "utf8");
	assert.ok(externalSnapshot.includes(externalMessage));

	const contextPath = join(fx.hostOptions.agentDir, "physgo", "session-context", `${sessionId}.json`);
	const contextBefore = readFileSync(contextPath);
	const contextMtime = statSync(contextPath).mtimeMs;
	const uiPath = join(fx.hostOptions.agentDir, "physgo", "session-ui", `${sessionId}.json`);
	const uiExisted = existsSync(uiPath);
	const uiBefore = uiExisted ? readFileSync(uiPath) : undefined;
	const uiMtime = uiExisted ? statSync(uiPath).mtimeMs : undefined;
	const resumed = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	const warnFrame = await resumed.terminal.expect("SESSION_CHANGED");
	assert.match(warnFrame, /read-only mode/);
	assert.match(warnFrame, new RegExp(`/fork ${sessionId}`));
	assert.equal(
		branchUserTexts(resumed.controller).some((text) => text.includes(externalMessage)),
		true,
		"external appended content must be visible in the loaded branch",
	);
	assert.deepEqual(
		readFileSync(contextPath),
		contextBefore,
		"external read-only must not rewrite session-context sidecar",
	);
	assert.equal(statSync(contextPath).mtimeMs, contextMtime);
	if (uiExisted) {
		assert.deepEqual(readFileSync(uiPath), uiBefore, "external read-only must not rewrite session-ui sidecar");
		assert.equal(statSync(uiPath).mtimeMs, uiMtime);
	} else {
		assert.equal(existsSync(uiPath), false, "external read-only must not create a session-ui sidecar");
	}
	resumed.terminal.output = "";
	await resumed.controller.submit("new prompt after external change");
	await waitUntil("refuse overwrite line", () => resumed.terminal.output.includes("refusing to overwrite"));
	assert.match(resumed.terminal.output, /SESSION_CHANGED/);
	assert.match(resumed.terminal.output, /\/fork /);
	assert.equal(readFileSync(sessionFile, "utf8"), externalSnapshot);
	assert.equal(readFileSync(sessionFile, "utf8").includes("new prompt after external change"), false);
	assert.equal(
		branchUserTexts(resumed.controller).some((text) => text.includes("new prompt after external change")),
		false,
	);
	resumed.terminal.output = "";
	await resumed.controller.submit('/goal create "external goal must not write"');
	await waitUntil("refuse goal write on external change", () =>
		resumed.terminal.output.includes("refusing to overwrite"),
	);
	assert.equal(readFileSync(sessionFile, "utf8"), externalSnapshot);
	assert.equal(resumed.terminal.output.includes("Goal created"), false);
	await resumed.controller.stop();
	assert.deepEqual(readFileSync(contextPath), contextBefore, "external read-only stop must not rewrite sidecar");
	const switched = await fauxController(fx, t);
	const switchedSession = switched.controller.runtime.session.id;
	assert.notEqual(switchedSession, sessionId);
	switched.terminal.output = "";
	await switched.controller.submit(`/resume ${sessionId}`);
	await waitUntil("switch to external-changed session warns", () =>
		switched.terminal.output.includes("SESSION_CHANGED"),
	);
	assert.equal(
		branchUserTexts(switched.controller).some((text) => text.includes(externalMessage)),
		true,
	);
	assert.deepEqual(readFileSync(contextPath), contextBefore, "external read-only switch must not rewrite sidecar");
	assert.deepEqual(readFileSync(sessionFile, "utf8"), externalSnapshot);
});

test("A06 external session-file changes while running (invalid line) block new prompts and preserve the file", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionId = controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	await controller.submit("initial running prompt");
	await controller.whenIdle();
	const invalidLine = "{not-valid-json EXTERNAL_INVALID_LINE\n";
	appendFileSync(sessionFile, invalidLine);
	const snapshot = readFileSync(sessionFile, "utf8");
	assert.ok(snapshot.includes("EXTERNAL_INVALID_LINE"));
	terminal.output = "";
	await controller.submit("second prompt must be refused");
	await waitUntil(
		"SESSION_CHANGED refusal while running",
		() => terminal.output.includes("SESSION_CHANGED") && terminal.output.includes("refusing to overwrite"),
	);
	assert.match(terminal.output, /SESSION_CHANGED/);
	assert.match(terminal.output, /\/fork /);
	assert.equal(readFileSync(sessionFile, "utf8"), snapshot);
	assert.equal(
		branchUserTexts(controller).some((text) => text.includes("second prompt must be refused")),
		false,
	);
	await controller.stop();
	assert.equal(readFileSync(sessionFile, "utf8"), snapshot);
});

test("A06 idle external append is detected before /goal writes", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionId = controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	const existingLines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter((line) => line.length > 0);
	const last = JSON.parse(existingLines.at(-1)!) as { id?: string };
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id: "external-idle-1",
			parentId: last.id ?? null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "EXTERNAL_WHILE_IDLE", timestamp: Date.now() },
		})}\n`,
	);
	const snapshot = readFileSync(sessionFile, "utf8");
	terminal.output = "";
	await controller.submit('/goal create "idle external goal"');
	await waitUntil("idle external change detected before /goal", () =>
		terminal.output.includes("refusing to overwrite"),
	);
	assert.match(terminal.output, /SESSION_CHANGED/);
	assert.equal(terminal.output.includes("Goal created"), false);
	assert.equal(readFileSync(sessionFile, "utf8"), snapshot);
});

test("A06 external changes appended during an in-flight prompt are detected and block later writes", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionId = controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	const gate = Promise.withResolvers<void>();
	const originalPrompt = controller.runtime.session.prompt.bind(controller.runtime.session);
	let first = true;
	(controller.runtime.session as unknown as { prompt: typeof originalPrompt }).prompt = async (text, options) => {
		if (first) {
			first = false;
			await gate.promise;
			return;
		}
		return originalPrompt(text, options);
	};
	const inFlight = controller.submit("in-flight prompt");
	await delay(30);
	const lastId = (controller.runtime.session.getBranch().at(-1) as { id?: string } | undefined)?.id ?? null;
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id: "external-during-prompt",
			parentId: lastId,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "EXTERNAL_WHILE_PROMPT", timestamp: Date.now() },
		})}\n`,
	);
	const snapshot = readFileSync(sessionFile, "utf8");
	gate.resolve();
	await inFlight;
	terminal.output = "";
	await controller.submit("later prompt after external change");
	await waitUntil(
		"SESSION_CHANGED after in-flight external change",
		() => terminal.output.includes("SESSION_CHANGED") && terminal.output.includes("refusing to overwrite"),
	);
	assert.equal(readFileSync(sessionFile, "utf8"), snapshot);
	assert.equal(readFileSync(sessionFile, "utf8").includes("later prompt after external change"), false);
});

test("A06 read-only resume and fork preserve a session file whose final line has no newline", async (t) => {
	const fx = makeHarnessFixture(t);
	const first = await fauxController(fx, t);
	const sessionId = first.controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	await first.controller.submit("seed message");
	await first.controller.whenIdle();
	await first.controller.stop();
	appendFileSync(sessionFile, '{"type":"message","partial":true');
	const snapshot = readFileSync(sessionFile);
	const resumed = await fauxController(fx, t, { sessionAction: "resume", sessionId });
	await resumed.terminal.expect("SESSION_CHANGED");
	assert.deepEqual(
		readFileSync(sessionFile),
		snapshot,
		"resume must not append a newline to the partially written file",
	);
	assert.equal(readFileSync(sessionFile, "utf8").endsWith('{"type":"message","partial":true'), true);

	const forked = await fauxController(fx, t, { sessionAction: "fork", parentSessionId: sessionId });
	await delay(150);
	assert.notEqual(forked.controller.runtime.session.id, sessionId);
	assert.deepEqual(readFileSync(sessionFile), snapshot, "fork must not modify the parent session file");
});

test("A06 content mismatch without a fingerprint is detected before startup writes", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const seeded = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	seeded.manager.appendMessage({ role: "user", content: "legacy prompt", timestamp: 1 });
	seeded.manager.appendMessage({ ...fauxAssistantMessage("legacy reply"), timestamp: 2 });
	seeded.manager.appendModelChange("missing", "gone");
	const sessionFile = seeded.sessionFile;
	appendFileSync(sessionFile, "{not-valid-json LEGACY_EXTERNAL_BAD_LINE\n");
	const snapshot = readFileSync(sessionFile);
	const contextPath = join(fx.hostOptions.agentDir, "physgo", "session-context", `${seeded.sessionId}.json`);
	const uiPath = join(fx.hostOptions.agentDir, "physgo", "session-ui", `${seeded.sessionId}.json`);
	const resumed = await productController(fx, t, { sessionAction: "resume", sessionId: seeded.sessionId });
	const warnFrame = await resumed.terminal.expect("SESSION_CHANGED");
	assert.match(warnFrame, /read-only/);
	assert.deepEqual(readFileSync(sessionFile), snapshot, "mismatch must be detected before metadata writes");
	assert.equal(existsSync(contextPath), false, "external read-only startup must not create context sidecar");
	assert.equal(existsSync(uiPath), false, "external read-only startup must not create UI sidecar");
	await resumed.controller.stop();
	assert.deepEqual(readFileSync(sessionFile), snapshot);
	assert.equal(existsSync(contextPath), false);

	const switched = await fauxController(fx, t);
	switched.terminal.output = "";
	await switched.controller.submit(`/resume ${seeded.sessionId}`);
	await waitUntil("switch to legacy mismatch warns", () => switched.terminal.output.includes("SESSION_CHANGED"));
	assert.deepEqual(readFileSync(sessionFile), snapshot);
	assert.equal(existsSync(contextPath), false);
});

test("A06 writable resume of a session without trailing newline separates appended entries", async (t) => {
	const fx = makeHarnessFixture(t);
	const row = openProductSession(fx.hostOptions);
	row.manager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
	row.manager.appendMessage({ ...fauxAssistantMessage("old reply"), timestamp: 2 });
	const original = readFileSync(row.sessionFile);
	assert.equal(original.at(-1), 0x0a);
	const withoutNewline = original.subarray(0, original.length - 1);
	writeFileSync(row.sessionFile, withoutNewline);
	const { controller } = await fauxController(fx, t, { sessionAction: "resume", sessionId: row.sessionId });
	await controller.submit("new prompt after missing newline");
	await controller.whenIdle();
	await controller.stop();
	const after = readFileSync(row.sessionFile);
	assert.ok(after.subarray(0, withoutNewline.length).equals(withoutNewline), "old bytes must be preserved");
	assert.equal(after[withoutNewline.length], 0x0a, "separator newline must precede appended entries");
	const lines = after
		.toString("utf8")
		.split("\n")
		.filter((line) => line.length > 0);
	assert.ok(lines.length >= 5);
	for (const line of lines) JSON.parse(line);
});

test("A06 renaming a session locked in another terminal is rejected without writing", async (t) => {
	const fx = makeHarnessFixture(t);
	const { controller, terminal } = await fauxController(fx, t);
	const sessionId = controller.runtime.session.id;
	const sessionFile = sessionFileFor(fx.hostOptions.agentDir, sessionId);
	await controller.submit("seed prompt");
	await controller.whenIdle();
	const other = openProductSession(fx.hostOptions);
	const before = readFileSync(sessionFile);
	assert.throws(
		() => renameWorkspaceSession(other.manager, sessionFile, sessionId, "Blocked rename"),
		/SESSION_LOCKED/,
	);
	assert.deepEqual(readFileSync(sessionFile), before);
	await controller.submit("still writable after rejected rename");
	await controller.whenIdle();
	terminal.output = "";
	assert.equal(
		branchUserTexts(controller).some((text) => text.includes("still writable after rejected rename")),
		true,
	);
	assert.doesNotMatch(terminal.output, /SESSION_CHANGED/);
});

test("A06 draft attachment content changes are reported on resume instead of silently replaced", async (t) => {
	const fx = makeHarnessFixture(t);
	const image = join(fx.root, `draft-image-${process.pid}.png`);
	writeFileSync(image, "original-image-bytes");
	const first = await fauxController(fx, t);
	const sessionId = first.controller.runtime.session.id;
	const draftText = `see ${image}`;
	typeKeys(first.terminal, draftText);
	await waitUntil("attachment draft typed", () => first.controller.host.getMainDraft?.() === draftText);
	first.controller.host.flushSessionDrafts?.();
	await first.controller.submit("/new");
	writeFileSync(image, "replacement-image-bytes");
	first.terminal.output = "";
	await first.controller.submit(`/resume ${sessionId}`);
	await waitUntil("changed attachment warning", () =>
		first.terminal.output.includes("Changed attachments: 1 draft attachment(s) changed since saved"),
	);
	assert.equal(first.controller.host.getMainDraft?.(), draftText);
});

test("A06 session_search finds same-workspace history without switching sessions or writing files", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const sessionMarker = "CROSS_SESSION_UNIQUE_MARKER_7f3a";
	const otherWorkspaceMarker = "OTHER_WORKSPACE_ONLY_MARKER_7f3a";
	const otherWorkspace = join(fx.root, "other-workspace");
	mkdirSync(otherWorkspace, { recursive: true });
	const older = openProductSession({
		cwd: fx.hostOptions.cwd,
		agentDir: fx.hostOptions.agentDir,
		action: "new",
	});
	older.manager.appendMessage({ role: "user", content: `old conversation ${sessionMarker}`, timestamp: Date.now() });
	older.manager.appendMessage({ ...fauxAssistantMessage("old answer"), timestamp: Date.now() });
	const foreign = openProductSession({
		cwd: otherWorkspace,
		agentDir: fx.hostOptions.agentDir,
		action: "new",
	});
	foreign.manager.appendMessage({
		role: "user",
		content: `${otherWorkspaceMarker} ${sessionMarker}`,
		timestamp: Date.now(),
	});
	foreign.manager.appendMessage({ ...fauxAssistantMessage("other answer"), timestamp: Date.now() });

	const { controller, terminal } = await productController(fx, t);
	assert.ok(controller.runtime.activeToolNames.includes("session_search"));
	const currentSessionId = controller.runtime.session.id;
	const sessionsDir = join(fx.hostOptions.agentDir, "sessions");
	const snapshotSessions = () =>
		new Map(
			readdirSync(sessionsDir)
				.sort()
				.map((name) => [name, readFileSync(join(sessionsDir, name), "utf8")] as const),
		);
	const before = snapshotSessions();
	const beforeBranch = branchJson(controller);
	terminal.output = "";
	const result = await controller.runtime.executeTool("session_search", {
		op: "search",
		query: sessionMarker,
	});
	assert.notEqual(result.isError, true, resultText(result));
	const envelope = JSON.parse(resultText(result)) as {
		ok?: boolean;
		untrusted?: boolean;
		authorization?: string;
		hits?: Array<{ sessionId?: string; snippet?: string }>;
	};
	assert.equal(envelope.ok, true, resultText(result));
	assert.equal(envelope.untrusted, true);
	assert.equal(envelope.authorization, "none");
	assert.ok(Array.isArray(envelope.hits) && envelope.hits.length > 0);
	assert.ok(
		envelope.hits.some((hit) => hit.sessionId === older.sessionId && (hit.snippet ?? "").includes(sessionMarker)),
	);
	assert.equal(
		envelope.hits.some((hit) => hit.sessionId === foreign.sessionId),
		false,
	);
	assert.equal(
		envelope.hits.some((hit) => (hit.snippet ?? "").includes(otherWorkspaceMarker)),
		false,
	);
	const across = await controller.runtime.executeTool("session_search", {
		op: "search",
		query: otherWorkspaceMarker,
		scope: "all",
	});
	assert.notEqual(across.isError, true, resultText(across));
	const globalHits = JSON.parse(resultText(across)).hits;
	assert.equal(globalHits.length, 1);
	assert.equal(globalHits[0].sessionId, foreign.sessionId);
	assert.equal(globalHits[0].workspace, "other-workspace");
	assert.equal(controller.runtime.session.id, currentSessionId);
	assert.equal(branchJson(controller), beforeBranch);
	assert.deepEqual(snapshotSessions(), before);
});

test("A06 renaming a non-current session refreshes its fingerprint so a later resume is not treated as external", async (t) => {
	const fx = makeHarnessFixture(t);
	const target = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	target.manager.appendMessage({ role: "user", content: "rename target prompt", timestamp: 1 });
	target.manager.appendMessage({ ...fauxAssistantMessage("rename target reply"), timestamp: 2 });
	// First open the target once so its fingerprint sidecar is recorded.
	const first = await fauxController(fx, t, { sessionAction: "resume", sessionId: target.sessionId });
	await first.terminal.expect("Resumed session");
	await first.controller.stop();

	const current = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	current.manager.appendMessage({ role: "user", content: "current prompt", timestamp: 3 });
	current.manager.appendMessage({ ...fauxAssistantMessage("current reply"), timestamp: 4 });
	const terminal = new FakeTerminal();
	const controller = await createController(
		{
			...fx.hostOptions,
			terminal,
			fauxReply: REPLY,
			tools: [...FAUX_TOOLS],
			sessionAction: "resume",
			sessionId: current.sessionId,
			hostOverrides: acceptanceOverrides(),
		},
		(viewOptions, cycleModel) => {
			const view = createInteractiveView(viewOptions, cycleModel);
			view.selectResumeSession = async () => {
				renameWorkspaceSession(target.manager, target.sessionFile, target.sessionId, "Renamed target");
				viewOptions.onSessionFileWritten?.(target.sessionId, target.sessionFile);
				return undefined;
			};
			return view;
		},
	);
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("Resumed session");
	await controller.submit("/resume");
	terminal.output = "";
	await controller.submit(`/resume ${target.sessionId}`);
	const resumedFrame = await terminal.expect("Resumed session");
	assert.doesNotMatch(resumedFrame, /SESSION_CHANGED/);
	assert.equal(controller.runtime.session.id, target.sessionId);
	assert.match(readFileSync(target.sessionFile, "utf8"), /Renamed target/);
});

test("A05 two concurrent sessions keep question queues and same-content questions isolated", async (t) => {
	const fx = makeHarnessFixture(t);
	const a = await fauxController(fx, t);
	const b = await fauxController(fx, t);
	const sessionA = a.controller.runtime.session.id;
	const sessionB = b.controller.runtime.session.id;
	assert.notEqual(sessionA, sessionB);
	const ask = (instance: typeof a) =>
		instance.controller.runtime.executeTool(
			QUESTION_TOOL,
			{
				questions: [
					{
						id: "q1",
						question: "Cross-session same question",
						options: [{ label: "Alpha" }, { label: "Beta" }],
					},
				],
			},
			{ timeoutMs: 20_000 },
		);
	const pendingA = ask(a);
	await a.terminal.expect("Cross-session same question");
	const pendingB = ask(b);
	await b.terminal.expect("Cross-session same question");
	let settledB = false;
	void pendingB.then(() => {
		settledB = true;
	});
	await delay(30);
	a.terminal.key("\r");
	const resultA = await pendingA;
	assert.notEqual(resultA.isError, true, resultText(resultA));
	assert.deepEqual(JSON.parse(resultText(resultA)), {
		answers: [{ id: "q1", selected: ["Alpha"] }],
	});
	await delay(30);
	assert.equal(settledB, false, "answering session A must not settle session B's identical question");
	b.terminal.key("\x1b[B");
	b.terminal.key("\r");
	const resultB = await pendingB;
	assert.notEqual(resultB.isError, true, resultText(resultB));
	assert.deepEqual(JSON.parse(resultText(resultB)), {
		answers: [{ id: "q1", selected: ["Beta"] }],
	});
	const recordsA = reconstructAskUserRecords(a.controller.runtime.session.getBranch() as never).filter(
		(record) => record.questions[0]?.question === "Cross-session same question",
	);
	const recordsB = reconstructAskUserRecords(b.controller.runtime.session.getBranch() as never).filter(
		(record) => record.questions[0]?.question === "Cross-session same question",
	);
	assert.ok(recordsA.length > 0 && recordsA.every((record) => record.sessionId === sessionA));
	assert.ok(recordsB.length > 0 && recordsB.every((record) => record.sessionId === sessionB));
	assert.equal(
		recordsA.some((record) => record.sessionId === sessionB),
		false,
	);
	assert.equal(
		recordsB.some((record) => record.sessionId === sessionA),
		false,
	);
});

test("A05 /goal clear while a restored deferred question dialog is open prevents late answer delivery", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const first = await productController(fx, t);
	const sessionId = first.controller.runtime.session.id;
	await first.controller.submit("/goal Revoke restored question goal");
	await first.terminal.expect("Goal created");
	const pending = first.controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{ id: "q1", question: "Revoke restored question", options: [{ label: "Alpha" }, { label: "Beta" }] },
			],
		},
		{ timeoutMs: 20_000 },
	);
	await first.terminal.expect("Revoke restored question");
	await delay(30);
	first.terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	const deferredRecord = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId)).find(
		(record) => record.questions[0]?.question === "Revoke restored question",
	)!;
	assert.equal(deferredRecord.status, "deferred");
	await first.controller.stop();

	const restored = await productController(fx, t, { sessionAction: "resume", sessionId });
	await restored.terminal.expect("Resumed session");
	await restored.terminal.expect("Revoke restored question");
	await delay(30);
	restored.terminal.output = "";
	await restored.controller.submit("/goal clear");
	await waitUntil("goal clear while restored question is open", () =>
		restored.terminal.output.includes("Goal cleared"),
	);
	const revokedBeforeAnswer = branchRecords(restored.controller).find(
		(record) => record.recordId === deferredRecord.recordId,
	);
	assert.equal(revokedBeforeAnswer?.status, "revoked", "goal clear must revoke the restored deferred record");
	await delay(20);
	restored.terminal.key("\r");
	await delay(150);
	const latest = recordsFromSessionFile(sessionFileFor(fx.hostOptions.agentDir, sessionId)).find(
		(record) => record.recordId === deferredRecord.recordId,
	);
	assert.equal(latest?.status, "revoked");
	assert.equal(
		branchUserTexts(restored.controller).some((text) => text.includes("Answers to previously deferred question")),
		false,
		"a revoked question must not deliver a late answer into the session",
	);
	assert.equal(
		branchUserTexts(restored.controller).some((text) => text.includes("Revoke restored question")),
		false,
	);
});

test("A05 active question dialog is cancelled when Goal changes and cannot deliver the old answer", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const { controller, terminal } = await productController(fx, t);
	await controller.submit("/goal Active question goal");
	await terminal.expect("Goal created");
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [{ id: "q1", question: "Active goal question", options: [{ label: "Alpha" }, { label: "Beta" }] }],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Active goal question");
	await delay(30);
	const clearPromise = controller.submit("/goal clear");
	await terminal.expect("Goal cleared");
	const result = await pending;
	await clearPromise;
	assert.equal(result.isError, true, resultText(result));
	assert.match(resultText(result), /ASK_|cancelled|revoked/i);
	await delay(80);
	const record = branchRecords(controller).find((item) => item.questions[0]?.question === "Active goal question");
	assert.equal(record?.status, "revoked");
	assert.equal(
		branchUserTexts(controller).some((text) => text.includes("Answers to previously deferred question")),
		false,
	);
	assert.equal(
		branchUserTexts(controller).some((text) => text === "Alpha" || text === "Beta"),
		false,
	);
	assert.equal(terminal.output.includes("Active goal question"), false);
});

test("A06 /clone and /import do not inherit drafts or pending questions", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const seeded = openProductSession({
		cwd: fx.hostOptions.cwd,
		agentDir: fx.hostOptions.agentDir,
		action: "new",
	});
	seeded.manager.appendMessage({ role: "user", content: "Clone seed prompt", timestamp: Date.now() });
	seeded.manager.appendMessage({ ...fauxAssistantMessage("Clone seed reply"), timestamp: Date.now() });
	const sessionA = seeded.sessionId;
	seeded.manager.appendCustomEntry("physgo-session-grants", {
		version: 1,
		sessionId: sessionA,
		grants: [
			{
				id: "seed-grant",
				createdAt: Date.now(),
				targets: [{ path: join(fx.root, "clone-grant.txt"), kind: "file" }],
			},
		],
	});
	const { controller, terminal } = await productController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	assert.equal(controller.runtime.listSessionGrants().length, 1);
	const draftText = "clone-import draft";
	typeKeys(terminal, draftText);
	await waitUntil("draft typed", () => controller.host.getMainDraft?.() === draftText);
	controller.host.flushSessionDrafts?.();
	const pending = controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{ id: "q1", question: "Clone pending question", options: [{ label: "Alpha" }, { label: "Beta" }] },
			],
		},
		{ timeoutMs: 20_000 },
	);
	await terminal.expect("Clone pending question");
	await delay(30);
	terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);
	assert.equal(controller.host.hasPendingQuestions?.(), true);

	terminal.output = "";
	await controller.submit("/clone");
	await terminal.expect("Cloned session");
	const sessionClone = controller.runtime.session.id;
	assert.notEqual(sessionClone, sessionA);
	assert.equal(controller.host.getMainDraft?.(), "");
	assert.equal(controller.host.hasPendingQuestions?.(), false);
	assert.equal(controller.runtime.listSessionGrants().length, 0);
	const cloneBranchRecords = reconstructAskUserRecords(controller.runtime.session.getBranch() as never);
	assert.equal(
		cloneBranchRecords.some(
			(record) => record.sessionId === sessionClone && (record.status === "pending" || record.status === "deferred"),
		),
		false,
	);

	terminal.output = "";
	await controller.submit("/export notes.jsonl");
	await terminal.expect("Exported to");
	terminal.output = "";
	const importPromise = controller.submit("/import notes.jsonl");
	await terminal.expect("Import conversation");
	await delay(30);
	terminal.key("\x1b[B");
	terminal.key("\r");
	await importPromise;
	await terminal.expect("Imported session");
	const sessionImported = controller.runtime.session.id;
	assert.notEqual(sessionImported, sessionClone);
	assert.notEqual(sessionImported, sessionA);
	assert.equal(controller.host.getMainDraft?.(), "");
	assert.equal(controller.host.hasPendingQuestions?.(), false);
	assert.equal(controller.runtime.listSessionGrants().length, 0);

	await controller.submit(`/resume ${sessionA}`);
	await waitUntil("original draft restored after clone/import", () => controller.host.getMainDraft?.() === draftText);
	assert.equal(controller.host.hasPendingQuestions?.(), true);
	assert.equal(controller.runtime.listSessionGrants().length, 1);
});

test("A06 session_search returns original judgment and later correction from two sessions and reports a missing source", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const original = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	original.manager.appendMessage({
		role: "user",
		content: "最早判断：双峰证据支持一级相变，先按双峰拟合。",
		timestamp: 1_700_000_001_000,
	});
	original.manager.appendMessage({
		...fauxAssistantMessage("先记录双峰证据作为依据。"),
		timestamp: 1_700_000_002_000,
	});
	const correction = openProductSession({ cwd: fx.hostOptions.cwd, agentDir: fx.hostOptions.agentDir, action: "new" });
	correction.manager.appendMessage({
		role: "user",
		content: "更正：双峰证据来自杂质，撤回一级相变结论。",
		timestamp: 1_700_000_003_000,
	});
	correction.manager.appendMessage({
		...fauxAssistantMessage("已撤回双峰证据对应的判断。"),
		timestamp: 1_700_000_004_000,
	});
	const { controller } = await productController(fx, t);
	const search = await controller.runtime.executeTool("session_search", { op: "search", query: "双峰" });
	const envelope = JSON.parse(resultText(search)) as {
		ok?: boolean;
		count?: number;
		hits?: Array<{ sessionId?: string; entryId?: string; snippet?: string }>;
		coverage?: { complete?: boolean };
	};
	assert.equal(envelope.ok, true, resultText(search));
	assert.ok((envelope.count ?? 0) >= 2, resultText(search));
	const hitOriginal = envelope.hits?.find((hit) => hit.sessionId === original.sessionId);
	const hitCorrection = envelope.hits?.find((hit) => hit.sessionId === correction.sessionId);
	assert.ok(hitOriginal?.entryId, "original judgment must be locatable by session and entry");
	assert.ok(hitCorrection?.entryId, "later correction must be locatable by session and entry");
	assert.match(hitOriginal?.snippet ?? "", /最早判断/);
	assert.match(hitCorrection?.snippet ?? "", /更正/);
	const readOriginal = await controller.runtime.executeTool("session_search", {
		op: "read",
		sessionId: original.sessionId,
		entryId: hitOriginal!.entryId!,
	});
	const readOriginalEnvelope = JSON.parse(resultText(readOriginal)) as { ok?: boolean; text?: string };
	assert.equal(readOriginalEnvelope.ok, true, resultText(readOriginal));
	assert.match(readOriginalEnvelope.text ?? "", /双峰证据支持一级相变/);

	// Missing source: after one original session file disappears, only the remaining
	// source is reported and reading the missing source fails closed without fabrication.
	rmSync(sessionFileFor(fx.hostOptions.agentDir, correction.sessionId));
	const afterRemoval = await controller.runtime.executeTool("session_search", { op: "search", query: "双峰" });
	const afterEnvelope = JSON.parse(resultText(afterRemoval)) as {
		ok?: boolean;
		hits?: Array<{ sessionId?: string }>;
	};
	assert.equal(afterEnvelope.ok, true, resultText(afterRemoval));
	assert.ok(afterEnvelope.hits?.some((hit) => hit.sessionId === original.sessionId));
	assert.equal(
		afterEnvelope.hits?.some((hit) => hit.sessionId === correction.sessionId),
		false,
	);
	const readMissing = await controller.runtime.executeTool("session_search", {
		op: "read",
		sessionId: correction.sessionId,
		entryId: hitCorrection!.entryId!,
	});
	const missingEnvelope = JSON.parse(resultText(readMissing)) as { ok?: boolean; error?: { code?: string } };
	assert.equal(missingEnvelope.ok, false);
	assert.ok(typeof missingEnvelope.error?.code === "string" && missingEnvelope.error.code.length > 0);
});

test("A05/A06 A→B→restart→A keeps grants, drafts and pending questions isolated and revocations durable", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-a05-a06-external-"));
	t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
	const outside = join(externalRoot, "outside.txt");
	writeFileSync(outside, "ORIGINAL");
	const first = await productController(fx, t);
	const sessionA = first.controller.runtime.session.id;

	const writePromise = first.controller.runtime.executeTool("write", { path: outside, content: "SESSION_GRANT" });
	const permissionFrame = stripVTControlCharacters(await first.terminal.expect("Allow for this session"));
	assert.match(permissionFrame, /Deny/);
	assert.match(permissionFrame, /Allow once/);
	assert.match(permissionFrame, /Allow for this session/);
	first.terminal.key("\x1b[B");
	first.terminal.key("\x1b[B");
	first.terminal.key("\r");
	const writeResult = await writePromise;
	assert.notEqual(writeResult.isError, true, resultText(writeResult));
	assert.equal(readFileSync(outside, "utf8"), "SESSION_GRANT");
	assert.equal(first.controller.runtime.listSessionGrants().length, 1);

	const draftText = "A session grant draft";
	typeKeys(first.terminal, draftText);
	await waitUntil("A draft typed", () => first.controller.host.getMainDraft?.() === draftText);
	first.controller.host.flushSessionDrafts?.();
	const pending = first.controller.runtime.executeTool(
		QUESTION_TOOL,
		{
			questions: [
				{ id: "q1", question: "A pending grant question", options: [{ label: "Alpha" }, { label: "Beta" }] },
			],
		},
		{ timeoutMs: 20_000 },
	);
	await first.terminal.expect("A pending grant question");
	await delay(30);
	first.terminal.key("\x0c");
	const deferred = await pending;
	assert.match(resultText(deferred), /ASK_DEFERRED/);

	await first.controller.submit("/new");
	const sessionB = first.controller.runtime.session.id;
	assert.notEqual(sessionB, sessionA);
	assert.equal(first.controller.host.getMainDraft?.(), "");
	assert.equal(first.controller.host.hasPendingQuestions?.(), false);
	assert.equal(first.controller.runtime.listSessionGrants().length, 0);
	first.terminal.output = "";
	const writeB = first.controller.runtime.executeTool("write", { path: outside, content: "FROM_B" });
	await first.terminal.expect("Allow for this session");
	first.terminal.key("\x1b");
	const resultB = await writeB;
	assert.equal(resultB.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "SESSION_GRANT");
	await first.controller.stop();

	const restarted = await productController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	await waitUntil("A draft restored after restart", () => restarted.controller.host.getMainDraft?.() === draftText);
	assert.equal(restarted.controller.runtime.listSessionGrants().length, 1);
	await restarted.terminal.expect("A pending grant question");
	// Defers the restored question without triggering a model turn; the pending record
	// remains available while we verify the restored grant and its later revocation.
	await delay(30);
	restarted.terminal.key("\x0c");
	await delay(80);
	const editResult = await restarted.controller.runtime.executeTool("edit", {
		path: outside,
		oldText: "SESSION_GRANT",
		newText: "SESSION_GRANT_EDIT",
	});
	assert.notEqual(editResult.isError, true, resultText(editResult));
	assert.equal(readFileSync(outside, "utf8"), "SESSION_GRANT_EDIT");
	restarted.terminal.output = "";
	const deletePromise = restarted.controller.runtime.executeTool("bash", { command: `rm ${outside}` });
	await restarted.terminal.expect("Allow for this session");
	restarted.terminal.key("\x1b");
	const deleteResult = await deletePromise;
	assert.equal(deleteResult.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "SESSION_GRANT_EDIT");
	await restarted.controller.submit("/permissions revoke 1");
	await restarted.terminal.expect("Revoked session grant");
	assert.equal(restarted.controller.runtime.listSessionGrants().length, 0);
	await restarted.controller.stop();

	const again = await productController(fx, t, { sessionAction: "resume", sessionId: sessionA });
	assert.equal(again.controller.runtime.listSessionGrants().length, 0);
	again.terminal.output = "";
	const afterRevoke = again.controller.runtime.executeTool("write", { path: outside, content: "AFTER_REVOKE" });
	await again.terminal.expect("Allow for this session");
	again.terminal.key("\x1b");
	const afterRevokeResult = await afterRevoke;
	assert.equal(afterRevokeResult.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "SESSION_GRANT_EDIT");
});

test("A10/A11/A12 read-only viewer writes no background receipt, goal pause state, or panel sidecar", async (t) => {
	const fx = makeHarnessFixture(t);
	await installProviders(fx.hostOptions.agentDir, ["first"]);
	const first = await fauxController(fx, t, { hostOverrides: { includeSubagents: true } });
	const sessionA = first.controller.runtime.session.id;
	const sessionFileA = sessionFileFor(fx.hostOptions.agentDir, sessionA);
	await first.controller.submit('/goal create "viewer suspend guard"');
	await first.terminal.expect("Goal created");
	const originalBytes = readFileSync(sessionFileA);

	const proc = readFileSync(`/proc/${process.pid}/stat`, "utf8");
	const close = proc.lastIndexOf(")");
	const startTime = proc
		.slice(close + 2)
		.trim()
		.split(/\s+/)[19]!;
	const jobsDir = join(fx.hostOptions.agentDir, "physgo", "background", "jobs");
	mkdirSync(jobsDir, { recursive: true });
	const resultPath = join(jobsDir, "job1.result.json");
	const recordPath = join(jobsDir, "job1.json");
	const recordText = JSON.stringify(
		{
			version: 1,
			id: "job1",
			command: "sleep 30",
			status: "running",
			startedAt: Date.now(),
			endedAt: null,
			exitCode: null,
			stopReason: null,
			ownerSessionId: sessionA,
			branchLeafId: null,
			cwd: fx.hostOptions.cwd,
			pid: process.pid,
			processStartTime: startTime,
			logPath: join(jobsDir, "job1.log"),
			resultPath,
			detached: true,
			lastOutputAt: Date.now(),
			reminders: 0,
			outputTail: "",
			reconciledAt: null,
		},
		null,
		2,
	);
	writeFileSync(recordPath, recordText);

	const viewerTerminal = new FakeTerminal();
	const { controller: viewer } = await productController(fx, t, {
		terminal: viewerTerminal,
		sessionAction: "resume",
		sessionId: sessionA,
		hostOverrides: { includeSubagents: true },
	});
	await viewerTerminal.expect("SESSION_LOCKED");
	const viewerManager = viewer.runtimeHost.features.find(
		(feature) => feature.id === "background" && "manager" in feature,
	) as { manager?: { get(id: string): { status: string } | undefined } } | undefined;
	assert.ok(viewerManager?.manager, "viewer background manager should exist");
	await delay(150);
	assert.equal(readFileSync(recordPath, "utf8"), recordText, "read-only startup must not rewrite job records");
	writeFileSync(resultPath, JSON.stringify({ exitCode: 0, status: "exited", endedAt: Date.now() }));
	await waitUntil(
		"viewer reconciles detached completion in memory",
		() => viewerManager.manager?.get("job1")?.status === "exited",
	);
	await delay(80);
	assert.deepEqual(readFileSync(sessionFileA), originalBytes, "read-only viewer must not write a background receipt");
	assert.equal(branchJson(viewer).includes("background-job"), false);
	assert.equal(readFileSync(recordPath, "utf8"), recordText, "read-only viewer must not rewrite job records");

	const panel = viewer.runtimeHost.agentsPanel;
	assert.ok(panel, "viewer subagents panel should exist");
	const startResult = await panel.start("worker", "must not start in read-only view");
	assert.equal(startResult.ok, false);
	assert.match(startResult.error, /SESSION_READ_ONLY/);
	assert.equal(existsSync(join(fx.hostOptions.agentDir, "panels")), false, "panel sidecars must not be written");
	await viewer.submit("/new");
	await waitUntil("read-only viewer switched to new session", () => viewer.runtime.session.id !== sessionA);
	await delay(80);
	assert.deepEqual(
		readFileSync(sessionFileA),
		originalBytes,
		"switching away from a read-only session must not persist a paused goal",
	);
});
