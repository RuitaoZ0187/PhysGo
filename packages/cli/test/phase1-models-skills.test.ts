import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAccountStore } from "../src/accounts.ts";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { loadSkillSettings } from "../src/skill-settings.ts";
import { FakeTerminal, makeFixture, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

function persistedState(
	fx: ReturnType<typeof makeHarnessFixture>,
	sessionId: string,
): {
	model?: { provider: string; modelId: string };
	thinkingLevel: string;
} {
	const context = openProductSession({ ...fx.hostOptions, action: "resume", sessionId }).manager.buildSessionContext();
	return {
		...(context.model ? { model: context.model } : {}),
		thinkingLevel: context.thinkingLevel,
	};
}

function installFixtureModels(agentDir: string): void {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ fixture: { type: "api_key", key: "synthetic-key" } }), {
		mode: 0o600,
	});
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: "https://example.test/v1",
					api: "openai-completions",
					models: [
						{ id: "flash", name: "flash", reasoning: true, contextWindow: 128000, maxTokens: 4096 },
						{ id: "codex", name: "codex", reasoning: true, contextWindow: 128000, maxTokens: 4096 },
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
}

test("temporary model switch, saved default, new conversation and resume semantics are distinct", async (t) => {
	const fx = makeHarnessFixture(t);
	installFixtureModels(fx.hostOptions.agentDir);
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.setDefault({ provider: "fixture", model: "flash" });
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	assert.deepEqual(persistedState(fx, controller.runtime.session.id).model, { provider: "fixture", modelId: "flash" });
	const firstSessionId = controller.runtime.session.id;
	terminal.submit("/model codex");
	await controller.whenIdle();
	assert.deepEqual(persistedState(fx, firstSessionId).model, { provider: "fixture", modelId: "codex" });
	assert.equal((await store.getDefault())?.model, "flash", "temporary selection must not overwrite the default");
	await controller.submit("/thinking high");
	assert.equal(persistedState(fx, firstSessionId).thinkingLevel, "high");
	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, firstSessionId);
	assert.deepEqual(
		persistedState(fx, controller.runtime.session.id).model,
		{ provider: "fixture", modelId: "flash" },
		"a new conversation starts on the saved default",
	);
	assert.equal((await store.getDefault())?.model, "flash");
	await controller.submit(`/resume ${firstSessionId}`);
	assert.equal(controller.runtime.session.id, firstSessionId);
	assert.deepEqual(
		persistedState(fx, firstSessionId).model,
		{ provider: "fixture", modelId: "codex" },
		"resume restores the conversation's last model",
	);
	assert.equal(
		persistedState(fx, firstSessionId).thinkingLevel,
		"high",
		"resume restores the recorded thinking level",
	);
	assert.equal((await store.getDefault())?.model, "flash");
	await controller.stop();

	const resumedTerminal = new FakeTerminal();
	const resumed = await createNativeTuiController({
		...fx.hostOptions,
		terminal: resumedTerminal,
		sessionAction: "resume",
		sessionId: firstSessionId,
	});
	t.after(() => resumed.stop());
	await resumed.start();
	assert.deepEqual(persistedState(fx, firstSessionId).model, { provider: "fixture", modelId: "codex" });
	assert.equal(persistedState(fx, firstSessionId).thinkingLevel, "high");
	await resumed.stop();

	const missing = openProductSession({ ...fx.hostOptions, sessionId: "missing-model-session" });
	missing.manager.appendModelChange("missing-provider", "gone");
	const fallbackTerminal = new FakeTerminal();
	const fallback = await createNativeTuiController({
		...fx.hostOptions,
		terminal: fallbackTerminal,
		sessionAction: "resume",
		sessionId: "missing-model-session",
	});
	t.after(() => fallback.stop());
	await fallback.start();
	assert.match(await fallbackTerminal.expect("unavailable"), /Session model missing-provider\/gone is unavailable/);
	await fallback.submit("/session");
	assert.match(await fallbackTerminal.expect("fixture/flash"), /fixture\/flash/);
});

