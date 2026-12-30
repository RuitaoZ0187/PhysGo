import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { parseWorkingCheckpoint } from "@physgo/compaction";
import { createRuntime } from "@physgo/runtime";
import { prepareCheckpointNote, readCheckpointNotes, summarizeCheckpointNotes } from "../src/checkpoint-notes.ts";
import { createRuntimeHost } from "../src/host.ts";
import { collectSaveWorkSnapshot } from "../src/save-work-snapshot.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { watchRejectedInput } from "../src/working-checkpoint.ts";
import { createCheckpointModel, legacySentinel } from "./fixtures/checkpoint-model.ts";

async function fixture(
	t: TestContext,
	config: { mode: "manual" | "auto" | "off"; maxCompressions?: number } | null = { mode: "manual" },
	workflow?: { beforeApprove?: () => Promise<void> },
) {
	const root = mkdtempSync(join(tmpdir(), "checkpoint-cli-"));

	const [agentDir, homeDir, tmpDir, cwd, sessions] = ["agent", "home", "tmp", "workspace", "agent/sessions"].map(
		(name) => join(root, name),
	);
	for (const dir of [agentDir, homeDir, tmpDir, cwd, sessions]) mkdirSync(dir);
	if (config) writeFileSync(join(agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, ...config }));
	const model = await createCheckpointModel();
	const projectRoot = join(cwd, "project");
	if (workflow) {
		for (const path of [projectRoot, join(cwd, "work"), join(cwd, "library")]) mkdirSync(path);
		writeFileSync(
			join(agentDir, "workflow.json"),
			JSON.stringify({ schemaVersion: 3, projectRoot, materialsRoot: join(cwd, "library") }),
		);
	}
	let kernel: Parameters<typeof watchRejectedInput>[0];
	const open = (manager: SessionManager, selectedModel: typeof model.model = model.model) =>
		createRuntimeHost({
			onSessionReady: (session) => {
				kernel = session;
			},
			agentDir,
			homeDir,
			tmpDir,
			cwd,
			env: { HOME: homeDir, TMPDIR: tmpDir },
			probeSandbox: () => ({ ok: !!workflow, message: "isolated" }),
			...(workflow
				? {
						workflow: "local" as const,
						workflowWriteRoot: join(cwd, "work"),
						productTools: true,
						combined: true,
						includeWebResearch: false,
						includeSubagents: false,
						includeGoal: false,
						approvalPort: {
							async requestApproval(req) {
								return { requestId: req.requestId, status: "approved" as const };
							},
						},
						decisionPort: {
							async request(req) {
								await workflow.beforeApprove?.();
								return { requestId: req.requestId, action: "approve" as const };
							},
						},
					}
				: {}),
			session: {
				sessionManager: manager,
				modelRuntime: model.modelRuntime,
				model: selectedModel,
				...(workflow ? {} : { tools: ["session_recall"] }),
				settingsManager: SettingsManager.inMemory({
					compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 64 },
					retry: { enabled: false },
				}),
			},
		});
	const { manager } = openProductSession({ cwd, agentDir });
	const host = await open(manager);
	const fixture = {
		...model,
		manager,
		host,
		open,
		cwd,
		agentDir,
		get kernel() {
			return kernel;
		},
		lock: join(agentDir, "compaction.lock"),
	};
	t.after(async () => {
		try {
			await fixture.host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	return fixture;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function addMeasurements(f: Fixture, round: number) {
	f.provider.setResponses([
		fauxAssistantMessage("Measurement recorded."),
		fauxAssistantMessage(`Keep this tail ${round}`),
		(...args) => {
			assert.ok(existsSync(f.lock));
			return f.respond(...args);
		},
		f.respond,
	]);
	await f.host.runtime.session.prompt(
		"Preserve original calibration values. SAMPLE-" +
			round +
			"-RAW = " +
			(1200 + round) +
			" mK. " +
			"Synthetic calibration input. ".repeat(950),
	);
	await f.host.runtime.session.prompt(`Retain tail ${round}${" Keep the final turn unchanged.".repeat(14)}`);
}

function compactions(manager: SessionManager) {
	return manager.getBranch().filter((entry) => entry.type === "compaction");
}

function tokens(manager: SessionManager) {
	return manager.buildSessionContext().messages.reduce((sum, m) => sum + estimateTokens(m), 0);
}

async function verifyEvidence(host: Fixture["host"], round: number) {
	const recall = async (input: { op: "search"; query: string } | { op: "read"; entryId: string }) => {
		const result = await host.runtime.executeTool("session_recall", input);
		assert.notEqual(result.isError, true);
		const payload = JSON.parse(result.content.map((block) => block.text).join(""));
		assert.equal(payload.ok, true);
		return payload;
	};
	for (const sample of [1, round]) {
		const query = `SAMPLE-${sample}-RAW`;
		const { hits } = await recall({ op: "search", query });
		assert.equal(hits.length, 1);
		assert.equal(hits[0].shadowedByCompaction, true);
		const { entry } = await recall({ op: "read", entryId: hits[0].entryId });
		assert.equal(entry.untrusted, true);
		assert.equal(entry.role, "user");
		assert.ok(entry.text.includes(`${query} = ${1200 + sample} mK.`));
	}
	assert.deepEqual((await recall({ op: "search", query: "Measurement recorded: round" })).hits, []);
}

async function resumeAndFork(f: Fixture, round: number) {
	const { cwd, agentDir, manager } = f;
	const sessionId = manager.getSessionId();
	const expected = compactions(manager);
	await f.host.dispose();
	const fork = openProductSession({ cwd, agentDir, action: "fork", parentSessionId: sessionId });
	assert.notEqual(fork.sessionId, sessionId);
	assert.equal(fork.parentSessionFile, manager.getSessionFile());
	assert.deepEqual(compactions(fork.manager), expected);
	const forkHost = await f.open(fork.manager);
	try {
		await verifyEvidence(forkHost, round);
		f.provider.setResponses([fauxAssistantMessage("fork response")]);
		await forkHost.runtime.session.prompt(`FORK_ONLY_${round}`);
	} finally {
		await forkHost.dispose();
	}
	const resumed = openProductSession({ cwd, agentDir, action: "resume", sessionId });
	assert.equal(resumed.sessionId, sessionId);
	assert.deepEqual(compactions(resumed.manager), expected);
	assert.ok(!JSON.stringify(resumed.manager.getBranch()).includes("FORK_ONLY_"));
	f.manager = resumed.manager;
	f.host = await f.open(f.manager);
	await verifyEvidence(f.host, round);
}

test("ten manual Working Checkpoints maintain raw recall through resume and fork at 2, 5 and 10", async (t) => {
	const f = await fixture(t, { mode: "manual", maxCompressions: 10 });
	let previous: string | null = null;
	const ids = new Set<string>();
	for (let round = 1; round <= 10; round++) {
		await addMeasurements(f, round);
		const before = tokens(f.manager);
		const leaf = f.manager.getLeafId();
		await f.host.runtime.compact();
		assert.equal(f.checkpointPrompts.length, round);
		assert.equal(f.legacyCalls.length, 0);
		assert.equal(existsSync(f.lock), false);
		const rows = compactions(f.manager);
		assert.equal(rows.length, round);
		const row = rows.at(-1)!;
		assert.equal(row.parentId, leaf);
		const value = /数值=([\w.-]+)@(\d+)/.exec(row.summary);
		assert.ok(value);
		const raw = f.manager.getBranch().find((entry) => entry.id === value[1]);
		assert.ok(raw?.type === "message" && raw.message.role === "user");
		assert.match(JSON.stringify(raw.message.content), new RegExp(`SAMPLE-${round}-RAW`));
		const parsed = parseWorkingCheckpoint(row.summary);
		assert.ok(parsed.ok, JSON.stringify(parsed.errors));
		const details = row.details as {
			kind: string;
			checkpointId: string;
			baseCheckpointId: string | null;
			derived: boolean;
			notEvidence: boolean;
			notAuthorization: boolean;
			modelCalls: number;
			netGain: { netGainTokens: number; minimumNetGainTokens: number };
		};
		assert.equal(details.kind, "working_checkpoint");
		assert.equal(details.checkpointId, parsed.checkpoint.checkpointId);
		assert.equal(details.baseCheckpointId, previous);
		assert.equal(details.derived, true);
		assert.equal(details.notAuthorization, true);
		assert.equal(details.notEvidence, true);
		assert.equal(details.modelCalls, 1);
		assert.ok(!ids.has(details.checkpointId));
		ids.add(details.checkpointId);
		previous = details.checkpointId;
		assert.ok(details.netGain.netGainTokens > details.netGain.minimumNetGainTokens);
		const after = tokens(f.manager);
		assert.ok(before - after > 1000);
		const projection = JSON.stringify(f.manager.buildSessionContext().messages);
		assert.ok(projection.includes(`Retain tail ${round}`));
		assert.ok(!projection.includes(`SAMPLE-${round}-RAW`));
		assert.ok(f.checkpointPrompts.at(-1)?.includes(`SAMPLE-${round}-RAW`));
		const restore = [2, 5, 10].includes(round);
		if (restore) await resumeAndFork(f, round);
		t.diagnostic(
			JSON.stringify({
				round,
				before,
				after,
				commits: rows.length,
				net: details.netGain.netGainTokens,
				restore,
				legacy: f.legacyCalls.length,
			}),
		);
	}
});
test("off cancels compaction without invoking the legacy Pi summary", async (t) => {
	const f = await fixture(t, { mode: "off" });
	await addMeasurements(f, 1);
	await assert.rejects(() => f.host.runtime.compact(), /Compaction cancelled/);
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(f.checkpointPrompts.length, 0);
	assert.equal(existsSync(f.lock), false);
});

test("manual checkpoint serializes competing operations and accepts a retried human prompt once", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	const { runtime } = f.host;
	const text = "Correction: calibrate again before rounding.";
	let checked = false;
	f.provider.setResponses([
		async (...args) => {
			assert.ok(existsSync(f.lock));
			await assert.rejects(() => runtime.compact(), /compaction:BUSY/);
			await assert.rejects(() => runtime.runSessionTransition("fork", async () => {}), /sessionTransition:BUSY/);
			await assert.rejects(
				() => runtime.session.prompt(text, { origin: "direct-human" }),
				/compaction is in progress/i,
			);
			assert.ok(!JSON.stringify(f.manager.getBranch()).includes(text));
			checked = true;
			return f.respond(...args);
		},
		f.respond,
	]);
	await runtime.compact();
	assert.equal(checked, true);
	assert.equal(existsSync(f.lock), false);
	assert.equal(compactions(f.manager).length, 1);
	assert.equal(f.legacyCalls.length, 0);
	f.provider.setResponses([fauxAssistantMessage("Correction received.")]);
	await runtime.session.prompt(text, { origin: "direct-human" });
	assert.equal(
		f.manager
			.getBranch()
			.filter(
				(e) =>
					e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(text),
			).length,
		1,
	);
});

test("a new branch leaf during model generation prevents stale checkpoint commit", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	let leaf: string | undefined;
	f.provider.setResponses([
		(...args) => {
			leaf = f.manager.appendMessage({ role: "user", content: "Late measurement: 1359 mK.", timestamp: Date.now() });
			return f.respond(...args);
		},
		f.respond,
	]);
	await assert.rejects(() => f.host.runtime.compact(), /cancel|changed|stale|checkpoint/i);
	assert.ok(leaf);
	assert.equal(f.manager.getLeafId(), leaf);
	assert.equal(existsSync(f.lock), false);
	assert.equal(compactions(f.manager).length, 0);
	assert.equal(f.legacyCalls.length, 0);
});

test("user abort interrupts the checkpoint model and leaves original data available for retry", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	const before = f.manager.getLeafId();
	let cancelled = false;
	f.provider.setResponses([
		async (...args) => {
			const pending = f.respond(...args);
			await f.host.runtime.session.abort();
			cancelled = args[1]?.signal?.aborted === true;
			return pending;
		},
		f.respond,
	]);
	await assert.rejects(() => f.host.runtime.compact(), /cancel|abort|checkpoint/i);
	assert.equal(cancelled, true);
	assert.equal(f.manager.getLeafId(), before);
	assert.equal(existsSync(f.lock), false);
	assert.equal(compactions(f.manager).length, 0);
	assert.equal(f.legacyCalls.length, 0);
	f.provider.setResponses([f.respond]);
	await f.host.runtime.compact();
	assert.equal(compactions(f.manager).length, 1);
	assert.equal(existsSync(f.lock), false);
});

