import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HostConnectorPorts } from "@physgo/workflow";
import type { HostProcessPort } from "../../features/workflow/src/engine/contracts/connectors.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import {
	createLocalWorkflowProcessPort,
	type LocalWorkflowProcessInvocation,
	type LocalWorkflowProcessPort,
} from "../src/workflow-process-port.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-process-port-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const allowed = join(root, "allowed");
	const outside = join(root, "outside");
	mkdirSync(allowed);
	mkdirSync(outside);
	return { root, allowed: realpathSync(allowed), outside: realpathSync(outside) };
}

function baseInvocation(allowed: string): LocalWorkflowProcessInvocation {
	return {
		binary: "python3",
		argv: ["-c", "print('ok')"],
		cwd: allowed,
		timeoutMs: 5000,
		maxOutputBytes: 4096,
		env: {},
	};
}

function rawRun(port: LocalWorkflowProcessPort, raw: Record<string, unknown>) {
	return port.run(raw as unknown as LocalWorkflowProcessInvocation);
}

test("local process port runs fixed argv, captures stdout/stderr/exit code and feeds bounded stdin", async (t) => {
	const fx = fixture(t);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const result = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", "import sys; print('out-line'); print('err-line', file=sys.stderr); sys.exit(3)"],
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.outcome, "read_only");
	if (!result.ok) return;
	assert.equal(result.data.code, 3);
	assert.equal(result.data.signal, null);
	assert.equal(result.data.stdout, "out-line\n");
	assert.equal(result.data.stderr, "err-line\n");
	assert.equal(result.data.truncated, false);
	assert.equal(typeof result.data.durationMs, "number");
	assert.ok(result.data.durationMs >= 0);

	const consumed = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", "import sys; print(repr(sys.stdin.read()))"],
		stdin: "synthetic-input-42\n",
	});
	assert.equal(consumed.ok, true, JSON.stringify(consumed));
	if (consumed.ok) {
		assert.equal(consumed.data.code, 0);
		assert.equal(consumed.data.stdout, "'synthetic-input-42\\n'\n");
		assert.equal(consumed.data.truncated, false);
	}

	// Node may live outside /usr/bin; invocation.env.PATH is honored when valid.
	const nodeDir = dirname(process.execPath);
	const node = await port.run({
		...baseInvocation(fx.allowed),
		binary: "node",
		argv: ["-e", "process.stdout.write('node-ok')"],
		env: { PATH: `${nodeDir}:/usr/bin:/bin` },
	});
	assert.equal(node.ok, true, JSON.stringify(node));
	if (node.ok) {
		assert.equal(node.data.code, 0);
		assert.equal(node.data.stdout, "node-ok");
	}
});

test("terminal SSH keeps the original alias and OpenSSH identity and jump options", async (t) => {
	const { allowed, outside } = fixture(t);
	const config = join(outside, "config");
	writeFileSync(
		config,
		"Host lab\n HostName lab\n IdentityFile /synthetic/key\n ProxyJump jump.invalid\n HostKeyAlias key.invalid\n",
	);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [allowed], sshHome: outside });
	// -G only reads this synthetic file. The alias intentionally resolves to itself.
	const result = await port.run({
		...baseInvocation(allowed),
		binary: "ssh",
		argv: ["-G", "-F", config, "lab"],
		maxOutputBytes: 16_384,
		terminalAlias: "lab",
	});
	assert.ok(result.ok);
	assert.equal(result.data.code, 0);
	assert.match(result.data.stdout, /^hostname lab$/m);
	assert.match(result.data.stdout, /^identityfile \/synthetic\/key$/m);
	assert.match(result.data.stdout, /^proxyjump jump\.invalid$/m);
	assert.match(result.data.stdout, /^hostkeyalias key\.invalid$/m);
});

