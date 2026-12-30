import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { createAccountStore } from "../src/accounts.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { configureOverleaf } from "../src/overleaf-settings.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { configureSsh } from "../src/ssh-settings.ts";
import { FakeTerminal, makeFixture, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

test("Fresh product has no simulated response and runs Workflow commands before login", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: { workflow: "read" },
	});
	t.after(() => controller.stop());
	await controller.start();
	assert.doesNotMatch(await terminal.expect("/login"), /faux-1/);
	const first = controller.runtime.session.id;
	await controller.submit("unsent");
	await terminal.expect("No model");
	await controller.submit("/wf-ssh-check");
	await terminal.expect("Unknown Workflow command");
	await controller.submit("/wf-health");
	await terminal.expect("Workflow health");
	await controller.submit("/new");
	assert.notEqual(first, controller.runtime.session.id);
	await controller.submit(`/resume ${first}`);
	assert.equal(first, controller.runtime.session.id);
	assert.ok(controller.runtime.activeToolNames.includes("workflow_read"));
	assert.ok(!controller.runtime.activeToolNames.includes("write"));
	await controller.submit("/tools");
	await terminal.expect("Active tools");
	await controller.submit("/session");
	await terminal.expect(first);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /unsent/);
});

test("Builtin login, cancellation, settings, model switch and logout use private local controls", async (t) => {
	const fx = makeHarnessFixture(t);
	const store = createAccountStore(fx.hostOptions.agentDir);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("/login");
	terminal.submit("/login");
	const loginMenu = await terminal.expect("Sign in with an account");
	assert.doesNotMatch(loginMenu, /Radius/);
	assert.match(loginMenu, /Sign in with an account/);
	assert.match(loginMenu, /Sign in with an API key/);
	terminal.key("\r");
	await terminal.expect("Select provider to configure");
	terminal.key("codex");
	await terminal.expect("OpenAI Codex");
	terminal.key("\x1b");
	await controller.whenIdle();
	terminal.submit("/login");
	await terminal.expect("Sign in with an account");
	terminal.key("\x1b[B");
	terminal.key("\r");
	await terminal.expect("Select provider to configure");
	terminal.key("anthropic");
	await terminal.expect("Anthropic");
	terminal.key("\x1b");
	await controller.whenIdle();
	const id = controller.runtime.session.id;
	const models = await store.listModels("openai");
	assert.ok(models.length >= 2);
	const key = "synthetic-test-credential-private-001";
	let output = "";
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		output += data;
		write(data);
	};
	for (const cancel of [true, false]) {
		terminal.submit("/login openai");
		const methods = await terminal.expect("Sign in with an API key");
		assert.match(methods, /Sign in with ChatGPT/);
		terminal.key("\x1b[B");
		terminal.key("\r");
		await terminal.expect("Enter OpenAI API key");
		terminal.key(`\x1b[200~${key}\x1b[201~`);
		terminal.key(cancel ? "\x1b" : "\r");
		if (!cancel) {
			await terminal.expect("to set as default");
			terminal.key(`\x1b[200~${models[0]!.id}\x1b[201~`);
			terminal.key("\r");
		}
		await controller.whenIdle();
		if (cancel) assert.equal(await store.getDefault(), null);
	}
	await terminal.expect("Model ready");
	assert.equal(controller.runtime.session.id, id);
	assert.equal((await store.getDefault())?.model, models[0]?.id);
	await controller.submit(`/model openai/${models[1]!.id}`);
	assert.equal((await store.getDefault())?.model, models[0]?.id);
	terminal.submit("/model");
	await terminal.expect("to set as default");
	terminal.key(`\x1b[200~${models[0]!.id}\x1b[201~`);
	terminal.key("\r");
	await controller.whenIdle();
	assert.equal((await store.getDefault())?.model, models[0]?.id);
	terminal.submit("/settings");
	const settings = await terminal.expect("Auto-compact");
	assert.match(stripVTControlCharacters(settings), /╭─ Settings ─/);
	assert.match(settings, /Auto-resize images/);
	assert.match(settings, /Terminal progress/);
	assert.match(settings, /Automatically compact context/);
	assert.match(settings, /\(1\/30\)/);
	assert.doesNotMatch(settings, /Share destination|Radius/);
	terminal.key("\x1b");
	await controller.whenIdle();
	for (const cancel of [true, false]) {
		terminal.submit("/logout openai");
		await terminal.expect("Remove credential");
		if (!cancel) terminal.key("\x1b[B");
		terminal.key("\r");
		await controller.whenIdle();
		assert.equal(!!(await store.getDefault()), cancel);
	}
	await terminal.expect("Logged out");
	await controller.submit("stay disconnected");
	await terminal.expect("No model");
	assert.ok(!output.includes(key));
	const dir = join(fx.hostOptions.agentDir, "sessions");
	for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f), "utf8").includes(key));
});

