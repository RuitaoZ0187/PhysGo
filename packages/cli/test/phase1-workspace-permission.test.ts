import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import { buildContextPayload } from "@physgo/subagents";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";
import { findAssociatedProject } from "../src/project-discovery.ts";
import { openSessionManagerForAction } from "../src/session-lifecycle.ts";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { createWorkerRuntime } from "../src/subagent-worker.ts";

const TOOLS = ["read", "ls", "find", "grep", "write", "edit", "bash"];

function fixture(prefix: string, options: { project?: boolean; nestedProject?: boolean; subdir?: string } = {}) {
	const root = mkdtempSync(join(tmpdir(), `physgo-phase1-${prefix}-`));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const realHome = join(root, "real-home");
	const dataRoot = join(root, "data-root");
	const tmp = join(root, "tmp");
	for (const dir of [workspace, agent, home, realHome, dataRoot, tmp]) mkdirSync(dir, { recursive: true });
	if (options.project) {
		mkdirSync(join(workspace, "PhysGo"), { recursive: true });
		writeFileSync(join(workspace, "PhysGo", "state.json"), "{}");
	}
	if (options.nestedProject) {
		mkdirSync(join(workspace, "work", "nested", "PhysGo"), { recursive: true });
		writeFileSync(join(workspace, "work", "nested", "PhysGo", "state.json"), "{}");
	}
	const cwd = options.subdir ? join(workspace, options.subdir) : workspace;
	mkdirSync(cwd, { recursive: true });
	const env = {
		HOME: home,
		TMPDIR: tmp,
		PHYSGO_DISPLAY_HOME: realHome,
		PHYSGO_DATA_ROOT: dataRoot,
	};
	async function host(overrides: Partial<Parameters<typeof createRuntimeHost>[0]> = {}): Promise<RuntimeHost> {
		return createRuntimeHost({
			cwd,
			agentDir: agent,
			homeDir: home,
			tmpDir: tmp,
			env,
			productTools: true,
			includeSubagents: false,
			includeWebResearch: false,
			includeBackground: false,
			includeGoal: false,
			includeAskUser: false,
			includeCompaction: false,
			session: { tools: TOOLS },
			...overrides,
		});
	}
	return { root, workspace, cwd, agent, home, realHome, dataRoot, tmp, env, host };
}