test("manual mode with a configured compression limit refuses the next round without invoking either model", async (t) => {
	const f = await fixture(t, { mode: "manual", maxCompressions: 4 });
	for (let round = 1; round <= 4; round++) {
		await addMeasurements(f, round);
		await f.host.runtime.compact();
	}
	await addMeasurements(f, 5);
	const before = f.manager.getLeafId();
	const calls = f.provider.state.callCount;
	await assert.rejects(() => f.host.runtime.compact(), /Compaction cancelled/);
	assert.equal(f.provider.state.callCount, calls);
	assert.equal(f.manager.getLeafId(), before);
	assert.equal(compactions(f.manager).length, 4);
	assert.equal(f.checkpointPrompts.length, 4);
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(existsSync(f.lock), false);
});

test("invalid manual checkpoint output cannot silently fall back to a Pi summary", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	const before = f.manager.getLeafId();
	const notices: string[] = [];
	f.host.runtime.events.subscribe((event) => {
		if (event.type === "command_notice" && event.command === "compaction") notices.push(event.message);
	});
	const invalid = fauxAssistantMessage("Invalid checkpoint without host metadata.");
	f.provider.setResponses([invalid, invalid, f.respond]);
	await assert.rejects(() => f.host.runtime.compact(), /Compaction cancelled/);
	assert.equal(f.provider.getPendingResponseCount(), 1);
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(f.manager.getLeafId(), before);
	assert.equal(existsSync(f.lock), false);
	assert.equal(compactions(f.manager).length, 0);
	assert.match(notices.join("\n"), /checkpoint-invalid/);
});