test("/ssh starts with host aliases and persists only explicit switches with the TeX default", async (t) => {
	const { hostOptions } = makeHarnessFixture(t);
	const file = join(hostOptions.agentDir, "research.json");
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	terminal.submit("/ssh");
	const sshPanel = stripVTControlCharacters(await terminal.expect("Disable SSH"));
	assert.match(sshPanel, /╭─ SSH · Host OpenSSH ─/);
	assert.match(sshPanel, /Config\s+~\/\.ssh\/config/);
	assert.match(sshPanel, /Remote\s+Not verified/);
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.equal(existsSync(file), false);

	terminal.submit("/ssh");
	await terminal.expect("Disable SSH");
	terminal.key("\x1b[B");
	terminal.key("\r");
	await controller.whenIdle();
	assert.equal(JSON.parse(readFileSync(file, "utf8")).connectors.ssh.enabled, false);
	terminal.submit("/ssh");
	await terminal.expect("Enable host OpenSSH");
	terminal.key("\x1b[B");
	terminal.key("\r");
	await controller.whenIdle();
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		schemaVersion: 3,
		connectors: { tex: { enabled: true }, ssh: { enabled: true, hostConfigured: true } },
	});
	assert.equal(existsSync(join(hostOptions.agentDir, "workflow.json")), false);
});

test("/ssh disables an isolated connector without switching profiles or dropping targets", async (t) => {
	const { hostOptions, projectRoot, root } = makeFixture(t);
	const file = join(hostOptions.agentDir, "workflow.json");
	const isolatedConfigPath = join(root, "synthetic-config");
	writeFileSync(isolatedConfigPath, "");
	const targets = [{ alias: "lab", host: "lab.invalid", user: "fixture", port: 22 }];
	const ssh = { enabled: true, isolatedConfigPath, targets };
	const config = { schemaVersion: 3, projectRoot, connectors: { ssh, git: { enabled: true } } };
	writeFileSync(file, JSON.stringify(config));
	const messages: string[] = [];
	await configureSsh(
		{ ...hostOptions, workflow: "local", sshSettings: { research: false, offline: true } },
		async (title, options) => {
			assert.ok(title.includes(file));
			assert.ok(title.includes(isolatedConfigPath));
			assert.ok(title.includes("Offline"));
			assert.deepEqual(options, ["Cancel", "Disable SSH"]);
			return "Disable SSH";
		},
		(text) => messages.push(text),
	);
	ssh.enabled = false;
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), config);
	assert.equal(existsSync(join(hostOptions.agentDir, "research.json")), false);
	assert.match(messages.join("\n"), /\/reload/);
});