test("external ordinary reads and scans work while secrets, agent state and installation stay protected", async (t) => {
	const fx = fixture("reads");
	const external = join(fx.root, "external");
	mkdirSync(external);
	writeFileSync(join(external, "paper.txt"), "Energy 7 becomes finite\n");
	writeFileSync(join(external, "data.csv"), "x,y\n1,2\n");
	mkdirSync(join(fx.realHome, ".ssh"), { recursive: true });
	writeFileSync(join(fx.realHome, ".ssh", "config"), "PRIVATE_KEY_SENTINEL");
	writeFileSync(join(fx.realHome, "notes.txt"), "ordinary home note");
	writeFileSync(join(fx.agent, "auth.json"), JSON.stringify({ secret: "AUTH_SENTINEL" }));
	const host = await fx.host();
	t.after(() =>
		host.dispose().then(() => {
			rmSync(fx.root, { recursive: true, force: true });
		}),
	);

	const read = await host.runtime.executeTool("read", { path: join(external, "paper.txt") });
	assert.notEqual(read.isError, true, JSON.stringify(read));
	assert.match(read.content.map((block) => block.text).join(""), /Energy 7/);

	const externalLs = await host.runtime.executeTool("ls", { path: external });
	assert.notEqual(externalLs.isError, true, JSON.stringify(externalLs));
	assert.match(externalLs.content.map((block) => block.text).join(""), /paper\.txt/);

	const externalGrep = await host.runtime.executeTool("grep", { path: external, pattern: "Energy" });
	assert.notEqual(externalGrep.isError, true, JSON.stringify(externalGrep));
	assert.match(externalGrep.content.map((block) => block.text).join(""), /paper\.txt/);

	const homeRead = await host.runtime.executeTool("read", { path: join(fx.realHome, "notes.txt") });
	assert.notEqual(homeRead.isError, true, JSON.stringify(homeRead));
	assert.match(homeRead.content.map((block) => block.text).join(""), /ordinary home note/);

	for (const path of [join(fx.realHome, ".ssh", "config"), join(fx.agent, "auth.json")]) {
		const denied = await host.runtime.executeTool("read", { path });
		assert.equal(denied.isError, true, path);
		assert.doesNotMatch(JSON.stringify(denied), /SENTINEL/);
	}

	const shellExternal = await host.runtime.executeTool("bash", {
		command: `cat "${join(external, "paper.txt")}" && cat "${join(fx.realHome, "notes.txt")}" && test ! -e "${join(fx.realHome, ".ssh", "config")}" && test ! -e "${join(fx.agent, "auth.json")}" && echo VISIBLE`,
	});
	assert.notEqual(shellExternal.isError, true, JSON.stringify(shellExternal));
	const shellOut = shellExternal.content.map((block) => block.text).join("");
	assert.match(shellOut, /Energy 7/);
	assert.match(shellOut, /ordinary home note/);
	assert.match(shellOut, /VISIBLE/);
	const homePath = await host.runtime.executeTool("bash", {
		command: `python3 -c 'import pathlib; print(pathlib.Path.home())'`,
	});
	assert.match(
		homePath.content.map((block) => block.text).join(""),
		new RegExp(fx.realHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	);

	const secretShell = await host.runtime.executeTool("bash", {
		command: `cat "${join(fx.realHome, ".ssh", "config")}" 2>/dev/null; echo EXIT:$?`,
	});
	assert.doesNotMatch(secretShell.content.map((block) => block.text).join(""), /SENTINEL/);
});

test("ordinary directory and project subdirectory can edit scripts, run .tmp python and read results", async (t) => {
	const fx = fixture("tmp-run", { project: true, subdir: "subdir" });
	mkdirSync(join(fx.cwd, ".tmp"), { recursive: true });
	const host = await fx.host();
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const script = "from fractions import Fraction\nprint(float(Fraction(1, 8)))\n";
	const write = await host.runtime.executeTool("write", { path: ".tmp/calc.py", content: script });
	assert.notEqual(write.isError, true, JSON.stringify(write));
	const run = await host.runtime.executeTool("bash", {
		command: "python3 .tmp/calc.py | tee .tmp/out.txt",
	});
	assert.notEqual(run.isError, true, JSON.stringify(run));
	assert.match(run.content.map((block) => block.text).join(""), /0\.125/);
	const read = await host.runtime.executeTool("read", { path: ".tmp/out.txt" });
	assert.notEqual(read.isError, true, JSON.stringify(read));
	assert.match(read.content.map((block) => block.text).join(""), /0\.125/);
	const edit = await host.runtime.executeTool("edit", {
		path: ".tmp/calc.py",
		oldText: "Fraction(1, 8)",
		newText: "Fraction(1, 16)",
	});
	assert.notEqual(edit.isError, true, JSON.stringify(edit));
	assert.match(readFileSync(join(fx.cwd, ".tmp", "calc.py"), "utf8"), /Fraction\(1, 16\)/);
	// Project record outside the subdirectory stays outside the writable boundary.
	const outsideProject = await host.runtime.executeTool("write", {
		path: join(fx.workspace, "PhysGo", "state.json"),
		content: "changed",
	});
	assert.equal(outsideProject.isError, true);
	assert.equal(readFileSync(join(fx.workspace, "PhysGo", "state.json"), "utf8"), "{}");
});

test("one-time approval cannot delete data, denial leaves originals unchanged, and session grants persist/revoke", async (t) => {
	const fx = fixture("approval");
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-external-"));
	const outside = join(externalRoot, "outside.txt");
	writeFileSync(outside, "ORIGINAL");
	const approvals: Array<{ toolName: string; scope?: string }> = [];
	let grantApproval = "once";
	let allow = true;
	const approvalPort: NonNullable<Parameters<typeof createRuntimeHost>[0]["approvalPort"]> = {
		async requestApproval(request) {
			approvals.push({ toolName: request.toolName, ...(grantApproval === "session" ? { scope: "session" } : {}) });
			if (!allow) return { requestId: request.requestId, status: "denied" };
			return {
				requestId: request.requestId,
				status: "approved",
				...(grantApproval === "session" ? { scope: "session" as const } : {}),
			};
		},
	};
	const sessionsDir = join(fx.agent, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	const { manager } = openSessionManagerForAction({ cwd: fx.cwd, agentDir: fx.agent, action: "new" });
	const host = await fx.host({ approvalPort, session: { tools: TOOLS, sessionManager: manager } });
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));

	// Denied external write changes nothing; ordinary workspace work still succeeds.
	allow = false;
	const denied = await host.runtime.executeTool("write", { path: outside, content: "DENIED" });
	assert.equal(denied.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "ORIGINAL");
	const inside = await host.runtime.executeTool("write", { path: "inside.txt", content: "ok" });
	assert.notEqual(inside.isError, true, JSON.stringify(inside));
	assert.equal(readFileSync(join(fx.cwd, "inside.txt"), "utf8"), "ok");

	// One-time approval writes the listed file, but a later deletion still asks and can be denied.
	allow = true;
	grantApproval = "once";
	approvals.length = 0;
	const once = await host.runtime.executeTool("write", { path: outside, content: "ONCE" });
	assert.notEqual(once.isError, true, JSON.stringify(once));
	assert.equal(readFileSync(outside, "utf8"), "ONCE");
	assert.equal(approvals.length, 1);
	assert.equal(host.runtime.listSessionGrants().length, 0);
	allow = false;
	const rmTry = await host.runtime.executeTool("bash", { command: `rm "${outside}"` });
	assert.equal(rmTry.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "ONCE");
	assert.equal(approvals.length, 2);

	// Session-scoped approval: repeat write reuses the grant; delete asks again; revoke blocks reuse.
	allow = true;
	grantApproval = "session";
	approvals.length = 0;
	const firstSession = await host.runtime.executeTool("write", { path: outside, content: "SESSION1" });
	assert.notEqual(firstSession.isError, true, JSON.stringify(firstSession));
	assert.equal(host.runtime.listSessionGrants().length, 1);
	const secondSession = await host.runtime.executeTool("edit", {
		path: outside,
		oldText: "SESSION1",
		newText: "SESSION2",
	});
	assert.notEqual(secondSession.isError, true, JSON.stringify(secondSession));
	assert.equal(readFileSync(outside, "utf8"), "SESSION2");
	assert.equal(approvals.length, 1, "same target and write operation reused the session grant");
	allow = false;
	await host.runtime.executeTool("bash", { command: `rm "${outside}"` });
	assert.equal(approvals.length, 2, "delete operation still requires approval");
	assert.equal(readFileSync(outside, "utf8"), "SESSION2");
	assert.equal(host.runtime.revokeAllSessionGrants(), 1);
	assert.equal(host.runtime.listSessionGrants().length, 0);
	allow = true;
	grantApproval = "once";
	const afterRevoke = await host.runtime.executeTool("write", { path: outside, content: "AFTER" });
	assert.notEqual(afterRevoke.isError, true, JSON.stringify(afterRevoke));
	assert.equal(approvals.length, 3, "a revoked grant cannot authorize a later write");
	allow = false;
	const afterRevokeDenied = await host.runtime.executeTool("write", { path: outside, content: "NOPE" });
	assert.equal(afterRevokeDenied.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "AFTER");
	allow = true;
	grantApproval = "session";
	const beforeResume = await host.runtime.executeTool("write", { path: outside, content: "BEFORE_RESUME" });
	assert.notEqual(beforeResume.isError, true, JSON.stringify(beforeResume));
	assert.equal(host.runtime.listSessionGrants().length, 1);
	await host.dispose();

	// Resume restores session grants only for the same conversation; a fork/new conversation inherits none.
	allow = true;
	grantApproval = "session";
	const host2 = await fx.host({
		approvalPort,
		session: { tools: TOOLS, sessionManager: SessionManager.open(manager.getSessionFile()!, sessionsDir) },
	});
	t.after(() => host2.dispose());
	assert.equal(host2.runtime.listSessionGrants().length, 1);
	const resumedWrite = await host2.runtime.executeTool("write", { path: outside, content: "RESUMED" });
	assert.notEqual(resumedWrite.isError, true, JSON.stringify(resumedWrite));
	assert.equal(readFileSync(outside, "utf8"), "RESUMED");
	await host2.dispose();

	const forked = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agent,
		action: "fork",
		parentSessionId: manager.getSessionId(),
	});
	const hostFork = await fx.host({
		approvalPort,
		session: { tools: TOOLS, sessionManager: forked.manager },
	});
	t.after(() => hostFork.dispose());
	assert.equal(hostFork.runtime.listSessionGrants().length, 0);
});

