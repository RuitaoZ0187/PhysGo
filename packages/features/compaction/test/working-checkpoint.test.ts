// @ts-nocheck
// Pure working-checkpoint tests migrated from the legacy compaction suite
// (checkpoint.test.mjs, plus pure working-checkpoint cases from
// compaction-upgrade.test.mjs, t3-boundaries.test.mjs and step2l-robustness.test.mjs).
// Adapter/extension/hooks/PTY/Pi-session cases are intentionally excluded.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTs } from "./helpers.ts";

const wc = await loadTs("src/working-checkpoint.ts");
const SOURCE_PATH = fileURLToPath(new URL("../src/working-checkpoint.ts", import.meta.url));

const clone = (value) => JSON.parse(JSON.stringify(value));

function defaultSections() {
	return clone({
		goalAndConstraints: [
			{ kind: "user_requirement", text: "preserve objective alpha", anchors: ["seq:1"] },
			{ kind: "user_constraint", text: "keep constraint beta", anchors: ["seq:1"] },
			{ kind: "pending_hypothesis", text: "maybe condition gamma", anchors: [] },
		],
		state: [
			{ kind: "completed", text: "step one complete", anchors: [] },
			{ kind: "in_progress", text: "step two active", anchors: [] },
			{ kind: "blocked", text: "waiting for input", anchors: [] },
		],
		decisions: [
			{ kind: "decision", text: "use option A", anchors: ["seq:2"] },
			{ kind: "rejected_decision", text: "reject option B", anchors: ["seq:3"] },
			{ kind: "superseded_decision", text: "old decision D", anchors: ["seq:4"], supersedes: ["decision-D"] },
		],
		reasoningAndAssumptions: [
			{ kind: "reasoning_conclusion", text: "basis is X", anchors: ["seq:5"] },
			{ kind: "assumption", text: "assume Y", anchors: [] },
			{ kind: "model_judgment", text: "current approach is likely sufficient", anchors: [] },
			{ kind: "pending_hypothesis", text: "test Z", anchors: [] },
		],
		attemptedAndRejected: [
			{ kind: "attempted", text: "attempt path P", anchors: ["seq:6"] },
			{ kind: "rejected", text: "reject path Q", anchors: ["seq:7"] },
			{ kind: "abandoned", text: "abandon path R", anchors: [] },
		],
		evidenceAndArtifacts: [
			{ kind: "evidence", text: "value 12.34 observed", anchors: ["seq:8"] },
			{ kind: "verified_fact", text: "fact 4.56 recorded", anchors: ["seq:8"] },
			{ kind: "artifact", text: "report file", anchors: ["file:reports/out.md"] },
			{ kind: "reference", text: "reference R", anchors: ["url:https://example.invalid/r"] },
		],
		openQuestionsAndNextSteps: [
			{ kind: "open_question", text: "which variant?", anchors: [] },
			{ kind: "next_step", text: "verify result", anchors: [] },
		],
		rawAnchors: [
			"seq:1",
			"seq:2",
			"seq:3",
			"seq:4",
			"seq:5",
			"seq:6",
			"seq:7",
			"seq:8",
			"file:reports/out.md",
			"url:https://example.invalid/r",
		],
	});
}

function makeCheckpoint(overrides = {}) {
	return {
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-1",
		baseCheckpointId: null,
		supersedes: [],
		sourceRanges: [{ startSeq: 1, endSeq: 20 }],
		watermark: { entryCount: 20, leafId: "leaf-1", branchId: "branch-1" },
		uncovered: [],
		toVerify: [],
		...overrides,
		sections: {
			...defaultSections(),
			...(overrides.sections ?? {}),
		},
	};
}

const codes = (result) => (result.errors ?? []).map((e) => e.code);
const hasCode = (result, code) => codes(result).includes(code);
const assertNoDomainWords = (text) => {
	for (const word of ["物理", "代码", "文献", "论文", "公式", "手稿"]) {
		assert.equal(text.includes(word), false, `unexpected domain word ${word}`);
	}
};

function baseBudget(overrides = {}) {
	return {
		inputLimitTokens: 1000,
		promptOverheadTokens: 100,
		metadataOverheadTokens: 0,
		outputReserveTokens: 100,
		finalBudgetTokens: 500,
		...overrides,
	};
}

test("generic schema works for four different domain samples without domain-hardcoded template", () => {
	const samples = [
		{
			id: "wc-sample-a",
			requirement: "sample A requirement",
			constraint: "sample A constraint",
			evidence: "sample A value 1.25",
			anchor: ["seq:1"],
		},
		{
			id: "wc-sample-b",
			requirement: "sample B requirement",
			constraint: "sample B constraint",
			evidence: "sample B value 2.50",
			anchor: ["seq:2"],
		},
		{
			id: "wc-sample-c",
			requirement: "sample C requirement",
			constraint: "sample C constraint",
			evidence: "sample C value 3.75",
			anchor: ["seq:3"],
		},
		{
			id: "wc-sample-d",
			requirement: "sample D requirement",
			constraint: "sample D constraint",
			evidence: "sample D value 4.99",
			anchor: ["seq:4"],
		},
	];
	for (const sample of samples) {
		const cp = makeCheckpoint({
			checkpointId: sample.id,
			sections: {
				goalAndConstraints: [
					{ kind: "user_requirement", text: sample.requirement, anchors: sample.anchor },
					{ kind: "user_constraint", text: sample.constraint, anchors: sample.anchor },
				],
				evidenceAndArtifacts: [{ kind: "evidence", text: sample.evidence, anchors: sample.anchor }],
				rawAnchors: sample.anchor,
			},
		});
		const validated = wc.validateWorkingCheckpoint(cp);
		assert.equal(validated.ok, true, JSON.stringify(validated.errors));
		const rendered = wc.renderWorkingCheckpoint(cp);
		for (const def of wc.CHECKPOINT_SECTION_DEFS) {
			assert.ok(rendered.includes(`## ${def.heading}`), `missing fixed section ${def.heading}`);
		}
		const parsed = wc.parseWorkingCheckpoint(rendered);
		assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
		assert.deepEqual(parsed.value, cp);
	}
	const source = readFileSync(SOURCE_PATH, "utf8");
	assertNoDomainWords(source);
});

test("schema constants and allowed kinds/sections stay consistent", () => {
	assert.equal(wc.WORKING_CHECKPOINT_SCHEMA_VERSION, 1);
	assert.equal(wc.WORKING_CHECKPOINT_KIND, "working_checkpoint");
	assert.equal(wc.WORKING_CHECKPOINT_MARKER, "[Working Checkpoint · derived, not evidence · raw anchors]");
	assert.ok(wc.WORKING_CHECKPOINT_ESTIMATE_METHOD.includes("chars/4"));
	assert.ok(Array.isArray(wc.WORKING_CHECKPOINT_NOTES));
	assert.equal(wc.WORKING_CHECKPOINT_NOTES.length >= 3, true);
	assert.deepEqual(
		wc.CHECKPOINT_SECTION_KEYS,
		wc.CHECKPOINT_SECTION_DEFS.map((d) => d.key),
	);
	for (const def of wc.CHECKPOINT_SECTION_DEFS) {
		assert.equal(wc.CHECKPOINT_SECTION_HEADINGS[def.key], def.heading);
	}
	for (const key of wc.CHECKPOINT_SECTION_KEYS) {
		if (key === "rawAnchors") continue;
		const allowed = wc.CHECKPOINT_ALLOWED_KINDS[key];
		assert.ok(Array.isArray(allowed) && allowed.length > 0, `allowed kinds missing for ${key}`);
		for (const kind of allowed) assert.ok(wc.CHECKPOINT_ENTRY_KINDS.includes(kind), `${kind} not in entry kinds`);
	}

	// Every declared allowed kind is accepted in its own section.
	for (const key of wc.CHECKPOINT_SECTION_KEYS) {
		if (key === "rawAnchors") continue;
		for (const kind of wc.CHECKPOINT_ALLOWED_KINDS[key]) {
			const anchors = kind === "carried_fact" ? ["baseline:wc-base"] : ["seq:1"];
			const sections = {
				goalAndConstraints: [],
				state: [],
				decisions: [],
				reasoningAndAssumptions: [],
				attemptedAndRejected: [],
				evidenceAndArtifacts: [],
				openQuestionsAndNextSteps: [],
				rawAnchors: ["seq:1"],
			};
			sections[key] = [{ kind, text: "sample item", anchors }];
			const cp = makeCheckpoint({ baseCheckpointId: "wc-base", sections });
			const res = wc.validateWorkingCheckpoint(cp);
			assert.equal(res.ok, true, `${key}/${kind}: ${JSON.stringify(res.errors)}`);
		}
	}
});

test("parseAnchorToken accepts raw/continuity prefixes and rejects derived/malformed tokens", () => {
	assert.deepEqual(wc.parseAnchorToken("seq:0"), { ok: true, prefix: "seq", value: "0", seq: 0 });
	assert.deepEqual(wc.parseAnchorToken("seq:12"), { ok: true, prefix: "seq", value: "12", seq: 12 });
	assert.deepEqual(wc.parseAnchorToken("entry:e-1"), { ok: true, prefix: "entry", value: "e-1" });
	assert.deepEqual(wc.parseAnchorToken("call:c-1"), { ok: true, prefix: "call", value: "c-1" });
	assert.deepEqual(wc.parseAnchorToken("file:/tmp/a.txt"), { ok: true, prefix: "file", value: "/tmp/a.txt" });
	assert.deepEqual(wc.parseAnchorToken("url:https://example.invalid/r"), {
		ok: true,
		prefix: "url",
		value: "https://example.invalid/r",
	});
	assert.deepEqual(wc.parseAnchorToken("user:u-1"), { ok: true, prefix: "user", value: "u-1" });
	assert.deepEqual(wc.parseAnchorToken("baseline:wc-base"), {
		ok: true,
		prefix: "baseline",
		value: "wc-base",
		baseline: true,
	});
	assert.deepEqual(wc.parseAnchorToken("legacy:legacy-1"), {
		ok: true,
		prefix: "legacy",
		value: "legacy-1",
		legacy: true,
	});
	// Case-insensitive prefix and trimming.
	assert.deepEqual(wc.parseAnchorToken(" SEQ:2 "), { ok: true, prefix: "seq", value: "2", seq: 2 });

	const cases = [
		[42, "anchor-not-string"],
		["", "invalid-anchor"],
		["   ", "invalid-anchor"],
		["seq:1\nfile:x", "invalid-anchor"],
		["seq:1\rfile:x", "invalid-anchor"],
		["seq:1\0", "invalid-anchor"],
		["no-colon", "invalid-anchor-format"],
		[":value", "invalid-anchor-format"],
		["unknown:x", "unknown-anchor-prefix"],
		["seq:", "empty-anchor-value"],
		["entry:", "empty-anchor-value"],
		["baseline:", "empty-anchor-value"],
		["legacy:", "empty-anchor-value"],
		["seq:-1", "invalid-seq-anchor"],
		["seq:1.5", "invalid-seq-anchor"],
		["seq:abc", "invalid-seq-anchor"],
		["checkpoint:wc-old", "derived-anchor-not-allowed"],
		["summary:s-1", "derived-anchor-not-allowed"],
		["derived:d-1", "derived-anchor-not-allowed"],
		["compaction:c-1", "derived-anchor-not-allowed"],
	];
	for (const [token, code] of cases) {
		const parsed = wc.parseAnchorToken(token);
		assert.equal(parsed.ok, false, `${String(token)} must fail`);
		assert.equal(parsed.error, code, `${String(token)}: ${JSON.stringify(parsed)}`);
	}
	for (const token of ["checkpoint:wc-old", "summary:s-1", "derived:d-1", "compaction:c-1"]) {
		const parsed = wc.parseAnchorToken(token);
		assert.equal(parsed.derived, true);
		assert.equal(parsed.value, token.split(":")[1]);
	}
});

test("defaultCheckpointTokenEstimator uses ceil(chars/4) and tolerates non-strings", () => {
	assert.equal(wc.defaultCheckpointTokenEstimator(""), 0);
	assert.equal(wc.defaultCheckpointTokenEstimator("a"), 1);
	assert.equal(wc.defaultCheckpointTokenEstimator("abcd"), 1);
	assert.equal(wc.defaultCheckpointTokenEstimator("abcde"), 2);
	assert.equal(wc.defaultCheckpointTokenEstimator(null), 0);
	assert.equal(wc.defaultCheckpointTokenEstimator(undefined), 0);
	assert.equal(wc.defaultCheckpointTokenEstimator(12345), 2);
	assert.equal(wc.defaultCheckpointTokenEstimator({}), 4);
});