test("/overleaf cancels without opening a global profile or changing the project", async (t) => {
	const { hostOptions } = makeHarnessFixture(t);
	writeFileSync(join(hostOptions.cwd, "project", "main.tex"), "synthetic");
	const terminal = new FakeTerminal();
	let seen = "";
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		seen += data;
		write(data);
	};
	const controller = await createNativeTuiController({
		...hostOptions,
		terminal,
		hostOverrides: { workflow: "local", combined: true },
	});
	t.after(() => controller.stop());
	await controller.start();
	terminal.submit("/overleaf");
	const panel = await terminal.expect("Bind project");
	assert.match(stripVTControlCharacters(panel), /╭─ Overleaf · Not bound ─/);
	assert.match(stripVTControlCharacters(panel), /Remote\s+Not verified/);
	assert.match(stripVTControlCharacters(panel), /Client\s+Available/);
	assert.match(stripVTControlCharacters(panel), /Sign-in\s+Missing/);
	terminal.key("\x1b[B");
	terminal.key("\r");
	const form = await terminal.expect("Step 1/2");
	assert.match(stripVTControlCharacters(form), /╭─ Overleaf · Bind project ─/);
	assert.match(form, /Project ID · 24 hex digits/);
	assert.match(form, /Local folder · project/);
	assert.match(form, /TeX/);
	terminal.submit("0123456789abcdef01234567");
	const sessionForm = await terminal.expect("Step 2/2");
	assert.match(sessionForm, /overleaf_session2/);
	const session = "s%3Asynthetic-session2-value";
	terminal.submit(session);
	const approval = await terminal.expect("下一步将预览具体变更");
	assert.match(approval, /Overleaf · Bind project/);
	assert.match(approval, /0123456789abcdef01234567/);
	assert.doesNotMatch(seen, new RegExp(session));
	terminal.key("\x1b");
	await controller.whenIdle();
	for (const file of ["research.json", "workflow.json"]) {
		assert.equal(existsSync(join(hostOptions.agentDir, file)), false);
	}
	assert.equal(existsSync(join(hostOptions.agentDir, "overleaf-session")), false);
	assert.equal(existsSync(join(hostOptions.cwd, "state/.workflow/connectors/overleaf-binding.json")), false);
});

test("/overleaf reports a missing session and offers Sign in without contacting the remote", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pg-overleaf-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const screens: string[] = [];
	const open = async (authStatus: string) =>
		configureOverleaf({
			agentDir,
			workflow: "local",
			sshSettings: { offline: false },
			overleafClientAvailable: true,
			async executeTool(name, args) {
				assert.equal(name, "workflow_read");
				assert.deepEqual(args, {
					op: "inspect",
					payload: { target: "connectors", connector: "overleaf", action: "status", query: "manuscript" },
				});
				return {
					content: [],
					details: {
						ok: true,
						result: { bound: true, projectId: "a".repeat(24), localRoot: "project", authStatus },
					},
				};
			},
			ui: {
				async select(title, options) {
					screens.push(title);
					assert.deepEqual(options, ["Cancel", "Change binding", "Sign in", "Unbind project"]);
					return "Cancel";
				},
				async input() {
					assert.fail("cancel must not prompt for credentials");
				},
			},
			line() {
				assert.fail("cancel must not report credentials");
			},
		});
	await open("missing");
	assert.match(screens[0]!, /Bound[\s\S]+Sign-in · Missing[\s\S]+Remote · Not verified/);
	assert.equal(screens.length, 1);
	assert.match(screens[0]!, /Sign in/);
	assert.match(screens[0]!, /overleaf_session2/);
	assert.doesNotMatch(screens[0]!, /synthetic|--store-path|Sign-in help/);
	await open("invalid");
	assert.match(screens[1]!, /Sign-in · Invalid[\s\S]+Remote · Not verified/);
	assert.doesNotMatch(screens[1]!, /synthetic|--store-path|Sign-in help/);
	assert.equal(existsSync(join(agentDir, "overleaf-session")), false);
});

