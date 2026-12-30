import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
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

async function withController<T>(
	run: (controller: Awaited<ReturnType<typeof createNativeTuiController>>, terminal: FakeTuiTerminal) => Promise<T>,
): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-tui-dialogs-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const terminal = new FakeTuiTerminal();
	try {
		const controller = await createNativeTuiController({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			terminal,
			fauxReply: "unused",
			now: () => clock.now,
		});
		return await run(controller, terminal);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const clock = { now: 1000 };

function renderedPlain(controller: Awaited<ReturnType<typeof createNativeTuiController>>, width = 80): string {
	return controller
		.render(width)
		.join("\n")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}

test("native tui dialogs: approval modal routes terminal input, guards Enter, restores editor", async () => {
	clock.now = 1000;
	await withController(async (controller, terminal) => {
		controller.start();
		controller.host.editor.setText("keep");
		const approvalPromise = controller.host.approvalPort.requestApproval({
			requestId: "tui-approval",
			toolCallId: "t1",
			toolName: "bash",
			title: "Run terminal command",
		});
		assert.ok(controller.render(80).join("\n").includes("Run terminal command"));
		// Modal captures input: it must not be inserted into the editor.
		terminal.sendInput("x");
		assert.equal(controller.host.editor.getText(), "keep");
		// Opening Enter at the dialog-open timestamp is rejected by the guard.
		terminal.sendInput("\r");
		assert.equal(controller.host.broker.getSnapshot().active?.kind, "approval");
		terminal.sendInput("\x1b[13;1:2u");
		assert.equal(controller.host.broker.getSnapshot().active?.kind, "approval");
		terminal.sendInput("\x1b[13;1:3u");
		assert.equal(controller.host.broker.getSnapshot().active?.kind, "approval");
		clock.now += 1;
		terminal.sendInput("\r");
		assert.deepEqual(await approvalPromise, { requestId: "tui-approval", status: "approved" });
		// Modal closed: render restores transcript/editor and focus returns to the editor.
		const restored = controller.render(80).join("\n");
		assert.equal(restored.includes("Run terminal command"), false);
		assert.ok(restored.includes("keep"));
		terminal.sendInput("!");
		assert.equal(controller.host.editor.getText(), "keep!");

		clock.now += 1;
		const deniedPromise = controller.host.approvalPort.requestApproval({
			requestId: "tui-deny",
			toolCallId: "t2",
			toolName: "write",
			title: "Write file",
		});
		terminal.sendInput("d");
		assert.deepEqual(await deniedPromise, { requestId: "tui-deny", status: "denied" });

		clock.now += 1;
		const cancelledPromise = controller.host.approvalPort.requestApproval({
			requestId: "tui-cancel",
			toolCallId: "t3",
			toolName: "bash",
			title: "Cancel command",
		});
		terminal.sendInput("\x1b");
		assert.deepEqual(await cancelledPromise, { requestId: "tui-cancel", status: "cancelled" });

		const pendingStop = controller.host.approvalPort.requestApproval({
			requestId: "tui-stop",
			toolCallId: "t4",
			toolName: "bash",
			title: "Stop pending",
		});
		const stopping = controller.stop();
		assert.deepEqual(await pendingStop, { requestId: "tui-stop", status: "cancelled" });
		await stopping;
		await controller.waitForExit();
		assert.equal(controller.isStopped(), true);
	});
});

test("native tui dialogs: question arrows/numbers/Enter/Esc and fail-closed multi variants", async () => {
	clock.now = 2000;
	await withController(async (controller, terminal) => {
		controller.start();
		const arrowQuestion = controller.host.questionPort.ask({
			requestId: "tui-q-arrows",
			questions: [
				{
					id: "target",
					question: "Pick a target",
					options: [{ label: "alpha" }, { label: "beta" }],
					multiSelect: false,
				},
			],
		});
		assert.ok(controller.render(80).join("\n").includes("Pick a target"));
		terminal.sendInput("\x1b[B");
		assert.ok(renderedPlain(controller).includes("❯ ● beta"));
		terminal.sendInput("\r");
		assert.deepEqual(await arrowQuestion, {
			requestId: "tui-q-arrows",
			status: "answered",
			answers: [{ id: "target", selected: ["beta"] }],
		});

		const numberQuestion = controller.host.questionPort.ask({
			requestId: "tui-q-number",
			questions: [
				{
					id: "target",
					question: "Pick a letter",
					options: [{ label: "A" }, { label: "B" }, { label: "C" }],
					multiSelect: false,
				},
			],
		});
		terminal.sendInput("3");
		assert.ok(renderedPlain(controller).includes("❯ ● C"));
		terminal.sendInput("\r");
		assert.deepEqual(await numberQuestion, {
			requestId: "tui-q-number",
			status: "answered",
			answers: [{ id: "target", selected: ["C"] }],
		});

		const cancelledQuestion = controller.host.questionPort.ask({
			requestId: "tui-q-cancel",
			questions: [{ id: "q", question: "Cancel question", options: [{ label: "A" }], multiSelect: false }],
		});
		terminal.sendInput("\x1b");
		assert.deepEqual(await cancelledQuestion, {
			requestId: "tui-q-cancel",
			status: "cancelled",
			reason: "cancelled",
		});

		// Multi-question and multiSelect keep the fail-closed unavailable contract.
		const multi = await controller.host.questionPort.ask({
			requestId: "tui-q-multi",
			questions: [
				{ id: "q1", question: "One", options: [{ label: "A" }], multiSelect: false },
				{ id: "q2", question: "Two", options: [{ label: "B" }], multiSelect: false },
			],
		});
		assert.equal(multi.status, "unavailable");
		const multiSelect = await controller.host.questionPort.ask({
			requestId: "tui-q-ms",
			questions: [{ id: "q1", question: "Pick", options: [{ label: "A" }], multiSelect: true }],
		});
		assert.equal(multiSelect.status, "unavailable");
		assert.equal(controller.host.broker.getSnapshot().totalActive, 0);

		await controller.stop();
		await controller.waitForExit();
	});
});

test("tui queued dialogs ignore Enter/Escape release and repeat events from the prior modal", async () => {
	await withController(async (controller, terminal) => {
		controller.start();
		const q1 = controller.host.questionPort.ask({
			requestId: "tui-q1",
			questions: [{ id: "q", question: "First", options: [{ label: "A" }], multiSelect: false }],
		});
		const q2 = controller.host.questionPort.ask({
			requestId: "tui-q2",
			questions: [{ id: "q", question: "Second", options: [{ label: "B" }], multiSelect: false }],
		});
		terminal.sendInput("\r");
		assert.equal((await q1).status, "answered");
		const activeId = controller.host.broker.getSnapshot().active?.requestId;
		assert.ok(activeId);
		terminal.sendInput("\x1b[13;1:3u");
		terminal.sendInput("\x1b[13;1:2u");
		assert.equal(controller.host.broker.getSnapshot().active?.requestId, activeId);
		terminal.sendInput("\x1b[27;1:2u");
		assert.equal(controller.host.broker.getSnapshot().active?.requestId, activeId);
		terminal.sendInput("\x1b");
		assert.equal((await q2).status, "cancelled");
		await controller.stop();
	});
});