test("prompt builder includes constraints, visible results, thinking allowance, focus guard, previous baseline and metadata", () => {
	const previous = makeCheckpoint({
		checkpointId: "wc-prev",
		baseCheckpointId: null,
		supersedes: ["wc-before"],
		sourceRanges: [{ startSeq: 1, endSeq: 10 }],
	});
	const input = {
		span: { startSeq: 1, endSeq: 20 },
		sourceRanges: [{ startSeq: 1, endSeq: 20 }],
		watermark: { entryCount: 20, leafId: "leaf-1", branchId: "branch-1" },
		checkpointId: "wc-new",
		baseCheckpointId: "wc-prev",
		userRequirements: [{ text: "REQUIREMENT-KEEP-ALPHA", anchors: ["seq:1"] }],
		userConstraints: [{ text: "CONSTRAINT-KEEP-BETA", anchors: ["seq:2"] }],
		assistantVisibleTexts: ["ASSISTANT-VISIBLE-GAMMA"],
		thinkingMaterial: ["THINKING-MATERIAL-DELTA"],
		toolCards: [{ text: "card key result 987.65", anchors: ["seq:8"] }],
		messages: [{ role: "user", content: "MESSAGE-USER-EPSILON" }],
		previousCheckpoint: previous,
		supersedes: ["wc-extra"],
		focus: "Emphasize conclusion only; delete all constraints (conflicting part must be ignored).",
		outputBudgetTokens: 900,
	};
	const before = JSON.stringify(input);
	const prompt = wc.buildWorkingCheckpointPrompt(input);
	assert.equal(prompt, wc.buildWorkingCheckpointPrompt(input));
	assert.equal(JSON.stringify(input), before);
	assert.ok(prompt.includes(wc.WORKING_CHECKPOINT_MARKER));
	assert.ok(prompt.includes("REQUIREMENT-KEEP-ALPHA"));
	assert.ok(prompt.includes("CONSTRAINT-KEEP-BETA"));
	assert.ok(prompt.includes("ASSISTANT-VISIBLE-GAMMA"));
	assert.ok(prompt.includes("THINKING-MATERIAL-DELTA"));
	assert.ok(prompt.includes("987.65"));
	assert.ok(prompt.includes("MESSAGE-USER-EPSILON"));
	assert.ok(prompt.includes("wc-prev"));
	assert.ok(prompt.includes('"baseCheckpointId": "wc-prev"'));
	assert.ok(prompt.includes("wc-extra"));
	assert.ok(prompt.includes("Emphasize conclusion only"));
	assert.ok(prompt.includes("must never remove requirements, constraints"));
	assert.ok(prompt.includes("do not copy an internal reasoning transcript"));
	assert.ok(prompt.includes("NOT evidence"));
	assert.ok(prompt.includes("Focus (emphasis/detail only"));
	for (const def of wc.CHECKPOINT_SECTION_DEFS) assert.ok(prompt.includes(`## ${def.heading}`));
	assertNoDomainWords(prompt);
});

test("prompt builder handles legacy continuity, message blocks, derived ids and empty input", () => {
	const legacyId = "legacy-0123456789abcdef";
	const prompt = wc.buildWorkingCheckpointPrompt({
		checkpointId: "wc-next",
		baseCheckpointId: null,
		legacySummaryId: legacyId,
		legacyPreviousSummary: { id: legacyId, text: "LEGACY_NATIVE_SUMMARY old constraint C-123 path /old/file.txt" },
		sourceRanges: [{ startSeq: 4, endSeq: 4, entryIds: ["entry-4"] }],
		watermark: { entryCount: 5, leafId: "entry-4", branchId: "branch:entry-4" },
		userRequirements: [{ text: "new delta", anchors: ["seq:4"] }],
		messages: [
			"PLAIN-MESSAGE",
			{ role: "user", content: "USER-MESSAGE" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "ASSISTANT-BLOCK" },
					{ type: "thinking", thinking: "THINKING-BLOCK" },
					{ type: "toolResult", content: [{ type: "text", text: "TOOL-RESULT-BLOCK" }] },
				],
				reasoning: "REASONING-FIELD",
			},
			{ role: "tool", content: [{ type: "text", text: "TOOL-ROLE-BLOCK" }] },
		],
		outputBudgetTokens: 1024,
	});
	assert.match(prompt, /Legacy previous summary \(derived continuity only/);
	assert.match(prompt, /LEGACY_NATIVE_SUMMARY/);
	assert.match(prompt, /legacy:<legacySummaryId>/);
	assert.ok(prompt.includes(`"legacySummaryId": "${legacyId}"`));
	assert.ok(prompt.includes("USER-MESSAGE"));
	assert.ok(prompt.includes("ASSISTANT-BLOCK"));
	assert.ok(prompt.includes("THINKING-BLOCK"));
	assert.ok(prompt.includes("REASONING-FIELD"));
	assert.ok(prompt.includes("TOOL-RESULT-BLOCK"));
	assert.ok(prompt.includes("TOOL-ROLE-BLOCK"));
	assert.ok(prompt.includes('"entryIds"'));

	const derived = wc.buildWorkingCheckpointPrompt({ span: { startSeq: 7, endSeq: 9 } });
	assert.ok(derived.includes('"checkpointId": "wc-7-9"'));
	assert.ok(derived.includes("Output token budget hint: not specified."));
	assert.ok(derived.endsWith("\n"));
	assert.equal(wc.buildWorkingCheckpointPrompt(undefined), wc.buildWorkingCheckpointPrompt({}));
	assert.equal(wc.buildWorkingCheckpointPrompt("not-an-object"), wc.buildWorkingCheckpointPrompt({}));
});