test("turning compaction off while the current model runs cancels a pending manual commit", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	const before = f.manager.getLeafId();
	const notices: string[] = [];
	f.host.runtime.events.subscribe((event) => {
		if (event.type === "command_notice" && event.command === "compaction") notices.push(event.message);
	});
	f.provider.setResponses([
		(...args) => {
			writeFileSync(join(f.agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, mode: "off" }));
			return f.respond(...args);
		},
		f.respond,
	]);
	await assert.rejects(() => f.host.runtime.compact(), /Compaction cancelled/);
	assert.equal(f.checkpointPrompts.length, 1);
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(f.manager.getLeafId(), before);
	assert.equal(existsSync(f.lock), false);
	assert.equal(compactions(f.manager).length, 0);
	assert.match(notices.join("\n"), /snapshot-changed/);
});

const schedule = { triggerOrigin: "auto-threshold", triggerCode: "total-pressure" } as const;
test("I1a: a bare SDK compaction trips the legacy summary sentinel", async (t) => {
	const f = await fixture(t);
	await addMeasurements(f, 1);
	await f.host.dispose();
	const bare = await createRuntime({
		cwd: f.cwd,
		agentDir: f.agentDir,
		session: {
			sessionManager: f.manager,
			model: f.model,
			modelRuntime: f.modelRuntime,
			settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 64 }, retry: { enabled: false } }),
		},
	});
	try {
		f.provider.setResponses([f.respond]);
		await assert.rejects(() => bare.compact(), new RegExp(legacySentinel));
		assert.deepEqual(f.legacyCalls, [f.model.id]);
		assert.equal(compactions(f.manager).length, 0);
	} finally {
		await bare.dispose();
	}
});

