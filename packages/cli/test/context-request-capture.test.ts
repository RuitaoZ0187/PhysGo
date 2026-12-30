import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	getCurrentSystemPrompt,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { type AgentSession, ModelRuntime, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { createRuntimeHost } from "../src/host.ts";
import { latestContextRequest } from "../src/interactive/context-capture.ts";
import { contextSummary, formatTokens } from "../src/interactive/context-dashboard.ts";
import { previewSections } from "../src/interactive/context-detail.ts";
import { readContextUsageDisplay, readMainCategory } from "../src/interactive/context-usage.ts";
import { buildFooterLines, formatContextTokens } from "../src/interactive/footer.ts";
import { createContextSection } from "../src/interactive/sidebar-context.ts";
import { createInitialState, getModelMeta } from "../src/interactive/state.ts";
import { runKernelCommand } from "../src/kernel-commands.ts";
import { injectionOverlay } from "./fixtures/context-injections.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("Native Context compares the provider payload from a real runtime request and keeps the preview transient", async (t) => {
	const fx = makeHarnessFixture(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("Context fixture must stay offline"));
	const faux = fauxProvider({ api: "openai-completions", provider: "context-fixture" });
	const secret = `sk-${"providerfixture".repeat(4)}`;
	let payloadCount = 0;
	faux.setResponses([
		async (_context, options, _state, model) => {
			const payload = {
				messages: [{ role: "system", content: `Synthetic provider addition\napi_key=${secret}` }],
			};
			const discarded = { messages: [{ role: "system", content: "Discarded provider attempt" }] };
			assert.equal(await options?.onPayload?.(discarded, model), discarded);
			assert.equal(await options?.onPayload?.(payload, model), payload);
			payloadCount++;
			return fauxAssistantMessage("Synthetic response");
		},
		fauxAssistantMessage("Response without payload hook"),
	]);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	let kernel: AgentSession | undefined;
	const sessionManager = SessionManager.inMemory(fx.cwd);
	const ancestral = sessionManager.appendMessage({ role: "user", content: "Shared branch base", timestamp: 1 });
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		onSessionReady: (session) => {
			kernel = session;
		},
		session: { model: faux.getModel(), modelRuntime, sessionManager, tools: [] },
	});
	t.after(() => host.dispose());
	await host.runtime.session.prompt("Synthetic question", { origin: "direct-human" });
	await new Promise<void>((done) => setImmediate(done));
	assert.equal(payloadCount, 1);
	assert.ok(kernel);
	const captured = latestContextRequest(kernel);
	assert.equal(captured?.guard.status, "complete");
	assert.doesNotMatch(JSON.stringify(captured), new RegExp(secret));
	assert.doesNotMatch(JSON.stringify(captured), /Discarded provider attempt/);
	const capturedSession = kernel;
	const sidebar = createContextSection(() => capturedSession, fx.hostOptions.agentDir);
	const context = {
		width: 60,
		height: 20,
		focused: false,
		theme: { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text },
	};
	const rendered = sidebar.render(context).join("\n");
	assert.equal(sidebar.handleInput?.("i", context), false);
	assert.equal(sidebar.render(context).join("\n"), rendered);
	assert.equal(readContextUsageDisplay(kernel).captured, "Captured request #1 · provider compared");
	assert.doesNotMatch(rendered, /Request snapshot #1/);
	assert.match(rendered, /D Details/);
	assert.equal(sidebar.handleInput?.("d", context), true);
	const details = sidebar.render(context).join("\n");
	assert.match(details, /Request snapshot #1/);
	assert.match(details, /Capacity: U /);
	assert.match(details, /Compaction: working_checkpoint · mode auto/);
	assert.doesNotMatch(rendered, /Synthetic provider addition/);
	const display = readContextUsageDisplay(kernel, fx.hostOptions.agentDir);
	assert.equal(display.captureInfo?.id, 1);
	assert.equal(display.capacity?.engine, "working_checkpoint");
	assert.equal(display.capacity?.compactionMode, "auto");
	assert.equal(
		display.capacity?.usableTokens,
		(display.capacity?.window ?? 0) - (display.capacity?.reserveTokens ?? 0),
	);
	assert.equal(
		Math.round(display.capacity?.bodyThresholdTokens ?? 0),
		Math.round(Math.min(0.5 * (display.capacity?.usableTokens ?? 0), 250_000)),
	);
	assert.equal(
		Math.round(display.capacity?.pressureThresholdTokens ?? 0),
		Math.round(0.8 * (display.capacity?.usableTokens ?? 0)),
	);
	assert.equal(
		Math.round(display.capacity?.toolReliefThresholdTokens ?? 0),
		Math.round(0.65 * (display.capacity?.usableTokens ?? 0)),
	);
	assert.equal(display.capacity?.notes.committed, 0);
	writeFileSync(join(fx.hostOptions.agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, mode: "off" }), {
		mode: 0o600,
	});
	const disabledDisplay = readContextUsageDisplay(kernel, fx.hostOptions.agentDir);
	assert.equal(disabledDisplay.capacity?.compactionMode, "off");
	assert.match(sidebar.render(context).join("\n"), /disabled · mode off/);
	const branch = host.runtime.session.getBranch();
	const frames: string[] = [];
	const lines: string[] = [];
	await runKernelCommand(
		"/context injections",
		kernel,
		host.runtime,
		fx.hostOptions.agentDir,
		async () => assert.fail("A native injection tree must not open numbered selection dialogs"),
		(text) => lines.push(text),
		async (snapshot, request) => {
			assert.equal(request?.id, captured?.id);
			assert.equal(request?.guard.status, "complete");
			const f = injectionOverlay(snapshot, request);
			f.terminal.rows = 100;
			frames.push(f.frame());
			const row = f.render().findIndex((line) => line.includes("payload changes"));
			assert.ok(row > 0, f.frame());
			f.mouse({ type: "click", button: "left", x: 5, y: row, clickCount: 1 });
			frames.push(f.frame());
			f.abort.abort();
			await f.done;
		},
	);
	assert.match(frames[0] ?? "", /Context Injections · \[Latest Request\][\s\S]*payload changes/);
	assert.match(frames[1] ?? "", /Synthetic provider addition/);
	assert.doesNotMatch(JSON.stringify({ frames, lines, branch }), new RegExp(secret));
	assert.ok(!lines.some((line) => line.includes("Synthetic provider addition")));
	assert.deepEqual(host.runtime.session.getBranch(), branch);
	await host.runtime.navigateTree(ancestral, { summarize: false });
	assert.equal(latestContextRequest(kernel), undefined);
	await host.runtime.session.prompt("New branch question", { origin: "direct-human" });
	await new Promise<void>((done) => setImmediate(done));
	const subsequent = latestContextRequest(kernel);
	assert.equal(subsequent?.id, 2);
	assert.deepEqual(subsequent?.guard, {
		status: "incomplete",
		reason: "No provider payload was observed for this request.",
	});
	assert.doesNotMatch(JSON.stringify(subsequent), /Synthetic provider addition/);
	await host.dispose();
	assert.equal(latestContextRequest(kernel), undefined);
});

