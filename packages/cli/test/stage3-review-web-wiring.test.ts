import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import type { WebConnectorPort } from "../../features/workflow/src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../../features/workflow/src/engine/contracts/ports.ts";
import { failResult, okRead } from "../../features/workflow/src/engine/result.ts";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import {
	LOCAL_ACTIONS,
	WORKFLOW_APPLY_TOOL_PARAMETERS,
	WORKFLOW_READ_TOOL_PARAMETERS,
} from "../../features/workflow/src/host/tool-schema.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const CLOCK_NOW = "2026-12-29T10:00:00.000Z";

type Row = Record<string, any>;
type Payload = Record<string, unknown>;

interface Envelope {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string; readonly details?: Row };
	readonly warnings?: readonly string[];
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

class MockWebPort implements WebConnectorPort {
	readonly kind = "web" as const;

	disabled = false;

	readonly calls: { readonly method: string; readonly input: Row }[] = [];

	readonly failIdentifiers = new Set<string>();

	async search(input: { readonly query: string; readonly limit?: number; readonly source?: string }): Promise<
		WorkflowResult<{
			readonly hits: readonly {
				readonly title: string;
				readonly authors: readonly string[];
				readonly year?: number;
				readonly venue?: string;
				readonly doi?: string;
				readonly arxiv?: string;
				readonly url?: string;
				readonly abstract?: string;
				readonly source: string;
				readonly fetchedAt: string;
			}[];
			readonly fetchedAt: string;
		}>
	> {
		this.calls.push({ method: "search", input: { ...input } });
		return okRead({
			hits: [
				{
					title: "Public synthetic hit",
					authors: ["A. Author"],
					year: 2020,
					url: "https://example.org/hit",
					source: "mock",
					fetchedAt: CLOCK_NOW,
				},
			],
			fetchedAt: CLOCK_NOW,
		});
	}

	async verifyIdentifier(input: { readonly identifier: string; readonly kind?: "doi" | "arxiv" | "url" }): Promise<
		WorkflowResult<{
			readonly identifier: string;
			readonly identifierKind: "doi" | "arxiv" | "url";
			readonly found: boolean;
			readonly title?: string;
			readonly authors?: readonly string[];
			readonly year?: number;
			readonly version?: string;
			readonly retracted?: boolean;
			readonly retractionNote?: string;
			readonly fetchedAt: string;
			readonly source: string;
		}>
	> {
		this.calls.push({ method: "verifyIdentifier", input: { ...input } });
		if (this.failIdentifiers.has(input.identifier)) {
			return failResult({ code: "IO_FAILED", message: "mock offline verification" });
		}
		return okRead({
			identifier: input.identifier,
			identifierKind: input.kind ?? "doi",
			found: true,
			title: "Public synthetic paper",
			authors: ["A. Author"],
			year: 2020,
			fetchedAt: CLOCK_NOW,
			source: "mock",
		});
	}

	async fetchUrl(input: {
		readonly url: string;
	}): Promise<WorkflowResult<{ readonly url: string; readonly content: string; readonly fetchedAt: string }>> {
		this.calls.push({ method: "fetchUrl", input: { ...input } });
		return okRead({ url: input.url, content: "public synthetic page", fetchedAt: CLOCK_NOW });
	}
}

interface ReviewFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly hosts: RuntimeHost[];
}

interface ReviewFixtureOptions {
	readonly webConfig?: boolean;
	readonly webPort?: MockWebPort | null;
}

