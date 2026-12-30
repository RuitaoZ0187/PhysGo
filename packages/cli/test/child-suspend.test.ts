import assert from "node:assert/strict";
import { closeSync, fstatSync, ftruncateSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SubagentHostStartRequest } from "@physgo/subagents";
import { createIdleHandle, openPrivateCheckpoint, restoreCheckpoint, saveCheckpoint } from "../src/subagent-suspend.ts";

test("Anonymous child checkpoint restores kernel history without files and rejects different tasks and damaged state", (t) => {
	const tmp = mkdtempSync(join(tmpdir(), "test-worker-checkpoint-"));
	t.after(() => rmSync(tmp, { recursive: true, force: true }));
	const fd = openPrivateCheckpoint(tmp);
	if (fd === undefined) {
		t.skip("anonymous Linux files unavailable");
		return;
	}
	t.after(() => closeSync(fd));
	const req = {
		alias: "worker-1",
		role: "worker",
		parentSessionId: "fixture",
		parentGeneration: 1,
		task: "A",
	} as SubagentHostStartRequest;
	const sm = SessionManager.inMemory(tmp);
	sm.appendMessage({ role: "user", content: "private session", timestamp: 123 });
	assert.ok(saveCheckpoint(fd, req, sm));
	assert.equal(fstatSync(fd).nlink, 0);
	assert.deepEqual(readdirSync(tmp), []);
	const restored = SessionManager.inMemory(tmp, undefined, restoreCheckpoint(fd, req, tmp));
	assert.deepEqual(restored.getBranch(), sm.getBranch());
	for (const change of [{ alias: "worker-2" }, { parentGeneration: 2 }, { parentSessionId: "other" }, { task: "B" }]) {
		assert.throws(() => restoreCheckpoint(fd, { ...req, ...change }, tmp), /unavailable/);
	}
	ftruncateSync(fd, 2);
	assert.throws(() => restoreCheckpoint(fd, req, tmp), /unavailable/);
});

test("Idle timeout releases a worker, serializes concurrent wakeup and closes exactly once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let count = 0,
		stops = 0,
		paused = 0,
		saved = true;
	const sends: string[] = [];
	const h = createIdleHandle(
		"worker-1",
		60000,
		async (resume) => {
			assert.equal(resume, ++count > 1);
			return {
				alias: "worker-1",
				async send(message) {
					sends.push(message);
				},
				async checkpoint() {
					return saved;
				},
				async stop() {
					stops++;
				},
			};
		},
		() => paused++,
	);
	await h.start();
	h.status("idle");
	t.mock.timers.tick(60000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(stops, 1);
	assert.equal(paused, 1);
	assert.equal(h.suspended, true);
	await Promise.all([h.send("one", "followup"), h.send("two", "followup")]);
	assert.deepEqual(sends, ["one", "two"]);
	assert.equal(count, 2);
	saved = false;
	h.status("idle");
	t.mock.timers.tick(60000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(paused, 1);
	assert.equal(stops, 1);
	h.status("idle");
	await Promise.all([h.stop(), h.stop()]);
	t.mock.timers.tick(60000);
	assert.equal(stops, 2);
	await assert.rejects(h.send("late", "followup"));
});

import { chmodSync, linkSync, mkdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as tree from "@physgo/subagents";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { completedVersion, recoverCompletedSession, saveCompletedSession } from "../src/subagent-suspend.ts";

test("Cold restore is opt-in, scoped, dormant and refuses replaced files or Workflow runs", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "worker-cold-session-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace"),
		agentDir = join(root, "agent"),
		homeDir = join(root, "home"),
		tmpDir = join(root, "tmp");
	for (const dir of [workspace, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const host = createSubagentProcessHost({ workspace, agentDir, homeDir, tmpDir });
	const task = "Synthetic private response";
	const original: SubagentHostStartRequest = {
		alias: "discuss-1",
		role: "discuss",
		parentSessionId: "parent",
		parentGeneration: 1,
		task,
		systemPrompt: "Synthetic",
		contextMode: "clean",
		taskMode: "evidence",
		payload: tree.buildContextPayload({ mode: "clean", task }),
		route: { provider: "fake", model: "fixture", thinking: "off" },
	};
	const sm = SessionManager.inMemory(workspace);
	sm.appendMessage({ role: "user", content: "fixture-only", timestamp: 15 });
	assert.equal(saveCompletedSession(tree, agentDir, workspace, original, sm), false);
	assert.deepEqual(readdirSync(agentDir), []);
	const req = { ...original, persistSession: true };
	assert.equal(saveCompletedSession(tree, agentDir, workspace, req, sm), true);
	const dir = tree.resolveSubagentsPath(agentDir, "checkpoints");
	const file = join(dir, readdirSync(dir)[0]);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(workspace), []);
	const current = { ...req, parentGeneration: 2 };
	const version = completedVersion(tree, agentDir, workspace, current)!;
	assert.ok(version);
	assert.equal(completedVersion(tree, agentDir, tmpDir, current), undefined);
	assert.deepEqual(recoverCompletedSession(tree, agentDir, workspace, current, version).slice(1), sm.getBranch());
	for (const change of [
		{ persistSession: false },
		{ task: "changed" },
		{ role: "worker" as const },
		{ taskMode: "artifact" as const },
		{ parentSessionId: "other" },
		{ alias: "discuss-2" },
		{ contextMode: "fork" as const },
		{ route: { ...req.route, model: "other" } },
		{ label: "run-plan:x" },
	])
		assert.equal(host.restore?.({ ...current, ...change }), undefined);
	const handle = host.restore?.(current);
	assert.ok(handle?.suspended);
	assert.equal(host.restore?.(current), undefined);
	await assert.rejects(handle.send("skip", "inject"));
	await assert.rejects(handle.send("", "interrupt"));
	chmodSync(file, 0o644);
	assert.equal(completedVersion(tree, agentDir, workspace, current), undefined);
	chmodSync(file, 0o600);
	const extra = join(dir, "hardlink");
	linkSync(file, extra);
	assert.equal(completedVersion(tree, agentDir, workspace, current), undefined);
	unlinkSync(extra);
	writeFileSync(file, "damaged");
	await assert.rejects(handle.send("new", "followup"), /unavailable/);
	await handle.stop?.();
	assert.equal(host.restore?.(current), undefined);
	unlinkSync(file);
	symlinkSync(workspace, file);
	assert.equal(host.restore?.(current), undefined);
	assert.equal(saveCompletedSession(tree, agentDir, workspace, req, sm), false);
	await host.shutdown?.();
});
