// @ts-nocheck
// Migrated from tests/plugins/subagents/gate.test.mjs (descriptor/hash/preview/approval token state).
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./helpers.ts";

const gate = await loadTs("src/gate.ts");

function descriptor(overrides = {}) {
	return gate.buildCodexGateDescriptor({
		kind: "dispatch",
		sessionId: "root-session-1",
		branchLeafId: "leaf-1",
		machineId: "m123",
		route: { provider: "openai", model: "gpt-6.3-astra", thinking: "high" },
		mode: "brief",
		contextMode: "brief",
		payloadHash: "abc123",
		taskChars: 10,
		contextChars: 20,
		dispatchPayloadTokens: 42,
		...overrides,
	});
}

test("descriptor hash is canonical and changes with immutable fields", () => {
	const a = descriptor({ opId: "fixed", createdAt: 100 });
	const b = descriptor({ opId: "fixed", createdAt: 100 });
	assert.equal(gate.gateDescriptorHash(a), gate.gateDescriptorHash(b));
	assert.notEqual(gate.gateDescriptorHash(a), gate.gateDescriptorHash({ ...a, payloadHash: "other" }));
	assert.notEqual(
		gate.gateDescriptorHash(a),
		gate.gateDescriptorHash({ ...a, route: { ...a.route, thinking: "low" } }),
	);
	assert.notEqual(gate.gateDescriptorHash(a), gate.gateDescriptorHash({ ...a, mode: "inject" }));
	assert.notEqual(gate.gateDescriptorHash(a), gate.gateDescriptorHash({ ...a, targetAlias: "codex-1" }));
});

test("preview contains route/effort/context/payload/target and one-time warning", () => {
	const text = gate.formatGatePreview(descriptor({ targetAlias: "codex-2" }));
	assert.match(text, /openai\/gpt-6\.3-astra · effort=high/);
	assert.match(text, /Mode: brief/);
	assert.equal(text.includes("fork_turns"), false);
	assert.match(text, /Target: codex-2/);
	assert.match(text, /Payload estimate: 42 tokens/);
	assert.match(text, /Task chars=10 · context chars=20/);
	assert.match(text, /one-time/);
	const forkText = gate.formatGatePreview(descriptor({ mode: "fork", contextMode: "fork", turnsSelected: 3 }));
	assert.match(forkText, /Mode: fork · context=fork · 3 selected turns/);
});

test("RPC/headless hasUI is rejected without calling confirm; TUI true/false/throw", async () => {
	const d = descriptor();
	let calls = 0;
	const rpc = {
		mode: "rpc",
		hasUI: true,
		ui: {
			confirm: async () => {
				calls++;
				return true;
			},
		},
	};
	const r1 = await gate.requestCodexApproval(d, rpc);
	assert.equal(r1.approved, false);
	assert.match(r1.reason, /NO_TRUSTED_TUI/);
	assert.equal(calls, 0);

	const noUi = { mode: "tui", hasUI: true };
	assert.equal((await gate.requestCodexApproval(d, noUi)).approved, false);

	const deny = {
		mode: "tui",
		hasUI: true,
		ui: {
			confirm: async () => {
				calls++;
				return false;
			},
		},
	};
	const r2 = await gate.requestCodexApproval(d, deny);
	assert.equal(r2.approved, false);
	assert.match(r2.reason, /DENIED_OR_TIMEOUT/);
	assert.equal(calls, 1);

	const thrower = {
		mode: "tui",
		hasUI: true,
		ui: {
			confirm: async () => {
				throw new Error("boom");
			},
		},
	};
	const r3 = await gate.requestCodexApproval(d, thrower);
	assert.equal(r3.approved, false);
	assert.match(r3.reason, /APPROVAL_ERROR/);
});

test("approval token is one-time and bound to the exact descriptor hash", async () => {
	gate.resetGateStateForTest();
	const d = descriptor();
	const ctx = { mode: "tui", hasUI: true, ui: { confirm: async () => true } };
	const ap = await gate.requestCodexApproval(d, ctx);
	assert.equal(ap.approved, true);
	assert.ok(ap.token);
	const hash = gate.gateDescriptorHash(d);
	assert.equal(ap.descriptorHash, hash);
	// wrong descriptor rejected without consuming
	const wrong = gate.consumeCodexApproval(ap.token, "deadbeef");
	assert.equal(wrong.ok, false);
	assert.match(wrong.error, /does not match/);
	const ok = gate.consumeCodexApproval(ap.token, hash);
	assert.equal(ok.ok, true);
	const again = gate.consumeCodexApproval(ap.token, hash);
	assert.equal(again.ok, false);
	assert.match(again.error, /already consumed/);
	assert.equal(gate.consumeCodexApproval(undefined, hash).ok, false);
});

test("approval token expires after its TTL", async () => {
	gate.resetGateStateForTest();
	const d = descriptor();
	const ctx = { mode: "tui", hasUI: true, ui: { confirm: async () => true } };
	const ap = await gate.requestCodexApproval(d, ctx);
	assert.equal(ap.approved, true);
	const hash = gate.gateDescriptorHash(d);
	const expired = gate.consumeCodexApproval(ap.token, hash, Date.now() + gate.CODEX_APPROVAL_TTL_MS + 1);
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired/);
	const after = gate.consumeCodexApproval(ap.token, hash);
	assert.equal(after.ok, false);
	assert.match(after.error, /unknown approval token/);
});

test("approval state prunes expired approved and consumed tokens", async () => {
	gate.resetGateStateForTest();
	const ctx = { mode: "tui", hasUI: true, ui: { confirm: async () => true } };
	const d1 = descriptor();
	const ap1 = await gate.requestCodexApproval(d1, ctx);
	const h1 = gate.gateDescriptorHash(d1);
	assert.equal(gate.consumeCodexApproval(ap1.token, h1).ok, true);
	const d2 = descriptor({ targetAlias: "codex-2" });
	const ap2 = await gate.requestCodexApproval(d2, ctx);
	const h2 = gate.gateDescriptorHash(d2);
	const expired = gate.consumeCodexApproval(ap2.token, h2, Date.now() + gate.CODEX_APPROVAL_TTL_MS + 1);
	assert.equal(expired.ok, false);
	assert.match(expired.error, /expired/);
	assert.deepEqual(gate.approvalStateCountsForTest(), { approved: 0, consumed: 0 });
});

test("resetGateStateForTest clears pending and consumed approval state", async () => {
	gate.resetGateStateForTest();
	const ctx = { mode: "tui", hasUI: true, ui: { confirm: async () => true } };
	const d = descriptor();
	const ap = await gate.requestCodexApproval(d, ctx);
	assert.equal(ap.approved, true);
	assert.deepEqual(gate.approvalStateCountsForTest(), { approved: 1, consumed: 0 });
	gate.resetGateStateForTest();
	assert.deepEqual(gate.approvalStateCountsForTest(), { approved: 0, consumed: 0 });
	const after = gate.consumeCodexApproval(ap.token, gate.gateDescriptorHash(d));
	assert.equal(after.ok, false);
	assert.match(after.error, /unknown approval token/);
});
