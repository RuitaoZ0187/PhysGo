import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createRuntimeHost } from "../src/host.ts";

import { buildCheckpointFromPrompt } from "./fixtures/checkpoint-model.ts";

async function fixture(t: TestContext, reserveTokens = 1, keepRecentTokens = 1) {
	const root = mkdtempSync(join(tmpdir(), "compaction-command-"));
	const [agentDir, homeDir, tmpDir, cwd] = ["agent", "home", "tmp", "workspace"].map((n) => join(root, n));
	for (const dir of [agentDir, homeDir, tmpDir, cwd]) mkdirSync(dir);
	const manager = SessionManager.inMemory(cwd);
	const provider = fauxProvider({ models: [{ id: "test", contextWindow: 200000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(provider.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "test");
	assert.ok(model);
	let confirm = () => false;
	const decisions: string[] = [],
		notes: string[] = [];
	const host = await createRuntimeHost({
		agentDir,
		homeDir,
		tmpDir,
		cwd,
		env: { HOME: homeDir, TMPDIR: tmpDir },
		productTools: true,
		probeSandbox: () => ({ ok: false, message: "disabled" }),
		session: {
			sessionManager: manager,
			modelRuntime,
			model,
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true, reserveTokens, keepRecentTokens },
			}),
		},
		decisionPort: {
			async request(r) {
				decisions.push(r.title);
				return { requestId: r.requestId, action: confirm() ? "approve" : "deny" };
			},
		},
	});
	host.runtime.events.subscribe((e) => {
		if (e.type === "command_notice") notes.push(e.message);
	});
	t.after(async () => {
		await host.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		host,
		manager,
		provider,
		notes,
		decisions,
		config: join(agentDir, "compaction.json"),
		lock: join(agentDir, "compaction.lock"),
		set(fn: () => boolean) {
			confirm = fn;
		},
		async command(args: string, origin: "direct-human" | "system" = "direct-human") {
			await host.runtime.session.prompt(`/compaction ${args}`, { origin });
			return notes.at(-1) ?? "";
		},
	};
}
test("Native compaction config binds direct confirmation to exact existing bytes and guards preview", async (t) => {
	const f = await fixture(t);
	assert.match(await f.command("config status"), /mode=auto · auto=true/);
	await f.command("config mode auto", "system");
	assert.equal(f.decisions.length, 0);
	await f.command("config mode manual");
	assert.equal(existsSync(f.config), false);
	f.set(() => {
		writeFileSync(f.config, '{"schemaVersion":1,"mode":"off"}');
		return true;
	});
	await f.command("config mode manual");
	assert.equal(JSON.parse(readFileSync(f.config, "utf8")).mode, "off");
	f.set(() => true);
	await f.command("config mode manual");
	assert.equal(JSON.parse(readFileSync(f.config, "utf8")).mode, "manual");
	f.set(() => false);
	assert.match(await f.command("preview --confirm keep equations"), /cancel/i);
	assert.equal(existsSync(f.lock), false);
	assert.match(await f.command("preflight"), /preflight/i);
});
test("Card preview is read-only, stale confirmation fails, commit uses the shared lock once", async (t) => {
	const f = await fixture(t);
	const sm = f.manager;
	sm.appendMessage({ role: "user", content: "old", timestamp: 1 });
	for (let i = 0; i < 4; i++) {
		const id = `tool-${i}`;
		sm.appendMessage(fauxAssistantMessage([fauxToolCall("read", { path: "a" }, { id })], { stopReason: "toolUse" }));
		sm.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: i === 0 || i === 3 ? "X".repeat(300000) : "short" }],
			timestamp: 2,
		});
	}
	sm.appendMessage({ role: "user", content: "current", timestamp: 3 });
	sm.appendMessage(fauxAssistantMessage("answer"));
	const edits = () => sm.getBranch().filter((e) => e.type === "context_edit").length;
	f.set(() => true);
	assert.match(await f.command("config mode off"), /mode=off · auto=false/);
	assert.match(await f.command("card preview"), /eligible=true/);
	assert.match(await f.command("card apply"), /disabled/);
	assert.equal(edits(), 0);
	await f.command("config mode manual");
	assert.match(await f.command("card preview"), /eligible=true/);
	f.set(() => {
		sm.appendCustomEntry("test-change", {});
		return true;
	});
	await f.command("card confirm");
	assert.equal(edits(), 0);
	f.set(() => true);
	await f.command("card");
	writeFileSync(f.lock, "held");
	await f.command("card apply");
	assert.equal(edits(), 0);
	assert.equal(readFileSync(f.lock, "utf8"), "held");
	rmSync(f.lock);
	await f.command("card confirm");
	assert.equal(edits(), 0);
	await f.command("card");
	const result = await f.command("card apply");
	assert.equal(edits(), 1, result);
	assert.equal(existsSync(f.lock), false);
	await f.command("card confirm");
	assert.equal(edits(), 1);
});