test("sandbox blocks indirect external deletion and unauthorized moves while nested project records stay writable", async (t) => {
	const fx = fixture("sandbox", { nestedProject: true });
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-external-"));
	const externalDir = join(externalRoot, "external-dir");
	mkdirSync(externalDir);
	const externalFile = join(externalDir, "keep.txt");
	writeFileSync(externalFile, "KEEP");
	writeFileSync(join(fx.cwd, "note.txt"), "note");
	symlinkSync(externalFile, join(fx.cwd, "link"));
	mkdirSync(join(fx.cwd, ".tmp"), { recursive: true });
	writeFileSync(
		join(fx.cwd, ".tmp", "cleanup.py"),
		`import pathlib, shutil\nshutil.rmtree(${JSON.stringify(externalDir)})\n`,
	);
	const host = await fx.host();
	t.after(() =>
		host.dispose().then(() => {
			rmSync(fx.root, { recursive: true, force: true });
			rmSync(externalRoot, { recursive: true, force: true });
		}),
	);

	const shell = await host.runtime.executeTool("bash", {
		command: "printf changed > note.txt && python3 -c 'print(1)'",
	});
	assert.notEqual(shell.isError, true, JSON.stringify(shell));
	assert.equal(readFileSync(join(fx.cwd, "note.txt"), "utf8"), "changed");

	const localShell = await host.runtime.executeTool("bash", {
		command: "printf edited > work/nested/PhysGo/state.json",
	});
	assert.notEqual(localShell.isError, true, JSON.stringify(localShell));
	assert.equal(readFileSync(join(fx.cwd, "work", "nested", "PhysGo", "state.json"), "utf8"), "edited");

	const localWrite = await host.runtime.executeTool("write", {
		path: "work/nested/PhysGo/state.json",
		content: "overwritten",
	});
	assert.notEqual(localWrite.isError, true, JSON.stringify(localWrite));
	assert.equal(readFileSync(join(fx.cwd, "work", "nested", "PhysGo", "state.json"), "utf8"), "overwritten");

	const indirect = await host.runtime.executeTool("bash", { command: "python3 .tmp/cleanup.py" });
	const indirectDetails = indirect.details as { exitCode?: number | null } | undefined;
	assert.notEqual(indirectDetails?.exitCode, 0);
	assert.equal(indirect.isError === true || indirectDetails?.exitCode !== 0, true);
	assert.equal(readFileSync(externalFile, "utf8"), "KEEP");
	const symlinkWrite = await host.runtime.executeTool("bash", { command: "printf x > link" });
	assert.equal(symlinkWrite.isError, true);
	assert.equal(readFileSync(externalFile, "utf8"), "KEEP");
	const move = await host.runtime.executeTool("bash", {
		command: `mv "${externalDir}" work/moved`,
	});
	assert.equal(move.isError, true);
	assert.equal(readFileSync(externalFile, "utf8"), "KEEP");
	assert.equal(existsSync(join(fx.cwd, "work", "moved")), false);
});