function buildReviewFixture(t: TestContext, options: ReviewFixtureOptions = {}): ReviewFixture {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-web-wiring-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(project, "work");
	for (const directory of [cwd, project, work, join(cwd, "work"), agentDir, homeDir, tmpDir]) {
		mkdirSync(directory, { recursive: true });
	}
	seedProject(project);
	const statePath = join(project, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	const workflow = state.workflow as { nodes: Row[] };
	const node = workflow.nodes[0] as Row;
	node.status = "in_review";
	const keyInfo = node.keyInfo as Row;
	keyInfo.planState = "done";
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	mkdirSync(join(project, "phases", "01-energy", "work"), { recursive: true });
	writeFileSync(join(project, "phases", "01-energy", "work", "result.txt"), "result");
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			...(options.webConfig === false ? {} : { connectors: { web: { enabled: true } } }),
		}),
	);
	const hosts: RuntimeHost[] = [];
	t.after(async () => {
		for (const host of hosts.splice(0)) {
			try {
				await host.dispose();
			} catch {
				// synthetic fixture cleanup best effort
			}
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { root, cwd, project, agentDir, homeDir, tmpDir, hosts };
}

interface ReviewHostState {
	approvals: number;
	confirms: number;
	action: "approve" | "deny";
	onDecision: ((request: { readonly requestId: string; readonly body?: string }) => void) | null;
	readonly decisionBodies: string[];
}

interface ReviewHostHandle {
	readonly host: RuntimeHost;
	readonly state: ReviewHostState;
	applyReview(payload: Payload): Promise<ToolResult>;
	reportPath(fileName: string): string;
	readReport(fileName: string): Row;
}

async function attachReviewHost(
	_t: TestContext,
	fixture: ReviewFixture,
	options: ReviewFixtureOptions = {},
): Promise<ReviewHostHandle> {
	const web = options.webPort ?? null;
	const state: ReviewHostState = {
		approvals: 0,
		confirms: 0,
		action: "approve",
		onDecision: null,
		decisionBodies: [],
	};
	const hostOptions: RuntimeHostOptions = {
		cwd: fixture.cwd,
		agentDir: fixture.agentDir,
		homeDir: fixture.homeDir,
		tmpDir: fixture.tmpDir,
		env: {
			HOME: fixture.homeDir,
			TMPDIR: fixture.tmpDir,
			PI_CODING_AGENT_DIR: fixture.agentDir,
			PATH: "/usr/bin:/bin",
		},
		workflow: "local",
		workflowWriteRoot: join(fixture.cwd, "work"),
		...(web !== null ? { workflowConnectorPorts: { web } } : {}),
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic review web host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				state.confirms += 1;
				state.decisionBodies.push(request.body ?? "");
				state.onDecision?.(request);
				return { requestId: request.requestId, action: state.action };
			},
		},
	};
	const host = await createRuntimeHost(hostOptions);
	fixture.hosts.push(host);
	const reportPath = (fileName: string) => join(fixture.project, "phases", "01-energy", "reviews", fileName);
	return {
		host,
		state,
		applyReview(payload: Payload) {
			return host.runtime.executeTool(APPLY, { op: "review", payload: { action: "peer", ...payload } });
		},
		reportPath,
		readReport(fileName: string) {
			return JSON.parse(readFileSync(reportPath(fileName), "utf8")) as Row;
		},
	};
}

function assignmentsFor(seats: readonly string[]): Row[] {
	return seats.map((seat, index) => ({
		reviewerId: `reviewer-${index + 1}`,
		seat,
		role: seat,
	}));
}

function nodeStatus(project: string): string {
	const state = JSON.parse(readFileSync(join(project, "state", "state.json"), "utf8")) as Row;
	return ((state.workflow as Row).nodes as Row[])[0]!.status as string;
}

