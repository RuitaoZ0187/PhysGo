import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { DialogRequest, DialogResult, ToolApprovalRequest, ToolResult } from "@physgo/contracts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const APPLY = "workflow_apply";
const READ = "workflow_read";
const description = "Central difference did not converge at h=1/16";
const scope = "h=1/16";
const checkPath = "work/convergence-check.json";
const recordPath = "records/R2.json";
const nextStep = "Test a finer grid after reviewing the draft plan";
const negative = { op: "record", payload: { type: "negative", phaseId: "01", description, select: true } };
const checkedNegative = {
	...negative,
	payload: {
		...negative.payload,
		units: "dimensionless",
		validity: scope,
		verified: "machine-checked",
		evidenceRefs: [checkPath],
	},
};

type Envelope = {
	readonly op: string;
	readonly ok: boolean;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly outcome: string;
	readonly result?: unknown;
	readonly error?: { readonly code: string };
};

function sha256(text: Buffer | string): string {
	return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function snapshot(root: string) {
	const paths = [
		root,
		...readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => join(entry.parentPath, entry.name)),
	];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), path);
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha256(readFileSync(path)) : null];
	});
}

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "workflow-apply-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "research");
	for (const directory of [project, agentDir, homeDir, tmpDir]) mkdirSync(directory, { recursive: true });
	seedProject(project);
	function configure(projectRoot: string) {
		writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot }));
	}
	configure(project);
	const options: RuntimeHostOptions = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		workflow: "local",
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
	};
	return { cwd, project, configure, options };
}

function writeCheck(project: string, verdict: "failed" | "passed"): void {
	const objectPath = "work/grid.txt";
	const object = "synthetic convergence results\n";
	mkdirSync(dirname(join(project, objectPath)), { recursive: true });
	writeFileSync(join(project, objectPath), object);
	writeFileSync(
		join(project, checkPath),
		JSON.stringify({
			schemaVersion: "pg-check-record-1",
			kind: "machine-check",
			verdict,
			scope,
			object: { ref: objectPath, version: sha256(object) },
			method: "grid comparison",
			output: "Checked the configured error bound.",
		}),
	);
}

function applyEnvelope(response: ToolResult, op: "record" | "save", ok: boolean): Envelope {
	assert.equal(response.isError === true, !ok, JSON.stringify(response));
	const envelope = response.details as Envelope;
	assert.partialDeepStrictEqual(envelope, {
		op,
		ok,
		readOnly: false,
		write: true,
		outcome: ok ? "committed" : "not_committed",
	});
	return envelope;
}

function assertUncommitted(response: ToolResult): void {
	assert.equal(response.isError, true, JSON.stringify(response));
	const envelope = response.details as Partial<Envelope> | undefined;
	assert.notEqual(envelope?.outcome, "committed");
}

function assertRecords(project: string, expected: string[]): void {
	assert.deepEqual(
		readdirSync(join(project, "records"))
			.filter((name) => /^R\d+\.json$/.test(name))
			.sort(),
		expected,
	);
}

function readEnvelope(response: ToolResult): unknown {
	assert.ok(!response.isError, JSON.stringify(response));
	const envelope = response.details as Envelope;
	assert.partialDeepStrictEqual(envelope, { ok: true, readOnly: true, outcome: "read_only" });
	return envelope.result;
}

test("W2 G02: denial, missing interaction and pre-cancelled calls leave the workspace untouched", async (t) => {
	const cases = [
		"permission deny",
		"approval deny",
		"no interaction",
		"approval without content interaction",
		"request pre-cancelled",
	] as const;
	for (const failure of cases) {
		await t.test(failure, async (testContext) => {
			const fx = fixture(testContext);
			const before = snapshot(fx.cwd);
			const approvals: ToolApprovalRequest[] = [];
			const decisions: DialogRequest[] = [];
			const host = await createRuntimeHost({
				...fx.options,
				...(failure === "permission deny"
					? {
							permissionPort: {
								decide: () => ({ action: "deny", code: "FIXTURE_DENY", reason: "Fixture blocked write" }),
							},
						}
					: {}),
				...(failure !== "no interaction"
					? {
							approvalPort: {
								async requestApproval(request) {
									approvals.push(request);
									return {
										requestId: request.requestId,
										status: failure === "approval deny" ? "denied" : "approved",
									};
								},
							},
						}
					: {}),
				...(failure !== "no interaction" && failure !== "approval without content interaction"
					? {
							decisionPort: {
								async request(request) {
									decisions.push(request);
									return { requestId: request.requestId, action: "approve" };
								},
							},
						}
					: {}),
			});
			testContext.after(() => host.dispose());
			assert.ok(host.runtime.tools.some((tool) => tool.name === APPLY));
			const options = failure === "request pre-cancelled" ? { signal: AbortSignal.abort() } : undefined;
			assertUncommitted(await host.runtime.executeTool(APPLY, negative, options));
			assert.equal(
				approvals.length,
				failure === "approval deny" || failure === "approval without content interaction" ? 1 : 0,
			);
			assert.deepEqual(decisions, []);
			assert.deepEqual(snapshot(fx.cwd), before);
		});
	}
});