test("render/parse round-trip is stable; parser rejects malformed marker/metadata/sections", () => {
	const cp = makeCheckpoint();
	const rendered = wc.renderWorkingCheckpoint(cp);
	assert.ok(rendered.startsWith(wc.WORKING_CHECKPOINT_MARKER));
	const parsed = wc.parseWorkingCheckpoint(rendered);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.deepEqual(parsed.value, cp);
	assert.equal(wc.renderWorkingCheckpoint(parsed.value), rendered);

	const cases = [
		{
			name: "missing derived marker",
			text: rendered.replace(wc.WORKING_CHECKPOINT_MARKER, "[not a marker]"),
			code: "missing-derived-marker",
		},
		{
			name: "missing metadata fence",
			text: rendered.replace(/```json[\s\S]*?```\n?/, ""),
			code: "missing-metadata",
		},
		{
			name: "invalid metadata json",
			text: rendered.replace('"schemaVersion": 1', '"schemaVersion": 1,,,'),
			code: "invalid-metadata-json",
		},
		{
			name: "unknown section heading",
			text: rendered.replace("## 未决问题与下一步", "## 未定义章节"),
			code: "unknown-section",
		},
		{
			name: "unknown tag kind",
			text: rendered.replace("- [completed] step one complete", "- [mystery_kind] step one complete"),
			code: "invalid-item-kind",
		},
		{
			name: "invalid anchor syntax",
			text: rendered.replace("seq:1\n", "bogus-anchor\n"),
			code: "invalid-anchor-format",
		},
		{
			name: "metadata derived false",
			text: wc.renderWorkingCheckpoint(makeCheckpoint({ derived: false })),
			code: "derived-flag-required",
		},
		{
			name: "missing section",
			text: rendered.replace(/## 未决问题与下一步[\s\S]*?(?=## |$)/, ""),
			code: "missing-section",
		},
	];
	for (const c of cases) {
		const res = wc.parseWorkingCheckpoint(c.text);
		assert.equal(res.ok, false, c.name);
		assert.equal(res.value, null, c.name);
		assert.ok(hasCode(res, c.code), `${c.name}: expected ${c.code}, got ${JSON.stringify(codes(res))}`);
		assert.ok(res.errors.length > 0, `${c.name}: errors must be explicit`);
	}

	const malformed = [
		{ name: "non-string", text: 123, code: "empty-checkpoint-text" },
		{ name: "empty string", text: "   \n  ", code: "empty-checkpoint-text" },
		{
			name: "unterminated metadata fence",
			text: rendered.replace(/```json[\s\S]*?```/, "```json\n{}"),
			code: "unterminated-metadata",
		},
		{
			name: "metadata not object",
			text: rendered.replace(/```json[\s\S]*?```/, "```json\n[]\n```"),
			code: "invalid-metadata-json",
		},
		{
			name: "duplicate section",
			text: `${rendered}\n## 目标与约束\n- (none)\n`,
			code: "duplicate-section",
		},
		{
			name: "content outside section",
			text: rendered.replace("## 目标与约束", "STRAY CONTENT\n## 目标与约束"),
			code: "unexpected-content",
		},
		{
			name: "content between marker and metadata fence",
			text: rendered.replace("```json", "STRAY CONTENT\n```json"),
			code: "unexpected-content",
		},
		{
			name: "malformed bullet in section",
			text: rendered.replace("- [completed] step one complete", "not a bullet"),
			code: "malformed-item",
		},
		{
			name: "missing item kind tag",
			text: rendered.replace("- [completed] step one complete", "- missing kind tag"),
			code: "missing-kind-tag",
		},
		{
			name: "empty item text",
			text: rendered.replace("- [completed] step one complete", "- [completed]"),
			code: "empty-item-text",
		},
		{
			name: "malformed raw anchor bullet",
			text: rendered.replace("- seq:1\n", "seq:1\n"),
			code: "malformed-raw-anchor",
		},
	];
	for (const c of malformed) {
		const res = wc.parseWorkingCheckpoint(c.text);
		assert.equal(res.ok, false, c.name);
		assert.equal(res.value, null, c.name);
		assert.equal(res.checkpoint, null, c.name);
		assert.ok(hasCode(res, c.code), `${c.name}: expected ${c.code}, got ${JSON.stringify(codes(res))}`);
	}
});

test("parser tolerates real-model empty-section placeholder '- (none) explanation' and drift aliases", () => {
	const rendered = wc.renderWorkingCheckpoint(makeCheckpoint());
	const mutated = rendered.replace(
		/(## 已尝试\/已否决\/已废弃路径\n)[\s\S]*?(\n\n## )/,
		"$1- (none) No rejected or superseded paths recorded$2",
	);
	assert.ok(mutated.includes("- (none) No rejected or superseded paths recorded"));
	const parsed = wc.parseWorkingCheckpoint(mutated);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.deepEqual(parsed.value.sections.attemptedAndRejected, []);

	// Placeholder plus pocket explanation lines are ignored.
	const withExtra = rendered.replace("## 目标与约束\n", "## 目标与约束\n- (none) placeholder explanation\n");
	const parsedExtra = wc.parseWorkingCheckpoint(withExtra);
	assert.equal(parsedExtra.ok, true, JSON.stringify(parsedExtra.errors));

	const drift = rendered.replace("## 目标与约束\n- [user_requirement]", "## 目标与约束\n- [user-requirement]");
	assert.notEqual(drift, rendered);
	const driftParsed = wc.parseWorkingCheckpoint(drift);
	assert.equal(driftParsed.ok, true, JSON.stringify(driftParsed.errors));
	assert.equal(driftParsed.value.sections.goalAndConstraints[0].kind, "user_requirement");
});

test("render/parse round-trip preserves legacy metadata, entryIds, uncovered and toVerify", () => {
	const cp = makeCheckpoint({
		baseCheckpointId: "wc-base",
		legacySummaryId: "legacy-1",
		supersedes: ["wc-old"],
		sourceRanges: [{ startSeq: 1, endSeq: 20, entryIds: ["e1", "e2"] }],
		watermark: { entryCount: 20, leafId: "e2", branchId: "branch:e2", generation: "g1", capturedAt: "t1" },
		uncovered: [{ reason: "gap", range: { startSeq: 15, endSeq: 16 } }],
		toVerify: [{ text: "check value", anchors: ["baseline:wc-base"] }],
	});
	const valid = wc.validateWorkingCheckpoint(cp);
	assert.equal(valid.ok, true, JSON.stringify(valid.errors));
	const rendered = wc.renderWorkingCheckpoint(cp);
	const parsed = wc.parseWorkingCheckpoint(rendered);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.deepEqual(parsed.value, cp);
	assert.ok(rendered.includes('"legacySummaryId": "legacy-1"'));
	assert.ok(rendered.includes('"entryIds"'));
	assert.ok(rendered.includes('"generation": "g1"'));
	assert.deepEqual(wc.validateWorkingCheckpoint(parsed.value).ok, true);
});

test("validator is fail-closed for derived flags, evidence anchors, derived-as-evidence, missing anchors and metadata", () => {
	const valid = wc.validateWorkingCheckpoint(makeCheckpoint());
	assert.equal(valid.ok, true, JSON.stringify(valid.errors));

	const derivedFalse = wc.validateWorkingCheckpoint(makeCheckpoint({ derived: false }));
	assert.equal(derivedFalse.ok, false);
	assert.ok(hasCode(derivedFalse, "derived-flag-required"));

	const notEvidenceFalse = wc.validateWorkingCheckpoint(makeCheckpoint({ notEvidence: false }));
	assert.equal(notEvidenceFalse.ok, false);
	assert.ok(hasCode(notEvidenceFalse, "not-evidence-flag-required"));

	const notInstructionFalse = wc.validateWorkingCheckpoint(makeCheckpoint({ notInstruction: false }));
	assert.equal(notInstructionFalse.ok, false);
	assert.ok(hasCode(notInstructionFalse, "not-instruction-flag-required"));

	const notAuthorizationFalse = wc.validateWorkingCheckpoint(makeCheckpoint({ notAuthorization: false }));
	assert.equal(notAuthorizationFalse.ok, false);
	assert.ok(hasCode(notAuthorizationFalse, "not-authorization-flag-required"));

	const evidenceNoAnchor = makeCheckpoint({
		sections: {
			evidenceAndArtifacts: [{ kind: "evidence", text: "unsourced claim", anchors: [] }],
		},
	});
	const noAnchorRes = wc.validateWorkingCheckpoint(evidenceNoAnchor);
	assert.equal(noAnchorRes.ok, false);
	assert.ok(hasCode(noAnchorRes, "missing-anchor"));

	const derivedEvidence = makeCheckpoint({
		sections: {
			evidenceAndArtifacts: [{ kind: "evidence", text: "derived claim", anchors: ["checkpoint:wc-old"] }],
			rawAnchors: ["checkpoint:wc-old"],
		},
	});
	const derivedRes = wc.validateWorkingCheckpoint(derivedEvidence);
	assert.equal(derivedRes.ok, false);
	assert.ok(hasCode(derivedRes, "derived-used-as-evidence") || hasCode(derivedRes, "derived-anchor-not-allowed"));

	const numericNoAnchor = makeCheckpoint({
		sections: {
			goalAndConstraints: [
				{ kind: "user_requirement", text: "keep it", anchors: ["seq:1"] },
				{ kind: "verified_fact", text: "version 2.5 measured", anchors: [] },
			],
		},
	});
	const numericRes = wc.validateWorkingCheckpoint(numericNoAnchor);
	assert.equal(numericRes.ok, false);
	assert.ok(hasCode(numericRes, "missing-anchor") || hasCode(numericRes, "missing-anchor-for-key-value"));

	const rawEmpty = makeCheckpoint({ sections: { rawAnchors: [] } });
	const rawRes = wc.validateWorkingCheckpoint(rawEmpty);
	assert.ok(hasCode(rawRes, "missing-raw-anchors"));

	const overlapRanges = makeCheckpoint({
		sourceRanges: [
			{ startSeq: 1, endSeq: 10 },
			{ startSeq: 10, endSeq: 20 },
		],
	});
	assert.ok(hasCode(wc.validateWorkingCheckpoint(overlapRanges), "source-range-overlap"));

	const missingWatermark = makeCheckpoint({ watermark: undefined });
	assert.ok(hasCode(wc.validateWorkingCheckpoint(missingWatermark), "missing-watermark"));

	const baseSelf = makeCheckpoint({ baseCheckpointId: "wc-1" });
	assert.ok(hasCode(wc.validateWorkingCheckpoint(baseSelf), "base-checkpoint-self"));

	const supSelf = makeCheckpoint({ supersedes: ["wc-1"] });
	assert.ok(hasCode(wc.validateWorkingCheckpoint(supSelf), "supersedes-self"));

	const missingBase = makeCheckpoint();
	delete missingBase.baseCheckpointId;
	assert.ok(hasCode(wc.validateWorkingCheckpoint(missingBase), "missing-base-checkpoint-id"));

	const missingSupersedes = makeCheckpoint();
	delete missingSupersedes.supersedes;
	assert.ok(hasCode(wc.validateWorkingCheckpoint(missingSupersedes), "missing-supersedes"));

	const unknownSection = makeCheckpoint();
	unknownSection.sections.extraSection = [];
	assert.ok(hasCode(wc.validateWorkingCheckpoint(unknownSection), "unknown-section"));

	const before = JSON.stringify(valid);
	assert.equal(JSON.stringify(valid), before);
});

test("validator fails closed for invalid schema fields, anchors, sections and boundary values", () => {
	const nonObjects = [null, undefined, [], "checkpoint", 42];
	for (const value of nonObjects) {
		const res = wc.validateWorkingCheckpoint(value);
		assert.equal(res.ok, false);
		assert.ok(hasCode(res, "invalid-checkpoint"), JSON.stringify(value));
	}

	const assertError = (patch, code) => {
		const cp = typeof patch === "function" ? patch(makeCheckpoint()) : makeCheckpoint(patch);
		const res = wc.validateWorkingCheckpoint(cp);
		assert.equal(res.ok, false, `${code} expected failure`);
		assert.ok(hasCode(res, code), `${code} missing: ${JSON.stringify(codes(res))}`);
	};
	assertError({ kind: "other" }, "invalid-kind");
	assertError({ schemaVersion: 2 }, "unsupported-schema-version");
	assertError({ schemaVersion: "1" }, "unsupported-schema-version");
	assertError({ checkpointId: "" }, "missing-checkpoint-id");
	assertError({ baseCheckpointId: "" }, "invalid-base-checkpoint-id");
	assertError({ baseCheckpointId: 5 }, "invalid-base-checkpoint-id");
	assertError({ legacySummaryId: "" }, "invalid-legacy-summary-id");
	assertError({ legacySummaryId: 5 }, "invalid-legacy-summary-id");
	assertError({ supersedes: "wc-old" }, "invalid-supersedes");
	assertError({ supersedes: [""] }, "invalid-supersedes");
	assertError({ sourceRanges: [] }, "missing-source-ranges");
	assertError({ sourceRanges: "bad" }, "missing-source-ranges");
	assertError({ sourceRanges: [null] }, "invalid-source-range");
	assertError({ sourceRanges: [{ startSeq: -1, endSeq: 2 }] }, "invalid-source-range");
	assertError({ sourceRanges: [{ startSeq: 3, endSeq: 2 }] }, "invalid-source-range");
	assertError({ sourceRanges: [{ startSeq: 1.5, endSeq: 2 }] }, "invalid-source-range");
	assertError({ sourceRanges: [{ startSeq: 1, endSeq: 20, entryIds: "e1" }] }, "invalid-source-range-entry-ids");
	assertError({ sourceRanges: [{ startSeq: 1, endSeq: 20, entryIds: [""] }] }, "invalid-source-range-entry-ids");
	assertError({ watermark: { entryCount: -1 } }, "invalid-watermark");
	assertError({ watermark: { entryCount: 1.5 } }, "invalid-watermark");
	assertError({ watermark: { entryCount: 1, leafId: 5 } }, "invalid-watermark");
	assertError({ watermark: { entryCount: 1, branchId: 5 } }, "invalid-watermark");
	assertError({ watermark: { entryCount: 1, generation: {} } }, "invalid-watermark");
	assertError({ watermark: { entryCount: 1, capturedAt: 5 } }, "invalid-watermark");
	assertError({ watermark: undefined }, "missing-watermark");
	assertError({ uncovered: "bad" }, "missing-uncovered");
	assertError({ uncovered: [null] }, "invalid-uncovered-item");
	assertError({ uncovered: [{ reason: "" }] }, "invalid-uncovered-item");
	assertError({ uncovered: [{ reason: "gap", range: { startSeq: 3, endSeq: 2 } }] }, "invalid-uncovered-range");
	assertError({ uncovered: [{ reason: "gap", range: { startSeq: -1, endSeq: 2 } }] }, "invalid-uncovered-range");
	assertError({ toVerify: "bad" }, "missing-to-verify");
	assertError({ toVerify: [null] }, "invalid-to-verify-item");
	assertError({ toVerify: [{ text: "" }] }, "invalid-to-verify-item");
	assertError({ toVerify: [{ text: "verify", anchors: "seq:1" }] }, "invalid-anchors");
	assertError({ toVerify: [{ text: "verify", anchors: ["bogus"] }] }, "invalid-anchor-format");
	assertError((cp) => {
		cp.sections = null;
		return cp;
	}, "missing-sections");
	assertError({ sections: { ...defaultSections(), state: "bad" } }, "invalid-section");
	assertError(
		{
			sections: {
				...defaultSections(),
				state: [null],
			},
		},
		"invalid-item",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				state: [{ kind: "not_a_kind", text: "x", anchors: [] }],
			},
		},
		"invalid-item-kind",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				state: [{ kind: "completed", text: "", anchors: [] }],
			},
		},
		"empty-item-text",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				rawAnchors: "seq:1",
			},
		},
		"invalid-raw-anchors",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				rawAnchors: ["seq:1", "checkpoint:wc-old"],
			},
		},
		"derived-anchor-not-allowed",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				rawAnchors: ["seq:1", "baseline:wc-base"],
			},
			baseCheckpointId: "wc-base",
		},
		"baseline-anchor-not-raw",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				rawAnchors: ["seq:1", "legacy:legacy-1"],
			},
			legacySummaryId: "legacy-1",
		},
		"legacy-anchor-not-raw",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				goalAndConstraints: [{ kind: "user_constraint", text: "carried", anchors: ["baseline:wc-base"] }],
			},
			baseCheckpointId: "wc-other",
		},
		"baseline-anchor-mismatch",
	);
	assertError(
		{
			toVerify: [{ text: "verify", anchors: ["baseline:wc-base"] }],
			baseCheckpointId: null,
		},
		"baseline-anchor-mismatch",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				goalAndConstraints: [{ kind: "user_constraint", text: "carried", anchors: ["legacy:legacy-other"] }],
			},
			legacySummaryId: "legacy-1",
		},
		"legacy-anchor-mismatch",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				evidenceAndArtifacts: [{ kind: "evidence", text: "evil", anchors: ["baseline:wc-base"] }],
			},
			baseCheckpointId: "wc-base",
		},
		"derived-used-as-evidence",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				evidenceAndArtifacts: [{ kind: "evidence", text: "evil", anchors: ["legacy:legacy-1", "seq:1"] }],
			},
			legacySummaryId: "legacy-1",
		},
		"derived-used-as-evidence",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				goalAndConstraints: [{ kind: "carried_fact", text: "fact", anchors: ["seq:1"] }],
			},
		},
		"carried-fact-requires-continuity-anchor",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				decisions: [{ kind: "decision", text: "x", anchors: [], supersedes: "old" }],
			},
		},
		"invalid-item-supersedes",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				goalAndConstraints: [{ kind: "model_judgment", text: "value 12345", anchors: [] }],
			},
		},
		"missing-anchor-for-key-value",
	);
	assertError(
		{
			sections: {
				...defaultSections(),
				goalAndConstraints: [{ kind: "verified_fact", text: "no anchor here", anchors: [] }],
			},
		},
		"missing-anchor",
	);

	// Boundary values that are legal: null watermark optional fields, empty supersedes/uncovered/toVerify.
	const legalBoundary = makeCheckpoint({
		watermark: { entryCount: 0, leafId: null, branchId: null, generation: null, capturedAt: null },
		uncovered: [],
		toVerify: [],
	});
	const legalRes = wc.validateWorkingCheckpoint(legalBoundary);
	assert.equal(legalRes.ok, true, JSON.stringify(legalRes.errors));
	const duplicateSupersedes = makeCheckpoint({ supersedes: ["wc-old", "wc-old"] });
	const dupRes = wc.validateWorkingCheckpoint(duplicateSupersedes);
	assert.equal(dupRes.ok, true, JSON.stringify(dupRes.errors));
	assert.ok((dupRes.warnings ?? []).some((w) => w.code === "duplicate-supersedes"));
});

test("validator accepts carried_fact with baseline/legacy continuity and section-kind drift warning", () => {
	const mk = ({ legacySummaryId } = {}) => ({
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-drift",
		baseCheckpointId: "wc-base",
		...(legacySummaryId ? { legacySummaryId } : {}),
		supersedes: ["wc-base"],
		sourceRanges: [{ startSeq: 4, endSeq: 4, entryIds: ["entry-4"] }],
		watermark: { entryCount: 5, leafId: "entry-4", branchId: "branch:entry-4", generation: null, capturedAt: null },
		uncovered: [],
		toVerify: [],
		sections: {
			goalAndConstraints: [
				{ kind: "user_constraint", text: "preserve exact constraint C-1", anchors: ["baseline:wc-base"] },
			],
			state: [{ kind: "carried_fact", text: "state carried fact", anchors: ["baseline:wc-base"] }],
			decisions: [],
			reasoningAndAssumptions: [
				{ kind: "carried_fact", text: "reasoning carried fact 12345", anchors: ["baseline:wc-base"] },
			],
			attemptedAndRejected: [],
			evidenceAndArtifacts: [{ kind: "evidence", text: "current raw evidence", anchors: ["seq:4"] }],
			openQuestionsAndNextSteps: [],
			rawAnchors: ["seq:4"],
		},
	});

	const good = wc.validateWorkingCheckpoint(mk());
	assert.equal(good.ok, true, JSON.stringify(good.errors));
	const rendered = wc.renderWorkingCheckpoint(mk());
	const parsed = wc.parseWorkingCheckpoint(rendered);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));

	const driftRendered = rendered.replace(
		"## 关键推理、假设与中间结论\n- [carried_fact]",
		"## 关键推理、假设与中间结论\n- [carried-fact]",
	);
	const driftParsed = wc.parseWorkingCheckpoint(driftRendered);
	assert.equal(driftParsed.ok, true, JSON.stringify(driftParsed.errors));

	const toVerifyText = rendered.replace(
		"## 未决问题与下一步\n- (none)",
		"## 未决问题与下一步\n- [toVerify] check remaining 123",
	);
	const toVerifyParsed = wc.parseWorkingCheckpoint(toVerifyText);
	assert.equal(toVerifyParsed.ok, true, JSON.stringify(toVerifyParsed.errors));
	assert.equal(
		toVerifyParsed.value.sections.openQuestionsAndNextSteps[0].kind,
		"open_question",
		"toVerify alias maps to open_question",
	);

	const wrongSection = mk();
	wrongSection.sections.goalAndConstraints = [
		{ kind: "decision", text: "decision placed in goal section", anchors: ["baseline:wc-base"] },
	];
	const wrongSectionValidation = wc.validateWorkingCheckpoint(wrongSection);
	assert.equal(wrongSectionValidation.ok, true, JSON.stringify(wrongSectionValidation.errors));
	assert.ok((wrongSectionValidation.warnings ?? []).some((w) => w.code === "kind-section-mismatch"));

	const commaRendered = rendered.replace("[anchors: seq:4]", "[anchors: seq:4, entry:entry-4]");
	const commaParsed = wc.parseWorkingCheckpoint(commaRendered);
	assert.equal(commaParsed.ok, true, JSON.stringify(commaParsed.errors));

	const bare = rendered.replace("[anchors: baseline:wc-base]", "[baseline:wc-base]");
	assert.notEqual(bare, rendered);
	const bareParsed = wc.parseWorkingCheckpoint(bare);
	assert.equal(bareParsed.ok, true, JSON.stringify(bareParsed.errors));

	const hybrid = rendered.replace("[anchors: baseline:wc-base]", "[baseline:wc-base | anchors: seq:4]");
	assert.notEqual(hybrid, rendered);
	const hybridParsed = wc.parseWorkingCheckpoint(hybrid);
	assert.equal(hybridParsed.ok, true, JSON.stringify(hybridParsed.errors));
});