test("host workflow_apply review peer forwards the web port: onlineChecks verified/uncovered, advisory-only, zero leaks", async (t) => {
	const secretBody = "UNPUBLISHED_SECRET_BODY_DO_NOT_SEND";
	const localPath = "/home/exampleuser/secret/project/main.tex";
	const secretKey = "sk-synthetic-SECRET_KEY_DO_NOT_SEND";
	const web = new MockWebPort();
	web.failIdentifiers.add("10.9999/mock.offline.1");
	const fixture = buildReviewFixture(t, { webConfig: true, webPort: web });
	const h = await attachReviewHost(t, fixture, { webConfig: true, webPort: web });
	const stateBefore = readFileSync(join(fixture.project, "state", "state.json"), "utf8");
	const payload: Payload = {
		phaseId: "01",
		mode: "panel",
		seats: 3,
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 3,
		summary: "Host peer review with online verification (advisory).",
		report: "Advisory peer report with public online checks.",
		onlineChecks: [
			{
				claimId: "C1",
				identifiers: ["10.1103/PhysRevB.101.014001"],
				query: "two dimensional Ising critical exponent",
				sources: ["https://example.org/paper"],
				manuscriptExcerpt: secretBody,
				localPath,
				apiToken: secretKey,
			},
			{
				claimId: "C2",
				identifiers: ["10.9999/mock.offline.1"],
				query: "synthetic offline verification query",
				manuscriptExcerpt: secretBody,
				localPath,
				apiToken: secretKey,
			},
		],
	};
	const validation = validateApplyToolInput({ op: "review", payload: { action: "peer", ...payload } });
	assert.equal(validation.ok, true, validation.ok ? "" : validation.message);
	let webCallsAtConfirm: number | null = null;
	h.state.onDecision = () => {
		webCallsAtConfirm = web.calls.length;
	};
	const applied = envelope(await h.applyReview(payload));
	h.state.onDecision = null;
	assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 1200));
	assert.equal(applied.op, "review");
	assert.equal(applied.outcome, "committed");
	assert.equal(applied.write, true);
	assert.equal(h.state.confirms, 1);
	assert.equal(webCallsAtConfirm, 0, "preview/confirmation must make zero external web calls");
	const confirmBody = h.state.decisionBodies.at(-1) ?? "";
	assert.match(confirmBody, /onlineChecks will be verified/i);
	assert.match(confirmBody, /after confirmation/i);
	const result = applied.result as Row;
	assert.equal(result.advisory, true);
	assert.equal(result.acceptance, false);

	const stored = h.readReport("peer-panel.json");
	assert.equal(stored.advisory, true);
	assert.equal(stored.acceptance, false);
	assert.equal(stored.dispatched, false);
	assert.equal(stored.autoAccepted, false);
	assert.equal(stored.mode, "panel");
	assert.equal(stored.seatPreset, "three");
	assert.equal(stored.seats, 3);
	assert.equal(stored.quorum, 3);
	assert.equal((stored.assignments as Row[]).length, 3);
	const online = stored.onlineVerification as Row[];
	assert.equal(online.length, 2);
	const c1 = online.find((entry) => entry.claimId === "C1");
	assert.ok(c1, "C1 online entry must be persisted");
	assert.equal(c1.status, "verified");
	assert.equal(c1.found, true);
	assert.equal(typeof c1.retrievedAt, "string");
	const c1Refs = c1.evidenceRefs as string[];
	assert.ok(c1Refs.includes("10.1103/PhysRevB.101.014001"));
	assert.ok(c1Refs.includes("https://example.org/paper"));
	const c1Public = c1.publicInputs as Row;
	assert.equal(c1Public.query, "two dimensional Ising critical exponent");
	assert.deepEqual(c1Public.identifiers, ["10.1103/PhysRevB.101.014001"]);
	assert.deepEqual(c1Public.sources, ["https://example.org/paper"]);
	const c2 = online.find((entry) => entry.claimId === "C2");
	assert.ok(c2, "C2 online entry must be persisted");
	assert.equal(c2.status, "uncovered");
	assert.equal(typeof c2.found, "boolean");
	assert.match(String(c2.reason), /offline|failed|withheld/i);
	assert.equal(JSON.stringify(online).includes(secretBody), false);
	assert.equal(JSON.stringify(online).includes(localPath), false);
	assert.equal(JSON.stringify(online).includes(secretKey), false);
	assert.ok((stored.uncovered as string[]).some((item) => item.includes("C2:")));
	assert.equal(JSON.stringify(stored).includes(secretBody), false);
	assert.equal(JSON.stringify(stored).includes(localPath), false);
	assert.equal(JSON.stringify(stored).includes(secretKey), false);

	assert.ok(web.calls.length > 0, "host review onlineChecks must call the injected web port");
	const callsText = JSON.stringify(web.calls);
	assert.equal(callsText.includes(secretBody), false, "web port must never receive manuscript body");
	assert.equal(callsText.includes(localPath), false, "web port must never receive local paths");
	assert.equal(callsText.includes(secretKey), false, "web port must never receive secret material");
	assert.equal(callsText.includes("main.tex"), false);
	assert.equal(callsText.includes("project/"), false);
	assert.equal(callsText.includes("PhysGo/"), false);
	const methods = web.calls.map((call) => call.method);
	assert.ok(methods.includes("search"));
	assert.ok(methods.includes("verifyIdentifier"));
	assert.ok(methods.includes("fetchUrl"));
	const searchCall = web.calls.find((call) => call.method === "search");
	assert.equal(searchCall?.input.query, "two dimensional Ising critical exponent");
	const identifiersSent = web.calls
		.filter((call) => call.method === "verifyIdentifier")
		.map((call) => call.input.identifier);
	assert.ok(identifiersSent.includes("10.1103/PhysRevB.101.014001"));
	assert.ok(identifiersSent.includes("10.9999/mock.offline.1"));
	assert.ok(web.calls.some((call) => call.method === "fetchUrl" && call.input.url === "https://example.org/paper"));

	assert.equal(existsSync(join(fixture.project, "phases", "01-energy", "CLOSE.json")), false);
	assert.equal(existsSync(join(fixture.project, "phases", "01-energy", "REVIEW.json")), false);
	assert.equal(readFileSync(join(fixture.project, "state", "state.json"), "utf8"), stateBefore);
	assert.equal(nodeStatus(fixture.project), "in_review");
});