test("/overleaf passes project changes through Workflow without echoing client or legacy fields", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pg-overleaf-settings-"));
	try {
		const original = "0123456789abcdef01234567";
		const id = "abcdef012345678901234567";
		const session = "synthetic-session2-value";
		const inputs = [id, session];
		const calls: unknown[] = [];
		const messages: string[] = [];
		await configureOverleaf({
			agentDir,
			workflow: "local",
			sshSettings: { offline: true },
			overleafClientAvailable: true,
			ui: {
				async select(title, options) {
					assert.ok(title.includes(original));
					assert.ok(title.includes("Client · Available"));
					assert.ok(title.includes("Offline · Yes"));
					assert.doesNotMatch(title, /private-/);
					assert.deepEqual(options, ["Cancel", "Change binding", "Update sign-in", "Unbind project"]);
					return "Change binding";
				},
				async input(title, hidden) {
					assert.match(title, /Step [12]\/2/);
					if (title.includes("Step 2/2")) {
						assert.equal(hidden, true);
						assert.match(title, /Project ID · abcdef012345678901234567/);
						assert.equal(inputs.length, 1);
						return inputs.shift();
					}
					assert.equal(hidden, undefined);
					assert.match(title, /Overleaf · Change binding[\s\S]*Step 1\/2 · Project ID[\s\S]*论文 稿件/);
					assert.equal(inputs.length, 2);
					return inputs.shift();
				},
			},
			async executeTool(name, args) {
				calls.push([name, args]);
				const result = {
					bound: true,
					projectId: original,
					localRoot: "论文 稿件",
					label: "private-label",
					account: "private-user",
				};
				return { content: [], details: { ok: true, result } };
			},
			line: (text) => messages.push(text),
		});
		assert.deepEqual(calls, [
			[
				"workflow_read",
				{
					op: "inspect",
					payload: { target: "connectors", connector: "overleaf", action: "status", query: "manuscript" },
				},
			],
			[
				"workflow_apply",
				{
					op: "connector",
					payload: { connector: "overleaf", action: "bind", projectId: id, localRoot: "论文 稿件", rebind: true },
				},
			],
		]);
		assert.doesNotMatch(messages.join("\n"), /private-|reload/);
		assert.doesNotMatch(messages.join("\n"), new RegExp(session));
		const store = join(agentDir, "overleaf-session");
		assert.equal(statSync(store).mode & 0o777, 0o600);
		assert.equal(readFileSync(store, "utf8"), JSON.stringify({ cookie: { overleaf_session2: session }, csrf: "" }));
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("Custom login opts the selected model into images only when explicitly requested", async (t) => {
	t.mock.method(globalThis, "fetch", () => assert.fail("custom login must stay offline"));
	const fx = makeHarnessFixture(t);
	const dir = fx.hostOptions.agentDir;
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	const store = createAccountStore(dir);
	const readModel = async () => (await store.createAuthRuntime()).getModel("custom-lab", "lab-model");
	const login = async (options: string) => {
		terminal.submit(`/login custom${options}`);
		await terminal.expect("Provider ID");
		terminal.submit("custom-lab");
		await terminal.expect("Base URL");
		terminal.submit("https://synthetic.invalid/v1");
		await terminal.expect(options ? "Text and image input" : "Model ID");
		terminal.submit("lab-model");
		await terminal.expect("API key");
		terminal.submit("synthetic-credential");
		await controller.whenIdle();
	};
	await login("");
	assert.deepEqual((await readModel())?.input, ["text"]);
	const file = join(dir, "models.json");
	const saved = JSON.parse(readFileSync(file, "utf8"));
	const definition = saved.providers["custom-lab"].models[0];
	definition.contextWindow = 64_000;
	writeFileSync(file, JSON.stringify(saved));
	await login(" vision");
	await login("");
	assert.deepEqual((await readModel())?.input, ["text", "image"]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).providers["custom-lab"].models, [
		{ ...definition, input: ["text", "image"] },
	]);
});

test("native model scope limits typed model selection and survives restart when saved", async (t) => {
	const fx = makeHarnessFixture(t);
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.saveCustomProvider({
		id: "allowed",
		model: "allowed-test-model",
		baseUrl: "https://example.test/v1",
		key: "allowed-fixture",
	});
	await store.saveCustomProvider({
		id: "hidden",
		model: "hidden-test-model",
		baseUrl: "https://example.test/v1",
		key: "hidden-fixture",
	});
	await store.setDefault({ provider: "allowed", model: "allowed-test-model" });
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("allowed-test-model");
	terminal.key("\x10");
	await terminal.expect("Switched to hidden-test-model");
	assert.equal((await store.getDefault())?.provider, "allowed");
	terminal.key(getKeybindings().getKeys("app.model.cycleBackward").includes("alt+p") ? "\x1bp" : "\x1b[112;6u");
	await terminal.expect("Switched to allowed-test-model");
	assert.equal((await store.getDefault())?.provider, "allowed");
	terminal.submit("/scoped-models");
	await terminal.expect("Model Configuration");
	terminal.key("hidden-test-model");
	terminal.key("\r");
	terminal.key("\x13");
	await terminal.expect("Model selection saved");
	terminal.key("\x1b");
	await controller.whenIdle();
	await controller.submit("/model hidden/hidden-test-model");
	await terminal.expect("outside the current model scope");
	await controller.stop();

	const restartedTerminal = new FakeTerminal();
	const restarted = await createNativeTuiController({ ...fx.hostOptions, terminal: restartedTerminal });
	t.after(() => restarted.stop());
	await restarted.start();
	await restartedTerminal.expect("allowed-test-model");
	await restarted.submit("/model hidden/hidden-test-model");
	await restartedTerminal.expect("outside the current model scope");
	restartedTerminal.submit("/model");
	const frame = await restartedTerminal.expect("to set as default");
	assert.doesNotMatch(frame, /hidden-test-model/);
	restartedTerminal.key("\x1b");
	await restarted.whenIdle();

	restartedTerminal.submit("/subagent");
	assert.match(stripVTControlCharacters(await restartedTerminal.expect("codex default")), /╭─ Subagent settings ─/);
	restartedTerminal.key("\r");
	const roleModels = await restartedTerminal.expect("worker · model");
	assert.match(roleModels, /allowed\/allowed-test-model/);
	assert.doesNotMatch(roleModels, /hidden-test-model/);
	restartedTerminal.key("\x1b");
	restartedTerminal.key("\x1b");
});

test("native profile reports actual session usage and copies only a direct request", async (t) => {
	const fx = makeHarnessFixture(t);
	const seeded = openProductSession(fx.hostOptions);
	const reply = fauxAssistantMessage("Visible synthetic reply");
	seeded.manager.appendMessage({ role: "user", content: "Synthetic request", timestamp: Date.now() });
	seeded.manager.appendMessage({
		...reply,
		usage: {
			...reply.usage,
			input: 12,
			output: 8,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 27,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.005, cacheWrite: 0.005, total: 0.04 },
		},
	});
	const copied: string[] = [];
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: seeded.sessionId,
		copyText: async (text) => {
			copied.push(text);
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("Visible synthetic reply");
	assert.deepEqual(copied, []);
	await controller.submit("/copy");
	assert.deepEqual(copied, ["Visible synthetic reply"]);
	await terminal.expect("Copied last agent message");
	await controller.submit("/session");
	const session = (await terminal.expect("Session Info"))
		.replace(/\x1b\][^\x07]*\x07/gu, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "");
	assert.ok(session.includes(seeded.sessionId));
	assert.match(session, /Messages[\s\S]*Total:.{0,40}2[\s\S]*User:.{0,40}1[\s\S]*Assistant:.{0,40}1/);
	assert.match(session, /Tokens[\s\S]*Input:.{0,40}19/);
	assert.match(session, /Cached:.{0,40}3 \(15\.8%\)/);
	assert.match(session, /Uncached:.{0,40}16.{0,40}\(4 written to cache\)/);
	assert.match(session, /Cache Warming/);
	assert.match(session, /faux\/faux-1:.{0,40}\$0\.040/);
	const changelog = controller.submit("/changelog");
	const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
	const notes = await terminal.expect(`PhysGo ${version}`);
	assert.match(notes, /Build/);
	assert.match(notes, /粘贴图片/);
	terminal.key("\x1b");
	await changelog;
	const piChangelog = controller.submit("/changelog pi");
	await terminal.expect("Pi 1.10.0");
	terminal.key("\x1b");
	await piChangelog;
	const previousRows = terminal.rows;
	Object.assign(terminal, { rows: 160, columns: 220 });
	terminal.resize();
	await controller.submit("/hotkeys");
	const hotkeys = await terminal.expect("Keyboard Shortcuts");
	assert.match(hotkeys, /Toggle sidebar/);
	assert.match(hotkeys, /Open model selector/);
	assert.match(hotkeys, /Queue follow-up message/);
	assert.match(hotkeys, /Move cursor/);
	Object.assign(terminal, { rows: previousRows, columns: 128 });
	terminal.resize();
});

