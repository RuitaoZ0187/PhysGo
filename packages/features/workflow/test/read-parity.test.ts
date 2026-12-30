import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolRegistration } from "@physgo/contracts";
import type { PgStateV1 } from "../src/engine/contracts/state.ts";
import { loadWorkflowConfig } from "../src/host/config.ts";
import { INSPECT_TARGETS } from "../src/host/contract.ts";
import type { ToolErrorEnvelope, ToolSuccessEnvelope } from "../src/host/tools.ts";
import { createWorkflowFeature } from "../src/index.ts";
import { seedProject } from "./fixture.ts";

const timestamp = "2026-12-27T00:00:00.000Z";
const firstRecord = "records/R1.json";
const statePath = "state/state.json";

function sha256(content: Buffer | string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function write(root: string, file: string, content: string): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function writeJson(root: string, file: string, value: unknown): void {
	write(root, file, JSON.stringify(value));
}

function readJson<T>(root: string, file: string): T {
	return JSON.parse(readFileSync(join(root, file), "utf8")) as T;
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

async function fixture(t: TestContext, seeded = true) {
	const root = mkdtempSync(join(tmpdir(), "workflow-read-parity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const project = join(workspace, "project");
	const compute = join(workspace, "compute");
	const agentDir = join(root, "agent");
	for (const directory of [project, compute]) mkdirSync(directory, { recursive: true });
	if (seeded) seedProject(project);
	writeJson(agentDir, "workflow.json", {
		schemaVersion: 3,
		projectRoot: project,
		computeDirs: [{ id: "local", path: compute }],
	});

	const registered: ToolRegistration[] = [];
	const sessionId = "workflow-read-parity";
	const unavailable = () => {
		throw new Error("Unexpected host side effect");
	};
	const noChange = () => () => {};
	await createWorkflowFeature({ agentDir, workspace }).register({
		session: {
			id: sessionId,
			cwd: workspace,
			generation: 1,
			getBranch: () => [],
			appendCustomEntry: unavailable,
			subscribe: unavailable,
			prompt: unavailable,
			abort: unavailable,
		},
		events: { subscribe: unavailable },
		decisions: { request: unavailable },
		commands: { register: noChange, list: () => [] },
		tools: {
			register: (tool) => {
				registered.push(tool);
				return () => {};
			},
			list: () => registered,
		},
	});
	assert.deepEqual(
		registered.map((tool) => tool.name),
		["workflow_read"],
	);
	const tool = registered[0];
	assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: false });

	async function invoke(op: string, payload: Record<string, unknown> = {}) {
		const before = snapshot(root);
		const response = await tool.execute(
			{ toolCallId: op, sessionId, cwd: workspace, sandbox: { mode: "none", writableRoots: [] } },
			{ op, payload },
		);
		assert.deepEqual(snapshot(root), before, `${op} ${JSON.stringify(payload)} must leave the tree untouched`);
		const envelope = response.details as ToolSuccessEnvelope | ToolErrorEnvelope;
		assert.equal(envelope.op, op);
		assert.equal(envelope.readOnly, true);
		assert.equal(envelope.write, undefined);
		assert.equal(response.isError, !envelope.ok);
		assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify(envelope) }]);
		assert.equal(envelope.outcome, envelope.ok ? "read_only" : "not_committed");
		return envelope;
	}

	async function read(op: string, payload?: Record<string, unknown>): Promise<unknown> {
		const envelope = await invoke(op, payload);
		assert.ok(envelope.ok, JSON.stringify(envelope));
		return envelope.result;
	}
	return { project, compute, invoke, read };
}

test("W1 read stays idle in a configured empty project", async (t) => {
	const h = await fixture(t, false);
	for (const [op, payload] of [
		["inspect", { target: "state" }],
		["resume", {}],
		["review", { phaseId: "01" }],
	] as const) {
		const report = await h.invoke(op, payload);
		assert.ok(!report.ok);
		assert.equal(report.error.code, "NOT_FOUND");
		assert.match(report.error.message, /state\.json does not exist/);
	}
	assert.partialDeepStrictEqual(await h.read("health"), {
		ok: false,
		stateHash: null,
		layers: { engineering: [{ code: "STATE_UNREADABLE" }] },
	});
	assert.partialDeepStrictEqual(await h.read("audit", { kind: "manuscript-evidence" }), {
		kind: "manuscript-evidence",
		sentencesChecked: 0,
		scannedFiles: [],
	});
	assert.deepEqual(readdirSync(h.project), []);
});