test("host review peer without web port or with disabled web port records onlineChecks as uncovered offline, never claims verification", async (t) => {
	const payload: Payload = {
		phaseId: "01",
		mode: "panel",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 3,
		summary: "Host peer review offline onlineChecks (advisory).",
		onlineChecks: [
			{ claimId: "N1", identifiers: ["10.1103/PhysRevB.101.014001"] },
			{ claimId: "N2", query: "public offline query should stay unavailable" },
		],
	};
	// No web port injected, web config disabled.
	const noPortFixture = buildReviewFixture(t, { webConfig: false, webPort: null });
	const noPortHost = await attachReviewHost(t, noPortFixture, { webConfig: false, webPort: null });
	const noPortStateBefore = readFileSync(join(noPortFixture.project, "state", "state.json"), "utf8");
	const noPort = envelope(await noPortHost.applyReview(payload));
	assert.equal(noPort.ok, true, JSON.stringify(noPort).slice(0, 1200));
	assert.equal(noPort.outcome, "committed");
	assert.equal(noPortHost.state.confirms, 1);
	const noPortResult = noPort.result as Row;
	assert.equal(noPortResult.advisory, true);
	assert.equal(noPortResult.acceptance, false);
	const noPortStored = noPortHost.readReport("peer-panel.json");
	assert.equal(noPortStored.advisory, true);
	assert.equal(noPortStored.acceptance, false);
	const noPortOnline = noPortStored.onlineVerification as Row[];
	assert.equal(noPortOnline.length, 2);
	for (const entry of noPortOnline) {
		assert.equal(entry.status, "uncovered");
		assert.equal(entry.found, false);
		assert.match(String(entry.reason), /unavailable|offline/i);
	}
	assert.ok((noPortStored.uncovered as string[]).some((item) => item.includes("N1:")));
	assert.ok((noPortStored.uncovered as string[]).some((item) => item.includes("N2:")));
	assert.equal(existsSync(join(noPortFixture.project, "phases", "01-energy", "CLOSE.json")), false);
	assert.equal(existsSync(join(noPortFixture.project, "phases", "01-energy", "REVIEW.json")), false);
	assert.equal(readFileSync(join(noPortFixture.project, "state", "state.json"), "utf8"), noPortStateBefore);
	assert.equal(nodeStatus(noPortFixture.project), "in_review");

	// Disabled web port: zero calls, uncovered with disabled reason, confirmation gate intact.
	const disabledWeb = new MockWebPort();
	disabledWeb.disabled = true;
	const disabledFixture = buildReviewFixture(t, { webConfig: true, webPort: disabledWeb });
	const disabledHost = await attachReviewHost(t, disabledFixture, { webConfig: true, webPort: disabledWeb });
	const disabledStateBefore = readFileSync(join(disabledFixture.project, "state", "state.json"), "utf8");
	const disabled = envelope(await disabledHost.applyReview(payload));
	assert.equal(disabled.ok, true, JSON.stringify(disabled).slice(0, 1200));
	assert.equal(disabled.outcome, "committed");
	assert.equal(disabledHost.state.confirms, 1);
	const disabledStored = disabledHost.readReport("peer-panel.json");
	const disabledOnline = disabledStored.onlineVerification as Row[];
	assert.equal(disabledOnline.length, 2);
	for (const entry of disabledOnline) {
		assert.equal(entry.status, "uncovered");
		assert.equal(entry.found, false);
		assert.match(String(entry.reason), /disabled|unavailable|offline/i);
	}
	assert.equal(disabledWeb.calls.length, 0, "disabled web port must not be called");
	assert.equal(disabledStored.advisory, true);
	assert.equal(disabledStored.acceptance, false);
	assert.equal(existsSync(join(disabledFixture.project, "phases", "01-energy", "CLOSE.json")), false);
	assert.equal(existsSync(join(disabledFixture.project, "phases", "01-energy", "REVIEW.json")), false);
	assert.equal(readFileSync(join(disabledFixture.project, "state", "state.json"), "utf8"), disabledStateBefore);
	assert.equal(nodeStatus(disabledFixture.project), "in_review");
});