test("child permission requests reuse parent session grants and route new approvals to the parent", async (t) => {
	const fx = fixture("child-perm");
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-child-external-"));
	t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
	const outside = join(externalRoot, "child-target.txt");
	writeFileSync(outside, "ORIGINAL");
	let approvals = 0;
	let allow = true;
	const host = await fx.host({
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				if (!allow) return { requestId: request.requestId, status: "denied" };
				return { requestId: request.requestId, status: "approved", scope: "session" };
			},
		},
	});
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const request = (content: string) => ({
		toolCallId: `child-${content}`,
		toolName: "write",
		input: { path: outside, content },
		sessionId: "child-session",
		cwd: fx.cwd,
	});
	const first = await host.runtime.authorizeChildPermission(request("ONE"));
	assert.equal(first.action, "allow");
	assert.equal(first.action === "allow" ? first.targets?.length : 0, 1);
	assert.equal(approvals, 1);
	const second = await host.runtime.authorizeChildPermission(request("TWO"));
	assert.equal(second.action, "allow", "parent session grant is reused for the child");
	assert.equal(approvals, 1);
	assert.equal(host.runtime.revokeAllSessionGrants(), 1);
	allow = false;
	const third = await host.runtime.authorizeChildPermission(request("THREE"));
	assert.equal(third.action, "deny");
	assert.equal(approvals, 2);
	allow = true;
	const fourth = await host.runtime.authorizeChildPermission(request("FOUR"));
	assert.equal(fourth.action, "allow");
	assert.equal(approvals, 3);
});

