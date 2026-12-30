import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeHost } from "../src/host.ts";
import { makeHarnessFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

test("ordinary session: issue append, profile restart, change and withdrawal without project writes", async (t) => {
	const fx = makeHarnessFixture(t);
	const original = snapshotTree(fx.cwd);
	let prompts = 0;
	const open = () =>
		createRuntimeHost({
			...fx.hostOptions,
			...optionalFeatures,
			productTools: true,
			combined: true,
			workflowCommandsOnly: true,
			approvalPort: {
				async requestApproval({ requestId }) {
					return { requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request({ requestId }) {
					prompts++;
					return { requestId, action: "approve" };
				},
			},
		});
	let host = await open();
	t.after(() => host.dispose());
	assert.ok(host.runtime.commands.some((c) => c.name === "issue"));
	const call = async (input: object) => {
		const r = await host.runtime.executeTool("local_notes", input);
		assert.ok(!r.isError, JSON.stringify(r).slice(0, 750));
		return JSON.stringify(r.details);
	};
	const id = JSON.parse(await call({ op: "add", text: "F3: no public summary" })).id;
	await call({ op: "append", id, text: "F10: same request" });
	const profile = (action: string, rest: object = {}) => call({ op: "profile", payload: { action, ...rest } });
	const pref = JSON.parse(
		await profile("profile_add", {
			kind: "collaboration_preference",
			text: "Report residuals and thresholds",
			directions: ["general"],
			origin: "user_explicit",
		}),
	);
	const key = pref.result.entry.id;
	await host.dispose();
	host = await open();
	const items = JSON.parse(await call({ op: "list" }));
	assert.equal(items.length, 1);
	assert.equal(items[0].history.length, 2);
	assert.match(await profile("search"), /Report residuals/);
	await profile("profile_update", { id: key, text: "Report residuals only in manuscripts", reason: "restrict scope" });
	assert.match(await profile("search"), /only in manuscripts/);
	await profile("profile_delete", { id: key, reason: "preference withdrawn" });
	assert.doesNotMatch(await profile("search"), /only in manuscripts/);
	assert.equal(prompts, 3);
	assert.deepEqual(snapshotTree(fx.cwd), original);
});
