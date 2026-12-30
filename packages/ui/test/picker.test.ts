// @ts-nocheck
// Behavioral assertions for the shared searchable picker, using a synthetic
// theme and in-memory options only (no files, network, or real home access).

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { PickerComponent } from "../src/picker.ts";

const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\r",
	escape: "\x1b",
	backspace: "\x7f",
	ctrlC: "\x03",
};

function makeTheme() {
	const calls = [];
	return {
		calls,
		fg(color, text) {
			calls.push(["fg", color]);
			return String(text);
		},
		bg(color, text) {
			calls.push(["bg", color]);
			return String(text);
		},
		bold(text) {
			calls.push(["bold"]);
			return String(text);
		},
		dim(text) {
			calls.push(["dim"]);
			return String(text);
		},
		appearance: "dark",
		getColorMode: () => "truecolor",
	};
}

function stripAnsi(value) {
	return value
		.replace(/\x1b_pi:c\x07/g, "")
		.replace(/\x1b_pi:fc\x07/g, "")
		.replace(/\x1b_pi:\/fc\x07/g, "")
		.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

const OPTIONS = [
	{ value: "prov/alpha", label: "Alpha Model", description: "fast text" },
	{ value: "prov/beta", label: "Beta Thinker", description: "deep work" },
	{ value: "prov/gamma", label: "Gamma Vision", description: "image input" },
];

function makePicker(overrides = {}) {
	const events = { selected: [], cancelled: 0 };
	const theme = overrides.theme ?? makeTheme();
	const picker = new PickerComponent({
		title: "Choose model",
		options: OPTIONS,
		theme,
		onSelect: (value) => events.selected.push(value),
		onCancel: () => {
			events.cancelled += 1;
		},
		...overrides,
	});
	return { picker, events, theme };
}

test("render: title, subtitle, options, hint, error and scoped theme tokens", () => {
	const { picker, theme } = makePicker({
		subtitle: "Pick one option",
		hint: "custom hint",
		preselect: "prov/beta",
	});

	const lines = picker.render(80);
	const joined = lines.join("\n");
	assert.equal(lines[0], "Choose model");
	assert.match(lines[1], /^ {2}Pick one option$/);
	assert.match(joined, /Alpha Model/);
	assert.match(joined, /Beta Thinker/);
	assert.match(joined, /Gamma Vision/);
	assert.match(joined, /^→ .*Beta Thinker/m);
	assert.match(joined, /^ {2}Alpha Model/m);
	assert.match(joined, /^ {2}custom hint$/m);
	assert.equal(joined.includes("No matching commands"), false);

	const fgTokens = new Set(theme.calls.filter(([kind]) => kind === "fg").map(([, token]) => token));
	assert.equal(fgTokens.has("text"), true);
	assert.equal(fgTokens.has("dim"), true);
	assert.equal(fgTokens.has("accent"), true);
	assert.equal(fgTokens.has("warning"), false);
	assert.equal(
		theme.calls.some(([kind]) => kind === "bold"),
		true,
	);
	assert.equal(
		theme.calls.some(([kind]) => kind === "bg"),
		false,
	);

	picker.setError("first line\nsecond line");
	const withError = picker.render(80).join("\n");
	assert.match(withError, /^ {2}first line$/m);
	assert.match(withError, /^ {2}second line$/m);
	assert.equal(
		theme.calls.some(([kind, token]) => kind === "fg" && token === "warning"),
		true,
	);

	picker.setSubtitle("updated subtitle");
	picker.setError(undefined);
	const updated = picker.render(80).join("\n");
	assert.match(updated, /^ {2}updated subtitle$/m);
	assert.match(updated, /^ {2}custom hint$/m);
	assert.equal(updated.includes("first line"), false);

	const beforeInvalidate = picker.render(80);
	picker.invalidate();
	assert.deepEqual(picker.render(80), beforeInvalidate);
});

test("preselect: selects configured option and navigation wraps", () => {
	const { picker } = makePicker({ preselect: "prov/gamma" });
	assert.equal(picker.getSelectedValue(), "prov/gamma");
	const selectedLine = picker.render(80).find((line) => line.startsWith("→ "));
	assert.ok(selectedLine);
	assert.match(selectedLine, /Gamma Vision/);

	picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "prov/alpha");
	picker.handleInput(KEYS.up);
	assert.equal(picker.getSelectedValue(), "prov/gamma");

	const unknown = makePicker({ preselect: "does-not-exist" });
	assert.equal(unknown.picker.getSelectedValue(), "prov/alpha");
});

