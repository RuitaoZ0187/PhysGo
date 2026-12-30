import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDialogBroker, DEFAULT_MAX_QUEUE, isActionAllowedForKind } from "../src/dialog-broker.ts";
import {
	type ConfirmKeyGuardEvent,
	compareDialogPriority,
	createConfirmKeyGuard,
	DIALOG_KINDS,
	DIALOG_PRIORITY,
	type DialogAction,
	type DialogKind,
	dialogPriority,
	isDialogAction,
	isDialogKind,
	isPointerInert,
	pointerPolicy,
	requiresSingleUse,
	sortRequestsByDialogPriority,
} from "../src/dialog-contract.ts";

function makeClock(start = 1000) {
	let value = start;
	return {
		now: () => value,
		get: () => value,
		set(next: number) {
			value = next;
		},
		advance(delta: number) {
			value += delta;
		},
	};
}

function makeRequest(overrides: Record<string, unknown> = {}) {
	const kind = (overrides.kind ?? "approval") as "approval" | "question" | "confirm" | "settings" | "picker";
	const singleUse = overrides.singleUse !== undefined ? overrides.singleUse : requiresSingleUse(kind);
	return {
		requestId: "r1",
		kind,
		sessionId: "s1",
		createdAt: 1000,
		singleUse,
		payload: { tool: "write", target: "notes.md" },
		...overrides,
	};
}

function makeBroker(options: Record<string, unknown> = {}) {
	const clock = makeClock(1000);
	const broker = createDialogBroker({
		now: clock.now,
		sessionId: "s1",
		...options,
	});
	return { broker, clock };
}

function keyEvent(overrides: Record<string, unknown> = {}) {
	return {
		keyId: "Enter",
		isRepeat: false,
		isRelease: false,
		now: 1001,
		...overrides,
	};
}

type OkOutcome<T> = Extract<T, { readonly ok: true }>;
type RejectedOutcome<T> = Extract<T, { readonly ok: false }>;

function assertOkOutcome<T extends { readonly ok: boolean }>(
	outcome: T,
	message?: string,
): asserts outcome is OkOutcome<T> {
	assert.equal(outcome.ok, true, message);
}

function assertRejectedOutcome<T extends { readonly ok: boolean }>(
	outcome: T,
	message?: string,
): asserts outcome is RejectedOutcome<T> {
	assert.equal(outcome.ok, false, message);
}

function rejectedCode<T extends { readonly ok: boolean }>(outcome: T): string {
	assertRejectedOutcome(outcome);
	return (outcome as unknown as { readonly code: string }).code;
}

function assertPresent<T>(value: T | null | undefined, message?: string): asserts value is T {
	assert.ok(value !== null && value !== undefined, message);
}

// ---------------------------------------------------------------------------
// Contract: kind / priority / pointer / key guard
// ---------------------------------------------------------------------------

test("contract: kinds, priority order and stable sorting helper are pure", () => {
	assert.deepEqual([...DIALOG_KINDS], ["approval", "question", "confirm", "settings", "picker"]);
	assert.equal(dialogPriority("approval"), 5);
	assert.equal(dialogPriority("question"), 4);
	assert.equal(dialogPriority("confirm"), 3);
	assert.equal(dialogPriority("settings"), 2);
	assert.equal(dialogPriority("picker"), 1);
	assert.deepEqual(DIALOG_PRIORITY, {
		approval: 5,
		question: 4,
		confirm: 3,
		settings: 2,
		picker: 1,
	});
	assert.ok(dialogPriority("approval") > dialogPriority("question"));
	assert.ok(dialogPriority("question") > dialogPriority("confirm"));
	assert.ok(dialogPriority("confirm") > dialogPriority("settings"));
	assert.ok(dialogPriority("settings") > dialogPriority("picker"));
	assert.equal(compareDialogPriority("approval", "picker") < 0, true);

	assert.equal(isDialogKind("approval"), true);
	assert.equal(isDialogKind("bogus"), false);
	assert.equal(isDialogAction("approve"), true);
	assert.equal(isDialogAction("launch"), false);
	assert.equal(requiresSingleUse("approval"), true);
	assert.equal(requiresSingleUse("question"), true);
	assert.equal(requiresSingleUse("confirm"), true);
	assert.equal(requiresSingleUse("settings"), false);
	assert.equal(requiresSingleUse("picker"), false);

	const input: { id: string; kind: DialogKind }[] = [
		{ id: "p1", kind: "picker" },
		{ id: "c1", kind: "confirm" },
		{ id: "c2", kind: "confirm" },
		{ id: "a1", kind: "approval" },
		{ id: "q1", kind: "question" },
	];
	const sorted = sortRequestsByDialogPriority(input);
	assert.deepEqual(
		sorted.map((entry) => entry.id),
		["a1", "q1", "c1", "c2", "p1"],
	);
	// input order untouched
	assert.deepEqual(
		input.map((entry) => entry.id),
		["p1", "c1", "c2", "a1", "q1"],
	);
});

test("contract: pointer policy makes approval/confirm inert and never allows mouse submit", () => {
	for (const kind of DIALOG_KINDS) {
		const policy = pointerPolicy(kind);
		assert.equal(policy.submit, false, `${kind} must never submit by mouse`);
	}
	assert.deepEqual(pointerPolicy("approval"), { select: false, submit: false });
	assert.deepEqual(pointerPolicy("confirm"), { select: false, submit: false });
	assert.equal(isPointerInert("approval"), true);
	assert.equal(isPointerInert("confirm"), true);

	for (const kind of ["question", "settings", "picker"] as const) {
		assert.deepEqual(pointerPolicy(kind), { select: true, submit: false });
		assert.equal(isPointerInert(kind), false);
	}
	// unknown kind fails closed to inert
	assert.equal(isPointerInert("unknown-kind" as unknown as DialogKind), true);
});