test("goal status advises the user and empty mutations leave the branch untouched", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("/login");
	const before = controller.runtime.session.getBranch();
	for (const [command, marker] of [
		["/goal", "No goal is currently set."],
		["/goal edit", "Goal editing requires a replacement objective."],
		["/goal edit synthetic", "/goal edit requires one."],
		["/goal pause", "/goal pause requires one."],
		["/goal resume", "/goal resume requires one."],
		["/goal clear", "No goal to clear."],
	] as const) {
		await controller.submit(command);
		const frame = await terminal.expect(marker);
		if (command === "/goal") assert.match(frame, /Usage: \/goal/);
	}
	assert.deepEqual(controller.runtime.session.getBranch(), before);
});

test("model Enter is temporary, Ctrl+S and native settings survive restart", async (t) => {
	const fx = makeHarnessFixture(t);
	const store = createAccountStore(fx.hostOptions.agentDir);
	for (const id of ["first", "second"]) {
		await store.saveCustomProvider({
			id,
			model: `${id}-fixture`,
			baseUrl: "https://example.test/v1",
			key: "fixture",
		});
	}
	await store.setDefault({ provider: "first", model: "first-fixture" });
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("first-fixture");
	terminal.submit("/model second-fixt");
	const frame = await terminal.expect("to set as default");
	assert.match(frame, /Only showing models/);
	assert.match(frame, /Local model catalogs refreshed/);
	assert.doesNotMatch(frame, /Select model/);
	terminal.key("\r");
	await controller.whenIdle();
	terminal.output = "";
	await controller.submit("/session");
	await terminal.expect("second-fixture");
	assert.equal((await store.getDefault())?.provider, "first");
	terminal.submit("/model");
	await terminal.expect("to set as default");
	terminal.key("second-fixture");
	terminal.key("\x13");
	await controller.whenIdle();
	assert.equal((await store.getDefault())?.provider, "second");
	terminal.submit("/settings");
	await terminal.expect("Auto-compact");
	terminal.key("\r");
	terminal.key("\x1b");
	await controller.whenIdle();
	await controller.stop();

	const restartedTerminal = new FakeTerminal();
	const restarted = await createNativeTuiController({ ...fx.hostOptions, terminal: restartedTerminal });
	t.after(() => restarted.stop());
	await restarted.start();
	await restartedTerminal.expect("second-fixture");
	restartedTerminal.submit("/settings");
	const settings = await restartedTerminal.expect("Auto-compact");
	assert.match(settings, /Auto-compact[^\n]*false/);
	restartedTerminal.key("\x1b");
	await restarted.whenIdle();
});

