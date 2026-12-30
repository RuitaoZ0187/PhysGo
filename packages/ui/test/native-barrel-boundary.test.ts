// Static dependency closure test: the native UI product barrel must not reach
// legacy Pi extension-host context-view adapters or Pi Web card glue.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_SRC = path.resolve(__dirname, "../src");

function resolveRelative(fromFile: string, spec: string): string | undefined {
	for (const candidate of [spec, `${spec}.ts`, path.join(spec, "index.ts")]) {
		const full = path.resolve(path.dirname(fromFile), candidate);
		if (existsSync(full) && full.endsWith(".ts")) return full;
	}
	return undefined;
}

function importClosure(entry: string): Map<string, string> {
	const visited = new Map<string, string>();
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.pop()!;
		if (visited.has(file)) continue;
		const text = readFileSync(file, "utf8");
		visited.set(file, text);
		for (const match of text.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
			const resolved = resolveRelative(file, match[1]);
			if (resolved && !visited.has(resolved)) queue.push(resolved);
		}
	}
	return visited;
}

test("native UI product barrel excludes legacy Pi host adapters and web-card glue", () => {
	const closure = importClosure(path.join(UI_SRC, "index.ts"));
	const forbidden = [
		"context-view/host.ts",
		"context-view/command.ts",
		"context-view/compaction.ts",
		"context-view/settings.ts",
		"context-view/config.ts",
		"context-view/index.ts",
		"context-view/capture/register.ts",
		"context-view/probe/failure.ts",
		"context-view/probe/filter.ts",
		"context-view/probe/index.ts",
		"context-view/probe/silent-probe.ts",
		"context-view/probe/token.ts",
		"context-view/probe/trigger.ts",
		"context-view/probe/view.ts",
		"context-view/ui/color.ts",
		"context-view/ui/copy.ts",
		"context-view/ui/injections-view.ts",
		"context-view/ui/markers.ts",
		"context-view/ui/notes.ts",
		"context-view/ui/overlay.ts",
		"context-view/ui/section-preview.ts",
		"context-view/ui/status-bar.ts",
		"context-view/ui/usage-sidebar.ts",
		"context-view/ui/usage-view.ts",
		"context-view/ui/web-card.ts",
		"sidebar-settings-ui.ts",
		"subagent-child-usage.ts",
		"subagent-detail-view.ts",
		"subagent-discuss-panel.ts",
		"subagent-overview.ts",
		"subagent-settings-ui.ts",
		"subagent-transcript.ts",
		"tool-preview.ts",
		"transcript-render.ts",
	];
	for (const relative of forbidden) {
		const full = path.join(UI_SRC, relative);
		assert.equal(closure.has(full), false, `product barrel reached legacy adapter ${relative}`);
	}
	const allowedExternals = new Set([
		"@earendil-works/pi-ai",
		"@earendil-works/pi-tui",
		"@physgo/ask-user",
		"@physgo/background",
		"@physgo/contracts",
		"@physgo/subagents",
		"@physgo/todo",
		"diff",
		"node:crypto",
		"node:fs",
		"node:fs/promises",
		"node:path",
	]);
	for (const [file, text] of closure) {
		const relative = path.relative(UI_SRC, file);
		assert.doesNotMatch(
			text,
			/\bimport\s*\(|\brequire\s*\(/,
			`product barrel closure contains dynamic import/require: ${relative}`,
		);
		assert.doesNotMatch(
			text,
			/(?:from|import)\s+["']@earendil-works\/pi-coding-agent(?:\/[^"']*)?["']/,
			`product barrel closure imports Pi coding-agent host: ${relative}`,
		);
		for (const match of text.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)) {
			const spec = match[1];
			if (spec.startsWith("./") || spec.startsWith("../")) continue;
			assert.ok(
				allowedExternals.has(spec),
				`product barrel closure has unexpected external import ${spec} in ${relative}`,
			);
		}
	}
	function walk(dir: string): string[] {
		const files: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) files.push(...walk(full));
			else if (entry.isFile() && full.endsWith(".ts")) files.push(full);
		}
		return files;
	}
	const forbiddenRelativeFeatureImport = /(?:from|import)\s*(?:\(\s*)?["'](?:\.\.\/)+features\//;
	for (const sample of [
		'import { a } from "../features/a.ts";',
		'import { a } from "../../features/a.ts";',
		'import type { a } from "../../../features/a.ts";',
		'from "../../../../features/a.ts"',
		'import("../../../features/a.ts")',
	]) {
		assert.match(sample, forbiddenRelativeFeatureImport);
	}
	for (const file of walk(UI_SRC)) {
		const text = readFileSync(file, "utf8");
		assert.doesNotMatch(
			text,
			forbiddenRelativeFeatureImport,
			`UI source must import feature packages by name: ${path.relative(UI_SRC, file)}`,
		);
	}
	const rootBarrel = readFileSync(path.join(UI_SRC, "index.ts"), "utf8");
	assert.doesNotMatch(rootBarrel, /legacy-pi-host/);
	const legacy = readFileSync(path.join(UI_SRC, "legacy-pi-host.ts"), "utf8");
	for (const relative of [
		"./context-view/host.ts",
		"./context-view/command.ts",
		"./context-view/compaction.ts",
		"./context-view/settings.ts",
		"./context-view/capture/register.ts",
		"./context-view/probe/index.ts",
		"./context-view/ui/web-card.ts",
		"./context-view/index.ts",
		"./sidebar-settings-ui.ts",
		"./subagent-child-usage.ts",
		"./subagent-detail-view.ts",
		"./subagent-discuss-panel.ts",
		"./subagent-overview.ts",
		"./subagent-settings-ui.ts",
		"./subagent-transcript.ts",
		"./tool-preview.ts",
		"./transcript-render.ts",
	]) {
		assert.match(legacy, new RegExp(relative.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
});