test("contract: key guard accepts only one fresh post-open keydown", () => {
	const guard = createConfirmKeyGuard();
	assert.equal(guard.arm("req-1", 1000), true);
	assert.equal(guard.isArmed("req-1"), true);

	// same millisecond as open is a stale/trigger keydown
	assert.equal(guard.check("req-1", keyEvent({ now: 1000 })), false);
	// earlier than open
	assert.equal(guard.check("req-1", keyEvent({ now: 999 })), false);
	// fresh keydown after open passes exactly once
	assert.equal(guard.check("req-1", keyEvent({ now: 1001 })), true);
	assert.equal(guard.isArmed("req-1"), false);
	// single-use: subsequent keydowns never confirm again
	assert.equal(guard.check("req-1", keyEvent({ now: 1002 })), false);
	assert.equal(guard.check("req-1", keyEvent({ now: 1003 })), false);
});

test("contract: key guard rejects repeat, release, pre-arm and stale same-ms keydowns", () => {
	const guard = createConfirmKeyGuard();

	// keydown before arm() is rejected and does not arm anything
	assert.equal(guard.check("req-1", keyEvent({ now: 1001 })), false);
	assert.equal(guard.isArmed(), false);

	assert.equal(guard.arm("req-1", 1000), true);
	// long-press auto repeats
	assert.equal(guard.check("req-1", keyEvent({ keyId: "Enter", isRepeat: true, isRelease: false, now: 1001 })), false);
	assert.equal(guard.check("req-1", keyEvent({ keyId: "Enter", isRepeat: true, isRelease: false, now: 1002 })), false);
	// key release of the triggering key
	assert.equal(guard.check("req-1", keyEvent({ keyId: "Enter", isRepeat: false, isRelease: true, now: 1003 })), false);
	// same-ms / earlier old keydowns
	assert.equal(guard.check("req-1", keyEvent({ now: 1000 })), false);
	assert.equal(guard.check("req-1", keyEvent({ now: 999 })), false);
	// missing flags fail closed
	assert.equal(
		guard.check("req-1", { keyId: "Enter", isRelease: false, now: 1004 } as unknown as ConfirmKeyGuardEvent),
		false,
	);
	// still armed after all rejections; a genuinely fresh keydown passes once
	assert.equal(guard.check("req-1", keyEvent({ now: 1005 })), true);
	assert.equal(guard.check("req-1", keyEvent({ now: 1006 })), false);
});

test("contract: key guard rejects keydown before arming and isolates re-armed requests", () => {
	const clock = makeClock(120);
	const guard = createConfirmKeyGuard({ now: clock.now });
	// openedAt=100, but arm() actually happens at synthetic time 120
	assert.equal(guard.arm("req-1", 100), true);
	// after openedAt but before arming -> rejected
	assert.equal(guard.check("req-1", keyEvent({ now: 110 })), false);
	assert.equal(guard.check("req-1", keyEvent({ now: 119 })), false);
	// fresh after arming passes
	assert.equal(guard.check("req-1", keyEvent({ now: 121 })), true);

	// re-arming a new dialog invalidates the old request id
	assert.equal(guard.arm("req-2", 200), true);
	assert.equal(guard.check("req-1", keyEvent({ now: 300 })), false);
	assert.equal(guard.check("req-2", keyEvent({ now: 200 })), false);
	assert.equal(guard.check("req-2", keyEvent({ now: 201 })), true);
	assert.equal(guard.check("req-2", keyEvent({ now: 202 })), false);

	// disarm drops armed state; invalid arm fails closed
	assert.equal(guard.arm("req-3", 300), true);
	assert.equal(guard.disarm("wrong-id"), false);
	assert.equal(guard.isArmed("req-3"), true);
	assert.equal(guard.disarm("req-3"), true);
	assert.equal(guard.check("req-3", keyEvent({ now: 400 })), false);
	assert.equal(guard.arm("", 500), false);
	assert.equal(guard.arm("req-4", Number.NaN), false);
});

test("contract: key guard uses injected clock when event.now is omitted", () => {
	const clock = makeClock(5000);
	const guard = createConfirmKeyGuard({ now: clock.now });
	assert.equal(guard.arm("req-1", 5000), true);
	clock.advance(1);
	assert.equal(
		guard.check("req-1", {
			keyId: "Enter",
			isRepeat: false,
			isRelease: false,
		}),
		true,
	);
});

// ---------------------------------------------------------------------------
// Broker: submit / priority / queue / validation / session / expiry / settle
// ---------------------------------------------------------------------------

test("broker: first request is active, later requests queue by priority then FIFO", () => {
	const { broker } = makeBroker();

	const q1 = broker.submit(makeRequest({ requestId: "q1", kind: "question" }));
	assertOkOutcome(q1);
	assert.equal(q1.status, "active");
	assert.equal(q1.position, 1);
	assert.equal(q1.totalActive, 1);
	assert.equal(q1.queueLength, 0);

	const c1 = broker.submit(makeRequest({ requestId: "c1", kind: "confirm" }));
	assert.equal(c1.status, "queued");
	assert.equal(c1.position, 2);
	assert.equal(c1.totalActive, 2);

	const p1 = broker.submit(makeRequest({ requestId: "p1", kind: "picker" }));
	assert.equal(p1.status, "queued");
	assert.equal(p1.position, 3);

	// approval jumps ahead of lower priority queued items but does not preempt active
	const a1 = broker.submit(makeRequest({ requestId: "a1", kind: "approval" }));
	assert.equal(a1.status, "queued");
	assert.equal(a1.position, 2);
	assert.equal(a1.totalActive, 4);

	// same priority keeps FIFO after existing confirm
	const c2 = broker.submit(makeRequest({ requestId: "c2", kind: "confirm" }));
	assert.equal(c2.status, "queued");
	assert.equal(c2.position, 4);

	const s1 = broker.submit(makeRequest({ requestId: "s1", kind: "settings" }));
	assert.equal(s1.status, "queued");

	let snap = broker.getSnapshot();
	assertPresent(snap.active);
	assert.equal(snap.active.requestId, "q1");
	assert.deepEqual(
		snap.queued.map((req) => req.requestId),
		["a1", "c1", "c2", "s1", "p1"],
	);
	assert.equal(snap.totalActive, 6);
	assert.equal(snap.position, 1);
	assert.equal(snap.epoch, 0);
	assert.equal(snap.sessionId, "s1");

	// settle active question; next is approval
	const settledQ1 = broker.settle({ requestId: "q1", action: "choose", optionId: "A" });
	assertOkOutcome(settledQ1);
	assert.equal(settledQ1.nextActive?.requestId, "a1");
	assert.equal(broker.getSnapshot().active?.requestId, "a1");

	const settledA1 = broker.settle({ requestId: "a1", action: "approve" });
	assertOkOutcome(settledA1);
	assert.equal(settledA1.nextActive?.requestId, "c1");

	const settledC1 = broker.settle({ requestId: "c1", action: "confirm" });
	assertOkOutcome(settledC1);
	assert.equal(settledC1.nextActive?.requestId, "c2");

	const settledC2 = broker.settle({ requestId: "c2", action: "cancel" });
	assertOkOutcome(settledC2);
	assert.equal(settledC2.nextActive?.requestId, "s1");

	const settledS1 = broker.settle({ requestId: "s1", action: "submit", text: "ok" });
	assertOkOutcome(settledS1);
	assert.equal(settledS1.nextActive?.requestId, "p1");

	const settledP1 = broker.settle({ requestId: "p1", action: "choose", optionId: "p" });
	assertOkOutcome(settledP1);
	assert.equal(settledP1.nextActive, null);
	snap = broker.getSnapshot();
	assert.equal(snap.active, null);
	assert.deepEqual(snap.queued, []);
	assert.equal(snap.totalActive, 0);
	assert.equal(snap.position, 0);
});

