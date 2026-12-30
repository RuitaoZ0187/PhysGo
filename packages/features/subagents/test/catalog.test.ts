// @ts-nocheck

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const catalogModule = await loadTs("src/catalog.ts");
const {
	SubagentCatalog,
	CatalogError,
	isSessionFileMaterialized,
	filterOperativeEvents,
	canonicalJson,
	validateCatalogEvent,
	readSessionEntries,
	extractCatalogEventsFromEntries,
} = catalogModule;

function makeHarness(fx, overrides = {}) {
	const treeId = overrides.treeId ?? "tree-1";
	const ownerGeneration = overrides.ownerGeneration ?? 1;
	const parentEntries = overrides.parentEntries ?? [];
	const materializedRef = overrides.materializedRef ?? { value: false };
	const appended = [];
	let clock = overrides.startClock ?? 1_700_000_000_000;
	const appendEntry = (customType, data) => {
		appended.push({ type: "custom", customType, data });
		if (!overrides.parentEntries) parentEntries.push({ type: "custom", customType, data });
	};
	const cat = new SubagentCatalog({
		agentDir: fx.agent,
		treeId,
		ownerGeneration,
		materialized: overrides.materialized ?? (() => materializedRef.value),
		appendEntry: overrides.appendEntry ?? appendEntry,
		readParentCatalogEntries: () => parentEntries,
		now: () => clock,
		...(overrides.catalogOptions ?? {}),
	});
	return {
		cat,
		parentEntries,
		appended,
		materializedRef,
		get clock() {
			return clock;
		},
		advance(ms = 1000) {
			clock += ms;
			return clock;
		},
	};
}

const ROUTE = { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "high" };

function registerWorker(cat, alias = "worker-1", machineId = "wm-1", extra = {}) {
	return cat.registerAgent({
		alias,
		machineId,
		role: "worker",
		route: ROUTE,
		label: "worker label",
		taskMode: "artifact",
		context: { mode: "brief", dispatchPayloadTokens: 120 },
		...extra,
	});
}

function makeEvent({
	eventId,
	event = "registered",
	treeId,
	ownerGeneration,
	alias = "worker-1",
	machineId = "old-m",
	role = "worker",
	extra = {},
}) {
	return {
		v: 2,
		eventId,
		event,
		treeId,
		ownerGeneration,
		agent: {
			alias,
			machineId,
			role,
			label: "old",
			taskMode: "artifact",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		route: ROUTE,
		context: {},
		sessionState: "registered",
		recordedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	};
}

test("journal is the source before materialization and survives restart (empty parent session)", () => {
	const fx = makeFixture("cat-journal-");
	try {
		const h = makeHarness(fx, { treeId: "tree-1" });
		const regW = registerWorker(h.cat, "worker-1", "wm-1");
		assert.equal(regW.source, "journal");
		assert.equal(regW.duplicate, false);
		const regD = h.cat.registerAgent({
			alias: "discuss-1",
			machineId: "dm-1",
			role: "discuss",
			route: ROUTE,
			title: "Side chat",
		});
		assert.equal(regD.source, "journal");
		assert.equal(h.parentEntries.length, 0, "no parent entries before materialization");
		assert.equal(existsSync(h.cat.journalPath), true);
		assert.equal(statSync(h.cat.journalPath).mode & 0o777, 0o600);
		assert.equal(statSync(h.cat.pendingDir).mode & 0o777, 0o700);

		const q = h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "hello from main" });
		assert.equal(q.source, "journal");
		assert.equal(q.messageId, "m1");
		assert.equal(
			h.cat.recordStarted({ alias: "worker-1", runId: "run1", dispatchId: "disp1", sessionState: "materialized" })
				.source,
			"journal",
		);
		assert.equal(
			h.cat.recordSettled({
				alias: "worker-1",
				runId: "run1",
				outcome: { hostStatus: "completed", verdict: "ok", runUsageDelta: { input: 10 } },
				sessionState: "materialized",
			}).source,
			"journal",
		);
		const n1 = h.cat.markNotificationPending({
			alias: "worker-1",
			runId: "run1",
			deliveryId: "del-1",
			summary: "done",
		});
		assert.equal(n1.source, "journal");
		const n2 = h.cat.markNotificationDelivered("del-1", { deliveredEntryId: "entry-9" });
		assert.equal(n2.source, "journal");

		assert.equal(h.cat.readEvents().length, 7);
		assert.equal(h.parentEntries.length, 0);

		// New process / restart reading only the journal.
		const restarted = makeHarness(fx, { treeId: "tree-1" }).cat;
		assert.equal(restarted.readEvents().length, 7);
		const agents = restarted.listAgents();
		assert.equal(agents.length, 2);
		const worker = restarted.getAgent("worker-1");
		assert.equal(worker.machineId, "wm-1");
		assert.equal(worker.status, "idle");
		assert.equal(worker.outcome.verdict, "ok");
		assert.equal(worker.outcome.hostStatus, "completed");
		assert.equal(worker.runs.run1.status, "settled");
		assert.equal(worker.runs.run1.dispatchId, "disp1");
		assert.equal(restarted.getAgent("discuss-1").title, "Side chat");

		const inbox = restarted.getInbox("worker-1");
		assert.equal(inbox.length, 1);
		assert.equal(inbox[0].messageId, "m1");
		assert.equal(inbox[0].text, "hello from main");
		assert.equal(inbox[0].state, "queued");

		const ledger = restarted.getNotifications();
		assert.equal(ledger.length, 1);
		assert.equal(ledger[0].deliveryId, "del-1");
		assert.equal(ledger[0].state, "delivered");
		assert.equal(ledger[0].deliveredEntryId, "entry-9");
	} finally {
		cleanupFixture(fx);
	}
});