test("searchable: fuzzy filters label, value, description and shows noMatch", () => {
	const { picker, events } = makePicker({ searchable: true });

	picker.handleInput("bta");
	assert.equal(picker.getSelectedValue(), "prov/beta");
	let joined = picker.render(80).join("\n");
	assert.match(joined, /Beta Thinker/);
	assert.equal(joined.includes("Alpha Model"), false);
	assert.equal(joined.includes("Gamma Vision"), false);

	picker.handleInput(KEYS.enter);
	assert.deepEqual(events.selected, ["prov/beta"]);

	picker.handleInput("zz");
	const empty = picker.render(80).join("\n");
	assert.match(empty, /^ {2}No matching commands$/m);
	assert.equal(picker.getSelectedValue(), undefined);
	picker.handleInput(KEYS.enter);
	assert.deepEqual(events.selected, ["prov/beta"], "Enter with no match does not select");

	for (let i = 0; i < 5; i++) picker.handleInput(KEYS.backspace);
	joined = picker.render(80).join("\n");
	assert.match(joined, /Alpha Model/);
	assert.match(joined, /Beta Thinker/);
	assert.match(joined, /Gamma Vision/);
	assert.equal(picker.getSelectedValue(), "prov/beta", "clearing the query keeps the selected value");

	picker.handleInput("deep");
	assert.equal(picker.getSelectedValue(), "prov/beta");
	joined = picker.render(80).join("\n");
	assert.match(joined, /Beta Thinker/);
	assert.equal(joined.includes("Alpha Model"), false);

	const { picker: fieldPicker } = makePicker({
		searchable: true,
		options: [
			{ value: "v1", label: "LabelOnly", description: "d1" },
			{ value: "secret/xray", label: "Zeta", description: "d2" },
			{ value: "v3", label: "Omega", description: "description-needle" },
		],
	});
	fieldPicker.handleInput("lab");
	assert.equal(fieldPicker.getSelectedValue(), "v1");

	const { picker: valuePicker } = makePicker({
		searchable: true,
		options: [
			{ value: "v1", label: "LabelOnly", description: "d1" },
			{ value: "secret/xray", label: "Zeta", description: "d2" },
			{ value: "v3", label: "Omega", description: "description-needle" },
		],
	});
	valuePicker.handleInput("xray");
	assert.equal(valuePicker.getSelectedValue(), "secret/xray");

	const { picker: descPicker } = makePicker({
		searchable: true,
		options: [
			{ value: "v1", label: "LabelOnly", description: "d1" },
			{ value: "secret/xray", label: "Zeta", description: "d2" },
			{ value: "v3", label: "Omega", description: "description-needle" },
		],
	});
	descPicker.handleInput("needle");
	assert.equal(descPicker.getSelectedValue(), "v3");
});

test("searchable: paste, backspace, preselect retention and cancel", () => {
	const { picker, events } = makePicker({ searchable: true, preselect: "prov/gamma" });
	assert.equal(picker.getSelectedValue(), "prov/gamma");

	picker.handleInput("gam");
	assert.equal(picker.getSelectedValue(), "prov/gamma");
	const joined = picker.render(80).join("\n");
	assert.match(joined, /Gamma Vision/);
	assert.equal(joined.includes("Alpha Model"), false);

	for (let i = 0; i < 3; i++) picker.handleInput(KEYS.backspace);
	assert.equal(picker.getSelectedValue(), "prov/gamma");

	picker.handleInput("\x1b[200~alpha\x1b[201~");
	assert.equal(picker.getSelectedValue(), "prov/alpha");
	const pastedLine = picker
		.render(80)
		.map(stripAnsi)
		.find((line) => line.startsWith("> "));
	assert.ok(pastedLine);
	assert.match(pastedLine, /^> alpha/);

	picker.handleInput(KEYS.escape);
	assert.equal(events.cancelled, 1);
	picker.handleInput(KEYS.ctrlC);
	assert.equal(events.cancelled, 2);
	picker.handleInput(KEYS.enter);
	assert.deepEqual(events.selected, ["prov/alpha"]);
});

test("searchable: up/down navigation, enter selection and focus marker", () => {
	const { picker, events } = makePicker({ searchable: true });
	assert.equal(picker.focused, false);
	assert.equal(picker.render(80).join("\n").includes(CURSOR_MARKER), false);

	picker.focused = true;
	assert.equal(picker.focused, true);
	assert.equal(picker.render(80).join("\n").includes(CURSOR_MARKER), true);

	picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "prov/beta");
	picker.handleInput(KEYS.up);
	picker.handleInput(KEYS.up);
	assert.equal(picker.getSelectedValue(), "prov/gamma");
	picker.handleInput(KEYS.enter);
	assert.deepEqual(events.selected, ["prov/gamma"]);

	picker.focused = false;
	assert.equal(picker.focused, false);
	assert.equal(picker.render(80).join("\n").includes(CURSOR_MARKER), false);

	const plain = makePicker({ searchable: false });
	plain.picker.focused = true;
	assert.equal(plain.picker.focused, true);
	plain.picker.focused = false;
	assert.equal(plain.picker.focused, false);
});

