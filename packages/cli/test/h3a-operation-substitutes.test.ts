import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PermissionPort, ToolApprovalPort } from "@physgo/contracts";
import { createRuntime } from "@physgo/runtime";
import {
	createH3aFixture,
	createH3aManualConfirmPort,
	type H3aApplyReceipt,
	type H3aConfirmDecision,
	type H3aConfirmPort,
	type H3aConfirmRequest,
	type H3aFaultStage,
	type H3aFixture,
	H3aProjectStore,
} from "./fixtures/h3a-synthetic.ts";

function makeBase(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	for (const dir of [workspace, agentDir]) mkdirSync(dir, { recursive: true });
	return { root, workspace, agentDir, fixtureBase: join(root, "fixture") };
}

function createScriptedConfirmPort(initial: H3aConfirmDecision = "confirmed") {
	let decision: H3aConfirmDecision = initial;
	const requests: H3aConfirmRequest[] = [];
	const port: H3aConfirmPort = {
		async request(request) {
			requests.push(request);
			return { requestId: request.requestId, decision };
		},
	};
	return {
		port,
		requests,
		setDecision(value: H3aConfirmDecision) {
			decision = value;
		},
	};
}

type ToolMode = "allow" | "ask" | "deny";

async function createHarness(
	fx: ReturnType<typeof makeBase>,
	fixture: H3aFixture,
	options: {
		readonly modes?: Record<string, ToolMode>;
		readonly approvalStatus?: "approved" | "denied" | "cancelled" | "unavailable";
		readonly sessionManager?: SessionManager;
	} = {},
) {
	const modes: Record<string, ToolMode> = {
		fixture_read: "allow",
		fixture_apply: "allow",
		fixture_nested: "allow",
		...options.modes,
	};
	const approvalStatus = options.approvalStatus ?? "approved";
	let permissionCalls = 0;
	let approvalCalls = 0;
	const permissionPort: PermissionPort = {
		decide(request) {
			permissionCalls += 1;
			const mode = modes[request.toolName] ?? "allow";
			if (mode === "allow") return { action: "allow" };
			if (mode === "deny") {
				return { action: "deny", code: "H3A_PERMISSION_DENIED", reason: "synthetic permission denied" };
			}
			return {
				action: "ask",
				code: "H3A_PERMISSION_ASK",
				reason: "synthetic one-time approval",
				approval: {
					requestId: `approval-${request.toolCallId}`,
					toolCallId: request.toolCallId,
					toolName: request.toolName,
					title: `Approve ${request.toolName}`,
				},
			};
		},
	};
	const approvalPort: ToolApprovalPort = {
		async requestApproval(request) {
			approvalCalls += 1;
			return { requestId: request.requestId, status: approvalStatus };
		},
	};
	const runtime = await createRuntime({
		cwd: fx.workspace,
		agentDir: fx.agentDir,
		features: [fixture.feature],
		permissionPort,
		approvalPort,
		sandboxPort: {
			prepare() {
				return {
					action: "allow",
					context: {
						mode: "workspace-write",
						workspace: fx.workspace,
						writableRoots: [fx.workspace, fixture.store.projectDir],
					},
				};
			},
		},
		session: {
			tools: ["fixture_read", "fixture_apply", "fixture_nested"],
			...(options.sessionManager === undefined ? {} : { sessionManager: options.sessionManager }),
		},
	});
	return {
		runtime,
		setMode(tool: string, mode: ToolMode) {
			modes[tool] = mode;
		},
		get permissionCalls() {
			return permissionCalls;
		},
		get approvalCalls() {
			return approvalCalls;
		},
	};
}

function snapshotTree(root: string): Map<string, string> {
	const files = new Map<string, string>();
	const visit = (dir: string, prefix: string): void => {
		for (const name of readdirSync(dir).sort()) {
			const full = join(dir, name);
			const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
			const st = statSync(full);
			if (st.isDirectory()) visit(full, rel);
			else files.set(rel, readFileSync(full).toString("base64"));
		}
	};
	visit(root, "");
	return files;
}

function applyArgs(recordId: string, outcome: "negative" | "inconclusive" | "positive" = "negative") {
	return {
		op: "add_record" as const,
		recordId,
		outcome,
		value: -1.25,
		summary: `synthetic ${outcome} result ${recordId}`,
	};
}