test("offline process port blocks SSH and SCP while local tools remain available", async (t) => {
	const { allowed } = fixture(t);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [allowed], sshDisabled: true });
	assert.equal(port.sshDisabled, true);
	for (const binary of ["ssh", "scp"]) {
		const result = await port.run({ ...baseInvocation(allowed), binary, argv: ["-V"] });
		assert.equal(result.ok, false);
		if (!result.ok) assert.match(result.error.message, /offline/);
	}
	assert.equal((await port.run(baseInvocation(allowed))).ok, true);
});

test("local process port sanitizes env, drops sensitive keys and never inherits host HOME/PI_*", async (t) => {
	const fx = fixture(t);
	const allowedHome = join(fx.allowed, "home");
	const allowedTmp = join(fx.allowed, "tmp");
	mkdirSync(allowedHome);
	mkdirSync(allowedTmp);
	const port = createLocalWorkflowProcessPort({
		allowedRoots: [fx.allowed],
		sshHome: fx.outside,
		sshAgentSocket: join(fx.outside, "agent.sock"),
	});
	const previousPi = process.env.PI_STAGE3_SECRET;
	const previousOpenai = process.env.OPENAI_API_KEY;
	process.env.PI_STAGE3_SECRET = "sentinel-pi";
	process.env.OPENAI_API_KEY = "sentinel-openai";
	t.after(() => {
		if (previousPi === undefined) delete process.env.PI_STAGE3_SECRET;
		else process.env.PI_STAGE3_SECRET = previousPi;
		if (previousOpenai === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousOpenai;
	});

	const script =
		"import json, os; print(json.dumps({'isDir': os.path.isdir(os.environ.get('TMPDIR', '')), 'env': dict(os.environ)}, sort_keys=True))";
	const result = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", script],
		maxOutputBytes: 8192,
		env: {
			PATH: "/usr/bin:/bin",
			LANG: "C",
			LC_ALL: "C",
			LC_CTYPE: "C",
			TEXINPUTS: "synthetic:",
			TEXMFVAR: "synthetic-var",
			TEXMFHOME: "synthetic-home",
			BIBINPUTS: "build/r-1:.",
			SOURCE_DATE_EPOCH: "1700000000",
			TMPDIR: allowedTmp,
			HOME: fx.outside,
			OPENAI_API_KEY: "should-not-leak",
			PI_CODING_AGENT_DIR: "/should/not/leak",
			SSH_AUTH_SOCK: "/secret/sock",
			NODE_OPTIONS: "--require /evil",
			CURLE_COOKIE: "cookie-secret",
			USER: "real-user",
		},
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	const decoded = JSON.parse(result.data.stdout) as { isDir: boolean; env: Record<string, string> };
	assert.equal(decoded.isDir, true);
	const env = decoded.env;
	assert.equal(env.PATH, "/usr/bin:/bin");
	assert.equal(env.HOME, fx.allowed);
	assert.equal(env.TMPDIR, allowedTmp);
	assert.equal(env.LC_ALL, "C");
	assert.equal(env.LANG, "C");
	assert.equal(env.TEXINPUTS, "synthetic:");
	assert.equal(env.TEXMFVAR, "synthetic-var");
	assert.equal(env.TEXMFHOME, "synthetic-home");
	assert.equal(env.BIBINPUTS, "build/r-1:.");
	assert.equal(env.SOURCE_DATE_EPOCH, "1700000000");
	for (const forbidden of [
		"OPENAI_API_KEY",
		"PI_CODING_AGENT_DIR",
		"PI_STAGE3_SECRET",
		"SSH_AUTH_SOCK",
		"NODE_OPTIONS",
		"CURLE_COOKIE",
		"USER",
		"LOGNAME",
	]) {
		assert.equal(Object.hasOwn(env, forbidden), false, forbidden);
	}

	const homeInside = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", "import os; print(os.environ['HOME'])"],
		env: { HOME: allowedHome },
	});
	assert.equal(homeInside.ok, true, JSON.stringify(homeInside));
	if (homeInside.ok) assert.equal(homeInside.data.stdout.trim(), allowedHome);

	const defaults = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", script],
		maxOutputBytes: 8192,
	});
	assert.equal(defaults.ok, true, JSON.stringify(defaults));
	if (defaults.ok) {
		const isolated = JSON.parse(defaults.data.stdout) as { isDir: boolean; env: Record<string, string> };
		const nodeDir = dirname(process.execPath);
		const expectedPath = nodeDir === "/usr/bin" || nodeDir === "/bin" ? "/usr/bin:/bin" : `${nodeDir}:/usr/bin:/bin`;
		assert.equal(isolated.env.PATH, expectedPath);
		assert.equal(isolated.env.HOME, fx.allowed);
		assert.equal(isolated.env.LC_ALL, "C");
		assert.equal(isolated.isDir, true);
		assert.equal(isolated.env.PI_STAGE3_SECRET, undefined);
		assert.equal(isolated.env.OPENAI_API_KEY, undefined);
	}
});