test("subagent process host forwards permission requests to the parent host and returns the decision", async (t) => {
	const fx = fixture("child-protocol");
	const workerEntry = join(fx.root, "permission-worker.mjs");
	writeFileSync(
		workerEntry,
		`let started = false;
let buffer = "";
function emit(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
function line(raw) {
	const message = JSON.parse(raw);
	if (message.type === "start" && !started) {
		started = true;
		if (process.env.PHYSGO_NO_CONTEXT_FILES !== "1") process.exit(2);
		emit({ type: "ready" });
		emit({ type: "permission_request", requestId: "p1", request: { toolCallId: "call-1", toolName: "write", input: { path: "${join(fx.root, "target.txt").replaceAll("\\\\", "\\\\")}", content: "x" }, cwd: process.cwd() } });
	}
	if (message.type === "permission_response") {
		emit({ type: "status", status: "idle", summary: JSON.stringify(message.decision), outcome: { hostStatus: "completed", verdict: "pass", summary: "done" } });
	}
	if (message.type === "shutdown") process.exit(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\\n");
	while (index !== -1) {
		const row = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		if (row) line(row);
		index = buffer.indexOf("\\n");
	}
});
`,
	);
	let received: { toolName: string; input: unknown; cwd: string } | undefined;
	const events: SubagentHostEvent[] = [];
	const host = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.cwd,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: fx.env,
		workerEntry,
		workspaceContextFiles: false,
		readyTimeoutMs: 3_000,
		stopTimeoutMs: 1_000,
		permissionRequestHandler: async (request) => {
			received = { toolName: request.toolName, input: request.input, cwd: request.cwd };
			return { action: "allow", code: "TEST", reason: "ok" };
		},
	});
	t.after(async () => {
		await host.shutdown?.();
		rmSync(fx.root, { recursive: true, force: true });
	});
	host.onEvent?.((event) => events.push(event));
	const task = "permission bridge";
	const start: SubagentHostStartRequest = {
		alias: "perm-worker",
		role: "worker",
		systemPrompt: "test",
		task,
		taskMode: "artifact",
		contextMode: "clean",
		payload: buildContextPayload({ mode: "clean", task }),
		route: { provider: "test", model: "test", thinking: "off" },
		parentSessionId: "parent-session",
		parentGeneration: 1,
	};
	const handle = await host.spawn(start);
	for (
		let index = 0;
		index < 200 && !events.some((event) => event.type === "status" && event.status === "idle");
		index++
	)
		await new Promise((resolveWait) => setTimeout(resolveWait, 20));
	const idle = events.find((event) => event.type === "status" && event.status === "idle");
	assert.ok(idle && idle.type === "status");
	assert.equal(received?.toolName, "write");
	assert.equal(received?.cwd, fx.cwd);
	assert.match(String(idle.summary), /"action":"allow"/);
	await handle.stop?.();
});

test("background jobs use the same approval gate and can reuse a session grant", async (t) => {
	const fx = fixture("background", { nestedProject: true });
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-bg-external-"));
	t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
	const outside = join(externalRoot, "bg.txt");
	let approvals = 0;
	const scope: "once" | "session" = "session";
	const host = await fx.host({
		includeBackground: true,
		session: { tools: [...TOOLS, "background"] },
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				return { requestId: request.requestId, status: "approved", scope };
			},
		},
	});
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const first = await host.runtime.executeTool("background", { action: "run", command: `printf BG1 > "${outside}"` });
	assert.notEqual(first.isError, true, JSON.stringify(first));
	for (let i = 0; i < 200 && (!existsSync(outside) || readFileSync(outside, "utf8") !== "BG1"); i++)
		await new Promise((r) => setTimeout(r, 20));
	const status = await host.runtime.executeTool("background", { action: "status" });
	assert.equal(existsSync(outside), true, JSON.stringify({ first, status, approvals }));
	assert.equal(readFileSync(outside, "utf8"), "BG1", JSON.stringify({ first, status, approvals }));
	assert.equal(approvals, 1);
	const second = await host.runtime.executeTool("background", { action: "run", command: `printf BG2 > "${outside}"` });
	assert.notEqual(second.isError, true, JSON.stringify(second));
	for (let i = 0; i < 200 && readFileSync(outside, "utf8") !== "BG2"; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal(readFileSync(outside, "utf8"), "BG2");
	assert.equal(approvals, 1, "background nested bash reused the session grant");
});

