import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "@physgo/contracts";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

const timeout = 70;

test("Model-assisted /wf-resume-work owns one turn past the command timeout", async (t) => {
	const fx = makeFixture(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("Workflow fixture must stay offline"));
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const approvalEntered = Promise.withResolvers<void>();
	const deny = Promise.withResolvers<void>();
	let approvalRequests = 0;
	let confirmations = 0;
	const faux = fauxProvider({ provider: "slow-workflow" });
	faux.setResponses([
		async () => {
			entered.resolve();
			await finish.promise;
			return fauxAssistantMessage("Synthetic resume complete");
		},
	]);
	const models = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	models.registerNativeProvider(faux.provider);
	await models.refresh({ allowNetwork: false });
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		combined: true,
		workflow: "local",
		commandTimeoutMs: timeout,
		session: { model: faux.getModel(), modelRuntime: models },
		approvalPort: {
			async requestApproval(request) {
				approvalRequests++;
				assert.equal(request.toolName, "workflow_apply");
				approvalEntered.resolve();
				await deny.promise;
				return { requestId: request.requestId, status: "denied" };
			},
		},
		decisionPort: {
			async request(request) {
				confirmations++;
				return { requestId: request.requestId, action: "deny" };
			},
		},
	});
	t.after(() => host.dispose());
	const events: RuntimeEvent[] = [];
	host.runtime.events.subscribe((event) => events.push(event));
	const prompt = host.runtime.session.prompt("/wf-resume-work 01", { origin: "direct-human" });
	let settled: unknown;
	const tracked = prompt.then(
		() => {
			settled = "completed";
		},
		(error) => {
			settled = error;
		},
	);
	try {
		await entered.promise;
		await delay(timeout + 30);
		assert.equal(settled, undefined, "the outer command must still own the active model turn");
		await assert.rejects(
			host.runtime.runSessionTransition("new", async () => assert.fail("must not change an active session")),
			/sessionTransition:BUSY/,
		);
	} finally {
		finish.resolve();
		await tracked;
	}
	await prompt;
	assert.equal(faux.state.callCount, 1);
	const turns = events.filter((event) => event.type === "turn_start");
	assert.equal(turns.length, 1);
	assert.equal(turns[0]?.origin, "command-handler");
	assert.equal(events.filter((event) => event.type === "agent_settled" && event.outcome === "completed").length, 1);
	assert.match(JSON.stringify(host.runtime.session.getBranch()), /Synthetic resume complete/);

	const project = snapshotTree(fx.projectRoot);
	assert.ok(host.runtime.activeToolNames.includes("workflow_apply"));
	faux.appendResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"workflow_apply",
					{
						op: "save",
						payload: { phaseId: "01", nextStep: "A denied synthetic edit" },
					},
					{ id: "pending-workflow-save" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Synthetic denial handled"),
	]);
	const saving = host.runtime.session.prompt("/wf-save-work", { origin: "direct-human" });
	let saveSettled = false;
	const saved = saving.then(
		() => {
			saveSettled = true;
		},
		() => {
			saveSettled = true;
		},
	);
	try {
		await Promise.race([
			approvalEntered.promise,
			saved.then(() => assert.fail("the workflow request settled before approval")),
		]);
		await delay(timeout + 30);
		assert.equal(saveSettled, false, "human approval belongs to the model/tool turn");
	} finally {
		deny.resolve();
		await saved;
	}
	await saving;
	assert.equal(approvalRequests, 1);
	assert.equal(confirmations, 0);
	assert.equal(faux.state.callCount, 3);
	assert.deepEqual(snapshotTree(fx.projectRoot), project);
	assert.match(JSON.stringify(host.runtime.session.getBranch()), /Synthetic denial handled/);
});

test("A slow Workflow turn keeps the interactive terminal running and accepts a subsequent command", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let transforms = 0;
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: "Synthetic workflow plan complete",
		hostOverrides: {
			...optionalFeatures,
			workflow: "local",
			commandTimeoutMs: timeout,
			features: [
				{
					id: "slow-workflow-context",
					register(context) {
						context.context?.register(async (messages) => {
							if (transforms++ === 0) {
								entered.resolve();
								await finish.promise;
								return messages;
							}
							throw new Error("Synthetic context hook failed");
						});
					},
				},
			],
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("█▀▀▀▄");
	terminal.submit("/wf-plan 01");
	let idle = false;
	const tracked = controller.whenIdle().then(() => {
		idle = true;
	});
	try {
		await entered.promise;
		await delay(timeout + 30);
		assert.equal(idle, false, "the TUI input chain must still own the active Workflow turn");
		assert.doesNotMatch(terminal.output, /command:TIMEOUT/);
		assert.equal(controller.isStopped(), false);
	} finally {
		finish.resolve();
		await tracked;
	}
	await terminal.expect("Synthetic workflow plan complete");
	terminal.submit("/wf-health");
	await controller.whenIdle();
	await terminal.expect("Workflow health");
	assert.equal(transforms, 1);
	terminal.submit("/wf-discuss 01");
	await controller.whenIdle();
	await terminal.expect("Synthetic context hook failed");
	assert.equal(transforms, 2);
	assert.equal(controller.isStopped(), false);
});