test("broker: queue capacity rejects overflow without mutating state", () => {
	const { broker } = makeBroker({ maxQueue: 2 });
	const r1 = broker.submit(makeRequest({ requestId: "r1" }));
	assert.equal(r1.status, "active");
	const r2 = broker.submit(makeRequest({ requestId: "r2" }));
	assert.equal(r2.status, "queued");
	const r3 = broker.submit(makeRequest({ requestId: "r3" }));
	assert.equal(r3.status, "queued");
	assert.equal(r3.queueLength, 2);

	const before = broker.getSnapshot();
	const r4 = broker.submit(makeRequest({ requestId: "r4" }));
	assertRejectedOutcome(r4);
	assert.equal(r4.code, "queue-full");
	assert.deepEqual(broker.getSnapshot(), before);
	assert.equal(broker.getResult("r4"), null);

	// settling the active frees one queue slot
	assert.equal(broker.settle({ requestId: "r1", action: "approve" }).ok, true);
	assert.equal(broker.getSnapshot().active?.requestId, "r2");
	const r4retry = broker.submit(makeRequest({ requestId: "r4" }));
	assertOkOutcome(r4retry);
	assert.equal(r4retry.status, "queued");
	assert.equal(DEFAULT_MAX_QUEUE >= 1, true);
});

test("broker: duplicate requestId is rejected forever including after settle and switchSession", () => {
	const { broker } = makeBroker();
	assert.equal(broker.submit(makeRequest({ requestId: "r1" })).ok, true);
	const dupActive = broker.submit(makeRequest({ requestId: "r1" }));
	assertRejectedOutcome(dupActive);
	assert.equal(dupActive.code, "duplicate-request");

	assert.equal(broker.submit(makeRequest({ requestId: "r2", kind: "confirm" })).ok, true);
	const dupQueued = broker.submit(makeRequest({ requestId: "r2", kind: "confirm" }));
	assertRejectedOutcome(dupQueued);
	assert.equal(dupQueued.code, "duplicate-request");

	assert.equal(broker.settle({ requestId: "r1", action: "approve" }).ok, true);
	const dupSettled = broker.submit(makeRequest({ requestId: "r1" }));
	assertRejectedOutcome(dupSettled);
	assert.equal(dupSettled.code, "duplicate-request");

	assert.equal(broker.switchSession("s2").ok, true);
	const dupOtherSession = broker.submit(makeRequest({ requestId: "r1", sessionId: "s2" }));
	assertRejectedOutcome(dupOtherSession);
	assert.equal(dupOtherSession.code, "duplicate-request");
});

test("broker: request validation rejects bad fields, kinds, times and singleUse", () => {
	const { broker, clock } = makeBroker();
	const base = makeRequest();
	const cases = [
		[null, "invalid-request"],
		[[], "invalid-request"],
		[{ ...base, requestId: "" }, "invalid-request-id"],
		[{ ...base, requestId: "   " }, "invalid-request-id"],
		[{ ...base, requestId: 123 }, "invalid-request-id"],
		[{ ...base, kind: "bogus" }, "invalid-kind"],
		[{ ...base, sessionId: "" }, "invalid-session"],
		[{ ...base, sessionId: 5 }, "invalid-session"],
		[{ ...base, turnId: "" }, "invalid-turn-id"],
		[{ ...base, turnId: 7 }, "invalid-turn-id"],
		[{ ...base, createdAt: Number.NaN }, "invalid-created-at"],
		[{ ...base, createdAt: -1 }, "invalid-created-at"],
		[{ ...base, createdAt: 1001 }, "invalid-created-at"],
		[{ ...base, createdAt: "1000" }, "invalid-created-at"],
		[{ ...base, expiresAt: 1000 }, "invalid-expires-at"],
		[{ ...base, expiresAt: 999 }, "invalid-expires-at"],
		[{ ...base, expiresAt: Number.POSITIVE_INFINITY }, "invalid-expires-at"],
		[{ ...base, singleUse: undefined }, "invalid-single-use"],
		[{ ...base, singleUse: "true" }, "invalid-single-use"],
		[{ ...base, singleUse: false }, "invalid-single-use"],
		[makeRequest({ kind: "question", singleUse: false }), "invalid-single-use"],
		[makeRequest({ kind: "confirm", singleUse: false }), "invalid-single-use"],
	];

	for (const [request, expectedCode] of cases) {
		const outcome = broker.submit(request);
		assertRejectedOutcome(outcome);
		assert.equal(outcome.code, expectedCode);
	}
	const snap = broker.getSnapshot();
	assert.equal(snap.active, null);
	assert.deepEqual(snap.queued, []);
	assert.equal(snap.sessionId, "s1");

	// settings/picker may pass singleUse:false (broker still single-settles)
	const picker = broker.submit(makeRequest({ requestId: "p1", kind: "picker", singleUse: false }));
	assertOkOutcome(picker);
	assert.equal(picker.status, "active");
	const settings = broker.submit(makeRequest({ requestId: "st1", kind: "settings", singleUse: false }));
	assertOkOutcome(settings);
	assert.equal(settings.status, "queued");

	// singleUse false picker still rejects a second settlement
	assert.equal(broker.settle({ requestId: "p1", action: "choose" }).ok, true);
	const second = broker.settle({ requestId: "p1", action: "choose" });
	assertRejectedOutcome(second);
	assert.equal(second.code, "duplicate");
	assert.equal(clock.get(), 1000);
});

