import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import type { Feature, LifecycleHook, LifecyclePhase } from "@physgo/contracts";
import { readTodos } from "@physgo/todo";
import { openSessionManagerForAction } from "../src/session-lifecycle.ts";
import { createNativeTuiController } from "./archive/controller.ts";

class FakeTuiTerminal implements Terminal {
	columns = 100;
	rows = 30;
	readonly writes: string[] = [];
	started = false;
	stopped = false;
	inputHandler?: (data: string) => void;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
		void onResize;
	}
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
	stop(): void {
		this.stopped = true;
		this.started = false;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {
		this.writes.push("\x1b[?25l");
	}
	showCursor(): void {
		this.writes.push("\x1b[?25h");
	}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	get output(): string {
		return this.writes.join("");
	}
}

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly sessionsDir: string;
}

function makeFixture(prefix: string): Fixture {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	return { root, cwd, agentDir, homeDir, tmpDir, sessionsDir: join(agentDir, "sessions") };
}

function baseOptions(fx: Fixture) {
	return {
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "faux reply",
	};
}

function fastHostOverrides(extra: Record<string, unknown> = {}) {
	return { includeSubagents: false, includeWebResearch: false, ...extra };
}

function listSessionFiles(fx: Fixture): string[] {
	if (!existsSync(fx.sessionsDir)) return [];
	return readdirSync(fx.sessionsDir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => join(fx.sessionsDir, name));
}

function readHeader(file: string): { id: string; cwd: string; parentSession?: string } {
	const line = readFileSync(file, "utf8")
		.split("\n")
		.find((value) => value.length > 0);
	assert.ok(line);
	const parsed = JSON.parse(line) as { type?: string; id?: string; cwd?: string; parentSession?: string };
	assert.equal(parsed.type, "session");
	assert.equal(typeof parsed.id, "string");
	assert.equal(typeof parsed.cwd, "string");
	return parsed as { id: string; cwd: string; parentSession?: string };
}

function fileForSession(fx: Fixture, sessionId: string): string {
	const matches = listSessionFiles(fx).filter((file) => readHeader(file).id === sessionId);
	assert.equal(matches.length, 1);
	return matches[0] as string;
}

function appendUserMessage(manager: ReturnType<typeof openSessionManagerForAction>["manager"], text: string): void {
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	});
}

function appendTodoResult(
	manager: ReturnType<typeof openSessionManagerForAction>["manager"],
	todos: readonly { content: string; status: "pending" | "in_progress" | "completed" }[],
): void {
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-seed-todo",
		toolName: "todo_write",
		content: [{ type: "text", text: "Updated todo list" }],
		details: { todos },
		isError: false,
		timestamp: Date.now(),
	});
}

function hookFeature(id: string, phase: LifecyclePhase, hook: LifecycleHook): Feature {
	return {
		id,
		register(context) {
			context.lifecycle?.register(phase, hook);
		},
	};
}

function transcript(controller: Awaited<ReturnType<typeof createNativeTuiController>>): string {
	return controller.render(120).join("\n");
}