test("H3a G01: legal read direct/nested is side-effect free; out-of-bounds and wrong-source/forged calls fail closed", async () => {
	const fx = makeBase("h3a-g01");
	const confirm = createScriptedConfirmPort("confirmed");
	const fixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: confirm.port });
	const h = await createHarness(fx, fixture);
	const before = snapshotTree(fixture.store.projectDir);
	const permissionBefore = h.permissionCalls;
	try {
		const direct = await h.runtime.executeTool("fixture_read", { path: "state.json" });
		assert.notEqual(direct.isError, true);
		assert.match(JSON.stringify(direct.content), /rec-protected-1/);
		const nested = await h.runtime.executeTool("fixture_nested", {
			target: "fixture_read",
			args: { path: "state.json" },
		});
		assert.notEqual(nested.isError, true);
		assert.equal(JSON.stringify(nested.details).includes('"via":"fixture_nested"'), true);
		assert.deepEqual(snapshotTree(fixture.store.projectDir), before);
		assert.equal(fixture.stats.readHandlerCalls, 2);
		assert.equal(fixture.stats.processSpawns, 0);
		assert.equal(fixture.stats.networkCalls, 0);

		const escaped = await h.runtime.executeTool("fixture_read", { path: "../protected/protected-record.json" });
		assert.equal(escaped.isError, true);
		assert.match(JSON.stringify(escaped), /OUT_OF_BOUNDS/);
		const forged = await h.runtime.executeTool("fixture_read", { path: "state.json", approved: true });
		assert.equal(forged.isError, true);
		assert.match(JSON.stringify(forged), /INVALID_INPUT/);
		const permissionBeforeUnknown = h.permissionCalls;
		const unknown = await h.runtime.executeTool("workflow_read", { path: "state.json" });
		assert.equal(unknown.isError, true);
		assert.match(JSON.stringify(unknown), /UNKNOWN_TOOL|unregistered/i);
		assert.equal(h.permissionCalls, permissionBeforeUnknown);
		assert.ok(h.permissionCalls > permissionBefore);
		assert.deepEqual(snapshotTree(fixture.store.projectDir), before);
	} finally {
		await h.runtime.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3a G02/G03: permission/approval/cancel/abort stop before handler or content confirm with zero writes", async () => {
	const fx = makeBase("h3a-g02");
	const confirm = createScriptedConfirmPort("confirmed");
	const fixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: confirm.port });
	const h = await createHarness(fx, fixture, { modes: { fixture_apply: "deny" } });
	const before = snapshotTree(fixture.store.projectDir);
	try {
		const denied = await h.runtime.executeTool("fixture_apply", applyArgs("r-denied"));
		assert.equal(denied.isError, true);
		assert.match(JSON.stringify(denied), /synthetic permission denied/);
		assert.equal(fixture.stats.applyHandlerCalls, 0);
		const nestedDenied = await h.runtime.executeTool("fixture_nested", {
			target: "fixture_apply",
			args: applyArgs("r-nested-denied"),
		});
		assert.equal(nestedDenied.isError, true);
		assert.equal(fixture.stats.applyHandlerCalls, 0);
		assert.deepEqual(snapshotTree(fixture.store.projectDir), before);

		h.setMode("fixture_apply", "ask");
		const noApprovalConfirm = createScriptedConfirmPort("confirmed");
		void noApprovalConfirm;
		await h.runtime.dispose();
		const deniedByApproval = createH3aFixture({
			baseDir: join(fx.root, "fixture-unavailable"),
			confirmPort: confirm.port,
		});
		const hUnavailable = await createHarness(fx, deniedByApproval, {
			modes: { fixture_apply: "ask" },
			approvalStatus: "unavailable",
		});
		const beforeUnavailable = snapshotTree(deniedByApproval.store.projectDir);
		try {
			const unavailable = await hUnavailable.runtime.executeTool("fixture_apply", applyArgs("r-unavailable"));
			assert.equal(unavailable.isError, true);
			assert.equal(deniedByApproval.stats.applyHandlerCalls, 0);
			assert.equal(deniedByApproval.stats.contentConfirmCalls, 0);
			assert.deepEqual(snapshotTree(deniedByApproval.store.projectDir), beforeUnavailable);
		} finally {
			await hUnavailable.runtime.dispose();
		}

		const cancelFixture = createH3aFixture({ baseDir: join(fx.root, "fixture-cancel"), confirmPort: confirm.port });
		confirm.setDecision("cancelled");
		const hCancel = await createHarness(fx, cancelFixture, { modes: { fixture_apply: "ask" } });
		const beforeCancel = snapshotTree(cancelFixture.store.projectDir);
		try {
			const cancelled = await hCancel.runtime.executeTool("fixture_apply", applyArgs("r-cancelled"));
			assert.equal(cancelled.isError, true);
			assert.match(JSON.stringify(cancelled), /CONTENT_NOT_CONFIRMED/);
			assert.equal(cancelFixture.stats.applyHandlerCalls, 1);
			assert.equal(hCancel.approvalCalls, 1);
			assert.equal(cancelFixture.stats.previewCalls, 1);
			assert.equal(cancelFixture.stats.contentConfirmCalls, 1);
			assert.equal(cancelFixture.stats.logicalCommits, 0);
			assert.deepEqual(snapshotTree(cancelFixture.store.projectDir), beforeCancel);

			const aborted = await hCancel.runtime.executeTool("fixture_apply", applyArgs("r-aborted"), {
				signal: AbortSignal.abort(),
			});
			assert.equal(aborted.isError, true);
			assert.match(JSON.stringify(aborted), /ABORTED/);
			assert.equal(cancelFixture.stats.applyHandlerCalls, 1);
			assert.equal(cancelFixture.stats.logicalCommits, 0);
			assert.deepEqual(snapshotTree(cancelFixture.store.projectDir), beforeCancel);

			confirm.setDecision("confirmed");
			const committed = await hCancel.runtime.executeTool("fixture_apply", applyArgs("r-after-cancel"));
			assert.notEqual(committed.isError, true);
			assert.equal(hCancel.approvalCalls, 2);
			assert.equal(cancelFixture.stats.contentConfirmCalls, 2);
			assert.equal(cancelFixture.stats.logicalCommits, 1);
			assert.notEqual(confirm.requests[0]?.requestId, confirm.requests[1]?.requestId);
		} finally {
			await hCancel.runtime.dispose();
		}
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3a G04/G06: direct+nested negative record commits once per judged call; duplicate confirm and receipts do not add effects", async () => {
	const fx = makeBase("h3a-g04");
	const manual = createH3aManualConfirmPort();
	const fixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: manual.port });
	const h = await createHarness(fx, fixture, { modes: { fixture_apply: "ask" } });
	try {
		const firstPromise = h.runtime.executeTool("fixture_apply", applyArgs("r-neg-1", "negative"));
		const pendingFirst = await manual.waitForRequest(0);
		assert.equal(pendingFirst.attempts, 0);
		assert.equal(pendingFirst.confirm(), true);
		assert.equal(pendingFirst.confirm(), false);
		const first = await firstPromise;
		assert.notEqual(first.isError, true);
		assert.equal(manual.duplicateTriggersIgnored, 1);
		assert.equal(h.approvalCalls, 1);
		assert.equal(fixture.stats.contentConfirmCalls, 1);
		assert.equal(fixture.stats.logicalCommits, 1);
		const firstReceipt = (first.details as { receipt?: H3aApplyReceipt }).receipt;
		assert.ok(firstReceipt);

		const nestedPromise = h.runtime.executeTool("fixture_nested", {
			target: "fixture_apply",
			args: applyArgs("r-neg-2", "negative"),
		});
		const pendingSecond = await manual.waitForRequest(1);
		assert.equal(pendingSecond.confirm(), true);
		const nested = await nestedPromise;
		assert.notEqual(nested.isError, true);
		assert.equal(h.approvalCalls, 2);
		assert.equal(fixture.stats.contentConfirmCalls, 2);
		assert.equal(fixture.stats.logicalCommits, 2);

		const stateResult = await h.runtime.executeTool("fixture_read", { path: "state.json" });
		const state = JSON.parse(JSON.stringify(stateResult.details));
		const records = (state as { state?: { records?: { id: string; outcome: string; protected: unknown }[] } }).state
			?.records;
		assert.ok(records);
		const baseline = records.find((record) => record.id === "rec-protected-1");
		assert.deepEqual(baseline?.protected, {
			sealed: true,
			owner: "synthetic-h3a",
			labels: ["keep-a", "keep-b"],
		});
		assert.equal(records.find((record) => record.id === "r-neg-1")?.outcome, "negative");
		assert.equal(records.filter((record) => record.id === "r-neg-1").length, 1);
		assert.equal(records.filter((record) => record.id === "r-neg-2").length, 1);

		const runtimeWithManager = h.runtime;
		const generation = runtimeWithManager.session.generation;
		const sessionId = runtimeWithManager.session.id;
		assert.equal(
			fixture.reconcileApplyReceipt(firstReceipt, { currentGeneration: generation, sessionId }).status,
			"replayed",
		);
		assert.equal(
			fixture.reconcileApplyReceipt(firstReceipt, { currentGeneration: generation + 1, sessionId }).status,
			"quarantined",
		);
		assert.equal(fixture.reconcileApplyReceipt(firstReceipt, { sessionId: "other-session" }).status, "quarantined");
		const unknownReceipt = { ...firstReceipt, previewDigest: "0".repeat(64) };
		assert.equal(fixture.reconcileApplyReceipt(unknownReceipt).status, "unknown_receipt");
	} finally {
		await h.runtime.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3a G05: stale confirmation on concurrent update or session change rejects without overwrite or auto-retry", async () => {
	const fx = makeBase("h3a-g05");
	const manual = createH3aManualConfirmPort();
	const fixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: manual.port });
	const h = await createHarness(fx, fixture);
	try {
		const applyPromise = h.runtime.executeTool("fixture_apply", applyArgs("r-stale"));
		const pending = await manual.waitForRequest(0);
		const current = fixture.store.readState();
		fixture.store.replaceStateExternal({
			version: current.version + 1,
			stage: "phase-B",
			records: [
				...current.records,
				{ id: "r-external-B", outcome: "positive", value: 9, summary: "external B", protected: { sealed: true } },
			],
			tasks: current.tasks,
		});
		const externalState = fixture.store.readState();
		const beforeConfirmStateBytes = readFileSync(fixture.store.statePath, "utf8");
		assert.equal(pending.confirm(), true);
		const result = await applyPromise;
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result), /STALE_CONFIRMATION/);
		assert.equal(fixture.stats.logicalCommits, 0);
		assert.equal(fixture.stats.applyHandlerCalls, 1);
		assert.equal(fixture.stats.previewCalls, 1);
		const after = fixture.store.readState();
		assert.equal(after.baseHash, externalState.baseHash);
		assert.equal(readFileSync(fixture.store.statePath, "utf8"), beforeConfirmStateBytes);
		assert.equal(
			after.records.some((record) => record.id === "r-stale"),
			false,
		);
		assert.equal(
			after.records.some((record) => record.id === "r-external-B"),
			true,
		);
	} finally {
		await h.runtime.dispose();
		rmSync(fx.root, { recursive: true, force: true });
	}

	const fx2 = makeBase("h3a-g05-session");
	const manual2 = createH3aManualConfirmPort();
	const fixture2 = createH3aFixture({ baseDir: fx2.fixtureBase, confirmPort: manual2.port });
	const manager2 = SessionManager.inMemory(fx2.workspace);
	const harness2 = await createHarness(fx2, fixture2, { sessionManager: manager2 });
	try {
		const generationBefore = harness2.runtime.session.generation;
		const applyPromise = harness2.runtime.executeTool("fixture_apply", applyArgs("r-session-stale"));
		const pending = await manual2.waitForRequest(0);
		manager2.newSession();
		assert.ok(harness2.runtime.session.generation > generationBefore);
		assert.equal(pending.confirm(), true);
		const result = await applyPromise;
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result), /SESSION_CHANGED|SESSION_MISMATCH/);
		assert.equal(fixture2.stats.logicalCommits, 0);
		assert.equal(
			fixture2.store.readState().records.some((record) => record.id === "r-session-stale"),
			false,
		);
	} finally {
		await harness2.runtime.dispose();
		rmSync(fx2.root, { recursive: true, force: true });
	}
});