test("broker: rejects already-expired submissions and does not bind unbound session", () => {
	const clock = makeClock(2000);
	const broker = createDialogBroker({ now: clock.now });

	const expired = broker.submit(makeRequest({ createdAt: 1000, expiresAt: 2000 }));
	assertRejectedOutcome(expired);
	assert.equal(expired.code, "expired");
	const expiredEarlier = broker.submit(makeRequest({ requestId: "r2", createdAt: 1000, expiresAt: 1500 }));
	assertRejectedOutcome(expiredEarlier);
	assert.equal(expiredEarlier.code, "expired");
	assert.equal(broker.getSnapshot().sessionId, null);

	const valid = broker.submit(makeRequest({ createdAt: 1000, expiresAt: 2001 }));
	assertOkOutcome(valid);
	assert.equal(broker.getSnapshot().sessionId, "s1");
});

test("broker: submit binds/validates currentSessionId and rejects cross-session submissions", () => {
	const clock = makeClock(1000);
	const unbound = createDialogBroker({ now: clock.now });

	// currentSessionId mismatches request -> reject without binding
	const mismatch = unbound.submit(makeRequest({ sessionId: "s1" }), "s2");
	assertRejectedOutcome(mismatch);
	assert.equal(mismatch.code, "session-mismatch");
	assert.equal(unbound.getSnapshot().sessionId, null);

	// matching currentSessionId binds it
	const bound = unbound.submit(makeRequest({ sessionId: "s1" }), "s1");
	assertOkOutcome(bound);
	assert.equal(unbound.getSnapshot().sessionId, "s1");

	// later different currentSessionId is rejected
	const wrongContext = unbound.submit(makeRequest({ requestId: "r2", sessionId: "s1" }), "s2");
	assertRejectedOutcome(wrongContext);
	assert.equal(wrongContext.code, "session-mismatch");

	// bound broker rejects request from other session
	const { broker } = makeBroker();
	const cross = broker.submit(makeRequest({ requestId: "r3", sessionId: "s2" }));
	assertRejectedOutcome(cross);
	assert.equal(cross.code, "session-mismatch");
	assert.equal(broker.getSnapshot().active, null);
});

test("broker: switchSession clears old queue and rejects old session responses", () => {
	const { broker } = makeBroker();
	assert.equal(broker.submit(makeRequest({ requestId: "r1" })).ok, true);
	assert.equal(broker.submit(makeRequest({ requestId: "r2", kind: "confirm" })).ok, true);

	// switching to same session is a no-op that keeps active/queue
	const same = broker.switchSession("s1");
	assertOkOutcome(same);
	assert.equal(same.status, "unchanged");
	assert.equal(broker.getSnapshot().active?.requestId, "r1");

	const switched = broker.switchSession("s2");
	assertOkOutcome(switched);
	assert.equal(switched.status, "switched");
	assert.equal(switched.previousSessionId, "s1");
	assert.deepEqual(
		switched.discarded.map((req) => req.requestId),
		["r1", "r2"],
	);
	const snap = broker.getSnapshot();
	assert.equal(snap.sessionId, "s2");
	assert.equal(snap.active, null);
	assert.deepEqual(snap.queued, []);

	// old active/queued responses are rejected as stale-session
	const oldActive = broker.settle({ requestId: "r1", action: "approve" });
	assertRejectedOutcome(oldActive);
	assert.equal(oldActive.code, "stale-session");
	const oldQueued = broker.settle({ requestId: "r2", action: "confirm" });
	assertRejectedOutcome(oldQueued);
	assert.equal(oldQueued.code, "stale-session");
	const oldCancel = broker.cancel("r1");
	assertRejectedOutcome(oldCancel);
	assert.equal(oldCancel.code, "stale-session");

	// old session request rejected, new session accepted
	assert.equal(rejectedCode(broker.submit(makeRequest({ requestId: "r3", sessionId: "s1" }))), "session-mismatch");
	assert.equal(broker.submit(makeRequest({ requestId: "r3", sessionId: "s2" })).ok, true);
	assert.equal(broker.getResult("r1"), null);
	assert.equal(broker.switchSession("").ok, false);
});

test("broker: invalidateEpoch discards pending requests and rejects old epoch", () => {
	const { broker } = makeBroker({ epoch: 5 });
	assert.equal(broker.submit(makeRequest({ requestId: "r1" })).ok, true);
	assert.equal(broker.submit(makeRequest({ requestId: "r2", kind: "confirm" })).ok, true);
	assert.equal(broker.getSnapshot().epoch, 5);

	const invalidated = broker.invalidateEpoch();
	assertOkOutcome(invalidated);
	assert.equal(invalidated.previousEpoch, 5);
	assert.equal(invalidated.epoch, 6);
	assert.deepEqual(
		invalidated.discarded.map((req) => req.requestId),
		["r1", "r2"],
	);
	const snap = broker.getSnapshot();
	assert.equal(snap.epoch, 6);
	assert.equal(snap.sessionId, "s1");
	assert.equal(snap.active, null);
	assert.deepEqual(snap.queued, []);

	const oldActive = broker.settle({ requestId: "r1", action: "approve" });
	assertRejectedOutcome(oldActive);
	assert.equal(oldActive.code, "stale-epoch");
	const oldQueued = broker.settle({ requestId: "r2", action: "confirm" });
	assertRejectedOutcome(oldQueued);
	assert.equal(oldQueued.code, "stale-epoch");
	assert.equal(rejectedCode(broker.cancel("r1")), "stale-epoch");

	// same session works in the new epoch; old id remains a duplicate id
	assert.equal(rejectedCode(broker.submit(makeRequest({ requestId: "r1" }))), "duplicate-request");
	assert.equal(broker.submit(makeRequest({ requestId: "r3" })).ok, true);
	assert.equal(broker.getSnapshot().epoch, 6);
});