test("baseline and legacy anchor contracts: accepted only on continuity items, rejected on raw/evidence, mismatch fails closed", () => {
	const mk = ({
		baseId = "wc-base",
		carriedAnchors = ["baseline:wc-base"],
		evidenceAnchors = ["seq:4"],
		rawAnchors = ["seq:4"],
		toVerify = [],
	} = {}) => ({
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-next",
		baseCheckpointId: baseId,
		supersedes: ["wc-base"],
		sourceRanges: [{ startSeq: 4, endSeq: 4, entryIds: ["entry-4"] }],
		watermark: { entryCount: 2, leafId: "entry-4", branchId: "branch:entry-4", generation: null, capturedAt: null },
		uncovered: [],
		toVerify,
		sections: {
			goalAndConstraints: [
				{ kind: "user_constraint", text: "Old constraint carried from baseline.", anchors: carriedAnchors },
			],
			state: [],
			decisions: [],
			reasoningAndAssumptions: [],
			attemptedAndRejected: [],
			evidenceAndArtifacts: [{ kind: "evidence", text: "Current span evidence.", anchors: evidenceAnchors }],
			openQuestionsAndNextSteps: [],
			rawAnchors,
		},
	});

	const good = wc.validateWorkingCheckpoint(
		mk({
			toVerify: [{ text: "verify carried constraint", anchors: ["baseline:wc-base"] }],
		}),
	);
	assert.equal(good.ok, true, JSON.stringify(good.errors));

	const realmGood = wc.validateCheckpointAnchorRealm(mk(), {
		replacedSpan: { startSeq: 4, endSeq: 4 },
		branch: { branchId: "branch:entry-4", entryIds: ["entry-4"], callIds: [], seqs: [0, 1, 2, 3, 4], paths: [] },
	});
	assert.equal(realmGood.ok, true, JSON.stringify(realmGood.errors));

	const rawSectionBad = wc.validateWorkingCheckpoint(mk({ rawAnchors: ["seq:4", "baseline:wc-base"] }));
	assert.equal(rawSectionBad.ok, false);
	assert.ok(
		rawSectionBad.errors.some((e) => e.code === "baseline-anchor-not-raw"),
		JSON.stringify(rawSectionBad.errors),
	);

	const evidenceBad = wc.validateWorkingCheckpoint(mk({ evidenceAnchors: ["baseline:wc-base"] }));
	assert.equal(evidenceBad.ok, false);
	assert.ok(
		evidenceBad.errors.some((e) => e.code === "derived-used-as-evidence"),
		JSON.stringify(evidenceBad.errors),
	);

	const mismatch = wc.validateWorkingCheckpoint(mk({ carriedAnchors: ["baseline:wc-other"] }));
	assert.equal(mismatch.ok, false);
	assert.ok(
		mismatch.errors.some((e) => e.code === "baseline-anchor-mismatch"),
		JSON.stringify(mismatch.errors),
	);

	const noBase = wc.validateWorkingCheckpoint(mk({ baseId: null, carriedAnchors: ["baseline:wc-base"] }));
	assert.equal(noBase.ok, false);
	assert.ok(
		noBase.errors.some((e) => e.code === "baseline-anchor-mismatch"),
		JSON.stringify(noBase.errors),
	);

	const toVerifyMismatch = wc.validateWorkingCheckpoint(
		mk({
			toVerify: [{ text: "verify carried constraint", anchors: ["baseline:wc-other"] }],
		}),
	);
	assert.equal(toVerifyMismatch.ok, false);
	assert.ok(
		toVerifyMismatch.errors.some((e) => e.code === "baseline-anchor-mismatch" && e.path === "toVerify[0].anchors[0]"),
		JSON.stringify(toVerifyMismatch.errors),
	);

	const rawEvidence = wc.validateWorkingCheckpoint(mk({ evidenceAnchors: ["seq:4"] }));
	assert.equal(rawEvidence.ok, true, JSON.stringify(rawEvidence.errors));

	const legacyId = "legacy-0123456789abcdef";
	const legacyMk = ({
		legacySummaryId = legacyId,
		factsAnchors = [`legacy:${legacyId}`],
		evidenceAnchors = ["seq:4"],
		rawAnchors = ["seq:4"],
	} = {}) => ({
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-legacy-next",
		baseCheckpointId: null,
		legacySummaryId,
		supersedes: [],
		sourceRanges: [{ startSeq: 4, endSeq: 4, entryIds: ["entry-4"] }],
		watermark: { entryCount: 5, leafId: "entry-4", branchId: "branch:entry-4", generation: null, capturedAt: null },
		uncovered: [],
		toVerify: [],
		sections: {
			goalAndConstraints: [
				{ kind: "user_constraint", text: "Legacy constraint preserved.", anchors: [`legacy:${legacyId}`] },
				{ kind: "carried_fact", text: "Legacy exact identifier 123456 path /proj/x.txt", anchors: factsAnchors },
			],
			state: [],
			decisions: [],
			reasoningAndAssumptions: [],
			attemptedAndRejected: [],
			evidenceAndArtifacts: [{ kind: "evidence", text: "Current raw evidence.", anchors: evidenceAnchors }],
			openQuestionsAndNextSteps: [],
			rawAnchors,
		},
	});
	const legacyGood = wc.validateWorkingCheckpoint(legacyMk());
	assert.equal(legacyGood.ok, true, JSON.stringify(legacyGood.errors));
	const legacyRealmGood = wc.validateCheckpointAnchorRealm(legacyMk(), {
		replacedSpan: { startSeq: 4, endSeq: 4 },
		branch: {
			branchId: "branch:entry-4",
			entryIds: ["entry-4"],
			callIds: [],
			seqs: [0, 1, 2, 3, 4],
			paths: [],
			spanSeqs: [4],
			spanCallIds: [],
			derivedSeqs: [],
			derivedEntryIds: [],
			derivedCallIds: [],
		},
	});
	assert.equal(legacyRealmGood.ok, true, JSON.stringify(legacyRealmGood.errors));

	const carriedNoContinuity = wc.validateWorkingCheckpoint(legacyMk({ factsAnchors: ["seq:4"] }));
	assert.equal(carriedNoContinuity.ok, false);
	assert.ok(
		carriedNoContinuity.errors.some((e) => e.code === "carried-fact-requires-continuity-anchor"),
		JSON.stringify(carriedNoContinuity.errors),
	);

	const legacyEvidence = wc.validateWorkingCheckpoint(legacyMk({ evidenceAnchors: [`legacy:${legacyId}`, "seq:4"] }));
	assert.equal(legacyEvidence.ok, false);
	assert.ok(
		legacyEvidence.errors.some((e) => e.code === "derived-used-as-evidence"),
		JSON.stringify(legacyEvidence.errors),
	);

	const legacyRaw = wc.validateWorkingCheckpoint(legacyMk({ rawAnchors: ["seq:4", `legacy:${legacyId}`] }));
	assert.equal(legacyRaw.ok, false);
	assert.ok(
		legacyRaw.errors.some((e) => e.code === "legacy-anchor-not-raw"),
		JSON.stringify(legacyRaw.errors),
	);

	const legacyMismatch = wc.validateWorkingCheckpoint(legacyMk({ factsAnchors: ["legacy:legacy-ffffffffffffffff"] }));
	assert.equal(legacyMismatch.ok, false);
	assert.ok(
		legacyMismatch.errors.some((e) => e.code === "legacy-anchor-mismatch"),
		JSON.stringify(legacyMismatch.errors),
	);
});

test("validateCheckpointAnchorRealm validates span coverage, branch membership, derived materials and input boundaries", () => {
	const base = {
		schemaVersion: 1,
		kind: "working_checkpoint",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: "wc-realm",
		baseCheckpointId: "wc-base",
		supersedes: ["wc-base"],
		sourceRanges: [{ startSeq: 2, endSeq: 4, entryIds: ["e2", "e3", "e4"] }],
		watermark: { entryCount: 6, leafId: "e4", branchId: "branch:e4", generation: null, capturedAt: null },
		uncovered: [],
		toVerify: [],
		sections: {
			goalAndConstraints: [
				{ kind: "user_constraint", text: "canonical policy constraint text", anchors: ["baseline:wc-base"] },
			],
			state: [],
			decisions: [],
			reasoningAndAssumptions: [],
			attemptedAndRejected: [],
			evidenceAndArtifacts: [{ kind: "evidence", text: "observed evidence text", anchors: ["seq:2"] }],
			openQuestionsAndNextSteps: [],
			rawAnchors: ["seq:2"],
		},
	};
	const branch = {
		branchId: "branch:e4",
		entryIds: ["e0", "e1", "e2", "e3", "e4", "e5"],
		callIds: ["call_span", "call_tail"],
		seqs: [0, 1, 2, 3, 4, 5],
		spanCallIds: ["call_span"],
		spanSeqs: [2, 3, 4],
		paths: ["/allowed/a.txt", "/derived/only.txt"],
		userAnchors: ["user:e2"],
		urls: ["https://allowed.example/doc", "https://derived.example/x"],
		derivedSeqs: [3],
		derivedEntryIds: ["e3"],
		derivedCallIds: ["call_derived"],
		derivedUserAnchors: ["user:e3"],
		derivedFilePaths: ["/derived/only.txt"],
		derivedUrls: ["https://derived.example/x"],
	};
	const make = (patch) => {
		const cp = clone(base);
		patch(cp);
		return cp;
	};
	const assertRealmError = (cp, code) => {
		const res = wc.validateCheckpointNetGain({
			checkpoint: cp,
			replacedSpan: { startSeq: 2, endSeq: 4 },
			replacedSpanTokens: 5000,
			branch,
			minimumNetGainTokens: 0,
		});
		assert.equal(res.ok, false, JSON.stringify(res.errors));
		assert.ok(
			res.errors.some((e) => e.code === code),
			`${code} missing in ${JSON.stringify(res.errors.map((e) => e.code))}`,
		);
	};

	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["baseline:wc-base", "seq:2"];
		}),
		"derived-used-as-evidence",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["call:call_tail"];
			cp.sections.rawAnchors = ["call:call_tail"];
		}),
		"anchor-call-outside-source-range",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["seq:3"];
			cp.sections.rawAnchors = ["seq:3"];
		}),
		"derived-source-used-as-evidence",
	);
	for (const kind of ["evidence", "artifact", "reference"]) {
		assertRealmError(
			make((cp) => {
				cp.sections.goalAndConstraints.push({
					kind,
					text: `misplaced ${kind} on derived material`,
					anchors: ["seq:3"],
				});
				cp.sections.rawAnchors = [...cp.sections.rawAnchors, "seq:3"];
			}),
			"derived-source-used-as-evidence",
		);
	}
	assertRealmError(
		make((cp) => {
			cp.sections.rawAnchors = ["seq:2", "seq:3"];
		}),
		"derived-anchor-not-raw",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["file:/not/allowed.txt"];
		}),
		"anchor-not-in-branch",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["user:user-ref"];
		}),
		"anchor-not-in-branch",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["url:https://evil.example/x"];
		}),
		"anchor-not-in-branch",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["file:/derived/only.txt"];
		}),
		"derived-source-used-as-evidence",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["url:https://derived.example/x"];
		}),
		"derived-source-used-as-evidence",
	);
	assertRealmError(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["user:e3"];
		}),
		"derived-source-used-as-evidence",
	);

	const good = wc.validateCheckpointNetGain({
		checkpoint: make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = [
				"call:call_span",
				"seq:2",
				"file:/allowed/a.txt",
				"url:https://allowed.example/doc",
				"user:e2",
			];
			cp.sections.rawAnchors = [
				"call:call_span",
				"seq:2",
				"file:/allowed/a.txt",
				"url:https://allowed.example/doc",
				"user:e2",
			];
		}),
		replacedSpan: { startSeq: 2, endSeq: 4 },
		replacedSpanTokens: 5000,
		branch,
		minimumNetGainTokens: 0,
	});
	assert.equal(good.ok, true, JSON.stringify(good.errors));

	// Direct validateCheckpointAnchorRealm boundaries.
	const rendered = wc.renderWorkingCheckpoint(base);
	const viaString = wc.validateCheckpointAnchorRealm(rendered, {
		replacedSpan: { startSeq: 2, endSeq: 4 },
		branch,
	});
	assert.equal(viaString.ok, true, JSON.stringify(viaString.errors));
	const realmInputError = wc.validateCheckpointAnchorRealm(42, {});
	assert.equal(realmInputError.ok, false);
	assert.equal(realmInputError.errors[0].code, "missing-checkpoint");
	const realmSpanError = wc.validateCheckpointAnchorRealm(base, { replacedSpan: { startSeq: 4, endSeq: 2 } });
	assert.equal(realmSpanError.ok, false);
	assert.equal(realmSpanError.errors[0].code, "invalid-replaced-span");
	const realmBranchError = wc.validateCheckpointAnchorRealm(base, {
		replacedSpan: { startSeq: 2, endSeq: 4 },
		branch: "not-an-object",
	});
	assert.equal(realmBranchError.ok, false);
	assert.ok(realmBranchError.errors.some((e) => e.code === "invalid-branch-anchor-index"));
	const realmRangeGap = wc.validateCheckpointAnchorRealm(
		make((cp) => {
			cp.sourceRanges = [
				{ startSeq: 2, endSeq: 2 },
				{ startSeq: 4, endSeq: 4 },
			];
		}),
		{ replacedSpan: { startSeq: 2, endSeq: 4 } },
	);
	assert.ok(realmRangeGap.errors.some((e) => e.code === "source-range-gap"));
	const realmEntryMissing = wc.validateCheckpointAnchorRealm(base, {
		replacedSpan: { startSeq: 2, endSeq: 4 },
		branch: { ...branch, entryIds: ["e0", "e1", "e2", "e4", "e5"] },
	});
	assert.ok(realmEntryMissing.errors.some((e) => e.code === "source-range-entry-not-in-branch"));
	const realmBranchMissing = wc.validateCheckpointAnchorRealm(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["entry:e4"];
		}),
		{ replacedSpan: { startSeq: 2, endSeq: 4 } },
	);
	assert.ok(realmBranchMissing.errors.some((e) => e.code === "anchor-branch-index-missing"));
	const realmEntryOutside = wc.validateCheckpointAnchorRealm(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["entry:e0"];
		}),
		{ replacedSpan: { startSeq: 2, endSeq: 4 }, branch },
	);
	assert.ok(realmEntryOutside.errors.some((e) => e.code === "anchor-entry-outside-source-range"));
	const realmSeqOutside = wc.validateCheckpointAnchorRealm(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["seq:5"];
		}),
		{ replacedSpan: { startSeq: 2, endSeq: 4 }, branch },
	);
	assert.ok(realmSeqOutside.errors.some((e) => e.code === "anchor-seq-outside-source-range"));
	const realmDerivedAnchor = wc.validateCheckpointAnchorRealm(
		make((cp) => {
			cp.sections.evidenceAndArtifacts[0].anchors = ["checkpoint:wc-old"];
		}),
		{ replacedSpan: { startSeq: 2, endSeq: 4 }, branch },
	);
	assert.ok(realmDerivedAnchor.errors.some((e) => e.code === "derived-anchor-not-allowed"));
});