test("System Prompt details classify the native request's identity, tool list and tool rules without changing it", async (t) => {
	const fx = makeHarnessFixture(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("Context fixture must stay offline"));
	const faux = fauxProvider({ api: "openai-completions", provider: "native-surface-fixture" });
	let dispatched: string | undefined;
	faux.setResponses([
		(context) => {
			dispatched = getCurrentSystemPrompt(context.messages);
			return fauxAssistantMessage("Fixture proof result");
		},
	]);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	let kernel: AgentSession | undefined;
	const identity = "Synthetic identity.\n\n```txt\nAvailable tools:\n- read: Example only.\n```";
	const rule = "Check both boundary conditions.";
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		productTools: true,
		onSessionReady: (session) => {
			kernel = session;
		},
		systemIdentity: identity,
		features: [
			{
				id: "context-preview-fixture",
				register(ctx) {
					ctx.tools.register({
						name: "preview_fixture",
						label: "Preview fixture",
						description: "Return a synthetic proof.",
						promptSnippet: "Report a proof.",
						promptGuidelines: [rule],
						parameters: { type: "object", properties: {} },
						async execute() {
							throw new Error("Fixture must never execute");
						},
					});
				},
			},
		],
		session: { model: faux.getModel(), modelRuntime, tools: ["read", "preview_fixture"] },
	});
	t.after(() => host.dispose());
	assert.ok(kernel);
	function systemParts(owner: AgentSession) {
		const category = readMainCategory(owner, "system-prompt");
		assert.ok(category);
		return Object.fromEntries(previewSections(category).map(({ title, body }) => [title, body]));
	}
	const footer = (session: AgentSession) =>
		buildFooterLines(
			session,
			createInitialState,
			() => getModelMeta(session, () => "off", false),
			() => null,
			() => undefined,
			{ fg: (_token: string, text: string) => text } as unknown as Theme,
			160,
		)[1];
	const initialFooter = footer(kernel);
	const initial = readContextUsageDisplay(kernel);
	const estimate = initial.estimatedTokens;
	assert.ok(estimate && estimate > 0);
	assert.equal(initial.usageSource, "local-estimate");
	assert.equal(initial.capacity?.usedTokens, estimate);
	assert.ok(contextSummary(initial, estimate).startsWith(`Next · Est. ${formatTokens(estimate)} /`));
	assert.match(initialFooter, /ctx Est\. /u);
	assert.ok(initialFooter.includes(`(${formatContextTokens(estimate)}/`));
	const before = systemParts(kernel);
	await host.runtime.session.prompt("Check the synthetic limit", { origin: "direct-human" });
	const reported = kernel.getContextUsage()?.tokens;
	assert.ok(reported && reported > 0);
	assert.equal(readContextUsageDisplay(kernel).tokens, reported);
	assert.ok(footer(kernel).includes(`(${formatContextTokens(reported)}/`));
	const after = systemParts(kernel);
	for (const sections of [before, after]) {
		assert.equal(sections.Preamble, identity);
		assert.match(sections.Tools ?? "", /- read: /u);
		assert.match(sections.Tools ?? "", /- preview_fixture: Report a proof\./u);
		assert.match(sections.Rules ?? "", /Check both boundary conditions/u);
		assert.doesNotMatch(sections.Tools ?? "", /Example only|Check both/u);
	}
	assert.match(
		dispatched ?? "",
		/Available tools:\n- preview_fixture:[\s\S]+Tool rules:\n- Check both boundary conditions\./u,
	);
	const toolCategories = ["built-in-tools", "custom-tools"].flatMap((id) => {
		const category = readMainCategory(kernel!, id);
		return category ? previewSections(category) : [];
	});
	assert.match(JSON.stringify(toolCategories), /Return a synthetic proof/u);
});