test("broker: settle validates requestId/action/scope and rejects stale/unknown", () => {
	const { broker } = makeBroker();
	assert.equal(broker.submit(makeRequest({ requestId: "r1" })).ok, true);
	assert.equal(broker.submit(makeRequest({ requestId: "r2", kind: "confirm" })).ok, true);
	const before = broker.getSnapshot();

	const unknown = broker.settle({ requestId: "nope", action: "approve" });
	assertRejectedOutcome(unknown);
	assert.equal(unknown.code, "unknown-request");

	const queued = broker.settle({ requestId: "r2", action: "confirm" });
	assertRejectedOutcome(queued);
	assert.equal(queued.code, "stale-queued");

	const badShape = broker.settle(null);
	assert.equal(rejectedCode(badShape), "invalid-result");
	const badId = broker.settle({ requestId: "", action: "approve" });
	assert.equal(rejectedCode(badId), "invalid-result");
	const badAction = broker.settle({ requestId: "r1", action: "launch" });
	assert.equal(rejectedCode(badAction), "invalid-action");
	const badOption = broker.settle({
		requestId: "r1",
		action: "approve",
		optionId: "",
	});
	assert.equal(rejectedCode(badOption), "invalid-result");
	const badText = broker.settle({
		requestId: "r1",
		action: "approve",
		text: 42,
	});
	assert.equal(rejectedCode(badText), "invalid-result");
	const notAllowed = broker.settle({ requestId: "r1", action: "confirm" });
	assert.equal(rejectedCode(notAllowed), "action-not-allowed");
	const badScope = broker.settle({ requestId: "r1", action: "approve" }, { sessionId: "other" });
	assert.equal(rejectedCode(badScope), "stale-session");
	const badEpoch = broker.settle({ requestId: "r1", action: "approve" }, { epoch: 7 });
	assert.equal(rejectedCode(badEpoch), "stale-epoch");

	// every rejection above left active/queue untouched
	assert.deepEqual(broker.getSnapshot(), before);
	assert.equal(broker.getResult("r1"), null);
	assert.equal(broker.getResult("r2"), null);

	// valid scope succeeds
	const ok = broker.settle({ requestId: "r1", action: "approve" }, { sessionId: "s1", epoch: 0 });
	assertOkOutcome(ok);
	assert.equal(ok.status, "settled");
	assert.equal(ok.nextActive?.requestId, "r2");
});

test("broker: action legality matrix per kind (approval only approve/deny)", () => {
	const actions: readonly DialogAction[] = ["approve", "deny", "choose", "submit", "confirm", "cancel", "timeout"];
	const allowed = {
		approval: new Set(["approve", "deny"]),
		question: new Set(["choose", "submit", "cancel", "timeout"]),
		confirm: new Set(["confirm", "cancel", "timeout"]),
		settings: new Set(["choose", "submit", "cancel", "timeout"]),
		picker: new Set(["choose", "submit", "cancel", "timeout"]),
	};

	for (const kind of DIALOG_KINDS) {
		for (const action of actions) {
			const expected = allowed[kind].has(action);
			assert.equal(isActionAllowedForKind(kind, action), expected, `${kind}/${action}`);

			const { broker } = makeBroker();
			const submitted = broker.submit(makeRequest({ requestId: "r1", kind, singleUse: requiresSingleUse(kind) }));
			assertOkOutcome(submitted);
			const outcome = broker.settle({ requestId: "r1", action });
			if (expected) {
				assertOkOutcome(outcome, `${kind}/${action} should settle`);
			} else {
				assertRejectedOutcome(outcome, `${kind}/${action} must reject`);
				assert.equal(outcome.code, "action-not-allowed");
				assert.equal(broker.getSnapshot().active?.requestId, "r1");
			}
		}
	}
});

test("broker: single settlement records result once and advances exactly one request", () => {
	const { broker, clock } = makeBroker();
	broker.submit(makeRequest({ requestId: "r1", kind: "question" }));
	broker.submit(makeRequest({ requestId: "r2", kind: "picker" }));

	clock.advance(25);
	const settleInput = Object.freeze({
		requestId: "r1",
		action: "choose",
		optionId: "A",
		text: "note",
		settledAt: 1, // must be ignored: broker clock is authoritative
	});
	const outcome = broker.settle(settleInput);
	assertOkOutcome(outcome);
	assert.equal(outcome.status, "settled");
	assert.deepEqual(outcome.result, {
		requestId: "r1",
		action: "choose",
		optionId: "A",
		text: "note",
		settledAt: 1025,
	});
	assert.equal(outcome.nextActive?.requestId, "r2");
	assert.equal(settleInput.settledAt, 1);

	// result stored and readable
	assert.deepEqual(broker.getResult("r1"), {
		requestId: "r1",
		action: "choose",
		optionId: "A",
		text: "note",
		settledAt: 1025,
	});

	// duplicate settlement is always rejected and does not advance again
	const snapBefore = broker.getSnapshot();
	const dup = broker.settle({ requestId: "r1", action: "deny" });
	assertRejectedOutcome(dup);
	assert.equal(dup.code, "duplicate");
	assert.deepEqual(broker.getSnapshot(), snapBefore);
	assert.equal(broker.getSnapshot().active?.requestId, "r2");

	// settle r2 once, then duplicate rejected
	assert.equal(broker.settle({ requestId: "r2", action: "submit" }).ok, true);
	const dup2 = broker.settle({ requestId: "r2", action: "submit" });
	assertRejectedOutcome(dup2);
	assert.equal(dup2.code, "duplicate");
	assert.equal(broker.getSnapshot().active, null);
});

