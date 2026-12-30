// Boundary tests for the host-neutral context-view core: no UI barrel, old Pi
// extension host, web card or legacy plugin imports; pure core modules only.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sourceFiles(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

const UI_CONTEXT_VIEW = path.resolve(__dirname, "../../../ui/src/context-view");
const ROOT_SHIMS = [
	"model.ts",
	"model-identity.ts",
	"snapshot.ts",
	"text.ts",
	"prompt-blocks.ts",
	"prompt-additions.ts",
	"token-diff.ts",
	"measure.ts",
	"transcript.ts",
	"projection.ts",
	"replay.ts",
	"message-preview.ts",
	"system-prompt-rows.ts",
	"usage.ts",
	"injections.ts",
	"pi-version.ts",
];
const CAPTURE_SHIMS = [
	"adjustments.ts",
	"attribution.ts",
	"builder.ts",
	"diff.ts",
	"dispatch.ts",
	"guard.ts",
	"messages.ts",
	"payload.ts",
	"redact.ts",
	"request.ts",
	"tools.ts",
	"tracker.ts",
];

test("context-view core stays host-neutral and UI/legacy-host independent", () => {
	const files = sourceFiles(srcDir);
	assert.ok(files.length >= 25, "core files present");
	for (const file of files) {
		const name = path.relative(srcDir, file);
		const text = readFileSync(file, "utf8");
		assert.doesNotMatch(text, /from\s+["']@physgo\/ui(?:\/|["'])/, `${name}: must not import @physgo/ui`);
		assert.doesNotMatch(
			text,
			/\/context-view\/(?:host|command|compaction|settings|config)\.ts/,
			`${name}: must not import old host adapters`,
		);
		assert.doesNotMatch(text, /\/context-view\/probe\//, `${name}: must not import probe host adapter`);
		assert.doesNotMatch(text, /web-card/, `${name}: must not import Pi Web card`);
		assert.doesNotMatch(
			text,
			/\bExtensionAPI\b|\bExtensionContext\b|\bExtensionCommandContext\b|\bExtensionRunner\b/,
			`${name}: must not reference Pi extension host types`,
		);
		assert.doesNotMatch(
			text,
			/\bctx\.ui\b|\bregisterCapture\b|\bregisterCommand\b|\bpi\.on\b/,
			`${name}: must not contain Pi extension host glue`,
		);
		assert.doesNotMatch(text, /\/home\/[^/]+\/|pi-physgo\//, `${name}: must not hardcode workspace paths`);
		assert.doesNotMatch(text, /\bimport\s*\(/, `${name}: no dynamic imports`);
		assert.doesNotMatch(text, /\brequire\s*\(/, `${name}: no require calls`);
		for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
			const spec = match[1];
			if (spec.startsWith("./") || spec.startsWith("../")) {
				const target = path.resolve(path.dirname(file), spec);
				assert.ok(
					target === srcDir || target.startsWith(`${srcDir}${path.sep}`),
					`${name}: relative import escapes core srcDir: ${spec}`,
				);
				assert.equal(target.endsWith(".ts"), true, `${name}: relative import must target a .ts file: ${spec}`);
				assert.equal(existsSync(target), true, `${name}: relative import target missing: ${spec}`);
				continue;
			}
			assert.ok(
				spec === "@earendil-works/pi-ai" || spec === "@earendil-works/pi-coding-agent",
				`${name}: external import must be pi kernel helper/type only, got ${spec}`,
			);
		}
	}
	const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as {
		name?: string;
		dependencies?: Record<string, string>;
	};
	assert.equal(pkg.name, "@physgo/context-view");
	assert.equal(Object.hasOwn(pkg.dependencies ?? {}, "@physgo/ui"), false);
});

test("context-view core index exposes pure capture/measure/projection surface", async () => {
	const mod = await import(pathToFileURL(path.join(srcDir, "index.ts")).href);
	for (const name of [
		"AGGREGATE_SOURCE",
		"SnapshotBuilder",
		"buildSnapshot",
		"captureRequest",
		"resolveForcedPrompt",
		"normalizePreviewText",
		"readProjection",
		"buildInjectionsSnapshot",
		"computeUsage",
		"measureTokenDiff",
		"buildSystemPromptRows",
		"isSameModel",
	]) {
		assert.ok(name in mod, `missing core export ${name}`);
	}
	for (const forbidden of ["registerCapture", "createContextViewHost", "createProbeView", "SilentProbe"]) {
		assert.equal(forbidden in mod, false, `host symbol must not be exported from core: ${forbidden}`);
	}
});

test("old UI pure paths are re-export-only shims to the extracted core", () => {
	for (const file of ROOT_SHIMS) {
		const shim = path.join(UI_CONTEXT_VIEW, file);
		assert.equal(existsSync(shim), true, `missing UI root shim ${file}`);
		const text = readFileSync(shim, "utf8").trim();
		const lines = text.split("\n").filter((line) => line.trim().length > 0);
		assert.equal(lines.length, 2, `${file}: shim must contain comment + single re-export`);
		assert.match(lines[0] ?? "", /^\/\//, `${file}: shim starts with comment`);
		assert.equal(
			lines[1],
			`export * from "@physgo/context-view/${file.replace(/\.ts$/, "")}";`,
			`${file}: shim must only re-export core`,
		);
	}
	for (const file of CAPTURE_SHIMS) {
		const shim = path.join(UI_CONTEXT_VIEW, "capture", file);
		assert.equal(existsSync(shim), true, `missing UI capture shim ${file}`);
		const text = readFileSync(shim, "utf8").trim();
		const lines = text.split("\n").filter((line) => line.trim().length > 0);
		assert.equal(lines.length, 2, `capture/${file}: shim must contain comment + single re-export`);
		assert.match(lines[0] ?? "", /^\/\//, `capture/${file}: shim starts with comment`);
		assert.equal(
			lines[1],
			`export * from "@physgo/context-view/capture/${file.replace(/\.ts$/, "")}";`,
			`capture/${file}: shim must only re-export core`,
		);
	}
});
