// @ts-nocheck
// Migrated from tests/plugins/subagents/acceptance.test.mjs (pure envelope/path/evidence checks).
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const acc = await loadTs("src/acceptance.ts");

function envelope(obj) {
	return `done\n\`\`\`json\n${JSON.stringify({ physgo_return: obj })}\n\`\`\``;
}

test("parseReturnEnvelope handles fenced, raw and inline envelopes", () => {
	assert.equal(acc.parseReturnEnvelope(envelope({ status: "completed", summary: "ok" })).envelope.summary, "ok");
	assert.equal(
		acc.parseReturnEnvelope(JSON.stringify({ physgo_return: { status: "completed" } })).envelope.status,
		"completed",
	);
	assert.equal(
		acc.parseReturnEnvelope('prefix {"physgo_return":{"status":"completed","summary":"x"}} suffix').envelope.summary,
		"x",
	);
	assert.match(acc.parseReturnEnvelope("no json here").error, /no valid/);
	assert.match(acc.parseReturnEnvelope("").error, /no final/);
	assert.match(acc.parseReturnEnvelope('{"unrelated":true}').error, /no valid/);
});

test("artifact acceptance verifies readable files within workspace; rejects secret/outside/symlink escape", () => {
	const fx = makeFixture("acc-");
	try {
		mkdirSync(path.join(fx.agent, "physgo", "subagents", "sessions"), { recursive: true });
		const secretFile = path.join(fx.agent, "physgo", "subagents", "sessions", "secret.txt");
		writeFileSync(secretFile, "SECRET");
		const outside = path.join(fx.home, "..", "outside.txt");
		writeFileSync(outside, "OUTSIDE");
		writeFileSync(path.join(fx.workspace, "out.txt"), "REAL\n");
		writeFileSync(path.join(fx.workspace, "empty.txt"), "");
		const link = path.join(fx.workspace, "escape.txt");
		symlinkSync(outside, link);
		const ok = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: ["out.txt"],
				summary: "wrote out",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
		});
		assert.equal(ok.verdict, "pass", JSON.stringify(ok));
		assert.equal(ok.filesVerified.length, 1);

		const emptyFileOk = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: ["empty.txt"],
				summary: "empty artifact readable",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
		});
		assert.equal(emptyFileOk.verdict, "pass", JSON.stringify(emptyFileOk));
		assert.equal(emptyFileOk.filesVerified.length, 1);

		const secret = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: [outside],
				summary: "x",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
		});
		assert.equal(secret.verdict, "needs_revision");
		assert.match(secret.errors.join(";"), /outside workspace/);

		const secretAgent = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: [secretFile],
				summary: "x",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
		});
		assert.equal(secretAgent.verdict, "needs_revision");
		assert.match(secretAgent.errors.join(";"), /agentDir\/Secret/);

		const linkRes = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: ["escape.txt"],
				summary: "x",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
		});
		assert.equal(linkRes.verdict, "needs_revision");
		assert.match(linkRes.errors.join(";"), /outside workspace/);

		const missing = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "artifact",
				files_written: ["missing.txt"],
				summary: "x",
			}),
			taskMode: "artifact",
			workspace: fx.workspace,
		});
		assert.equal(missing.verdict, "needs_revision");
		assert.match(missing.errors.join(";"), /not found/);

		const noSummary = acc.validateAcceptance({
			text: envelope({ status: "completed", task_mode: "artifact", files_written: ["out.txt"] }),
			taskMode: "artifact",
			workspace: fx.workspace,
		});
		assert.equal(noSummary.verdict, "needs_revision");
		assert.match(noSummary.errors.join(";"), /requires summary/);

		const empty = acc.validateAcceptance({
			text: envelope({ status: "completed", task_mode: "artifact", files_written: [], summary: "x" }),
			taskMode: "artifact",
			workspace: fx.workspace,
		});
		assert.equal(empty.verdict, "needs_revision");
		assert.match(empty.errors.join(";"), /non-empty files_written/);

		const dir = acc.validateAcceptance({
			text: envelope({ status: "completed", task_mode: "artifact", files_written: ["."], summary: "x" }),
			taskMode: "artifact",
			workspace: fx.workspace,
		});
		assert.equal(dir.verdict, "needs_revision");
		assert.match(dir.errors.join(";"), /not a regular file/);
	} finally {
		cleanupFixture(fx);
	}
});

test("evidence acceptance requires evidence; task_mode mismatch/status fail map to needs_revision", () => {
	const fx = makeFixture("acc-ev-");
	try {
		const good = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "evidence",
				evidence: ["file.js:1-2 → quote"],
				summary: "ok",
			}),
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(good.verdict, "pass");
		const badEvidence = acc.validateAcceptance({
			text: envelope({
				status: "completed",
				task_mode: "evidence",
				evidence: [null, " ", 7],
				summary: "x",
			}),
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(badEvidence.verdict, "needs_revision");
		assert.match(badEvidence.errors.join(";"), /evidence entries/);
		const noEvidence = acc.validateAcceptance({
			text: envelope({ status: "completed", task_mode: "evidence", evidence: [] }),
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(noEvidence.verdict, "needs_revision");
		const mismatch = acc.validateAcceptance({
			text: envelope({ status: "completed", task_mode: "artifact", evidence: ["x"] }),
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(mismatch.verdict, "needs_revision");
		const fail = acc.validateAcceptance({
			text: envelope({ status: "failed", task_mode: "evidence", evidence: ["x"], verdict: "fail" }),
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(fail.verdict, "needs_revision");
		const missing = acc.validateAcceptance({
			text: "plain answer with no envelope",
			taskMode: "evidence",
			workspace: fx.workspace,
		});
		assert.equal(missing.verdict, "needs_revision");
	} finally {
		cleanupFixture(fx);
	}
});