test("materialization replays journal into parent entries idempotently and marks migrated", () => {
	const fx = makeFixture("cat-migrate-");
	try {
		const h = makeHarness(fx, { treeId: "tree-2" });
		registerWorker(h.cat, "worker-1", "wm-1");
		h.cat.registerAgent({
			alias: "discuss-1",
			machineId: "dm-1",
			role: "discuss",
			route: ROUTE,
			title: "Discuss 1",
		});
		h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "queued before materialize" });
		h.cat.recordStarted({ alias: "worker-1", runId: "run1" });
		assert.equal(h.cat.readEvents().length, 4);
		assert.equal(existsSync(h.cat.journalPath), true);

		h.materializedRef.value = true;
		const first = h.cat.migrateIfNeeded();
		assert.deepEqual(
			{ migrated: first.migrated, replayed: first.replayed, skipped: first.skipped, eventCount: first.eventCount },
			{ migrated: true, replayed: 4, skipped: 0, eventCount: 4 },
		);
		assert.equal(h.parentEntries.length, 4);
		assert.equal(h.parentEntries[0].customType, "subagent-catalog");
		assert.equal(h.parentEntries[1].customType, "subagent-discuss");
		assert.deepEqual(
			h.parentEntries.map((entry) => entry.data.eventId),
			h.cat.readEvents().map((event) => event.eventId),
		);
		assert.equal(existsSync(h.cat.journalPath), false, "active journal is renamed away");
		assert.equal(existsSync(h.cat.journalArchivePath), true);
		assert.equal(existsSync(h.cat.migrationMarkerPath), true);
		assert.equal(statSync(h.cat.migrationMarkerPath).mode & 0o777, 0o600);
		assert.equal(h.cat.isMigrated(), true);
		const info = h.cat.getMigrationInfo();
		assert.equal(info.migrated, true);
		assert.equal(info.eventCount, 4);
		assert.equal(info.replayed, 4);

		const second = h.cat.migrateIfNeeded();
		assert.equal(second.migrated, true);
		assert.equal(second.alreadyMigrated, true);
		assert.equal(second.replayed, 0);
		assert.equal(h.parentEntries.length, 4, "second migrate is a no-op");

		// Crash-window idempotence: one journal event already landed in the parent.
		const h3 = makeHarness(fx, { treeId: "tree-3" });
		registerWorker(h3.cat, "worker-1", "wm-3a");
		registerWorker(h3.cat, "worker-2", "wm-3b");
		const journalEvents = h3.cat.readEvents();
		assert.equal(journalEvents.length, 2);
		h3.parentEntries.push({ type: "custom", customType: "subagent-catalog", data: journalEvents[0] });
		h3.materializedRef.value = true;
		const partial = h3.cat.migrateIfNeeded();
		assert.deepEqual(
			{ replayed: partial.replayed, skipped: partial.skipped, eventCount: partial.eventCount },
			{ replayed: 1, skipped: 1, eventCount: 2 },
		);
		assert.equal(h3.parentEntries.length, 2);
		assert.equal(new Set(h3.parentEntries.map((entry) => entry.data.eventId)).size, 2);

		// After migration new events go straight to parent entries (no new journal).
		const after = h3.cat.queueInbox({ alias: "worker-1", messageId: "m-after", text: "after" });
		assert.equal(after.source, "parent");
		assert.equal(after.customType, "subagent-catalog");
		assert.equal(h3.parentEntries.length, 3);
		assert.equal(existsSync(h3.cat.journalPath), false);
		assert.equal(h3.cat.getPendingInbox("worker-1")[0].messageId, "m-after");
	} finally {
		cleanupFixture(fx);
	}
});