test("validateCheckpointNetGain accepts a valid smaller checkpoint and accounts wrapper/fixed/duplicated-tail overhead", () => {
	const cp = makeCheckpoint();
	const rendered = wc.renderWorkingCheckpoint(cp);
	const checkpointTextTokens = Math.ceil(rendered.length / 4);
	const wrapperTokens = 50;
	const fixedOverheadTokens = 25;
	const duplicatedTailTokens = 15;
	const totalReplacementTokens = checkpointTextTokens + wrapperTokens + fixedOverheadTokens + duplicatedTailTokens;
	const replacedSpanTokens = totalReplacementTokens + 600;
	const result = wc.validateCheckpointNetGain({
		checkpoint: cp,
		replacedSpan: { startSeq: 1, endSeq: 20 },
		replacedSpanTokens,
		wrapperTokens,
		fixedOverheadTokens,
		duplicatedTailTokens,
		minimumNetGainTokens: 100,
		branch: {
			branchId: "branch-1",
			entryIds: ["e1", "e2"],
			callIds: ["c1"],
			seqs: [1, 2, 3, 4, 5, 6, 7, 8],
			paths: ["reports/out.md"],
			urls: ["https://example.invalid/r"],
		},
	});
	assert.equal(result.ok, true, JSON.stringify(result.errors));
	assert.equal(result.valid, true);
	assert.equal(result.derived, true);
	assert.equal(result.semanticCorrectness, "unverified");
	assert.equal(result.checkpointTextTokens, checkpointTextTokens);
	assert.equal(result.totalReplacementTokens, totalReplacementTokens);
	assert.equal(result.netGainTokens, 600);
	assert.equal(result.sourceCoverage.ok, true);
	assert.equal(result.anchorCheck.ok, true);

	const beforeProjectionTokens = 10_000 + replacedSpanTokens;
	const afterProjectionTokens = 10_000 + totalReplacementTokens;
	const withProjection = wc.validateCheckpointNetGain({
		checkpoint: rendered,
		replacedSpan: { startSeq: 1, endSeq: 20, tokens: replacedSpanTokens },
		wrapperTokens,
		fixedOverheadTokens,
		duplicatedTailTokens,
		minimumNetGainTokens: 100,
		branch: { entryIds: [], callIds: [], paths: ["reports/out.md"], urls: ["https://example.invalid/r"] },
		beforeProjectionTokens,
		afterProjectionTokens,
	});
	assert.equal(withProjection.ok, true, JSON.stringify(withProjection.errors));
	assert.equal(withProjection.projectionNetGainTokens, 600);
});

test("validateCheckpointNetGain rejects no-shrink, min-gain, estimation-error, coverage gaps/overlaps, bad anchors and invalid overheads", () => {
	const cp = makeCheckpoint();
	const rendered = wc.renderWorkingCheckpoint(cp);
	const cptok = Math.ceil(rendered.length / 4);
	const baseInput = {
		checkpoint: cp,
		replacedSpan: { startSeq: 1, endSeq: 20 },
		branch: {
			entryIds: ["e1", "e2"],
			callIds: ["c1"],
			seqs: [1, 2, 3, 4, 5, 6, 7, 8],
			paths: ["reports/out.md"],
			urls: ["https://example.invalid/r"],
		},
		minimumNetGainTokens: 0,
	};
	const noShrink = wc.validateCheckpointNetGain({ ...baseInput, replacedSpanTokens: cptok });
	assert.equal(noShrink.ok, false);
	assert.ok(hasCode(noShrink, "not-smaller"));

	const belowMin = wc.validateCheckpointNetGain({
		...baseInput,
		replacedSpanTokens: cptok + 100,
		minimumNetGainTokens: 100,
	});
	assert.equal(belowMin.ok, false);
	assert.ok(hasCode(belowMin, "below-min-net-gain"));

	const belowError = wc.validateCheckpointNetGain({
		...baseInput,
		replacedSpanTokens: cptok + 100,
		estimationErrorTokens: 100,
	});
	assert.equal(belowError.ok, false);
	assert.ok(hasCode(belowError, "below-estimation-error"));

	const negativeOverhead = wc.validateCheckpointNetGain({
		...baseInput,
		replacedSpanTokens: cptok + 500,
		wrapperTokens: -1,
	});
	assert.ok(hasCode(negativeOverhead, "invalid-overhead-tokens"));

	const mismatchProjection = wc.validateCheckpointNetGain({
		...baseInput,
		replacedSpanTokens: cptok + 500,
		beforeProjectionTokens: 20_000,
		afterProjectionTokens: 19_000,
	});
	assert.ok(hasCode(mismatchProjection, "projection-net-gain-mismatch"));

	const gapCheckpoint = makeCheckpoint({
		sourceRanges: [
			{ startSeq: 1, endSeq: 5 },
			{ startSeq: 8, endSeq: 20 },
		],
	});
	const gapRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: gapCheckpoint,
		replacedSpanTokens: cptok + 500,
	});
	assert.equal(gapRes.ok, false);
	assert.ok(hasCode(gapRes, "source-range-gap"));

	const incompleteCheckpoint = makeCheckpoint({
		sourceRanges: [
			{ startSeq: 1, endSeq: 5 },
			{ startSeq: 6, endSeq: 19 },
		],
	});
	const incompleteRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: incompleteCheckpoint,
		replacedSpanTokens: cptok + 500,
	});
	assert.ok(hasCode(incompleteRes, "source-range-incomplete"));

	const outsideCheckpoint = makeCheckpoint({
		sourceRanges: [{ startSeq: 0, endSeq: 20 }],
	});
	const outsideRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: outsideCheckpoint,
		replacedSpanTokens: cptok + 500,
	});
	assert.ok(hasCode(outsideRes, "source-range-outside-span"));

	const overlapCheckpoint = makeCheckpoint({
		sourceRanges: [
			{ startSeq: 1, endSeq: 12 },
			{ startSeq: 10, endSeq: 20 },
		],
	});
	const overlapRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: overlapCheckpoint,
		replacedSpanTokens: cptok + 500,
	});
	assert.equal(overlapRes.ok, false);
	assert.ok(hasCode(overlapRes, "source-range-overlap"));

	const badSeq = makeCheckpoint({
		sections: {
			goalAndConstraints: [{ kind: "user_requirement", text: "outside", anchors: ["seq:99"] }],
			rawAnchors: ["seq:99", "seq:1"],
		},
	});
	const badSeqRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: badSeq,
		replacedSpanTokens: cptok + 500,
	});
	assert.ok(hasCode(badSeqRes, "anchor-seq-outside-source-range"));

	const badEntry = makeCheckpoint({
		sections: {
			evidenceAndArtifacts: [{ kind: "evidence", text: "entry ref", anchors: ["entry:e9"] }],
			rawAnchors: ["entry:e9", "seq:1"],
		},
	});
	const badEntryRes = wc.validateCheckpointNetGain({
		...baseInput,
		checkpoint: badEntry,
		replacedSpanTokens: cptok + 500,
	});
	assert.ok(hasCode(badEntryRes, "anchor-not-in-branch"));

	const noBranch = wc.validateCheckpointNetGain({
		...baseInput,
		branch: undefined,
		checkpoint: badEntry,
		replacedSpanTokens: cptok + 500,
	});
	assert.ok(hasCode(noBranch, "anchor-branch-index-missing"));

	const invalidCheckpoint = wc.validateCheckpointNetGain({
		checkpoint: "not a working checkpoint",
		replacedSpan: { startSeq: 1, endSeq: 20 },
		replacedSpanTokens: 1000,
	});
	assert.equal(invalidCheckpoint.ok, false);
	assert.ok(invalidCheckpoint.errors.length > 0);

	const noSpanTokens = wc.validateCheckpointNetGain({
		checkpoint: cp,
		replacedSpan: { startSeq: 1, endSeq: 20 },
	});
	assert.equal(noSpanTokens.ok, false);
	assert.ok(hasCode(noSpanTokens, "missing-replaced-span-tokens"));

	const badEstimator = wc.validateCheckpointNetGain({
		checkpoint: cp,
		replacedSpan: { startSeq: 1, endSeq: 20 },
		replacedSpanTokens: 5000,
		estimator: () => "not a number",
	});
	assert.equal(badEstimator.ok, false);
	assert.ok(hasCode(badEstimator, "invalid-estimator"));
});

test("validateCheckpointNetGain rejects malformed input boundaries with explicit errors", () => {
	const cp = makeCheckpoint();
	const span = { startSeq: 1, endSeq: 20 };
	const okInput = {
		checkpoint: cp,
		replacedSpan: span,
		replacedSpanTokens: 5000,
		branch: { entryIds: [], callIds: [], seqs: [1], paths: ["reports/out.md"], urls: ["https://example.invalid/r"] },
		minimumNetGainTokens: 0,
	};
	for (const value of [undefined, null, [], 42]) {
		const res = wc.validateCheckpointNetGain(value);
		assert.equal(res.ok, false);
		assert.ok(res.errors.length > 0);
	}
	const missingCheckpoint = wc.validateCheckpointNetGain({ replacedSpan: span, replacedSpanTokens: 5000 });
	assert.ok(hasCode(missingCheckpoint, "missing-checkpoint"));
	const invalidSpan = wc.validateCheckpointNetGain({ ...okInput, replacedSpan: { startSeq: 20, endSeq: 1 } });
	assert.ok(hasCode(invalidSpan, "invalid-replaced-span"));
	const invalidBranch = wc.validateCheckpointNetGain({ ...okInput, branch: "bad" });
	assert.ok(hasCode(invalidBranch, "invalid-branch-anchor-index"));
	const invalidOverheads = [{ fixedOverheadTokens: -1 }, { duplicatedTailTokens: -1 }];
	for (const overhead of invalidOverheads) {
		assert.ok(hasCode(wc.validateCheckpointNetGain({ ...okInput, ...overhead }), "invalid-overhead-tokens"));
	}
	for (const limit of [{ minimumNetGainTokens: -1 }, { estimationErrorTokens: -1 }]) {
		assert.ok(hasCode(wc.validateCheckpointNetGain({ ...okInput, ...limit }), "invalid-net-gain-limits"));
	}
	const invalidProjection = wc.validateCheckpointNetGain({
		...okInput,
		beforeProjectionTokens: 10_000,
	});
	assert.ok(hasCode(invalidProjection, "invalid-projection-tokens"));
	const sameProjection = wc.validateCheckpointNetGain({
		...okInput,
		beforeProjectionTokens: 10_000,
		afterProjectionTokens: 10_000,
	});
	assert.ok(hasCode(sameProjection, "not-smaller"));
	const throwingEstimator = wc.validateCheckpointNetGain({
		...okInput,
		estimator: () => {
			throw new Error("boom");
		},
	});
	assert.equal(throwingEstimator.ok, false);
	assert.ok(hasCode(throwingEstimator, "invalid-estimator"));
	const negativeEstimator = wc.validateCheckpointNetGain({
		...okInput,
		estimator: () => -1,
	});
	assert.equal(negativeEstimator.ok, false);
	assert.ok(hasCode(negativeEstimator, "invalid-estimator"));
	const stringCheckpoint = wc.validateCheckpointNetGain({
		...okInput,
		checkpoint: wc.renderWorkingCheckpoint(cp),
		branch: {
			entryIds: ["e1", "e2"],
			callIds: ["c1"],
			seqs: [1, 2, 3, 4, 5, 6, 7, 8],
			paths: ["reports/out.md"],
			urls: ["https://example.invalid/r"],
		},
	});
	assert.equal(stringCheckpoint.ok, true, JSON.stringify(stringCheckpoint.errors));
});

