import assert from "node:assert/strict";
import test from "node:test";
import {
	ASK_USER_QUESTION_PARAMETERS,
	ASK_USER_QUESTION_TOOL_NAME,
	codePointLength,
	createQuestionState,
	errorResult,
	escapeDisplay,
	finalAnswers,
	flattenPaste,
	INPUT_TOO_LONG_ERROR,
	LIMITS,
	type NormalizedQuestion,
	normalizeQuestions,
	OTHER_ROW_LABEL,
	PASTE_TOO_LONG_ERROR,
	reduceQuestion,
	restoreQuestionState,
	serializeMultiNote,
	serializeQuestionDraft,
	successResult,
} from "../src/index.ts";

test("ask-user validation normalizes questions and rejects malformed/reserved input", () => {
	const result = normalizeQuestions({
		questions: [
			{
				id: "  q1  ",
				question: "First line\r\nSecond\rline",
				header: "   ",
				options: [
					{ label: "  A  ", description: "desc\r\nline" },
					{ label: "B", description: "" },
				],
				multi_select: true,
			},
			{ id: "q2", question: "Pick one", header: "Head", options: [] },
		],
	});
	assert.equal(result.error, undefined);
	const questions = result.questions ?? [];
	assert.equal(questions.length, 2);
	assert.deepEqual(questions[0], {
		id: "q1",
		question: "First line\nSecondline",
		options: [{ label: "A", description: "desc\nline" }, { label: "B" }],
		multiSelect: true,
	});
	assert.equal(questions[1]?.header, "Head");
	assert.equal(questions[1]?.multiSelect, false);

	const badCases: Array<[unknown, RegExp]> = [
		[null, /object/],
		[{}, /non-empty array/],
		[{ questions: [] }, /non-empty array/],
		[{ questions: [null] }, /must be an object/],
		[{ questions: [{ question: "q" }] }, /\.id must be a string/],
		[{ questions: [{ id: "  ", question: "q" }] }, /\.id must be non-empty/],
		[{ questions: [{ id: "a", question: "  " }] }, /\.question must be non-empty/],
		[{ questions: [{ id: "a", question: "q", options: "x" }] }, /options must be an array/],
		[{ questions: [{ id: "a", question: "q", options: [{ label: 5 }] }] }, /label must be a string/],
		[{ questions: [{ id: "a", question: "q", options: [{ label: OTHER_ROW_LABEL }] }] }, /reserved/],
		[
			{ questions: [{ id: "a", question: "q", options: [{ label: "A" }, { label: " A " }] }] },
			/duplicate option label/,
		],
		[
			{
				questions: [
					{ id: "a", question: "q" },
					{ id: " a ", question: "q2" },
				],
			},
			/duplicate question id/,
		],
		[
			{
				questions: Array.from({ length: LIMITS.maxQuestions + 1 }, (_, index) => ({
					id: `q${index}`,
					question: "q",
				})),
			},
			/too many questions/,
		],
		[{ questions: [{ id: "a", question: "q" }], bogus: 1 }, /unknown field/],
		[{ questions: [{ id: "a", question: "q", bogus: 1 }] }, /unknown field/],
		[{ questions: [{ id: "a", question: "q", options: [{ label: "A", bogus: 1 }] }] }, /unknown field/],
		[{ questions: [{ id: "a", question: "q", header: 5 }] }, /header must be a string/],
		[{ questions: [{ id: "a", question: "q", multi_select: "true" }] }, /multi_select must be a boolean/],
		[
			{ questions: [{ id: "a", question: "q", options: [{ label: "A", description: 5 }] }] },
			/description must be a string/,
		],
		[{ questions: [{ id: "a", question: "q", options: [null] }] }, /must be an object/],
		[
			{
				questions: [
					{
						id: "a",
						question: "q",
						options: Array.from({ length: LIMITS.maxOptions + 1 }, (_, index) => ({ label: `o${index}` })),
					},
				],
			},
			/too many options/,
		],
		[{ questions: [{ id: "a", question: "x".repeat(LIMITS.maxModelTextPoints + 1) }] }, /exceeds/],
	];
	for (const [raw, pattern] of badCases) {
		const normalized = normalizeQuestions(raw);
		assert.equal(normalized.questions, undefined);
		assert.match(normalized.error ?? "", pattern);
	}
});