test("ordinary directory exposes short research method catalog without workflow tools or full bodies", async (t) => {
	const fx = makeHarnessFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
	});
	t.after(async () => {
		await host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	const skills = host.runtime.skills;
	assert.ok(skills.length >= 9, `expected research methods, got ${skills.map((s) => s.name).join(",")}`);
	assert.equal(
		skills.some((skill) => skill.name === "materials"),
		false,
	);
	assert.equal(
		skills.every((skill) => skill.source === "builtin"),
		true,
	);
	assert.equal(
		skills.every((skill) => skill.description.length > 0 && skill.description.length < 240),
		true,
	);
	const prompt = host.runtime.systemPrompt;
	assert.match(prompt, /<available_skills>/);
	assert.ok(host.runtime.activeToolNames.includes("read"));
	assert.equal(host.runtime.activeToolNames.includes("workflow_read"), false);
	assert.equal(host.runtime.activeToolNames.includes("workflow_apply"), false);
	const literature = skills.find((skill) => skill.name === "literature");
	assert.ok(literature);
	const file = readFileSync(literature.filePath, "utf8");
	const body = file.replace(/^---[\s\S]*?---\s*/u, "").trim();
	const marker = body.split("\n").find((line) => line.trim().length > 40 && !line.startsWith("#")) ?? "";
	assert.ok(marker.length > 0);
	assert.equal(prompt.includes(marker), false, "skill bodies are loaded on demand, not injected");
	assert.ok(prompt.includes(literature.filePath));
	const loaded = await host.runtime.executeTool("read", { path: literature.filePath });
	assert.notEqual(loaded.isError, true, JSON.stringify(loaded));
	assert.match(JSON.stringify(loaded.content), new RegExp(marker.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("workspace AGENTS.md applies at root and nested paths without parent or CLAUDE leakage", async (t) => {
	const fx = makeHarnessFixture(t);
	const workspace = fx.hostOptions.cwd;
	const rootAgents = join(workspace, "AGENTS.md");
	writeFileSync(join(dirname(workspace), "AGENTS.md"), "PARENT_AGENTS_DECOY");
	writeFileSync(join(workspace, "CLAUDE.md"), "CLAUDE_DECOY");
	writeFileSync(rootAgents, "ROOT_AGENTS_MARKER: Use the project grid convention.\n");
	mkdirSync(join(workspace, "analysis", "deep"), { recursive: true });
	writeFileSync(join(workspace, "analysis", "AGENTS.md"), "ANALYSIS_AGENTS_MARKER");
	writeFileSync(join(workspace, "analysis", "deep", "AGENTS.md"), "DEEP_AGENTS_MARKER");
	writeFileSync(join(workspace, "analysis", "deep", "input.txt"), "data\n");
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
	});
	t.after(async () => {
		await host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	const initial = host.runtime.systemPrompt;
	assert.match(initial, /ROOT_AGENTS_MARKER/);
	assert.ok(initial.includes(rootAgents));
	assert.equal(initial.includes("PARENT_AGENTS_DECOY"), false);
	assert.equal(initial.includes("CLAUDE_DECOY"), false);
	assert.equal(initial.includes("ANALYSIS_AGENTS_MARKER"), false);
	assert.match(initial, /cannot grant permissions/i);
	const direct = await host.runtime.executeTool("write", {
		path: join("analysis", "deep", "input.txt"),
		content: "wrong",
	});
	assert.match(JSON.stringify(direct), /WORKSPACE_RULES_LOADED/);
	assert.equal(readFileSync(join(workspace, "analysis", "deep", "input.txt"), "utf8"), "data\n");
	const result = await host.runtime.executeTool("read", { path: join("analysis", "deep", "input.txt") });
	assert.notEqual(result.isError, true, JSON.stringify(result));
	const nested = host.runtime.systemPrompt;
	assert.match(nested, /ANALYSIS_AGENTS_MARKER/);
	assert.match(nested, /DEEP_AGENTS_MARKER/);
	assert.equal(nested.includes("PARENT_AGENTS_DECOY"), false);
	assert.equal(nested.includes("CLAUDE_DECOY"), false);
	const disabled = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		workspaceContextFiles: false,
	});
	try {
		assert.equal(disabled.runtime.systemPrompt.includes("ROOT_AGENTS_MARKER"), false);
	} finally {
		await disabled.dispose();
	}
});

test("personal skills need explicit config, project skills need opt-in, and collisions keep the built-in with source", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-phase1-skills-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	for (const dir of [workspace, agentDir, home, tmp]) mkdirSync(dir, { recursive: true });
	const personalRoot = join(root, "personal-skills");
	mkdirSync(join(personalRoot, "personal-method"), { recursive: true });
	writeFileSync(
		join(personalRoot, "personal-method", "SKILL.md"),
		"---\nname: personal-method\ndescription: Personal method description\n---\n\nPERSONAL_BODY\n",
	);
	mkdirSync(join(personalRoot, "literature"), { recursive: true });
	writeFileSync(
		join(personalRoot, "literature", "SKILL.md"),
		"---\nname: literature\ndescription: Personal literature override\n---\n\nCOLLISION_BODY\n",
	);
	const projectRoot = join(workspace, ".agents", "skills", "project-method");
	mkdirSync(projectRoot, { recursive: true });
	writeFileSync(
		join(projectRoot, "SKILL.md"),
		"---\nname: project-method\ndescription: Project method description\n---\n\nPROJECT_BODY\n",
	);
	const baseOptions = {
		cwd: workspace,
		agentDir,
		homeDir: home,
		tmpDir: tmp,
		env: { HOME: home, TMPDIR: tmp },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true as const, message: "test" }),
		productTools: true,
		session: { tools: ["read"] },
	};
	const disabled = await createRuntimeHost(baseOptions);
	try {
		assert.equal(
			disabled.runtime.skills.some((skill) => skill.name === "personal-method"),
			false,
		);
		assert.equal(
			disabled.runtime.skills.some((skill) => skill.name === "project-method"),
			false,
		);
	} finally {
		await disabled.dispose();
	}
	writeFileSync(
		join(agentDir, "skills.json"),
		JSON.stringify({ schemaVersion: 1, personal: [personalRoot], project: false }),
	);
	const personalOnly = await createRuntimeHost(baseOptions);
	try {
		const personal = personalOnly.runtime.skills.find((skill) => skill.name === "personal-method");
		assert.ok(personal);
		assert.equal(personal.source, "personal");
		assert.equal(
			personalOnly.runtime.skills.some((skill) => skill.name === "project-method"),
			false,
			"project skill remains disabled without opt-in",
		);
		const literature = personalOnly.runtime.skills.find((skill) => skill.name === "literature");
		assert.ok(literature);
		assert.equal(literature.source, "builtin");
		assert.match(literature.description, /name collision: personal skill/);
		const collisions = personalOnly.runtime.skillCollisions;
		assert.equal(collisions.length, 1);
		assert.equal(collisions[0]?.winnerSource, "builtin");
		assert.equal(collisions[0]?.loserSource, "personal");
		assert.match(personalOnly.runtime.systemPrompt, /name collision: personal skill/);
	} finally {
		await personalOnly.dispose();
	}
	writeFileSync(
		join(agentDir, "skills.json"),
		JSON.stringify({ schemaVersion: 1, personal: [personalRoot], project: true }),
	);
	const enabled = await createRuntimeHost(baseOptions);
	try {
		const project = enabled.runtime.skills.find((skill) => skill.name === "project-method");
		assert.ok(project);
		assert.equal(project.source, "project");
	} finally {
		await enabled.dispose();
	}
	writeFileSync(join(agentDir, "skills.json"), JSON.stringify({ schemaVersion: 1, personal: ["relative"] }));
	await assert.rejects(createRuntimeHost(baseOptions), /skills:CONFIG_ERROR.*absolute/);
});

