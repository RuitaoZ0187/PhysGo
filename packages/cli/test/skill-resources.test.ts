import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "./archive/controller.ts";

class FakeTuiTerminal implements Terminal {
	columns = 120;
	rows = 30;
	inputHandler?: (data: string) => void;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		void onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

function makeSkillDir(root: string, name: string, description: string, body: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, "utf8");
	return file;
}

function makeFixture(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), `physgo cli ${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	const skillsDir = join(root, "builtin-skills");
	for (const dir of [cwd, agentDir, homeDir, tmpDir, skillsDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir, skillsDir };
}

function readOnlyHostOptions() {
	return {
		includeTodo: false,
		includeAskUser: false,
		includeBackground: false,
		includeGoal: false,
		includeCompaction: false,
		includeSubagents: false,
		includeWebResearch: false,
		probeSandbox: () => ({ ok: true as const, message: "test" }),
	};
}

test("skills: explicit built-in resources provide trusted catalog, on-demand body read and isolate external discovery", async () => {
	const fx = makeFixture("skills-host");
	const alphaFile = makeSkillDir(
		fx.skillsDir,
		"alpha-skill",
		"Alpha synthetic skill description",
		"ALPHA_BODY_SENTINEL",
	);
	makeSkillDir(fx.skillsDir, "beta-skill", "Beta synthetic skill description", "BETA_BODY_SENTINEL");
	makeSkillDir(join(fx.homeDir, ".pi", "agent", "skills"), "home-decoy", "HOME_DECOY_DESCRIPTION", "HOME_DECOY_BODY");
	makeSkillDir(join(fx.cwd, ".pi", "skills"), "project-decoy", "PROJECT_DECOY_DESCRIPTION", "PROJECT_DECOY_BODY");
	const env = { HOME: fx.homeDir, TMPDIR: fx.tmpDir };
	const host = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		builtinSkillPaths: [fx.skillsDir],
		session: { tools: ["read"] },
		...readOnlyHostOptions(),
	});
	try {
		assert.deepEqual(host.runtime.skills.map((skill) => skill.name).sort(), ["alpha-skill", "beta-skill"]);
		assert.equal(host.runtime.skillDiagnostics.length, 0);
		const alpha = host.runtime.skills.find((skill) => skill.name === "alpha-skill");
		assert.ok(alpha);
		assert.equal(realpathSync(alpha.filePath), realpathSync(alphaFile));
		assert.equal(alpha.filePath.startsWith(realpathSync(fx.skillsDir)), true);

		const prompt = host.runtime.systemPrompt;
		assert.match(prompt, /alpha-skill/);
		assert.match(prompt, /Alpha synthetic skill description/);
		assert.ok(prompt.includes(alpha.filePath));
		assert.equal(prompt.includes("ALPHA_BODY_SENTINEL"), false);
		assert.equal(prompt.includes("home-decoy"), false);
		assert.equal(prompt.includes("project-decoy"), false);
		assert.equal(prompt.includes("HOME_DECOY_DESCRIPTION"), false);

		const read = await host.runtime.executeTool("read", { path: alpha.filePath });
		assert.notEqual(read.isError, true, JSON.stringify(read));
		assert.match(JSON.stringify(read.content), /ALPHA_BODY_SENTINEL/);
	} finally {
		await host.dispose();
	}

	const disabled = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		builtinSkillPaths: [fx.skillsDir],
		skillsEnabled: false,
		session: { tools: ["read"] },
		...readOnlyHostOptions(),
	});
	try {
		assert.deepEqual(disabled.runtime.skills, []);
		const prompt = disabled.runtime.systemPrompt;
		assert.equal(prompt.includes("alpha-skill"), false);
		assert.equal(prompt.includes("Alpha synthetic skill description"), false);
		assert.equal(prompt.includes("home-decoy"), false);
	} finally {
		await disabled.dispose();
	}

	const defaultHost = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env,
		session: { tools: ["read"] },
		...readOnlyHostOptions(),
	});
	try {
		assert.deepEqual(defaultHost.runtime.skills, []);
		const prompt = defaultHost.runtime.systemPrompt;
		assert.equal(prompt.includes("alpha-skill"), false);
		assert.equal(prompt.includes("home-decoy"), false);
		assert.equal(prompt.includes("project-decoy"), false);
	} finally {
		await defaultHost.dispose();
	}

	await assert.rejects(
		() =>
			createRuntimeHost({
				cwd: fx.cwd,
				agentDir: fx.agentDir,
				homeDir: fx.homeDir,
				tmpDir: fx.tmpDir,
				env,
				builtinSkillPaths: [join(fx.root, "missing-skills")],
				session: { tools: ["read"] },
				...readOnlyHostOptions(),
			}),
		/skills:RESOURCE_ERROR.*missing-skills|Skill path does not exist/,
	);
	await assert.rejects(
		() =>
			createRuntimeHost({
				cwd: fx.cwd,
				agentDir: fx.agentDir,
				homeDir: fx.homeDir,
				tmpDir: fx.tmpDir,
				env,
				builtinSkillPaths: ["relative-skills"],
				session: { tools: ["read"] },
				...readOnlyHostOptions(),
			}),
		/skills:RESOURCE_ERROR.*absolute/,
	);
	const notMarkdown = join(fx.skillsDir, "README.txt");
	writeFileSync(notMarkdown, "not a skill", "utf8");
	await assert.rejects(
		() =>
			createRuntimeHost({
				cwd: fx.cwd,
				agentDir: fx.agentDir,
				homeDir: fx.homeDir,
				tmpDir: fx.tmpDir,
				env,
				builtinSkillPaths: [notMarkdown],
				session: { tools: ["read"] },
				...readOnlyHostOptions(),
			}),
		/skills:RESOURCE_ERROR.*not a markdown file/,
	);
	rmSync(fx.root, { recursive: true, force: true });
});

const PROVIDER = "skilllocal";
const MODEL = "demo";

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-skill",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: MODEL,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

async function startStub(): Promise<{ server: Server; port: number; requests: Record<string, unknown>[] }> {
	const requests: Record<string, unknown>[] = [];
	const server = createServer((request, response) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			requests.push(JSON.parse(raw) as Record<string, unknown>);
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.end(
				`${sseChunk({ role: "assistant", content: "skill final reply" }, null)}${sseChunk({}, "stop")}data: [DONE]\n\n`,
			);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("stub server did not bind a port");
	}
	return { server, port: address.port, requests };
}

test("skills: final provider request shows trusted catalog, preserves skills across session rebuilds and never leaks body", async () => {
	const fx = makeFixture("skills-request");
	const alphaFile = makeSkillDir(
		fx.skillsDir,
		"alpha-skill",
		"Alpha request skill description",
		"ALPHA_BODY_SENTINEL",
	);
	makeSkillDir(join(fx.homeDir, ".pi", "agent", "skills"), "home-decoy", "HOME_DECOY_DESCRIPTION", "HOME_DECOY_BODY");
	let stub: { server: Server; port: number; requests: Record<string, unknown>[] } | undefined;
	try {
		stub = await startStub();
		writeFileSync(
			join(fx.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: `http://127.0.0.1:${stub.port}/v1`,
						api: "openai-completions",
						models: [{ id: MODEL, name: "Local Skill Model" }],
					},
				},
			}),
		);
		writeFileSync(
			join(fx.agentDir, "auth.json"),
			JSON.stringify({ [PROVIDER]: { type: "api_key", key: "local-synthetic" } }),
		);
		const controller = await createNativeTuiController({
			cwd: fx.cwd,
			agentDir: fx.agentDir,
			homeDir: fx.homeDir,
			tmpDir: fx.tmpDir,
			fauxReply: "unused",
			provider: PROVIDER,
			model: MODEL,
			terminal: new FakeTuiTerminal(),
			hostOverrides: {
				builtinSkillPaths: [fx.skillsDir],
				includeSubagents: false,
				includeWebResearch: false,
				goalFeatureOptions: { autoRound: false },
			},
		});
		try {
			const initialRuntime = controller.runtime;
			assert.deepEqual(
				initialRuntime.skills.map((skill) => skill.name),
				["alpha-skill"],
			);
			await controller.submit("hello skills");
			await controller.whenIdle();
			assert.ok(stub.requests.length >= 1);
			const firstBody = stub.requests[0] as { messages?: { role?: string; content?: unknown }[]; tools?: unknown[] };
			const systemText = JSON.stringify(
				(firstBody.messages ?? []).filter((message) => message.role === "system" || message.role === "developer"),
			);
			assert.match(systemText, /You are PhysGo Agent, a research assistant for physics/);
			assert.equal(systemText.includes("coding assistant running inside pi"), false);
			assert.equal(systemText.includes("Pi documentation"), false);
			assert.match(systemText, /alpha-skill/);
			assert.match(systemText, /Alpha request skill description/);
			assert.ok(systemText.includes(realpathSync(alphaFile)));
			assert.equal(systemText.includes("ALPHA_BODY_SENTINEL"), false);
			assert.equal(systemText.includes("home-decoy"), false);
			assert.ok(JSON.stringify(firstBody.tools ?? []).includes("read"));

			await controller.submit("/new");
			const newRuntime = controller.runtime;
			assert.notEqual(newRuntime, initialRuntime);
			assert.deepEqual(
				newRuntime.skills.map((skill) => skill.name),
				["alpha-skill"],
			);
			await controller.submit("/fork");
			assert.deepEqual(
				controller.runtime.skills.map((skill) => skill.name),
				["alpha-skill"],
			);
			assert.deepEqual(
				newRuntime.skills.map((skill) => skill.name),
				["alpha-skill"],
			);
			await assert.rejects(() => initialRuntime.session.prompt("old"), /runtime is disposed/);
		} finally {
			await controller.stop();
		}
	} finally {
		if (stub !== undefined) {
			stub.server.closeAllConnections?.();
			await new Promise<void>((resolve) => stub?.server.close(() => resolve()) ?? resolve());
		}
		rmSync(fx.root, { recursive: true, force: true });
	}
});