test("maxVisible: renders scrolling window and scroll info", () => {
	const options = Array.from({ length: 8 }, (_, index) => ({
		value: `v${index + 1}`,
		label: `Option ${index + 1}`,
	}));
	const { picker } = makePicker({ options, maxVisible: 3, preselect: "v1" });
	const optionLines = (lines) => lines.filter((line) => /Option \d/.test(line));

	let lines = picker.render(80);
	assert.equal(optionLines(lines).length, 3);
	assert.match(lines.join("\n"), /^ {2}\(1\/8\)$/m);
	let joined = lines.join("\n");
	assert.match(joined, /Option 1/);
	assert.match(joined, /Option 2/);
	assert.match(joined, /Option 3/);
	assert.equal(joined.includes("Option 4"), false);
	assert.match(stripVTControlCharacters(joined), /^→ .*Option 1 +┃$/m);

	for (let i = 0; i < 4; i++) picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "v5");
	lines = picker.render(80);
	assert.equal(optionLines(lines).length, 3);
	joined = lines.join("\n");
	assert.match(joined, /^ {2}\(5\/8\)$/m);
	assert.match(joined, /Option 4/);
	assert.match(joined, /Option 5/);
	assert.match(joined, /Option 6/);
	assert.equal(joined.includes("Option 1"), false);
	assert.equal(joined.includes("Option 7"), false);
	assert.match(stripVTControlCharacters(joined), /^→ .*Option 5 +[┃│]$/m);

	for (let i = 0; i < 3; i++) picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "v8");
	joined = picker.render(80).join("\n");
	assert.match(joined, /^ {2}\(8\/8\)$/m);
	assert.match(joined, /Option 6/);
	assert.match(joined, /Option 7/);
	assert.match(joined, /Option 8/);
	assert.equal(joined.includes("Option 5"), false);

	picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "v1");
	joined = picker.render(80).join("\n");
	assert.match(joined, /^ {2}\(1\/8\)$/m);

	const clamped = makePicker({
		options: [
			{ value: "v1", label: "Option 1" },
			{ value: "v2", label: "Option 2" },
			{ value: "v3", label: "Option 3" },
		],
		maxVisible: 0,
	});
	assert.equal(optionLines(clamped.picker.render(80)).length, 1);
	assert.match(clamped.picker.render(80).join("\n"), /^ {2}\(1\/3\)$/m);
});

test("non-searchable: ignores text input and supports keyboard callbacks", () => {
	const { picker, events } = makePicker({ searchable: false, hint: "press keys" });

	const initial = picker.render(80);
	assert.equal(initial[0], "Choose model");
	assert.equal(
		initial.some((line) => stripAnsi(line).startsWith("> ")),
		false,
		"non-searchable picker has no search input",
	);
	assert.equal(initial.includes(""), true);
	const initialJoin = initial.join("\n");
	assert.match(initialJoin, /Alpha Model/);
	assert.match(initialJoin, /^ {2}press keys$/m);

	picker.handleInput("alpha");
	picker.handleInput(KEYS.backspace);
	picker.handleInput("\x1b[200~beta\x1b[201~");
	picker.handleInput(KEYS.escape);
	assert.equal(picker.getSelectedValue(), "prov/alpha");
	assert.equal(
		picker.render(80).join("\n").includes("No matching commands"),
		false,
		"typing text does not filter non-searchable picker",
	);
	assert.equal(events.cancelled, 1);
	assert.deepEqual(events.selected, []);

	picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "prov/beta");
	picker.handleInput(KEYS.ctrlC);
	assert.equal(events.cancelled, 2);
	picker.handleInput(KEYS.down);
	assert.equal(picker.getSelectedValue(), "prov/gamma");
	picker.handleInput(KEYS.enter);
	assert.deepEqual(events.selected, ["prov/gamma"]);
});

test("Pointer opens one intermediate level and only selects a final value, below wrapped titles and search", () => {
	for (const clickToNavigate of [false, true]) {
		const { picker, events } = makePicker({ searchable: true, subtitle: "description ".repeat(10), clickToNavigate });
		const lines = picker.render(42);
		const row = lines.findIndex((v) => v.includes("Beta Thinker"));
		assert.ok(row > 2);
		const mouse = (type, y) =>
			picker.handleMouse({ type, x: 2, y, screenY: y + 3, screenX: 5, button: "left", width: 42, height: 20 });
		mouse("press", row);
		mouse("click", row);
		assert.equal(picker.getSelectedValue(), "prov/beta");
		assert.deepEqual(events.selected, clickToNavigate ? ["prov/beta"] : []);
		if (!clickToNavigate) picker.handleInput("\r");
		assert.deepEqual(events.selected, ["prov/beta"]);
	}
});
test("Picker drags the rail past the last visible row without activating a model", () => {
	const { picker, events } = makePicker({
		maxVisible: 5,
		options: Array.from({ length: 25 }, (_, i) => ({ label: "model-" + i, value: String(i) })),
		clickToNavigate: true,
	});
	const row = picker.render(48).findIndex((v) => v.includes("model-0"));
	const mouse = (type, y) =>
		picker.handleMouse({ type, x: 47, y, screenY: y, screenX: 47, button: "left", width: 48, height: 18 });
	assert.equal(mouse("press", row)?.capture, true);
	mouse("drag", row + 15);
	mouse("release", row + 15);
	assert.equal(picker.getSelectedValue(), "24");
	assert.deepEqual(events.selected, []);
});
