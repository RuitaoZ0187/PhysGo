// @ts-nocheck
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const wc = await loadTs("src/working-checkpoint.ts");
const gate = await loadTs("src/transaction-gate.ts");

function checkpoint(overrides = {}) {
	return {
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-h1",
		baseCheckpointId: null,
		supersedes: [],
		sourceRanges: [{ startSeq: 2, endSeq: 4, entryIds: ["e2", "e3", "e4"] }],
		watermark: { entryCount: 5, leafId: "e4", branchId: "b1", generation: null, capturedAt: null },
		uncovered: [],
		toVerify: [],
		sections: {
			goalAndConstraints: [],
			state: [],
			decisions: [],
			reasoningAndAssumptions: [],
			attemptedAndRejected: [],
			evidenceAndArtifacts: [{ kind: "evidence", text: "raw evidence", anchors: ["seq:2"] }],
			openQuestionsAndNextSteps: [],
			rawAnchors: ["seq:2"],
		},
		...overrides,
	};
}

const codes = (result) => (result.errors ?? []).map((e) => e.code);

test("anchor realm fails closed when entryIds range index or branch file/url/user indexes are missing", () => {
	const noEntryIds = checkpoint({
		sourceRanges: [{ startSeq: 2, endSeq: 4 }],
		sections: {
			...checkpoint().sections,
			evidenceAndArtifacts: [{ kind: "evidence", text: "entry evidence", anchors: ["entry:e0"] }],
			rawAnchors: ["entry:e0"],
		},
	});
	const entryResult = wc.validateCheckpointAnchorRealm(noEntryIds, {
		replacedSpan: { startSeq: 2, endSeq: 4 },
		branch: { entryIds: ["e0"], callIds: [], seqs: [2, 3, 4], spanSeqs: [2, 3, 4] },
	});
	assert.equal(entryResult.ok, false);
	assert.ok(codes(entryResult).includes("anchor-entry-range-index-missing"), JSON.stringify(entryResult.errors));

	for (const [prefix, anchor] of [
		["file", "file:/etc/passwd"],
		["url", "url:https://evil.example/x"],
		["user", "user:u1"],
	]) {
		const cp = checkpoint({
			sections: {
				...checkpoint().sections,
				evidenceAndArtifacts: [{ kind: "evidence", text: `${prefix} evidence`, anchors: [anchor] }],
				rawAnchors: [anchor],
			},
		});
		const missing = wc.validateCheckpointAnchorRealm(cp, { replacedSpan: { startSeq: 2, endSeq: 4 } });
		assert.equal(missing.ok, false, prefix);
		assert.ok(codes(missing).includes("anchor-branch-index-missing"), `${prefix}: ${JSON.stringify(missing.errors)}`);
		const partialBranch = { entryIds: ["e0"], callIds: [], seqs: [2, 3, 4], paths: [] };
		const missingValue = wc.validateCheckpointAnchorRealm(cp, {
			replacedSpan: { startSeq: 2, endSeq: 4 },
			branch: partialBranch,
		});
		assert.equal(missingValue.ok, false, prefix);
		assert.ok(
			codes(missingValue).includes(prefix === "file" ? "anchor-not-in-branch" : "anchor-branch-index-missing"),
			`${prefix}: ${JSON.stringify(missingValue.errors)}`,
		);
		const goodBranch = {
			entryIds: ["e0", "e2", "e3", "e4"],
			callIds: [],
			seqs: [2, 3, 4],
			paths: ["/etc/passwd"],
			urls: ["https://evil.example/x"],
			userAnchors: ["user:u1"],
		};
		const ok = wc.validateCheckpointAnchorRealm(cp, {
			replacedSpan: { startSeq: 2, endSeq: 4 },
			branch: goodBranch,
		});
		assert.equal(ok.ok, true, `${prefix}: ${JSON.stringify(ok.errors)}`);
	}
	const netGainNoBranch = wc.validateCheckpointNetGain({
		checkpoint: checkpoint({
			sections: {
				...checkpoint().sections,
				evidenceAndArtifacts: [{ kind: "evidence", text: "url evidence", anchors: ["url:https://evil.example/x"] }],
				rawAnchors: ["url:https://evil.example/x"],
			},
		}),
		replacedSpan: { startSeq: 2, endSeq: 4 },
		replacedSpanTokens: 5000,
		minimumNetGainTokens: 0,
	});
	assert.equal(netGainNoBranch.ok, false);
	assert.ok(codes(netGainNoBranch).includes("anchor-branch-index-missing"));
});