test("W2 G02: write surface stays bounded and an execution allow still needs content confirmation", async (t) => {
	const fx = fixture(t);
	const before = snapshot(fx.cwd);
	let approvalCalls = 0;
	const decisions: DialogRequest[] = [];
	const host = await createRuntimeHost({
		...fx.options,
		permissionPort: { decide: () => ({ action: "allow" }) },
		approvalPort: {
			async requestApproval(request) {
				approvalCalls += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				decisions.push(request);
				return { requestId: request.requestId, action: "deny" };
			},
		},
	});
	t.after(() => host.dispose());
	const applyTool = host.runtime.tools.find((tool) => tool.name === APPLY);
	assert.ok(applyTool);
	const properties = applyTool.parameters.properties as { op: { enum: readonly string[] } };
	assert.ok(properties.op.enum.includes("record"));
	assert.ok(properties.op.enum.includes("save"));
	assert.ok(properties.op.enum.includes("code"));
	assert.ok(properties.op.enum.includes("manuscript"));
	assert.ok(properties.op.enum.includes("connector"));
	assert.ok(properties.op.enum.includes("run-plan"), "solo plan operations available without worker dispatch");
	for (const hidden of ["materials"] as const) {
		assert.ok(!properties.op.enum.includes(hidden), hidden);
	}
	for (const [op, payload] of [
		["connector", { connector: "overleaf", action: "push" }],
		["connector", { connector: "overleaf", action: "status" }],
		["connector", { connector: "ssh", action: "upload", alias: "lab", remotePath: "r", localPath: "x" }],
		["run-plan", { phaseId: "01", action: "dispatch" }],
	] as const) {
		assertUncommitted(await host.runtime.executeTool(APPLY, { op, payload }));
	}
	assert.equal(decisions.length, 0);
	assertUncommitted(await host.runtime.executeTool(APPLY, negative));
	assert.equal(approvalCalls, 0);
	assert.deepEqual(
		decisions.map((request) => request.kind),
		[APPLY],
	);
	assert.deepEqual(snapshot(fx.cwd), before);
});