test("active tool names match the declared prompt tool list and session tool state", async (t) => {
	const fx = makeHarnessFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
	});
	t.after(async () => {
		await host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	const active = [...host.runtime.activeToolNames].sort();
	const prompt = host.runtime.systemPrompt;
	for (const name of active) assert.match(prompt, new RegExp(`- ${name}:`), name);
});

test("actual provider request carries exactly the active tool names and matching prompt tool list", async (t) => {
	const fx = makeHarnessFixture(t);
	const requests: string[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = Buffer.concat(chunks).toString("utf8");
		requests.push(body);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(
			`data: ${JSON.stringify({
				id: "request-check",
				object: "chat.completion.chunk",
				model: "request-model",
				choices: [{ index: 0, delta: { role: "assistant", content: "REQUEST_OK" }, finish_reason: null }],
			})}\n\n`,
		);
		res.write(
			`data: ${JSON.stringify({
				id: "request-check",
				object: "chat.completion.chunk",
				model: "request-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			})}\n\n`,
		);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.saveCustomProvider({
		id: "request-fixture",
		model: "request-model",
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		key: "synthetic-request-key",
	});
	await store.setDefault({ provider: "request-fixture", model: "request-model" });
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	const active = [...controller.runtime.activeToolNames].sort();
	await controller.submit("Inspect the request contract");
	for (let index = 0; index < 200 && requests.length === 0; index++)
		await new Promise((resolveWait) => setTimeout(resolveWait, 20));
	assert.equal(requests.length, 1);
	const body = JSON.parse(requests[0]!) as {
		tools: { function: { name: string } }[];
		messages: { role: string; content: unknown }[];
	};
	assert.deepEqual(
		body.tools.map((tool) => tool.function.name).sort(),
		active,
		"request tools must equal activeToolNames",
	);
	const system = JSON.stringify(body.messages.filter((message) => message.role === "system"));
	assert.match(system, /Available tools:/);
	for (const name of active) assert.ok(system.includes(`- ${name}:`), name);
	assert.equal(system.includes("workflow_read"), false);
	assert.equal(system.includes("physgo-materials"), false);
	assert.match(system, /\.tmp\//);
	assert.match(system, /Exit code 0/);
	assert.match(system, /quick paper reads.*captions.*ambiguity/);
	assert.equal(
		/materials_list|materials_status|materials_add|materials_install|materials_uninstall|materials_pull/.test(system),
		false,
	);
	assert.equal(system.includes("COLLISION_BODY"), false);
	await terminal.expect("REQUEST_OK");
});

test("role defaults keep stable model and thinking across temporary model switches", async (t) => {
	const fx = makeHarnessFixture(t);
	installFixtureModels(fx.hostOptions.agentDir);
	writeFileSync(
		join(fx.hostOptions.agentDir, "settings.json"),
		JSON.stringify({ defaultThinkingLevel: "medium", modelThinkingLevels: { "fixture/codex": "high" } }),
		{ mode: 0o600 },
	);
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.setDefault({ provider: "fixture", model: "flash" });
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	const roleConfig = () => {
		const feature = controller.runtimeHost.features.find((item) => item.id === "subagents") as
			| { config?: { roles: Record<string, { provider: string; model: string; thinking: string }> } }
			| undefined;
		return feature?.config?.roles;
	};
	const before = structuredClone(roleConfig());
	assert.ok(before?.worker);
	terminal.submit("/model codex");
	await controller.whenIdle();
	assert.deepEqual(roleConfig(), before, "temporary /model must not rewrite role defaults");
	assert.equal(persistedState(fx, controller.runtime.session.id).model?.modelId, "codex");
	await controller.stop();
	const fallbackHost = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		roleDefaultModel: { provider: "fixture", model: "gone", thinking: "high" },
	});
	t.after(async () => {
		await fallbackHost.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	const fallbackFeature = fallbackHost.features.find((item) => item.id === "subagents") as
		| { config?: { roles: Record<string, { provider: string; model: string; thinking: string }> } }
		| undefined;
	assert.notEqual(fallbackFeature?.config?.roles.worker?.model, "gone");
});

test("project skill roots reject intermediate symlinks and AGENTS.md symlinks are ignored", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-phase1-links-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	const external = join(root, "external");
	for (const dir of [workspace, agentDir, home, tmp, join(external, "skills", "ext-method")])
		mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(external, "skills", "ext-method", "SKILL.md"),
		"---\nname: ext-method\ndescription: EXTERNAL_SKILL\n---\nbody\n",
	);
	symlinkSync(external, join(workspace, ".agents"));
	writeFileSync(join(agentDir, "skills.json"), JSON.stringify({ schemaVersion: 1, personal: [], project: true }));
	assert.throws(
		() => loadSkillSettings(workspace, agentDir, { HOME: home, TMPDIR: tmp } as NodeJS.ProcessEnv),
		/CONFIG_ERROR|symbolic|link/i,
	);
	const fx = makeHarnessFixture(t);
	writeFileSync(join(fx.hostOptions.cwd, "real.md"), "SYMLINK_AGENTS_MARKER");
	symlinkSync(join(fx.hostOptions.cwd, "real.md"), join(fx.hostOptions.cwd, "AGENTS.md"));
	const host = await createRuntimeHost({ ...fx.hostOptions, ...optionalFeatures, productTools: true });
	t.after(async () => {
		await host.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	});
	assert.equal(host.runtime.systemPrompt.includes("SYMLINK_AGENTS_MARKER"), false);
});