import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { showReleaseNotes } from "../src/interactive/release-notes.ts";

test("Changelog wheel and drag reach both ends without moving the hint", async () => {
	initTheme("dark", false);
	const abort = new AbortController();
	let dialog!: Component;
	const tui = { terminal: { rows: 15 }, requestRender() {} } as TUI;
	const open = showReleaseNotes(
		Array.from({ length: 30 }, (_, i) => "- Note" + (i + 10)).join("\n"),
		tui,
		(c) => {
			dialog = c;
			return () => {};
		},
		abort.signal,
	);
	const visible = () => dialog.render(56).join("\n");
	const send = (type: string, y: number, wheelDelta = 0) =>
		dialog.handleMouse?.({ type, x: 55, y, button: "left", wheelDelta } as TuiMouseEvent);
	assert.match(visible(), /Note10/);
	assert.equal(dialog.render(70).length, 5);
	assert.match(dialog.render(32).at(-1)!, /Esc Close/);
	visible();
	assert.ok(send("press", 0)?.capture);
	send("drag", 5);
	send("release", 5);
	assert.match(visible(), /Note39/);
	assert.match(visible(), /Esc Close/);
	send("wheel", 1, -40);
	assert.match(visible(), /Note10/);
	abort.abort();
	await open;
});

test("Search conversations opens a saved message without switching sessions or injecting history", async (t) => {
	const fx = makeHarnessFixture(t);
	const old = openProductSession(fx.hostOptions);
	old.manager.appendMessage({
		role: "user",
		content: `材料 关键词 案例 ${"x".repeat(250)}END-MARK`,
		timestamp: Date.now(),
	});
	old.manager.appendMessage(fauxAssistantMessage("Synthetic response"));
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	const before = controller.runtime.session.id;
	assert.notEqual(before, old.sessionId);
	terminal.submit("/search 关键词 案例");
	assert.match(stripVTControlCharacters(await terminal.expect("Search conversations")), /Main · user/);
	terminal.key("\r");
	await terminal.expect("Back to results");
	terminal.key("\x1b[B");
	terminal.key("\r");
	assert.match(stripVTControlCharacters(await terminal.expect("Previous text")).replace(/[\s│]+/gu, ""), /END-MARK/);
	terminal.key("\r");
	await terminal.expect("Search conversations");
	terminal.key("\x1b");
	await controller.whenIdle();
	terminal.submit("/search --all 关键词 案例");
	assert.match(stripVTControlCharacters(await terminal.expect("Search conversations")), /PhysGo/);
	terminal.key("\x1b");
	await controller.whenIdle();
	terminal.columns = 56;
	terminal.resize();
	terminal.submit("/search");
	await terminal.expect("Search conversations");
	terminal.submit("未曾出现的短语");
	await terminal.expect("No matches");
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.equal(controller.runtime.session.id, before);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /关键词|END-MARK|未曾出现的短语/);
});

