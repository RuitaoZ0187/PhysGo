import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { contextDiagnostics, createContextDashboard } from "../src/interactive/context-dashboard.ts";

test("Context reflows labels without repainting the same grid and invalidates on data, width or theme changes", () => {
	const render = createContextDashboard();
	let calls = 0;
	const theme = {
		fg: (_: string, s: string) => s,
		bg: (_: string, s: string) => s,
		getColorMode() {
			calls++;
			return "truecolor";
		},
	} as unknown as Theme;
	const data = {
		tokens: 10000,
		window: 128000,
		categories: [
			{ id: "system-prompt", label: "System Prompt", tokens: 3800 },
			{ id: "user-messages", label: "User Messages", tokens: 6200 },
		],
	};
	const grid = (width: number) => render(data, width, theme);
	const initial = grid(41);
	const cost = calls;
	const limit = initial.lines.length - 2;
	const shorter = render(data, 41, theme, undefined, limit);
	assert.equal(shorter.lines.length, initial.lines.length);
	assert.match(shorter.lines.at(-1) ?? "", /↑↓ Select · Enter Open/);
	assert.match(shorter.lines.join(" "), /Next · Est\. 10k \/ 128k/);
	assert.doesNotMatch(shorter.lines.join(" "), /Estimate only|Provider may differ|Estimated context/);
	assert.deepEqual(shorter.rows, initial.rows);
	assert.deepEqual(grid(41).lines, initial.lines);
	assert.deepEqual(render(data, 41, theme, undefined, 5).lines, initial.lines);
	assert.equal(calls, cost);
	assert.ok(cost > 200);
	const next = grid(35);
	assert.ok(calls - cost < 20, "a still-16-column grid should not repaint on resize");
	assert.equal(next.lines[4], initial.lines[4]);
	assert.ok(next.lines.every((s) => visibleWidth(s) <= 35));
	const before = calls;
	const focus = render(data, 35, theme, "user-messages");
	assert.equal(calls, before);
	assert.match(focus.lines.join("\n"), /User Messages/);
	assert.notEqual(grid(20).lines[4], initial.lines[4]);
	assert.notEqual(grid(10).lines[4], initial.lines[4]);
	const changed = render(
		{ ...data, categories: [{ id: "assistant-messages", label: "Assistant Messages", tokens: 7500 }] },
		41,
		theme,
	);
	assert.notEqual(changed.lines[4], initial.lines[4]);
	const plain = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s } as unknown as Theme;
	assert.doesNotMatch(render(data, 41, plain).lines.join("\n"), /\x1b/);
});

test("At the split boundary the reported usage fits beside the persistent rail", () => {
	const theme = {
		fg: (_: string, s: string) => s,
		bg: (_: string, s: string) => s,
		getColorMode: () => "truecolor",
	} as unknown as Theme;
	const label = "Next · Est. 16.6k / 128k (13%)";
	const panel = createContextDashboard()(
		{ modelLabel: "delayed-fixture-model", tokens: 16640, window: 128000, categories: [] },
		visibleWidth(label),
		theme,
	);
	assert.equal(panel.lines[1].trim(), "delayed-fixture-model");
	assert.equal(panel.lines[2], label);
});

test("Context sidebar shows A09 thresholds, mode, reference notes and historical request snapshot separately", () => {
	const styles: string[] = [];
	const theme = {
		fg: (style: string, s: string) => {
			styles.push(style);
			return s;
		},
		bg: (_: string, s: string) => s,
		getColorMode: () => "truecolor",
	} as unknown as Theme;
	const base = {
		modelLabel: "fixture-model",
		tokens: 270_000,
		window: 400_000,
		reserveTokens: 16_384,
		categories: [{ id: "user-messages", label: "User Messages", tokens: 270_000 }],
	};
	const capacity = {
		window: 400_000,
		reserveTokens: 16_384,
		usableTokens: 383_616,
		bodyThresholdTokens: 191_808,
		toolReliefThresholdTokens: 0.65 * 383_616,
		pressureThresholdTokens: 0.8 * 383_616,
		pressureFraction: 0.8,
		toolReliefFraction: 0.65,
		usedTokens: 270_000,
		bodyTokens: 270_000,
		estimated: true,
		distanceToPressureTokens: 0.8 * 383_616 - 270_000,
		autoEnabled: true,
		compactionMode: "auto",
		engine: "working_checkpoint" as const,
		notes: {
			available: true,
			committed: 2,
			prepared: 1,
			stale: 0,
			corrupt: false,
			warnings: [],
		},
	};
	const render = createContextDashboard();
	const data = {
		...base,
		lastInput: { tokens: 5600, model: "faux/old-model" },
		capacity,
		captureInfo: {
			id: 7,
			capturedAt: Date.now() - 5000,
			ageMs: 5000,
			guard: "complete",
			leafId: "leaf-old",
			provider: "faux",
			model: "fixture-model",
			baselineMatchesCurrentLeaf: false,
			modelChangedSinceCapture: true,
		},
	};
	const view = render(data, 80, theme);
	const visible = view.lines.join(" ");
	assert.doesNotMatch(visible, /Capacity: U|Request snapshot|Compaction:/);
	assert.match(visible, /Last · 5.6k input · faux\/old-model/);
	assert.match(visible, /Model changed · Usage reset/);
	assert.match(visible, /Approaching compaction threshold/);
	const text = contextDiagnostics(data).join(" ");
	assert.match(
		text,
		/Request snapshot #7 · 5s ago · faux\/fixture-model · complete · historical for last request · model changed since snapshot/,
	);
	assert.match(
		text,
		/Capacity: U 383\.6k = 400k - reserve 16\.4k · text 270k \/ B 191\.8k · 65% R 249\.3k · P\(80%\) 306\.9k · to P 36\.9k/,
	);
	assert.match(
		text,
		/Compaction: working_checkpoint · mode auto · auto on · notes committed 2\/prepared 1\/stale 0 · last none/,
	);
});