test("Confirmed preview runs Working Checkpoint once under the existing transaction lock", async (t) => {
	const f = await fixture(t, 16384, 64);
	let calls = 0;
	f.set(() => true);
	await f.command("config mode manual");
	f.provider.setResponses([
		fauxAssistantMessage("Reply"),
		fauxAssistantMessage("Current"),
		(context) => {
			calls++;
			assert.ok(existsSync(f.lock));
			const prompt = context.messages
				.map((m) =>
					typeof m.content === "string"
						? m.content
						: m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
				)
				.join("\n");
			assert.match(prompt, /retained conclusions/);
			return fauxAssistantMessage(buildCheckpointFromPrompt(prompt));
		},
	]);
	await f.host.runtime.session.prompt("Summarize this long conversation prefix please. ".repeat(640));
	await f.host.runtime.session.prompt("Keep the last turn unchanged. ".repeat(16));
	writeFileSync(f.lock, "invalid lock");
	await f.command("preview focus");
	assert.equal(calls, 0);
	assert.equal(readFileSync(f.lock, "utf8"), "invalid lock");
	rmSync(f.lock);
	const result = await f.command("preview --confirm retained conclusions");
	assert.equal(calls, 1, result);
	assert.ok(f.manager.getBranch().some((e) => e.type === "compaction"));
	assert.equal(existsSync(f.lock), false);
});

test("Preflight preserves original write events under compaction and cards, excluding derived text", async (t) => {
	const f = await fixture(t);
	const sm = f.manager;
	sm.appendMessage({ role: "user", content: "Keep 42 values", timestamp: 1 });
	const call = (id: string, tool: string) =>
		sm.appendMessage(
			fauxAssistantMessage([fauxToolCall(tool, { path: "private-filename.txt" }, { id })], {
				stopReason: "toolUse",
			}),
		);
	const result = (id: string, tool: string, text: string, isError = false) =>
		sm.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: tool,
			isError,
			content: [{ type: "text", text }],
			timestamp: 2,
		});
	call("ok", "write");
	const original = result("ok", "write", "raw evidence 15");
	sm.appendContextEdit(original, { content: [{ type: "text", text: "[compacted-tool-result] replacement 999" }] });
	const kept = sm.appendMessage({ role: "user", content: "continue", timestamp: 3 });
	sm.appendCompaction("summary 888", kept, 500);
	sm.appendCustomEntry("working_checkpoint", { answer: 777 });
	call("ignored", "workflow_read");
	result("ignored", "workflow_read", "reported from state 777");
	call("failed", "edit");
	result("failed", "edit", "failure", true);
	call("unknown", "write");
	const before = sm.getLeafId();
	const text = await f.command("preflight");
	assert.match(text, /hadCompaction=true hadContextEdit=true shadowedIntervals=2/);
	assert.match(text, /derivedExcluded=5/);
	assert.match(text, /writeEvents=3 uniqueWritePaths=1 keyNumbers=2 userMessages=2/);
	assert.match(text, /success=1 failed=1 unconfirmed=1/);
	assert.match(text, /allDisposed=false unresolved=7/);
	assert.match(text, /complete=false/);
	assert.match(text, /unresolved-candidates/);
	assert.match(text, /readback-not-performed/);
	assert.doesNotMatch(text, /private-filename|raw evidence|999|888|777/);
	assert.equal(sm.getLeafId(), before);
	assert.equal(f.decisions.length, 0);
	assert.equal(existsSync(f.lock), false);
});