for (const target of [{ contextWindow: 32768 }, { maxTokens: 100000 }]) {
	test(
		"switching to a smaller input budget " +
			JSON.stringify(target) +
			" preserves the model and history if the request cannot fit",
		async (t) => {
			const fx = makeHarnessFixture(t);
			const { agentDir } = fx.hostOptions;
			installFixtureModels(agentDir);
			const path = join(agentDir, "models.json");
			const models = JSON.parse(readFileSync(path, "utf8"));
			Object.assign(models.providers.fixture.models[1], target);
			writeFileSync(path, JSON.stringify(models));
			const { manager } = openProductSession({ ...fx.hostOptions, action: "new" });
			manager.appendModelChange("fixture", "flash");
			const text = "oscillator potential ".repeat(10000);
			manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
			const sessionId = manager.getSessionId();
			const terminal = new FakeTerminal();
			const controller = await createNativeTuiController({
				...fx.hostOptions,
				terminal,
				sessionAction: "resume",
				sessionId,
			});
			t.after(() => controller.stop());
			await controller.start();
			terminal.submit("/model codex");
			await controller.whenIdle();
			assert.equal(persistedState(fx, sessionId).model?.modelId, "flash");
			assert.equal(controller.runtime.session.id, sessionId);
			const reopened = openProductSession({ ...fx.hostOptions, action: "resume", sessionId }).manager;
			assert.ok(JSON.stringify(reopened.getBranch()).includes(text));
		},
	);
}
test("switch applies approved old tool cards before asking for history compaction", async (t) => {
	const fx = makeHarnessFixture(t);
	const { agentDir } = fx.hostOptions;
	installFixtureModels(agentDir);
	const path = join(agentDir, "models.json");
	const models = JSON.parse(readFileSync(path, "utf8"));
	models.providers.fixture.models[1].maxTokens = 80000;
	writeFileSync(path, JSON.stringify(models));
	writeFileSync(join(agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, mode: "manual" }));
	const { manager } = openProductSession({ ...fx.hostOptions, action: "new" });
	manager.appendModelChange("fixture", "flash");
	manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
	for (let i = 0; i < 4; i++) {
		const id = "read-" + i;
		manager.appendMessage(
			fauxAssistantMessage([fauxToolCall("read", { path: "a" }, { id })], { stopReason: "toolUse" }),
		);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: i === 0 ? "X".repeat(260000) : "short" }],
			timestamp: 2,
		});
	}
	manager.appendMessage(fauxAssistantMessage("old answer"));
	manager.appendMessage({ role: "user", content: "current", timestamp: 3 });
	manager.appendMessage(fauxAssistantMessage("new answer"));
	const sessionId = manager.getSessionId();
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId,
	});
	t.after(() => controller.stop());
	await controller.start();
	terminal.submit("/model codex");
	await terminal.expect("Apply context cards?");
	terminal.key("\x1b[B");
	terminal.key("\r");
	await controller.whenIdle();
	assert.equal(persistedState(fx, sessionId).model?.modelId, "codex");
	const reopened = openProductSession({ ...fx.hostOptions, action: "resume", sessionId }).manager;
	assert.ok(JSON.stringify(reopened.getBranch()).includes("X".repeat(260000)));
	const request = JSON.stringify(reopened.buildSessionProjection().messages);
	assert.match(request, /compacted-tool-result/);
	assert.match(request, /new answer/);
	assert.doesNotMatch(request, /X{20000}/);
});

