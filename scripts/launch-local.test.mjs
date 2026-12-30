import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Exercise the actual Bash argument boundary with an inert Node entry and an isolated profile.
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "physgo-launch-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "app");
	const home = join(root, "home");
	const cwd = join(root, "work space");
	const launch = join(base, "launch-local");
	for (const dir of [join(base, "packages/cli/src"), join(home, ".local/node/bin"), cwd])
		mkdirSync(dir, { recursive: true });
	symlinkSync(process.execPath, join(home, ".local/node/bin/node"));
	copyFileSync(new URL("./launch-local", import.meta.url), launch);
	writeFileSync(
		join(base, "packages/cli/src/main.ts"),
		'export const VERSION = "0.0.3";\nconsole.log(JSON.stringify(process.argv.slice(2))); if (process.env.PHYSGO_SELECTED_STATE) console.error("SELECTED=" + process.env.PHYSGO_SELECTED_STATE);',
	);
	function run(argv, status = 0, selected) {
		const result = spawnSync("/bin/bash", ["-p", launch, ...argv], {
			cwd,
			env: { HOME: home },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(result.status, status, result.stderr);
		if (selected) assert.ok(result.stderr.includes("SELECTED=" + selected + "\n"), result.stderr);
		if (status === 0) return JSON.parse(result.stdout);
		assert.equal(result.stdout, "");
	}
	function forward(...args) {
		const argv = run(["--cwd", cwd, ...args]);
		assert.deepEqual(argv.slice(0, 3), ["tui", "--cwd", cwd]);
		return argv.slice(9); // Skip the launcher-owned profile directories.
	}
	return { cwd, home, run, forward, launch: join(base, "launch-local") };
}

const linux = { skip: process.platform !== "linux" };

test("Only a project root enables Workflow by default, without resuming or creating project files", linux, (t) => {
	const { run, cwd, home } = fixture(t);
	for (const name of ["project", "work", "PhysGo"]) mkdirSync(join(cwd, name));
	assert.ok(!run([]).includes("--workflow"));
	const state = join(cwd, "PhysGo", "state.json");
	assert.ok(!existsSync(state));
	writeFileSync(state, "{}");
	const args = run([]);
	assert.deepEqual(args.slice(0, 3), ["tui", "--cwd", cwd]);
	assert.deepEqual(args.slice(9), ["--combined", "--workflow", "local"]);
	assert.deepEqual(run(["--workflow", "local"]), args);
	assert.deepEqual(run(["--workflow", "read"]).slice(9), ["--workflow", "read"]);
	assert.ok(!run(["--general"]).includes("--workflow"));
	// Competing layouts cannot select a writer but must not block ordinary work.
	mkdirSync(join(cwd, "state"));
	writeFileSync(join(cwd, "state", "state.json"), "{}");
	assert.ok(!run([]).includes("--workflow"));
	run(["--workflow", "local"], 2);
	const native = join(cwd, "state", "state.json");
	assert.deepEqual(run(["--layout", "native"], 0, native), args);
	assert.deepEqual(run(["--layout", "legacy"], 0, state), args);
	run(["--layout", "bad"], 2);
	run(["--layout", "native", "--general"], 2);
	assert.equal(readFileSync(state, "utf8"), "{}");
	assert.equal(readFileSync(native, "utf8"), "{}");
	rmSync(state);
	assert.deepEqual(run([], 0, native), args);
	assert.deepEqual(run(["--workflow", "read"], 0, native).slice(9), ["--workflow", "read"]);
	assert.ok(!existsSync(join(home, ".local/share/physgo-agent/stable/user/agent/workflow.json")));
});

test("Caller workspace defaults to the invoking directory, including spaces", linux, (t) => {
	const { run, cwd, home } = fixture(t);
	assert.equal(run([])[2], cwd);
	assert.equal(run(["--general"])[2], cwd);
	assert.ok(!existsSync(join(home, ".local/share/physgo-agent/stable/user/workspace")));
});

test("print prompts retain whitespace, order and literal shell syntax", linux, (t) => {
	const { forward, cwd } = fixture(t);
	const tail = [
		"-p",
		"--faux-reply",
		"inert",
		"--list-models",
		"--workflow-worker",
		"--",
		"-",
		"",
		'$(touch marker); * "\n$HOME',
	];
	const flags = ["--mode", "json", "--no-session"];
	const argv = forward("first", "-p", "---header", ...flags, "two words", "--offline", "-nt", "--", ...tail);
	const expected = ["--print", ...flags, "--offline", "--no-tools", "--combined"];
	assert.deepEqual(argv, [...expected, "--", "first", "---header", "two words", ...tail]);
	assert.equal(existsSync(join(cwd, "marker")), false);
});

test("stdin-only print and existing interactive options have no implicit prompt", linux, (t) => {
	const { run, cwd, forward } = fixture(t);
	assert.deepEqual(forward("-p", "--offline"), ["--print", "--offline", "--combined"]);
	const flags = ["--model", "a/b", "--thinking", "low", "-c"];
	assert.deepEqual(run(["tui", "--general", "--cwd", cwd, ...flags]).slice(9), ["--general", ...flags, "--combined"]);
	assert.deepEqual(run(["--mode", "rpc"]).slice(9), ["--mode", "rpc", "--combined"]);
	assert.deepEqual(run(["-v"]), ["--version"]);
});

test("list-models exits via the managed profile without creating a workspace", linux, (t) => {
	const { run, home } = fixture(t);
	const profile = join(home, ".local/share/physgo-agent/stable/user");
	const args = ["--list-models", "local", "--", "--cwd", "/", "--demo"];
	const argv = run(args);
	assert.equal(argv[2], join(profile, "home"));
	assert.deepEqual(argv.slice(9), args);
	assert.equal(existsSync(join(profile, "workspace")), false);
	assert.deepEqual(run(["--list-models", "@absent"]).slice(9), ["--list-models", "--input-file", "absent"]);
});

test("unknown or incomplete options and mixed demo invocations fail closed", linux, (t) => {
	const { run } = fixture(t);
	for (const args of [
		["--mode"],
		["--mode", "invalid"],
		["-p", "--faux-reply", "ignored"],
		["--tools"],
		["--tools", "--no-tools"],
		["--agent-dir", "/"],
		["-p", "-other"],
		["--demo", "prompt"],
		["--extension", "unmanaged"],
		["--input-file", "unmanaged"],
		["@"],
	])
		run(args, 2);
});

test("aliases and file references on both sides of -- keep Pi ordering", linux, (t) => {
	const { forward } = fixture(t);
	const flags = ["-t", "read,ls", "-xt", "bash", "-nbt"];
	const tail = ["@input B", "--tools", "bash", "@--list-models"];
	const argv = forward("--print", "@input A", "one", ...flags, "--", ...tail);
	const tools = ["--tools", "read,ls", "--exclude-tools", "bash", "--no-builtin-tools"];
	const files = ["--input-file", "input B", "--input-file", "--list-models"];
	const expected = ["--print", "--input-file", "input A", ...tools, ...files, "--combined"];
	assert.deepEqual(argv, [...expected, "--", "one", "--tools", "bash"]);
	const plain = ["--mode", "text", "--no-builtin-tools", "--exclude-tools", "read,ls", "--tools", "-bash"];
	assert.deepEqual(forward(...plain), [...plain, "--combined"]);
});

test("Node discovery records custom PATH and reports a clear missing-Node diagnostic", linux, (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-launch-node-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "app");
	const home = join(root, "home");
	const cwd = join(root, "cwd");
	for (const dir of [join(base, "packages/cli/src"), home, cwd]) mkdirSync(dir, { recursive: true });
	copyFileSync(new URL("./launch-local", import.meta.url), join(base, "launch-local"));
	writeFileSync(join(base, "packages/cli/src/main.ts"), 'export const VERSION = "0.0.3";\nconsole.log("ok:" + process.version);');
	// A caller-only Node directory works even though the launcher resets PATH.
	const custom = join(root, "custom-node");
	mkdirSync(custom);
	symlinkSync(process.execPath, join(custom, "node"));
	const found = spawnSync("/bin/bash", ["-p", join(base, "launch-local"), "-v"], {
		cwd,
		env: { HOME: home, PATH: custom },
		encoding: "utf8",
	});
	assert.equal(found.status, 0, found.stderr);
	assert.match(found.stdout, /^ok:v/);
	// Without any reachable Node the diagnostic names the requirement and repair path.
	const missing = spawnSync("/bin/bash", ["-p", join(base, "launch-local"), "-v"], {
		cwd,
		env: { HOME: home, PATH: "/nonexistent-node-dir" },
		encoding: "utf8",
	});
	assert.equal(missing.status, 2);
	assert.match(missing.stderr, /Node\.js 22\.19\+/);
	assert.match(missing.stderr, /~\/\.local\/node\/bin\/node/);
	// Node 22.0-22.18 is rejected; 22.19.0 and newer are accepted (semver check).
	const base2 = join(root, "app2");
	const home2 = join(root, "home2");
	const cwd2 = join(root, "cwd2");
	for (const dir of [join(base2, "packages/cli/src"), join(home2, ".local/node/bin"), cwd2]) mkdirSync(dir, { recursive: true });
	copyFileSync(new URL("./launch-local", import.meta.url), join(base2, "launch-local"));
	writeFileSync(join(base2, "packages/cli/src/main.ts"), 'export const VERSION = "0.0.3";\nconsole.log("semver-ok");');
	const fake = join(home2, ".local/node/bin/node");
	for (const [version, expected] of [
		["v22.5.0", 2],
		["v22.18.9", 2],
		["v22.19.0", 0],
		["v23.1.0", 0],
	]) {
		writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
		const result = spawnSync("/bin/bash", ["-p", join(base2, "launch-local"), "-v"], {
			cwd: cwd2,
			env: { HOME: home2, PATH: "/nonexistent-node-dir" },
			encoding: "utf8",
		});
		assert.equal(result.status, expected, `${version}: ${result.stderr}`);
		if (expected === 0) assert.match(result.stdout, /^semver-ok/);
		else assert.match(result.stderr, /Node 22\.19\+/);
	}
});