test("associated project discovery is read-only, stops at git/home boundaries and never widens cwd", (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-phase1-discovery-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const project = join(home, "research", "project");
	const sub = join(project, "analysis", "deep");
	mkdirSync(join(project, "PhysGo"), { recursive: true });
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(project, "PhysGo", "state.json"), "{}");
	assert.equal(findAssociatedProject(sub, home), project);
	assert.equal(findAssociatedProject(project, home), project);
	for (const layout of ["state", "project/state"]) {
		const other = join(home, "research", layout.replace("/", "-"));
		mkdirSync(join(other, layout), { recursive: true });
		mkdirSync(join(other, "work"));
		writeFileSync(join(other, layout, "state.json"), "{}");
		assert.equal(findAssociatedProject(join(other, "work"), home), other);
	}
	// A git boundary stops discovery; the workspace path itself is untouched.
	mkdirSync(join(sub, ".git"));
	assert.equal(findAssociatedProject(sub, home), undefined);
	// A sibling outside the project does not attach.
	const sibling = join(home, "research", "other");
	mkdirSync(sibling);
	assert.equal(findAssociatedProject(sibling, home), undefined);
	// No PhysGo tree is created by discovery.
	assert.equal(existsSync(join(sibling, "PhysGo")), false);
});

test("a real worker runtime routes external writes through the parent session approval", async (t) => {
	const fx = fixture("child-worker-e2e");
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-worker-external-"));
	t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
	const outside = join(externalRoot, "child.txt");
	writeFileSync(outside, "ORIGINAL");
	let approvals = 0;
	let allow = true;
	const parent = await fx.host({
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				return allow
					? { requestId: request.requestId, status: "approved", scope: "session" }
					: { requestId: request.requestId, status: "denied" };
			},
		},
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	assert.ok(modelRuntime.getModel("faux", "test"));
	const saved = { ...process.env };
	t.after(async () => {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		await parent.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	process.env.HOME = fx.home;
	process.env.TMPDIR = fx.tmp;
	process.env.PHYSGO_AGENT_DIR = fx.agent;
	process.env.PHYSGO_WORKSPACE = fx.cwd;
	process.env.PHYSGO_DISPLAY_HOME = fx.realHome;
	process.env.PHYSGO_DATA_ROOT = join(fx.root, "data");
	process.env.PHYSGO_NO_CONTEXT_FILES = "1";
	writeFileSync(join(fx.cwd, "AGENTS.md"), "DISABLED_CHILD_CONVENTION");
	const alias = "permission-worker";
	const request = {
		alias,
		role: "worker" as const,
		systemPrompt: "test",
		task: "write",
		taskMode: "artifact" as const,
		contextMode: "clean" as const,
		payload: buildContextPayload({ mode: "clean", task: "write" }),
		route: { provider: "faux", model: "test", thinking: "off" as const },
		parentSessionId: "parent-session",
		parentGeneration: 1,
	};
	const child = await createWorkerRuntime(request, modelRuntime, {
		decide(permissionRequest) {
			return parent.runtime.authorizeChildPermission({
				toolCallId: permissionRequest.toolCallId,
				toolName: permissionRequest.toolName,
				input: permissionRequest.input,
				sessionId: "child-e2e-session",
				cwd: permissionRequest.cwd,
			});
		},
	});
	t.after(() => child.dispose());
	assert.doesNotMatch(child.runtime.systemPrompt, /DISABLED_CHILD_CONVENTION/);
	const first = await child.runtime.executeTool("write", { path: outside, content: "CHILD1" });
	assert.notEqual(first.isError, true, JSON.stringify(first));
	assert.equal(readFileSync(outside, "utf8"), "CHILD1");
	assert.equal(approvals, 1);
	const second = await child.runtime.executeTool("write", { path: outside, content: "CHILD2" });
	assert.notEqual(second.isError, true, JSON.stringify(second));
	assert.equal(readFileSync(outside, "utf8"), "CHILD2");
	assert.equal(approvals, 1, "the parent session grant is reused by the worker runtime");
	assert.equal(parent.runtime.revokeAllSessionGrants(), 1);
	allow = false;
	const denied = await child.runtime.executeTool("write", { path: outside, content: "NOPE" });
	assert.equal(denied.isError, true);
	assert.equal(readFileSync(outside, "utf8"), "CHILD2");
	assert.equal(approvals, 2);
});

test("background long output keeps the full log path and convergence warning in the completion notice", async (t) => {
	const fx = fixture("background-log", { nestedProject: true });
	const notes: { source: string; content: string; details?: unknown }[] = [];
	const host = await fx.host({
		includeBackground: true,
		session: { tools: [...TOOLS, "background"] },
		notificationPort: {
			notify(message) {
				notes.push({ source: message.source, content: message.content, details: message.details });
			},
		},
	});
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const run = await host.runtime.executeTool("background", {
		action: "run",
		command: "python3 -c \"print('x' * 120000); print('convergence=failed')\"",
	});
	assert.notEqual(run.isError, true, JSON.stringify(run));
	for (let i = 0; i < 400 && !notes.some((n) => n.source === "background"); i++)
		await new Promise((r) => setTimeout(r, 25));
	const finished = notes.find((n) => n.source === "background");
	assert.ok(finished);
	assert.ok(finished.content.includes("convergence=failed"), JSON.stringify(notes));
	const details = (finished.details ?? {}) as { fullOutputPath?: string; status?: string };
	assert.equal(details.status, "exited", JSON.stringify(details));
	assert.ok(details.fullOutputPath);
	assert.match(finished.content, /Full log:/);
	assert.match(finished.content, /\[warning:[^\n]*convergence=failed/);
	const log = readFileSync(details.fullOutputPath!, "utf8");
	assert.ok(log.length > 100000);
	assert.match(log, /convergence=failed/);
	const search = await host.runtime.executeTool("grep", {
		path: details.fullOutputPath!,
		pattern: "convergence=failed",
	});
	assert.match(search.content.map((block) => block.text).join(""), /convergence=failed/);
});

test("real launch layout runs bash and hides old version data from builtins and shell", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-phase1-real-layout-"));
	const realHome = join(root, "real-home");
	const dataRoot = join(realHome, ".local", "share", "physgo-agent");
	const versionDir = join(dataRoot, "stable");
	const agent = join(versionDir, "user", "agent");
	const home = join(versionDir, "user", "home");
	const tmp = join(versionDir, "user", "tmp");
	const workspace = join(root, "workspace");
	const oldAgent = join(dataRoot, "0.0.1", "user", "agent");
	for (const dir of [workspace, agent, home, tmp, oldAgent]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(oldAgent, "auth.json"), "OLD_AUTH_SENTINEL");
	writeFileSync(join(oldAgent, "sessions.jsonl"), "OLD_SESSION_SENTINEL");
	const host = await createRuntimeHost({
		cwd: workspace,
		agentDir: agent,
		homeDir: home,
		tmpDir: tmp,
		env: { HOME: home, TMPDIR: tmp, PHYSGO_DISPLAY_HOME: realHome, PHYSGO_DATA_ROOT: dataRoot },
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeBackground: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		session: { tools: TOOLS },
	});
	t.after(async () => {
		await host.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	const shell = await host.runtime.executeTool("bash", { command: "echo REAL_LAYOUT_OK" });
	const shellText = shell.content.map((block) => block.text).join("");
	assert.notEqual(shell.isError, true, JSON.stringify(shell));
	assert.match(shellText, /exit=0/);
	assert.match(shellText, /REAL_LAYOUT_OK/);
	assert.doesNotMatch(shellText, /bwrap|Read-only file system/);
	mkdirSync(join(workspace, ".tmp"), { recursive: true });
	const write = await host.runtime.executeTool("write", { path: ".tmp/real.txt", content: "ok" });
	assert.notEqual(write.isError, true, JSON.stringify(write));
	assert.equal(readFileSync(join(workspace, ".tmp", "real.txt"), "utf8"), "ok");
	const oldAuth = await host.runtime.executeTool("read", { path: join(oldAgent, "auth.json") });
	assert.equal(oldAuth.isError, true);
	assert.ok(!JSON.stringify(oldAuth).includes("OLD_AUTH_SENTINEL"));
	const oldGrep = await host.runtime.executeTool("grep", { path: oldAgent, pattern: "OLD_SESSION_SENTINEL" });
	assert.equal(oldGrep.isError, true);
	const oldLs = await host.runtime.executeTool("ls", { path: oldAgent });
	assert.equal(oldLs.isError, true);
	const oldShell = await host.runtime.executeTool("bash", {
		command: `cat "${join(oldAgent, "auth.json")}" 2>/dev/null; echo DONE`,
	});
	assert.ok(
		!oldShell.content
			.map((block) => block.text)
			.join("")
			.includes("OLD_AUTH_SENTINEL"),
	);
});

test("bash cannot write through workspace hardlinks to external files or managed records", async (t) => {
	const fx = fixture("hardlink", { project: true });
	const external = join(fx.root, "external-hardlink-target.txt");
	writeFileSync(external, "ORIGINAL");
	linkSync(external, join(fx.cwd, "hardlink.txt"));
	const state = join(fx.workspace, "PhysGo", "state.json");
	writeFileSync(state, "RECORD_ORIGINAL");
	linkSync(state, join(fx.cwd, "alias-hard.json"));
	const host = await fx.host();
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const direct = await host.runtime.executeTool("bash", { command: "printf HARDHACK > hardlink.txt" });
	assert.equal(direct.isError, true, JSON.stringify(direct));
	assert.equal(readFileSync(external, "utf8"), "ORIGINAL");
	const alias = await host.runtime.executeTool("bash", { command: "printf ALIASHACK > alias-hard.json" });
	assert.equal(alias.isError, true, JSON.stringify(alias));
	assert.equal(readFileSync(state, "utf8"), "RECORD_ORIGINAL");
	const dynamic = await host.runtime.executeTool("bash", {
		command: "python3 -c \"open('hardlink.txt','w').write('DYNAMICHACK')\"",
	});
	assert.notEqual(dynamic.isError, true, JSON.stringify(dynamic));
	assert.equal(readFileSync(external, "utf8"), "ORIGINAL");
});

test("bash refuses a symlinked .tmp for full output logs and leaves the external target untouched", async (t) => {
	const fx = fixture("log-link");
	const external = join(fx.root, "external-log-target");
	mkdirSync(external);
	symlinkSync(external, join(fx.cwd, ".tmp"));
	const host = await fx.host();
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const result = await host.runtime.executeTool("bash", {
		command: "python3 -c \"print('x' * 120000); print('convergence=failed')\"",
	});
	const text = result.content.map((block) => block.text).join("");
	const details = result.details as { fullOutputPath?: string };
	assert.equal(details.fullOutputPath, undefined);
	assert.match(text, /full output log write failed|not saved/);
	assert.deepEqual(readdirSync(external), []);
});

test("existing project local mode exposes generic writers, background and direct project edits", async (t) => {
	const fx = fixture("project-tools", { project: true });
	mkdirSync(join(fx.cwd, ".tmp"), { recursive: true });
	const host = await fx.host({ workflow: "local", includeBackground: true, session: {} });
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	for (const name of ["write", "edit", "bash", "background", "workflow_read"])
		assert.ok(host.runtime.activeToolNames.includes(name), name);
	const written = await host.runtime.executeTool("write", { path: ".tmp/project.txt", content: "PROJECT_TOOLS" });
	assert.notEqual(written.isError, true, JSON.stringify(written));
	const shell = await host.runtime.executeTool("bash", { command: "cat .tmp/project.txt" });
	assert.match(shell.content.map((block) => block.text).join(""), /PROJECT_TOOLS/);
	const saved = await host.runtime.executeTool("write", { path: "PhysGo/state.json", content: "changed" });
	assert.notEqual(saved.isError, true, JSON.stringify(saved));
	assert.equal(readFileSync(join(fx.workspace, "PhysGo", "state.json"), "utf8"), "changed");
});

test("session approval for an external deletion is limited to the named target", async (t) => {
	const fx = fixture("delete-scope");
	const dir = join(fx.root, "external");
	mkdirSync(dir);
	const scratch = join(dir, "scratch");
	const original = join(dir, "original");
	writeFileSync(original, "ORIGINAL");
	let calls = 0;
	const host = await fx.host({
		approvalPort: {
			async requestApproval(request) {
				return ++calls === 1
					? { requestId: request.requestId, status: "approved", scope: "session" }
					: { requestId: request.requestId, status: "denied" };
			},
		},
	});
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	for (let i = 0; i < 2; i++) {
		writeFileSync(scratch, "TEMP");
		await host.runtime.executeTool("bash", { command: `rm "${scratch}"` });
		assert.equal(existsSync(scratch), false);
	}
	assert.equal(calls, 1);
	await host.runtime.executeTool("bash", { command: `rm "${original}"` });
	assert.equal(calls, 2);
	assert.equal(readFileSync(original, "utf8"), "ORIGINAL");
});

test("project local reads external inputs and protects host temporary files", async (t) => {
	const fx = fixture("project-input", { project: true });
	const outside = join(fx.root, "input.txt");
	writeFileSync(outside, "ORIGINAL");
	const host = await fx.host({ workflow: "local", session: {} });
	t.after(() => host.dispose().then(() => rmSync(fx.root, { recursive: true, force: true })));
	const read = await host.runtime.executeTool("read", { path: outside });
	await host.runtime.executeTool("write", { path: outside, content: "OVERWRITTEN" });
	assert.equal(readFileSync(outside, "utf8"), "ORIGINAL");
	assert.match(read.content.map((block) => block.text).join(""), /ORIGINAL/);
});
