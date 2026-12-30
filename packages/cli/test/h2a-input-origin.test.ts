import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import type { Feature, FeatureContext, RuntimeEvent } from "@physgo/contracts";
import { createNativeTuiController } from "./archive/controller.ts";

class FakeTuiTerminal implements Terminal {
	columns = 120;
	rows = 30;
	readonly writes: string[] = [];
	inputHandler?: (data: string) => void;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		void onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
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

function makeFixture(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	return { root, cwd, agentDir, homeDir, tmpDir };
}

function transcript(controller: Awaited<ReturnType<typeof createNativeTuiController>>): string {
	return controller.render(120).join("\n");
}

test("H2a: trusted editor submit marks direct-human, /goal succeeds and command notices are visible", async () => {
	const fx = makeFixture("h2a-origin");
	let capturedContext: FeatureContext | undefined;
	const commandFeature: Feature = {
		id: "h2a-command",
		register(context) {
			capturedContext = context;
			context.commands.register({
				name: "h2a-send",
				description: "send a follow-up and notify",
				async handler(_args, commandContext) {
					commandContext.notify("handler warning visible", "warning");
					await commandContext.sendUserMessage("follow-up from command");
				},
			});
		},
	};
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "h2a reply",
		terminal: new FakeTuiTerminal(),
		hostOverrides: {
			includeSubagents: false,
			includeWebResearch: false,
			features: [commandFeature],
			goalFeatureOptions: { autoRound: false },
		},
	});
	const events: RuntimeEvent[] = [];
	controller.runtime.events.subscribe((event) => events.push(event));
	const goalFeature = controller.runtimeHost.features.find((feature) => feature.id === "goal") as
		| { getGoal(): { objective: string } | undefined; getActivation(): string }
		| undefined;
	assert.ok(goalFeature);
	try {
		await controller.submit("/goal measure the period");
		const noticesAfterGoal = events.filter(
			(event): event is Extract<RuntimeEvent, { type: "command_notice" }> => event.type === "command_notice",
		);
		assert.equal(noticesAfterGoal.length, 1);
		assert.equal(noticesAfterGoal[0]?.level, "info");
		assert.match(noticesAfterGoal[0]?.message ?? "", /Goal created/);
		assert.equal(goalFeature.getGoal()?.objective, "measure the period");
		assert.match(transcript(controller), /notice \[info\]:.*Goal created/s);

		// Programmatic root prompt without a trusted human origin is rejected once and visibly.
		await controller.runtime.session.prompt("/goal forged objective");
		const noticesAfterForged = events.filter(
			(event): event is Extract<RuntimeEvent, { type: "command_notice" }> => event.type === "command_notice",
		);
		assert.equal(noticesAfterForged.length, 2);
		assert.equal(noticesAfterForged[1]?.level, "error");
		assert.match(noticesAfterForged[1]?.message ?? "", /GOAL_TOOL_AUTHORITY_REQUIRED/);
		assert.equal(goalFeature.getGoal()?.objective, "measure the period");
		assert.match(transcript(controller), /notice \[error\]:.*GOAL_TOOL_AUTHORITY_REQUIRED/s);

		// Feature-scoped sessions cannot claim direct-human authority.
		assert.ok(capturedContext);
		await assert.rejects(
			capturedContext.session.prompt("spoof human", { origin: "direct-human" }),
			/feature prompt origin not allowed/,
		);

		// Ordinary editor submissions are direct-human turns.
		const beforeHello = events.length;
		await controller.submit("hello from editor");
		const turns = events
			.slice(beforeHello)
			.filter((event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start");
		assert.equal(turns.length, 1);
		assert.equal(turns[0]?.origin, "direct-human");

		// Command handlers keep command-handler authority for generated model prompts and notices render.
		const beforeCommand = events.length;
		await controller.submit("/h2a-send");
		await controller.whenIdle();
		const commandEvents = events.slice(beforeCommand);
		assert.ok(
			commandEvents.some(
				(event) =>
					event.type === "command_notice" &&
					event.level === "warning" &&
					event.message === "handler warning visible",
			),
		);
		const commandTurns = commandEvents.filter(
			(event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start",
		);
		assert.equal(commandTurns.length, 1);
		assert.equal(commandTurns[0]?.origin, "command-handler");
		assert.match(transcript(controller), /notice \[warning\]: handler warning visible/);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});