test("explicit --cwd subdirectory and project root stay distinct; workflow does not widen silently", linux, (t) => {
	const { run, cwd, home, launch } = fixture(t);
	const projectRoot = join(cwd, "project");
	const subdir = join(projectRoot, "analysis", "deep");
	mkdirSync(join(projectRoot, "PhysGo"), { recursive: true });
	writeFileSync(join(projectRoot, "PhysGo", "state.json"), "{}");
	mkdirSync(subdir, { recursive: true });
	assert.deepEqual(run(["--cwd", projectRoot]).slice(9), ["--combined", "--workflow", "local"]);
	// Explicit --cwd without --workflow keeps the requested subdirectory.
	const ordinary = run(["--cwd", subdir]);
	assert.equal(ordinary[2], subdir);
	assert.ok(!ordinary.includes("--workflow"));
	// Explicit --workflow from a subdirectory fails closed instead of switching to the project root.
	const widened = spawnSync("/bin/bash", ["-p", launch, "--cwd", subdir, "--workflow", "local"], {
		cwd,
		env: { HOME: home },
		encoding: "utf8",
	});
	assert.equal(widened.status, 2);
	assert.match(widened.stderr, /PhysGo project found/);
	assert.match(widened.stderr, new RegExp(projectRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("doctor reports version, data paths and read-only old data without creating profiles", linux, (t) => {
	const { run, cwd, home } = fixture(t);
	const old = join(home, ".local/share/physgo-agent/0.0.1");
	mkdirSync(join(old, "user"), { recursive: true });
	writeFileSync(join(old, "user", "marker"), "legacy");
	const argv = run(["doctor", "--cwd", cwd]);
	assert.equal(argv[0], "doctor");
	assert.ok(argv.includes("--data-dir"));
	const dataIndex = argv.indexOf("--data-dir");
	assert.match(argv[dataIndex + 1], /stable$/);
	assert.match(argv[argv.indexOf("--agent-dir") + 1], /stable\/user\/agent$/);
	const oldIndex = argv.indexOf("--old-data-dir");
	assert.match(argv[oldIndex + 1], /0\.0\.1$/);
	assert.match(argv[argv.indexOf("--node") + 1], /node$/);
	assert.equal(readFileSync(join(old, "user", "marker"), "utf8"), "legacy");
});

test("offline demo uses its own workspace and leaves the stable profile untouched", linux, (t) => {
	const { run, home } = fixture(t);
	const argv = run(["--demo"]);
	assert.equal(argv[2], join(home, ".local/share/physgo-agent/demo/workspace"));
	assert.equal(existsSync(join(home, ".local/share/physgo-agent/stable")), false);
});