test("working-checkpoint strict schema rejects unknown fields at every object layer and parser/renderer do not persist extras", () => {
	const base = checkpoint();
	assert.equal(wc.validateWorkingCheckpoint(base).ok, true, JSON.stringify(wc.validateWorkingCheckpoint(base).errors));

	const badCases = [
		["top", { ...base, unexpectedTop: "x" }],
		["watermark", { ...base, watermark: { ...base.watermark, unknownWatermark: 1 } }],
		["sourceRange", { ...base, sourceRanges: [{ startSeq: 2, endSeq: 4, entryIds: ["e2"], extraRange: 1 }] }],
		["uncoveredItem", { ...base, uncovered: [{ reason: "gap", extraUncovered: 1 }] }],
		["uncoveredRange", { ...base, uncovered: [{ reason: "gap", range: { startSeq: 2, endSeq: 3, extra: 1 } }] }],
		["toVerifyItem", { ...base, toVerify: [{ text: "verify", extraVerify: 1 }] }],
		[
			"sectionItem",
			{
				...base,
				sections: {
					...base.sections,
					state: [{ kind: "completed", text: "done", anchors: [], extraItem: 1 }],
				},
			},
		],
	];
	for (const [label, value] of badCases) {
		const res = wc.validateWorkingCheckpoint(value);
		assert.equal(res.ok, false, label);
		assert.ok(codes(res).includes("unknown-field"), `${label}: ${JSON.stringify(res.errors)}`);
	}

	const rendered = wc.renderWorkingCheckpoint(base);
	const injected = rendered.replace('"schemaVersion": 1', '"schemaVersion": 1,\n  "unexpectedTop": "x"');
	const parsed = wc.parseWorkingCheckpoint(injected);
	assert.equal(parsed.ok, false);
	assert.ok(codes(parsed).includes("unknown-field"), JSON.stringify(parsed.errors));

	const dirty = checkpoint({
		unexpectedTop: "x",
		watermark: { ...checkpoint().watermark, unknownWatermark: 1 },
		uncovered: [{ reason: "gap", extra: 1, range: { startSeq: 2, endSeq: 3, extraRange: 1 } }],
		toVerify: [{ text: "verify", extra: 1 }],
		sections: {
			...checkpoint().sections,
			state: [{ kind: "completed", text: "done", anchors: [], extraItem: 1 }],
		},
	});
	const cleanRender = wc.renderWorkingCheckpoint(dirty);
	for (const token of ["unexpectedTop", "unknownWatermark", "extraRange", "extraVerify", "extraItem"]) {
		assert.equal(cleanRender.includes(token), false, token);
	}
});

test("transaction gate rejects lockFileName path traversal and clock failures fail closed", () => {
	const fx = makeFixture("compaction-hardening-");
	try {
		const victim = path.join(fx.base, "victim.lock");
		writeFileSync(victim, "VICTIM");
		for (const lockFileName of ["../victim.lock", "sub/evil.lock", "/abs/evil.lock", "..", "a..b"]) {
			const g = new gate.TransactionGate({ lockDir: fx.agent, lockFileName });
			assert.equal(g.lockPath, null, lockFileName);
			const acquired = g.tryAcquire();
			assert.equal(acquired.ok, false);
			assert.equal(acquired.code, "lock-path-unavailable");
			const inspected = gate.inspectCompactionLock({ lockDir: fx.agent, lockFileName });
			assert.equal(inspected.status, "unavailable");
			const cleared = gate.clearCompactionLock({
				lockDir: fx.agent,
				lockFileName,
				expectedFingerprint: "deadbeefdeadbeef",
			});
			assert.equal(cleared.ok, false);
			assert.equal(cleared.status, "unavailable");
		}
		assert.equal(readFileSync(victim, "utf8"), "VICTIM");

		const throwingGate = new gate.TransactionGate({
			lockDir: fx.agent,
			lockFileName: "throwing.lock",
			clock: () => {
				throw new Error("clock boom");
			},
		});
		const thrownAcquire = throwingGate.tryAcquire();
		assert.equal(thrownAcquire.ok, false);
		assert.equal(thrownAcquire.code, "clock-invalid");

		const validGate = new gate.TransactionGate({
			lockDir: fx.agent,
			lockFileName: "clock-check.lock",
		});
		const lease = validGate.tryAcquire();
		assert.equal(lease.ok, true, JSON.stringify(lease));
		try {
			for (const clock of [
				() => Number.NaN,
				() => {
					throw new Error("clock boom");
				},
			]) {
				const inspected = gate.inspectCompactionLock({
					lockDir: fx.agent,
					lockFileName: "clock-check.lock",
					clock,
				});
				assert.equal(inspected.ok, false);
				assert.equal(inspected.status, "unknown");
				assert.equal(inspected.stale, null);
				assert.equal(inspected.ageMs, null);
				assert.equal(inspected.code, "clock-invalid");
			}
		} finally {
			validGate.release();
		}
		assert.equal(existsSync(path.join(fx.agent, "clock-check.lock")), false);
	} finally {
		cleanupFixture(fx);
	}
});
