import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentActivity } from "../src/activity.ts";
import { defaultConfig } from "../src/config.ts";
import { panelJournal } from "../src/panel-history.ts";

test("Panel journal round-trips receipt fields and discuss reply/injected state safely", () => {
	const root = mkdtempSync(path.join(tmpdir(), "subagents-panel-journal-"));
	try {
		const agentDir = path.join(root, "agent");
		const route = { ...defaultConfig().roles.worker };
		const branch = [{ id: "leaf-1", parentId: null, type: "message" }];
		const source = {
			getSessionId: () => "session-1",
			getLeafId: () => "leaf-1",
			getBranch: () => branch,
		};
		const journal = panelJournal(agentDir, "/workspace", source);
		const workerActivity = new AgentActivity();
		workerActivity.push("Task · write report", "user");
		journal.write("worker-1", {
			alias: "worker-1",
			taskId: "worker-1",
			role: "worker",
			task: "write report",
			taskMode: "artifact",
			contextMode: "clean",
			route,
			createdAt: 123,
			resumable: true,
			runId: "run-1",
			executionBatch: 2,
			parentSessionId: "session-1",
			branchLeafId: "leaf-1",
			artifactPaths: ["out/report.md"],
			resultVersion: "worker-1:2:run-1",
			activity: workerActivity,
		});
		const discussActivity = new AgentActivity();
		discussActivity.push("You · question", "user");
		discussActivity.push("discuss-1 · answer", "assistant");
		journal.write("discuss-1", {
			alias: "discuss-1",
			taskId: "discuss-1",
			role: "discuss",
			task: "question",
			taskMode: "evidence",
			contextMode: "clean",
			route: { ...defaultConfig().roles.discuss },
			createdAt: 124,
			resumable: false,
			parentSessionId: "session-1",
			branchLeafId: "leaf-1",
			reply: "answer",
			injected: true,
			activity: discussActivity,
		});
		const loaded = new Map(journal.load().map((entry) => [entry.alias, entry]));
		const worker = loaded.get("worker-1");
		assert.equal(worker?.taskId, "worker-1");
		assert.equal(worker?.runId, "run-1");
		assert.equal(worker?.executionBatch, 2);
		assert.equal(worker?.parentSessionId, "session-1");
		assert.equal(worker?.branchLeafId, "leaf-1");
		assert.deepEqual(worker?.artifactPaths, ["out/report.md"]);
		assert.equal(worker?.resultVersion, "worker-1:2:run-1");
		const discuss = loaded.get("discuss-1");
		assert.equal(discuss?.taskId, "discuss-1");
		assert.equal(discuss?.parentSessionId, "session-1");
		assert.equal(discuss?.branchLeafId, "leaf-1");
		assert.equal(discuss?.reply, "answer");
		assert.equal(discuss?.injected, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
