import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAccountStore } from "../src/accounts.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { createWorkflowLocalDispatcher } from "../src/workflow-local-dispatch.ts";
import { FakeTerminal, makeFixture } from "./fixtures/workflow-terminal.ts";

test("Opt-in Workflow worker uses only the selected account and returns a real isolated response", async (t) => {
	const fx = makeFixture(t);
	const { agentDir, cwd, tmpDir } = fx.hostOptions;
	const work = join(cwd, "work");
	mkdirSync(work);
	const key = "synthetic-worker-only-01";
	const model = "loopback-model";
	const provider = "worker-test";
	const requests: { ok: boolean; tools: string[]; model: string }[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const request = JSON.parse(body);
		requests.push({
			ok: req.headers.authorization === `Bearer ${key}` && !body.includes(key) && !body.includes(agentDir),
			tools: request.tools.map((item: { function: { name: string } }) => item.function.name).sort(),
			model: request.model,
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const [delta, finish_reason] of [
			[{ role: "assistant", content: "Scoped worker response" }, null],
			[{}, "stop"],
		]) {
			res.write(
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const store = createAccountStore(agentDir);
	await store.saveCustomProvider({ id: provider, key, baseUrl: `http://127.0.0.1:${address.port}/v1`, model });
	await store.setDefault({ model, provider });
	const opts = { workspace: cwd, work, accountDir: agentDir, tmpDir, provider, model, budgetMs: 12000 };
	assert.throws(() => createWorkflowLocalDispatcher({ ...opts, accountDir: work }));
	assert.throws(() => createWorkflowLocalDispatcher({ ...opts, accountDir: "/usr" }));
	assert.throws(() => createWorkflowLocalDispatcher({ ...opts, modelModule: work }));
	const dispatcher = createWorkflowLocalDispatcher(opts);
	try {
		let receipt = await dispatcher.dispatch({ dispatchId: "local-01", task: "Answer with a short status." });
		for (let n = 0; receipt?.status === "running" && n < 300; n++) {
			await delay(40);
			receipt = (await dispatcher.lookup("local-01"))!;
		}
		assert.deepEqual(requests, [{ ok: true, tools: ["bash", "edit", "read", "write"], model }]);
		assert.equal(receipt?.status, "completed");
	} finally {
		await dispatcher.dispose();
	}
	for (const enabled of [false, true]) {
		const terminal = new FakeTerminal();
		const ctrl = await createNativeTuiController({
			...fx.hostOptions,
			terminal,
			workflowWorker: enabled,
			hostOverrides: { workflow: "local", workflowWriteRoot: work },
		});
		try {
			await ctrl.start();
			const apply = ctrl.runtime.tools.find((r) => r.name === "workflow_apply");
			assert.ok(apply);
			assert.ok(JSON.stringify(apply.parameters).includes('"run-plan"'), "solo work needs no worker");
			assert.equal(readdirSync(tmpDir).filter((n) => n.startsWith("workflow-worker-")).length, enabled ? 1 : 0);
			await ctrl.submit("/new");
			assert.equal(readdirSync(tmpDir).filter((n) => n.startsWith("workflow-worker-")).length, enabled ? 1 : 0);
		} finally {
			await ctrl.stop();
		}
		assert.equal(readdirSync(tmpDir).filter((n) => n.startsWith("workflow-worker-")).length, 0);
	}
	const mixedController = await createNativeTuiController({
		...fx.hostOptions,
		terminal: new FakeTerminal(),
		useModelForAgents: true,
	});
	try {
		assert.ok(mixedController.runtime.activeToolNames.includes("write"));
		assert.equal(existsSync(join(fx.root, "PhysGo")), false);
	} finally {
		await mixedController.stop();
	}
	const generalRoot = join(fx.root, "general");
	mkdirSync(generalRoot);
	const general = await createNativeTuiController({
		...fx.hostOptions,
		cwd: generalRoot,
		terminal: new FakeTerminal(),
		useModelForAgents: true,
	});
	try {
		for (const name of ["subagent", "send_message", "list_agents"])
			assert.ok(general.runtime.activeToolNames.includes(name));
	} finally {
		await general.stop();
	}
	assert.equal(requests.length, 1);
});