test("Overleaf binds with two inputs, verifies the stored session and keeps errors private", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pg-overleaf-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const id = "a".repeat(24);
	const session = "synthetic-session2-value";
	const events: string[] = [];
	const lines: string[] = [];
	let bound = false;
	const open = () =>
		configureOverleaf({
			agentDir,
			workflow: "local",
			sshSettings: { offline: false },
			overleafClientAvailable: true,
			ui: {
				async select(title, options) {
					const choice = bound ? "Verify access" : "Bind project";
					assert.ok(options.includes(choice), title);
					return choice;
				},
				async input(_title, hidden) {
					assert.equal(bound, false);
					assert.equal(Boolean(hidden), inputs.length === 1);
					return inputs.shift();
				},
			},
			async executeTool(_name, args) {
				const { action } = (args as { payload: { action: string } }).payload;
				events.push(action);
				if (action === "bind") bound = true;
				if (action === "diff")
					return {
						content: [],
						isError: true,
						details: {
							ok: false,
							error: { message: "PRIVATE_DETAIL", details: { reason: "permission_denied" } },
						},
					};
				return {
					content: [],
					details: {
						ok: true,
						result: {
							bound,
							projectId: id,
							localRoot: "project",
							authStatus: existsSync(join(agentDir, "overleaf-session")) ? "unverified" : "missing",
						},
					},
				};
			},
			line: (s) => lines.push(s),
		});
	const inputs = [id, session];
	await open();
	assert.deepEqual(events, ["status", "bind", "diff"]);
	assert.match(lines.join("\n"), /Sign-in saved locally/);
	assert.doesNotMatch(lines.join("\n"), /Signed in/);
	assert.match(lines.at(-1)!, /Access denied/);
	assert.doesNotMatch(lines.join("\n"), /Remote · Verified/);
	assert.doesNotMatch(lines.join("\n"), /PRIVATE_DETAIL|synthetic-session2-value/);
	assert.equal(
		readFileSync(join(agentDir, "overleaf-session"), "utf8"),
		JSON.stringify({ cookie: { overleaf_session2: session }, csrf: "" }),
	);
	await open();
	assert.deepEqual(events.slice(3), ["status", "diff"]);
});