test("I1a: a smaller window crosses P at idle without explicit scheduling or config", async (t) => {
	const f = await fixture(t, null);
	await f.host.dispose();
	f.host = await f.open(f.manager, f.model2);
	const notices: string[] = [];
	f.host.runtime.events.subscribe((e) => {
		if (e.type === "command_notice" && e.command === "compaction") notices.push(e.message);
	});
	assert.equal(f.host.runtime.kernelCompactionEnabled, true);
	f.provider.setResponses([fauxAssistantMessage("Unconverged."), fauxAssistantMessage("Withdrawn."), f.respond]);
	await f.host.runtime.session.prompt(`RESIDUAL 0.17. ${"iteration ".repeat(13000)}`);
	await f.host.runtime.session.prompt(`WITHDRAW_FACT: convergence\n${"retain ".repeat(4000)}`);
	for (let i = 0; i < 100 && !compactions(f.manager).length && !notices.length; i++) await delay(10);
	const rows = compactions(f.manager);
	assert.equal(rows.length, 1, notices.join("\n"));
	const row = rows[0]!;
	assert.equal((row.details as { triggerOrigin: string }).triggerOrigin, "auto-threshold");
	assert.equal(f.checkpointPrompts.length, 1);
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(existsSync(f.lock), false);
	assert.match(JSON.stringify(f.manager.buildSessionContext()), /WITHDRAW_FACT: convergence/);
	assert.match(JSON.stringify(f.manager.getBranch()), /RESIDUAL 0.17/);
	t.diagnostic(JSON.stringify({ window: f.model2.contextWindow, before: row.tokensBefore, after: tokens(f.manager) }));
});

