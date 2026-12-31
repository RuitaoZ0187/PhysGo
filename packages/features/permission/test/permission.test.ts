import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
	appendAudit,
	buildApprovalMessage,
	buildBwrapArgs,
	buildSecretManifest,
	buildWritableRoots,
	canonicalize,
	checkTempRootSecretRisk,
	classifyTool,
	createPermissionService,
	decideBash,
	decideRead,
	decideScan,
	decideWrite,
	denyPowershell,
	displayPath,
	isWithin,
	loadConfig,
	matchSecret,
	normalizeToolPath,
	prepareApprovedTargets,
	probeBwrap,
	runBashSandboxed,
	SandboxLayoutError,
	SandboxUnavailableError,
	validateTmpDir,
	validateWorkspace,
} from "../src/index.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../../.tmp/permission-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture(prefix = "permission-") {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(join(TEST_ROOT, prefix));
	const dirs = {
		base,
		home: join(base, "home"),
		agent: join(base, "agent"),
		tmp: join(base, "tmp"),
		workspace: join(base, "workspace"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	return dirs;
}

function policyContext(fx: ReturnType<typeof fixture>) {
	const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
	return {
		workspace: canonicalize(fx.workspace),
		cwd: fx.workspace,
		writableRoots: [canonicalize(fx.workspace), canonicalize(fx.tmp), "/tmp"],
		homeDir: fx.home,
		agentDir: fx.agent,
		secrets,
		sandbox: { ok: true, message: "ok" },
	};
}

test("permission source stays free of Pi/runtime imports and hardcoded workspace paths", () => {
	for (const file of [
		"index.ts",
		"paths.ts",
		"secrets.ts",
		"bash-parse.ts",
		"config.ts",
		"policy.ts",
		"sandbox.ts",
		"approval.ts",
		"audit.ts",
		"service.ts",
		"managed-tools.ts",
		"trusted-tools.ts",
	]) {
		const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
		assert.equal(/@earendil-works|@physgo\/runtime|@physgo\/todo/.test(source), false, file);
		assert.equal(/\/home\/[A-Za-z0-9_.-]+/.test(source), false, file);
	}
	const service = readFileSync(new URL("../src/service.ts", import.meta.url), "utf8");
	assert.equal(service.includes('from "@physgo/contracts"'), true);
});

test("paths/config/secrets: normalization, containment, workspace/tmpdir validation and writable roots", () => {
	const fx = fixture("permission-paths-");
	try {
		assert.equal(normalizeToolPath("@a\u00A0b.txt", fx.home), "a b.txt");
		assert.equal(normalizeToolPath("~/x", fx.home), join(fx.home, "x"));
		assert.equal(isWithin("/a/b", "/a/b"), true);
		assert.equal(isWithin("/a/b", "/a/b/c"), true);
		assert.equal(isWithin("/a/b", "/a/bc"), false);
		assert.equal(isWithin("/a/b", "/a/b/..foo"), true);
		assert.equal(displayPath(join(fx.home, "a"), fx.home), "~" + "/a");

		const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
		const ws = validateWorkspace(fx.workspace, fx.home, fx.agent, secrets);
		assert.equal(ws.ok, true);
		assert.equal(ws.workspace, canonicalize(fx.workspace));
		assert.equal(validateWorkspace("/", fx.home, fx.agent, secrets).ok, false);
		assert.equal(validateWorkspace(fx.home, fx.home, fx.agent, secrets).ok, false);
		assert.equal(validateWorkspace(fx.agent, fx.home, fx.agent, secrets).ok, false);
		assert.equal(validateWorkspace("/etc", fx.home, fx.agent, secrets).ok, false);

		// Symlinked workspace canonicalizes to its target and stays valid.
		const wsLink = join(fx.base, "ws-link");
		symlinkSync(fx.workspace, wsLink);
		const linked = validateWorkspace(wsLink, fx.home, fx.agent, secrets);
		assert.equal(linked.ok, true);
		assert.equal(linked.workspace, canonicalize(fx.workspace));

		const roots = buildWritableRoots(fx.workspace, [fx.workspace], { tmpDir: fx.tmp, envTmpdir: fx.tmp });
		assert.equal(roots.ok, true);
		assert.ok(roots.roots?.includes(canonicalize(fx.workspace)));
		assert.equal(roots.roots?.filter((root) => root === canonicalize(fx.tmp)).length, 1);

		const tmpOpts = { homeDir: fx.home, agentDir: fx.agent, secrets };
		for (const bad of ["/", "/etc", "/usr", "/bin", "/proc", "/sys", "/var/log"]) {
			assert.equal(validateTmpDir(bad, tmpOpts).ok, false, bad);
		}
		for (const good of ["/tmp", fx.tmp]) {
			assert.equal(validateTmpDir(good, tmpOpts).ok, true, good);
		}

		assert.equal(matchSecret(join(fx.home, ".ssh", "config"), secrets) !== null, true);
		assert.equal(matchSecret(join(fx.agent, "auth.json"), secrets) !== null, true);
		assert.equal(matchSecret(join(fx.workspace, "ordinary.txt"), secrets), null);
		const secretDir = join(fx.home, ".ssh");
		mkdirSync(secretDir, { recursive: true });
		writeFileSync(join(secretDir, "config"), "secret");
		const link = join(fx.workspace, "link-secret");
		symlinkSync(join(secretDir, "config"), link);
		assert.equal(matchSecret(link, secrets) !== null, true);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("config: missing file defaults, unknown/invalid keys fail closed, additional roots validated", () => {
	const fx = fixture("permission-config-");
	try {
		const missing = loadConfig(fx.agent, { homeDir: fx.home });
		assert.deepEqual(missing.config, { schemaVersion: 1, additionalWritableRoots: [], approvalTimeoutMs: 120_000 });

		assert.ok(loadConfig("", { homeDir: fx.home }).error?.includes("absolute"));
		assert.ok(loadConfig("relative/agent", { homeDir: fx.home }).error?.includes("absolute"));

		writeFileSync(join(fx.agent, "permission.json"), JSON.stringify({ schemaVersion: 1, extra: true }));
		assert.ok(loadConfig(fx.agent, { homeDir: fx.home }).error?.includes("unknown config key"));

		writeFileSync(join(fx.agent, "permission.json"), JSON.stringify({ schemaVersion: 2 }));
		assert.ok(loadConfig(fx.agent, { homeDir: fx.home }).error?.includes("schemaVersion"));

		writeFileSync(join(fx.agent, "permission.json"), JSON.stringify({ schemaVersion: 1, approvalTimeoutMs: 5 }));
		assert.equal(loadConfig(fx.agent, { homeDir: fx.home }).config?.approvalTimeoutMs, 1_000);

		const extraRoot = join(fx.base, "extra-root");
		mkdirSync(extraRoot);
		writeFileSync(
			join(fx.agent, "permission.json"),
			JSON.stringify({ schemaVersion: 1, additionalWritableRoots: [extraRoot] }),
		);
		assert.deepEqual(loadConfig(fx.agent, { homeDir: fx.home }).config?.additionalWritableRoots, [
			canonicalize(extraRoot),
		]);

		for (const bad of ["relative/path", fx.home, fx.agent, "/etc", join(fx.home, ".ssh")]) {
			writeFileSync(
				join(fx.agent, "permission.json"),
				JSON.stringify({ schemaVersion: 1, additionalWritableRoots: [bad] }),
			);
			assert.ok(loadConfig(fx.agent, { homeDir: fx.home }).error, bad);
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("policy: read/scan/write/bash fail closed for secrets, pseudo paths and invalid contexts", () => {
	const fx = fixture("permission-policy-");
	try {
		const ctx = policyContext(fx);
		mkdirSync(join(fx.home, ".ssh"), { recursive: true });

		assert.equal(decideRead("read", join(fx.home, ".ssh", "id_rsa"), ctx).action, "deny");
		assert.equal(decideRead("read", "/proc/self/environ", ctx).action, "deny");
		assert.equal(decideRead("read", join(fx.workspace, "a.txt"), ctx).action, "allow");
		// Reads intentionally ignore workspace/config/TMPDIR validity; secret/pseudo guards still apply.
		assert.equal(decideRead("read", join(fx.workspace, "a.txt"), { ...ctx, configError: "bad" }).action, "allow");

		assert.equal(decideScan("grep", fx.home, ctx).action, "deny");
		assert.equal(decideScan("grep", join(fx.home, ".ssh"), ctx).action, "deny");
		assert.equal(decideScan("ls", fx.workspace, ctx).action, "allow");

		assert.equal(decideWrite("write", { path: join(fx.workspace, "a.txt"), content: "x" }, ctx).action, "allow");
		const outside = decideWrite("write", { path: join(fx.workspace, "..", "outside.txt"), content: "x" }, ctx);
		assert.equal(outside.action, "ask");
		if (outside.action === "ask") {
			assert.ok(outside.request.targets.some((target) => target.kind === "new-file"));
		}
		assert.equal(
			decideWrite("write", { path: join(fx.home, ".ssh", "authorized_keys"), content: "x" }, ctx).action,
			"deny",
		);
		assert.equal(
			decideWrite("write", { path: join(fx.workspace, "a.txt"), content: "x" }, { ...ctx, configError: "bad" })
				.action,
			"deny",
		);
		assert.equal(decideWrite("edit", { path: join(fx.workspace, "missing.txt") }, ctx).action, "allow");

		assert.equal(decideBash("echo hi > out.txt", ctx).action, "allow");
		const bashOutside = decideBash(`echo hi > ${join(fx.base, "outside.txt")}`, ctx);
		assert.equal(bashOutside.action, "ask");
		assert.equal(decideBash(`echo hi > ${join(fx.home, ".ssh", "config")}`, ctx).action, "deny");
		const bashNoSandbox = decideBash("echo hi", { ...ctx, sandbox: { ok: false, message: "missing" } });
		assert.equal(bashNoSandbox.action, "deny");
		assert.match(bashNoSandbox.reason, /SANDBOX_UNAVAILABLE/);
		const bashMissingSandbox = decideBash("echo hi", { ...ctx, sandbox: undefined });
		assert.equal(bashMissingSandbox.action, "deny");
		assert.equal(decideBash(123 as unknown as string, ctx).action, "deny");
		const missingSandboxReason = decideBash("echo hi", { ...ctx, sandbox: { ok: false, message: "x" } });
		assert.equal(missingSandboxReason.action, "deny");
		if (missingSandboxReason.action === "deny") assert.match(missingSandboxReason.reason, /SANDBOX/);

		assert.equal(classifyTool("read"), "read");
		assert.equal(classifyTool("bash"), "bash");
		assert.equal(classifyTool("web_search"), "web_research");
		assert.equal(classifyTool("background"), "background");
		assert.equal(classifyTool("subagent"), "subagent");
		assert.equal(classifyTool("subagent2"), "unknown");
		assert.equal(classifyTool("powershell"), "powershell");
		assert.equal(denyPowershell().action, "deny");

		// Outside writes always require approval (never silently allow).
		assert.equal(decideBash(`echo hi > ${join(fx.base, "quoted.txt")}`, ctx).action, "ask");
		assert.equal(decideBash(`cat <<'EOF' > ${join(fx.base, "heredoc.txt")}\nhi\nEOF`, ctx).action, "ask");
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("approval message and audit metadata are metadata-only and bounded", () => {
	const message = buildApprovalMessage({
		tool: "write",
		targets: [{ path: "/tmp/out\u001b.txt", kind: "file" }],
	});
	assert.equal(message.includes("\u001b"), false);
	assert.match(message, /\\x1b/);
	assert.equal(message.includes("Request hash"), false);

	const batch = buildApprovalMessage({
		tool: "bash",
		targets: [
			{
				path: "/external",
				operationPath: "/external/file",
				operation: "delete",
				kind: "directory",
				display: "删除 /external/file（临时写父目录 /external）",
			},
			{ path: "/external/second", operation: "delete", kind: "file" },
			{ path: "/elsewhere/tmp", operation: "move", kind: "file" },
		],
	});
	assert.equal(batch.split("\n")[0], "工作区外 · 删除 2 项 · 移动 1 项");
	assert.match(batch, /删除 \/external\/file（临时写父目录 \/external）/);
	assert.match(batch, /移动 \/elsewhere\/tmp/);

	const audit = {
		records: [] as Array<{ type: string; data?: unknown }>,
		appendCustomEntry(type: string, data?: unknown) {
			this.records.push({ type, data });
		},
	};
	appendAudit(audit, {
		tool: "write",
		decision: "deny",
		code: "DENY",
		note: "x".repeat(2500),
		targets: [{ path: "/tmp/out.txt", kind: "file" }],
	});
	assert.equal(audit.records.length, 1);
	assert.equal(audit.records[0]?.type, "permission");
	const record = audit.records[0]?.data as { note: string; targets: Array<{ path: string }> };
	assert.equal(record.note.length <= 2000 + 20, true);
	assert.deepEqual(record.targets, [{ path: "/tmp/out.txt", kind: "file" }]);
	// Audit sink failures are swallowed.
	appendAudit(
		{
			appendCustomEntry() {
				throw new Error("boom");
			},
		},
		{ tool: "write" },
	);
});

test("Secret manifest protects web-research.json credentials from read/scan/write and bwrap", () => {
	const fx = fixture("permission-web-secret-");
	try {
		const agentConfig = join(fx.agent, "web-research.json");
		writeFileSync(agentConfig, JSON.stringify({ mode: "enabled", searchProvider: { type: "brave", apiKey: "KEY" } }));
		mkdirSync(join(fx.home, ".pi", "agent"), { recursive: true });
		const homeConfig = join(fx.home, ".pi", "agent", "web-research.json");
		writeFileSync(homeConfig, JSON.stringify({ mode: "off" }));

		const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
		assert.ok(matchSecret(agentConfig, secrets));
		assert.ok(matchSecret(homeConfig, secrets));
		const ctx = policyContext(fx);
		assert.equal(decideRead("read", agentConfig, ctx).action, "deny");
		assert.equal(decideRead("read", homeConfig, ctx).action, "deny");
		assert.equal(decideScan("grep", agentConfig, ctx).action, "deny");
		assert.equal(decideScan("grep", homeConfig, ctx).action, "deny");
		assert.equal(decideWrite("write", { path: agentConfig, content: "{}" }, ctx).action, "deny");
		assert.equal(decideWrite("write", { path: homeConfig, content: "{}" }, ctx).action, "deny");
		const built = buildBwrapArgs({
			workspace: fx.workspace,
			secrets,
			homeDir: fx.home,
			agentDir: fx.agent,
			env: { PATH: "/usr/bin", TMPDIR: fx.tmp },
			tmpdir: fx.tmp,
			command: "true",
		});
		// The whole private agent directory is masked once (covering nested credentials).
		assert.ok(built.masked.includes(canonicalize(fx.agent)));
		assert.ok(built.masked.includes(canonicalize(homeConfig)));
		assert.ok(built.argv.includes(canonicalize(fx.agent)));
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("sandbox layout validates TMPDIR and explicit temp roots", () => {
	const fx = fixture("permission-tmp-layout-");
	try {
		const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
		const base = {
			workspace: fx.workspace,
			secrets,
			homeDir: fx.home,
			agentDir: fx.agent,
			command: "true",
		};
		for (const badTmp of ["/", fx.agent, fx.home]) {
			assert.throws(
				() => buildBwrapArgs({ ...base, tmpdir: badTmp, env: { PATH: "/usr/bin", TMPDIR: badTmp } }),
				SandboxLayoutError,
				badTmp,
			);
		}
		assert.throws(() => buildBwrapArgs({ ...base, tmpdir: fx.tmp, tempRoots: ["/"] }), SandboxLayoutError);
		assert.throws(() => buildBwrapArgs({ ...base, tmpdir: fx.tmp, tempRoots: [fx.agent] }), SandboxLayoutError);
		assert.throws(() => buildBwrapArgs({ ...base, env: { PATH: "/usr/bin", TMPDIR: "/" } }), SandboxLayoutError);
		const ok = buildBwrapArgs({ ...base, tmpdir: fx.tmp, tempRoots: [fx.tmp] });
		// Host temp directories are sandbox-private now; only the workspace stays bound writable.
		assert.ok(ok.bound.includes(canonicalize(fx.workspace)));
		assert.equal(ok.bound.includes(canonicalize(fx.tmp)), false);
		assert.ok(ok.argv.includes("/dev/physgo-tmp"));
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("sandbox argv binds roots read-write, masks secrets last and executes isolated bash", async (t) => {
	const fx = fixture("permission-sandbox-");
	try {
		const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
		mkdirSync(join(fx.home, ".ssh"), { recursive: true });
		writeFileSync(join(fx.home, ".ssh", "config"), "secret");
		const built = buildBwrapArgs({
			workspace: fx.workspace,
			secrets,
			homeDir: fx.home,
			agentDir: fx.agent,
			env: { PATH: "/usr/bin", TMPDIR: fx.tmp },
			tmpdir: fx.tmp,
			command: "echo hi",
		});
		assert.equal(built.argv[0], "/usr/bin/bwrap");
		assert.ok(built.argv.includes("--ro-bind"));
		assert.ok(built.argv.includes(fx.workspace));
		assert.ok(built.argv.includes("--clearenv"));
		assert.ok(built.argv.includes("--setenv"));
		assert.equal(built.argv.includes("--unshare-net"), false);
		const sep = built.argv.indexOf("--");
		assert.equal(built.argv[sep + 1], "/bin/bash");
		// Secret masks are appended after all rw binds.
		const lastBind = built.argv.lastIndexOf("--bind");
		const firstMask = Math.max(built.argv.lastIndexOf("--tmpfs"), built.argv.indexOf("/dev/null"));
		assert.equal(firstMask > lastBind, true);
		const pathIdx = built.argv.indexOf("PATH");
		const pathValue = built.argv[pathIdx + 1] ?? "";
		assert.equal(pathValue.includes(fx.home), false);

		const risk = checkTempRootSecretRisk(secrets, [fx.home]);
		assert.equal(risk.risky, true);

		assert.equal(probeBwrap({ bwrapPath: "/nonexistent/bwrap" }).ok, false);
		await assert.rejects(
			runBashSandboxed("echo hi", fx.workspace, {
				workspace: fx.workspace,
				secrets,
				homeDir: fx.home,
				agentDir: fx.agent,
				tmpdir: fx.tmp,
				bwrapPath: "/nonexistent/bwrap",
			}),
			SandboxUnavailableError,
		);

		// Real bwrap execution; mark skipped explicitly if the host cannot run bwrap.
		if (!probeBwrap().ok) {
			t.skip("bwrap unavailable in test environment (probe failed)");
			return;
		}
		const options = {
			workspace: fx.workspace,
			secrets,
			homeDir: fx.home,
			agentDir: fx.agent,
			tmpdir: fx.tmp,
			env: { PATH: "/usr/bin:/bin", TMPDIR: fx.tmp },
		};
		const insideResult = await runBashSandboxed("echo inside > inside.txt", fx.workspace, options);
		assert.equal(insideResult.exitCode, 0);
		assert.equal(readFileSync(join(fx.workspace, "inside.txt"), "utf8").trim(), "inside");
		const outsidePath = join(fx.base, "outside-write.txt");
		writeFileSync(outsidePath, "original");
		const outsideResult = await runBashSandboxed(`echo escaped > ${outsidePath}`, fx.workspace, options);
		assert.notEqual(outsideResult.exitCode, 0);
		assert.equal(readFileSync(outsidePath, "utf8"), "original");
		let secretOutput = "";
		await runBashSandboxed(`cat ${join(fx.home, ".ssh", "config")}`, fx.workspace, {
			...options,
			onData: (chunk) => {
				secretOutput += chunk.toString("utf8");
			},
		});
		assert.equal(secretOutput.includes("secret"), false);
		writeFileSync(join(fx.agent, "web-research.json"), JSON.stringify({ apiKey: "WEB_SECRET_SENTINEL" }));
		let webSecretOutput = "";
		const webSecretResult = await runBashSandboxed(`cat ${join(fx.agent, "web-research.json")}`, fx.workspace, {
			...options,
			onData: (chunk) => {
				webSecretOutput += chunk.toString("utf8");
			},
		});
		assert.notEqual(webSecretResult.exitCode, 0);
		assert.equal(webSecretOutput.includes("WEB_SECRET_SENTINEL"), false);
		await assert.rejects(runBashSandboxed("sleep 2", fx.workspace, { ...options, timeoutMs: 50 }), /timeout/);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("compound inspections and workspace writes preserve long shared paths beyond one find buffer", async (t) => {
	if (!probeBwrap().ok) return t.skip("bwrap unavailable");
	const fx = fixture("shared-paths-");
	const options = {
		workspace: fx.workspace,
		secrets: buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent }),
		homeDir: fx.home,
		agentDir: fx.agent,
		tmpdir: fx.tmp,
		env: { PATH: "/usr/bin:/bin", TMPDIR: fx.tmp },
		additionalRoots: [join(fx.workspace, "nested")],
	};
	mkdirSync(options.additionalRoots[0]);
	const original = join(fx.base, "external");
	writeFileSync(original, "intact");
	const nested = join(fx.workspace, "nested", ...Array(8).fill("长".repeat(70)));
	mkdirSync(nested, { recursive: true });
	const prefix = join(nested, "record-");
	for (let i = 0; i < 160; i++) linkSync(original, prefix + i);
	const run = (cmd: string) => runBashSandboxed(cmd, fx.workspace, options);
	assert.equal((await run("pwd && cat " + prefix + "1 | wc -c")).exitCode, 0);
	assert.equal((await run("printf ok > result && cat result")).exitCode, 0);
	assert.equal(readFileSync(join(fx.workspace, "result"), "utf8"), "ok");
	assert.notEqual((await run("echo refused > " + prefix + "159")).exitCode, 0);
	for (let i = 160; i < 320; i++) linkSync(original, prefix + i);
	await assert.rejects(run("echo refused > rejected"), /Shared-file mount arguments/);
	assert.equal(existsSync(join(fx.workspace, "rejected")), false);
	assert.equal((await run("pwd && cat " + prefix + "319 | wc -c")).exitCode, 0);
	assert.equal((await run("find . -type f -name '*.txt' | wc -l")).exitCode, 0);
	assert.equal((await run("grep -n 'a b' result | head -n 3")).exitCode, 0);
	await assert.rejects(run("find . -type f -delete"), /Shared-file mount arguments/);
	assert.ok(existsSync(join(fx.workspace, "result")));
	assert.equal(readFileSync(original, "utf8"), "intact");
});

test("prepareApprovedTargets rechecks identity, rejects symlinks/hardlinks and creates new-file placeholders", () => {
	const fx = fixture("permission-targets-");
	try {
		const secrets = buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent });
		const outsideDir = join(fx.base, "outside");
		mkdirSync(outsideDir);
		const filePath = join(outsideDir, "file.txt");
		writeFileSync(filePath, "data");
		const opts = {
			workspace: fx.workspace,
			writableRoots: [canonicalize(fx.workspace)] as string[],
			homeDir: fx.home,
			agentDir: fx.agent,
			secrets,
		};
		const prepared = prepareApprovedTargets([{ path: filePath, kind: "file" }], opts);
		assert.equal(prepared.length, 1);
		assert.equal(prepared[0]?.path, canonicalize(filePath));

		const hardlink = join(outsideDir, "hardlink.txt");
		linkSync(filePath, hardlink);
		assert.throws(() => prepareApprovedTargets([{ path: filePath, kind: "file" }], opts), /multiple hard links/);

		const symlinkDir = join(fx.base, "symlink-dir");
		symlinkSync(outsideDir, symlinkDir);
		assert.throws(
			() => prepareApprovedTargets([{ path: join(symlinkDir, "file.txt"), kind: "file" }], opts),
			/approved target changed|not a regular file/,
		);

		const newFile = join(outsideDir, "new.txt");
		const created = prepareApprovedTargets([{ path: newFile, kind: "new-file" }], opts);
		assert.equal(created[0]?.createdPlaceholder, true);
		assert.equal(existsSync(newFile), true);
		assert.throws(
			() => prepareApprovedTargets([{ path: newFile, kind: "new-file" }], opts),
			/outside|changed|already exists|multiple/,
		);
		const newDir = join(outsideDir, "new-dir");
		assert.throws(
			() => prepareApprovedTargets([{ path: newDir, kind: "new-dir" }], opts),
			/unsupported approved target kind/,
		);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("permission service fails closed, allows trusted pass-through under errors and rejects invalid options", async () => {
	const fx = fixture("permission-service-");
	try {
		const service = createPermissionService({
			workspaceCwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			probeSandbox: () => ({ ok: true, message: "ok" }),
		});
		assert.equal(service.snapshot.initialized, true);
		assert.equal(service.snapshot.workspace, canonicalize(fx.workspace));

		const read = await service.permissions.decide({
			toolCallId: "c1",
			toolName: "read",
			input: { path: join(fx.workspace, "a.txt") },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(read.action, "allow");
		const trusted = await service.permissions.decide({
			toolCallId: "c2",
			toolName: "todo_write",
			input: { todos: [] },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(trusted.action, "allow");
		assert.equal((trusted as { code?: string }).code, "TRUSTED_PASS_THROUGH");
		const trustedSandbox = await service.sandbox.prepare({
			toolCallId: "c2",
			toolName: "todo_write",
			input: { todos: [] },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(trustedSandbox.action, "allow");
		if (trustedSandbox.action === "allow") {
			assert.equal(trustedSandbox.context.mode, "none");
			assert.deepEqual(trustedSandbox.context.writableRoots, []);
		}

		// Malformed/non-object inputs fail closed instead of being coerced.
		for (const bad of [
			{ toolName: "read", input: { path: 42 } },
			{ toolName: "grep", input: { path: 10 } },
			{ toolName: "ls", input: null },
			{ toolName: "write", input: "file.txt" },
			{ toolName: "write", input: { path: 42, content: "x" } },
			{ toolName: "edit", input: { path: 42 } },
			{ toolName: "bash", input: null },
			{ toolName: "read", input: null },
		]) {
			const decision = await service.permissions.decide({
				toolCallId: "bad-input",
				toolName: bad.toolName,
				input: bad.input,
				sessionId: "s1",
				cwd: fx.workspace,
			});
			assert.equal(decision.action, "deny", `${bad.toolName} malformed input`);
			if (decision.action === "deny") assert.match(decision.reason, /INVALID_INPUT/);
		}

		const outside = await service.permissions.decide({
			toolCallId: "c3",
			toolName: "write",
			input: { path: join(fx.base, "outside.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(outside.action, "ask");
		if (outside.action === "ask") {
			assert.ok(outside.approval?.body && outside.approval.requestId === "c3:approval");
		}

		const sandbox = await service.sandbox.prepare({
			toolCallId: "c1",
			toolName: "read",
			input: {},
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(sandbox.action, "allow");
		if (sandbox.action === "allow") {
			assert.equal(sandbox.context.mode, "none");
			assert.deepEqual(sandbox.context.writableRoots, []);
		}

		// Non-string bash input is rejected (not coerced to an empty allowed command).
		const badBash = await service.permissions.decide({
			toolCallId: "b0",
			toolName: "bash",
			input: { command: 123 },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(badBash.action, "deny");

		// Config error: non-trusted tools fail closed; trusted tools still pass both ports.
		writeFileSync(join(fx.agent, "permission.json"), JSON.stringify({ schemaVersion: 1, extra: true }));
		service.refresh();
		const configRead = await service.permissions.decide({
			toolCallId: "c4",
			toolName: "read",
			input: { path: join(fx.workspace, "a.txt") },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(configRead.action, "allow"); // read is independent of config (secret guards still apply)
		const configScan = await service.permissions.decide({
			toolCallId: "c4s",
			toolName: "grep",
			input: { path: fx.workspace },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(configScan.action, "allow");
		const configWrite = await service.permissions.decide({
			toolCallId: "c5",
			toolName: "write",
			input: { path: join(fx.workspace, "a.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(configWrite.action, "deny");
		for (const toolName of ["read", "grep"] as const) {
			const configSandbox = await service.sandbox.prepare({
				toolCallId: `c4-${toolName}`,
				toolName,
				input: {},
				sessionId: "s1",
				cwd: fx.workspace,
			});
			// Old oracle read/scan stay available under context errors; runtime gets a no-write context.
			assert.equal(configSandbox.action, "allow", toolName);
			if (configSandbox.action === "allow") assert.equal(configSandbox.context.mode, "none");
		}
		const configWriteSandbox = await service.sandbox.prepare({
			toolCallId: "c5b",
			toolName: "write",
			input: { path: join(fx.workspace, "a.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(configWriteSandbox.action, "deny");
		assert.match(configWriteSandbox.reason ?? "", /CONFIG_ERROR/);
		const configTrustedSandbox = await service.sandbox.prepare({
			toolCallId: "c6",
			toolName: "goal",
			input: {},
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(configTrustedSandbox.action, "allow");
		if (configTrustedSandbox.action === "allow") {
			assert.equal(configTrustedSandbox.context.mode, "none");
			assert.deepEqual(configTrustedSandbox.context.writableRoots, []);
		}

		// Invalid workspace still lets trusted/read-only tools pass; write denies with WORKSPACE_ERROR.
		writeFileSync(join(fx.agent, "permission.json"), JSON.stringify({ schemaVersion: 1 }));
		const badWorkspaceService = createPermissionService({
			workspaceCwd: fx.home,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			probeSandbox: () => ({ ok: true, message: "ok" }),
		});
		const badWrite = await badWorkspaceService.permissions.decide({
			toolCallId: "w1",
			toolName: "write",
			input: { path: join(fx.home, "x.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.home,
		});
		assert.equal(badWrite.action, "deny");
		const badSandbox = await badWorkspaceService.sandbox.prepare({
			toolCallId: "w2",
			toolName: "read",
			input: {},
			sessionId: "s1",
			cwd: fx.home,
		});
		assert.equal(badSandbox.action, "allow");
		if (badSandbox.action === "allow") assert.equal(badSandbox.context.mode, "none");
		const badWriteSandbox = await badWorkspaceService.sandbox.prepare({
			toolCallId: "w2b",
			toolName: "write",
			input: { path: join(fx.home, "x.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.home,
		});
		assert.equal(badWriteSandbox.action, "deny");
		assert.match(badWriteSandbox.reason ?? "", /WORKSPACE_ERROR/);
		const badTrusted = await badWorkspaceService.sandbox.prepare({
			toolCallId: "w3",
			toolName: "ask_user_question",
			input: {},
			sessionId: "s1",
			cwd: fx.home,
		});
		assert.equal(badTrusted.action, "allow");
		if (badTrusted.action === "allow") assert.equal(badTrusted.context.mode, "none");

		// Invalid service options fail immediately.
		assert.throws(
			() =>
				createPermissionService({
					workspaceCwd: fx.workspace,
					agentDir: "",
					homeDir: fx.home,
					env: { HOME: fx.home, TMPDIR: fx.tmp },
				}),
			/agentDir/,
		);
		assert.throws(
			() =>
				createPermissionService({
					workspaceCwd: "relative/ws",
					agentDir: fx.agent,
					homeDir: fx.home,
					env: { HOME: fx.home, TMPDIR: fx.tmp },
				}),
			/workspaceCwd/,
		);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("permission service TMPDIR error keeps read/scan/trusted available and denies write/bash", async () => {
	const fx = fixture("permission-service-tmpdir-");
	try {
		const service = createPermissionService({
			workspaceCwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: "/" },
			probeSandbox: () => ({ ok: true, message: "ok" }),
		});
		assert.ok(service.snapshot.tmpDirError);
		for (const toolName of ["read", "grep", "ls"] as const) {
			const input = toolName === "read" ? { path: join(fx.workspace, "a.txt") } : { path: fx.workspace };
			const decision = await service.permissions.decide({
				toolCallId: "r1",
				toolName,
				input,
				sessionId: "s1",
				cwd: fx.workspace,
			});
			assert.equal(decision.action, "allow", toolName);
			const sandbox = await service.sandbox.prepare({
				toolCallId: "r1",
				toolName,
				input,
				sessionId: "s1",
				cwd: fx.workspace,
			});
			assert.equal(sandbox.action, "allow", toolName);
			if (sandbox.action === "allow") assert.equal(sandbox.context.mode, "none");
		}
		const write = await service.permissions.decide({
			toolCallId: "w1",
			toolName: "write",
			input: { path: join(fx.workspace, "a.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(write.action, "deny");
		if (write.action === "deny") assert.match(write.reason, /TMPDIR_ERROR/);
		const writeSandbox = await service.sandbox.prepare({
			toolCallId: "w1",
			toolName: "write",
			input: { path: join(fx.workspace, "a.txt"), content: "x" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(writeSandbox.action, "deny");
		const bash = await service.permissions.decide({
			toolCallId: "b1",
			toolName: "bash",
			input: { command: "echo hi" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(bash.action, "deny");
		const trusted = await service.sandbox.prepare({
			toolCallId: "t1",
			toolName: "todo_write",
			input: {},
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(trusted.action, "allow");
		if (trusted.action === "allow") assert.equal(trusted.context.mode, "none");
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("permission service denies bash when sandbox probe fails and unknown tools fail closed", async () => {
	const fx = fixture("permission-service-deny-");
	try {
		const service = createPermissionService({
			workspaceCwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			probeSandbox: () => ({ ok: false, message: "no bwrap" }),
		});
		const bash = await service.permissions.decide({
			toolCallId: "b1",
			toolName: "bash",
			input: { command: "echo hi" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(bash.action, "deny");
		assert.match((bash as { reason: string }).reason, /SANDBOX_UNAVAILABLE/);
		const unknown = await service.permissions.decide({
			toolCallId: "u1",
			toolName: "not_a_tool",
			input: {},
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(unknown.action, "deny");
		assert.match((unknown as { reason: string }).reason, /UNCLASSIFIED_TOOL/);
		const sandbox = await service.sandbox.prepare({
			toolCallId: "b1",
			toolName: "bash",
			input: { command: "echo hi" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(sandbox.action, "deny");
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("workflow_read stays trusted pass-through while workflow_apply stays unclassified deny", async () => {
	const fx = fixture("permission-workflow-boundary-");
	try {
		const service = createPermissionService({
			workspaceCwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			probeSandbox: () => ({ ok: true, message: "ok" }),
		});
		const readDecision = await service.permissions.decide({
			toolCallId: "wf-read-1",
			toolName: "workflow_read",
			input: { op: "resume" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(readDecision.action, "allow");
		assert.equal((readDecision as { code?: string }).code, "TRUSTED_PASS_THROUGH");
		const readSandbox = await service.sandbox.prepare({
			toolCallId: "wf-read-1",
			toolName: "workflow_read",
			input: { op: "resume" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(readSandbox.action, "allow");
		if (readSandbox.action === "allow") {
			assert.equal(readSandbox.context.mode, "none");
			assert.deepEqual(readSandbox.context.writableRoots, []);
		}

		const applyDecision = await service.permissions.decide({
			toolCallId: "wf-apply-1",
			toolName: "workflow_apply",
			input: { op: "phase_add" },
			sessionId: "s1",
			cwd: fx.workspace,
		});
		assert.equal(applyDecision.action, "deny");
		assert.equal((applyDecision as { code?: string }).code, "UNCLASSIFIED_TOOL");
		assert.equal(classifyTool("workflow_read"), "unknown");
		assert.equal(classifyTool("workflow_apply"), "unknown");
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("environment selection drops writable, shared, aliased and private code paths and invalid scalar values", () => {
	const fx = fixture();
	const conda = join(fx.base, "conda");
	const compiler = join(fx.base, "compiler");
	const shared = join(fx.base, "shared");
	const alias = join(fx.base, "alias");
	const hidden = join(fx.base, "hidden");
	const secret = join(fx.home, ".ssh");
	const extra = join(fx.base, "extra");
	for (const dir of [join(conda, "bin"), compiler, shared, hidden, secret, extra]) mkdirSync(dir, { recursive: true });
	chmodSync(shared, 0o777);
	symlinkSync(fx.workspace, alias);
	const bad = [
		"",
		".",
		"relative",
		"/dev",
		"/sys",
		"/proc/self",
		fx.workspace,
		extra,
		hidden,
		shared,
		alias,
		secret,
		fx.agent,
		fx.tmp,
		join(fx.base, "missing"),
	].join(":");
	const { argv } = buildBwrapArgs({
		workspace: fx.workspace,
		homeDir: fx.home,
		agentDir: fx.agent,
		secrets: buildSecretManifest({ homeDir: fx.home, agentDir: fx.agent }),
		tmpdir: fx.tmp,
		command: "true",
		additionalRoots: [extra],
		hiddenRoots: [hidden],
		env: {
			PATH: bad,
			PHYSGO_SCIENCE_BIN: compiler,
			PYTHONPATH: bad,
			CONDA_PREFIX: conda,
			VIRTUAL_ENV: alias,
			MPLBACKEND: "module://custom",
			MKL_NUM_THREADS: "0",
			OMP_NUM_THREADS: "1;env",
			PYTHONNOUSERSITE: "no",
			LD_LIBRARY_PATH: compiler,
			BASH_ENV: alias,
		},
	});
	const vars = new Map<string, string>();
	argv.forEach((arg, i) => {
		if (arg === "--setenv") vars.set(argv[i + 1], argv[i + 2]);
	});
	assert.equal(vars.get("CONDA_PREFIX"), conda);
	assert.deepEqual(vars.get("PATH")?.split(":"), [
		join(conda, "bin"),
		compiler,
		"/usr/local/sbin",
		"/usr/local/bin",
		"/usr/sbin",
		"/usr/bin",
		"/sbin",
		"/bin",
	]);
	for (const key of [
		"PYTHONPATH",
		"VIRTUAL_ENV",
		"MPLBACKEND",
		"MKL_NUM_THREADS",
		"OMP_NUM_THREADS",
		"PYTHONNOUSERSITE",
		"LD_LIBRARY_PATH",
		"BASH_ENV",
	])
		assert.equal(vars.has(key), false, key);
});
