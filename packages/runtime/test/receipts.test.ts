import assert from "node:assert/strict";
import test from "node:test";
import { DELIVERY_ENTRY, Deliveries } from "../src/receipts.ts";

test("staged delivery retries until acknowledged on its branch, survives restore and compaction", () => {
	const d = new Deliveries();
	const branch = [{ type: "message", id: "source" }],
		other = [{ type: "message", id: "other" }];
	const call = [{ role: "toolResult", toolCallId: "other-check", content: [] }];
	const item = { jobId: "job1", startedAt: 42, branchLeafId: "source" };
	d.queue("s", item, "sample-marker");
	d.queue("s", item, "second-marker");
	assert.deepEqual(d.project("s", other, call), call);
	assert.deepEqual(d.project("other", branch, call), call);
	const sent = d.project("s", branch, call);
	assert.match(JSON.stringify(sent), /sample-marker/);
	assert.doesNotMatch(JSON.stringify(sent), /second-marker/);
	d.acknowledge(other, () => assert.fail());
	assert.throws(
		() =>
			d.acknowledge(branch, () => {
				throw Error("disk");
			}),
		/disk/,
	);
	assert.deepEqual(d.project("s", branch, call), sent);
	const marker = { type: "custom", id: "saved", customType: DELIVERY_ENTRY, data: [] as unknown[] };
	const restored = [...branch, marker];
	d.acknowledge(branch, (data) => {
		marker.data = [...data];
	});
	const fresh = new Deliveries();
	const wait = {
		details: { results: [{ id: "job1", status: "failed", startedAt: 42, text: "exit 1\nerror marker" }] },
		content: [{ type: "text" as const, text: "error marker" }],
	};
	assert.deepEqual(fresh.project("s", restored, call), sent);
	assert.deepEqual(fresh.project("s", restored, []), []);
	assert.match(
		JSON.stringify(fresh.result("s", restored, "retry", {}, wait)),
		/alreadyDelivered.*originalCall.*other-check.*action=log/,
	);
	assert.deepEqual(fresh.result("s", other, "sibling", {}, wait), wait);
	assert.deepEqual(new Deliveries().result("new", restored, "new", {}, wait), wait);
});
test("staged delivery preserves a pending sibling, cancellation, full retrieval and next alias version", () => {
	const d = new Deliveries();
	const branch = [{ type: "message", id: "a" }];
	const a = { status: "idle", resultVersion: "a-1", summary: "first" };
	const b = { status: "running", resultVersion: "b-1" };
	const input = { details: { agents: [a, b] }, content: [{ type: "text" as const, text: "first" }] };
	d.queue("s", a, "redundant");
	d.result("s", branch, "wait", {}, input);
	d.queue("s", b, "cancelled");
	const call = [{ role: "toolResult", toolCallId: "wait", content: input.content }];
	const sent = JSON.stringify(d.project("s", branch, call));
	assert.match(sent, /cancelled/);
	assert.doesNotMatch(sent, /redundant/);
	d.acknowledge(branch, (data) => assert.equal(data.length, 2));
	assert.deepEqual(d.result("s", branch, "full", { full: true }, input), input);
	const updated = { ...a, resultVersion: "a-2" };
	d.queue("s", updated, "new-version");
	assert.match(JSON.stringify(d.project("s", branch, call)), /new-version/);
});

test("staged delivery keeps a single UI card at its historical position and checks owner", () => {
	const d = new Deliveries(),
		branch = [{ id: "root", type: "message" }];
	const details = {
		jobId: "job1",
		ownerSessionId: "s",
		startedAt: 16,
		branchLeafId: "root",
		reason: "finished",
		status: "killed",
	};
	const card = { role: "custom", customType: "background-job", content: "cancel-marker", details };
	const history = [card, card, { role: "user", content: "continue" }];
	const sent = d.project("s", branch, history);
	assert.equal(JSON.stringify(sent).split("cancel-marker").length, 2);
	const saved = { id: "saved", type: "custom", customType: DELIVERY_ENTRY, data: [] as unknown[] };
	d.acknowledge(branch, (data) => {
		saved.data = [...data];
	});
	const restored = [...branch, saved];
	assert.deepEqual(d.project("s", restored, history), sent);
	assert.doesNotMatch(JSON.stringify(d.project("other", restored, history)), /cancel-marker/);
	const diagnostic = d.result(
		"s",
		restored,
		"query",
		{ action: "status" },
		{ content: [{ type: "text", text: "cancel-marker" }], details },
	);
	assert.match(JSON.stringify(diagnostic.content), /alreadyDelivered/);
	assert.doesNotMatch(JSON.stringify(diagnostic.content), /cancel-marker/);
	const log = { content: [{ type: "text" as const, text: "cancel-marker" }], details: { jobId: "job1", next: 13 } };
	assert.equal(d.result("s", restored, "read", { action: "log" }, log), log);
});