test("default sessionFile materialization detection uses user/assistant messages", () => {
	const fx = makeFixture("cat-file-");
	try {
		const sessionFile = path.join(fx.base, "parent-session.jsonl");
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "s1" })}\n`);
		assert.equal(isSessionFileMaterialized(sessionFile), false);
		appendFileSync(sessionFile, `${JSON.stringify({ type: "custom", customType: "subagent-catalog", data: {} })}\n`);
		assert.equal(isSessionFileMaterialized(sessionFile), false, "custom entries alone do not materialize");

		const appended = [];
		const cat = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-file",
			ownerGeneration: 1,
			sessionFile,
			appendEntry: (customType, data) => appended.push({ type: "custom", customType, data }),
			readParentCatalogEntries: () => appended,
		});
		assert.equal(cat.isMaterialized(), false);
		registerWorker(cat, "worker-1", "wm-file");
		assert.equal(existsSync(cat.journalPath), true);
		assert.equal(appended.length, 0);

		appendFileSync(sessionFile, `${JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })}\n`);
		assert.equal(cat.isMaterialized(), true);
		const mig = cat.migrateIfNeeded();
		assert.equal(mig.migrated, true);
		assert.equal(mig.replayed, 1);
		assert.equal(appended.length, 1);
		assert.equal(appended[0].customType, "subagent-catalog");
		assert.equal(existsSync(cat.journalPath), false);
		assert.equal(cat.isMigrated(), true);

		// Assistant message also counts; corrupt session file fails closed.
		const assistantFile = path.join(fx.base, "assistant.jsonl");
		writeFileSync(
			assistantFile,
			`${JSON.stringify({ type: "message", message: { role: "assistant", content: "ok" } })}\n`,
		);
		assert.equal(isSessionFileMaterialized(assistantFile), true);
		const corruptFile = path.join(fx.base, "corrupt.jsonl");
		writeFileSync(corruptFile, "{broken\n");
		assert.throws(
			() => isSessionFileMaterialized(corruptFile),
			(error) => error.code === "corrupt-session",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("inbox is stored only in the event source with queued/accepted/consumed transitions and dedupe", () => {
	const fx = makeFixture("cat-inbox-");
	try {
		const h = makeHarness(fx, { treeId: "tree-inbox" });
		registerWorker(h.cat, "worker-1", "wm-1");

		const q1 = h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "alpha", eventId: "evt-q1" });
		assert.equal(q1.duplicate, false);
		assert.equal(q1.eventId, "evt-q1");
		assert.equal(q1.messageId, "m1");

		// Same messageId + same content is idempotent; conflicting content fails closed.
		const q2 = h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "alpha" });
		assert.equal(q2.duplicate, true);
		assert.equal(q2.eventId, "evt-q1");
		assert.equal(h.cat.readEvents().filter((event) => event.event === "inbox-queued").length, 1);
		assert.throws(
			() => h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "different" }),
			(error) => error instanceof CatalogError && error.code === "duplicate-message-id",
		);

		const pending = h.cat.getPendingInbox("worker-1");
		assert.equal(pending.length, 1);
		assert.equal(pending[0].state, "queued");
		assert.equal(pending[0].text, "alpha");

		const accepted = h.cat.markInboxAccepted("m1");
		assert.equal(accepted.duplicate, false);
		assert.equal(accepted.state, "accepted");
		assert.equal(h.cat.getInbox("worker-1")[0].state, "accepted");
		assert.equal(typeof h.cat.getInbox("worker-1")[0].acceptedAt, "string");
		const acceptedAgain = h.cat.markInboxAccepted("m1");
		assert.equal(acceptedAgain.duplicate, true);

		const consumed = h.cat.markInboxConsumed("m1");
		assert.equal(consumed.duplicate, false);
		assert.equal(consumed.state, "consumed");
		assert.equal(h.cat.getPendingInbox("worker-1").length, 0);
		const all = h.cat.getInbox("worker-1");
		assert.equal(all.length, 1);
		assert.equal(all[0].state, "consumed");
		assert.equal(typeof all[0].consumedAt, "string");
		const consumedAgain = h.cat.markInboxConsumed("m1");
		assert.equal(consumedAgain.duplicate, true);
		assert.equal(h.cat.readEvents().length, 4, "registered + queued + accepted + consumed");

		const events = h.cat.readEvents();
		const queuedEvent = events.find((event) => event.event === "inbox-queued");
		const consumedEvent = events.find((event) => event.event === "inbox-consumed");
		assert.equal(queuedEvent.inbox.text, "alpha");
		assert.equal("text" in consumedEvent.inbox, false, "inbox body lives only in the queued event");

		assert.throws(
			() => h.cat.markInboxConsumed("missing"),
			(error) => error.code === "not-found",
		);

		// Auto-generated messageIds are unique and deduped by the event source.
		const a = h.cat.queueInbox({ alias: "worker-1", text: "auto 1" });
		const b = h.cat.queueInbox({ alias: "worker-1", text: "auto 2" });
		assert.notEqual(a.messageId, b.messageId);
		assert.equal(h.cat.getPendingInbox("worker-1").length, 2);

		// Notification ledger dedupe and pending -> delivered.
		const p = h.cat.markNotificationPending({ alias: "worker-1", runId: "run-x", summary: "done" });
		assert.equal(p.duplicate, false);
		assert.equal(p.deliveryId, "run-x");
		const p2 = h.cat.markNotificationPending({ alias: "worker-1", runId: "run-x", summary: "done" });
		assert.equal(p2.duplicate, true);
		assert.equal(h.cat.getPendingNotifications().length, 1);
		const d = h.cat.markNotificationDelivered("run-x", { deliveredEntryId: "e1" });
		assert.equal(d.duplicate, false);
		assert.equal(d.state, "delivered");
		const d2 = h.cat.markNotificationDelivered("run-x");
		assert.equal(d2.duplicate, true);
		assert.equal(h.cat.getPendingNotifications().length, 0);
		assert.equal(h.cat.getNotifications({ state: "delivered" }).length, 1);
		assert.throws(
			() => h.cat.markNotificationDelivered("never"),
			(error) => error.code === "not-found",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("catalog merges by machineId/runId, lists/gets/filters agents, and hides old tree/owner history", () => {
	const fx = makeFixture("cat-merge-");
	try {
		const h = makeHarness(fx, { treeId: "tree-merge" });
		registerWorker(h.cat, "worker-1", "wm-1", { label: "A" });
		registerWorker(h.cat, "worker-2", "wm-2", { label: "B" });
		h.cat.registerAgent({ alias: "thinker-1", machineId: "tm-1", role: "thinker", route: ROUTE });
		h.cat.registerAgent({
			alias: "discuss-1",
			machineId: "dm-1",
			role: "discuss",
			route: ROUTE,
			title: "Side",
		});

		assert.equal(h.cat.listAgents().length, 4);
		assert.deepEqual(
			h.cat.listAgents({ role: "worker" }).map((agent) => agent.alias),
			["worker-1", "worker-2"],
		);
		assert.equal(h.cat.listAgents({ status: "registered" }).length, 4);
		assert.equal(h.cat.getAgent("worker-1").machineId, "wm-1");
		assert.equal(h.cat.getAgent("worker-1").label, "A");
		assert.equal(h.cat.getAgentByMachineId("wm-2").alias, "worker-2");
		assert.equal(h.cat.getAgent("unknown-1"), null);
		assert.throws(
			() => h.cat.listAgents({ role: "eyes" }),
			(error) => error.code === "invalid-role",
		);

		h.cat.recordStarted({
			alias: "worker-1",
			runId: "run1",
			dispatchId: "d1",
			branchAnchor: "b1",
			sessionState: "materialized",
		});
		let agent = h.cat.getAgent("worker-1");
		assert.equal(agent.status, "running");
		assert.equal(agent.currentRunId, "run1");
		assert.equal(agent.runs.run1.status, "started");
		assert.equal(agent.runs.run1.dispatchId, "d1");
		assert.equal(agent.runs.run1.branchAnchor, "b1");

		h.cat.recordSettled({
			alias: "worker-1",
			runId: "run1",
			outcome: { hostStatus: "completed", verdict: "ok", runUsageDelta: { output: 5 } },
			sessionState: "materialized",
		});
		agent = h.cat.getAgent("worker-1");
		assert.equal(agent.status, "idle");
		assert.equal(agent.outcome.verdict, "ok");
		assert.equal(agent.outcome.hostStatus, "completed");
		assert.equal(agent.runs.run1.status, "settled");
		assert.equal(typeof agent.runs.run1.startedAt, "string");
		assert.equal(typeof agent.runs.run1.settledAt, "string");
		assert.equal(agent.sessionState, "materialized");

		// Second run merges without losing the first run record.
		h.cat.recordStarted({ alias: "worker-1", runId: "run2" });
		h.cat.recordSettled({
			alias: "worker-1",
			runId: "run2",
			outcome: { hostStatus: "error", verdict: "needs_revision" },
		});
		agent = h.cat.getAgent("worker-1");
		assert.equal(agent.status, "failed");
		assert.equal(agent.runs.run1.status, "settled");
		assert.equal(agent.runs.run2.status, "settled");
		assert.equal(agent.runs.run2.outcome.verdict, "needs_revision");
		assert.equal(agent.outcome.verdict, "needs_revision");

		h.cat.recordStarted({ alias: "worker-2", runId: "runA" });
		assert.deepEqual(
			h.cat.listAgents({ role: "worker", status: "running" }).map((x) => x.alias),
			["worker-2"],
		);

		// Branch/fork: old tree and old ownerGeneration entries are history only.
		const oldTreeEvent = makeEvent({
			eventId: "old-tree-reg",
			treeId: "tree-old",
			ownerGeneration: 1,
			alias: "worker-1",
			machineId: "old-m",
		});
		const oldTreeInbox = makeEvent({
			eventId: "old-tree-inbox",
			event: "inbox-queued",
			treeId: "tree-old",
			ownerGeneration: 1,
			alias: "worker-1",
			machineId: "old-m",
			extra: {
				inbox: { messageId: "old-msg", text: "old inbox", createdAt: "2026-01-01T00:00:00.000Z", state: "queued" },
			},
		});
		const oldOwnerEvent = makeEvent({
			eventId: "old-owner-reg",
			treeId: "tree-current",
			ownerGeneration: 1,
			alias: "worker-1",
			machineId: "prev-m",
		});
		const oldOwnerOnly = makeEvent({
			eventId: "old-owner-rev",
			treeId: "tree-current",
			ownerGeneration: 1,
			alias: "reviewer-1",
			machineId: "prev-rev",
			role: "reviewer",
		});
		const historyEntries = [oldTreeEvent, oldTreeInbox, oldOwnerEvent, oldOwnerOnly].map((data) => ({
			type: "custom",
			customType: "subagent-catalog",
			data,
		}));
		const histories = [];
		const current = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-current",
			ownerGeneration: 2,
			materialized: () => true,
			appendEntry: (customType, data) => histories.push({ type: "custom", customType, data }),
			readParentCatalogEntries: () => [...historyEntries, ...histories],
		});
		registerWorker(current, "worker-1", "new-m", { label: "current" });
		current.queueInbox({ alias: "worker-1", messageId: "new-msg", text: "new inbox" });

		const operativeAgents = current.listAgents();
		assert.equal(operativeAgents.length, 1);
		assert.equal(operativeAgents[0].alias, "worker-1");
		assert.equal(operativeAgents[0].machineId, "new-m");
		assert.equal(operativeAgents[0].operative, true);
		assert.equal(current.getAgent("worker-1").machineId, "new-m");
		assert.equal(current.getAgent("reviewer-1"), null, "old tree alias is not an operative candidate");

		const withHistory = current.listAgents({ includeHistory: true });
		assert.equal(withHistory.length, 4);
		assert.equal(withHistory.filter((x) => !x.operative).length, 3);
		assert.equal(current.getAgent("worker-1", { includeHistory: true }).machineId, "new-m");
		assert.equal(current.getAgent("reviewer-1", { includeHistory: true }).operative, false);

		assert.deepEqual(
			current.getInbox("worker-1").map((item) => item.messageId),
			["new-msg"],
		);
		assert.deepEqual(
			current
				.getInbox("worker-1", { includeHistory: true })
				.map((item) => item.messageId)
				.sort(),
			["new-msg", "old-msg"],
		);
		const operativeEvents = filterOperativeEvents(current.readEvents(), {
			treeId: "tree-current",
			ownerGeneration: 2,
		});
		assert.equal(operativeEvents.length, 2, "current registered + current inbox only");

		assert.throws(
			() => current.appendEvent(makeEvent({ eventId: "bad-tree", treeId: "tree-old", ownerGeneration: 2 })),
			(error) => error.code === "tree-mismatch",
		);
		assert.throws(
			() => current.appendEvent(makeEvent({ eventId: "bad-owner", treeId: "tree-current", ownerGeneration: 1 })),
			(error) => error.code === "owner-mismatch",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("invalid events and corrupt journals/parent entries/migration markers fail closed", () => {
	const fx = makeFixture("cat-invalid-");
	try {
		const h = makeHarness(fx, { treeId: "tree-invalid" });
		const valid = makeEvent({ eventId: "evt-1", treeId: "tree-invalid", ownerGeneration: 1 });

		const badCases = [
			[{ ...valid, v: 1 }, /\.v:/],
			[{ ...valid, eventId: "" }, /eventId/],
			[{ ...valid, event: "bogus" }, /event:/],
			[{ ...valid, treeId: "" }, /treeId/],
			[{ ...valid, ownerGeneration: 0 }, /ownerGeneration/],
			[{ ...valid, agent: { ...valid.agent, role: "eyes" } }, /role/],
			[{ ...valid, agent: { ...valid.agent, alias: "worker-x" } }, /alias/],
			[{ ...valid, agent: { ...valid.agent, machineId: "../x" } }, /machineId/],
			[{ ...valid, eventId: "s1", event: "started" }, /runId/],
			[{ ...valid, eventId: "s2", event: "settled", runId: "r1" }, /outcome/],
			[{ ...valid, eventId: "i1", event: "inbox-queued" }, /inbox/],
			[{ ...valid, eventId: "i2", event: "inbox-queued", inbox: { messageId: "m1" } }, /inbox\.text/],
			[{ ...valid, eventId: "n1", event: "notification-pending", notification: {} }, /deliveryId/],
		];
		for (const [event, pattern] of badCases) {
			assert.throws(
				() => h.cat.appendEvent(event),
				(error) => error instanceof CatalogError && error.code === "invalid-event" && pattern.test(error.message),
			);
		}
		assert.equal(existsSync(h.cat.journalPath), false, "no invalid event was written");

		// Idempotent eventId: identical replay is a duplicate; conflicting content fails.
		const first = h.cat.appendEvent(valid);
		assert.equal(first.duplicate, false);
		const again = h.cat.appendEvent(valid);
		assert.equal(again.duplicate, true);
		assert.throws(
			() =>
				h.cat.appendEvent({
					...valid,
					agent: { ...valid.agent, label: "changed" },
				}),
			(error) => error.code === "duplicate-event-conflict",
		);

		// Corrupt journal JSON fails closed with an explicit error.
		writeFileSync(h.cat.journalPath, "{broken json\n");
		assert.throws(
			() => h.cat.readEvents(),
			(error) => error.code === "corrupt-journal",
		);
		writeFileSync(h.cat.journalPath, `${JSON.stringify({ ...valid, v: 1 })}\n`);
		assert.throws(
			() => h.cat.readEvents(),
			(error) => error.code === "corrupt-journal",
		);

		// Corrupt parent catalog entry fails closed.
		const brokenParent = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-parent-bad",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [{ type: "custom", customType: "subagent-catalog", data: { v: 1 } }],
		});
		assert.throws(
			() => brokenParent.readEvents(),
			(error) => error.code === "invalid-event",
		);

		// Duplicate eventId with conflicting content across parent entries fails closed.
		const dupEvent = makeEvent({ eventId: "dup", treeId: "tree-dup", ownerGeneration: 1 });
		const dupParent = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-dup",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [
				{ type: "custom", customType: "subagent-catalog", data: dupEvent },
				{
					type: "custom",
					customType: "subagent-catalog",
					data: { ...dupEvent, agent: { ...dupEvent.agent, label: "other" } },
				},
			],
		});
		assert.throws(
			() => dupParent.readEvents(),
			(error) => error.code === "duplicate-event-conflict",
		);

		// Corrupt migration marker fails closed.
		const markerCat = makeHarness(fx, { treeId: "tree-marker" }).cat;
		writeFileSync(markerCat.migrationMarkerPath, "{nope");
		assert.throws(
			() => markerCat.getMigrationInfo(),
			(error) => error.code === "corrupt-migration",
		);

		// Migration conflict between journal and parent fails closed and keeps journal.
		const hConflict = makeHarness(fx, { treeId: "tree-conflict" });
		registerWorker(hConflict.cat, "worker-1", "wm-c");
		const journalEvent = hConflict.cat.readEvents()[0];
		hConflict.parentEntries.push({
			type: "custom",
			customType: "subagent-catalog",
			data: { ...journalEvent, agent: { ...journalEvent.agent, label: "conflicting" } },
		});
		hConflict.materializedRef.value = true;
		assert.throws(
			() => hConflict.cat.migrateIfNeeded(),
			(error) => error.code === "duplicate-event-conflict",
		);
		assert.equal(existsSync(hConflict.cat.journalPath), true, "journal is retained on failed migration");
		assert.equal(hConflict.cat.isMigrated(), false);
	} finally {
		cleanupFixture(fx);
	}
});

test("canonical JSON is stable and event validation returns structured results", () => {
	assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
	assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
	assert.equal(canonicalJson({ a: [3, { z: undefined, y: true }], b: null }), '{"a":[3,{"y":true}],"b":null}');
	assert.equal(canonicalJson("x"), '"x"');
	assert.equal(canonicalJson(undefined), "null");
	assert.notEqual(canonicalJson({ a: 1, b: 2 }), canonicalJson({ a: 2, b: 1 }));

	const fx = makeFixture("cat-validate-");
	try {
		const valid = makeEvent({ eventId: "v1", treeId: "tree-v", ownerGeneration: 1 });
		const result = validateCatalogEvent(valid);
		assert.equal(result.ok, true);
		assert.deepEqual(result.event, valid);
		valid.agent.label = "mutated";
		assert.equal(result.event.agent.label, "old", "validated event is a defensive copy");
		const bad = validateCatalogEvent({
			...makeEvent({ eventId: "v2", treeId: "tree-v", ownerGeneration: 1 }),
			v: 1,
		});
		assert.equal(bad.ok, false);
		assert.match(bad.error, /\.v:/);
		assert.equal(validateCatalogEvent(null).ok, false);
		assert.equal(validateCatalogEvent("not-an-event").ok, false);
	} finally {
		cleanupFixture(fx);
	}
});

test("unknown event fields are rejected fail-closed", () => {
	const fx = makeFixture("cat-unknown-");
	try {
		const h = makeHarness(fx, { treeId: "tree-unknown" });
		const withExtra = {
			...makeEvent({ eventId: "u1", treeId: "tree-unknown", ownerGeneration: 1 }),
			unexpected: true,
		};
		assert.throws(
			() => h.cat.appendEvent(withExtra),
			(error) =>
				error instanceof CatalogError &&
				error.code === "invalid-event" &&
				/unexpected|unknown/i.test(error.message),
		);
		const nested = makeEvent({ eventId: "u2", treeId: "tree-unknown", ownerGeneration: 1 });
		nested.agent = { ...nested.agent, unexpected: "nested" };
		assert.throws(
			() => h.cat.appendEvent(nested),
			(error) => error instanceof CatalogError && error.code === "invalid-event",
		);
		assert.equal(existsSync(h.cat.journalPath), false, "no unknown-field event is written");
	} finally {
		cleanupFixture(fx);
	}
});

test("session JSONL parser tolerates blank/CRLF lines and fails closed on corrupt input", () => {
	const fx = makeFixture("cat-jsonl-");
	try {
		const missing = path.join(fx.base, "missing.jsonl");
		assert.deepEqual(readSessionEntries(missing), []);
		const file = path.join(fx.base, "session.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", id: "s1" })}\r\n\r\n${JSON.stringify({
				type: "message",
				message: { role: "tool", content: "x" },
			})}\n`,
		);
		assert.equal(readSessionEntries(file).length, 2);
		assert.equal(isSessionFileMaterialized(file), false);
		writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: "ok" } })}\n`);
		assert.equal(isSessionFileMaterialized(file), true);
		writeFileSync(
			file,
			`null\n${JSON.stringify({ type: "message", message: "bad" })}\n${JSON.stringify({
				type: "custom",
				customType: "subagent-catalog",
				data: {},
			})}\n`,
		);
		assert.equal(isSessionFileMaterialized(file), false);
		writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "user" } })}\n{broken\n`);
		assert.throws(
			() => readSessionEntries(file),
			(error) => error instanceof CatalogError && error.code === "corrupt-session",
		);
		assert.throws(
			() => isSessionFileMaterialized(file),
			(error) => error.code === "corrupt-session",
		);
		assert.throws(
			() => extractCatalogEventsFromEntries("no"),
			(error) => error.code === "invalid-parent-entries",
		);
		assert.throws(
			() => extractCatalogEventsFromEntries([null]),
			(error) => error.code === "invalid-parent-entry",
		);
		assert.deepEqual(extractCatalogEventsFromEntries([{ type: "custom", customType: "other", data: {} }]), []);
	} finally {
		cleanupFixture(fx);
	}
});