test("/overleaf Sign in stores the session privately and verifies the bound project", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pg-overleaf-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const id = "b".repeat(24);
	const session = "synthetic-updated-session2";
	const events: string[] = [];
	const lines: string[] = [];
	await configureOverleaf({
		agentDir,
		workflow: "local",
		sshSettings: { offline: false },
		overleafClientAvailable: true,
		ui: {
			async select(_title, options) {
				assert.deepEqual(options, ["Cancel", "Change binding", "Sign in", "Unbind project"]);
				return "Sign in";
			},
			async input(title, hidden) {
				assert.equal(hidden, true);
				assert.match(title, /Overleaf · Sign in[\s\S]*overleaf_session2/);
				return session;
			},
		},
		async executeTool(_name, args) {
			const payload = (args as { payload: Record<string, unknown> }).payload;
			events.push(String(payload.action));
			if (payload.action === "status")
				return {
					content: [],
					details: {
						ok: true,
						result: { bound: true, projectId: id, localRoot: "project", authStatus: "missing" },
					},
				};
			return {
				content: [],
				details: {
					ok: true,
					result: { ok: true, remoteVerified: true, readOnly: true, projectId: payload.projectId },
				},
			};
		},
		line: (s) => lines.push(s),
	});
	assert.deepEqual(events, ["status", "diff"]);
	assert.match(lines.join("\n"), /Sign-in saved locally/);
	assert.doesNotMatch(lines.join("\n"), /Signed in/);
	assert.match(lines.at(-1)!, /Remote · Verified/);
	assert.doesNotMatch(lines.join("\n"), new RegExp(session));
	assert.equal(
		readFileSync(join(agentDir, "overleaf-session"), "utf8"),
		JSON.stringify({ cookie: { overleaf_session2: session }, csrf: "" }),
	);
});

test("/overleaf rejects an invalid overleaf_session2 without writing a profile", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pg-overleaf-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const lines: string[] = [];
	let applied = 0;
	await configureOverleaf({
		agentDir,
		workflow: "local",
		sshSettings: { offline: false },
		overleafClientAvailable: true,
		ui: {
			async select() {
				return "Bind project";
			},
			async input(title) {
				if (title.includes("Step 2/2")) return "invalid value with spaces";
				return "a".repeat(24);
			},
		},
		async executeTool(name) {
			if (name === "workflow_apply") applied += 1;
			return {
				content: [],
				details: {
					ok: true,
					result: { bound: false, projectId: null, localRoot: null, authStatus: "missing" },
				},
			};
		},
		line: (s) => lines.push(s),
	});
	assert.equal(applied, 0);
	assert.match(lines.join("\n"), /Sign-in not saved/);
	assert.doesNotMatch(lines.join("\n"), /invalid value with spaces/);
	assert.equal(existsSync(join(agentDir, "overleaf-session")), false);
});