test("W1 preserves all 23 inspect targets for the active fixture", async (t) => {
	const h = await fixture(t);
	write(h.project, "PROJECT.md", "# Active synthetic project\n");
	write(h.project, "project/main.tex", "A short energy calculation.\n");
	write(h.compute, "LOGIC-MEMORY.md", "# Logic memory\n");
	const inspect: Record<string, { input?: Record<string, unknown>; expected: object }> = {
		state: {
			expected: {
				path: statePath,
				state: { schemaVersion: "pg-state-1", project: { name: "Synthetic Full Project" } },
			},
		},
		phase: { input: { phaseId: "01" }, expected: { phase: { id: "01", status: "planned", title: "Energy" } } },
		plan: {
			input: { phaseId: "01" },
			expected: { phaseId: "01", planId: "01-01", current: true, content: "# Plan\n" },
		},
		roadmap: { expected: { path: "ROADMAP.md", exists: true } },
		context: { expected: { path: "CONTEXT.md", exists: true } },
		project: { expected: { path: "PROJECT.md", content: "# Active synthetic project\n" } },
		discussion: { input: { phaseId: "01" }, expected: { phaseId: "01", totalEntries: 0 } },
		records: {
			input: { phaseId: "01", recordId: "R1" },
			expected: {
				total: 1,
				records: [
					{
						qualifiedId: "01:R1",
						outcome: "negative",
						validity: "h=1/8",
						units: "dimensionless",
						recordPath: firstRecord,
					},
				],
			},
		},
		archive: { expected: { root: "archived", exists: false, packages: [] } },
		guides: { expected: { guides: [] } },
		"logic-memory": {
			input: { computeDir: "local" },
			expected: { computeDir: "local", exists: true, content: "# Logic memory\n" },
		},
		references: { expected: { schemaVersion: "pg-reference-library-1", total: 0 } },
		capabilities: { expected: { ops: { read: ["resume", "inspect", "health", "review", "audit"] } } },
		connectors: {
			expected: {
				schemaVersion: "pg-connectors-inspect-1",
				network: "none",
				process: "none",
				liveExternalEffects: "BLOCKED",
			},
		},
		manuscript: { expected: { target: "manuscript", projectDir: "project", initialized: true } },
		literature: { expected: { target: "literature", references: { total: 0 } } },
		derivation: { expected: { target: "derivation", phases: [] } },
		code: { expected: { target: "code", phases: [] } },
		"run-plan": {
			input: { phaseId: "01" },
			expected: { target: "run-plan", phaseId: "01", allowed: false, total: 0 },
		},
		conventions: { expected: { target: "conventions", exists: false } },
		deficiencies: { expected: { target: "deficiencies", exists: false, entries: [] } },
		reminders: { expected: { target: "reminders", exists: false, entries: [] } },
		profile: {
			expected: {
				target: "profile",
				schemaVersion: "pg-research-profile-1",
				exists: false,
				acceptance: false,
			},
		},
	};
	assert.equal(Object.keys(inspect).length, 23);
	assert.deepEqual(Object.keys(inspect).sort(), [...INSPECT_TARGETS].sort());
	for (const [target, { input, expected }] of Object.entries(inspect)) {
		await t.test(target, async () =>
			assert.partialDeepStrictEqual(await h.read("inspect", { target, ...input }), expected),
		);
	}
	assert.partialDeepStrictEqual(await h.read("resume"), {
		phase: { id: "01" },
		results: { selected: [{ qualifiedId: "01:R1", recordState: "active" }] },
	});
	assert.partialDeepStrictEqual(await h.read("review", { phaseId: "01" }), {
		phaseId: "01",
		advisory: true,
		acceptance: false,
	});
});

test("W1 phase change keeps prior negative results scoped to their origin", async (t) => {
	const h = await fixture(t);
	const state = readJson<PgStateV1>(h.project, statePath);
	const original = state.workflow.nodes[0];
	const second = {
		...original,
		id: "02",
		title: "Limits",
		oneLine: "Limits",
		keyInfo: { ...original.keyInfo, currentPlan: "02-01" },
		artifacts: [],
		results: [],
	};
	write(h.project, "phases/02-limits/02-01-PLAN.md", "# Limit plan\n");
	writeJson(h.project, statePath, {
		...state,
		focus: { nodeId: "02" },
		workflow: { ...state.workflow, nodes: [original, second] },
	});
	const current = (await h.read("resume")) as {
		phase: { id: string };
		results: { selected: unknown[] };
		researchContext: { negativeResults: string[] };
	};
	assert.equal(current.phase.id, "02");
	assert.deepEqual(current.results.selected, []);
	assert.deepEqual(current.researchContext.negativeResults, []);
	const previous = (await h.read("resume", { phaseId: "01" })) as {
		phase: { id: string };
		researchContext: { negativeResults: string[] };
	};
	assert.equal(previous.phase.id, "01");
	assert.match(previous.researchContext.negativeResults.join("\n"), /Forward difference failed.*phase 01/);
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "phase", phaseId: "02" }), {
		phase: { id: "02", title: "Limits" },
	});
});