test("materialization reasons and append availability fail closed", () => {
	const fx = makeFixture("cat-reasons-");
	try {
		const h = makeHarness(fx, { treeId: "tree-reasons" });
		assert.equal(h.cat.isMigrated(), false);
		assert.equal(h.cat.getMigrationInfo(), null);
		const notMaterialized = h.cat.migrateIfNeeded();
		assert.deepEqual(
			{
				migrated: notMaterialized.migrated,
				alreadyMigrated: notMaterialized.alreadyMigrated,
				reason: notMaterialized.reason,
			},
			{ migrated: false, alreadyMigrated: false, reason: "not-materialized" },
		);
		registerWorker(h.cat, "worker-1", "wm-1");

		const noAppend = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-noappend",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [],
		});
		const noJournal = noAppend.migrateIfNeeded();
		assert.equal(noJournal.migrated, false);
		assert.equal(noJournal.reason, "no-journal");

		const noAppendSame = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-reasons",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [],
		});
		assert.throws(
			() => noAppendSame.migrateIfNeeded(),
			(error) => error.code === "append-unavailable",
		);
		assert.equal(existsSync(noAppendSame.journalPath), true);
		assert.throws(
			() => noAppendSame.queueInbox({ alias: "worker-1", text: "x" }),
			(error) => error.code === "append-unavailable",
		);

		const appended = [];
		const okCat = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-reasons",
			ownerGeneration: 1,
			materialized: () => true,
			appendEntry: (customType, data) => appended.push({ customType, data }),
			readParentCatalogEntries: () => appended,
		});
		const queued = okCat.queueInbox({ alias: "worker-1", messageId: "m1", text: "x" });
		assert.equal(queued.source, "parent");
		assert.equal(queued.customType, "subagent-catalog");
		assert.equal(existsSync(okCat.journalPath), false);
		assert.equal(okCat.isMigrated(), true);
		assert.equal(okCat.readEvents().length, 2);
	} finally {
		cleanupFixture(fx);
	}
});

