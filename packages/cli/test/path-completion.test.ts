import assert from "node:assert/strict";
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createPathCompletion } from "../src/interactive/path-completion.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("managed Pi editor completes a workspace path and submits a reference without attaching bytes", async (t) => {
	const fx = makeHarnessFixture(t);
	const privateBytes = "SYNTHETIC_CONTENT_MUST_STAY_IN_FILE";
	writeFileSync(join(fx.cwd, "public-note.md"), privateBytes);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: "synthetic reply",
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	terminal.key("Review ./pub");
	terminal.key("\t");
	await terminal.expect("public-note.md");
	terminal.key("\r");
	await terminal.expect("synthetic reply");
	const branch = JSON.stringify(controller.runtime.session.getBranch());
	assert.match(branch, /public-note\.md/);
	assert.ok(!branch.includes(privateBytes));

	writeFileSync(join(fx.cwd, "visible report.md"), privateBytes);
	terminal.key("Check ");
	terminal.key("@");
	for (const ch of "visible") terminal.key(ch);
	await terminal.expect("visible report.md");
	terminal.key("\t");
	terminal.key("\r");
	await terminal.expect("synthetic reply");
	const referenceBranch = JSON.stringify(controller.runtime.session.getBranch());
	assert.match(referenceBranch, /visible report\.md/);
	assert.ok(!referenceBranch.includes(privateBytes));
});

test("managed completion lists allowed paths only and rejects traversal, symlinks, hardlinks, and credentials", async (t) => {
	const fx = makeHarnessFixture(t);
	const current = join(fx.cwd, "docs sub");
	const outside = join(fx.root, "outside");
	const hidden = join(fx.cwd, ".private");
	for (const directory of [current, outside, hidden]) mkdirSync(directory);
	writeFileSync(join(current, "safe leaf.md"), "synthetic content");
	const outsideFile = join(outside, "outside-secret.txt");
	writeFileSync(outsideFile, "sensitive synthetic content");
	writeFileSync(join(hidden, "hidden-name.txt"), "synthetic content");
	writeFileSync(join(fx.cwd, "auth.json"), "synthetic content");
	writeFileSync(join(fx.cwd, "production.env"), "synthetic content");
	writeFileSync(join(fx.cwd, "certificate.pem"), "synthetic content");
	symlinkSync(outside, join(fx.cwd, "symlink-dir"));
	symlinkSync(outsideFile, join(fx.cwd, "symlink-file.txt"));
	linkSync(outsideFile, join(fx.cwd, "hardlink-file.txt"));

	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal: new FakeTerminal(),
		fauxReply: "offline synthetic",
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	const snapshot = controller.runtimeHost.permission.snapshot;
	const completion = createPathCompletion(() => snapshot);
	const signal = new AbortController().signal;
	const suggestions = (line: string) => completion.getSuggestions([line], 0, line.length, { signal, force: true });
	assert.deepEqual(
		(await suggestions("Review @safe"))?.items.map(({ value }) => value),
		['@"docs sub/safe leaf.md"'],
	);
	assert.deepEqual(
		(await suggestions('Review @"docs sub/sa'))?.items.map(({ value }) => value),
		['@"docs sub/safe leaf.md"'],
	);
	assert.deepEqual(
		(await suggestions(`Review "${fx.cwd}/docs sub/sa`))?.items.map(({ value }) => value),
		[`"${fx.cwd}/docs sub/safe leaf.md"`],
	);
	const all = (await suggestions("@"))?.items.map(({ label }) => label) ?? [];
	assert.ok(all.includes("docs sub/safe leaf.md"));
	assert.ok(
		!all.some((label) =>
			/outside-secret|hidden-name|symlink|hardlink|auth\.json|production\.env|certificate\.pem/.test(label),
		),
	);
	for (const input of [
		"@../out",
		"@./../out",
		"@project/../../out",
		"@symlink-dir/",
		"@.private/",
		"@auth",
		"@~/",
		"@/proc/",
		`@${outside}/`,
		"Read /etc/",
		"/login @safe",
		"!cat @safe",
	]) {
		assert.equal(await suggestions(input), null, input);
	}
	const privateArea = join(fx.cwd, "local-profile");
	mkdirSync(join(privateArea, "session"), { recursive: true });
	writeFileSync(join(privateArea, "session", "labels.json"), "private");
	const nested = createPathCompletion(() => ({ ...snapshot, agentDir: privateArea }));
	const query = "@local-profile/session/";
	assert.equal(await nested.getSuggestions([query], 0, query.length, { signal, force: true }), null);
	const blocked = createPathCompletion(() => ({ ...snapshot, configError: "synthetic configuration error" }));
	assert.equal(await blocked.getSuggestions(["@"], 0, 1, { signal, force: true }), null);
});
