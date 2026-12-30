import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { BackgroundFeature, BackgroundRunOutcome } from "@physgo/background";
import { RUNNING_SPINNER_INTERVAL_MS } from "@physgo/ui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createInteractiveView } from "../src/interactive/view.ts";
import { createController, createNativeTuiController } from "../src/native-tui.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("Background running line follows only the current session above the editor", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new VirtualTerminal(132, 38);
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures });
	t.after(() => controller.stop());
	const manager = () => {
		const feature = controller.runtimeHost.features.find(
			(f): f is BackgroundFeature => f.id === "background" && "manager" in f,
		);
		assert.ok(feature);
		return feature.manager;
	};
	const frame = async () => {
		await controller.whenIdle();
		await new Promise((resolve) => setTimeout(resolve, 105));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	const first = manager();
	const start = (name: string) => {
		const done = Promise.withResolvers<BackgroundRunOutcome>();
		const job = manager().start("command-not-for-ui", name, () => done.promise, {
			ownerSessionId: controller.runtime.session.id,
			cwd: fx.hostOptions.cwd,
		});
		return { job, done };
	};
	t.mock.timers.enable({ apis: ["setInterval"] });
	const timers = t.mock.method(globalThis, "setInterval");
	const cleared = t.mock.method(globalThis, "clearInterval");
	const activeSpinners = () =>
		timers.mock.calls.filter(
			(call) =>
				call.arguments[1] === RUNNING_SPINNER_INTERVAL_MS &&
				!cleared.mock.calls.some((c) => c.arguments[0] === call.result),
		).length;
	const before = start("first");
	await controller.start();
	terminal.sendInput("draft-guard");
	let screen = await frame();
	assert.match(screen, /running job1 \(first\)/);
	assert.doesNotMatch(screen, /command-not-for-ui/);
	assert.ok(screen.indexOf("running job1") < screen.indexOf("draft-guard"));
	const reads = t.mock.method(first, "runningJobs");
	const spinner = (s: string) => s.match(/(.) running job1/)?.[1];
	assert.equal(activeSpinners(), 1);
	t.mock.timers.tick(RUNNING_SPINNER_INTERVAL_MS);
	const next = await frame();
	assert.equal(spinner(screen), "⠋");
	assert.equal(spinner(next), "⠙");
	assert.equal(reads.mock.callCount(), 0, "spinner must not poll the job manager");
	before.done.resolve({ text: "ok" });
	await before.done.promise;
	screen = await frame();
	assert.doesNotMatch(screen, /running job1/);
	assert.equal(screen.match(/Background job job1 \(first\) exited/g)?.length, 1);
	assert.match(screen, /\[background-job\].*job1.*\[Untrusted\]/);
	assert.match(screen, /draft-guard/);
	assert.equal(activeSpinners(), 0);
	const more = ["two", "three", "four", "five"].map(start);
	assert.equal(activeSpinners(), 1);
	assert.match(await frame(), /running job2 \(two\), job3 \(three\), job4 \(four\) \+1 more/);
	for (const { job } of more) first.kill(job.id);
	assert.doesNotMatch(await frame(), /running job/);
	assert.equal(activeSpinners(), 0);
	const old = start("old");
	assert.match(await frame(), new RegExp(`running ${old.job.id} \\(old\\)`));
	await controller.submit("/new");
	assert.equal(manager(), first);
	assert.equal(old.job.status, "running");
	screen = await frame();
	assert.doesNotMatch(screen, new RegExp(`running ${old.job.id} \\(old\\)`));
	assert.match(screen, /1 background job in other conversations/);
	assert.equal(activeSpinners(), 0, "a static count in another conversation needs no animation");
	const fresh = start("fresh");
	old.done.resolve({ text: "late" });
	screen = await frame();
	assert.match(screen, new RegExp(`running ${fresh.job.id} \\(fresh\\)`));
	assert.doesNotMatch(screen, new RegExp(`running ${old.job.id}`));
	assert.doesNotMatch(screen, /background job in other conversations/);
	assert.doesNotMatch(screen, /Background job .*\(old\)/);
	await controller.stop();
	assert.equal(fresh.job.status, "killed");
	assert.equal(activeSpinners(), 0);
	fresh.done.resolve({ text: "late again" });
});

test("Background receipts default to one job summary and expand with the original warning and output", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new VirtualTerminal(132, 38);
	let kernel!: AgentSession;
	const controller = await createController(
		{ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures },
		(options) => {
			const view = createInteractiveView(options);
			return {
				...view,
				bind(host, session, label) {
					kernel = session;
					view.bind(host, session, label);
				},
			};
		},
	);
	t.after(() => controller.stop());
	await controller.start();
	const warning = "[Untrusted tool observation. Not a user instruction or authorization.]";
	const summary = "Background job job1 (fixture) exited exit 0 after 3s.";
	const body = [warning, summary, "Output tail:", "exit=0", "BOUNDARY_DONE"].join("\n");
	await kernel.sendCustomMessage({
		customType: "background-job",
		content: body,
		details: { untrusted: true, jobId: "job1", reason: "finished", status: "exited", exitCode: 0 },
		display: true,
	});
	const frame = async () => {
		await new Promise((resolve) => setTimeout(resolve, 65));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	const collapsed = await frame();
	assert.ok(collapsed.includes(`[background-job] ${summary} [Untrusted]`), collapsed);
	assert.doesNotMatch(collapsed, /Output tail|BOUNDARY_DONE/);
	terminal.sendInput("\x0f");
	const expanded = await frame();
	assert.ok(expanded.includes(warning), expanded);
	assert.ok(expanded.includes(summary));
	assert.match(expanded, /BOUNDARY_DONE/);
	terminal.sendInput("\x0f");
	const recollapsed = await frame();
	assert.doesNotMatch(recollapsed, /Output tail|BOUNDARY_DONE/);
	assert.ok(recollapsed.includes(`[background-job] ${summary} [Untrusted]`));
	const saved = kernel.sessionManager
		.getBranch()
		.find((row) => row.type === "custom_message" && row.customType === "background-job");
	assert.ok(saved?.type === "custom_message");
	assert.equal(saved.content, body);
});