test("broker: active expiry rejects settle, then expireActive produces timeout and advances", () => {
	const { broker, clock } = makeBroker();
	broker.submit(
		makeRequest({
			requestId: "r1",
			kind: "approval",
			createdAt: 1000,
			expiresAt: 2000,
		}),
	);
	broker.submit(
		makeRequest({
			requestId: "r2",
			kind: "confirm",
			createdAt: 1000,
			expiresAt: 5000,
		}),
	);

	// not yet expired
	assert.equal(broker.expireActive().ok, false);
	assert.equal(broker.expireActive().status, "not-expired");
	assert.equal(broker.getSnapshot().active?.requestId, "r1");

	clock.set(2000);
	const expiredSettle = broker.settle({ requestId: "r1", action: "approve" });
	assertRejectedOutcome(expiredSettle);
	assert.equal(expiredSettle.code, "expired");
	// settle rejection is fail-closed: active remains, no result, no approval
	assert.equal(broker.getSnapshot().active?.requestId, "r1");
	assert.equal(broker.getResult("r1"), null);

	const expired = broker.expireActive();
	assertOkOutcome(expired);
	assert.equal(expired.status, "expired");
	assert.deepEqual(expired.result, {
		requestId: "r1",
		action: "timeout",
		settledAt: 2000,
	});
	assert.notEqual(expired.result.action, "approve");
	assert.equal(expired.nextActive?.requestId, "r2");
	assert.equal(broker.getResult("r1")?.action, "timeout");

	// a timed-out approval can never be settled afterward
	for (const action of ["approve", "deny"]) {
		const after = broker.settle({ requestId: "r1", action });
		assertRejectedOutcome(after);
		assert.equal(after.code, "expired");
	}

	assert.equal(broker.expireActive().ok, false);
	clock.set(5000);
	const expiredR2 = broker.expireActive();
	assertOkOutcome(expiredR2);
	assert.equal(expiredR2.result.action, "timeout");
	assert.equal(expiredR2.nextActive, null);
	assert.equal(broker.getSnapshot().active, null);
	assert.equal(broker.expireActive().status, "no-active");
});

test("broker: expireOverdue times out active and queued expired requests without approving", () => {
	// active + queued expired
	const { broker, clock } = makeBroker();
	broker.submit(
		makeRequest({
			requestId: "r1",
			kind: "approval",
			expiresAt: 1500,
		}),
	);
	broker.submit(
		makeRequest({
			requestId: "r2",
			kind: "approval",
			expiresAt: 1400,
		}),
	);
	broker.submit(
		makeRequest({
			requestId: "r3",
			kind: "question",
			singleUse: true,
		}),
	);

	clock.set(1600);
	const overdue = broker.expireOverdue();
	assertOkOutcome(overdue);
	assert.equal(overdue.status, "expired");
	assert.deepEqual(
		overdue.results.map((result) => [result.requestId, result.action]),
		[
			["r1", "timeout"],
			["r2", "timeout"],
		],
	);
	assert.equal(overdue.nextActive?.requestId, "r3");
	assert.equal(broker.getResult("r1")?.action, "timeout");
	assert.equal(broker.getResult("r2")?.action, "timeout");
	assert.equal(broker.getResult("r3"), null);

	// settling the expired r2 later is still rejected (never approved)
	const lateR2 = broker.settle({ requestId: "r2", action: "approve" });
	assertRejectedOutcome(lateR2);
	assert.equal(lateR2.code, "expired");
	assert.notEqual((lateR2 as unknown as { readonly result?: { readonly action?: string } }).result?.action, "approve");

	// queued-only expiry leaves active untouched
	const other = makeBroker();
	other.broker.submit(makeRequest({ requestId: "a1", kind: "approval" }));
	other.broker.submit(makeRequest({ requestId: "q1", kind: "question", expiresAt: 1200 }));
	other.broker.submit(makeRequest({ requestId: "p1", kind: "picker" }));
	other.clock.set(1300);
	const queuedOverdue = other.broker.expireOverdue();
	assert.equal(queuedOverdue.status, "expired");
	assert.deepEqual(
		queuedOverdue.results.map((result) => [result.requestId, result.action]),
		[["q1", "timeout"]],
	);
	assert.equal(queuedOverdue.nextActive?.requestId, "a1");
	assert.equal(other.broker.getSnapshot().active?.requestId, "a1");
	assert.deepEqual(
		other.broker.getSnapshot().queued.map((request) => request.requestId),
		["p1"],
	);
	const none = other.broker.expireOverdue();
	assert.equal(none.status, "none");
	assert.deepEqual(none.results, []);
});

test("broker: advancing after settle skips queued requests that expired in the meantime", () => {
	const { broker, clock } = makeBroker();
	broker.submit(makeRequest({ requestId: "r1", kind: "approval" }));
	broker.submit(makeRequest({ requestId: "r2", kind: "approval", expiresAt: 1500 }));
	broker.submit(makeRequest({ requestId: "r3", kind: "confirm" }));

	clock.set(1600);
	const settled = broker.settle({ requestId: "r1", action: "approve" });
	assertOkOutcome(settled);
	assert.equal(settled.nextActive?.requestId, "r3");
	assert.deepEqual(
		settled.timedOutQueued.map((result) => [result.requestId, result.action]),
		[["r2", "timeout"]],
	);
	assert.equal(broker.getResult("r2")?.action, "timeout");
	const late = broker.settle({ requestId: "r2", action: "approve" });
	assertRejectedOutcome(late);
	assert.equal(late.code, "expired");
});