test("Preflight treats duplicate and indirect calls, truncated numbers and missing readback as coverage gaps", async (t) => {
	const f = await fixture(t);
	const empty = await f.command("preflight");
	assert.match(empty, /complete=false/);
	assert.match(empty, /readback-not-performed/);
	const sm = f.manager;
	sm.appendMessage({ role: "user", content: "23 ".repeat(44), timestamp: 1 });
	for (const tool of ["write", "edit"])
		sm.appendMessage(
			fauxAssistantMessage([fauxToolCall(tool, { path: "untrusted.txt" }, { id: "duplicate" })], {
				stopReason: "toolUse",
			}),
		);
	sm.appendMessage(
		fauxAssistantMessage([fauxToolCall("bash", { command: "hidden-shell-command" }, { id: "shell" })], {
			stopReason: "toolUse",
		}),
	);
	const text = await f.command("preflight");
	for (const code of [
		"numbers-truncated",
		"scan-truncated",
		"indirect-writes-unknown",
		"duplicate-tool-call",
		"readback-not-performed",
	])
		assert.ok(text.includes(code), text);
	assert.match(text, /truncated=true/);
	assert.doesNotMatch(text, /untrusted.txt|hidden-shell-command/);
});

test("Compaction status derives actual thresholds and advisory warnings without sending a request", async (t) => {
	const f = await fixture(t);
	f.manager.appendMessage({ role: "user", content: "x".repeat(660_000), timestamp: 1 });
	const before = f.manager.getBranch();
	const status = await f.command("status");
	assert.match(status, /Pi context usage: 165,000/);
	assert.match(status, /Active projection \(estimated\): total=165,000 · T_text=165,000/);
	assert.match(status, /Raw branch \(evidence only\): total=165,000/);
	assert.match(status, /contextWindow=200,000 · reserve=1 · U=199,999 · B=99,999\.5 · R=129,999\.35 · P=159,999\.2/);
	assert.match(status, /Working Checkpoint: idle ≥ 159,999\.2 · kernel > 199,999 tokens · keep recent=1/);
	assert.match(status, /body-warning/);
	assert.match(status, /total-pressure/);
	assert.match(status, /Lock: absent$/);
	assert.deepEqual(f.manager.getBranch(), before);
	assert.deepEqual(f.decisions, []);
	assert.equal(f.provider.state.callCount, 0);
	assert.equal(existsSync(f.config), false);
	assert.equal(existsSync(f.lock), false);
});

test("Compaction status leaves unusable thresholds unknown and explains why", async (t) => {
	const f = await fixture(t, 250_000);
	const status = await f.command("status");
	assert.match(status, /reserve=250,000 · U=\? · B=\? · R=\? · P=\?/);
	assert.match(status, /reserve consumes the context window/i);
	assert.match(status, /Advisory: status=unknown/);
	assert.equal(f.provider.state.callCount, 0);
});

test("Compaction status distinguishes unknown Pi usage after compaction from a fresh projection", async (t) => {
	const f = await fixture(t, 16_384);
	f.manager.appendMessage({ role: "user", content: `Private synthetic prefix ${"z".repeat(540_000)}`, timestamp: 1 });
	const kept = f.manager.appendMessage({ role: "user", content: "Keep", timestamp: 2 });
	f.manager.appendCompaction("Compact test", kept, 135_000);
	const before = f.manager.getBranch();
	const status = await f.command("");
	assert.match(status, /Pi context usage: \? \(awaiting a post-compaction model response\)/);
	assert.match(status, /Advisory total: 4 · active projection fallback/);
	assert.match(status, /Advisory: status=observe · primary=continue/);
	assert.match(status, /Raw branch \(evidence only\): total=135,0[01][0-9]/);
	assert.doesNotMatch(status, /Private synthetic prefix/);
	assert.deepEqual(f.manager.getBranch(), before);
	assert.equal(f.provider.state.callCount, 0);
});
