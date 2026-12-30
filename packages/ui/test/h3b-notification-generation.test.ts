import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
// Relative import across workspace packages keeps this regression test pinned to
// the native TUI controller without relying on a package export that may change.
import { createNativeTuiController } from "../../cli/test/archive/controller.ts";
import { createNativeAppHost } from "../test/archive/native-app-host.ts";

class FakeTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly writes: string[] = [];
	started = false;
	inputHandler?: (data: string) => void;
	constructor(columns = 100, rows = 30) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, _onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
	}
	stop(): void {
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
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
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
}

function makeFixture(prefix: string): Fixture {
	const root = mkdtempSync(join(tmpdir(), `physgo-ui-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir };
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}

function plainScreen(host: { render(width?: number): string[] }, width = 100): string {
	return stripAnsi(host.render(width).join("\n"));
}

test("H3b notifications: invalidateSession removes an already-displayed old-generation notice and rejects late old notices", async () => {
	const fx = makeFixture("h3b-notif-displayed");
	const terminal = new FakeTerminal(100, 30);
	const host = createNativeAppHost({ terminal, cwd: fx.cwd, sessionId: "h3b-notif-host" });
	try {
		host.start();
		const generation1 = host.portsForGeneration(1);
		await generation1.notificationPort.notify({ source: "goal", content: "OLD_GENERATION_DISPLAYED" });
		assert.match(plainScreen(host), /OLD_GENERATION_DISPLAYED/);

		host.invalidateSession("session changed", 2);
		const afterSwitch = plainScreen(host);
		assert.equal(
			afterSwitch.includes("OLD_GENERATION_DISPLAYED"),
			false,
			"a notification displayed in generation 1 must not remain visible after switching to generation 2",
		);

		// Late notification through the old-generation port is rejected, not queued.
		await generation1.notificationPort.notify({ source: "goal", content: "LATE_OLD_GENERATION" });
		assert.equal(host.pendingNotificationCount, 0);
		assert.equal(plainScreen(host).includes("LATE_OLD_GENERATION"), false);

		// New generation notifications still display normally.
		const generation2 = host.portsForGeneration(2);
		await generation2.notificationPort.notify({ source: "goal", content: "NEW_GENERATION_VISIBLE" });
		const current = plainScreen(host);
		assert.match(current, /NEW_GENERATION_VISIBLE/);
		assert.equal(current.includes("OLD_GENERATION_DISPLAYED"), false);
	} finally {
		host.stop();
		host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b notifications: controller drops old notice after /new and /clear, keeps rollback on failed switch, and shows new-session notices", async () => {
	const fx = makeFixture("h3b-notif-controller");
	const terminal = new FakeTerminal(100, 30);
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "notification reply",
		terminal,
		sessionAction: "new",
		sessionId: "h3b-notif-session-a",
		hostOverrides: { includeSubagents: false, includeWebResearch: false, goalFeatureOptions: { autoRound: false } },
	});
	try {
		controller.start();
		const originalSessionId = controller.runtime.session.id;
		const originalGeneration = controller.runtime.session.generation;
		const originalPort = controller.host.portsForGeneration(originalGeneration);
		await originalPort.notificationPort.notify({ source: "goal", content: "NOTICE_ONLY_FOR_SESSION_A" });
		assert.match(plainScreen(controller, 100), /NOTICE_ONLY_FOR_SESSION_A/);

		// Failed switch rollback control: /resume of a missing session fails before
		// invalidateSession, so the original session keeps its visible notice.
		await controller.submit("/resume h3b-missing-session-does-not-exist");
		assert.equal(controller.runtime.session.id, originalSessionId);
		assert.match(
			plainScreen(controller, 100),
			/NOTICE_ONLY_FOR_SESSION_A/,
			"failed session switch must retain the original session's displayed notification",
		);

		// Successful /new switches generation and must clear the old notice.
		await controller.submit("/new");
		assert.notEqual(controller.runtime.session.id, originalSessionId);
		assert.equal(
			plainScreen(controller, 100).includes("NOTICE_ONLY_FOR_SESSION_A"),
			false,
			"old generation notice must not appear in the new session rendered transcript",
		);

		// /clear also re-renders from current generation state; it must not resurrect the old notice.
		await controller.submit("/clear");
		assert.equal(
			plainScreen(controller, 100).includes("NOTICE_ONLY_FOR_SESSION_A"),
			false,
			"old generation notice must not reappear after /clear",
		);

		// Late old-generation notification is rejected after the switch.
		await originalPort.notificationPort.notify({ source: "goal", content: "LATE_NOTICE_FROM_SESSION_A" });
		assert.equal(plainScreen(controller, 100).includes("LATE_NOTICE_FROM_SESSION_A"), false);

		// New generation/session receives and displays its own notification.
		const newGeneration = controller.runtime.session.generation;
		assert.notEqual(newGeneration, originalGeneration);
		await controller.host
			.portsForGeneration(newGeneration)
			.notificationPort.notify({ source: "goal", content: "NOTICE_FOR_NEW_SESSION_B" });
		const newScreen = plainScreen(controller, 100);
		assert.match(newScreen, /NOTICE_FOR_NEW_SESSION_B/);
		assert.equal(newScreen.includes("NOTICE_ONLY_FOR_SESSION_A"), false);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b notifications: queued old-generation notice is discarded on switch and never flushed into the new generation", async () => {
	const fx = makeFixture("h3b-notif-queued");
	const terminal = new FakeTerminal(100, 30);
	const host = createNativeAppHost({ terminal, cwd: fx.cwd, sessionId: "h3b-notif-queued-host" });
	try {
		host.start();
		const generation1 = host.portsForGeneration(1);
		const oldDialog = generation1.approvalPort.requestApproval({
			requestId: "old-dialog",
			toolCallId: "old-call",
			toolName: "write",
			title: "OLD GENERATION DIALOG",
		});
		assert.match(plainScreen(host), /OLD GENERATION DIALOG/);

		// While a dialog is active, notifications are queued rather than displayed.
		await generation1.notificationPort.notify({ source: "goal", content: "OLD_GENERATION_QUEUED" });
		assert.equal(host.pendingNotificationCount, 1);
		assert.equal(plainScreen(host).includes("OLD_GENERATION_QUEUED"), false);

		host.invalidateSession("session changed", 2);
		assert.equal((await oldDialog).status, "cancelled");
		assert.equal(
			host.pendingNotificationCount,
			0,
			"queued notifications from the previous generation must be dropped on session invalidation",
		);
		assert.equal(plainScreen(host).includes("OLD_GENERATION_QUEUED"), false);

		// New generation notifications queue and flush normally while the old queue stays gone.
		const generation2 = host.portsForGeneration(2);
		const newDialog = generation2.approvalPort.requestApproval({
			requestId: "new-dialog",
			toolCallId: "new-call",
			toolName: "write",
			title: "NEW GENERATION DIALOG",
		});
		assert.match(plainScreen(host), /NEW GENERATION DIALOG/);
		await generation2.notificationPort.notify({ source: "goal", content: "NEW_GENERATION_QUEUED" });
		assert.equal(host.pendingNotificationCount, 1);
		assert.equal(plainScreen(host).includes("NEW_GENERATION_QUEUED"), false);

		// A late old-generation notification must not enter the new queue.
		await generation1.notificationPort.notify({ source: "goal", content: "LATE_OLD_QUEUED" });
		assert.equal(host.pendingNotificationCount, 1);

		const settled = host.settleActive("approve");
		assert.equal(settled.ok, true);
		assert.equal((await newDialog).status, "approved");
		assert.equal(host.pendingNotificationCount, 0);
		const finalScreen = plainScreen(host);
		assert.match(finalScreen, /NEW_GENERATION_QUEUED/);
		assert.equal(finalScreen.includes("OLD_GENERATION_QUEUED"), false);
		assert.equal(finalScreen.includes("LATE_OLD_QUEUED"), false);
	} finally {
		host.stop();
		host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}
});