test("host review peer web config gate and confirmation timing: disabled/omitted config ignores a live port; enabled config calls web only after approval", async (t) => {
	const payload: Payload = {
		phaseId: "01",
		mode: "panel",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 3,
		summary: "Host peer web gate probe (advisory).",
		onlineChecks: [
			{
				claimId: "G1",
				identifiers: ["10.1103/PhysRevB.101.014001"],
				query: "public web gate query",
			},
		],
	};

	// Explicit connectors.web.enabled=false with a live host web port: zero calls both preview and apply.
	const explicitWeb = new MockWebPort();
	const explicitFixture = buildReviewFixture(t, { webConfig: false, webPort: explicitWeb });
	writeFileSync(
		join(explicitFixture.agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: explicitFixture.project,
			connectors: { web: { enabled: false } },
		}),
	);
	const explicitHost = await attachReviewHost(t, explicitFixture, { webConfig: false, webPort: explicitWeb });
	const explicitStateBefore = readFileSync(join(explicitFixture.project, "state", "state.json"), "utf8");
	const explicitApplied = envelope(await explicitHost.applyReview(payload));
	assert.equal(explicitApplied.ok, true, JSON.stringify(explicitApplied).slice(0, 1200));
	assert.equal(explicitApplied.outcome, "committed");
	assert.equal(explicitHost.state.confirms, 1);
	assert.equal(
		explicitWeb.calls.length,
		0,
		"connectors.web.enabled=false must ignore a live port and make zero calls",
	);
	const explicitStored = explicitHost.readReport("peer-panel.json");
	const explicitOnline = explicitStored.onlineVerification as Row[];
	assert.equal(explicitOnline.length, 1);
	assert.equal(explicitOnline[0]!.status, "uncovered");
	assert.equal(explicitOnline[0]!.found, false);
	assert.match(String(explicitOnline[0]!.reason), /unavailable|offline/i);
	assert.equal(explicitStored.advisory, true);
	assert.equal(explicitStored.acceptance, false);
	assert.equal(readFileSync(join(explicitFixture.project, "state", "state.json"), "utf8"), explicitStateBefore);
	assert.equal(nodeStatus(explicitFixture.project), "in_review");

	// Omitted connectors.web config with a live host web port: same fail-closed offline behavior.
	const omittedWeb = new MockWebPort();
	const omittedFixture = buildReviewFixture(t, { webConfig: false, webPort: omittedWeb });
	const omittedHost = await attachReviewHost(t, omittedFixture, { webConfig: false, webPort: omittedWeb });
	const omittedApplied = envelope(await omittedHost.applyReview(payload));
	assert.equal(omittedApplied.ok, true, JSON.stringify(omittedApplied).slice(0, 1200));
	assert.equal(omittedApplied.outcome, "committed");
	assert.equal(omittedHost.state.confirms, 1);
	assert.equal(omittedWeb.calls.length, 0, "missing web config must make zero external calls");
	const omittedStored = omittedHost.readReport("peer-panel.json");
	const omittedOnline = omittedStored.onlineVerification as Row[];
	assert.equal(omittedOnline.length, 1);
	assert.equal(omittedOnline[0]!.status, "uncovered");
	assert.equal(omittedOnline[0]!.found, false);
	assert.match(String(omittedOnline[0]!.reason), /unavailable|offline/i);
	assert.equal(omittedStored.advisory, true);
	assert.equal(omittedStored.acceptance, false);

	// Enabled config + live port: denied confirmation performs zero web calls; approval verifies online.
	const liveWeb = new MockWebPort();
	const liveFixture = buildReviewFixture(t, { webConfig: true, webPort: liveWeb });
	const liveHost = await attachReviewHost(t, liveFixture, { webConfig: true, webPort: liveWeb });
	const liveStateBefore = readFileSync(join(liveFixture.project, "state", "state.json"), "utf8");
	liveHost.state.action = "deny";
	const denied = envelope(await liveHost.applyReview(payload));
	assert.equal(denied.ok, false);
	assert.equal(denied.error?.code, "USER_CANCELLED");
	assert.equal(liveHost.state.confirms, 1);
	assert.equal(liveWeb.calls.length, 0, "denied confirmation must not trigger preview/apply web calls");
	assert.equal(existsSync(liveHost.reportPath("peer-panel.json")), false);
	assert.equal(readFileSync(join(liveFixture.project, "state", "state.json"), "utf8"), liveStateBefore);

	liveHost.state.action = "approve";
	let callsAtConfirm: number | null = null;
	liveHost.state.onDecision = () => {
		callsAtConfirm = liveWeb.calls.length;
	};
	const approved = envelope(await liveHost.applyReview(payload));
	liveHost.state.onDecision = null;
	assert.equal(approved.ok, true, JSON.stringify(approved).slice(0, 1200));
	assert.equal(approved.outcome, "committed");
	assert.equal(liveHost.state.confirms, 2);
	assert.equal(callsAtConfirm, 0, "preview before confirmation must make zero web calls");
	assert.ok(liveWeb.calls.length > 0, "confirmed apply must call the enabled web port");
	const confirmBody = liveHost.state.decisionBodies.at(-1) ?? "";
	assert.match(confirmBody, /onlineChecks will be verified/i);
	assert.match(confirmBody, /after confirmation/i);
	const approvedStored = liveHost.readReport("peer-panel.json");
	const approvedOnline = approvedStored.onlineVerification as Row[];
	assert.equal(approvedOnline.length, 1);
	assert.equal(approvedOnline[0]!.status, "verified");
	assert.equal(approvedOnline[0]!.found, true);
	assert.ok((approvedOnline[0]!.evidenceRefs as string[]).includes("10.1103/PhysRevB.101.014001"));
	assert.equal(approvedStored.advisory, true);
	assert.equal(approvedStored.acceptance, false);
	assert.equal(readFileSync(join(liveFixture.project, "state", "state.json"), "utf8"), liveStateBefore);
	assert.equal(nodeStatus(liveFixture.project), "in_review");
});