test("W1 reports absent evidence without upgrading or rewriting the claim", async (t) => {
	const h = await fixture(t);
	const record = readJson<object>(h.project, firstRecord);
	const evidenceRef = "work/missing-check.json";
	writeJson(h.project, firstRecord, { ...record, verified: "machine-checked", evidenceRefs: [evidenceRef] });
	write(h.project, "project/main.tex", "We prove that the forward difference failed at h=1/8 [01:R1].\n");
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "records", phaseId: "01", recordId: "R1" }), {
		records: [{ qualifiedId: "01:R1", evidenceStatus: "missing", evidenceRefs: [evidenceRef] }],
	});
	assert.partialDeepStrictEqual(await h.read("audit", { kind: "manuscript-evidence", phaseId: "01" }), {
		sentences: [{ status: "unverified_support", recheckRequired: true }],
		findings: [{ code: "EVIDENCE_UNVERIFIED_SUPPORT" }],
	});
});

test("W1 retrieves an archived result through a validated state pointer", async (t) => {
	const h = await fixture(t);
	const packageId = "historical-energy";
	const packageDir = `archived/records/${packageId}`;
	const packagePath = `files/${firstRecord}`;
	const archivedPath = `${packageDir}/${packagePath}`;
	const bytes = readFileSync(join(h.project, firstRecord));
	const state = readJson<PgStateV1>(h.project, statePath);
	const node = state.workflow.nodes[0];
	mkdirSync(dirname(join(h.project, archivedPath)), { recursive: true });
	renameSync(join(h.project, firstRecord), join(h.project, archivedPath));
	writeJson(h.project, `${packageDir}/MANIFEST.json`, {
		schemaVersion: "pg-archive-manifest-1",
		id: packageId,
		type: "records",
		createdAt: timestamp,
		source: { phaseId: "01" },
		phase: "01",
		reason: "Fixture archived result",
		closeBinding: { mode: "unaccepted-reason" },
		approval: { confirmedBy: "user", source: "host" },
		files: [{ path: firstRecord, packagePath, size: bytes.length, sha256: sha256(bytes), mode: "moved" }],
		externalRefs: [],
	});
	writeJson(h.project, statePath, {
		...state,
		workflow: {
			...state.workflow,
			nodes: [{ ...node, results: node.results.map((record) => ({ ...record, refs: [archivedPath] })) }],
		},
	});
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "records", phaseId: "01" }), { total: 0 });
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "records", phaseId: "01", recordId: "R1" }), {
		total: 1,
		records: [
			{
				qualifiedId: "01:R1",
				recordState: "archived",
				recordPath: archivedPath,
				outcome: "negative",
				validity: "h=1/8",
			},
		],
	});
	assert.partialDeepStrictEqual(await h.read("resume", { phaseId: "01" }), {
		results: { selected: [{ qualifiedId: "01:R1", recordState: "archived", recordPath: archivedPath }] },
	});
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "archive" }), {
		exists: true,
		packages: [{ packageId, type: "records" }],
	});
	assert.partialDeepStrictEqual(await h.read("inspect", { target: "archive", action: "show", packageId }), {
		packageId,
		files: [{ sha256: sha256(bytes), packagePath }],
	});
});