test("broker: cancel and dismiss explicitly cancel active/queued and reject later settles", () => {
	const { broker, clock } = makeBroker();
	broker.submit(makeRequest({ requestId: "r1", kind: "approval" }));
	broker.submit(makeRequest({ requestId: "r2", kind: "question" }));
	broker.submit(makeRequest({ requestId: "r3", kind: "picker" }));

	const cancelQueued = broker.cancel("r2", "user dismissed");
	assertOkOutcome(cancelQueued);
	assert.equal(cancelQueued.status, "cancelled");
	assert.deepEqual(cancelQueued.result, {
		requestId: "r2",
		action: "cancel",
		settledAt: 1000,
	});
	assert.notEqual(cancelQueued.result.action, "approve");
	assert.equal(cancelQueued.nextActive?.requestId, "r1");
	assert.deepEqual(
		broker.getSnapshot().queued.map((request) => request.requestId),
		["r3"],
	);
	assert.equal(rejectedCode(broker.settle({ requestId: "r2", action: "submit" })), "cancelled");
	assert.equal(rejectedCode(broker.cancel("r2")), "already-cancelled");
	assert.equal(rejectedCode(broker.cancel("missing")), "unknown-request");
	assert.equal(rejectedCode(broker.cancel("")), "invalid-request");
	assert.equal(broker.getResult("r2")?.action, "cancel");

	// dismiss without id cancels the active approval and advances
	clock.advance(5);
	const dismissed = broker.dismiss();
	assertOkOutcome(dismissed);
	assert.equal(dismissed.result.requestId, "r1");
	assert.equal(dismissed.result.action, "cancel");
	assert.equal(dismissed.result.settledAt, 1005);
	assert.equal(dismissed.nextActive?.requestId, "r3");
	assert.equal(rejectedCode(broker.settle({ requestId: "r1", action: "approve" })), "cancelled");
	assert.equal(rejectedCode(broker.cancel("r1")), "already-cancelled");

	const dismissedExplicit = broker.dismiss("r3", "escape");
	assertOkOutcome(dismissedExplicit);
	assert.equal(dismissedExplicit.result.requestId, "r3");
	assert.equal(dismissedExplicit.nextActive, null);
	assert.equal(broker.dismiss().ok, false);
	assert.equal(rejectedCode(broker.dismiss()), "no-active");
});

test("broker: getResult is an idempotent copy and null until terminal", () => {
	const { broker } = makeBroker();
	broker.submit(makeRequest({ requestId: "r1", kind: "question" }));
	assert.equal(broker.getResult("r1"), null);
	assert.equal(broker.getResult("unknown"), null);
	assert.equal(broker.getResult(null), null);

	broker.settle({ requestId: "r1", action: "choose", optionId: "A" });
	const first = broker.getResult("r1");
	const second = broker.getResult("r1");
	assert.deepEqual(first, second);
	assert.notEqual(first, second);

	// mutating a returned copy does not affect broker state
	assertPresent(first);
	const mutableFirst = first as { action: string; optionId?: string };
	mutableFirst.action = "approve";
	mutableFirst.optionId = "tampered";
	const third = broker.getResult("r1");
	assertPresent(third);
	assert.equal(third.action, "choose");
	assert.equal(third.optionId, "A");

	// still duplicate-settle rejected after reads
	assert.equal(rejectedCode(broker.settle({ requestId: "r1", action: "choose" })), "duplicate");
});

test("broker: top-level requests are frozen and payload is a documented opaque reference", () => {
	const { broker } = makeBroker();
	const request = makeRequest({ requestId: "r1", turnId: "t1" });
	const deepFrozenPayload = Object.freeze({ tool: "write" });
	const frozenRequest = Object.freeze({
		...makeRequest({ requestId: "r2", kind: "confirm" }),
		payload: deepFrozenPayload,
	});

	assert.equal(broker.submit(request).ok, true);
	assert.equal(broker.submit(frozenRequest).ok, true);

	// submit never modifies the caller's input objects
	const other = makeBroker();
	const original = makeRequest({ requestId: "r0", turnId: "t0" });
	const originalCopy = {
		...original,
		payload: { ...original.payload },
	};
	assert.equal(other.broker.submit(original).ok, true);
	assert.deepEqual(original, originalCopy);

	// Mutating caller-owned top-level fields after submit must not affect broker.
	// payload is opaque/shared by contract (not deep-cloned or deep-frozen); see
	// the host-adapter read-only rule in dialog-broker.ts.
	request.requestId = "mutated";
	request.kind = "picker";
	request.sessionId = "other";
	const snap = broker.getSnapshot();
	assertPresent(snap.active);
	assert.equal(snap.active.requestId, "r1");
	assert.equal(snap.active.kind, "approval");
	assert.equal(snap.active.sessionId, "s1");
	assert.equal((snap.active.payload as { readonly tool?: unknown }).tool, "write");
	assert.equal(snap.queued[0].requestId, "r2");
	assert.equal(snap.queued[0].payload, deepFrozenPayload);
	assert.equal(Object.isFrozen(snap.queued[0].payload), true);

	// snapshot object/array/requests are frozen top-level copies
	assert.equal(Object.isFrozen(snap), true);
	assert.equal(Object.isFrozen(snap.queued), true);
	assert.equal(Object.isFrozen(snap.active), true);
	const snap2 = broker.getSnapshot();
	assert.notEqual(snap.queued, snap2.queued);

	// frozen settle input is accepted and not mutated
	const settleInput = Object.freeze({
		requestId: "r1",
		action: "approve",
		settledAt: 1000,
	});
	const outcome = broker.settle(settleInput);
	assertOkOutcome(outcome);
	assert.equal(settleInput.action, "approve");
	assert.equal(settleInput.settledAt, 1000);
});

test("broker: invalid inputs and rejected paths fail closed (no default approve/advance)", () => {
	const { broker } = makeBroker();
	broker.submit(makeRequest({ requestId: "r1", kind: "approval" }));
	broker.submit(makeRequest({ requestId: "r2", kind: "question" }));
	const initial = broker.getSnapshot();

	// all bad operations leave active/queue unchanged
	const badOps = [
		() => broker.submit(makeRequest({ requestId: "r1" })),
		() => broker.submit(makeRequest({ requestId: "r3", sessionId: "s9" })),
		() => broker.settle({ requestId: "r1", action: "bogus" }),
		() => broker.settle({ requestId: "r1", action: "confirm" }),
		() => broker.settle({ requestId: "r2", action: "approve" }),
		() => broker.settle({ requestId: "missing", action: "approve" }),
		() => broker.cancel("missing"),
		() => broker.cancel(""),
		() => broker.expireActive(),
	];
	for (const op of badOps) {
		const outcome = op();
		assertRejectedOutcome(outcome);
		assert.deepEqual(broker.getSnapshot(), initial);
	}
	assert.equal(broker.getResult("r1"), null);
	assert.equal(broker.getResult("r2"), null);

	// a cancelled approval only yields cancel, never approve
	const cancelled = broker.dismiss();
	assertOkOutcome(cancelled);
	assert.equal(cancelled.result.action, "cancel");
	assert.equal(broker.getResult("r1")?.action, "cancel");
	assert.notEqual(broker.getResult("r1")?.action, "approve");
	// queue still advanced to r2, not to an approval
	assert.equal(broker.getSnapshot().active?.requestId, "r2");
});