test("ask-user formatting serializes answers/notes and escapes display text", () => {
	const questions: NormalizedQuestion[] = [
		{ id: "q1", question: "Q", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
	];
	const answers = [{ id: "q1", selected: ["A", "B"], note: "A: note one\nB: note two" }];
	const ok = successResult(questions, answers);
	assert.equal(ok.isError, undefined);
	assert.deepEqual(JSON.parse(ok.content[0]?.text ?? ""), { answers });
	const err = errorResult("ASK_INVALID_PARAMS", "bad", {
		questions,
		answers: [],
		cancelled: false,
		reason: "invalid",
	});
	assert.equal(err.isError, true);
	assert.match(err.content[0]?.text ?? "", /ASK_INVALID_PARAMS: bad/);
	assert.equal(serializeMultiNote(["A"], { A: "only note" }), "only note");
	assert.equal(serializeMultiNote(["A", "B"], { A: "one", B: "two" }), "A: one\nB: two");
	assert.equal(serializeMultiNote([], {}), undefined);
	assert.equal(escapeDisplay("a\u001b[31mb"), "a\\x1b[31mb");
	assert.deepEqual(flattenPaste("a\r\nb\tc\u0000"), { text: "a b c", tooLong: false });
	assert.equal(flattenPaste("x".repeat(LIMITS.maxInputPoints + 1)).tooLong, true);
});

test("ask-user reducer handles single select, note editor, multi-select and other free text", () => {
	const questions = normalizeQuestions({
		questions: [
			{ id: "q1", question: "Choose one", options: [{ label: "A" }, { label: "B" }] },
			{ id: "q2", question: "Choose many", options: [{ label: "X" }, { label: "Y" }], multi_select: true },
		],
	}).questions!;
	let state = createQuestionState(questions);
	state = reduceQuestion(state, { type: "move", delta: 1 });
	state = reduceQuestion(state, { type: "tab" });
	assert.equal(state.phase, "note");
	state = reduceQuestion(state, { type: "input", text: "extra note" });
	state = reduceQuestion(state, { type: "enter" });
	assert.equal(state.index, 1);
	state = reduceQuestion(state, { type: "toggle" });
	state = reduceQuestion(state, { type: "move", delta: 1 });
	state = reduceQuestion(state, { type: "toggle" });
	state = reduceQuestion(state, { type: "enter" });
	assert.equal(state.settled?.kind, "answers");
	const answers = state.settled?.kind === "answers" ? state.settled.answers : [];
	assert.deepEqual(answers, [
		{ id: "q1", selected: ["B"], note: "extra note" },
		{ id: "q2", selected: ["X", "Y"] },
	]);

	let other = createQuestionState([questions[0]!]);
	other = reduceQuestion(other, { type: "move", delta: 2 });
	other = reduceQuestion(other, { type: "enter" });
	assert.equal(other.phase, "other");
	other = reduceQuestion(other, { type: "input", text: "custom answer" });
	assert.equal(other.editorDraft, "custom answer");
	const beforeSubmit = { ...other };
	other = reduceQuestion(other, { type: "enter" });
	assert.deepEqual(other.settled, {
		kind: "answers",
		answers: [{ id: "q1", selected: [], custom: "custom answer" }],
	});
	assert.deepEqual(finalAnswers(beforeSubmit), [{ id: "q1", selected: [] }]);

	let cancelled = createQuestionState(questions);
	cancelled = reduceQuestion(cancelled, { type: "cancel" });
	assert.equal(cancelled.settled?.kind, "cancelled");
	let tooLong = createQuestionState([questions[0]!]);
	tooLong = reduceQuestion(tooLong, { type: "move", delta: 2 });
	tooLong = reduceQuestion(tooLong, { type: "enter" });
	tooLong = reduceQuestion(tooLong, { type: "input", text: "x".repeat(LIMITS.maxInputPoints + 1) });
	assert.equal(tooLong.error, INPUT_TOO_LONG_ERROR);
	tooLong = reduceQuestion(tooLong, { type: "paste", text: "x".repeat(LIMITS.maxInputPoints + 1) });
	assert.equal(tooLong.error, PASTE_TOO_LONG_ERROR);
	assert.equal(ASK_USER_QUESTION_TOOL_NAME, "ask_user_question");
	const schema = ASK_USER_QUESTION_PARAMETERS as {
		additionalProperties?: boolean;
		properties: {
			questions: { items: { additionalProperties?: boolean; properties: Record<string, Record<string, unknown>> } };
		};
	};
	assert.equal(schema.additionalProperties, false);
	const questionSchema = schema.properties.questions.items;
	assert.equal(questionSchema.additionalProperties, false);
	assert.equal(questionSchema.properties.multi_select?.type, "boolean");
	const optionsSchema = questionSchema.properties.options as unknown as {
		items?: { additionalProperties?: boolean };
	};
	assert.equal(optionsSchema.items?.additionalProperties, false);
});

test("ask-user validation normalizes line endings and codepoint limits", () => {
	const ok = normalizeQuestions({
		questions: [
			{
				id: "q\r\n1",
				question: "line1\r\nline2\rline3",
				options: [{ label: "😀".repeat(8000) }],
				multi_select: true,
			},
		],
	});
	assert.equal(ok.error, undefined);
	const q = ok.questions?.[0];
	assert.equal(q?.id, "q\n1");
	assert.equal(q?.question, "line1\nline2line3");
	assert.equal(q?.multiSelect, true);
	assert.equal(flattenPaste("x".repeat(LIMITS.maxInputPoints + 1)).tooLong, true);
	assert.equal(flattenPaste("\u{1F600}".repeat(LIMITS.maxInputPoints)).tooLong, false);
	assert.equal(codePointLength("\u{1F600}a"), 2);
});

test("ask-user reducer: navigation, escape/cancel, preserved submitted answers and timers", () => {
	const questions = normalizeQuestions({
		questions: [
			{ id: "q1", question: "One", options: [{ label: "A" }, { label: "B" }] },
			{ id: "q2", question: "Two", options: [{ label: "X" }] },
		],
	}).questions!;
	let state = createQuestionState(questions);
	state = reduceQuestion(state, { type: "enter" });
	assert.equal(state.index, 1);
	state = reduceQuestion(state, { type: "escape" });
	assert.equal(state.index, 0);
	state = reduceQuestion(state, { type: "enter" });
	state = reduceQuestion(state, { type: "move", delta: 5 });
	state = reduceQuestion(state, { type: "enter" });
	state = reduceQuestion(state, { type: "timeout" });
	assert.equal(state.settled?.kind, "cancelled");
	if (state.settled?.kind === "cancelled") {
		assert.equal(state.settled.reason, "timeout");
		assert.deepEqual(state.settled.answers, [{ id: "q1", selected: ["A"] }]);
	}
	let cancelled = createQuestionState(questions);
	cancelled = reduceQuestion(cancelled, { type: "escape" });
	assert.equal(cancelled.settled?.kind, "cancelled");
	// Settled state is immutable when more events arrive.
	assert.equal(reduceQuestion(cancelled, { type: "enter" }), cancelled);
	for (const type of ["abort", "dispose", "cancel"] as const) {
		const next = reduceQuestion(createQuestionState(questions), { type });
		assert.equal(next.settled?.kind, "cancelled");
	}
});

test("ask-user reducer: multi-select notes, Other editing, paste limits and empty options", () => {
	const questions = normalizeQuestions({
		questions: [
			{ id: "q1", question: "Multi", options: [{ label: "A" }, { label: "B" }], multi_select: true },
			{ id: "q2", question: "Free", options: [] },
		],
	}).questions!;
	let state = createQuestionState([questions[0]!]);
	// choose phase paste on an option is ignored
	state = reduceQuestion(state, { type: "paste", text: "ignored" });
	assert.equal(state.phase, "choose");
	state = reduceQuestion(state, { type: "toggle" });
	state = reduceQuestion(state, { type: "move", delta: 1 });
	state = reduceQuestion(state, { type: "toggle" });
	state = reduceQuestion(state, { type: "move", delta: 1 });
	state = reduceQuestion(state, { type: "toggle" });
	assert.deepEqual(state.drafts[0]?.selected, ["A", "B"]);
	state = reduceQuestion(state, { type: "enter" }); // focus Other row (index 2) -> opens editor
	assert.equal(state.phase, "other");
	state = reduceQuestion(state, { type: "enter" }); // empty Other clears selection
	assert.equal(state.settled?.kind, "answers");
	if (state.settled?.kind === "answers") {
		assert.deepEqual(state.settled.answers[0], { id: "q1", selected: ["A", "B"] });
	}

	// Reset and test notes deterministically.
	let noted = createQuestionState([questions[0]!]);
	noted = reduceQuestion(noted, { type: "tab" }); // select A, enter note editor
	noted = reduceQuestion(noted, { type: "input", text: "note A" });
	noted = reduceQuestion(noted, { type: "escape" });
	noted = reduceQuestion(noted, { type: "move", delta: 1 });
	noted = reduceQuestion(noted, { type: "tab" }); // select B, note editor
	noted = reduceQuestion(noted, { type: "input", text: "note B" });
	noted = reduceQuestion(noted, { type: "enter" });
	assert.equal(noted.settled?.kind, "answers");
	if (noted.settled?.kind === "answers") {
		assert.deepEqual(noted.settled.answers[0], {
			id: "q1",
			selected: ["A", "B"],
			note: "A: note A\nB: note B",
		});
	}

	let other = createQuestionState([questions[0]!]);
	other = reduceQuestion(other, { type: "move", delta: 2 });
	other = reduceQuestion(other, { type: "enter" });
	other = reduceQuestion(other, { type: "input", text: "custom" });
	other = reduceQuestion(other, { type: "paste", text: "x".repeat(LIMITS.maxInputPoints + 1) });
	assert.equal(other.error, PASTE_TOO_LONG_ERROR);
	assert.equal(other.editorDraft, "custom");
	other = reduceQuestion(other, { type: "backspace" });
	assert.equal(other.editorDraft, "custo");
	other = reduceQuestion(other, { type: "escape" });
	other = reduceQuestion(other, { type: "enter" });
	other = reduceQuestion(other, { type: "enter" });
	assert.equal(other.settled?.kind, "answers");
	if (other.settled?.kind === "answers") {
		assert.deepEqual(other.settled.answers, [{ id: "q1", selected: [], custom: "custo" }]);
	}

	let empty = createQuestionState([questions[1]!]);
	empty = reduceQuestion(empty, { type: "move", delta: 9 });
	empty = reduceQuestion(empty, { type: "enter" });
	empty = reduceQuestion(empty, { type: "input", text: "free answer" });
	empty = reduceQuestion(empty, { type: "enter" });
	assert.equal(empty.settled?.kind, "answers");
	if (empty.settled?.kind === "answers") {
		assert.deepEqual(empty.settled.answers, [{ id: "q2", selected: [], custom: "free answer" }]);
	}
});

test("ask-user reducer: defer preserves current draft without confirming an answer; skip clears and advances", () => {
	const questions = normalizeQuestions({
		questions: [
			{ id: "q1", question: "One", options: [{ label: "A" }, { label: "B" }] },
			{ id: "q2", question: "Two", options: [{ label: "X" }, { label: "Y" }], multi_select: true },
		],
	}).questions!;

	let deferred = createQuestionState(questions);
	deferred = reduceQuestion(deferred, { type: "enter" }); // answer q1 -> A, move to q2
	deferred = reduceQuestion(deferred, { type: "tab" }); // select X, note editor
	deferred = reduceQuestion(deferred, { type: "input", text: "draft note" });
	const before = serializeQuestionDraft(deferred);
	deferred = reduceQuestion(deferred, { type: "defer" });
	assert.equal(deferred.settled?.kind, "deferred");
	if (deferred.settled?.kind === "deferred") {
		assert.deepEqual(deferred.settled.answers, [{ id: "q1", selected: ["A"] }]);
		assert.equal(deferred.settled.draft.index, 1);
		assert.equal(deferred.settled.draft.phase, "note");
		assert.equal(deferred.settled.draft.editorDraft, "draft note");
		assert.equal(deferred.settled.draft.noteOptionIndex, 0);
		assert.deepEqual(deferred.settled.draft.drafts[1]?.selected, ["X"]);
		assert.equal(deferred.settled.draft.drafts[1]?.custom, "");
	}
	assert.deepEqual(serializeQuestionDraft(deferred), before);
	// Settled deferred state ignores later events.
	assert.equal(reduceQuestion(deferred, { type: "enter" }), deferred);

	let skipped = createQuestionState(questions);
	skipped = reduceQuestion(skipped, { type: "move", delta: 1 });
	skipped = reduceQuestion(skipped, { type: "enter" }); // focus B submits q1 -> [B]
	assert.equal(skipped.index, 1);
	skipped = reduceQuestion(skipped, { type: "toggle" });
	skipped = reduceQuestion(skipped, { type: "tab" });
	skipped = reduceQuestion(skipped, { type: "input", text: "should be cleared" });
	skipped = reduceQuestion(skipped, { type: "skip" });
	assert.equal(skipped.settled?.kind, "answers");
	if (skipped.settled?.kind === "answers") {
		assert.deepEqual(skipped.settled.answers, [
			{ id: "q1", selected: ["B"] },
			{ id: "q2", selected: [] },
		]);
	}
	assert.deepEqual(skipped.drafts[1], { selected: [], notes: {}, custom: "", focusIndex: 0 });

	// Skip on the first question clears its draft answer and advances.
	let skipFirst = createQuestionState(questions);
	skipFirst = reduceQuestion(skipFirst, { type: "move", delta: 1 });
	skipFirst = reduceQuestion(skipFirst, { type: "tab" });
	skipFirst = reduceQuestion(skipFirst, { type: "input", text: "current draft" });
	skipFirst = reduceQuestion(skipFirst, { type: "skip" });
	assert.equal(skipFirst.settled, undefined);
	assert.equal(skipFirst.index, 1);
	assert.equal(skipFirst.phase, "choose");
	assert.deepEqual(skipFirst.answers[0], { id: "q1", selected: [] });
	assert.deepEqual(skipFirst.drafts[0], { selected: [], notes: {}, custom: "", focusIndex: 0 });
	// Skipping the last question settles with selected:[] for it.
	skipFirst = reduceQuestion(skipFirst, { type: "skip" });
	assert.equal(skipFirst.settled?.kind, "answers");
	if (skipFirst.settled?.kind === "answers") {
		assert.deepEqual(skipFirst.settled.answers, [
			{ id: "q1", selected: [] },
			{ id: "q2", selected: [] },
		]);
	}
});

test("ask-user draft serialization/restore preserves fields and continues correctly", () => {
	const questions = normalizeQuestions({
		questions: [
			{ id: "q1", question: "One", options: [{ label: "A" }, { label: "B" }] },
			{ id: "q2", question: "Two", options: [{ label: "X" }, { label: "Y" }], multi_select: true },
			{ id: "q3", question: "Three", options: [{ label: "P" }] },
		],
	}).questions!;
	let state = createQuestionState(questions);
	state = reduceQuestion(state, { type: "enter" }); // q1 answer A, index 1
	state = reduceQuestion(state, { type: "move", delta: 1 });
	state = reduceQuestion(state, { type: "toggle" }); // q2 select Y
	state = reduceQuestion(state, { type: "tab" }); // note editor on Y
	state = reduceQuestion(state, { type: "input", text: "note Y" });
	const snapshot = serializeQuestionDraft(state);
	assert.equal(snapshot.index, 1);
	assert.equal(snapshot.phase, "note");
	assert.equal(snapshot.noteOptionIndex, 1);
	assert.equal(snapshot.editorDraft, "note Y");
	assert.equal(snapshot.drafts[1]?.focusIndex, 1);
	assert.deepEqual(snapshot.drafts[1]?.selected, ["Y"]);
	// Snapshot is detached from live state.
	const jsonSnapshot = JSON.parse(JSON.stringify(snapshot));
	const restored = restoreQuestionState(questions, jsonSnapshot);
	assert.equal(restored.index, 1);
	assert.equal(restored.phase, "note");
	assert.equal(restored.noteOptionIndex, 1);
	assert.equal(restored.editorDraft, "note Y");
	assert.deepEqual(restored.drafts, snapshot.drafts);
	assert.deepEqual(restored.answers, snapshot.answers);
	// Continue from restored state: enter submits q2 with note and moves to q3.
	let continued = reduceQuestion(restored, { type: "enter" });
	assert.equal(continued.index, 2);
	continued = reduceQuestion(continued, { type: "enter" });
	assert.equal(continued.settled?.kind, "answers");
	if (continued.settled?.kind === "answers") {
		assert.deepEqual(continued.settled.answers, [
			{ id: "q1", selected: ["A"] },
			{ id: "q2", selected: ["Y"], note: "note Y" },
			{ id: "q3", selected: ["P"] },
		]);
	}

	// Other/custom draft + focus index survive round-trip.
	let other = createQuestionState([questions[0]!]);
	other = reduceQuestion(other, { type: "move", delta: 2 });
	other = reduceQuestion(other, { type: "enter" });
	other = reduceQuestion(other, { type: "input", text: "custom draft" });
	other = reduceQuestion(other, { type: "escape" });
	const otherSnapshot = serializeQuestionDraft(other);
	assert.equal(otherSnapshot.drafts[0]?.custom, "custom draft");
	assert.equal(otherSnapshot.drafts[0]?.focusIndex, 2);
	const otherRestored = restoreQuestionState([questions[0]!], JSON.parse(JSON.stringify(otherSnapshot)));
	assert.equal(otherRestored.drafts[0]?.custom, "custom draft");
	let otherContinued = reduceQuestion(otherRestored, { type: "enter" });
	assert.equal(otherContinued.phase, "other");
	assert.equal(otherContinued.editorDraft, "custom draft");
	otherContinued = reduceQuestion(otherContinued, { type: "enter" });
	assert.equal(otherContinued.settled?.kind, "answers");
	if (otherContinued.settled?.kind === "answers") {
		assert.deepEqual(otherContinued.settled.answers, [{ id: "q1", selected: [], custom: "custom draft" }]);
	}

	// Restore sanitizes invalid selected labels and falls back on malformed input.
	const sanitized = restoreQuestionState(questions, {
		index: 1,
		drafts: [
			{ selected: ["A"], notes: {}, custom: "", focusIndex: 0 },
			{ selected: ["Z"], notes: {}, custom: "", focusIndex: 5 },
			{ selected: [], notes: {}, custom: "", focusIndex: 0 },
		],
		phase: "note",
		noteOptionIndex: 99,
		editorDraft: "x",
	});
	assert.equal(sanitized.phase, "choose");
	assert.deepEqual(sanitized.drafts[1]?.selected, []);
	assert.equal(sanitized.drafts[1]?.focusIndex, 2);
	assert.deepEqual(restoreQuestionState(questions, null), createQuestionState(questions));
});