test("W1 retains positive and negative determinations for all 19 frozen manuscript scope examples", async (t) => {
	const h = await fixture(t);
	const cases = [
		{
			scope: "weak coupling only",
			covered: ["within weak coupling"],
			review: [
				"within weak coupling with size 4096",
				"within weak coupling at 500 K",
				"within weak coupling at L=4096",
			],
		},
		{ scope: "T=8 K only", covered: ["at T=8 K"], review: ["at T=8 mK", "at T=8 eV", "at T=9 K"] },
		{ scope: "L=8 only", covered: ["at L=8"], review: ["at L=8 or L>4096", "at L=8 or L=4096"] },
		{
			scope: "g>=0 and g<=1",
			covered: ["at g=0.5", "at g>=0 and g<=1"],
			review: ["at g=2", "at g>=0 and g<=1 or g=4096"],
		},
		{
			scope: "g=0.0000000000001",
			covered: ["at g=0.0000000000001"],
			review: ["at g=0.0000000000009", "at g=0", "at g=0.1"],
		},
	];
	const negative = readJson<object>(h.project, firstRecord);
	const sentences = cases.flatMap(({ scope, covered, review }, index) => {
		const id = `R${index + 2}`;
		const evidencePath = `work/${id}-check.json`;
		const objectPath = `work/${id}-data.txt`;
		const object = `Synthetic energy check at ${scope}\n`;
		write(h.project, objectPath, object);
		writeJson(h.project, evidencePath, {
			schemaVersion: "pg-check-record-1",
			kind: "machine-check",
			object: { ref: objectPath, version: sha256(object) },
			method: "direct comparison",
			scope,
			verdict: "passed",
			output: "verified sample",
		});
		writeJson(h.project, `records/${id}.json`, {
			...negative,
			id,
			kind: "result",
			description: "Energy shift",
			validity: null,
			outcome: "positive",
			verified: "machine-checked",
			evidenceRefs: [evidencePath],
		});
		return [
			...covered.map((phrase) => ({ phrase, covered: true })),
			...review.map((phrase) => ({ phrase, covered: false })),
		].map(({ phrase, covered }) => ({
			text: `The calculation proves an energy shift ${phrase} [01:${id}].`,
			covered,
			scope,
			id,
			evidencePath,
		}));
	});
	assert.equal(sentences.length, 19);
	write(h.project, "project/main.tex", sentences.map((sentence) => sentence.text).join("\n\n"));
	const audit = (await h.read("audit", { kind: "manuscript-evidence", phaseId: "01" })) as {
		sentences: { text: string; locator: string; status: string; recheckRequired: boolean; resultRefs: object[] }[];
		findings: { locator: string; code: string }[];
	};
	assert.equal(audit.sentences.length, sentences.length);
	for (const [index, expected] of sentences.entries()) {
		const sentence = audit.sentences[index];
		assert.equal(sentence.text, expected.text);
		assert.partialDeepStrictEqual(sentence.resultRefs, [
			{
				qualifiedId: `01:${expected.id}`,
				evidenceScope: expected.scope,
				evidenceStatus: "passed",
				evidenceRefs: [expected.evidencePath],
			},
		]);
		assert.equal(sentence.recheckRequired, !expected.covered, expected.text);
		assert.equal(
			["supported_unconditionally", "supported_with_conditions"].includes(sentence.status),
			expected.covered,
			expected.text,
		);
		assert.notEqual(sentence.status, "contradicted", expected.text);
		assert.equal(
			audit.findings.some(
				(finding) => finding.locator === sentence.locator && finding.code === "EVIDENCE_SCOPE_MISMATCH",
			),
			!expected.covered,
			expected.text,
		);
	}
});

test("W0 capabilities omits the removed materials group, aliases and flat ops", async (t) => {
	const h = await fixture(t);
	const caps = (await h.read("inspect", { target: "capabilities" })) as {
		groupIds: string[];
		legacyAliasCount: number;
		legacyAliases: Record<string, string>;
		enabled: { flatOps: { read: string[]; apply: string[] } };
	};
	assert.equal(caps.groupIds.length, 9);
	assert.ok(!caps.groupIds.includes("materials"));
	assert.equal(caps.legacyAliasCount, 49);
	assert.ok(!("materials" in caps.legacyAliases));
	assert.ok(!("physgo-materials" in caps.legacyAliases));
	assert.ok(!caps.enabled.flatOps.read.includes("materials_list"));
	assert.ok(!caps.enabled.flatOps.read.includes("materials_status"));
	assert.ok(!caps.enabled.flatOps.apply.includes("materials_add"));
	assert.ok(!caps.enabled.flatOps.apply.includes("materials_install"));
	assert.ok(!caps.enabled.flatOps.apply.includes("materials_uninstall"));
});

test("legacy workflow.json materialsRoot is accepted and ignored", () => {
	const root = mkdtempSync(join(tmpdir(), "workflow-legacy-config-"));
	try {
		const agentDir = join(root, "agent");
		const workspace = join(root, "workspace");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(workspace, { recursive: true });
		const missingLegacyRoot = join(root, "removed-materials-library");
		for (const schemaVersion of [2, 3] as const) {
			writeJson(agentDir, "workflow.json", {
				schemaVersion,
				materialsRoot: missingLegacyRoot,
				...(schemaVersion === 3 ? { projectRoot: workspace } : {}),
			});
			const loaded = loadWorkflowConfig(agentDir, workspace);
			assert.equal(loaded.ok, true, JSON.stringify(loaded));
			if (loaded.ok) {
				assert.equal(Object.hasOwn(loaded.value, "materialsRoot"), false);
				assert.equal(Object.hasOwn(loaded.value.config, "materialsRoot"), false);
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