test("Manual and disabled modes keep rejected input editable without automatic retries", async (t) => {
	for (const mode of ["manual", "off"] as const) {
		const f = await fixture(t, { mode });
		await addMeasurements(f, 1);
		let restored = 0;
		const release = watchRejectedInput(f.kernel, () => restored++);
		const calls = f.provider.state.callCount;
		f.provider.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
			f.respond,
		]);
		await f.host.runtime.session.prompt("Keep the residual and its uncertainty.");
		release();
		assert.equal(restored, 1);
		assert.equal(f.provider.state.callCount - calls, 1);
		assert.equal(f.host.runtime.kernelCompactionEnabled, false);
		assert.equal(compactions(f.manager).length, 0);
		assert.match(JSON.stringify(f.manager.getBranch()), /Keep the residual and its uncertainty/);
	}
});

for (const stopReason of ["error", "length"] as const) {
	test(`I1a: default Working Checkpoint recovers ${stopReason} once without replaying the raw request`, async (t) => {
		const f = await fixture(t, null);
		await addMeasurements(f, 1);
		const request = `Keep uncertainty visible. ${"retain ".repeat(48)}END`;
		let retry = "";
		const calls = f.provider.state.callCount;
		f.provider.setResponses([
			stopReason === "length"
				? fauxAssistantMessage("partial", { stopReason })
				: fauxAssistantMessage("", { stopReason, errorMessage: "context_length_exceeded" }),
			f.respond,
			(context) => {
				retry = JSON.stringify(context.messages);
				return fauxAssistantMessage("Recovered with uncertainty.");
			},
		]);
		let restored = 0;
		const release = watchRejectedInput(f.kernel, () => restored++);
		await f.host.runtime.session.prompt(request);
		release();
		assert.equal(restored, 0);
		assert.equal(f.provider.state.callCount - calls, 3);
		assert.equal(compactions(f.manager).length, 1);
		assert.equal(f.checkpointPrompts.length, 1);
		assert.equal(f.legacyCalls.length, 0);
		assert.equal(existsSync(f.lock), false);
		const active = JSON.stringify(f.manager.buildSessionContext().messages);
		assert.match(active, /Recovered with uncertainty/);
		assert.equal(retry.split(request).length, 2, retry.slice(-1300));
		assert.equal(active.split(request).length, 2, active.slice(-1300));
		assert.equal(JSON.stringify(f.manager.getBranch()).split(request).length, 2);
	});
}

for (const change of ["none", "late message", "disable compaction"]) {
	test(`automatic failure preserves history without a legacy retry: ${change}`, async (t) => {
		const f = await fixture(t, { mode: "auto" });
		await addMeasurements(f, 1);
		const notices: string[] = [];
		f.host.runtime.events.subscribe((event) => {
			if (event.type === "command_notice" && event.command === "compaction") notices.push(event.message);
		});
		let expectedLeaf = f.manager.getLeafId();
		const invalid = fauxAssistantMessage("Not a checkpoint");
		f.provider.setResponses([
			invalid,
			() => {
				assert.ok(existsSync(f.lock));
				if (change === "late message")
					expectedLeaf = f.manager.appendMessage({
						role: "user",
						content: "Late calibration change",
						timestamp: Date.now(),
					});
				if (change === "disable compaction")
					writeFileSync(join(f.agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, mode: "off" }));
				return invalid;
			},
			f.respond,
		]);
		await assert.rejects(() => f.host.runtime.compact(undefined, schedule), /Compaction cancelled/);
		assert.equal(compactions(f.manager).length, 0);
		assert.equal(f.manager.getLeafId(), expectedLeaf);
		assert.equal(f.provider.getPendingResponseCount(), 1);
		assert.equal(f.legacyCalls.length, 0);
		assert.match(notices.join("\n"), change === "none" ? /checkpoint-invalid/ : /snapshot-changed/);
		assert.equal(existsSync(f.lock), false);
	});
}

