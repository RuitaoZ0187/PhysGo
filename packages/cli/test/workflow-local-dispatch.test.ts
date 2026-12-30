import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import { probeBwrap } from "@physgo/permission";
import { createWorkflowLocalDispatcher, type WorkflowLocalDispatcher } from "../src/workflow-local-dispatch.ts";

const AI = JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"));

function fixture(t: TestContext, providerSource: string, budgetMs: number) {
	const root = mkdtempSync(join(tmpdir(), "physgo-w4-local-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const project = join(workspace, "project");
	const work = join(workspace, "work");
	const temp = join(root, "private-tmp");
	for (const dir of [project, work, temp]) mkdirSync(dir, { recursive: true });
	const protectedFile = join(project, "state.json");
	writeFileSync(protectedFile, "original protected project state");
	const modelModule = join(root, "offline-provider.mjs");
	writeFileSync(modelModule, providerSource);
	const dispatcher = createWorkflowLocalDispatcher({
		workspace,
		work,
		tmpDir: temp,
		modelModule,
		provider: "faux",
		model: "faux-1",
		budgetMs,
	});
	return { dispatcher, work, protectedFile, temp };
}

async function terminal(dispatcher: WorkflowLocalDispatcher, id: string): Promise<WorkflowLocalDispatchReceipt> {
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		const result = await dispatcher.lookup(id);
		if (result && result.status !== "running") return result;
		await delay(15);
	}
	assert.fail("Local Workflow worker did not reach a terminal receipt");
}

test("W4 G08: the real local leaf runs only scoped tools, and the same dispatch ID does not run twice", async (t) => {
	if (!probeBwrap().ok) {
		t.skip("real bubblewrap unavailable");
		return;
	}
	const source =
		"import { fauxAssistantMessage, fauxProvider, fauxToolCall } from " +
		AI +
		";\n" +
		'import assert from "node:assert/strict";\n' +
		`
export function createLocalProvider() {
	const local = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	local.setResponses([
		(context) => {
			const tools = context.messages.flatMap((message) => message.role === "system" ? (message.toolsAdded ?? []) : []);
			assert.deepEqual(tools.map((tool) => tool.name).sort(), ["bash", "edit", "read", "write"]);
			return fauxAssistantMessage([
				fauxToolCall("write", { path: "work/output.txt", content: "local result" }, { id: "artifact" }),
				fauxToolCall("bash", { command: "printf once >> work/dispatch-count.txt" }, { id: "process" }),
				fauxToolCall("write", { path: "project/state.json", content: "denied outside work" }, { id: "direct-denied" }),
				fauxToolCall("bash", { command: "printf denied > project/state.json" }, { id: "process-denied" }),
				fauxToolCall("read", { path: "project/state.json" }, { id: "read-denied" }),
			], { stopReason: "toolUse" });
		},
		(context) => {
			const results = new Map(context.messages.filter((message) => message.role === "toolResult").map((result) => [result.toolCallId, result]));
			assert.equal(results.get("artifact")?.isError, false);
			assert.equal(results.get("process")?.details?.exitCode, 0);
			assert.equal(results.get("direct-denied")?.isError, true);
			assert.equal(results.get("read-denied")?.isError, true);
			assert.notEqual(results.get("process-denied")?.details?.exitCode, 0);
			return fauxAssistantMessage("bounded worker complete");
		},
	]);
	return local.provider;
}
`;
	const fx = fixture(t, source, 7_000);
	try {
		const request = { dispatchId: "run-01-local", task: "Create the synthetic result" };
		assert.equal((await fx.dispatcher.dispatch(request)).status, "running");
		assert.equal((await fx.dispatcher.dispatch(request)).status, "running");
		await assert.rejects(
			fx.dispatcher.dispatch({ dispatchId: "second-run", task: "another task" }),
			/already running/,
		);
		await assert.rejects(fx.dispatcher.dispatch({ ...request, task: "incompatible replay" }), /another task/);
		const receipt = await terminal(fx.dispatcher, request.dispatchId);
		assert.deepEqual(receipt, {
			dispatchId: request.dispatchId,
			status: "completed",
			summary: "bounded worker complete",
		});
		assert.deepEqual(await fx.dispatcher.dispatch(request), receipt);
		assert.deepEqual(await fx.dispatcher.cancel(request.dispatchId), receipt);
		assert.equal(await fx.dispatcher.lookup("unknown-after-restart"), undefined);
		assert.equal(readFileSync(join(fx.work, "output.txt"), "utf8"), "local result");
		assert.equal(readFileSync(join(fx.work, "dispatch-count.txt"), "utf8"), "once");
		assert.equal(readFileSync(fx.protectedFile, "utf8"), "original protected project state");
	} finally {
		await fx.dispatcher.dispose();
	}
	assert.deepEqual(readdirSync(fx.temp), []);
});

test("W4 G09: cancellation and timeout leave stable terminal receipts and no second dispatch", async (t) => {
	const source =
		"import { fauxProvider } from " +
		AI +
		";\n" +
		`
export function createLocalProvider() {
	const local = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	local.setResponses([() => new Promise(() => {})]);
	return local.provider;
}
`;
	const fx = fixture(t, source, 7_000);
	try {
		const cancelled = { dispatchId: "cancel-01", task: "Cancellation fixture" };
		await fx.dispatcher.dispatch(cancelled);
		assert.equal((await fx.dispatcher.cancel(cancelled.dispatchId))?.status, "cancelled");
		assert.equal((await fx.dispatcher.dispatch(cancelled)).status, "cancelled");

		const timed = { dispatchId: "timeout-02", task: "Timeout fixture" };
		const started = Date.now();
		await fx.dispatcher.dispatch(timed, { timeoutMs: 350 });
		assert.equal((await terminal(fx.dispatcher, timed.dispatchId)).status, "timed_out");
		assert.ok(Date.now() - started < 4_000, "the shorter request deadline must win over the host budget");
		assert.equal((await fx.dispatcher.dispatch(timed)).status, "timed_out");
		assert.equal(await fx.dispatcher.cancel("never-dispatched"), undefined);
		assert.equal(existsSync(join(fx.work, "output.txt")), false);
	} finally {
		await fx.dispatcher.dispose();
	}
	assert.deepEqual(readdirSync(fx.temp), []);
});

test("W4 G08: the local leaf reads a pinned work file and rejects filesystem aliases and another project's metadata", async (t) => {
	const source = `import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${AI};
export function createLocalProvider() {
	const local = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	local.setResponses([
		fauxAssistantMessage([
			fauxToolCall("read", { path: "work/ordinary.txt" }, { id: "ordinary" }),
			fauxToolCall("read", { path: "work/symlink.txt" }, { id: "soft" }),
			fauxToolCall("read", { path: "work/hardlink.txt" }, { id: "hard" }),
			fauxToolCall("read", { path: "project/state.json" }, { id: "project" }),
		], { stopReason: "toolUse" }),
		(context) => {
			const results = new Map(context.messages.filter((message) => message.role === "toolResult").map((result) => [result.toolCallId, result]));
			assert.equal(results.get("ordinary")?.isError, false);
			assert.equal(results.get("ordinary")?.content[0]?.text, "bounded read");
			for (const id of ["soft", "hard", "project"]) {
				assert.equal(results.get(id)?.isError, true);
				assert.doesNotMatch(JSON.stringify(results.get(id)), /original protected project state|linked fixture/);
			}
			return fauxAssistantMessage("bounded read complete");
		},
	]);
	return local.provider;
}
`;
	const fx = fixture(t, source, 7_000);
	const ordinary = join(fx.work, "ordinary.txt");
	const linked = join(fx.work, "linked.txt");
	writeFileSync(ordinary, "bounded read");
	writeFileSync(linked, "linked fixture");
	symlinkSync(ordinary, join(fx.work, "symlink.txt"));
	linkSync(linked, join(fx.work, "hardlink.txt"));
	try {
		await fx.dispatcher.dispatch({ dispatchId: "read-fixture", task: "Read only the authorized output" });
		assert.deepEqual(await terminal(fx.dispatcher, "read-fixture"), {
			dispatchId: "read-fixture",
			status: "completed",
			summary: "bounded read complete",
		});
	} finally {
		await fx.dispatcher.dispose();
	}
});

test("W4 G08: trusted worker code and private state cannot live below the model-writable root", (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-w4-config-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const work = join(workspace, "work");
	const privateTmp = join(root, "tmp");
	const exposedTmp = join(work, "tmp");
	for (const dir of [work, privateTmp, exposedTmp]) mkdirSync(dir, { recursive: true });
	const trustedModule = join(root, "local.mjs");
	const exposedModule = join(work, "local.mjs");
	for (const file of [trustedModule, exposedModule]) writeFileSync(file, "export {};");
	const options = {
		workspace,
		work,
		tmpDir: privateTmp,
		modelModule: trustedModule,
		provider: "faux",
		model: "faux-1",
	};
	assert.throws(
		() => createWorkflowLocalDispatcher({ ...options, modelModule: exposedModule }),
		/code and private state must be outside/,
	);
	assert.throws(
		() => createWorkflowLocalDispatcher({ ...options, tmpDir: exposedTmp }),
		/code and private state must be outside/,
	);
	assert.deepEqual(readdirSync(privateTmp), []);
});

test("clean reviewer child reads evidence without writable tools", async (t) => {
	const fx = fixture(
		t,
		`
import {fauxAssistantMessage,fauxProvider,fauxToolCall} from ${AI};
import assert from "node:assert/strict";
export function createLocalProvider(){
const p=fauxProvider({models:[{id:"faux-1",contextWindow:128000,maxTokens:4096}]});
p.setResponses([ctx=>{
assert.deepEqual(ctx.messages.flatMap(m=>m.role==="system"?(m.toolsAdded??[]):[]).map(t=>t.name),["read"]);
return fauxAssistantMessage([fauxToolCall("read",{path:"work/data.txt"},{id:"sample"})],{stopReason:"toolUse"});
},ctx=>{
assert.ok(JSON.stringify(ctx.messages).includes("energy=0.125"));
return fauxAssistantMessage("VERDICT: pass\\nwork/data.txt line 1, energy=0.125");
}]);return p.provider;}
`,
		10000,
	);
	try {
		writeFileSync(join(fx.work, "data.txt"), "energy=0.125");
		const result = await fx.dispatcher.review!({ dispatchId: "review-1", task: "verify work/data.txt" });
		assert.equal(result.status, "completed");
		assert.match(result.summary ?? "", /^VERDICT: pass/);
	} finally {
		await fx.dispatcher.dispose();
	}
});