test("local process port rejects non-bare binaries, shells, disallowed tools and malformed inputs", async (t) => {
	const fx = fixture(t);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const base = { ...baseInvocation(fx.allowed) };
	const marker = join(fx.allowed, "marker.txt");

	for (const binary of [
		"/usr/bin/python3",
		"./python3",
		"../python3",
		"python3 -c",
		"python3;id",
		"python3|id",
		"python3$(id)",
		"",
		"python3\u0000",
		"python3\n",
		"sh",
		"bash",
		"zsh",
		"cmd",
		"powershell",
		"curl",
		"rm",
	]) {
		const result = await rawRun(port, { ...base, binary });
		assert.equal(result.ok, false, binary);
		if (!result.ok) {
			assert.equal(result.outcome, "not_committed", binary);
			assert.ok(["INVALID_INPUT", "PATH_DENIED"].includes(result.error.code), `${binary}:${result.error.code}`);
		}
	}
	const shell = await rawRun(port, {
		...base,
		binary: "bash",
		argv: ["-c", `printf x > ${marker}`],
	});
	assert.equal(shell.ok, false);
	assert.equal(existsSync(marker), false);

	for (const argv of [
		"not-an-array",
		[1],
		["a\u0000b"],
		["a\nb"],
		Array.from({ length: 129 }, () => "x"),
		["x".repeat(9000)],
	]) {
		const result = await rawRun(port, { ...base, argv });
		assert.equal(result.ok, false);
		if (!result.ok) assert.equal(result.error.code, "INVALID_INPUT");
	}
	for (const env of [
		null,
		[],
		{ PATH: "relative/path" },
		{ PATH: "/usr/bin:/bin\u0000" },
		{ LANG: 1 },
		{ LANG: "C\n" },
	]) {
		const result = await rawRun(port, { ...base, env });
		assert.equal(result.ok, false);
	}
	for (const patch of [
		{ timeoutMs: "10" },
		{ timeoutMs: Number.NaN },
		{ maxOutputBytes: Number.POSITIVE_INFINITY },
		{ stdin: 42 },
		{ stdin: "x".repeat(1_048_577) },
	]) {
		const result = await rawRun(port, { ...base, ...patch });
		assert.equal(result.ok, false);
		if (!result.ok) assert.equal(result.error.code, "INVALID_INPUT");
	}

	assert.throws(() => createLocalWorkflowProcessPort({ allowedRoots: [] }), /allowed root/i);
	assert.throws(() => createLocalWorkflowProcessPort({ allowedRoots: ["relative-root"] }), /absolute path/i);
	assert.throws(
		() => createLocalWorkflowProcessPort({ allowedRoots: [join(fx.root, "missing")] }),
		/existing directory/i,
	);
	assert.throws(
		() => createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed], allowedBinaries: ["bash"] }),
		/not allowed/i,
	);

	const extra = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed], allowedBinaries: ["printf"] });
	const configured = await extra.run({
		...baseInvocation(fx.allowed),
		binary: "printf",
		argv: ["%s", "configured-ok"],
	});
	assert.equal(configured.ok, true, JSON.stringify(configured));
	if (configured.ok) {
		assert.equal(configured.data.code, 0);
		assert.equal(configured.data.stdout, "configured-ok");
	}
});