test("projection state machine rejects conflicts and projects failed states", () => {
	const fx = makeFixture("cat-state-");
	try {
		const h = makeHarness(fx, { treeId: "tree-state" });
		registerWorker(h.cat, "worker-1", "wm-1");
		h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "x" });
		h.cat.markInboxConsumed("m1");
		const acceptedAfterConsumed = h.cat.markInboxAccepted("m1");
		assert.equal(acceptedAfterConsumed.duplicate, true);
		assert.equal(acceptedAfterConsumed.state, "consumed");
		assert.equal(h.cat.getInbox("worker-1")[0].state, "consumed");

		h.cat.recordStarted({ alias: "worker-1", runId: "r1" });
		h.cat.recordSettled({
			alias: "worker-1",
			runId: "r1",
			outcome: { hostStatus: "completed" },
			sessionState: "lost",
		});
		assert.equal(h.cat.getAgent("worker-1").status, "failed");
		h.cat.recordStarted({ alias: "worker-1", runId: "r2" });
		h.cat.recordSettled({ alias: "worker-1", runId: "r2", outcome: { hostStatus: "error" } });
		assert.equal(h.cat.getAgent("worker-1").status, "failed");
		h.cat.recordStarted({ alias: "worker-1", runId: "r3", sessionState: "materialized" });
		h.cat.recordSettled({
			alias: "worker-1",
			runId: "r3",
			outcome: { hostStatus: "completed", verdict: "ok" },
			sessionState: "materialized",
		});
		assert.equal(h.cat.getAgent("worker-1").status, "idle");

		h.cat.markNotificationPending({ alias: "worker-1", runId: "rx", summary: "s" });
		const conflict = makeEvent({
			eventId: "np-conflict",
			event: "notification-pending",
			treeId: "tree-state",
			ownerGeneration: 1,
			extra: { notification: { deliveryId: "rx", state: "pending", runId: "other" } },
		});
		assert.throws(
			() => h.cat.appendEvent(conflict),
			(error) => error.code === "duplicate-delivery",
		);

		const parentA = makeEvent({
			eventId: "a1",
			treeId: "tree-conf",
			ownerGeneration: 1,
			alias: "worker-1",
			machineId: "m1",
		});
		const parentAlias = makeEvent({
			eventId: "a2",
			treeId: "tree-conf",
			ownerGeneration: 1,
			alias: "worker-2",
			machineId: "m1",
		});
		const aliasCat = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-conf",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [
				{ type: "custom", customType: "subagent-catalog", data: parentA },
				{ type: "custom", customType: "subagent-catalog", data: parentAlias },
			],
		});
		assert.throws(
			() => aliasCat.listAgents(),
			(error) => error.code === "alias-conflict",
		);

		const badAccept = makeEvent({
			eventId: "bad-acc",
			event: "inbox-accepted",
			treeId: "tree-bad-inbox",
			ownerGeneration: 1,
			extra: { inbox: { messageId: "missing", state: "accepted" } },
		});
		const badInboxCat = new SubagentCatalog({
			agentDir: fx.agent,
			treeId: "tree-bad-inbox",
			ownerGeneration: 1,
			materialized: () => true,
			readParentCatalogEntries: () => [{ type: "custom", customType: "subagent-catalog", data: badAccept }],
		});
		assert.throws(
			() => badInboxCat.listAgents(),
			(error) => error.code === "corrupt-inbox",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("catalog only writes pending state and treats tree-state files as read-only", () => {
	const fx = makeFixture("cat-readonly-");
	try {
		const treeDir = path.join(fx.agent, "physgo", "subagents", "trees", "tree-iso");
		mkdirSync(path.join(treeDir, "live"), { recursive: true });
		mkdirSync(path.join(treeDir, "slots"), { recursive: true });
		const liveFile = path.join(treeDir, "live", "worker-1.json");
		writeFileSync(liveFile, '{"status":"running"}\n');
		const slotFile = path.join(treeDir, "slots", "m1.json");
		writeFileSync(slotFile, '{"machineId":"m1"}\n');
		const h = makeHarness(fx, { treeId: "tree-iso" });
		registerWorker(h.cat, "worker-1", "wm-1");
		h.cat.queueInbox({ alias: "worker-1", messageId: "m1", text: "hi" });
		assert.equal(readFileSync(liveFile, "utf8"), '{"status":"running"}\n');
		assert.equal(readFileSync(slotFile, "utf8"), '{"machineId":"m1"}\n');
		assert.deepEqual(readdirSync(path.join(treeDir, "live")), ["worker-1.json"]);
		assert.deepEqual(readdirSync(path.join(treeDir, "slots")), ["m1.json"]);
		assert.equal(statSync(h.cat.pendingDir).mode & 0o777, 0o700);
	} finally {
		cleanupFixture(fx);
	}
});

test("catalog constructor and option validation fail closed", () => {
	const fx = makeFixture("cat-edge-");
	try {
		const base = { agentDir: fx.agent, treeId: "tree-edge", ownerGeneration: 1 };
		assert.throws(
			() => new SubagentCatalog(null),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, agentDir: " " }),
			(error) => error.code === "invalid-path",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, treeId: "../x" }),
			(error) => error.code === "invalid-path",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, ownerGeneration: 0 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, sessionFile: "" }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, appendEntry: 5 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, readParentCatalogEntries: 5 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, materialized: 5 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, now: 5 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => new SubagentCatalog({ ...base, pi: {} }),
			(error) => error.code === "invalid-options",
		);
		const badParent = new SubagentCatalog({ ...base, readParentCatalogEntries: () => "no" });
		assert.throws(
			() => badParent.readEvents(),
			(error) => error.code === "invalid-parent-entries",
		);
		const cat = new SubagentCatalog({ ...base, readParentCatalogEntries: () => [] });
		assert.throws(
			() => cat.getAgent(""),
			(error) => error.code === "invalid-alias",
		);
		assert.throws(
			() => cat.getAgentByMachineId("../x"),
			(error) => error.code === "invalid-path",
		);
		assert.throws(
			() => cat.getInbox(""),
			(error) => error.code === "invalid-alias",
		);

		const h = makeHarness(fx, { treeId: "tree-marker-fields" });
		writeFileSync(
			h.cat.migrationMarkerPath,
			JSON.stringify({
				schemaVersion: 1,
				treeId: "other",
				migrated: true,
				migratedAt: "x",
				eventCount: 0,
				replayed: 0,
				skipped: 0,
			}),
		);
		assert.throws(
			() => h.cat.getMigrationInfo(),
			(error) => error.code === "corrupt-migration",
		);
		writeFileSync(
			h.cat.migrationMarkerPath,
			JSON.stringify({
				schemaVersion: 1,
				treeId: "tree-marker-fields",
				migrated: true,
				migratedAt: "x",
				eventCount: "0",
				replayed: 0,
				skipped: 0,
			}),
		);
		assert.throws(
			() => h.cat.getMigrationInfo(),
			(error) => error.code === "corrupt-migration",
		);
	} finally {
		cleanupFixture(fx);
	}
});