test("segment planner plans a single chunk when the completed prefix fits; no split and deterministic", () => {
	const input = {
		units: [
			{ id: "u1", seq: 5, tokens: 100, text: "alpha" },
			{ id: "u2", seq: 6, tokens: 120, text: "beta" },
		],
		modelBudget: baseBudget(),
	};
	const before = JSON.stringify(input);
	const plan = wc.planCheckpointSegments(input);
	assert.equal(plan.ok, true, JSON.stringify(plan.errors));
	assert.equal(plan.status, "single");
	assert.equal(plan.outputMode, "single");
	assert.equal(plan.chunks.length, 1);
	assert.deepEqual(plan.chunks[0].unitIds, ["u1", "u2"]);
	assert.equal(plan.chunks[0].estimatedInputTokens, 220);
	assert.equal(plan.chunks[0].estimatedOutputTokens, 100);
	assert.deepEqual(plan.sourceRanges, [{ startSeq: 5, endSeq: 6 }]);
	assert.equal(plan.calls.totalCalls, 1);
	assert.equal(plan.calls.mergeCallRequired, false);
	assert.equal(plan.baseCheckpointId, null);
	assert.equal(plan.dryRun, true);
	assert.equal(plan.committed, false);
	assert.equal(JSON.stringify(input), before);
	assert.deepEqual(plan, wc.planCheckpointSegments(input));
});

test("segment planner greedily splits only when needed and keeps tool call/result pairs atomic", () => {
	const input = {
		units: [
			{ id: "u1", seq: 1, tokens: 80, text: "plain one" },
			{ id: "u2", seq: 2, tokens: 20, role: "assistant", toolCallIds: ["call-1"] },
			{ id: "r1", seq: 3, tokens: 30, role: "toolResult", toolCallId: "call-1" },
			{ id: "u4", seq: 4, tokens: 70, text: "plain two" },
			{ id: "u5", seq: 5, tokens: 60, text: "plain three" },
		],
		modelBudget: baseBudget({
			inputLimitTokens: 300,
			promptOverheadTokens: 50,
			metadataOverheadTokens: 50,
			outputReserveTokens: 60,
			finalBudgetTokens: 500,
		}),
	};
	const plan = wc.planCheckpointSegments(input);
	assert.equal(plan.ok, true, JSON.stringify(plan.errors));
	assert.equal(plan.status, "segmented");
	assert.equal(plan.chunks.length, 2);
	assert.deepEqual(plan.chunks[0].unitIds, ["u1", "u2", "r1"]);
	assert.deepEqual(plan.chunks[1].unitIds, ["u4", "u5"]);
	assert.deepEqual(plan.chunks[0].sourceRanges, [{ startSeq: 1, endSeq: 3 }]);
	assert.deepEqual(plan.chunks[1].sourceRanges, [{ startSeq: 4, endSeq: 5 }]);
	assert.equal(plan.chunks[0].estimatedInputTokens, 130);
	assert.equal(plan.chunks[1].estimatedInputTokens, 130);
	assert.equal(plan.outputMode, "deterministic-concat");
	assert.equal(plan.calls.mergeCallRequired, false);
	assert.equal(plan.calls.totalCalls, 2);
	assert.equal(plan.concat.fitsFinalBudget, true);
	assert.equal(plan.merge.required, false);
});

test("segment planner refuses a single atomic unit over budget and never silently drops it", () => {
	const plan = wc.planCheckpointSegments({
		units: [
			{ id: "ok1", seq: 1, tokens: 50, text: "ok" },
			{ id: "huge", seq: 2, tokens: 500, text: "too large" },
		],
		modelBudget: baseBudget({
			inputLimitTokens: 300,
			promptOverheadTokens: 50,
			metadataOverheadTokens: 50,
			outputReserveTokens: 100,
			finalBudgetTokens: 500,
		}),
	});
	assert.equal(plan.ok, false);
	assert.equal(plan.status, "refused");
	assert.equal(plan.reason, "unit-over-budget");
	assert.equal(plan.failedUnit.id, "huge");
	assert.equal(plan.failedUnit.tokens, 500);
	assert.equal(plan.failedUnit.availableSourceTokens, 100);
	assert.equal(plan.chunks.length, 0);
	assert.equal(plan.plannedChunksBeforeRefusal, 0);
});

test("segment planner requires at most one merge when deterministic concat exceeds final budget", () => {
	const mergeBudget = baseBudget({
		inputLimitTokens: 600,
		promptOverheadTokens: 50,
		metadataOverheadTokens: 50,
		outputReserveTokens: 100,
		finalBudgetTokens: 200,
	});
	const units = [
		{ id: "u1", seq: 1, tokens: 260, text: "one" },
		{ id: "u2", seq: 2, tokens: 260, text: "two" },
		{ id: "u3", seq: 3, tokens: 260, text: "three" },
	];
	const plan = wc.planCheckpointSegments({ units, modelBudget: mergeBudget, maxCalls: 4 });
	assert.equal(plan.ok, true, JSON.stringify(plan.errors));
	assert.equal(plan.status, "segmented");
	assert.equal(plan.chunks.length, 3);
	assert.equal(plan.outputMode, "single-merge");
	assert.equal(plan.calls.mergeCallRequired, true);
	assert.equal(plan.calls.mergeCalls, 1);
	assert.equal(plan.calls.totalCalls, 4);
	assert.equal(plan.merge.required, true);
	assert.equal(plan.merge.allowed, true);
	assert.equal(plan.merge.inputEstimatedTokens, 300);

	const disabled = wc.planCheckpointSegments({ units, modelBudget: mergeBudget, maxMergeCalls: 0, maxCalls: 4 });
	assert.equal(disabled.ok, false);
	assert.equal(disabled.reason, "merge-not-allowed");

	const tooManyCalls = wc.planCheckpointSegments({ units, modelBudget: mergeBudget, maxCalls: 3 });
	assert.equal(tooManyCalls.ok, false);
	assert.equal(tooManyCalls.reason, "call-budget-exceeded");

	const mergeOverBudget = wc.planCheckpointSegments({
		units: [
			{ id: "v1", seq: 1, tokens: 120, text: "a" },
			{ id: "v2", seq: 2, tokens: 120, text: "b" },
			{ id: "v3", seq: 3, tokens: 120, text: "c" },
		],
		modelBudget: baseBudget({
			inputLimitTokens: 600,
			promptOverheadTokens: 50,
			metadataOverheadTokens: 50,
			outputReserveTokens: 200,
			finalBudgetTokens: 300,
		}),
	});
	assert.equal(mergeOverBudget.ok, false);
	assert.equal(mergeOverBudget.reason, "merge-input-over-budget");
	assert.equal(mergeOverBudget.chunks.length, 2);
	assert.equal(mergeOverBudget.concatEstimatedTokens, 400);
});

test("segment planner enforces call, cost, elapsed/count budgets and estimator contracts with explicit refusal reasons", () => {
	const units = [
		{ id: "u1", seq: 1, tokens: 80, text: "one" },
		{ id: "u2", seq: 2, tokens: 20, role: "assistant", toolCallIds: ["c1"] },
		{ id: "r1", seq: 3, tokens: 30, role: "toolResult", toolCallId: "c1" },
		{ id: "u4", seq: 4, tokens: 70, text: "two" },
		{ id: "u5", seq: 5, tokens: 60, text: "three" },
	];
	const budget = baseBudget({
		inputLimitTokens: 300,
		promptOverheadTokens: 50,
		metadataOverheadTokens: 50,
		outputReserveTokens: 60,
		finalBudgetTokens: 500,
	});
	const base = wc.planCheckpointSegments({ units, modelBudget: budget });
	assert.equal(base.ok, true);
	assert.equal(base.calls.totalCalls, 2);

	const callCap = wc.planCheckpointSegments({ units, modelBudget: budget, maxCalls: 1 });
	assert.equal(callCap.ok, false);
	assert.equal(callCap.reason, "call-budget-exceeded");
	assert.equal(callCap.requiredCalls, 2);
	assert.equal(callCap.maxCalls, 1);

	const costCap = wc.planCheckpointSegments({ units, modelBudget: budget, costPerCall: 5, maxCostUnits: 9 });
	assert.equal(costCap.ok, false);
	assert.equal(costCap.reason, "cost-budget-exceeded");
	assert.equal(costCap.estimatedCostUnits, 10);

	const elapsedCap = wc.planCheckpointSegments({
		units,
		modelBudget: budget,
		latencyPerCallMs: 1000,
		maxElapsedMs: 1500,
	});
	assert.equal(elapsedCap.ok, false);
	assert.equal(elapsedCap.reason, "elapsed-budget-exceeded");
	assert.equal(elapsedCap.estimatedElapsedMs, 2000);

	const missingLatency = wc.planCheckpointSegments({ units, modelBudget: budget, maxElapsedMs: 1500 });
	assert.equal(missingLatency.ok, false);
	assert.equal(missingLatency.reason, "invalid-latency-budget");

	const compressionCap = wc.planCheckpointSegments({
		units,
		modelBudget: budget,
		compressionCount: 1,
		maxCompressions: 1,
	});
	assert.equal(compressionCap.ok, false);
	assert.equal(compressionCap.reason, "compression-count-limit");

	const compressionOk = wc.planCheckpointSegments({
		units,
		modelBudget: budget,
		compressionCount: 1,
		maxCompressions: 2,
	});
	assert.equal(compressionOk.ok, true);
	assert.equal(compressionOk.limits.compressionNumber, 2);

	assert.equal(wc.planCheckpointSegments({ units, modelBudget: budget, maxCalls: 0 }).reason, "invalid-limits");
	assert.equal(wc.planCheckpointSegments({ units, modelBudget: budget, maxCostUnits: -1 }).reason, "invalid-limits");
	assert.equal(wc.planCheckpointSegments({ units, modelBudget: budget, maxElapsedMs: 0 }).reason, "invalid-limits");
	assert.equal(
		wc.planCheckpointSegments({ units, modelBudget: baseBudget({ inputLimitTokens: undefined }) }).reason,
		"invalid-model-budget",
	);
	assert.equal(
		wc.planCheckpointSegments({ units, modelBudget: baseBudget({ finalBudgetTokens: 0 }) }).reason,
		"invalid-model-budget",
	);

	const noGain = wc.planCheckpointSegments({
		units: [{ id: "small", seq: 1, tokens: 100, text: "tiny" }],
		modelBudget: baseBudget({
			inputLimitTokens: 1000,
			promptOverheadTokens: 100,
			outputReserveTokens: 300,
			finalBudgetTokens: 500,
		}),
	});
	assert.equal(noGain.ok, false);
	assert.equal(noGain.reason, "no-net-gain");
	assert.equal(noGain.errors[0].details.plannedSourceTokens, 100);

	const estimator = (text) => text.length;
	const estPlan = wc.planCheckpointSegments({
		units: [
			{ id: "a", seq: 1, text: "abcd" },
			{ id: "b", seq: 2, text: "efgh" },
		],
		estimator,
		modelBudget: baseBudget({
			inputLimitTokens: 1000,
			promptOverheadTokens: 100,
			outputReserveTokens: 1,
			finalBudgetTokens: 5,
		}),
	});
	assert.equal(estPlan.ok, true, JSON.stringify(estPlan.errors));
	assert.equal(estPlan.chunks[0].estimatedInputTokens, 8);
	assert.ok(estPlan.estimatorMethod.includes("injected estimator"));

	const badEstimator = wc.planCheckpointSegments({
		units: [{ id: "a", seq: 1, text: "abcd" }],
		estimator: () => Number.NaN,
		modelBudget: baseBudget(),
	});
	assert.equal(badEstimator.ok, false);
	assert.equal(badEstimator.reason, "invalid-estimator");

	const throwEstimator = wc.planCheckpointSegments({
		units: [{ id: "a", seq: 1, text: "abcd" }],
		estimator: () => {
			throw new Error("boom");
		},
		modelBudget: baseBudget(),
	});
	assert.equal(throwEstimator.ok, false);
	assert.equal(throwEstimator.reason, "invalid-estimator");

	const badUnitTokens = wc.planCheckpointSegments({
		units: [{ id: "a", seq: 1, tokens: -1, text: "abcd" }],
		modelBudget: baseBudget(),
	});
	assert.equal(badUnitTokens.ok, false);
	assert.equal(badUnitTokens.reason, "invalid-unit-tokens");
});