test("H3a G07: fault recovery restores complete old/new state or marks unknown and blocks further writes", async () => {
	const stages: {
		readonly stage: H3aFaultStage;
		readonly expected: string;
		readonly canWrite: boolean;
	}[] = [
		{ stage: "after-temp-write", expected: "rolled_back_old", canWrite: true },
		{ stage: "after-partial-replace", expected: "restored_old", canWrite: true },
		{ stage: "after-commit-before-receipt", expected: "kept_committed_new", canWrite: true },
		{ stage: "unrecoverable", expected: "unknown", canWrite: false },
	];
	for (const item of stages) {
		const fx = makeBase(`h3a-g07-${item.stage}`);
		const confirm = createScriptedConfirmPort("confirmed");
		const fixture = createH3aFixture({
			baseDir: fx.fixtureBase,
			confirmPort: confirm.port,
			faultStage: item.stage,
		});
		const h = await createHarness(fx, fixture);
		try {
			const oldState = fixture.store.readState();
			const oldBytes = oldState.baseHash;
			const result = await h.runtime.executeTool("fixture_apply", applyArgs(`r-${item.stage}`));
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result), /INJECTED_FAULT/);
			const restarted = new H3aProjectStore({ baseDir: fx.fixtureBase });
			const inspection = restarted.inspectRecovery();
			assert.equal(inspection.status, item.expected);
			assert.equal(inspection.canWrite, item.canWrite);
			const recovered = restarted.recover();
			assert.equal(recovered.status, item.expected);
			assert.equal(recovered.canWrite, item.canWrite);
			if (item.canWrite) {
				const state = recovered.state ?? restarted.readState();
				if (item.expected === "kept_committed_new") {
					assert.equal(
						state.records.some((record) => record.id === `r-${item.stage}`),
						true,
					);
				} else {
					assert.equal(state.baseHash, oldBytes);
					assert.equal(
						state.records.some((record) => record.id === `r-${item.stage}`),
						false,
					);
				}
			} else {
				const beforeBlocked = snapshotTree(restarted.projectDir);
				const blockedFixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: confirm.port });
				const blockedHarness = await createHarness(fx, blockedFixture);
				try {
					const blocked = await blockedHarness.runtime.executeTool("fixture_apply", applyArgs("r-blocked"));
					assert.equal(blocked.isError, true);
					assert.match(JSON.stringify(blocked), /UNKNOWN_RECOVERY_REQUIRED/);
					assert.equal(blockedFixture.stats.logicalCommits, 0);
					assert.equal(
						snapshotTree(blockedFixture.store.projectDir).get("state.json"),
						beforeBlocked.get("state.json"),
					);
				} finally {
					await blockedHarness.runtime.dispose();
				}
			}
		} finally {
			await h.runtime.dispose();
			rmSync(fx.root, { recursive: true, force: true });
		}
	}
});