for (const field of ["token", "sessionKey"]) {
	test(`checkpoint cannot commit or remove a different owner's lock after ${field} changes`, async (t) => {
		const f = await fixture(t, { mode: "auto" });
		await addMeasurements(f, 1);
		const leaf = f.manager.getLeafId();
		let replacement = "";
		f.provider.setResponses([
			(...args) => {
				replacement = JSON.stringify({
					...JSON.parse(readFileSync(f.lock, "utf8")),
					[field]: "other-synthetic-owner",
				});
				writeFileSync(f.lock, replacement);
				return f.respond(...args);
			},
		]);
		await assert.rejects(() => f.host.runtime.compact(undefined, schedule), /Compaction cancelled/);
		assert.equal(f.checkpointPrompts.length, 1);
		assert.equal(f.legacyCalls.length, 0);
		assert.equal(compactions(f.manager).length, 0);
		assert.equal(f.manager.getLeafId(), leaf);
		assert.ok(replacement);
		assert.equal(readFileSync(f.lock, "utf8"), replacement);
	});
}

test("background reference note preparation survives a mid-prep withdrawal, corrupt note files and Save Work snapshot", async (t) => {
	const f = await fixture(t, { mode: "manual", maxCompressions: 10 });
	await addMeasurements(f, 1);
	const sessionId = f.manager.getSessionId();
	// Background preparation before the user's withdrawal: derived note is prepared, not yet valid.
	const prepared = prepareCheckpointNote({
		agentDir: f.agentDir,
		sessionId,
		branch: f.manager.getBranch(),
		branchLeafId: f.manager.getLeafId(),
		model: { provider: f.model.provider, id: f.model.id },
		now: 1000,
	});
	assert.equal(prepared.ok, true);
	assert.equal(prepared.note?.status, "prepared");
	assert.equal(readCheckpointNotes(f.agentDir, sessionId).notes[0]?.status, "prepared");
	f.provider.setResponses([fauxAssistantMessage("Withdrawal acknowledged.")]);
	await f.host.runtime.session.prompt(
		"撤回早期双峰结论。WITHDRAW_FACT: early bimodal claim withdrawn; pending recheck before any conclusion.",
	);
	await addMeasurements(f, 2);
	await f.host.runtime.compact();
	assert.equal(f.checkpointPrompts.length, 1);
	assert.equal(f.legacyCalls.length, 0);
	const rows = compactions(f.manager);
	assert.equal(rows.length, 1);
	const details = rows[0]!.details as { checkpointId?: string; workingCheckpointNoteId?: string };
	assert.equal(typeof details.workingCheckpointNoteId, "string");
	assert.match(rows[0]!.summary, /early bimodal claim withdrawn/i);
	const notes = readCheckpointNotes(f.agentDir, sessionId);
	assert.equal(notes.corrupt, false);
	const old = notes.notes.find((note) => note.id === prepared.note?.id);
	assert.equal(old?.status, "stale");
	const committed = notes.notes.find((note) => note.id === details.workingCheckpointNoteId);
	assert.equal(committed?.status, "committed");
	assert.equal(committed?.checkpointId, details.checkpointId);
	assert.ok(committed?.corrections.some((item) => /早期双峰/.test(item.text)));
	assert.ok(committed?.range.lastEntryId);
	assert.equal(existsSync(join(f.cwd, "physgo", "checkpoint-notes")), false);

	const snapshot = collectSaveWorkSnapshot({
		agentDir: f.agentDir,
		workspace: f.cwd,
		projectRoot: f.cwd,
		sessionId,
		sessionManager: f.manager,
	});
	assert.equal(snapshot.workingCheckpointNotes.status, "available");
	assert.equal(snapshot.workingCheckpointNotes.committed.length, 1);
	assert.equal(snapshot.workingCheckpointNotes.prepared.length, 0);
	assert.match(JSON.stringify(snapshot.workingCheckpointNotes.committed[0]), /early bimodal claim withdrawn/i);

	// Corrupt note file: Save Work snapshot flags the range for recheck while raw entries stay intact.
	const noteDir = join(f.agentDir, "physgo", "checkpoint-notes");
	const notePath = join(noteDir, `${sessionId}.json`);
	writeFileSync(notePath, "{broken-json", "utf8");
	const corrupt = collectSaveWorkSnapshot({
		agentDir: f.agentDir,
		workspace: f.cwd,
		projectRoot: f.cwd,
		sessionId,
		sessionManager: f.manager,
	});
	assert.equal(corrupt.workingCheckpointNotes.status, "corrupt");
	assert.equal(corrupt.workingCheckpointNotes.recheckRange, true);
	assert.equal(corrupt.complete, false);
	assert.match(corrupt.warnings.join("\n"), /checkpoint notes/);
	assert.match(JSON.stringify(corrupt.main.entries), /early bimodal claim withdrawn/);
	await verifyEvidence(f.host, 2);

	// The next compaction repairs the note file (preserving the corrupt copy) and commits a fresh note.
	await addMeasurements(f, 3);
	await f.host.runtime.compact();
	const repaired = readCheckpointNotes(f.agentDir, sessionId);
	assert.equal(repaired.corrupt, false);
	assert.ok(repaired.notes.some((note) => note.status === "committed"));
	assert.ok(readdirSync(noteDir).some((name) => name.includes(`${sessionId}.json.corrupt-`)));
	assert.equal(summarizeCheckpointNotes(f.agentDir, sessionId).committed >= 1, true);
	assert.equal(f.legacyCalls.length, 0);
});