test("W2 G03: cancelling a preview and returning its stale confirmation cannot commit", async (t) => {
	const fx = fixture(t);
	const before = snapshot(fx.cwd);
	const events: string[] = [];
	const approvals: string[] = [];
	const decisions: string[] = [];
	const host = await createRuntimeHost({
		...fx.options,
		approvalPort: {
			async requestApproval(request) {
				events.push("execution");
				approvals.push(request.requestId);
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				events.push("content");
				assert.equal(request.kind, APPLY);
				assert.match(request.body ?? "", /\bR2\b/);
				assert.deepEqual(snapshot(fx.cwd), before);
				decisions.push(request.requestId);
				return { requestId: decisions[0], action: decisions.length === 1 ? "cancel" : "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	const cancelled = applyEnvelope(await host.runtime.executeTool(APPLY, negative), "record", false);
	assert.equal(cancelled.error?.code, "USER_CANCELLED");
	assertUncommitted(await host.runtime.executeTool(APPLY, negative));
	assert.deepEqual(events, ["execution", "content", "execution", "content"]);
	assert.equal(new Set([...approvals, ...decisions]).size, 4);
	assert.deepEqual(snapshot(fx.cwd), before);
});

test("W2 G04: commit one negative result, save separately and recover the same evidence in a fresh session", async (t) => {
	const fx = fixture(t);
	writeCheck(fx.project, "failed");
	const before = snapshot(fx.cwd);
	let expectedBefore = before;
	const events: string[] = [];
	const requests: DialogRequest[] = [];
	const host = await createRuntimeHost({
		...fx.options,
		approvalPort: {
			async requestApproval(request) {
				assert.equal(request.toolName, APPLY);
				events.push("execution");
				assert.deepEqual(snapshot(fx.cwd), expectedBefore);
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				events.push("content");
				requests.push(request);
				assert.deepEqual(snapshot(fx.cwd), expectedBefore);
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	const originalSession = host.runtime.session.id;
	const recorded = applyEnvelope(await host.runtime.executeTool(APPLY, checkedNegative), "record", true);
	assert.partialDeepStrictEqual(recorded.result, {
		phaseId: "01",
		recordId: "R2",
		targetPath: recordPath,
		changed: true,
	});
	const record = JSON.parse(readFileSync(join(fx.project, recordPath), "utf8"));
	assert.partialDeepStrictEqual(record, {
		id: "R2",
		kind: "negative",
		outcome: "negative",
		description,
		validity: scope,
		units: "dimensionless",
		evidenceRefs: [checkPath],
	});
	assertRecords(fx.project, ["R1.json", "R2.json"]);
	assert.match(requests[0].body ?? "", /grid comparison/);
	assert.match(requests[0].body ?? "", /convergence-check\.json/);
	assert.match(requests[0].body ?? "", /[Pp]review digest/);

	expectedBefore = snapshot(fx.cwd);
	assert.deepEqual(events, ["execution", "content"]);
	const saved = applyEnvelope(
		await host.runtime.executeTool(APPLY, {
			op: "save",
			payload: {
				phaseId: "01",
				nextStep,
				handoff: {
					note: "R2 captures the failed convergence check.",
					nextAction: nextStep,
					resumePointer: recordPath,
				},
			},
		}),
		"save",
		true,
	);
	assert.partialDeepStrictEqual(saved.result, { phaseId: "01", changed: true });
	assert.deepEqual(events, ["execution", "content", "execution", "content"]);
	assert.notEqual(requests[0].requestId, requests[1].requestId);
	assert.deepEqual(JSON.parse(readFileSync(join(fx.project, recordPath), "utf8")), record);
	assertRecords(fx.project, ["R1.json", "R2.json"]);
	await host.dispose();

	const fresh = await createRuntimeHost({ ...fx.options, workflow: "read", session: { tools: [READ] } });
	t.after(() => fresh.dispose());
	assert.notEqual(fresh.runtime.session.id, originalSession);
	assert.ok(!fresh.runtime.tools.some((tool) => tool.name === APPLY));
	const finalTree = snapshot(fx.cwd);
	const resume = readEnvelope(await fresh.runtime.executeTool(READ, { op: "resume", payload: { phaseId: "01" } })) as {
		phase: { status: string; nextStep: string };
		handoff: string;
		results: { selected: { qualifiedId: string }[] };
	};
	assert.partialDeepStrictEqual(resume.phase, { status: "planned", nextStep });
	assert.match(resume.handoff, /R2 captures the failed convergence check/);
	assert.match(resume.handoff, /Test a finer grid/);
	const selected = resume.results.selected.filter((entry) => entry.qualifiedId === "01:R2");
	assert.equal(selected.length, 1);
	assert.partialDeepStrictEqual(selected[0], {
		qualifiedId: "01:R2",
		outcome: "negative",
		validity: scope,
		units: "dimensionless",
		recordPath,
		evidenceRefs: [checkPath],
		evidenceStatus: "failed",
	});
	assert.deepEqual(snapshot(fx.cwd), finalTree);
});

test("W2 G05: changing checked evidence or configured project after preview blocks stale writes", async (t) => {
	for (const changed of ["checked verdict", "project configuration"] as const) {
		await t.test(changed, async (testContext) => {
			const fx = fixture(testContext);
			writeCheck(fx.project, "failed");
			const other = join(fx.cwd, "other-project");
			seedProject(other);
			const before = snapshot(fx.cwd);
			let expected = before;
			let approvals = 0;
			let decisions = 0;
			const host = await createRuntimeHost({
				...fx.options,
				approvalPort: {
					async requestApproval(request) {
						approvals += 1;
						return { requestId: request.requestId, status: "approved" };
					},
				},
				decisionPort: {
					async request(request) {
						decisions += 1;
						assert.equal(request.kind, APPLY);
						assert.deepEqual(snapshot(fx.cwd), before);
						if (changed === "checked verdict") writeCheck(fx.project, "passed");
						else fx.configure(other);
						expected = snapshot(fx.cwd);
						return { requestId: request.requestId, action: "approve" };
					},
				},
			});
			testContext.after(() => host.dispose());
			const rejected = applyEnvelope(await host.runtime.executeTool(APPLY, checkedNegative), "record", false);
			assert.equal(rejected.error?.code, "CONFLICT");
			assert.equal(approvals, 1);
			assert.equal(decisions, 1);
			assert.deepEqual(snapshot(fx.cwd), expected);
			assertRecords(fx.project, ["R1.json"]);
			assertRecords(other, ["R1.json"]);
		});
	}
});

test("W2 G05: editing CONTEXT.md during record confirmation rejects the stale preview", async (t) => {
	const fx = fixture(t);
	const before = snapshot(fx.cwd);
	const context = join(fx.project, "CONTEXT.md");
	let changedTree = before;
	let decisions = 0;
	const host = await createRuntimeHost({
		...fx.options,
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				decisions += 1;
				assert.equal(request.kind, APPLY);
				assert.deepEqual(snapshot(fx.cwd), before);
				const original = readFileSync(context, "utf8");
				const edited = original.replace("Focus: 01", "Focus: researcher updated this section");
				assert.notEqual(edited, original);
				writeFileSync(context, edited);
				changedTree = snapshot(fx.cwd);
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());

	const rejected = applyEnvelope(await host.runtime.executeTool(APPLY, negative), "record", false);
	assert.equal(rejected.error?.code, "CONFLICT");
	assert.equal(decisions, 1);
	assertRecords(fx.project, ["R1.json"]);
	assert.deepEqual(snapshot(fx.cwd), changedTree);
});

test("W2 G06: an approval that arrives after the caller aborts has no effect", async (t) => {
	const fx = fixture(t);
	const before = snapshot(fx.cwd);
	const confirmation = Promise.withResolvers<DialogRequest>();
	const response = Promise.withResolvers<DialogResult>();
	const controller = new AbortController();
	const host = await createRuntimeHost({
		...fx.options,
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				confirmation.resolve(request);
				return response.promise;
			},
		},
	});
	t.after(() => host.dispose());
	const pending = host.runtime.executeTool(APPLY, negative, { signal: controller.signal });
	const request = await Promise.race([
		confirmation.promise,
		pending.then((result) => assert.fail(JSON.stringify(result))),
	]);
	assert.equal(request.kind, APPLY);
	assert.deepEqual(snapshot(fx.cwd), before);
	controller.abort();
	response.resolve({ requestId: request.requestId, action: "approve" });
	assertUncommitted(await pending);
	await setImmediate();
	assert.deepEqual(snapshot(fx.cwd), before);
});

async function modelFixture(callIds: readonly string[]) {
	const provider = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(provider.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	const replies: { toolCallId: string; isError: boolean }[] = [];
	const messages: string[] = [];
	provider.setResponses(
		callIds.flatMap((id) => [
			() => fauxAssistantMessage([fauxToolCall(APPLY, negative, { id })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				assert.ok(result?.role === "toolResult");
				replies.push({ toolCallId: result.toolCallId, isError: result.isError });
				messages.push(result.content.map((content) => (content.type === "text" ? content.text : "")).join("\n"));
				return fauxAssistantMessage("Workflow reply checked.");
			},
		]),
	);
	return { model, modelRuntime, replies, messages };
}

test("W2 G06: a repeated model tool call cannot record twice, while a new call can", async (t) => {
	const fx = fixture(t);
	const first = "workflow-negative-result";
	const second = "workflow-independent-negative-result";
	const { model, modelRuntime, replies } = await modelFixture([first, first, second]);
	let decisions = 0;
	const host = await createRuntimeHost({
		...fx.options,
		session: { ...fx.options.session, modelRuntime, model, thinkingLevel: "off" },
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				decisions += 1;
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	await host.runtime.session.prompt("Record the failed convergence check.", { origin: "direct-human" });
	assertRecords(fx.project, ["R1.json", "R2.json"]);
	const recorded = snapshot(fx.cwd);
	await host.runtime.session.prompt("The model repeats the previous call ID.", { origin: "direct-human" });
	assert.deepEqual(snapshot(fx.cwd), recorded);
	assert.equal(decisions, 1);
	await host.runtime.session.prompt("Record an independent negative result.", { origin: "direct-human" });
	assertRecords(fx.project, ["R1.json", "R2.json", "R3.json"]);
	assert.equal(decisions, 2);
	assert.deepEqual(replies, [
		{ toolCallId: first, isError: false },
		{ toolCallId: first, isError: true },
		{ toolCallId: second, isError: false },
	]);
	assert.partialDeepStrictEqual(
		readEnvelope(
			await host.runtime.executeTool(READ, {
				op: "inspect",
				payload: { target: "records", phaseId: "01", recordId: "R3" },
			}),
		),
		{
			records: [
				{
					recordPath: "records/R3.json",
					outcome: "negative",
					validity: null,
					units: null,
					evidenceStatus: "unverified",
					evidenceRefs: [],
				},
			],
		},
	);
});

test("W2 G06: a rebuilt host for the same session cannot commit a repeated call ID", async (t) => {
	for (const receiptRetained of [true, false]) {
		await t.test(receiptRetained ? "with prior tool receipt" : "without prior tool receipt", async (testContext) => {
			const fx = fixture(testContext);
			const callId = "workflow-rebuilt-host-replay";
			const sessionId = "workflow-replay-session";
			const newCallId = "workflow-rebuilt-host-fresh-call";
			const { model, modelRuntime, replies, messages } = await modelFixture([callId, callId, newCallId]);
			const sessionsDir = join(fx.options.agentDir, "sessions");
			mkdirSync(sessionsDir);
			let decisions = 0;

			async function openHost(sessionManager: SessionManager, initialSessionGeneration: number) {
				const host = await createRuntimeHost({
					...fx.options,
					initialSessionGeneration,
					session: { ...fx.options.session, model, modelRuntime, sessionManager, thinkingLevel: "off" },
					approvalPort: {
						async requestApproval(request) {
							return { requestId: request.requestId, status: "approved" };
						},
					},
					decisionPort: {
						async request(request) {
							decisions += 1;
							return { requestId: request.requestId, action: "approve" };
						},
					},
				});
				testContext.after(() => host.dispose());
				assert.equal(host.runtime.session.id, sessionId);
				return host;
			}

			const manager = SessionManager.create(fx.cwd, sessionsDir, { id: sessionId });
			const first = await openHost(manager, 1);
			await first.runtime.session.prompt("Record the negative result.", { origin: "direct-human" });
			assertRecords(fx.project, ["R1.json", "R2.json"]);
			assert.equal(decisions, 1);
			assert.deepEqual(replies, [{ toolCallId: callId, isError: false }]);
			const committed = snapshot(fx.cwd);
			const sessionFile = manager.getSessionFile();
			assert.ok(sessionFile);
			const generation = first.runtime.session.generation;
			await first.dispose();

			// Model the same session restored from before the tool reply was persisted.
			const reopened = receiptRetained
				? SessionManager.open(sessionFile, sessionsDir, fx.cwd)
				: SessionManager.inMemory(fx.cwd, { id: sessionId });
			const rebuilt = await openHost(reopened, generation + 1);
			assert.ok(rebuilt.runtime.session.generation > generation);
			await rebuilt.runtime.session.prompt("Repeat the same tool call after rebuilding the host.", {
				origin: "direct-human",
			});
			assertRecords(fx.project, ["R1.json", "R2.json"]);
			assert.deepEqual(snapshot(fx.cwd), committed);
			assert.equal(decisions, 1);
			assert.match(messages[1], /REPLAY_REJECTED|replay|already consumed/i);
			await rebuilt.runtime.session.prompt("Record a separate result using a new call ID.", {
				origin: "direct-human",
			});
			assertRecords(fx.project, ["R1.json", "R2.json", "R3.json"]);
			assert.equal(decisions, 2);
			assert.deepEqual(replies, [
				{ toolCallId: callId, isError: false },
				{ toolCallId: callId, isError: true },
				{ toolCallId: newCallId, isError: false },
			]);
		});
	}
});