test("local process port confines cwd to allowed roots and rejects symlink escapes", async (t) => {
	const fx = fixture(t);
	const nested = join(fx.allowed, "nested");
	mkdirSync(nested);
	const file = join(fx.allowed, "file.txt");
	writeFileSync(file, "synthetic");
	const escapeLink = join(fx.allowed, "escape");
	symlinkSync(fx.outside, escapeLink, "dir");
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const base = baseInvocation(fx.allowed);

	for (const cwd of [
		fx.outside,
		join(fx.outside, "missing"),
		join(fx.root, "missing"),
		file,
		"relative",
		escapeLink,
	]) {
		const result = await port.run({ ...base, cwd });
		assert.equal(result.ok, false, cwd);
		if (!result.ok) assert.equal(result.error.code, "PATH_DENIED", cwd);
	}

	const inside = await port.run({ ...base, cwd: nested, argv: ["-c", "print('nested-ok')"] });
	assert.equal(inside.ok, true, JSON.stringify(inside));
	if (inside.ok) assert.equal(inside.data.stdout, "nested-ok\n");
});

test("local process port kills commands on timeout and returns the closed failure shape", async (t) => {
	const fx = fixture(t);
	const marker = join(fx.allowed, "late-marker.txt");
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const started = Date.now();
	const result = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", "import pathlib, sys, time; time.sleep(3); pathlib.Path(sys.argv[1]).write_text('late')", marker],
		timeoutMs: 150,
		maxOutputBytes: 4096,
	});
	const elapsed = Date.now() - started;
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.outcome, "unknown");
		assert.equal(result.error.code, "IO_FAILED");
		assert.match(result.error.message, /timed out/i);
		const details = result.error.details as { reason?: string; timeoutMs?: number } | undefined;
		assert.equal(details?.reason, "process_timeout");
		assert.equal(details?.timeoutMs, 150);
	}
	assert.ok(elapsed < 2500, `timeout kill took ${elapsed}ms`);
	assert.equal(existsSync(marker), false);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(existsSync(marker), false);
});

test("local process port truncates output, kills noisy children and clamps maxOutputBytes to 1 MiB", async (t) => {
	const fx = fixture(t);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const small = await port.run({
		...baseInvocation(fx.allowed),
		argv: [
			"-c",
			"import sys; sys.stdout.write('A'*5000); sys.stdout.flush(); sys.stderr.write('B'*5000); sys.stderr.flush()",
		],
		maxOutputBytes: 64,
	});
	assert.equal(small.ok, true, JSON.stringify(small));
	if (small.ok) {
		assert.equal(small.data.truncated, true);
		const total = Buffer.byteLength(small.data.stdout) + Buffer.byteLength(small.data.stderr);
		assert.ok(total <= 64, `captured ${total} bytes`);
		assert.ok(small.data.stdout.length > 0);
		assert.ok(small.data.signal !== null || small.data.code !== 0);
	}

	const clamped = await port.run({
		...baseInvocation(fx.allowed),
		argv: ["-c", "import sys; sys.stdout.write('x'*2000000); sys.stdout.flush()"],
		timeoutMs: 5000,
		maxOutputBytes: 100_000_000,
	});
	assert.equal(clamped.ok, true, JSON.stringify(clamped));
	if (clamped.ok) {
		assert.equal(clamped.data.truncated, true);
		const total = Buffer.byteLength(clamped.data.stdout) + Buffer.byteLength(clamped.data.stderr);
		assert.ok(total <= 1_048_576, `clamped output captured ${total} bytes`);
	}
});