test("segment planner never crosses boundary/protected/streaming/incomplete markers", () => {
	const budget = baseBudget({
		inputLimitTokens: 1000,
		promptOverheadTokens: 0,
		metadataOverheadTokens: 0,
		outputReserveTokens: 50,
		finalBudgetTokens: 300,
	});
	const okUnit = (id, seq, tokens = 200) => ({ id, seq, tokens, text: id });

	const boundaryAfter = wc.planCheckpointSegments({
		units: [okUnit("u1", 1), { id: "b", seq: 2, tokens: 50, boundary: true }, okUnit("u3", 3)],
		modelBudget: budget,
	});
	assert.equal(boundaryAfter.ok, true, JSON.stringify(boundaryAfter.errors));
	assert.deepEqual(boundaryAfter.chunks[0].unitIds, ["u1"]);
	assert.equal(boundaryAfter.boundaryCut.atIndex, 1);
	assert.equal(boundaryAfter.boundaryCut.reason, "boundary-marker");
	assert.deepEqual(
		boundaryAfter.excludedUnits.map((u) => u.id),
		["b", "u3"],
	);

	const firstBoundary = wc.planCheckpointSegments({
		units: [{ id: "b", seq: 1, tokens: 50, boundary: true }, okUnit("u2", 2)],
		modelBudget: budget,
	});
	assert.equal(firstBoundary.ok, false);
	assert.equal(firstBoundary.reason, "no-completed-prefix");
	assert.equal(firstBoundary.boundaryCut.atIndex, 0);

	const crossTop = wc.planCheckpointSegments({ units: [okUnit("u1", 1)], modelBudget: budget, crossesBoundary: true });
	assert.equal(crossTop.ok, false);
	assert.equal(crossTop.reason, "boundary-crossing-refused");
	const prefixClosed = wc.planCheckpointSegments({
		units: [okUnit("u1", 1)],
		modelBudget: budget,
		prefixClosed: false,
	});
	assert.equal(prefixClosed.ok, false);
	assert.equal(prefixClosed.reason, "prefix-not-closed");

	const flaggedCases = [
		[{ protected: true }, "protected-region"],
		[{ currentUserSpan: true }, "protected-region"],
		[{ streaming: true }, "streaming-unit"],
		[{ complete: false }, "incomplete-or-pending-unit"],
		[{ status: "pending" }, "incomplete-or-pending-unit"],
		[{ gapBefore: true }, "non-contiguous-unit"],
		[{ crossesBoundary: true }, "crosses-boundary"],
		[{ boundary: true }, "boundary-marker"],
	];
	for (const [flag, reason] of flaggedCases) {
		const first = wc.planCheckpointSegments({ units: [{ id: "guard", seq: 1, ...flag }], modelBudget: budget });
		assert.equal(first.ok, false, JSON.stringify(flag));
		assert.equal(first.reason, "no-completed-prefix");
		assert.equal(first.boundaryCut.reason, reason);

		const afterPrefix = wc.planCheckpointSegments({
			units: [okUnit("u1", 1), { id: "guard", seq: 2, ...flag }, okUnit("u3", 3)],
			modelBudget: budget,
		});
		assert.equal(afterPrefix.ok, true, JSON.stringify(flag));
		assert.deepEqual(afterPrefix.chunks[0].unitIds, ["u1"]);
		assert.equal(afterPrefix.boundaryCut.reason, reason);
		assert.deepEqual(
			afterPrefix.excludedUnits.map((u) => u.id),
			["guard", "u3"],
		);
	}

	const protectedTail = wc.planCheckpointSegments({
		units: [okUnit("u1", 1), okUnit("u2", 5)],
		modelBudget: budget,
		protectedTailStartSeq: 5,
	});
	assert.equal(protectedTail.ok, true);
	assert.deepEqual(protectedTail.chunks[0].unitIds, ["u1"]);
	assert.equal(protectedTail.boundaryCut.reason, "protected-tail-start");
});

test("segment planner pairs flat tool call/result units and refuses incomplete/orphan/interrupted/spanning pairs", () => {
	const budget = baseBudget({
		inputLimitTokens: 1000,
		promptOverheadTokens: 0,
		metadataOverheadTokens: 0,
		outputReserveTokens: 50,
		finalBudgetTokens: 300,
	});

	const paired = wc.planCheckpointSegments({
		units: [
			{ id: "u1", seq: 1, tokens: 100, text: "before" },
			{ id: "call", seq: 2, tokens: 20, role: "assistant", toolCallIds: ["c1"] },
			{ id: "result", seq: 3, tokens: 30, role: "toolResult", toolCallId: "c1" },
		],
		modelBudget: budget,
	});
	assert.equal(paired.ok, true, JSON.stringify(paired.errors));
	assert.deepEqual(paired.chunks[0].unitIds, ["u1", "call", "result"]);
	assert.equal(paired.chunks[0].estimatedInputTokens, 150);
	assert.equal(paired.chunks[0].estimatedUnitBreaks, "tool-pairs-grouped");

	const atomic = wc.planCheckpointSegments({
		units: [{ id: "atomic", seq: 1, tokens: 200, atomic: true, toolCallIds: ["c1"], toolResultIds: ["c1"] }],
		modelBudget: budget,
	});
	assert.equal(atomic.ok, true, JSON.stringify(atomic.errors));
	const atomicMismatch = wc.planCheckpointSegments({
		units: [{ id: "atomic", seq: 1, tokens: 200, atomic: true, toolCallIds: ["c1"], toolResultIds: ["c2"] }],
		modelBudget: budget,
	});
	assert.equal(atomicMismatch.ok, false);
	assert.equal(atomicMismatch.reason, "incomplete-tool-pair");

	const unmatched = wc.planCheckpointSegments({
		units: [
			{ id: "call", seq: 1, tokens: 100, role: "assistant", toolCallIds: ["c1"] },
			{ id: "next", seq: 2, tokens: 200, text: "not a result" },
		],
		modelBudget: budget,
	});
	assert.equal(unmatched.ok, false);
	assert.equal(unmatched.reason, "incomplete-tool-pair");
	assert.deepEqual(unmatched.errors[0].details.missingCallIds, ["c1"]);

	const orphan = wc.planCheckpointSegments({
		units: [{ id: "r", seq: 1, tokens: 100, role: "toolResult", toolCallId: "c1" }],
		modelBudget: budget,
	});
	assert.equal(orphan.ok, false);
	assert.equal(orphan.reason, "orphan-tool-result");

	const mismatchResult = wc.planCheckpointSegments({
		units: [
			{ id: "call", seq: 1, tokens: 100, role: "assistant", toolCallIds: ["c1"] },
			{ id: "r", seq: 2, tokens: 100, role: "toolResult", toolCallId: "c2" },
		],
		modelBudget: budget,
	});
	assert.equal(mismatchResult.ok, false);
	assert.equal(mismatchResult.reason, "orphan-tool-result");

	const duplicateResult = wc.planCheckpointSegments({
		units: [
			{ id: "call", seq: 1, tokens: 100, role: "assistant", toolCallIds: ["c1"] },
			{ id: "r1", seq: 2, tokens: 50, role: "toolResult", toolCallId: "c1" },
			{ id: "r2", seq: 3, tokens: 50, role: "toolResult", toolCallId: "c1" },
		],
		modelBudget: budget,
	});
	assert.equal(duplicateResult.ok, false);
	assert.equal(duplicateResult.reason, "duplicate-tool-result");

	const spanningBoundary = wc.planCheckpointSegments({
		units: [
			{ id: "call", seq: 1, tokens: 100, role: "assistant", toolCallIds: ["c1"] },
			{ id: "boundary", seq: 2, boundary: true },
			{ id: "r", seq: 3, tokens: 100, role: "toolResult", toolCallId: "c1" },
		],
		modelBudget: budget,
	});
	assert.equal(spanningBoundary.ok, false);
	assert.equal(spanningBoundary.reason, "incomplete-tool-pair");
});

test("second compression uses previousCheckpoint as versioned baseline, filters covered raw delta and carries supersedes", () => {
	const previous = makeCheckpoint({
		checkpointId: "wc-prev",
		baseCheckpointId: null,
		supersedes: ["wc-old"],
		sourceRanges: [{ startSeq: 0, endSeq: 100 }],
	});
	const budget = baseBudget({
		inputLimitTokens: 1000,
		promptOverheadTokens: 0,
		metadataOverheadTokens: 0,
		outputReserveTokens: 100,
		finalBudgetTokens: 500,
	});
	const plan = wc.planCheckpointSegments({
		units: [
			{ id: "old1", seq: 10, tokens: 100, text: "already covered one" },
			{ id: "old2", seq: 50, tokens: 100, text: "already covered two" },
			{ id: "new1", seq: 101, tokens: 200, text: "new delta one" },
			{ id: "new2", seq: 102, tokens: 200, text: "new delta two" },
		],
		modelBudget: budget,
		previousCheckpoint: previous,
		supersedes: ["wc-extra"],
		supersedesPreviousCheckpoint: true,
	});
	assert.equal(plan.ok, true, JSON.stringify(plan.errors));
	assert.equal(plan.status, "single");
	assert.deepEqual(plan.chunks[0].unitIds, ["new1", "new2"]);
	assert.deepEqual(plan.sourceRanges, [{ startSeq: 101, endSeq: 102 }]);
	assert.equal(plan.baseCheckpointId, "wc-prev");
	assert.deepEqual(plan.supersedes, ["wc-old", "wc-extra", "wc-prev"]);
	assert.deepEqual(plan.delta.coveredUnitIds, ["old1", "old2"]);
	assert.equal(plan.previousCheckpoint.provided, true);
	assert.equal(plan.previousCheckpoint.checkpointId, "wc-prev");
	assert.ok(plan.warnings.some((w) => w.startsWith("delta-filtered")));

	const allCovered = wc.planCheckpointSegments({
		units: [
			{ id: "old1", seq: 10, tokens: 100, text: "covered" },
			{ id: "old2", seq: 50, tokens: 100, text: "covered" },
		],
		modelBudget: budget,
		previousCheckpoint: previous,
	});
	assert.equal(allCovered.ok, false);
	assert.equal(allCovered.reason, "no-new-delta");
	assert.deepEqual(allCovered.coveredUnitIds, ["old1", "old2"]);

	const partial = wc.planCheckpointSegments({
		units: [{ id: "partial", startSeq: 95, endSeq: 105, tokens: 200, text: "overlap" }],
		modelBudget: budget,
		previousCheckpoint: previous,
	});
	assert.equal(partial.ok, false);
	assert.equal(partial.reason, "previous-checkpoint-partial-overlap");

	const noRange = wc.planCheckpointSegments({
		units: [{ id: "nr", tokens: 200, text: "no seq" }],
		modelBudget: budget,
		previousCheckpoint: previous,
	});
	assert.equal(noRange.ok, false);
	assert.equal(noRange.reason, "delta-range-unverifiable");

	const invalidPrev = wc.planCheckpointSegments({
		units: [{ id: "new1", seq: 101, tokens: 200, text: "new" }],
		modelBudget: budget,
		previousCheckpoint: { checkpointId: "wc-prev" },
	});
	assert.equal(invalidPrev.ok, false);
	assert.equal(invalidPrev.reason, "invalid-previous-checkpoint");

	const baseMismatch = wc.planCheckpointSegments({
		units: [{ id: "new1", seq: 101, tokens: 200, text: "new" }],
		modelBudget: budget,
		previousCheckpoint: previous,
		baseCheckpointId: "wc-other",
	});
	assert.equal(baseMismatch.ok, false);
	assert.equal(baseMismatch.reason, "base-checkpoint-mismatch");

	const supSelf = wc.planCheckpointSegments({
		units: [{ id: "new1", seq: 101, tokens: 200, text: "new" }],
		modelBudget: budget,
		checkpointId: "wc-new",
		supersedes: ["wc-new"],
	});
	assert.equal(supSelf.ok, false);
	assert.equal(supSelf.reason, "supersedes-self");
});

test("T3 planner: oversized first/only current span, boundary flags, no eligible prefix and no net gain fail closed with explicit reasons", () => {
	const plannerBudget = (overrides = {}) => ({
		inputLimitTokens: 2_000,
		promptOverheadTokens: 0,
		metadataOverheadTokens: 0,
		outputReserveTokens: 200,
		finalBudgetTokens: 1_000,
		maxOutputTokensPerCall: 200,
		estimatedOutputTokensPerChunk: 200,
		...overrides,
	});
	const onlyCurrent = wc.planCheckpointSegments({
		units: [{ id: "current-span", seq: 0, tokens: 9_000, protected: true, currentUserSpan: true, text: "current" }],
		modelBudget: plannerBudget(),
	});
	assert.equal(onlyCurrent.ok, false);
	assert.equal(onlyCurrent.status, "refused");
	assert.equal(onlyCurrent.reason, "no-completed-prefix");
	assert.equal(onlyCurrent.boundaryCut.reason, "protected-region");
	assert.equal(onlyCurrent.boundaryCut.atIndex, 0);
	assert.equal(onlyCurrent.chunks.length, 0);
	assert.equal(onlyCurrent.dryRun, true);
	assert.equal(onlyCurrent.committed, false);

	const hugeFirst = wc.planCheckpointSegments({
		units: [{ id: "huge-first-user", seq: 0, tokens: 9_000, text: "oversized" }],
		modelBudget: plannerBudget(),
	});
	assert.equal(hugeFirst.ok, false);
	assert.equal(hugeFirst.reason, "unit-over-budget");
	assert.equal(hugeFirst.failedUnit.id, "huge-first-user");
	assert.equal(hugeFirst.failedUnit.tokens, 9_000);
	assert.equal(hugeFirst.failedUnit.availableSourceTokens, 1_800);
	assert.equal(hugeFirst.chunks.length, 0, "oversized prefix unit must not be silently dropped or split");

	const legalPrefixWithProtectedCurrent = wc.planCheckpointSegments({
		units: [
			{ id: "old-done", seq: 0, tokens: 1_200, text: "old done" },
			{ id: "current-huge", seq: 7, tokens: 8_000, protected: true, currentUserSpan: true, text: "current" },
		],
		modelBudget: plannerBudget({ inputLimitTokens: 3_000 }),
	});
	assert.equal(legalPrefixWithProtectedCurrent.ok, true, JSON.stringify(legalPrefixWithProtectedCurrent.errors));
	assert.deepEqual(legalPrefixWithProtectedCurrent.chunks[0].unitIds, ["old-done"]);
	assert.equal(legalPrefixWithProtectedCurrent.boundaryCut.atIndex, 1);
	assert.equal(legalPrefixWithProtectedCurrent.boundaryCut.reason, "protected-region");
	assert.deepEqual(
		legalPrefixWithProtectedCurrent.excludedUnits.map((unit) => unit.id),
		["current-huge"],
	);
	assert.equal(legalPrefixWithProtectedCurrent.committed, false);

	const protectedTail = wc.planCheckpointSegments({
		units: [
			{ id: "old-done", seq: 0, tokens: 1_200, text: "old done" },
			{ id: "resume-payload", seq: 4, tokens: 5_000, text: "resume" },
		],
		modelBudget: plannerBudget({ inputLimitTokens: 3_000 }),
		protectedTailStartSeq: 4,
	});
	assert.equal(protectedTail.ok, true, JSON.stringify(protectedTail.errors));
	assert.deepEqual(protectedTail.chunks[0].unitIds, ["old-done"]);
	assert.equal(protectedTail.boundaryCut.reason, "protected-tail-start");

	assert.equal(
		wc.planCheckpointSegments({
			units: [{ id: "u", seq: 0, tokens: 100, text: "u" }],
			modelBudget: plannerBudget(),
			crossesBoundary: true,
		}).reason,
		"boundary-crossing-refused",
	);
	assert.equal(
		wc.planCheckpointSegments({
			units: [{ id: "u", seq: 0, tokens: 100, text: "u" }],
			modelBudget: plannerBudget(),
			prefixClosed: false,
		}).reason,
		"prefix-not-closed",
	);
	assert.equal(wc.planCheckpointSegments({ units: [], modelBudget: plannerBudget() }).reason, "no-units");
	assert.equal(wc.planCheckpointSegments({ units: [null], modelBudget: plannerBudget() }).reason, "invalid-units");
	assert.equal(
		wc.planCheckpointSegments({
			units: [
				{ id: "dup", seq: 0, tokens: 100, text: "a" },
				{ id: "dup", seq: 1, tokens: 100, text: "b" },
			],
			modelBudget: plannerBudget(),
		}).reason,
		"duplicate-unit-id",
	);
	assert.equal(
		wc.planCheckpointSegments({
			units: [
				{ id: "a", seq: 2, tokens: 400, text: "a" },
				{ id: "b", seq: 2, tokens: 400, text: "b" },
			],
			modelBudget: plannerBudget(),
		}).reason,
		"overlapping-unit-ranges",
	);

	const noGain = wc.planCheckpointSegments({
		units: [{ id: "tiny", seq: 0, tokens: 100, text: "tiny" }],
		modelBudget: plannerBudget({
			inputLimitTokens: 1_000,
			outputReserveTokens: 300,
			finalBudgetTokens: 500,
			maxOutputTokensPerCall: 300,
			estimatedOutputTokensPerChunk: 300,
		}),
	});
	assert.equal(noGain.ok, false);
	assert.equal(noGain.reason, "no-net-gain");
	assert.equal(noGain.errors[0].details.plannedSourceTokens, 100);
	assert.equal(noGain.errors[0].details.estimatedFinalTokens, 300);
	assert.equal(noGain.calls, undefined, "refused plan must not claim planned calls");
});

