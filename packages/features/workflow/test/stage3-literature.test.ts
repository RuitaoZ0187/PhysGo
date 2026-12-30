import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { FeatureContext, ToolRegistration } from "@physgo/contracts";
import type { HostConnectorPorts } from "../src/engine/contracts/connectors.ts";
import { auditClaimSourceRecord, relocateQuoteInText } from "../src/engine/helpers/citation.ts";
import {
	defaultReferenceNotesContent,
	mergeReferenceNotes,
	parseReferenceNotes,
	REFERENCE_NOTE_SECTIONS,
	referenceNotesHash,
} from "../src/engine/references/notes.ts";
import { INSPECT_TARGETS, validateApplyToolInput, validateReadToolInput } from "../src/host/contract.ts";
import { isExtendedInspectTarget } from "../src/host/ops/index.ts";
import { LOCAL_ACTIONS } from "../src/host/tool-schema.ts";
import { createWorkflowFeature } from "../src/index.ts";
import { seedProject } from "./fixture.ts";

function sha256(content: Buffer | string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function snapshot(root: string) {
	const rows: unknown[] = [];
	const walk = (absolute: string, rel: string): void => {
		const stat = lstatSync(absolute, { bigint: true });
		if (stat.isSymbolicLink()) {
			rows.push([rel, "symlink", stat.mode, stat.mtimeNs, readlinkSync(absolute)]);
			return;
		}
		if (stat.isDirectory()) {
			rows.push([rel, "dir", stat.mode, stat.mtimeNs]);
			for (const name of readdirSync(absolute).sort()) {
				walk(join(absolute, name), rel === "." ? name : `${rel}/${name}`);
			}
			return;
		}
		rows.push([rel, "file", stat.mode, stat.mtimeNs, stat.size, sha256(readFileSync(absolute))]);
	};
	walk(root, ".");
	return rows;
}

function writeFile(root: string, file: string, content: string): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function writeJson(root: string, file: string, value: unknown): void {
	writeFile(root, file, `${JSON.stringify(value)}\n`);
}

type Envelope =
	| {
			readonly ok: true;
			readonly op: string;
			readonly outcome: string;
			readonly readOnly: boolean;
			readonly result: unknown;
			readonly warnings?: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly op: string;
			readonly outcome: string;
			readonly readOnly: boolean;
			readonly error: { readonly code: string; readonly message: string };
	  };

interface LocalHooks {
	onBeforeApprove?: () => void;
	readonly connectors?: Record<string, unknown>;
	readonly connectorPorts?: HostConnectorPorts;
	readonly dispatch?: import("@physgo/contracts").WorkflowLocalDispatchPort;
}

async function localFixture(t: TestContext, hooks: LocalHooks = {}) {
	const root = mkdtempSync(join(tmpdir(), "stage3-literature-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const project = join(workspace, "project");
	const work = join(workspace, "work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	writeJson(agentDir, "workflow.json", {
		schemaVersion: 3,
		projectRoot: project,
		computeDirs: [{ id: "local", path: work }],
		...(hooks.connectors ? { connectors: hooks.connectors } : {}),
	});
	const registered: ToolRegistration[] = [];
	let confirmations = 0;
	const sessionId = "stage3-literature";
	const unavailable = () => {
		throw new Error("Unexpected host side effect");
	};
	const noop = () => () => {};
	let toolCallCounter = 0;
	const ctx: FeatureContext = {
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
		decisions: {
			async request(request: { requestId?: string }) {
				confirmations += 1;
				hooks.onBeforeApprove?.();
				return { requestId: request.requestId, action: "approve" };
			},
		},
		commands: { register: noop, list: () => [] },
		tools: {
			register: (tool: ToolRegistration) => {
				registered.push(tool);
				return () => {};
			},
			list: () => registered,
		},
	} as unknown as FeatureContext;
	await createWorkflowFeature({
		agentDir,
		workspace,
		mode: "local",
		allowRoot: (path: string) => path === workspace || path === project || path === work,
		...(hooks.connectorPorts ? { connectorPorts: hooks.connectorPorts } : {}),
		...(hooks.dispatch ? { dispatch: hooks.dispatch as never } : {}),
	}).register(ctx);
	const tool = (name: string): ToolRegistration => {
		const found = registered.find((item) => item.name === name);
		assert.ok(found, `missing tool ${name}`);
		return found;
	};
	async function invoke(name: string, input: unknown): Promise<Envelope> {
		const callId = `${sessionId}:${name}:${++toolCallCounter}`;
		const response = await tool(name).execute(
			{ toolCallId: callId, sessionId, cwd: workspace, sandbox: { mode: "none", writableRoots: [] } },
			input as never,
		);
		const envelope = response.details as Envelope;
		assert.ok(envelope, JSON.stringify(response));
		assert.equal(response.isError === true, !envelope.ok, JSON.stringify(response));
		return envelope;
	}
	async function apply(op: string, payload: Record<string, unknown>): Promise<Envelope> {
		return invoke("workflow_apply", { op, payload });
	}
	async function read(op: string, payload: Record<string, unknown>): Promise<Envelope> {
		return invoke("workflow_read", { op, payload });
	}
	async function committed(op: string, payload: Record<string, unknown>): Promise<unknown> {
		const before = confirmations;
		const envelope = await apply(op, payload);
		assert.equal(envelope.ok, true, JSON.stringify(envelope));
		assert.equal(confirmations, before + 1, JSON.stringify(envelope));
		return envelope.result;
	}
	return {
		root,
		workspace,
		project,
		work,
		agentDir,
		apply,
		read,
		committed,
		confirmations: () => confirmations,
		tool,
	};
}

async function repositoryFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-legacy-repo-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeJson(workspace, "PhysGo/state.json", {
		_version: 1,
		project_reference: { project_name: "Legacy fixture" },
		position: {},
	});
	const registered: ToolRegistration[] = [];
	const unavailable = () => {
		throw new Error("Unexpected host side effect");
	};
	const noop = () => () => {};
	await createWorkflowFeature({
		agentDir,
		workspace,
		repository: true,
		allowRoot: (path: string) => path === workspace,
	}).register({
		session: {
			id: "stage3-legacy",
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
		commands: { register: noop, list: () => [] },
		tools: {
			register: (tool: ToolRegistration) => {
				registered.push(tool);
				return () => {};
			},
			list: () => registered,
		},
	} as unknown as FeatureContext);
	let counter = 0;
	const readTool = registered.find((item) => item.name === "workflow_read");
	assert.ok(readTool);
	const resolvedReadTool = readTool as ToolRegistration;
	async function read(input: unknown): Promise<Envelope> {
		const response = await resolvedReadTool.execute(
			{
				toolCallId: `repo-read-${++counter}`,
				sessionId: "stage3-legacy",
				cwd: workspace,
				sandbox: { mode: "none", writableRoots: [] },
			},
			input as never,
		);
		const envelope = response.details as Envelope;
		assert.ok(envelope, JSON.stringify(response));
		assert.equal(response.isError === true, !envelope.ok, JSON.stringify(response));
		return envelope;
	}
	return { root, workspace, agentDir, read, tool: resolvedReadTool };
}

test("W04 reference notes template, legacy parse, version and byte-preserving idempotent merge", () => {
	const template = defaultReferenceNotesContent({
		key: "K1",
		title: "Synthetic title",
		authors: ["A. Example"],
		year: 2026,
		version: "3",
	});
	for (const section of REFERENCE_NOTE_SECTIONS) assert.ok(template.includes(`## ${section}`), section);
	assert.match(template, /status: pending-check/);
	assert.match(template, /readingStatus: pending-read/);
	assert.match(template, /downloadStatus: metadata-only/);
	assert.match(template, /downloaded: false/);
	assert.match(template, /notesAreNotEvidence: true/);
	assert.match(template, /version: "3"/);
	const parsed = parseReferenceNotes(template);
	assert.equal(parsed.notesAreNotEvidence, true);
	assert.equal(parsed.hasW04Sections, true);
	assert.equal(parsed.checkStatus, "pending-check");
	assert.equal(parsed.readingStatus, "pending-read");
	assert.equal(parsed.downloaded, false);
	assert.equal(parsed.pendingRead, true);
	assert.equal(parsed.metadata.version, "3");
	assert.equal(parsed.sections["问题"], "_待读_");

	const legacyRaw =
		'---\nkey: "K1"\ntitle: "Legacy"\nstatus: pending-check\nnotesAreNotEvidence: true\n---\n\nOld handwritten notes.\n';
	const legacy = parseReferenceNotes(legacyRaw);
	assert.equal(legacy.checkStatus, "pending-check");
	assert.equal(legacy.readingStatus, "pending-read");
	assert.equal(legacy.pendingRead, true);
	assert.equal(legacy.downloaded, null);
	assert.equal(legacy.hasW04Sections, false);

	const handwritten = "手写前言  \n\n## 问题\n\n已有手写问题（不要改动）\n";
	const insertPoint = legacyRaw.lastIndexOf("Old handwritten notes.");
	const existing = `${legacyRaw.slice(0, insertPoint)}${legacyRaw.slice(insertPoint)}\n${handwritten}`;
	const first = mergeReferenceNotes({
		existing,
		updates: [
			{ section: "问题", content: "新问题记录" },
			{ section: "方法", content: "新方法记录" },
		],
	});
	assert.equal(first.changed, true);
	assert.equal(first.applied, 2);
	assert.equal(first.skipped, 0);
	assert.ok(first.content.includes(existing), "all existing bytes must be preserved");
	assert.ok(first.content.includes("新问题记录"));
	assert.ok(first.content.includes("## 方法"));
	assert.ok(first.content.includes("<!-- wf:ref-note:start id="));
	const second = mergeReferenceNotes({
		existing: first.content,
		updates: [
			{ section: "问题", content: "新问题记录" },
			{ section: "方法", content: "新方法记录" },
		],
	});
	assert.equal(second.changed, false);
	assert.equal(second.applied, 0);
	assert.equal(second.skipped, 2);
	assert.equal(second.content, first.content);

	const expected = referenceNotesHash(first.content);
	assert.ok(expected);
	assert.throws(
		() =>
			mergeReferenceNotes({
				existing: first.content,
				updates: [{ section: "结论", content: "x", expectedExistingHash: "sha256:wrong" }],
				expectedExistingHash: "sha256:wrong",
			}),
		(error: unknown) => (error as { code?: string }).code === "CONFLICT",
	);
	const third = mergeReferenceNotes({
		existing: first.content,
		updates: [{ section: "结论", content: "新结论", expectedExistingHash: expected }],
		expectedExistingHash: expected,
	});
	assert.equal(third.changed, true);
	assert.ok(third.content.includes("新结论"));
	assert.throws(
		() =>
			mergeReferenceNotes({
				existing: first.content,
				updates: [{ section: "不存在栏目", content: "x" }],
			}),
		(error: unknown) => (error as { code?: string }).code === "INVALID_INPUT",
	);
});

test("W04 A references record/batch default notes, version and legacy notes are preserved and exposed", async (t) => {
	const h = await localFixture(t);
	await h.committed("record", {
		type: "reference",
		key: "RefOne2026",
		metadata: {
			title: "Reference One",
			authors: ["A. Example"],
			year: 2026,
			journal: "Synthetic Journal",
			version: "2",
		},
	});
	const notes1 = readFileSync(join(h.project, "references/RefOne2026/notes.md"), "utf8");
	for (const section of REFERENCE_NOTE_SECTIONS) assert.ok(notes1.includes(`## ${section}`));
	assert.match(notes1, /readingStatus: pending-read/);
	assert.match(notes1, /downloaded: false/);
	assert.match(notes1, /version: "2"/);
	assert.ok(existsSync(join(h.project, "references/RefOne2026/main.md")));
	const inspect = await h.read("inspect", { target: "references" });
	assert.equal(inspect.ok, true);
	const entries = (
		inspect.result as {
			entries: {
				key: string;
				version?: string;
				hasMain: boolean;
				notesState: ReturnType<typeof parseReferenceNotes>;
			}[];
		}
	).entries;
	const refOne = entries.find((entry) => entry.key === "RefOne2026");
	assert.ok(refOne);
	assert.equal(refOne.version, "2");
	assert.equal(refOne.hasMain, true);
	assert.equal(refOne.notesState.readingStatus, "pending-read");
	assert.equal(refOne.notesState.downloaded, false, "main.md must not be treated as downloaded");
	assert.equal(refOne.notesState.pendingRead, true);
	assert.equal(refOne.notesState.hasW04Sections, true);
	const lookup = await h.read("inspect", { target: "references", query: "RefOne2026" });
	assert.equal(lookup.ok, true);
	const look = lookup.result as { found: boolean; notesState: ReturnType<typeof parseReferenceNotes> };
	assert.equal(look.found, true);
	assert.equal(look.notesState.downloaded, false);
	assert.equal(look.notesState.readingStatus, "pending-read");

	const legacyNotes =
		'---\nkey: "RefOne2026"\nstatus: pending-check\nnotesAreNotEvidence: true\n---\n\nOld hand-written note.\n';
	writeFile(h.project, "references/RefOne2026/notes.md", legacyNotes);
	await h.committed("literature", {
		action: "reference_import",
		entries: [
			{
				key: "BatchRef2026",
				title: "Batch Reference",
				authors: ["B. Example"],
				year: 2026,
				version: "4",
			},
		],
	});
	assert.equal(readFileSync(join(h.project, "references/RefOne2026/notes.md"), "utf8"), legacyNotes);
	const batchNotes = readFileSync(join(h.project, "references/BatchRef2026/notes.md"), "utf8");
	assert.match(batchNotes, /version: "4"/);
	assert.match(batchNotes, /downloadStatus: metadata-only/);
	for (const section of REFERENCE_NOTE_SECTIONS) assert.ok(batchNotes.includes(`## ${section}`));
	assert.match(readFileSync(join(h.project, "references/ref.bib"), "utf8"), /version = \{4\}/);
});

test("W04 B Save Work referenceNotes preview/write, writtenPaths, idempotence and fail-closed guards", async (t) => {
	const hooks: LocalHooks = {};
	const h = await localFixture(t, hooks);
	await h.committed("record", {
		type: "reference",
		key: "SaveNotes2026",
		metadata: { title: "Save Notes Reference", authors: ["A. Example"], year: 2026 },
	});
	const notesPath = "references/SaveNotes2026/notes.md";
	const original = readFileSync(join(h.project, notesPath), "utf8");
	const handwritten = "\n手写备注：保留这一段字节。\n";
	writeFile(h.project, notesPath, `${original}${handwritten}`);
	const payload = {
		referenceNotes: [{ key: "SaveNotes2026", section: "问题", content: "有限差分截断误差是否随 h 线性下降？" }],
	};
	const beforePreview = snapshot(h.project);
	let previewObserved = false;
	hooks.onBeforeApprove = () => {
		assert.deepEqual(snapshot(h.project), beforePreview, "save preview must not write files");
		previewObserved = true;
	};
	const saved = await h.committed("save", payload);
	const result = saved as { changed: boolean; writtenPaths: string[] };
	assert.equal(result.changed, true);
	assert.ok(result.writtenPaths.includes(notesPath), JSON.stringify(result.writtenPaths));
	assert.equal(previewObserved, true);
	const after = readFileSync(join(h.project, notesPath), "utf8");
	assert.ok(after.includes(handwritten), "handwritten text must be preserved byte-for-byte");
	assert.ok(after.includes("有限差分截断误差是否随 h 线性下降？"));
	assert.equal((after.match(/wf:ref-note:start/g) ?? []).length, 1);
	assert.equal(parseReferenceNotes(after).sections["问题"].includes("有限差分"), true);

	const afterHash = sha256(after);
	const beforeRepeat = snapshot(h.project);
	hooks.onBeforeApprove = () => {
		assert.deepEqual(snapshot(h.project), beforeRepeat, "idempotent preview must not write files");
	};
	const repeated = await h.committed("save", payload);
	const repeatedResult = repeated as { changed: boolean; writtenPaths: string[] };
	assert.equal(repeatedResult.changed, false);
	assert.deepEqual(repeatedResult.writtenPaths, []);
	assert.deepEqual(snapshot(h.project), beforeRepeat, "idempotent repeat save must not write or change state");
	assert.equal(sha256(readFileSync(join(h.project, notesPath), "utf8")), afterHash);
	assert.equal((readFileSync(join(h.project, notesPath), "utf8").match(/wf:ref-note:start/g) ?? []).length, 1);

	const currentHash = referenceNotesHash(after);
	const badHashBefore = snapshot(h.project);
	const confirmBefore = h.confirmations();
	const badHash = await h.apply("save", {
		referenceNotes: [
			{
				key: "SaveNotes2026",
				section: "方法",
				content: "并发写入",
				expectedExistingHash: "sha256:deadbeef",
			},
		],
	});
	assert.equal(badHash.ok, false);
	assert.equal((badHash as { error: { code: string } }).error.code, "CONFLICT");
	assert.equal(h.confirmations(), confirmBefore);
	assert.deepEqual(snapshot(h.project), badHashBefore);

	const goodHash = await h.committed("save", {
		referenceNotes: [
			{
				key: "SaveNotes2026",
				section: "方法",
				content: "带 expectedHash 的追加",
				expectedExistingHash: currentHash,
			},
		],
	});
	assert.equal((goodHash as { changed: boolean }).changed, true);

	const missingBefore = snapshot(h.project);
	const missingConfirm = h.confirmations();
	const missing = await h.apply("save", {
		referenceNotes: [{ key: "MissingKey", section: "问题", content: "x" }],
	});
	assert.equal(missing.ok, false);
	assert.equal((missing as { error: { code: string } }).error.code, "INVALID_INPUT");
	assert.equal(h.confirmations(), missingConfirm);
	assert.deepEqual(snapshot(h.project), missingBefore);

	const badSection = await h.apply("save", {
		referenceNotes: [{ key: "SaveNotes2026", section: "坏栏目", content: "x" }],
	});
	assert.equal(badSection.ok, false);
	assert.equal((badSection as { error: { code: string } }).error.code, "INVALID_INPUT");
	assert.deepEqual(snapshot(h.project), missingBefore);
});

test("W04 B literature note_update appends notes with idempotence and expected hash guard", async (t) => {
	const hooks: LocalHooks = {};
	const h = await localFixture(t, hooks);
	await h.committed("record", {
		type: "reference",
		key: "NoteUpdate2026",
		metadata: { title: "Note Update Reference", authors: ["A. Example"], year: 2026 },
	});
	const notesPath = "references/NoteUpdate2026/notes.md";
	const existing = readFileSync(join(h.project, notesPath), "utf8");
	writeFile(h.project, notesPath, `${existing}\n手写段落保留。\n`);
	const before = snapshot(h.project);
	let previewChecked = false;
	hooks.onBeforeApprove = () => {
		assert.deepEqual(snapshot(h.project), before, "note_update preview must not write files");
		previewChecked = true;
	};
	const updated = await h.committed("literature", {
		action: "note_update",
		key: "NoteUpdate2026",
		section: "结论",
		content: "结论：截断误差随步长下降。",
	});
	assert.equal((updated as { action: string; changed: boolean }).action, "note_update");
	assert.equal((updated as { changed: boolean }).changed, true);
	assert.equal((updated as { notesPath: string }).notesPath, notesPath);
	assert.equal(previewChecked, true);
	hooks.onBeforeApprove = undefined;
	const content = readFileSync(join(h.project, notesPath), "utf8");
	assert.ok(content.includes("手写段落保留。"));
	assert.ok(content.includes("结论：截断误差随步长下降。"));
	assert.equal((content.match(/wf:ref-note:start/g) ?? []).length, 1);

	const repeat = await h.committed("literature", {
		action: "note_update",
		key: "NoteUpdate2026",
		section: "结论",
		content: "结论：截断误差随步长下降。",
	});
	assert.equal((repeat as { changed: boolean }).changed, false);
	assert.equal(readFileSync(join(h.project, notesPath), "utf8"), content);

	const currentHash = referenceNotesHash(content);
	const mismatchBefore = snapshot(h.project);
	hooks.onBeforeApprove = undefined;
	const mismatch = await h.apply("literature", {
		action: "note_update",
		key: "NoteUpdate2026",
		section: "方法",
		content: "并发",
		expectedExistingHash: "sha256:nope",
	});
	assert.equal(mismatch.ok, false);
	assert.equal((mismatch as { error: { code: string } }).error.code, "CONFLICT");
	assert.deepEqual(snapshot(h.project), mismatchBefore);

	const okHash = await h.committed("literature", {
		action: "note_update",
		key: "NoteUpdate2026",
		section: "方法",
		content: "带 hash 的方法记录",
		expectedExistingHash: currentHash,
	});
	assert.equal((okHash as { changed: boolean }).changed, true);

	const failBefore = snapshot(h.project);
	const missing = await h.apply("literature", {
		action: "note_update",
		key: "NoSuchKey",
		section: "问题",
		content: "x",
	});
	assert.equal(missing.ok, false);
	assert.equal((missing as { error: { code: string } }).error.code, "INVALID_INPUT");
	const badSection = await h.apply("literature", {
		action: "note_update",
		key: "NoteUpdate2026",
		section: "未知",
		content: "x",
	});
	assert.equal(badSection.ok, false);
	assert.equal((badSection as { error: { code: string } }).error.code, "INVALID_INPUT");
	assert.deepEqual(snapshot(h.project), failBefore);
});

test("W04 C claim-source locator/read-depth/fields, statementGroups, audit and inspect", async (t) => {
	const h = await localFixture(t);
	const base = {
		type: "claim-source",
		phaseId: "01",
		statementId: "S-1",
		source: "SyntheticPaper2026",
	};

	const noLocator = await h.apply("record", {
		...base,
		claimId: "C-NOLOC",
		verdict: "supported",
		source: "SyntheticPaper2026",
	});
	assert.equal(noLocator.ok, false);
	assert.equal((noLocator as { error: { code: string } }).error.code, "INVALID_INPUT");

	const noSource = await h.apply("record", {
		type: "claim-source",
		phaseId: "01",
		claimId: "C-NOSRC",
		verdict: "supported",
		locator: "Table 2",
	});
	assert.equal(noSource.ok, false);
	assert.equal((noSource as { error: { code: string } }).error.code, "INVALID_INPUT");

	const lowDepth = await h.apply("record", {
		...base,
		claimId: "C-LOW",
		verdict: "supported",
		locator: "Table 2",
		readDepth: "metadata-only",
	});
	assert.equal(lowDepth.ok, false);
	assert.equal((lowDepth as { error: { code: string } }).error.code, "INVALID_INPUT");

	const lowSourceKind = await h.apply("record", {
		...base,
		claimId: "C-ABS",
		verdict: "contradicted",
		locator: "Section 3",
		sourceKind: "abstract",
	});
	assert.equal(lowSourceKind.ok, false);
	assert.equal((lowSourceKind as { error: { code: string } }).error.code, "INVALID_INPUT");

	await h.committed("record", {
		...base,
		claimId: "C1",
		statementId: "S-1",
		claim: "Claim one",
		verdict: "supported",
		locator: "Table 2",
		version: "1",
		readDepth: "full-text",
		quote: "Exact quoted conclusion from Table 2",
		context: "Synthetic context",
		retrievedAt: "2026-12-29T00:00:00.000Z",
		contentHash: "sha256:abc123",
	});
	await h.committed("record", {
		...base,
		claimId: "C2",
		statementId: "S-1",
		claim: "Claim two",
		verdict: "contradicted",
		locator: "Eq. (3)",
		source: "SyntheticPaper2026",
		version: "2",
		sourceKind: "supplement",
		supersedes: "C1",
	});
	const reuseDifferentVersion = await h.apply("record", {
		...base,
		claimId: "C1",
		statementId: "S-1",
		claim: "Claim one",
		verdict: "supported",
		locator: "Table 2",
		version: "2",
	});
	assert.equal(reuseDifferentVersion.ok, false);
	assert.equal((reuseDifferentVersion as { error: { code: string } }).error.code, "CONFLICT");
	const reuseDifferentSource = await h.apply("record", {
		...base,
		claimId: "C1",
		statementId: "S-1",
		claim: "Claim one",
		verdict: "supported",
		locator: "Table 2",
		source: "OtherPaper2026",
		version: "1",
	});
	assert.equal(reuseDifferentSource.ok, false);
	assert.equal((reuseDifferentSource as { error: { code: string } }).error.code, "CONFLICT");

	await h.committed("record", {
		type: "claim-source",
		phaseId: "01",
		claimId: "C3",
		statementId: "S-1",
		claim: "Claim three",
		verdict: "insufficient",
		notes: "Notes remain non-evidence.",
	});
	const c3Raw = JSON.parse(readFileSync(join(h.project, "records/claim-sources/C3.json"), "utf8"));
	assert.equal(c3Raw.locator, "");
	assert.equal(c3Raw.notesAreNotEvidence, true);

	const reportResult = await h.committed("literature", { action: "claim_report", phaseId: "01" });
	assert.equal((reportResult as { totalClaims: number }).totalClaims, 3);
	const report = JSON.parse(readFileSync(join(h.project, "phases/01-energy/records/claim-report.json"), "utf8")) as {
		claims: Record<string, unknown>[];
		statementGroups: Record<string, unknown>[];
		warnings: string[];
	};
	const c1 = report.claims.find((claim) => claim.claimId === "C1")!;
	const c2 = report.claims.find((claim) => claim.claimId === "C2")!;
	const c3 = report.claims.find((claim) => claim.claimId === "C3")!;
	assert.deepEqual(c1.supersededBy, ["C2"]);
	assert.equal(c1.hasLocator, true);
	assert.equal(c1.version, "1");
	assert.equal(c1.readDepth, "full-text");
	assert.equal(c1.quote, "Exact quoted conclusion from Table 2");
	assert.equal(c1.context, "Synthetic context");
	assert.equal(c1.retrievedAt, "2026-12-29T00:00:00.000Z");
	assert.equal(c1.contentHash, "sha256:abc123");
	assert.equal(c2.supersedes, "C1");
	assert.equal(c2.version, "2");
	assert.equal(c2.sourceKind, "supplement");
	assert.equal(c3.locator, "");
	assert.equal(c3.hasLocator, false);
	assert.equal(c3.source, "unspecified");
	assert.ok(report.warnings.some((warning) => warning.includes("C3") && warning.includes("hasLocator=false")));
	assert.equal(report.statementGroups.length, 1);
	const group = report.statementGroups[0] as {
		statementId: string;
		verdictCounts: Record<string, number>;
		status: string;
		conflict: boolean;
		partialSupport: boolean;
		claimIds: string[];
	};
	assert.equal(group.statementId, "S-1");
	assert.deepEqual(group.verdictCounts, { supported: 0, contradicted: 1, insufficient: 1, ambiguous: 0 });
	assert.equal(group.conflict, false);
	assert.equal(group.partialSupport, false);
	assert.equal(group.status, "mixed");
	assert.deepEqual(group.claimIds, ["C2", "C3"]);

	const inspect = await h.read("inspect", { target: "literature" });
	assert.equal(inspect.ok, true);
	const literature = inspect.result as {
		claimSources: { total: number; records: Record<string, unknown>[]; errors?: unknown };
		claimReports: { valid: boolean; verdictCounts: Record<string, number> }[];
		legacyReferences: { exists: boolean; total: number; notesAreNotEvidence: boolean };
	};
	assert.equal(literature.claimSources.total, 3);
	assert.equal(literature.claimSources.errors, undefined);
	const c3Inspect = literature.claimSources.records.find((record) => record.claimId === "C3");
	assert.ok(c3Inspect);
	assert.equal(c3Inspect.hasLocator, false);
	assert.equal(c3Inspect.notesAreNotEvidence, true);
	assert.equal(literature.claimReports[0]?.valid, true);
	assert.equal(literature.claimReports[0]?.verdictCounts.supported, 0);
	assert.equal(literature.legacyReferences.exists, false);
	assert.equal(literature.legacyReferences.total, 0);

	const audit = await h.read("audit", {
		kind: "claim-source",
		phaseId: "01",
		sourceText: "Intro. Exact quoted conclusion from Table 2. End.",
	});
	assert.equal(audit.ok, true, JSON.stringify(audit));
	const auditResult = audit.result as {
		offlineOnly: boolean;
		findings: { code: string; severity: string; details?: Record<string, unknown> }[];
		missingLocatorCount: number;
		records: { claimId: string | null; hasLocator: boolean; quoteStatus: string | null }[];
	};
	assert.equal(auditResult.offlineOnly, true);
	assert.ok(auditResult.missingLocatorCount >= 1);
	const missingFinding = auditResult.findings.find(
		(finding) => finding.code === "CLAIM_LOCATOR_MISSING" && finding.severity === "reminder",
	);
	assert.ok(missingFinding);
	assert.equal(missingFinding.details?.hasLocator, false);
	const quoteFinding = auditResult.findings.find((finding) => finding.code === "CLAIM_QUOTE_LOCATED");
	assert.ok(quoteFinding);
	assert.equal(quoteFinding.details?.status, "exact");
	const auditC3 = auditResult.records.find((record) => record.claimId === "C3");
	assert.ok(auditC3);
	assert.equal(auditC3.hasLocator, false);
	assert.equal(auditC3.quoteStatus, null);

	const auditEntries = await h.read("audit", {
		kind: "claim-source",
		entries: [
			{
				claimId: "E1",
				verdict: "supported",
				locator: "Table 2",
				source: "Paper",
				readDepth: "metadata-only",
				version: "1",
			},
			{
				claimId: "E2",
				verdict: "insufficient",
				notes: "not evidence",
			},
		],
	});
	const entriesResult = (auditEntries as { result: unknown }).result as {
		ok: boolean;
		findings: { code: string; severity: string; locator: string; details?: Record<string, unknown> }[];
	};
	assert.equal(entriesResult.ok, false);
	assert.ok(
		entriesResult.findings.some(
			(finding) => finding.code === "CLAIM_READ_DEPTH_INSUFFICIENT" && finding.severity === "important",
		),
	);
	assert.ok(
		entriesResult.findings.some(
			(finding) =>
				finding.code === "CLAIM_LOCATOR_MISSING" &&
				finding.severity === "reminder" &&
				finding.locator.includes("entries[1]"),
		),
	);

	const onlyInsufficient = await h.read("audit", {
		kind: "claim-source",
		entries: [{ claimId: "E2", verdict: "insufficient" }],
	});
	const onlyResult = (onlyInsufficient as { result: unknown }).result as {
		ok: boolean;
		findings: { code: string; severity: string }[];
	};
	assert.equal(onlyResult.ok, true);
	assert.ok(onlyResult.findings.every((finding) => finding.severity !== "important"));

	const exact = relocateQuoteInText("Prefix Exact quoted sentence. Suffix", "Exact quoted sentence.");
	assert.equal(exact.status, "exact");
	const normalized = relocateQuoteInText("Prefix Exact\nquoted   sentence. Suffix", "Exact quoted sentence.");
	assert.equal(normalized.status, "normalized");
	const fallback = relocateQuoteInText(
		"Alpha beta gamma. Completely different alpha beta words.",
		"alpha beta missing words",
	);
	assert.equal(fallback.status, "fallback");
	const missingQuote = relocateQuoteInText("Alpha beta gamma.", "zzzz yyyy");
	assert.equal(missingQuote.status, "missing");
});

test("W04 D legacy PhysGo/reference read-only locate in references/literature inspect and repository branch", async (t) => {
	const h = await localFixture(t);
	const initial = await h.read("inspect", { target: "references" });
	assert.equal(initial.ok, true);
	const initialLegacy = (initial.result as { legacyReferences: { exists: boolean; total: number } }).legacyReferences;
	assert.equal(initialLegacy.exists, false);
	assert.equal(initialLegacy.total, 0);

	const notes = [
		"---",
		'key: "LegacyKey"',
		'title: "Legacy synthetic paper"',
		"authors:",
		'  - "A. Example"',
		"status: pending-check",
		"readingStatus: pending-read",
		"downloaded: false",
		"notesAreNotEvidence: true",
		"---",
		"",
		"## 问题",
		"",
		"手写摘要内容",
		"",
	].join("\n");
	writeFile(
		h.project,
		"PhysGo/reference/LegacyKey/main.tex",
		"\\documentclass{article}\\begin{document}Legacy\\end{document}\n",
	);
	writeFile(h.project, "PhysGo/reference/LegacyKey/main.pdf", "synthetic-pdf-bytes");
	writeFile(h.project, "PhysGo/reference/LegacyKey/notes.md", notes);
	writeFile(h.project, "PhysGo/reference/LegacyKey/review-2026-12-29.md", "# Review\n");
	writeJson(h.project, "PhysGo/reference/LegacyKey/metadata.json", { doi: "10.1000/synthetic" });

	const before = snapshot(h.project);
	const refInspect = await h.read("inspect", { target: "references", query: "LegacyKey" });
	assert.equal(refInspect.ok, true);
	const refResult = refInspect.result as {
		legacyReferences: {
			schemaVersion: string;
			path: string;
			exists: boolean;
			total: number;
			notesAreNotEvidence: boolean;
			entries: {
				key: string;
				mainTex: { exists: boolean; path: string; size: number | null };
				mainPdf: { exists: boolean; size: number | null };
				notes: {
					exists: boolean;
					size: number | null;
					summary: string | null;
					status: string | null;
					readingStatus: string;
					pendingRead: boolean;
					notesAreNotEvidence: boolean;
				};
				reviews: { name: string; size: number }[];
				metadata: Record<string, unknown> | null;
				notesAreNotEvidence: boolean;
			}[];
		};
	};
	assert.equal(refResult.legacyReferences.schemaVersion, "pg-legacy-references-1");
	assert.equal(refResult.legacyReferences.path, "PhysGo/reference");
	assert.equal(refResult.legacyReferences.exists, true);
	assert.equal(refResult.legacyReferences.total, 1);
	const entry = refResult.legacyReferences.entries[0]!;
	assert.equal(entry.key, "LegacyKey");
	assert.equal(entry.mainTex.exists, true);
	assert.ok(entry.mainTex.size! > 0);
	assert.equal(entry.mainPdf.exists, true);
	assert.equal(entry.notes.exists, true);
	assert.match(entry.notes.summary ?? "", /手写摘要内容/);
	assert.equal(entry.notes.status, "pending-check");
	assert.equal(entry.notes.readingStatus, "pending-read");
	assert.equal(entry.notes.pendingRead, true);
	assert.equal(entry.notes.notesAreNotEvidence, true);
	assert.equal(entry.notesAreNotEvidence, true);
	assert.equal(entry.reviews[0]?.name, "review-2026-12-29.md");
	assert.ok(entry.reviews[0]!.size > 0);
	assert.equal(entry.metadata?.title, "Legacy synthetic paper");
	assert.equal(entry.metadata?.doi, "10.1000/synthetic");
	assert.equal(refResult.legacyReferences.notesAreNotEvidence, true);

	const litInspect = await h.read("inspect", { target: "literature" });
	assert.equal(litInspect.ok, true);
	const litLegacy = (
		(litInspect as { result: unknown }).result as {
			legacyReferences: { total: number; exists: boolean };
		}
	).legacyReferences;
	assert.equal(litLegacy.exists, true);
	assert.equal(litLegacy.total, 1);
	const noMatch = await h.read("inspect", { target: "references", query: "NoMatchKey" });
	const noMatchResult = (noMatch as { result: unknown }).result as {
		legacyReferences: { total: number; entries: unknown[] };
	};
	assert.equal(noMatchResult.legacyReferences.total, 1);
	assert.deepEqual(noMatchResult.legacyReferences.entries, []);
	assert.deepEqual(snapshot(h.project), before, "legacy inspect must not write or modify any file");

	// Symlink entries must not be followed or listed; corrupt notes fail closed.
	writeFile(h.project, "PhysGo/reference/BadLink", "should-not-be-used");
	const outside = join(h.root, "outside-notes.md");
	writeFileSync(outside, "outside secret\n");
	writeFile(h.project, "PhysGo/reference/LegacyKey/notes2.md", "unrelated");
	symlinkSync(outside, join(h.project, "PhysGo/reference/LegacyKey/review-link.md"));
	const symlinkBefore = snapshot(h.project);
	const symlinkResult = await h.read("inspect", { target: "references", query: "LegacyKey" });
	assert.equal(symlinkResult.ok, false);
	assert.equal((symlinkResult as { error: { code: string } }).error.code, "PATH_DENIED");
	assert.deepEqual(snapshot(h.project), symlinkBefore);
	rmSync(join(h.project, "PhysGo/reference/LegacyKey/review-link.md"));

	writeFile(h.project, "PhysGo/reference/CorruptKey/notes.md", "bad\u0000notes");
	const corruptBefore = snapshot(h.project);
	const corruptResult = await h.read("inspect", { target: "references" });
	assert.equal(corruptResult.ok, false);
	assert.equal((corruptResult as { error: { code: string } }).error.code, "STATE_CORRUPT");
	assert.deepEqual(snapshot(h.project), corruptBefore);

	// Repository branch: workflow_read op=inspect payload={target:"references", query?}
	const repo = await repositoryFixture(t);
	writeFile(repo.workspace, "PhysGo/reference/RepoKey/main.tex", "legacy tex\n");
	writeFile(repo.workspace, "PhysGo/reference/RepoKey/main.pdf", "legacy pdf\n");
	writeFile(
		repo.workspace,
		"PhysGo/reference/RepoKey/notes.md",
		'---\nkey: "RepoKey"\ntitle: "Repository legacy"\nstatus: pending-check\nnotesAreNotEvidence: true\n---\n\nRepo notes summary\n',
	);
	writeFile(repo.workspace, "PhysGo/reference/RepoKey/review-x.md", "# review\n");
	const outsideReview = join(repo.root, "outside-review.md");
	writeFileSync(outsideReview, "outside\n");
	symlinkSync(outsideReview, join(repo.workspace, "PhysGo/reference/RepoKey/review-link.md"));
	const repoBefore = snapshot(repo.workspace);
	const repoResult = await repo.read({ op: "inspect", payload: { target: "references", query: "RepoKey" } });
	assert.equal(repoResult.ok, false);
	assert.match((repoResult as { error: { code: string } }).error.code, /^(?:PATH_DENIED|PROJECT_READ_FAILED)$/u);
	assert.deepEqual(snapshot(repo.workspace), repoBefore);
	rmSync(join(repo.workspace, "PhysGo/reference/RepoKey/review-link.md"));
	const repoScanBefore = snapshot(repo.workspace);
	const repoScanResult = await repo.read({ op: "inspect", payload: { target: "references", query: "RepoKey" } });
	assert.equal(repoScanResult.ok, true, JSON.stringify(repoScanResult));
	const repoScan = (repoScanResult as { result: Record<string, unknown> }).result;
	assert.equal(repoScan.schemaVersion, "pg-legacy-references-1");
	assert.equal(repoScan.path, "PhysGo/reference");
	assert.equal(repoScan.exists, true);
	assert.equal(repoScan.total, 1);
	const repoEntries = repoScan.entries as {
		key: string;
		mainTex: { exists: boolean; size: number | null };
		mainPdf: { exists: boolean };
		notes: { exists: boolean; summary: string | null; notesAreNotEvidence: boolean };
		reviews: { name: string }[];
		notesAreNotEvidence: boolean;
	}[];
	assert.equal(repoEntries[0]?.key, "RepoKey");
	assert.equal(repoEntries[0]?.mainTex.exists, true);
	assert.equal(repoEntries[0]?.mainPdf.exists, true);
	assert.match(repoEntries[0]?.notes.summary ?? "", /Repo notes summary/);
	assert.equal(repoEntries[0]?.notes.notesAreNotEvidence, true);
	assert.equal(repoEntries[0]?.reviews[0]?.name, "review-x.md");
	assert.equal(
		repoEntries[0]?.reviews.some((review) => review.name === "review-link.md"),
		false,
	);
	assert.equal(repoEntries[0]?.notesAreNotEvidence, true);
	assert.deepEqual(snapshot(repo.workspace), repoScanBefore, "repository legacy read must leave tree unchanged");
	const schemaText = JSON.stringify(repo.tool.parameters);
	assert.ok(schemaText.includes("references"), "repositoryParameters must mention references inspect target");
	const repoMiss = await repo.read({ op: "inspect", payload: { target: "references", query: "Unknown" } });
	assert.equal(repoMiss.ok, true);
	assert.equal((repoMiss as { result: { entries: unknown[]; total: number } }).result.total, 1);
	assert.deepEqual((repoMiss as { result: { entries: unknown[] } }).result.entries, []);
	const repoNoTarget = await repo.read({ op: "inspect", payload: { target: "references" } });
	assert.equal(repoNoTarget.ok, true);
	writeFile(repo.workspace, "PhysGo/reference/Shared/notes.md", "PRIVATE_SHARED_NOTE");
	const linked = join(repo.workspace, "PhysGo/reference/Shared/notes.md");
	linkSync(linked, join(repo.workspace, "private-copy"));
	// Unrelated attachments never participate in the reference inventory.
	linkSync(linked, join(repo.workspace, "PhysGo/reference/RepoKey/download.cache"));
	const mixedBefore = snapshot(repo.workspace);
	const mixed = await repo.read({ op: "inspect", payload: { target: "references" } });
	assert.partialDeepStrictEqual(mixed, {
		ok: true,
		result: {
			complete: false,
			partial: true,
			total: 1,
			entries: [{ key: "RepoKey" }],
			skippedCount: 1,
			skipped: [{ key: "Shared", reason: "hard-link", files: 1 }],
		},
	});
	assert.doesNotMatch(JSON.stringify(mixed), /PRIVATE_SHARED_NOTE|private-copy/);
	assert.deepEqual(snapshot(repo.workspace), mixedBefore);
	assert.match(String((mixed as { result: { scope: string } }).result.scope), /main\.tex.*notes\.md/);
	const linkedReview = join(repo.workspace, "PhysGo/reference/Shared/review-x.md");
	symlinkSync(outsideReview, linkedReview);
	const isolated = await repo.read({ op: "inspect", payload: { target: "references" } });
	assert.partialDeepStrictEqual(isolated, {
		ok: true,
		result: { complete: false, entries: [{ key: "RepoKey" }], skipped: [{ key: "Shared", reason: "symlink" }] },
	});
	assert.doesNotMatch(JSON.stringify(isolated), /PRIVATE_SHARED_NOTE|outside-review/);
	rmSync(linkedReview);
	const linkedTex = join(repo.workspace, "PhysGo/reference/RepoKey/review-shared.md");
	linkSync(linked, linkedTex);
	const inaccessible = await repo.read({ op: "inspect", payload: { target: "references" } });
	assert.partialDeepStrictEqual(inaccessible, {
		ok: false,
		error: { code: "PATH_DENIED", details: { skippedCount: 2, skippedByReason: { "hard-link": 2 } } },
	});
	assert.match(JSON.stringify(inaccessible), /independent copies/);
	assert.doesNotMatch(JSON.stringify(inaccessible), /PRIVATE_SHARED_NOTE|private-copy/);
	rmSync(linkedTex);
	writeFile(repo.workspace, "PhysGo/reference/RepoKey/notes.md", "corrupt\u0000notes");
	const repoCorruptBefore = snapshot(repo.workspace);
	const repoCorrupt = await repo.read({ op: "inspect", payload: { target: "references" } });
	assert.equal(repoCorrupt.ok, false);
	assert.deepEqual(snapshot(repo.workspace), repoCorruptBefore);
});

test("W04 E shared schema/profile routes/derivation fields and connectorPorts web merge", async (t) => {
	assert.ok(INSPECT_TARGETS.includes("profile"));
	assert.equal(isExtendedInspectTarget("profile"), true);
	assert.ok(LOCAL_ACTIONS.literature.includes("search"));
	assert.ok(LOCAL_ACTIONS.literature.includes("watch"));
	assert.ok(LOCAL_ACTIONS.literature.includes("note_update"));
	for (const action of [
		"profile_add",
		"profile_update",
		"profile_pause",
		"profile_resume",
		"profile_delete",
		"profile_mark_reviewed",
	]) {
		assert.ok(LOCAL_ACTIONS.maintain.includes(action), action);
	}

	const profileRead = validateReadToolInput({
		op: "inspect",
		payload: {
			target: "profile",
			action: "search",
			directions: ["condensed-matter"],
			methods: ["ED"],
			includeInactive: true,
			profileId: "P1",
			query: "ED",
			limit: 10,
		},
	});
	assert.equal(profileRead.ok, true, JSON.stringify(profileRead));
	const badProfileRead = validateReadToolInput({
		op: "inspect",
		payload: { target: "profile", directions: "not-array" },
	});
	assert.equal(badProfileRead.ok, false);
	const badInactive = validateReadToolInput({
		op: "inspect",
		payload: { target: "profile", includeInactive: "yes" },
	});
	assert.equal(badInactive.ok, false);

	const profileApply = validateApplyToolInput({
		op: "maintain",
		payload: {
			action: "profile_add",
			kind: "method_experience",
			entry: { text: "Use ED" },
			profile: { entries: [] },
			profileId: "P1",
			directions: ["condensed-matter"],
			methods: ["ED"],
			applicability: "when L small",
			conditions: "low T",
			limits: "isotropic",
			origin: "user_explicit",
			status: "active",
			text: "Use ED",
			supersedes: "P0",
			supersededBy: null,
			expectedRevision: 1,
			reviewedAt: "2026-12-29T00:00:00.000Z",
			since: "2026-01-01",
			includeInactive: false,
			reason: "test",
		},
	});
	assert.equal(profileApply.ok, true, JSON.stringify(profileApply));

	const derivationApply = validateApplyToolInput({
		op: "derivation",
		payload: {
			action: "brief",
			phaseId: "01",
			sameSource: true,
			blindSpot: "none",
			projectionHash: "sha256:abc",
			contextFresh: true,
			candidateVisible: false,
			conventions: "Lorenz",
			locator: "Eq. 1",
			version: "2",
		},
	});
	assert.equal(derivationApply.ok, true, JSON.stringify(derivationApply));

	const saveApply = validateApplyToolInput({
		op: "save",
		payload: {
			referenceNotes: [{ key: "K1", section: "问题", content: "Q", expectedExistingHash: "sha256:abc" }],
		},
	});
	assert.equal(saveApply.ok, true, JSON.stringify(saveApply));
	const tooManyNotes = validateApplyToolInput({
		op: "save",
		payload: {
			referenceNotes: Array.from({ length: 51 }, (_, i) => ({ key: `K${i}`, section: "问题", content: "Q" })),
		},
	});
	assert.equal(tooManyNotes.ok, false);
	const badNoteField = validateApplyToolInput({
		op: "save",
		payload: { referenceNotes: [{ key: "K1", section: "问题", content: "Q", extra: 1 }] },
	});
	assert.equal(badNoteField.ok, false);

	const webCalls: { query: string; limit?: number }[] = [];
	const fakeWeb: HostConnectorPorts["web"] = {
		kind: "web",
		async search(input) {
			webCalls.push(input);
			return {
				ok: true,
				outcome: "read_only",
				data: {
					hits: [
						{
							title: "Synthetic hit",
							authors: ["A. Example"],
							year: 2026,
							source: "fake-web",
							fetchedAt: "2026-12-29T00:00:00.000Z",
						},
					],
					fetchedAt: "2026-12-29T00:00:00.000Z",
				},
			};
		},
		async verifyIdentifier() {
			throw new Error("not used");
		},
		async fetchUrl() {
			throw new Error("not used");
		},
	};
	const fakeDispatch = {
		async dispatch(request: { dispatchId: string }) {
			return { dispatchId: request.dispatchId, status: "completed" as const };
		},
		async lookup() {
			return undefined;
		},
		async cancel() {
			return undefined;
		},
	};
	let previewWebChecks = 0;
	const h = await localFixture(t, {
		connectors: { web: { enabled: true }, subagents: { enabled: true } },
		connectorPorts: { web: fakeWeb },
		dispatch: fakeDispatch,
		onBeforeApprove: () => {
			webCalls.length === 0 ? previewWebChecks++ : assert.fail("web search called before confirmation");
		},
	});
	const caps = await h.read("inspect", { target: "capabilities" });
	assert.equal(caps.ok, true);
	const capsResult = caps.result as {
		enabled: { actions: Record<string, string[]> };
	};
	assert.ok(
		capsResult.enabled.actions["run-plan"]?.length && capsResult.enabled.actions["run-plan"].length > 0,
		"dispatch subagents port must be merged with connectorPorts",
	);
	assert.ok(capsResult.enabled.actions.literature.includes("search"));
	const before = snapshot(h.project);
	const searchResult = await h.apply("literature", {
		action: "search",
		query: "synthetic finite difference",
		limit: 5,
	});
	assert.equal(searchResult.ok, true, JSON.stringify(searchResult));
	assert.equal(webCalls.length, 1);
	assert.equal(webCalls[0]?.query, "synthetic finite difference");
	assert.equal(webCalls[0]?.limit, 5);
	const result = (searchResult as { result: Record<string, unknown> }).result;
	assert.equal(result.action, "search");
	assert.equal(result.count, 1);
	assert.equal(result.executedViaHostPort, true);
	assert.equal(result.notesAreNotEvidence, true);
	assert.equal(previewWebChecks, 1);
	assert.deepEqual(snapshot(h.project), before, "web search apply must not write project files");
});

test("W04 rejection guards: non-UTF8 notes, invalid depth aliases, object source and legacy links fail closed", async (t) => {
	const h = await localFixture(t);
	await h.committed("record", {
		type: "reference",
		key: "StrictNotes2026",
		metadata: { title: "Strict Notes Reference", authors: ["A. Example"], year: 2026 },
	});
	const notes = join(h.project, "references/StrictNotes2026/notes.md");
	const original = readFileSync(notes);
	writeFileSync(notes, Buffer.concat([original, Buffer.from([0x0a, 0xe9, 0x20, 0xff, 0x0a])]));
	const before = snapshot(h.project);
	const nonUtf8 = await h.apply("save", {
		referenceNotes: [{ key: "StrictNotes2026", section: "问题", content: "new note" }],
	});
	assert.equal(nonUtf8.ok, false);
	assert.equal((nonUtf8 as { error: { code: string } }).error.code, "STATE_CORRUPT");
	assert.deepEqual(snapshot(h.project), before);

	const aliasDepth = await h.apply("record", {
		type: "claim-source",
		phaseId: "01",
		statementId: "S-alias",
		source: "SyntheticPaper2026",
		claimId: "C-ALIAS",
		verdict: "supported",
		locator: "Table 2",
		readDepth: "abstract-only",
	});
	assert.equal(aliasDepth.ok, false);
	assert.equal((aliasDepth as { error: { code: string } }).error.code, "INVALID_INPUT");

	const objectSource = auditClaimSourceRecord({
		verdict: "supported",
		source: { locator: "Eq. 1" },
		locator: "Eq. 1",
	});
	assert.equal(objectSource.hasSource, false);
	assert.ok(objectSource.findings.some((finding) => finding.code === "CLAIM_SOURCE_MISSING"));
	const phaseOnlySource = auditClaimSourceRecord({
		verdict: "supported",
		source: { phaseId: "01" },
		locator: "Eq. 1",
	});
	assert.equal(phaseOnlySource.hasSource, false);

	const legacy = await localFixture(t);
	const legacyRoot = join(legacy.project, "PhysGo/reference");
	writeFile(legacy.project, "PhysGo/reference/KeyA/notes.md", "regular notes");
	mkdirSync(join(legacyRoot, "KeyB"), { recursive: true });
	linkSync(join(legacyRoot, "KeyA/notes.md"), join(legacyRoot, "KeyB/notes.md"));
	const hardBefore = snapshot(legacy.project);
	const hard = await legacy.read("inspect", { target: "references" });
	assert.equal(hard.ok, false);
	assert.equal((hard as { error: { code: string } }).error.code, "PATH_DENIED");
	assert.deepEqual(snapshot(legacy.project), hardBefore);

	rmSync(join(legacyRoot, "KeyB"), { recursive: true, force: true });
	symlinkSync(join(legacyRoot, "KeyA"), join(legacyRoot, "KeyLink"));
	const symBefore = snapshot(legacy.project);
	const mixed = await legacy.read("inspect", { target: "references" });
	assert.partialDeepStrictEqual(mixed, {
		ok: true,
		result: {
			legacyReferences: {
				complete: false,
				partial: true,
				total: 1,
				entries: [{ key: "KeyA" }],
				skippedCount: 1,
				skipped: [{ key: "KeyLink", reason: "symlink", files: 0 }],
			},
		},
	});
	assert.deepEqual(snapshot(legacy.project), symBefore);
	const only = await localFixture(t);
	const onlyRoot = join(only.project, "PhysGo/reference");
	mkdirSync(onlyRoot, { recursive: true });
	symlinkSync(join(legacyRoot, "KeyA"), join(onlyRoot, "KeyLink"));
	const onlyBefore = snapshot(only.project);
	const sym = await only.read("inspect", { target: "references" });
	assert.equal(sym.ok, false);
	assert.equal((sym as { error: { code: string } }).error.code, "PATH_DENIED");
	assert.partialDeepStrictEqual(sym, { error: { details: { skippedByReason: { symlink: 1 } } } });
	assert.deepEqual(snapshot(only.project), onlyBefore);
	assert.deepEqual(snapshot(legacy.project), symBefore);
});