test("broker: nextRequestId helper produces unique ids and skips seen ids", () => {
	const { broker } = makeBroker();
	const id1 = broker.nextRequestId("req");
	assert.equal(id1, "req-1");
	assert.equal(broker.submit(makeRequest({ requestId: id1 })).ok, true);
	assert.equal(broker.submit(makeRequest({ requestId: "req-2", kind: "confirm" })).ok, true);
	const idNext = broker.nextRequestId("req");
	assert.equal(idNext, "req-3");
	assert.notEqual(id1, idNext);
	// blank prefix falls back to a non-empty default prefix
	const idDefault = broker.nextRequestId("");
	assert.ok(idDefault.startsWith("dialog-"));
});

test("broker: constructor options are validated (clock, session, epoch, maxQueue)", () => {
	assert.throws(() => createDialogBroker(null as never), TypeError);
	assert.throws(() => createDialogBroker({ now: 1 } as never), TypeError);
	assert.throws(() => createDialogBroker({ sessionId: "" }), TypeError);
	assert.throws(() => createDialogBroker({ epoch: -1 }), RangeError);
	assert.throws(() => createDialogBroker({ epoch: 1.5 }), RangeError);
	assert.throws(() => createDialogBroker({ maxQueue: -1 }), RangeError);
	assert.throws(() => createDialogBroker({ maxQueue: 1.2 }), RangeError);
	// maxQueue: 0 allows only the active request
	const clock = makeClock(1000);
	const broker = createDialogBroker({
		now: clock.now,
		sessionId: "s1",
		maxQueue: 0,
	});
	assert.equal(broker.submit(makeRequest({ requestId: "r1" })).ok, true);
	assert.equal(rejectedCode(broker.submit(makeRequest({ requestId: "r2" }))), "queue-full");
});

test("contract: createConfirmKeyGuard validates options objects", () => {
	assert.throws(() => createConfirmKeyGuard(null as never), TypeError);
	assert.throws(() => createConfirmKeyGuard([] as never), TypeError);
	assert.throws(() => createConfirmKeyGuard(5 as never), TypeError);
	assert.throws(() => createConfirmKeyGuard("x" as never), TypeError);
	assert.throws(() => createConfirmKeyGuard({ now: 1 } as never), TypeError);
});

test("broker: rejects prototype/getter requests instead of storing partial records", () => {
	const { broker } = makeBroker();
	const inherited = Object.create({
		requestId: "proto-1",
		kind: "approval",
		sessionId: "s1",
		createdAt: 1000,
		singleUse: true,
		payload: { tool: "write" },
	});
	const prototypeOutcome = broker.submit(inherited);
	assertRejectedOutcome(prototypeOutcome);
	assert.equal(prototypeOutcome.code, "invalid-request");
	assert.equal(broker.getSnapshot().active, null);

	const withGetter = {
		...makeRequest({ requestId: "getter-1" }),
		get requestId() {
			return "getter-1";
		},
	};
	const getterOutcome = broker.submit(withGetter);
	assertRejectedOutcome(getterOutcome);
	assert.equal(getterOutcome.code, "invalid-request");
	assert.equal(broker.getSnapshot().active, null);

	const plain = broker.submit(makeRequest({ requestId: "plain-1" }));
	assertOkOutcome(plain);
	assert.equal(broker.getSnapshot().active?.requestId, "plain-1");
});

test("broker and key guard: omitted clocks explicitly fall back to Date.now", () => {
	const broker = createDialogBroker();
	const now = Date.now();
	const outcome = broker.submit(makeRequest({ requestId: "clock-1", createdAt: Math.max(0, now - 1000) }), "s1");
	assertOkOutcome(outcome);
	const guard = createConfirmKeyGuard();
	const openedAt = Math.max(0, Date.now() - 1000);
	assert.equal(guard.arm("clock-2", openedAt), true);
	assert.equal(guard.check("clock-2", { keyId: "Enter", isRepeat: false, isRelease: false }), true);
});

// ---------------------------------------------------------------------------
// Purity guard
// ---------------------------------------------------------------------------

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

test("dialog modules are pure: limited imports, no ambient globals, Date.now only as explicit fallback", () => {
	const contractSrc = readFileSync(path.join(SRC, "dialog-contract.ts"), "utf8");
	const brokerSrc = readFileSync(path.join(SRC, "dialog-broker.ts"), "utf8");
	const importSpecifiers = (src: string) =>
		[...src.matchAll(/^\s*import\s+(?:type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)].map((match) => match[1]);

	assert.deepEqual(importSpecifiers(contractSrc), []);
	for (const specifier of importSpecifiers(brokerSrc)) {
		assert.equal(specifier, "./dialog-contract.ts");
	}
	for (const [name, src] of [
		["contract", contractSrc],
		["broker", brokerSrc],
	] as const) {
		const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		assert.equal(/^\s*import\s+["']/m.test(code), false, `${name}: side-effect import`);
		assert.equal(/^\s*export\s+[^;]*?from\s+/m.test(code), false, `${name}: export-from`);
		assert.equal(/\bimport\s*\(/.test(code), false, `${name}: dynamic import`);
		assert.equal(/\brequire\s*\(/.test(code), false, `${name}: require`);
		assert.equal(/from\s+["']node:/.test(code), false, `${name}: node import`);
		assert.equal(/from\s+["']\.\.\//.test(code), false, `${name}: parent import`);
		assert.equal(/from\s+["']pi["']/.test(code), false, `${name}: pi import`);
		assert.equal(
			/setTimeout|setInterval|Math\.random|new Date|globalThis|\bprocess\b|performance\.now/.test(code),
			false,
			`${name}: ambient/time/random`,
		);
		for (const line of code.split("\n")) {
			if (!/Date\.now/.test(line)) continue;
			assert.equal(
				/Date\.now/.test(line.replaceAll("() => Date.now()", "")),
				false,
				`${name}: unsanctioned Date.now usage`,
			);
			assert.equal(line.includes("() => Date.now()"), true, `${name}: Date.now must be explicit arrow fallback`);
		}
	}
});