test("I1a: ten effective Working Checkpoints alternate auto/manual triggers across restart, model switch and resume/fork", async (t) => {
	const f = await fixture(t, { mode: "auto" });
	let previousCheckpoint: string | null = null;
	for (let round = 1; round <= 10; round++) {
		if (round === 6) {
			const sessionId = f.manager.getSessionId();
			await f.host.dispose();
			const resumed = openProductSession({ cwd: f.cwd, agentDir: f.agentDir, action: "resume", sessionId });
			f.manager = resumed.manager;
			f.host = await f.open(f.manager, f.model2);
		}
		await addMeasurements(f, round);
		if (round % 2 === 0) await f.host.runtime.compact();
		else
			await f.host.runtime.compact(undefined, {
				triggerOrigin: "auto-threshold",
				triggerCode: "total-pressure",
			});
		assert.equal(f.checkpointPrompts.length, round);
		assert.equal(f.legacyCalls.length, 0);
		const rows = compactions(f.manager);
		assert.equal(rows.length, round);
		const row = rows.at(-1)!;
		const details = row.details as {
			kind: string;
			checkpointId: string;
			baseCheckpointId: string | null;
			workingCheckpointNoteId?: string;
			modelCalls?: number;
		};
		assert.equal(details.kind, "working_checkpoint");
		assert.equal(details.baseCheckpointId, previousCheckpoint);
		previousCheckpoint = details.checkpointId;
		assert.equal(typeof details.workingCheckpointNoteId, "string");
		const noteSummary = summarizeCheckpointNotes(f.agentDir, f.manager.getSessionId());
		assert.equal(noteSummary.committed, round);
		assert.equal(noteSummary.latestCommitted?.checkpointId, details.checkpointId);
		assert.equal(noteSummary.prepared, 0);
		if (round >= 6) {
			const latest = readCheckpointNotes(f.agentDir, f.manager.getSessionId()).notes.find(
				(note) => note.id === details.workingCheckpointNoteId,
			);
			assert.equal(latest?.model?.id, "checkpoint-next");
		}
		const restore = [2, 5, 10].includes(round);
		if (restore) await resumeAndFork(f, round);
		t.diagnostic(
			JSON.stringify({
				round,
				trigger: round % 2 === 0 ? "manual" : "auto-threshold",
				model: round >= 6 ? "checkpoint-next" : "checkpoint-current",
				commits: rows.length,
				note: noteSummary.latestCommitted?.id,
				restore,
				legacy: f.legacyCalls.length,
			}),
		);
	}
	assert.equal(f.legacyCalls.length, 0);
	assert.equal(f.checkpointPrompts.length, 10);
	assert.equal(compactions(f.manager).length, 10);
});

