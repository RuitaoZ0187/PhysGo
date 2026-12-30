import assert from "node:assert/strict";
import test from "node:test";
import type { SubagentHostStartRequest } from "@physgo/subagents";
import { WorkerRunController } from "../src/subagent-worker-runner.ts";

test("Child interrupt is a typed outcome distinct from an identical assistant reply", async () => {
	const statuses: unknown[][] = [];
	const host = {
		async prompt() {},
		async abort() {},
		getBranch: () => [
			{ id: "a", parentId: null, type: "message" as const, message: { role: "assistant", content: "interrupted" } },
		],
	};
	const run = new WorkerRunController({
		emitStatus: (...args) => statuses.push(args),
		isShuttingDown: () => false,
		currentHost: () => host,
		ensureReady: async () => host,
	});
	run.enqueueFollowup("first");
	await run.pump({ role: "discuss" } as SubagentHostStartRequest);
	assert.deepEqual(statuses.at(-1), ["idle", "interrupted", "completed"]);
	run.enqueueFollowup("second");
	await run.interrupt();
	assert.deepEqual(statuses.at(-1), ["idle", "interrupted", "aborted"]);
});

import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSecretManifest } from "@physgo/permission";
import { childResult } from "../src/subagent-result.ts";

test("An idle worker still needs a typed envelope with nonempty evidence", () => {
	const policy = {} as Parameters<typeof childResult>[2];
	const check = (changes: Record<string, unknown>) =>
		childResult(
			JSON.stringify({
				physgo_return: {
					task_mode: "evidence",
					status: "completed",
					verdict: "pass",
					evidence: ["a.ts:2"],
					...changes,
				},
			}),
			"evidence",
			policy,
		);
	assert.equal(check({}).verdict, "pass");
	assert.equal(check({ verdict: "warning" }).verdict, "warning");
	for (const malformed of [
		{ task_mode: "artifact" },
		{ status: ["completed"] },
		{ verdict: ["pass"] },
		{ evidence: [] },
		{ evidence: [{}] },
		{ evidence: [[]] },
	]) {
		assert.equal(check(malformed).verdict, "needs_revision", JSON.stringify(malformed));
	}
	assert.equal(childResult("SYNTHETIC_WORKER_RESULT", "evidence", policy).hostStatus, "completed_with_warnings");
});

test("Artifact validation rejects links and escapes and never reports a private path", (t) => {
	const root = mkdtempSync(join(tmpdir(), "worker-artifact-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const policy = {
		workspace: root,
		secrets: buildSecretManifest({ homeDir: root, agentDir: join(root, "private") }),
	} as Parameters<typeof childResult>[2];
	const check = (file: unknown) =>
		childResult(
			JSON.stringify({
				physgo_return: {
					task_mode: "artifact",
					status: "completed",
					verdict: "pass",
					summary: "artifact",
					files_written: [file],
				},
			}),
			"artifact",
			policy,
		);
	writeFileSync(join(root, "artifact.txt"), "data");
	assert.equal(check("artifact.txt").verdict, "pass");
	assert.equal(check(["artifact.txt"]).verdict, "needs_revision");
	symlinkSync("artifact.txt", join(root, "link"));
	for (const path of ["link", "../secret", "private/token", "file-does-not-exist", ".env"]) {
		const result = check(path);
		assert.equal(result.verdict, "needs_revision");
		assert.ok(!JSON.stringify(result).includes(path));
	}
	linkSync(join(root, "artifact.txt"), join(root, "duplicate"));
	assert.equal(check("artifact.txt").verdict, "needs_revision");
});