test("H3a G09: dispatch timeout reconciles by dispatchId without redispatch; late receipts stop at awaiting_acceptance", async () => {
	const fx = makeBase("h3a-g09");
	const confirm = createScriptedConfirmPort("confirmed");
	const fixture = createH3aFixture({ baseDir: fx.fixtureBase, confirmPort: confirm.port });
	try {
		const first = await fixture.dispatchTask({ taskId: "task-1", stage: "phase-0", simulateTimeout: true });
		assert.equal(first.status, "timeout");
		assert.equal(first.dispatched, true);
		assert.equal(first.error, "DISPATCH_TIMEOUT");
		assert.equal(fixture.stats.dispatchCount, 1);
		const queried = await fixture.queryTask("task-1");
		assert.equal(queried?.dispatchId, first.dispatchId);
		assert.equal(queried?.status, "dispatched");

		const retry = await fixture.dispatchTask({ taskId: "task-1", stage: "phase-0" });
		assert.equal(retry.status, "existing");
		assert.equal(retry.dispatched, false);
		assert.equal(retry.dispatchId, first.dispatchId);
		assert.equal(fixture.stats.dispatchCount, 1);

		const receiptBeforeStage = await fixture.applyDispatchReceipt({
			dispatchId: first.dispatchId,
			taskId: "task-1",
			stage: "phase-0",
			result: { summary: "completed run", exitCode: 0 },
		});
		assert.equal(receiptBeforeStage.status, "awaiting_acceptance");
		assert.equal(receiptBeforeStage.accepted, false);
		assert.equal(receiptBeforeStage.awaitingAcceptance, true);
		const duplicate = await fixture.applyDispatchReceipt({
			dispatchId: first.dispatchId,
			taskId: "task-1",
			stage: "phase-0",
			result: { summary: "completed run", exitCode: 0 },
		});
		assert.equal(duplicate.status, "duplicate");
		assert.equal(duplicate.replayed, true);
		assert.equal(duplicate.accepted, false);
		assert.equal(duplicate.awaitingAcceptance, true);
		assert.equal(fixture.stats.dispatchCount, 1);

		const lateDispatch = await fixture.dispatchTask({ taskId: "task-2", stage: "phase-0", simulateTimeout: true });
		await fixture.advanceStage("phase-1");
		const late = await fixture.applyDispatchReceipt({
			dispatchId: lateDispatch.dispatchId,
			taskId: "task-2",
			stage: "phase-0",
			result: { summary: "late result" },
		});
		assert.equal(late.status, "quarantined");
		assert.equal(late.reason, "STAGE_CHANGED");
		assert.equal(late.accepted, false);
		assert.equal(fixture.store.readState().stage, "phase-1");

		const unknown = await fixture.applyDispatchReceipt({
			dispatchId: "dispatch-unknown-99",
			taskId: "task-unknown",
			stage: "phase-1",
			result: { summary: "unknown" },
		});
		assert.equal(unknown.status, "unknown_dispatch");
		assert.equal(unknown.dispatched, false);
		const oldGeneration = await fixture.applyDispatchReceipt(
			{
				dispatchId: first.dispatchId,
				taskId: "task-1",
				stage: "phase-0",
				result: { summary: "old" },
				generation: 1,
			},
			{ currentGeneration: 2 },
		);
		assert.equal(oldGeneration.status, "quarantined");
		assert.equal(oldGeneration.reason, "OLD_GENERATION");
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});