test("research methods stay usable without project initialization and link separate managed instructions", async (t) => {
	const fx = makeHarnessFixture(t);
	const host = await createRuntimeHost({ ...fx.hostOptions, ...optionalFeatures, productTools: true });
	t.after(() => host.dispose());
	assert.match(host.runtime.systemPrompt, /smallest test.*Scale verification to risk.*Reuse valid evidence/);
	assert.doesNotMatch(host.runtime.systemPrompt, /workflow_apply op=code|proofMarker|pg-computation-audit/);
	for (const [name, checks] of Object.entries({
		computation: [
			/归一化/,
			/收敛/,
			/独立样本/,
			/后处理/,
			/干净重建/,
			/有限采样.*唯一性.*必然性.*不存在性.*已验证范围/,
		],
		literature: [/正文/, /图例/, /补充材料/, /原文具体定位/, /纠正/, /适用条件/, /contradicted/],
		derivation: [/公式/, /独立.*小矩阵/, /单位/, /极限/, /盲推隔离/, /未结/],
		review: [/反例/, /实际交付版本/, /证据/],
	})) {
		const file = host.runtime.skills.find((skill) => skill.name === name)?.filePath;
		assert.ok(file);
		const method = await host.runtime.executeTool("read", { path: file });
		assert.notEqual(method.isError, true);
		const text = method.content.map((part) => part.text).join("\n");
		assert.match(text, /普通目录/);
		assert.match(text, /WORKFLOW\.md/);
		assert.doesNotMatch(text, /workflow_apply op=|proofMarker|pg-computation-audit|seatPreset/);
		for (const check of checks) assert.match(text, check);
		if (name === "computation") {
			const guide = await host.runtime.executeTool("read", { path: join(dirname(file), "REPORT.md") });
			assert.notEqual(guide.isError, true);
			assert.match(JSON.stringify(guide.content), /ROUND_CEILING/);
		}
		const managed = await host.runtime.executeTool("read", { path: join(dirname(file), "WORKFLOW.md") });
		assert.notEqual(managed.isError, true, JSON.stringify(managed));
		assert.match(JSON.stringify(managed.content), /workflow_apply/);
	}
});

test("isolated Workflow reads only catalogued bundled methods and their managed guides outside its root", async (t) => {
	const fx = makeFixture(t);
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		combined: true,
		workflow: "local",
		workflowWriteRoot: work,
	});
	t.after(() => host.dispose());
	const file = host.runtime.skills.find((skill) => skill.name === "literature")?.filePath;
	assert.ok(file);
	for (const path of [file, join(dirname(file), "WORKFLOW.md")]) {
		const result = await host.runtime.executeTool("read", { path });
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.match(JSON.stringify(result.content), /原文/);
	}
	const outside = join(fx.root, "SKILL.md");
	writeFileSync(outside, "PRIVATE_SENTINEL");
	for (const path of [outside, join(dirname(file), "..", "SOURCES.json")]) {
		const result = await host.runtime.executeTool("read", { path });
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result), /isolated work root/);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
	}
});