test("review/connector contract probes accept onlineChecks/seat fields and overleaf keys without breaking SSH keys", () => {
	const hashA = `sha256:${"a".repeat(64)}`;
	const hashB = `sha256:${"b".repeat(64)}`;
	const reviewProbes: readonly [string, Payload][] = [
		[
			"isolated seats",
			{
				action: "independent",
				mode: "peer",
				scope: "Check work/results.txt",
				topic: "finite size scaling",
				seatPreset: "three",
			},
		],
		[
			"peer seats/onlineChecks",
			{
				action: "peer",
				phaseId: "01",
				mode: "panel",
				seats: 3,
				seatCount: 3,
				assignments: assignmentsFor(["reader", "literature", "physics"]),
				quorum: 3,
				onlineChecks: [{ claimId: "C1", identifiers: ["10.1103/PhysRevB.101.014001"] }],
				summary: "probe",
			},
		],
		[
			"peer seatPreset/seatMode",
			{
				action: "peer",
				phaseId: "01",
				mode: "referee",
				seatPreset: "five",
				seatMode: "five",
				assignments: assignmentsFor(["reader", "literature", "math", "physics", "significance"]),
				quorum: 5,
				onlineChecks: ["public query probe"],
				summary: "probe",
			},
		],
		[
			"deep_review onlineChecks",
			{
				action: "deep_review",
				phaseId: "01",
				mode: "single",
				summary: "probe",
				onlineChecks: [{ claimId: "D1", identifiers: ["arXiv:2001.00001"] }],
			},
		],
		[
			"verify existing keys",
			{
				action: "verify",
				phaseId: "01",
				criteria: [{ criterion_id: "C1", criterion: "compare", evidence: ["phases/01-energy/work/result.txt"] }],
				evidence: ["phases/01-energy/work/result.txt"],
				verdict: "pass",
				planCriteria: ["C1"],
				provenance: { reviewerDispatchId: "dispatch-1", reviewMode: "new", independenceClaimed: false },
				limitations: ["coarse grid"],
				unresolved: ["recheck"],
				outcome: "conditional",
			},
		],
		["content existing keys", { action: "content", phaseId: "01", summary: "probe" }],
		["peer legacy keys", { action: "peer", phaseId: "01", mode: "referee", summary: "probe" }],
		["handoff existing keys", { action: "handoff", summary: "probe", handoff: "note" }],
		[
			"handoff pointers/text keys",
			{
				action: "handoff",
				phaseId: "01",
				pointers: ["phases/01-energy/work/result.txt"],
				text: "probe text",
				summary: "probe",
			},
		],
	];
	for (const [label, payload] of reviewProbes) {
		const checked = validateApplyToolInput({ op: "review", payload });
		assert.equal(checked.ok, true, `${label}: ${checked.ok ? "" : checked.message}`);
	}
	const reviewUnknown = validateApplyToolInput({
		op: "review",
		payload: { action: "peer", phaseId: "01", bogusField: true },
	});
	assert.equal(reviewUnknown.ok, false);
	if (!reviewUnknown.ok) {
		assert.equal(reviewUnknown.code, "INVALID_INPUT");
		assert.match(reviewUnknown.message, /bogusField/);
	}

	const projectId = "abcdefabcdefabcdefabcde7";
	const connectorProbes: readonly [string, Payload][] = [
		[
			"overleaf bind keys",
			{
				connector: "overleaf",
				action: "bind",
				projectId,
				localRoot: "project",
				rebind: true,
				label: "label",
			},
		],
		["overleaf push/pull paths", { connector: "overleaf", action: "push", paths: ["main.tex"], files: ["main.tex"] }],
		["overleaf revoke action", { connector: "overleaf", action: "revoke", projectId }],
		[
			"ssh upload existing keys",
			{
				connector: "ssh",
				action: "upload",
				alias: "lab",
				remotePath: "remote/out.txt",
				localPath: "uploads/sample.txt",
				content: "synthetic",
				planAction: "upload",
				planClass: "upload",
				summary: "probe",
				expectedEffect: "probe",
			},
		],
		[
			"ssh register/revoke readonly script keys",
			{
				connector: "ssh",
				action: "register_readonly_script",
				alias: "lab",
				scriptPath: "~/bin/check.sh",
				scriptSha256: "a".repeat(64),
				allowedArgs: ["--brief"],
				description: "probe",
				overwrite: true,
			},
		],
		[
			"ssh revoke readonly script keys",
			{ connector: "ssh", action: "revoke_readonly_script", registrationId: "sshrs-0000000000000000" },
		],
	];
	for (const [label, payload] of connectorProbes) {
		const checked = validateApplyToolInput({ op: "connector", payload });
		assert.equal(checked.ok, true, `${label}: ${checked.ok ? "" : checked.message}`);
	}
	const connectorUnknown = validateApplyToolInput({
		op: "connector",
		payload: { connector: "overleaf", action: "bind", bogusField: true },
	});
	assert.equal(connectorUnknown.ok, false);
	const connectorForbidden = validateApplyToolInput({
		op: "connector",
		payload: { connector: "ssh", action: "upload", alias: "lab", projectRoot: "/tmp/project" },
	});
	assert.equal(connectorForbidden.ok, false);
	for (const legacy of [
		{ connector: "overleaf", action: "bind", endpoint: "mock-endpoint" },
		{ connector: "overleaf", action: "bind", scopeDigest: hashA },
		{ connector: "overleaf", action: "bind", bindingFileHash: hashB },
		{ connector: "overleaf", action: "revoke", revoke: false },
	] as const) {
		const checked = validateApplyToolInput({ op: "connector", payload: legacy });
		assert.equal(checked.ok, false, `host-injected/legacy connector key must be rejected: ${JSON.stringify(legacy)}`);
		if (!checked.ok) {
			assert.equal(checked.code, "INVALID_INPUT");
			assert.match(checked.message, /unknown field/);
		}
	}

	assert.deepEqual(LOCAL_ACTIONS.review, ["independent", "verify", "content", "deep_review", "peer", "handoff"]);
	assert.ok(LOCAL_ACTIONS.connector.includes("transfer"));
	for (const action of [
		"status",
		"srvstatus",
		"read",
		"write",
		"upload",
		"download",
		"plan",
		"list_plans",
		"approve",
		"execute",
		"update_md",
		"register_readonly_script",
		"revoke_readonly_script",
		"bind",
		"unbind",
		"push",
		"pull",
		"diff",
		"revoke",
	]) {
		assert.ok(LOCAL_ACTIONS.connector?.includes(action), `connector action missing: ${action}`);
	}
	const applyDescription = WORKFLOW_APPLY_TOOL_PARAMETERS.properties.payload.description;
	assert.match(applyDescription, /Overleaf uses a 24-hex projectId/);
	assert.match(applyDescription, /git remains DISABLED/);
	assert.match(applyDescription, /session branch push grant/);
	assert.match(applyDescription, /register_readonly_script/);
	assert.match(applyDescription, /revoke_readonly_script/);
	assert.match(applyDescription, /readOnlyScripts/);
	assert.match(applyDescription, /approvalKey/);
	assert.match(applyDescription, /onlineChecks/);
	assert.match(applyDescription, /uncovered/);
	assert.match(applyDescription, /advisory acceptance:false/);
	const readDescription = WORKFLOW_READ_TOOL_PARAMETERS.properties.payload.description;
	assert.match(readDescription, /connector:"overleaf" with action status\|diff/);
	assert.match(readDescription, /Status is local only\. Diff reads the bound project remotely when requested/);
	assert.match(readDescription, /connector:"ssh" without action checks local settings only/);
	assert.match(readDescription, /status\|list_plans are local/);
	assert.match(readDescription, /srvstatus with alias is a requested live check/);
	assert.match(readDescription, /read\|readonly_script require alias/);
});