test("native tui hot /new switches persisted session while preserving editor and transcript", async () => {
	const fx = makeFixture("tui-hot-new");
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "hot-new-initial",
		hostOverrides: fastHostOverrides(),
	});
	try {
		await controller.submit("before new");
		await controller.whenIdle();
		assert.equal(controller.runtime.session.id, "hot-new-initial");
		const oldBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		assert.ok(oldBranchIds.length > 0);
		const oldFile = fileForSession(fx, "hot-new-initial");
		const oldLines = readFileSync(oldFile, "utf8")
			.split("\n")
			.filter((line) => line.length > 0);
		assert.ok(oldLines.length > 1);
		const oldGeneration = controller.runtime.session.generation;

		controller.host.editor.setText("draft stays");
		await controller.submit("/new");
		const newId = controller.runtime.session.id;
		assert.notEqual(newId, "hot-new-initial");
		assert.notEqual(newId, "life-s1");
		assert.match(newId, /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
		assert.ok(controller.runtime.session.generation > oldGeneration);
		const newBranch = controller.runtime.session.getBranch();
		assert.equal(
			newBranch.some((entry) => entry.type === "message"),
			false,
		);
		assert.equal(
			newBranch.some((entry) => oldBranchIds.includes(entry.id)),
			false,
		);
		assert.equal(controller.host.editor.getText(), "draft stays");
		const rendered = transcript(controller);
		assert.equal(rendered.includes("you: before new"), false);
		assert.equal(rendered.includes("assistant: faux reply"), false);
		assert.ok(rendered.includes(`session: new ${newId}`));

		const newFile = fileForSession(fx, newId);
		assert.notEqual(newFile, oldFile);
		assert.equal(readHeader(newFile).id, newId);
		assert.deepEqual(
			readFileSync(oldFile, "utf8")
				.split("\n")
				.filter((line) => line.length > 0),
			oldLines,
		);
		assert.equal(listSessionFiles(fx).length, 2);

		await controller.submit("after new");
		await controller.whenIdle();
		assert.ok(readFileSync(newFile, "utf8").includes("after new"));
		assert.deepEqual(
			readFileSync(oldFile, "utf8")
				.split("\n")
				.filter((line) => line.length > 0),
			oldLines,
		);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot /new fails closed preserving current session and transcript on storage failure", async () => {
	const fx = makeFixture("tui-hot-new-fail");
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "new-fail-stay",
		hostOverrides: fastHostOverrides(),
	});
	const backupSessionsDir = join(fx.root, "sessions-backup");
	let sessionsMoved = false;
	try {
		await controller.submit("keep new transcript");
		await controller.whenIdle();
		const initialId = controller.runtime.session.id;
		const initialBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const initialGeneration = controller.runtime.session.generation;
		renameSync(fx.sessionsDir, backupSessionsDir);
		sessionsMoved = true;
		writeFileSync(fx.sessionsDir, "not a directory", "utf8");

		await controller.submit("/new");
		assert.equal(controller.runtime.session.id, initialId);
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		const rendered = transcript(controller);
		assert.ok(rendered.includes("is not a directory"));
		assert.ok(rendered.includes("you: keep new transcript"));
		assert.ok(rendered.includes("assistant: faux reply"));

		rmSync(fx.sessionsDir, { force: true });
		renameSync(backupSessionsDir, fx.sessionsDir);
		sessionsMoved = false;
		assert.equal(existsSync(fileForSession(fx, "new-fail-stay")), true);
	} finally {
		if (sessionsMoved) {
			rmSync(fx.sessionsDir, { force: true });
			if (existsSync(backupSessionsDir)) renameSync(backupSessionsDir, fx.sessionsDir);
		}
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot /resume runs session_resume hook before switching id and branch", async () => {
	const fx = makeFixture("tui-hot-resume");
	const seed = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "resume-target",
		hostOverrides: fastHostOverrides(),
	});
	let targetBranchIds: string[] = [];
	let targetFile = "";
	try {
		await seed.submit("target turn");
		await seed.whenIdle();
		targetBranchIds = seed.runtime.session.getBranch().map((entry) => entry.id);
		targetFile = fileForSession(fx, "resume-target");
		assert.ok(targetBranchIds.length > 0);
	} finally {
		await seed.stop();
	}

	const order: string[] = [];
	let hookSessionId = "";
	let hookBranchLength = -1;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "resume-current",
		hostOverrides: fastHostOverrides({
			features: [
				hookFeature("resume-hook", "session_resume", (context) => {
					order.push("resume_hook");
					hookSessionId = context.session.id;
					hookBranchLength = context.session.getBranch().length;
				}),
			],
		}),
	});
	try {
		await controller.submit("current turn");
		await controller.whenIdle();
		const oldBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const oldFile = fileForSession(fx, "resume-current");
		const oldGeneration = controller.runtime.session.generation;

		await controller.submit("/resume resume-target");
		assert.deepEqual(order, ["resume_hook"]);
		assert.equal(hookSessionId, "resume-current");
		assert.equal(hookBranchLength, oldBranchIds.length);
		assert.equal(controller.runtime.session.id, "resume-target");
		assert.ok(controller.runtime.session.generation > oldGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			targetBranchIds,
		);
		const rendered = transcript(controller);
		assert.ok(rendered.includes("session: resumed resume-target"));
		assert.ok(rendered.includes("you: target turn"));
		assert.ok(rendered.includes("assistant: faux reply"));
		assert.equal(rendered.includes("you: current turn"), false);
		assert.equal(existsSync(oldFile), true);
		assert.equal(existsSync(targetFile), true);
		assert.equal(fx.cwd, join(fx.root, "cwd"));
		assert.deepEqual(readdirSync(fx.cwd), []);
		assert.deepEqual(readdirSync(fx.homeDir), []);
		assert.deepEqual(readdirSync(fx.tmpDir), []);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot /resume fails closed on missing/unknown ids and throwing hooks", async () => {
	const fx = makeFixture("tui-hot-resume-fail");
	const target = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "resume-existing",
	});
	appendUserMessage(target.manager, "existing");

	let hookCalls = 0;
	let throwHook = false;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "resume-stay",
		hostOverrides: fastHostOverrides({
			features: [
				hookFeature("resume-fail-hook", "session_resume", () => {
					hookCalls += 1;
					if (throwHook) throw new Error("resume hook boom");
				}),
			],
		}),
	});
	try {
		await controller.submit("keep transcript");
		await controller.whenIdle();
		const initialBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const initialGeneration = controller.runtime.session.generation;

		await controller.submit("/resume");
		assert.equal(hookCalls, 0);
		assert.equal(controller.runtime.session.id, "resume-stay");
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		assert.ok(transcript(controller).includes("resume requires a session id"));

		await controller.submit("/resume unknown-session");
		assert.equal(hookCalls, 1);
		assert.equal(controller.runtime.session.id, "resume-stay");
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		assert.ok(transcript(controller).includes("session not found"));

		throwHook = true;
		await controller.submit("/resume resume-existing");
		assert.equal(hookCalls, 2);
		assert.equal(controller.runtime.session.id, "resume-stay");
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		const rendered = transcript(controller);
		assert.ok(rendered.includes("resume hook boom"));
		assert.ok(rendered.includes("you: keep transcript"));
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot /fork switches to a real branch file for current and explicit parent ids", async () => {
	const fx = makeFixture("tui-hot-fork");
	const other = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "fork-other-parent",
	});
	appendUserMessage(other.manager, "other parent turn");
	const otherFile = fileForSession(fx, "fork-other-parent");
	const otherBranchIds = other.manager.getBranch().map((entry) => entry.id);

	const order: string[] = [];
	let hookSessionId = "";
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "fork-current",
		hostOverrides: fastHostOverrides({
			features: [
				hookFeature("fork-hook", "session_fork", (context) => {
					order.push("fork_hook");
					hookSessionId = context.session.id;
				}),
			],
		}),
	});
	try {
		await controller.submit("current turn");
		await controller.whenIdle();
		const currentBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const currentFile = fileForSession(fx, "fork-current");
		const currentLines = readFileSync(currentFile, "utf8")
			.split("\n")
			.filter((line) => line.length > 0);

		await controller.submit("/fork");
		const firstForkId = controller.runtime.session.id;
		assert.notEqual(firstForkId, "fork-current");
		assert.deepEqual(order, ["fork_hook"]);
		assert.equal(hookSessionId, "fork-current");
		const firstForkFile = fileForSession(fx, firstForkId);
		assert.equal(readHeader(firstForkFile).parentSession, currentFile);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			currentBranchIds,
		);
		assert.deepEqual(
			readFileSync(currentFile, "utf8")
				.split("\n")
				.filter((line) => line.length > 0),
			currentLines,
		);
		assert.ok(transcript(controller).includes(`session: forked ${firstForkId}`));
		assert.ok(transcript(controller).includes("you: current turn"));
		assert.ok(transcript(controller).includes("you: other parent turn") === false);

		const branchIdsBeforeExplicit = controller.runtime.session.getBranch().map((entry) => entry.id);
		await controller.submit("/fork fork-other-parent");
		const secondForkId = controller.runtime.session.id;
		assert.notEqual(secondForkId, firstForkId);
		assert.notEqual(secondForkId, "fork-other-parent");
		const secondForkFile = fileForSession(fx, secondForkId);
		assert.equal(readHeader(secondForkFile).parentSession, otherFile);
		const secondBranch = controller.runtime.session.getBranch();
		assert.deepEqual(
			secondBranch.slice(0, otherBranchIds.length).map((entry) => entry.id),
			otherBranchIds,
		);
		assert.equal(
			secondBranch.some((entry) => entry.id === branchIdsBeforeExplicit[0]),
			false,
		);
		assert.deepEqual(order, ["fork_hook", "fork_hook"]);
		assert.equal(hookSessionId, firstForkId);
		assert.ok(transcript(controller).includes(`session: forked ${secondForkId}`));
		assert.ok(transcript(controller).includes("you: other parent turn"));
		assert.ok(listSessionFiles(fx).every((file) => file.startsWith(`${fx.sessionsDir}/`)));
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot /fork fails closed on hook errors, unknown parent ids, and in-memory sessions", async () => {
	const fx = makeFixture("tui-hot-fork-fail");
	let throwHook = false;
	let hookCalls = 0;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "fork-stay",
		hostOverrides: fastHostOverrides({
			features: [
				hookFeature("fork-fail-hook", "session_fork", () => {
					hookCalls += 1;
					if (throwHook) throw new Error("fork hook boom");
				}),
			],
		}),
	});
	const memoryController = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		hostOverrides: fastHostOverrides(),
	});
	try {
		await controller.submit("keep fork transcript");
		await controller.whenIdle();
		const initialBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const initialGeneration = controller.runtime.session.generation;

		throwHook = true;
		await controller.submit("/fork");
		assert.equal(hookCalls, 1);
		assert.equal(controller.runtime.session.id, "fork-stay");
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		assert.ok(transcript(controller).includes("fork hook boom"));

		throwHook = false;
		await controller.submit("/fork missing-parent");
		assert.equal(hookCalls, 2);
		assert.equal(controller.runtime.session.id, "fork-stay");
		assert.equal(controller.runtime.session.generation, initialGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			initialBranchIds,
		);
		assert.ok(transcript(controller).includes("parent session not found"));

		const memoryInitialId = memoryController.runtime.session.id;
		await memoryController.submit("/fork");
		assert.equal(memoryController.runtime.session.id, memoryInitialId);
		assert.ok(transcript(memoryController).includes("fork requires a persistent session manager"));
		await memoryController.submit("/resume fork-stay");
		assert.equal(memoryController.runtime.session.id, memoryInitialId);
		assert.ok(transcript(memoryController).includes("resume requires a persistent session manager"));
		await memoryController.submit("/new");
		assert.notEqual(memoryController.runtime.session.id, memoryInitialId);
		assert.ok(transcript(memoryController).includes("session: new "));
		assert.deepEqual(
			listSessionFiles(fx)
				.map((file) => readHeader(file).id)
				.sort(),
			["fork-stay"],
		);
		assert.deepEqual(readdirSync(fx.homeDir), []);
		assert.deepEqual(readdirSync(fx.tmpDir), []);
	} finally {
		await controller.stop();
		await memoryController.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("native tui hot session commands reject concurrent switches and stop during hooks fail closed", async () => {
	const fx = makeFixture("tui-hot-concurrent");
	openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "concurrent-target",
	});
	let releaseHook: (() => void) | undefined;
	let markHookStarted: (() => void) | undefined;
	let hookCalls = 0;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "concurrent-current",
		hostOverrides: fastHostOverrides({
			features: [
				hookFeature("concurrent-hook", "session_resume", async () => {
					hookCalls += 1;
					markHookStarted?.();
					await new Promise<void>((resolve) => {
						releaseHook = resolve;
					});
				}),
			],
		}),
	});
	try {
		const oldBranchIds = controller.runtime.session.getBranch().map((entry) => entry.id);
		const hookStarted = new Promise<void>((resolve) => {
			markHookStarted = resolve;
		});
		const pendingResume = controller.submit("/resume concurrent-target");
		await hookStarted;
		assert.equal(hookCalls, 1);
		assert.equal(controller.runtime.session.id, "concurrent-current");

		await controller.submit("/fork");
		assert.ok(transcript(controller).includes("[session:BUSY]"));
		assert.equal(controller.runtime.session.id, "concurrent-current");

		await controller.stop();
		releaseHook?.();
		await pendingResume;
		await controller.waitForExit();
		assert.equal(controller.runtime.session.id, "concurrent-current");
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			oldBranchIds,
		);
		const before = transcript(controller);
		await controller.submit("/new");
		assert.equal(controller.runtime.session.id, "concurrent-current");
		assert.equal(transcript(controller), before);
	} finally {
		releaseHook?.();
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: A -> new B -> fork C -> resume A rebuilds session instances, history, goal, todos and stale refs", async () => {
	const fx = makeFixture("tui-h2c-matrix");
	const seedA = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "h2c-A",
	});
	appendUserMessage(seedA.manager, "A seeded prompt");
	appendTodoResult(seedA.manager, [{ content: "A seed todo", status: "pending" }]);

	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "resume",
		sessionId: "h2c-A",
		hostOverrides: {
			includeWebResearch: false,
			goalFeatureOptions: { autoRound: false },
		},
	});
	try {
		const runtimeA = controller.runtime;
		assert.equal(runtimeA.session.id, "h2c-A");
		assert.equal(transcript(controller).includes("you: A seeded prompt"), true);
		assert.deepEqual(readTodos(runtimeA.session), [{ content: "A seed todo", status: "pending" }]);
		const generationA = runtimeA.session.generation;
		const goalA = controller.runtimeHost.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { objective: string; phase: string } | undefined; getActivation(): string }
			| undefined;
		assert.ok(goalA);
		await controller.submit("/goal objective A");
		assert.equal(goalA.getGoal()?.objective, "objective A");

		const pendingDialog = controller.host.requestDialog({ kind: "confirm", title: "pending approval?" });
		assert.equal(pendingDialog.ok, true);
		const pendingResult = pendingDialog.ok ? pendingDialog.result : Promise.resolve(undefined);

		await controller.submit("/new");
		const runtimeB = controller.runtime;
		assert.notEqual(runtimeB, runtimeA);
		const idB = runtimeB.session.id;
		assert.notEqual(idB, "h2c-A");
		const generationB = runtimeB.session.generation;
		assert.ok(generationB > generationA);
		const goalB = controller.runtimeHost.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { objective: string } | undefined; getActivation(): string }
			| undefined;
		assert.ok(goalB);
		assert.notEqual(goalB, goalA);
		assert.equal(goalB.getGoal(), undefined);
		assert.equal(goalB.getActivation(), "disarmed");
		assert.deepEqual(readTodos(runtimeB.session), []);
		assert.equal(
			runtimeB.session.getBranch().some((entry) => entry.type === "message"),
			false,
		);
		assert.equal(transcript(controller).includes("you: A seeded prompt"), false);
		const resolvedDialog = await pendingResult;
		assert.equal(resolvedDialog?.action, "cancel");
		const listAgents = await runtimeB.executeTool("list_agents", {});
		assert.notEqual(listAgents.isError, true);
		assert.equal(JSON.stringify(listAgents).includes("SESSION_CHANGED"), false);

		await controller.submit("B turn");
		await controller.whenIdle();
		assert.equal(controller.runtime.systemPrompt.length > 0, true);
		const branchB = controller.runtime.session.getBranch();
		assert.equal(
			branchB.some((entry) => entry.message?.role === "system"),
			true,
			"new session must persist system instructions on the next request",
		);
		assert.equal(JSON.stringify(branchB).includes("B turn"), true);
		assert.equal(transcript(controller).includes("you: B turn"), true);

		await controller.submit("/fork");
		const runtimeC = controller.runtime;
		const idC = runtimeC.session.id;
		assert.notEqual(idC, idB);
		assert.equal(runtimeC.session.generation > generationB, true);
		assert.equal(JSON.stringify(runtimeC.session.getBranch()).includes("B turn"), true);
		assert.equal(transcript(controller).includes("you: B turn"), true);
		const goalC = controller.runtimeHost.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { objective: string } | undefined }
			| undefined;
		assert.equal(goalC?.getGoal(), undefined);
		assert.deepEqual(readTodos(runtimeC.session), []);

		await controller.submit("/resume h2c-A");
		const runtimeResumed = controller.runtime;
		assert.equal(runtimeResumed.session.id, "h2c-A");
		assert.equal(runtimeResumed.session.generation > runtimeC.session.generation, true);
		assert.deepEqual(readTodos(runtimeResumed.session), [{ content: "A seed todo", status: "pending" }]);
		const goalResumed = controller.runtimeHost.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { objective: string; phase: string } | undefined; getActivation(): string }
			| undefined;
		assert.equal(goalResumed?.getGoal()?.objective, "objective A");
		assert.equal(goalResumed?.getActivation(), "disarmed");
		assert.equal(transcript(controller).includes("you: A seeded prompt"), true);
		assert.equal(transcript(controller).includes("you: B turn"), false);

		await assert.rejects(() => runtimeA.session.prompt("stale old runtime"), /runtime is disposed/);
		await assert.rejects(() => runtimeB.session.prompt("stale old runtime B"), /runtime is disposed/);

		await controller.submit("after resume");
		await controller.whenIdle();
		const rendered = transcript(controller);
		assert.equal(rendered.split("you: after resume").length - 1, 1);
		assert.equal(rendered.split("session: resumed h2c-A").length - 1, 1);
		assert.equal(rendered.includes(`session: new ${idB}`), false);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: candidate build failure preserves old session and transcript, cleans candidate file, retry succeeds", async () => {
	const fx = makeFixture("tui-h2c-rollback");
	let failNextFactory = false;
	let builds = 0;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "candidate-stay",
		hostOverrides: fastHostOverrides({
			goalFeatureOptions: { autoRound: false },
			featureFactories: [
				() => {
					builds += 1;
					if (failNextFactory) {
						failNextFactory = false;
						throw new Error("candidate factory boom");
					}
					return { id: "h2c-stay", register() {} } satisfies Feature;
				},
			],
		}),
	});
	try {
		assert.equal(builds, 1);
		await controller.submit("keep candidate session");
		await controller.whenIdle();
		const oldRuntime = controller.runtime;
		const oldId = oldRuntime.session.id;
		const oldGeneration = oldRuntime.session.generation;
		const oldBranchIds = oldRuntime.session.getBranch().map((entry) => entry.id);

		failNextFactory = true;
		await controller.submit("/new");
		assert.equal(builds, 2);
		assert.equal(controller.runtime, oldRuntime);
		assert.equal(controller.runtime.session.id, oldId);
		assert.equal(controller.runtime.session.generation, oldGeneration);
		assert.deepEqual(
			controller.runtime.session.getBranch().map((entry) => entry.id),
			oldBranchIds,
		);
		assert.equal(transcript(controller).includes("you: keep candidate session"), true);
		assert.equal(transcript(controller).includes("assistant: faux reply"), true);
		assert.equal(transcript(controller).includes("candidate factory boom"), true);
		assert.equal(listSessionFiles(fx).length, 1);

		await controller.submit("still works after failure");
		await controller.whenIdle();
		assert.ok(controller.runtime.session.getBranch().length > oldBranchIds.length);

		await controller.submit("/new");
		assert.equal(builds, 3);
		assert.notEqual(controller.runtime, oldRuntime);
		assert.notEqual(controller.runtime.session.id, oldId);
		assert.equal(controller.runtime.session.generation, oldGeneration + 1);
		assert.equal(listSessionFiles(fx).length, 2);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: candidate resume/fork builds do not modify target files before publish", async () => {
	const fx = makeFixture("tui-h2c-resume-untouched");
	const target = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "h2c-resume-untouched",
	});
	appendUserMessage(target.manager, "target untouched seed");
	const targetFile = fileForSession(fx, "h2c-resume-untouched");
	const targetBytesBefore = readFileSync(targetFile, "utf8");

	let failNext = false;
	const controller = await createNativeTuiController({
		...baseOptions(fx),
		terminal: new FakeTuiTerminal(),
		sessionAction: "new",
		sessionId: "h2c-resume-current",
		hostOverrides: fastHostOverrides({
			goalFeatureOptions: { autoRound: false },
			featureFactories: [
				() => {
					if (failNext) {
						failNext = false;
						throw new Error("resume candidate boom");
					}
					return { id: "h2c-resume-factory", register() {} } satisfies Feature;
				},
			],
		}),
	});
	try {
		const oldRuntime = controller.runtime;
		failNext = true;
		await controller.submit("/resume h2c-resume-untouched");
		assert.equal(controller.runtime, oldRuntime);
		assert.equal(controller.runtime.session.id, "h2c-resume-current");
		assert.equal(transcript(controller).includes("resume candidate boom"), true);
		assert.equal(readFileSync(targetFile, "utf8"), targetBytesBefore);
		assert.equal(listSessionFiles(fx).length, 2);

		await controller.submit("/resume h2c-resume-untouched");
		assert.equal(controller.runtime.session.id, "h2c-resume-untouched");
		assert.equal(readFileSync(targetFile, "utf8"), targetBytesBefore);
		assert.equal(transcript(controller).includes("you: target untouched seed"), true);

		await controller.submit("after resume prompt");
		await controller.whenIdle();
		assert.notEqual(readFileSync(targetFile, "utf8"), targetBytesBefore);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});