test("W02 and A09: the same facts survive zero, one and multiple checkpoints, restart, damage and a save-time auto trigger", async (t) => {
	const workflow: { beforeApprove?: () => Promise<void> } = {};
	const f = await fixture(t, { mode: "auto" }, workflow);
	const sessionId = f.manager.getSessionId();
	const project = join(f.cwd, "project");
	async function call(write: boolean, op: string, params: Record<string, unknown> = {}) {
		const result = await f.host.runtime.executeTool(write ? "workflow_apply" : "workflow_read", { op, ...params });
		assert.ok(!result.isError, JSON.stringify(result.details).slice(0, 600));
		return (result.details as { result: Record<string, unknown> }).result;
	}
	await call(true, "project_init", { dir: "project", name: "Bimodal", mode: "standard" });
	const records = [
		{
			id: "basis",
			kind: "decision",
			status: "completed",
			version: 1,
			summary: "Keep calibration",
			refs: ["calibration.txt"],
		},
		{ id: "peak", kind: "decision", status: "completed", version: 1, summary: "Early peak" },
		{ id: "job", kind: "background", status: "unknown", summary: "Await confirmation" },
	];
	await call(true, "save", { payload: { records } });
	const update = [
		records[0],
		{ ...records[1], status: "withdrawn", version: 2, summary: "Early peak withdrawn" },
		records[2],
		{ id: "counter", kind: "review", status: "late", summary: "Late counterevidence" },
	];
	f.manager.appendCustomEntry("audit-records", { records: update });
	let guarded = 0;
	let original = "";
	for (const round of [0, 1, 2]) {
		if (round) {
			if (round === 2) {
				await f.host.dispose();
				f.manager = openProductSession({ cwd: f.cwd, agentDir: f.agentDir, action: "resume", sessionId }).manager;
				f.host = await f.open(f.manager, f.model2);
			}
			await addMeasurements(f, round);
			await f.host.runtime.compact();
			if (round === 2) writeFileSync(join(f.agentDir, "physgo", "checkpoint-notes", `${sessionId}.json`), "{broken");
		}
		const snap = await call(false, "save_work_snapshot");
		const main = snap.main as { entries: { customType?: string; data?: { records: unknown[] } }[] };
		const facts = main.entries.find((entry) => entry.customType === "audit-records")?.data?.records;
		assert.deepEqual(facts, update);
		assert.equal(snap.complete, round !== 2);
		if (round === 2) assert.equal((snap.workingCheckpointNotes as { recheckRange: boolean }).recheckRange, true);
		workflow.beforeApprove = async () => {
			await assert.rejects(
				f.host.runtime.compact(undefined, { triggerOrigin: "auto-threshold", triggerCode: "total-pressure" }),
				/BUSY/,
			);
			guarded++;
		};
		await call(true, "save", { payload: { records: facts } });
		workflow.beforeApprove = undefined;
		const readback = await call(false, "save_work_records");
		assert.equal(readback.count, 5);
		assert.match(JSON.stringify(readback.latest), /calibration.txt/);
		const state = JSON.parse(readFileSync(join(project, "state/state.json"), "utf8"));
		assert.deepEqual(
			state.currentSynthesis.activeDecisions.map((d: { summary: string }) => d.summary),
			["[save-work basis] Keep calibration"],
		);
		assert.equal(state.openQuestions.filter((q: { status: string }) => q.status === "open").length, 2);
		const content = readFileSync(join(project, "CONTEXT.md"), "utf8");
		if (round === 0) original = content;
		else assert.equal(content, original);
		assert.equal(compactions(f.manager).length, round);
	}
	assert.ok(guarded > 0);
	assert.equal(f.legacyCalls.length, 0);
});