test("local process port returns closed failure shapes for rejected invocations and spawn errors", async (t) => {
	const fx = fixture(t);
	const port = createLocalWorkflowProcessPort({ allowedRoots: [fx.allowed] });
	const rejected = await rawRun(port, { ...baseInvocation(fx.allowed), binary: "./python3" });
	assert.deepEqual(Object.keys(rejected).sort(), ["error", "ok", "outcome"]);
	assert.equal(rejected.ok, false);
	if (!rejected.ok) {
		assert.equal(rejected.outcome, "not_committed");
		assert.equal(typeof rejected.error.code, "string");
		assert.equal(typeof rejected.error.message, "string");
	}

	const missing = createLocalWorkflowProcessPort({
		allowedRoots: [fx.allowed],
		allowedBinaries: ["physgo-missing-tool-xyz"],
	});
	const spawnError = await missing.run({
		...baseInvocation(fx.allowed),
		binary: "physgo-missing-tool-xyz",
		argv: [],
	});
	assert.equal(spawnError.ok, false);
	if (!spawnError.ok) {
		assert.equal(spawnError.outcome, "not_committed");
		assert.equal(spawnError.error.code, "IO_FAILED");
		const details = spawnError.error.details as { reason?: string } | undefined;
		assert.equal(details?.reason, "spawn_failed");
	}

	const disabled: HostProcessPort = {
		kind: "process",
		disabled: true,
		async run() {
			return {
				ok: false as const,
				outcome: "not_committed" as const,
				error: { code: "DISABLED" as const, message: "explicit disabled port" },
			};
		},
	};
	assert.equal(disabled.kind, "process");
	assert.equal(disabled.disabled, true);
	const disabledResult = await disabled.run(baseInvocation(fx.allowed));
	assert.equal(disabledResult.ok, false);
	if (!disabledResult.ok) assert.equal(disabledResult.error.code, "DISABLED");
});

test("CLI host injects the local process port only in local mode and explicit ports win", async (t) => {
	async function openHost(mode: "local" | "read", extra: Partial<RuntimeHostOptions> = {}): Promise<RuntimeHost> {
		const root = mkdtempSync(join(tmpdir(), "stage3-process-host-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
		const project = join(cwd, "project");
		for (const dir of [project, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
		seedProject(project);
		writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
		const host = await createRuntimeHost({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin:/bin" },
			workflow: mode,
			session: { tools: ["workflow_read"] },
			includeSubagents: false,
			includeWebResearch: false,
			includeGoal: false,
			probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
			...extra,
		});
		t.after(() => host.dispose());
		return host;
	}
	async function seenProcessPort(host: RuntimeHost) {
		const response = await host.runtime.executeTool("workflow_read", {
			op: "inspect",
			payload: { target: "connectors" },
		});
		assert.notEqual(response.isError, true, JSON.stringify(response).slice(0, 600));
		const details = response.details as {
			ok?: boolean;
			result?: { ports?: { process?: boolean; processDisabled?: boolean } };
		};
		assert.equal(details.ok, true, JSON.stringify(response).slice(0, 600));
		const ports = details.result?.ports;
		assert.ok(ports, JSON.stringify(response).slice(0, 600));
		return ports;
	}

	const localDefault = await seenProcessPort(await openHost("local"));
	assert.equal(localDefault.process, true);
	assert.equal(localDefault.processDisabled, false);

	const explicitPort: HostProcessPort = {
		kind: "process",
		disabled: true,
		async run() {
			return {
				ok: false as const,
				outcome: "not_committed" as const,
				error: { code: "DISABLED" as const, message: "explicit disabled port" },
			};
		},
	};
	const explicit: HostConnectorPorts = { process: explicitPort };
	const localExplicit = await seenProcessPort(await openHost("local", { workflowConnectorPorts: explicit }));
	assert.equal(localExplicit.process, true);
	assert.equal(localExplicit.processDisabled, true);

	const readDefault = await seenProcessPort(await openHost("read"));
	assert.equal(readDefault.process, false);
	assert.equal(readDefault.processDisabled, false);

	const readExplicit = await seenProcessPort(await openHost("read", { workflowConnectorPorts: explicit }));
	assert.equal(readExplicit.process, true);
	assert.equal(readExplicit.processDisabled, true);
});
