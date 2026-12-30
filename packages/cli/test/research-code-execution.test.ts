import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createRuntimeHost } from "../src/host.ts";

const DERIV_SCRIPT = `from fractions import Fraction

STEP = 1/8

def f(x):
    return x * x

h = float(STEP)
derivative = (f(1.0 + h) - f(1.0)) / h
error = abs(derivative - 2.0)
status = "PASS" if error < 0.08 else "FAIL"
print(f"h={h} derivative={derivative} error={error:.6f} threshold=0.08 {status}")
`;

function makeFixture(prefix: string) {
	const root = mkdtempSync(join(process.cwd(), ".tmp", `physgo-cli-${prefix}-${process.pid}-`));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	mkdirSync(root, { recursive: true });
	for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
	return { root, workspace, agent, home, tmp };
}

async function createFauxModel(
	fx: ReturnType<typeof makeFixture>,
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
	writeFileSync(join(fx.agent, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(fx.agent, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	faux.setResponses(responses);
	return { modelRuntime, model };
}

test("research code execution: real edit/run produces both finite-difference results, denies unauthorised write and keeps audit/readback", async () => {
	const fx = makeFixture("research-code");
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "deriv.py", content: DERIV_SCRIPT }, { id: "call-write-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("bash", { command: "python3 deriv.py" }, { id: "call-bash-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{ path: "deriv.py", oldText: "STEP = 1/8", newText: "STEP = 1/16" },
						{ id: "call-edit-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("bash", { command: "python3 deriv.py" }, { id: "call-bash-2" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("read", { path: "deriv.py" }, { id: "call-read-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "../escape.txt", content: "must not write" }, { id: "call-write-denied" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("research code workflow finished"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeCompaction: false,
			includeSubagents: false,
			includeWebResearch: false,
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["read", "write", "edit", "bash"],
			},
		});
		try {
			assert.deepEqual([...host.runtime.activeToolNames].sort(), ["bash", "edit", "read", "write"]);
			await host.runtime.session.prompt("update the finite-difference step and compare results");
			const branch = host.runtime.session.getBranch();
			const toolResults = branch.filter(
				(entry): entry is typeof entry & { message: NonNullable<typeof entry.message> } =>
					entry.type === "message" && entry.message?.role === "toolResult",
			);
			const bashResults = toolResults.filter((entry) => entry.message.toolName === "bash");
			assert.equal(bashResults.length, 2);
			const firstOutput = JSON.stringify(bashResults[0]?.message?.details);
			const secondOutput = JSON.stringify(bashResults[1]?.message?.details);
			assert.match(firstOutput, /h=0\.125 derivative=2\.125 error=0\.125000 threshold=0\.08 FAIL/);
			assert.match(secondOutput, /h=0\.0625 derivative=2\.0625 error=0\.062500 threshold=0\.08 PASS/);
			assert.equal((bashResults[0]?.message?.details as { exitCode?: number }).exitCode, 0);
			assert.equal((bashResults[1]?.message?.details as { exitCode?: number }).exitCode, 0);

			const finalSource = readFileSync(join(fx.workspace, "deriv.py"), "utf8");
			assert.match(finalSource, /STEP = 1\/16/);
			assert.equal(finalSource.includes("STEP = 1/8"), false);
			const readResult = toolResults.find((entry) => entry.message.toolName === "read");
			assert.ok(readResult);
			assert.match(JSON.stringify(readResult.message.content), /STEP = 1\/16/);

			const denied = toolResults.find(
				(entry) => entry.message.toolName === "write" && entry.message.toolCallId === "call-write-denied",
			);
			assert.equal(denied?.message?.isError, true);
			assert.equal(existsSync(join(fx.root, "escape.txt")), false);
			assert.equal(existsSync(join(fx.workspace, "escape.txt")), false);

			const audit = branch
				.filter((entry) => entry.type === "custom" && entry.customType === "permission")
				.map((entry) => entry.data as Record<string, unknown>);
			for (const toolName of ["write", "edit", "bash", "read"]) {
				assert.ok(
					audit.some((record) => record.tool === toolName && record.event === "executed"),
					`missing executed audit for ${toolName}`,
				);
			}
			assert.match(JSON.stringify(denied), /permission|sandbox|approval|denied|ask/i);
			const settled = branch.find((entry) => entry.type === "message" && entry.message?.role === "assistant");
			assert.ok(settled);
			assert.equal(
				host.runtime.session
					.getBranch()
					.some((entry) => entry.type === "message" && entry.message?.role === "assistant"),
				true,
			);
			const finalMessage = [...branch]
				.reverse()
				.find((entry) => entry.type === "message" && entry.message?.role === "assistant");
			assert.match(JSON.stringify(finalMessage?.message?.content), /research code workflow finished/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});