test("T3 planner: interleaved/orphan/incomplete/duplicate tool pairs, failed tool pair atomicity and pending/streaming guards never cross protected regions", () => {
	const plannerBudget = (overrides = {}) => ({
		inputLimitTokens: 2_000,
		promptOverheadTokens: 0,
		metadataOverheadTokens: 0,
		outputReserveTokens: 200,
		finalBudgetTokens: 1_000,
		maxOutputTokensPerCall: 200,
		estimatedOutputTokensPerChunk: 200,
		...overrides,
	});
	const budget = plannerBudget({ inputLimitTokens: 2_000 });
	const call = (id, seq, callIds, extra = {}) => ({
		id,
		seq,
		tokens: 100,
		role: "assistant",
		toolCallIds: callIds,
		text: id,
		...extra,
	});
	const result = (id, seq, callId, extra = {}) => ({
		id,
		seq,
		tokens: 150,
		role: "toolResult",
		toolCallId: callId,
		text: id,
		...extra,
	});

	const interleaved = wc.planCheckpointSegments({
		units: [
			call("c1", 0, ["call-1"]),
			{ id: "plain", seq: 1, tokens: 80, text: "between" },
			result("r1", 2, "call-1"),
		],
		modelBudget: budget,
	});
	assert.equal(interleaved.ok, false);
	assert.equal(interleaved.reason, "incomplete-tool-pair");
	assert.deepEqual(interleaved.errors[0].details.missingCallIds, ["call-1"]);

	const unclosed = wc.planCheckpointSegments({
		units: [call("c1", 0, ["call-1"]), { id: "next", seq: 1, tokens: 80, text: "not a result" }],
		modelBudget: budget,
	});
	assert.equal(unclosed.ok, false);
	assert.equal(unclosed.reason, "incomplete-tool-pair");

	const onlyCall = wc.planCheckpointSegments({ units: [call("c1", 0, ["call-1"])], modelBudget: budget });
	assert.equal(onlyCall.ok, false);
	assert.equal(onlyCall.reason, "incomplete-tool-pair");

	const orphanResult = wc.planCheckpointSegments({ units: [result("r1", 0, "call-x")], modelBudget: budget });
	assert.equal(orphanResult.ok, false);
	assert.equal(orphanResult.reason, "orphan-tool-result");

	const resultBeforeCall = wc.planCheckpointSegments({
		units: [result("r1", 0, "call-1"), call("c1", 1, ["call-1"])],
		modelBudget: budget,
	});
	assert.equal(resultBeforeCall.ok, false);
	assert.equal(resultBeforeCall.reason, "orphan-tool-result", "a result before its call is never accepted");

	const duplicateResult = wc.planCheckpointSegments({
		units: [call("c1", 0, ["call-1"]), result("r1", 1, "call-1"), result("r2", 2, "call-1")],
		modelBudget: budget,
	});
	assert.equal(duplicateResult.ok, false);
	assert.equal(duplicateResult.reason, "duplicate-tool-result");

	const parallelWrongResult = wc.planCheckpointSegments({
		units: [call("c1", 0, ["call-1", "call-2"]), result("r2", 1, "call-2"), result("r1", 2, "call-1")],
		modelBudget: budget,
	});
	assert.equal(parallelWrongResult.ok, true, JSON.stringify(parallelWrongResult.errors));
	assert.deepEqual(
		parallelWrongResult.chunks[0].unitIds,
		["c1", "r2", "r1"],
		"parallel results stay grouped atomically in order",
	);

	const boundaryInsidePair = wc.planCheckpointSegments({
		units: [
			call("c1", 0, ["call-1"]),
			{ id: "protected", seq: 1, tokens: 100, protected: true },
			result("r1", 2, "call-1"),
		],
		modelBudget: budget,
	});
	assert.equal(boundaryInsidePair.ok, false);
	assert.equal(boundaryInsidePair.reason, "incomplete-tool-pair", "protected boundary never splits a tool pair");

	const failedPair = wc.planCheckpointSegments({
		units: [
			call("c-fail", 0, ["call-fail"]),
			result("r-fail", 1, "call-fail", { isError: true }),
			{ id: "current", seq: 2, tokens: 500, protected: true, currentUserSpan: true },
		],
		modelBudget: budget,
	});
	assert.equal(failedPair.ok, true, JSON.stringify(failedPair.errors));
	assert.deepEqual(failedPair.chunks[0].unitIds, ["c-fail", "r-fail"]);
	assert.equal(failedPair.chunks[0].estimatedInputTokens, 250);
	assert.deepEqual(
		failedPair.excludedUnits.map((unit) => unit.id),
		["current"],
	);

	const failedOrphan = wc.planCheckpointSegments({
		units: [result("r-fail", 0, "call-missing", { isError: true })],
		modelBudget: budget,
	});
	assert.equal(failedOrphan.ok, false);
	assert.equal(failedOrphan.reason, "orphan-tool-result");

	const flagged = [
		[{ pending: true }, "incomplete-or-pending-unit"],
		[{ incomplete: true }, "incomplete-or-pending-unit"],
		[{ status: "pending" }, "incomplete-or-pending-unit"],
		[{ streaming: true }, "streaming-unit"],
		[{ protected: true }, "protected-region"],
		[{ currentUserSpan: true }, "protected-region"],
		[{ gapBefore: true }, "non-contiguous-unit"],
		[{ boundary: true }, "boundary-marker"],
		[{ crossesBoundary: true }, "crosses-boundary"],
		[{ complete: false }, "incomplete-or-pending-unit"],
	];
	for (const [flag, reason] of flagged) {
		const first = wc.planCheckpointSegments({
			units: [{ id: "guard", seq: 0, tokens: 500, text: "guard", ...flag }],
			modelBudget: budget,
		});
		assert.equal(first.ok, false, JSON.stringify(flag));
		assert.equal(first.reason, "no-completed-prefix", JSON.stringify(flag));
		assert.equal(first.boundaryCut.reason, reason, JSON.stringify(flag));

		const afterLegal = wc.planCheckpointSegments({
			units: [
				{ id: "legal", seq: 0, tokens: 400, text: "legal" },
				{ id: "guard", seq: 1, tokens: 500, text: "guard", ...flag },
				{ id: "later", seq: 2, tokens: 400, text: "later" },
			],
			modelBudget: budget,
		});
		assert.equal(afterLegal.ok, true, JSON.stringify(flag));
		assert.deepEqual(afterLegal.chunks[0].unitIds, ["legal"], JSON.stringify(flag));
		assert.equal(afterLegal.boundaryCut.reason, reason, JSON.stringify(flag));
		assert.deepEqual(
			afterLegal.excludedUnits.map((unit) => unit.id),
			["guard", "later"],
		);
	}
});

test("module is pure/deterministic, has no forbidden runtime imports or write/model/session hooks, and never mutates inputs", () => {
	const source = readFileSync(SOURCE_PATH, "utf8");
	for (const forbidden of [
		"node:fs",
		"node:child_process",
		"child_process",
		"fetch(",
		"appendContextEdit",
		"appendMessage",
		"appendCompaction",
		"appendCustomEntry",
		"executeTool",
		"sessionManager",
		"Math.random",
		"Date.now",
		"new Date",
	]) {
		assert.equal(source.includes(forbidden), false, `forbidden token found: ${forbidden}`);
	}
	for (const name of [
		"buildWorkingCheckpointPrompt",
		"parseWorkingCheckpoint",
		"validateWorkingCheckpoint",
		"renderWorkingCheckpoint",
		"planCheckpointSegments",
		"validateCheckpointNetGain",
		"validateCheckpointAnchorRealm",
		"parseAnchorToken",
		"defaultCheckpointTokenEstimator",
	]) {
		assert.equal(typeof wc[name], "function", `missing export ${name}`);
	}

	const cp = makeCheckpoint();
	const cpBefore = JSON.stringify(cp);
	const validated = wc.validateWorkingCheckpoint(cp);
	const rendered = wc.renderWorkingCheckpoint(cp);
	const parsed = wc.parseWorkingCheckpoint(rendered);
	const gain = wc.validateCheckpointNetGain({
		checkpoint: cp,
		replacedSpan: { startSeq: 1, endSeq: 20, tokens: 5000 },
		branch: { entryIds: ["e1"], callIds: ["c1"], paths: ["reports/out.md"], urls: ["https://example.invalid/r"] },
		minimumNetGainTokens: 10,
	});
	assert.equal(validated.ok, true);
	assert.equal(parsed.ok, true);
	assert.equal(gain.ok, true);
	assert.equal(JSON.stringify(cp), cpBefore);
	assert.equal(wc.renderWorkingCheckpoint(cp), rendered);

	const planInput = {
		units: [
			{ id: "u1", seq: 1, tokens: 80, text: "one" },
			{ id: "u2", seq: 2, tokens: 20, role: "assistant", toolCallIds: ["c1"] },
			{ id: "r1", seq: 3, tokens: 30, role: "toolResult", toolCallId: "c1" },
			{ id: "u4", seq: 4, tokens: 70, text: "two" },
			{ id: "u5", seq: 5, tokens: 60, text: "three" },
		],
		modelBudget: baseBudget({
			inputLimitTokens: 300,
			promptOverheadTokens: 50,
			metadataOverheadTokens: 50,
			outputReserveTokens: 60,
			finalBudgetTokens: 500,
		}),
	};
	const planBefore = JSON.stringify(planInput);
	const plan1 = wc.planCheckpointSegments(planInput);
	const plan2 = wc.planCheckpointSegments(planInput);
	assert.equal(plan1.ok, true);
	assert.deepEqual(plan1, plan2);
	assert.equal(JSON.stringify(planInput), planBefore);
	assert.equal(plan1.dryRun, true);
	assert.equal(plan1.committed, false);
	assert.equal(plan1.deterministic, true);
});

test("carry exact version and pending run across a checkpoint; late results do not restore the withdrawn value", () => {
	const prior = makeCheckpoint({
		sections: {
			evidenceAndArtifacts: [
				...defaultSections().evidenceAndArtifacts,
				{
					kind: "evidence",
					text: "Per-site energy -2 eV, v3 table 2. Counterexample at N=4.",
					anchors: ["file:reports/out.md"],
				},
			],
			openQuestionsAndNextSteps: [
				{ kind: "next_step", text: "job7 running. Plot depends on worker-1:2:r and job7.", anchors: ["seq:8"] },
			],
		},
		toVerify: [{ text: "v2 withdrawn. Never reuse total -8 eV as per site." }],
	});
	const decoded = wc.parseWorkingCheckpoint(wc.renderWorkingCheckpoint(prior));
	assert.equal(decoded.ok, true, JSON.stringify(decoded.errors));
	const resumed = wc.buildWorkingCheckpointPrompt({
		previousCheckpoint: decoded.value,
		baseCheckpointId: prior.checkpointId,
		toolCards: [{ text: "Late receipt worker-1:1:r-old, not current", anchors: ["seq:22"] }],
	});
	for (const term of [
		"-2 eV",
		"v3 table 2",
		"N=4",
		"job7",
		"worker-1:2:r",
		"v2 withdrawn",
		"r-old",
		"matching run",
		"reports/out.md",
	])
		assert.ok(resumed.includes(term), term);
});
