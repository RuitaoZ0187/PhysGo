import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import type {
	HostProcessPort,
	ValidatedProcessInvocation,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";

function sha256(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

const OLD_PDF = Buffer.from("%PDF-1.4\nold synthetic deliverable bytes\n%%EOF\n", "latin1");

const CTEX_MULTIFILE_DOC = [
	"\\documentclass{ctexart}",
	"\\usepackage{amsmath}",
	"\\begin{document}",
	"\\title{合成验收标题}",
	"\\maketitle",
	"\\input{sections/intro}",
	"\\bibliographystyle{plain}",
	"\\bibliography{ref}",
	"\\end{document}",
	"",
].join("\n");

const CTEX_INTRO = [
	"\\section{引言}\\label{sec:intro}",
	"这是中文多文件段落，引用文献 \\cite{RefA}，含公式 $E = mc^2$。",
	"",
].join("\n");

const REF_BIB = [
	"@article{RefA,",
	" author = {A. Example and B. Sample},",
	" title = {Synthetic reference},",
	" journal = {Synthetic Journal},",
	" volume = {1},",
	" pages = {1--2},",
	" year = {2026},",
	"}",
	"",
].join("\n");

const BAD_TEX = "\\documentclass{article}\n\\begin{document}\n\\undefinedcontrolsequence\n\\end{document}\n";

const ZH_DOC = [
	"\\documentclass{article}",
	"\\usepackage{amsmath}",
	"\\begin{document}",
	"\\section{引言}\\label{sec:intro}",
	"我们在本节报告总能量 $E = mc^2$ 与数值 42。参见文献 \\cite{RefA} 和图 \\ref{fig:one}。",
	"\\begin{figure}",
	"\\centering",
	"\\caption{示意图}\\label{fig:one}",
	"\\end{figure}",
	"\\section{方法}\\label{sec:methods}",
	"本节包含公式环境：",
	"\\begin{equation}\\label{eq:main}",
	"a^2 + b^2 = c^2",
	"\\end{equation}",
	"结果见表 \\ref{tab:one}。",
	"\\begin{tabular}{cc}",
	"$A$ & $B$ \\\\",
	"1 & 2 \\\\",
	"\\end{tabular}",
	"\\label{tab:one}",
	"\\section{结果}\\label{sec:results}",
	"结果数值为 42，引用 \\cite{RefA}。",
	"\\end{document}",
	"",
].join("\n");

const ZH_SEC1_OLD = "我们在本节报告总能量 $E = mc^2$ 与数值 42。参见文献 \\cite{RefA} 和图 \\ref{fig:one}。";
const ZH_SEC1_NEW = "我们在本节给出总能量 $E = mc^2$、数值 42 与文献 \\cite{RefA} 的对照，并引用图 \\ref{fig:one}。";

const EN_SEC1 = [
	"\\section{Introduction}\\label{sec:intro}",
	"We report total energy $E = mc^2$ and the value 42 in this section. See Ref. \\cite{RefA} and Fig.~\\ref{fig:one}.",
	"\\begin{figure}",
	"\\centering",
	"\\caption{Schematic}\\label{fig:one}",
	"\\end{figure}",
	"",
].join("\n");

const EN_SEC1_NEW = [
	"\\section{Introduction}\\label{sec:intro}",
	"We present total energy $E = mc^2$, the value 42, and the comparison with Ref. \\cite{RefA}, and refer to Fig.~\\ref{fig:one}.",
	"\\begin{figure}",
	"\\centering",
	"\\caption{Schematic}\\label{fig:one}",
	"\\end{figure}",
	"",
].join("\n");

const EN_SEC2 = [
	"\\section{Methods}\\label{sec:methods}",
	"This section contains an equation environment:",
	"\\begin{equation}\\label{eq:main}",
	"a^2 + b^2 = c^2",
	"\\end{equation}",
	"Results are shown in Table~\\ref{tab:one}.",
	"\\begin{tabular}{cc}",
	"$A$ & $B$ \\\\",
	"1 & 2 \\\\",
	"\\end{tabular}",
	"\\label{tab:one}",
	"",
].join("\n");

const EN_SEC2_MANUAL = [
	"\\section{Methods}\\label{sec:methods}",
	"This section quotes the relation:",
	"\\begin{equation}\\label{eq:main}",
	"a^2 + b^2 = c^2",
	"\\end{equation}",
	"Results are listed in Table~\\ref{tab:one}.",
	"\\begin{tabular}{cc}",
	"$A$ & $B$ \\\\",
	"1 & 2 \\\\",
	"\\end{tabular}",
	"\\label{tab:one}",
	"",
].join("\n");

const EN_SEC3 = ["\\section{Results}\\label{sec:results}", "The result value is 42, citing \\cite{RefA}.", ""].join(
	"\n",
);

function joinDoc(sec1: string, sec2: string, sec3: string): string {
	return `\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n${sec1}${sec2}${sec3}\\end{document}\n`;
}

const EN_DOC = joinDoc(EN_SEC1, EN_SEC2, EN_SEC3);

type Payload = Record<string, unknown>;

type ManuscriptEnvelope =
	| {
			readonly ok: true;
			readonly op: string;
			readonly outcome: "committed" | "read_only";
			readonly readOnly: boolean;
			readonly write?: true;
			readonly result: Record<string, any>;
	  }
	| {
			readonly ok: false;
			readonly op: string;
			readonly outcome: string;
			readonly readOnly: boolean;
			readonly write?: true;
			readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, any> };
	  };

function envelope(result: ToolResult): ManuscriptEnvelope {
	const value = result.details as ManuscriptEnvelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 1000));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 1000));
	return value;
}

function snapshot(root: string) {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	const paths = [root, ...entries.map((entry) => join(entry.parentPath, entry.name))];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), path);
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha256(readFileSync(path)) : null];
	});
}

function makeSpyPort(): {
	readonly port: HostProcessPort;
	readonly calls: ValidatedProcessInvocation[];
} {
	const calls: ValidatedProcessInvocation[] = [];
	const port: HostProcessPort = {
		kind: "process",
		async run(invocation) {
			calls.push(invocation);
			return {
				ok: true,
				outcome: "read_only",
				data: { code: 0, signal: null, stdout: "", stderr: "", truncated: false, durationMs: 1 },
			};
		},
	};
	return { port, calls };
}

interface FixtureOptions {
	readonly tex?: { readonly enabled: boolean; readonly tools?: readonly string[] };
	readonly processPort?: HostProcessPort;
	readonly files?: Record<string, string | Buffer>;
}

interface HostFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly agentDir: string;
	readonly work: string;
	readonly host: RuntimeHost;
	readonly state: { approvals: number; confirms: number };
	rawApply(payload: Payload): Promise<ToolResult>;
	apply(payload: Payload): Promise<ManuscriptEnvelope>;
	inspect(payload?: Payload): Promise<ManuscriptEnvelope>;
	write(path: string, content: string | Buffer): void;
	read(path: string): Buffer;
	readText(path: string): string;
}

async function openHost(t: TestContext, options: FixtureOptions = {}): Promise<HostFixture> {
	const root = resolve(mkdtempSync(join(tmpdir(), "stage3-manuscript-host-")));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	for (const dir of [cwd, project, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	const write = (path: string, content: string | Buffer): void => {
		const target = join(project, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	for (const [path, content] of Object.entries(options.files ?? {})) write(path, content);
	const tex = options.tex ?? { enabled: true };
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			connectors: {
				tex: {
					enabled: tex.enabled,
					...(tex.tools === undefined ? {} : { tools: [...tex.tools] }),
				},
			},
		}),
	);
	const state = { approvals: 0, confirms: 0 };
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: {
			HOME: homeDir,
			TMPDIR: tmpDir,
			PI_CODING_AGENT_DIR: agentDir,
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
		},
		workflow: "local",
		workflowWriteRoot: work,
		...(options.processPort === undefined ? {} : { workflowConnectorPorts: { process: options.processPort } }),
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic manuscript host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				assert.match(request.body ?? "", /Preview digest:/);
				state.confirms += 1;
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(async () => {
		try {
			await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const rawApply = (payload: Payload): Promise<ToolResult> =>
		host.runtime.executeTool(APPLY, { op: "manuscript", payload });
	const read = (path: string): Buffer => readFileSync(join(project, path));
	const readText = (path: string): string => read(path).toString("utf8");
	return {
		root,
		cwd,
		project,
		agentDir,
		work,
		host,
		state,
		rawApply,
		apply: async (payload) => envelope(await rawApply(payload)),
		inspect: async (payload = {}) =>
			envelope(
				await host.runtime.executeTool(READ, { op: "inspect", payload: { target: "manuscript", ...payload } }),
			),
		write,
		read,
		readText,
	};
}

function statusFor(entries: readonly { key: string; status: string }[], key: string): string | undefined {
	return entries.find((entry) => entry.key === key)?.status;
}

test("host manuscript compile: Chinese multi-file citation xelatex succeeds via real process port and backs up old PDF", async (t) => {
	const h = await openHost(t, {
		files: {
			"project/main.pdf": OLD_PDF,
			"project/main.tex": CTEX_MULTIFILE_DOC,
			"project/sections/intro.tex": CTEX_INTRO,
			"project/ref.bib": REF_BIB,
		},
	});
	const confirmsBefore = h.state.confirms;
	const result = await h.apply({ action: "compile", tool: "xelatex" });
	assert.equal(result.ok, true, JSON.stringify(result).slice(0, 2000));
	if (!result.ok) return;
	assert.equal(result.op, "manuscript");
	assert.equal(result.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBefore + 1);
	const data = result.result;
	assert.equal(data.tool, "xelatex");
	assert.equal(data.targetPath, "project/main.tex");
	assert.equal(data.pdfProduced, true);
	assert.equal(data.compileStatus, "completed");
	assert.equal(data.visualStatus, "BLOCKED");
	assert.equal(data.delivered, true);
	assert.equal(data.deliverablePath, "project/main.pdf");
	const visual = await h.apply({ action: "render", path: "project/main.pdf" });
	assert.equal(visual.ok, true, JSON.stringify(visual).slice(0, 600));
	if (visual.ok) {
		const rendered = visual.result as unknown as { visualStatus: string; pages: { path: string }[] };
		assert.equal(rendered.visualStatus, "unchecked");
		assert.equal(rendered.pages.length, data.textCheck.pages);
		assert.equal(readFileSync(join(h.project, rendered.pages[0].path)).readUInt32BE(0), 0x89504e47);
	}
	assert.equal(data.readBackOk, true);
	assert.match(data.buildDir, /^project\/build\/r-[0-9a-f]{16}$/);
	assert.equal(data.log.exists, true);
	assert.equal(data.log.counts.fatalErrors, 0);
	assert.equal(data.textCheck.status, "ok");
	assert.ok(data.textCheck.pages >= 1);
	assert.match(data.textCheck.excerpt, /合成验收标题/);
	assert.equal(data.previousDeliverable.exists, true);
	assert.equal(data.previousDeliverable.path, "project/main.pdf");
	assert.equal(data.previousDeliverable.sha256, `sha256:${sha256(OLD_PDF)}`);
	assert.equal(data.previousDeliverable.bytes, OLD_PDF.length);
	assert.match(data.backupRef, /^project\/backup\/pdf-/);
	const backupEntries = readdirSync(join(h.project, "project/backup")).sort();
	assert.equal(backupEntries.length, 1);
	assert.equal(`project/backup/${backupEntries[0]}`, data.backupRef);
	const manifest = JSON.parse(h.readText(`${data.backupRef}/manifest.json`)) as {
		schemaVersion: string;
		backupId: string;
		action: string;
		files: { path: string; sha256: string; bytes: number }[];
	};
	assert.equal(manifest.schemaVersion, "pg-manuscript-backup-1");
	assert.equal(manifest.backupId, data.backupId);
	assert.equal(manifest.action, "compile");
	assert.equal(manifest.files.length, 1);
	assert.equal(manifest.files[0]?.path, "project/main.pdf");
	assert.equal(manifest.files[0]?.sha256, sha256(OLD_PDF));
	assert.equal(manifest.files[0]?.bytes, OLD_PDF.length);
	assert.deepEqual(h.read(`${data.backupRef}/files/project/main.pdf`), OLD_PDF);
	const pdf = h.read("project/main.pdf");
	assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
	assert.notDeepEqual(pdf, OLD_PDF);
	assert.equal(data.deliverableSha256, `sha256:${sha256(pdf)}`);
	assert.equal(data.pdfSha256, `sha256:${sha256(pdf)}`);
});

test("host manuscript compile failure keeps old PDF and existing backup untouched, failing closed on visual status", async (t) => {
	const sentinel = "synthetic existing backup marker\n";
	const h = await openHost(t, {
		files: {
			"project/main.pdf": OLD_PDF,
			"project/main.tex": BAD_TEX,
			"project/backup/pdf-sentinel/marker.txt": sentinel,
		},
	});
	const oldSha = sha256(OLD_PDF);
	const raw = await h.rawApply({ action: "compile", tool: "pdflatex" });
	const result = envelope(raw);
	assert.equal(raw.isError, true, JSON.stringify(raw).slice(0, 1000));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.op, "manuscript");
	assert.equal(result.outcome, "unknown");
	assert.equal(result.error.code, "IO_FAILED");
	assert.match(result.error.message, /pdflatex.*disallowed code|did not produce a valid PDF/i);
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);
	const backupRoot = join(h.project, "project/backup");
	assert.deepEqual(readdirSync(backupRoot).sort(), ["pdf-sentinel"]);
	assert.equal(readFileSync(join(backupRoot, "pdf-sentinel/marker.txt"), "utf8"), sentinel);
	const inspected = await h.inspect();
	assert.equal(inspected.ok, true, JSON.stringify(inspected).slice(0, 1000));
	if (!inspected.ok) return;
	const inspectData = inspected.result;
	assert.equal(inspectData.layout.mainPdf.exists, true);
	assert.equal(inspectData.layout.mainPdf.sha256, `sha256:${oldSha}`);
	assert.equal(inspectData.layout.mainPdf.bytes, OLD_PDF.length);
	assert.equal(inspectData.visualStatus, "BLOCKED");
	// Host-level failure reporting must retain the engine's compile failure facts.
	const details = result.error.details as
		| {
				visualStatus?: string;
				compileStatus?: string;
				pdfProduced?: boolean;
				previousDeliverable?: { exists?: boolean; path?: string; sha256?: string; bytes?: number };
		  }
		| undefined;
	assert.ok(
		details,
		`host workflow_apply error envelope dropped compile failure details: ${JSON.stringify(result).slice(0, 1000)}`,
	);
	assert.equal(details.previousDeliverable?.exists, true);
	assert.equal(details.previousDeliverable?.path, "project/main.pdf");
	assert.equal(details.previousDeliverable?.sha256, `sha256:${oldSha}`);
	assert.equal(details.previousDeliverable?.bytes, OLD_PDF.length);
	assert.equal(details.compileStatus, "failed");
	assert.equal(details.pdfProduced, false);
	assert.equal(details.visualStatus, "BLOCKED");
});

test("host manuscript compile fails closed when tex is disabled or the process port is disabled, and manuscript inspect is read-only staleCandidate", async (t) => {
	const spy = makeSpyPort();
	const h = await openHost(t, {
		tex: { enabled: false },
		processPort: spy.port,
		files: {
			"project/main.pdf": OLD_PDF,
			"project/main.tex": CTEX_MULTIFILE_DOC,
		},
	});
	const past = new Date(Date.now() - 60_000);
	utimesSync(join(h.project, "project/main.pdf"), past, past);

	const beforeInspect = snapshot(h.cwd);
	const inspectConfirms = h.state.confirms;
	const inspected = await h.inspect();
	assert.equal(inspected.ok, true, JSON.stringify(inspected).slice(0, 1000));
	assert.equal(inspected.outcome, "read_only");
	assert.equal(inspected.readOnly, true);
	assert.equal(h.state.confirms, inspectConfirms);
	assert.equal(spy.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeInspect);
	if (!inspected.ok) return;
	const inspectData = inspected.result;
	assert.equal(inspectData.target, "manuscript");
	assert.equal(inspectData.compile.enabled, false);
	assert.equal(inspectData.compile.status, "disabled");
	assert.equal(inspectData.visualStatus, "BLOCKED");
	const mainPdf = inspectData.layout.mainPdf;
	assert.equal(mainPdf.path, "project/main.pdf");
	assert.equal(mainPdf.exists, true);
	assert.equal(mainPdf.bytes, OLD_PDF.length);
	assert.equal(mainPdf.sha256, `sha256:${sha256(OLD_PDF)}`);
	assert.equal(mainPdf.magicValid, true);
	assert.equal(mainPdf.staleCandidate, true);
	assert.equal(mainPdf.staleReason, "source_newer_than_pdf");

	const beforeDisabled = snapshot(h.cwd);
	const disabledConfirms = h.state.confirms;
	const disabled = await h.apply({ action: "compile", tool: "pdflatex" });
	assert.equal(disabled.ok, false);
	if (disabled.ok) return;
	assert.equal(disabled.op, "manuscript");
	assert.equal(disabled.outcome, "not_committed");
	assert.equal(disabled.error.code, "DISABLED");
	assert.match(disabled.error.message, /tex connector is disabled/i);
	assert.equal(h.state.confirms, disabledConfirms);
	assert.equal(spy.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeDisabled);

	const disabledPortCalls: ValidatedProcessInvocation[] = [];
	const disabledPort: HostProcessPort = {
		kind: "process",
		disabled: true,
		async run(invocation) {
			disabledPortCalls.push(invocation);
			return {
				ok: false,
				outcome: "not_committed",
				error: { code: "DISABLED", message: "synthetic disabled process port" },
			};
		},
	};
	const noPort = await openHost(t, {
		tex: { enabled: true },
		processPort: disabledPort,
		files: {
			"project/main.pdf": OLD_PDF,
			"project/main.tex": CTEX_MULTIFILE_DOC,
		},
	});
	const beforeNoPort = snapshot(noPort.cwd);
	const noPortResult = await noPort.apply({ action: "compile", tool: "pdflatex" });
	assert.equal(noPortResult.ok, false);
	if (noPortResult.ok) return;
	assert.equal(noPortResult.outcome, "not_committed");
	assert.equal(noPortResult.error.code, "DISABLED");
	assert.match(noPortResult.error.message, /host process port is unavailable or disabled/i);
	assert.equal(noPort.state.confirms, 0);
	assert.equal(disabledPortCalls.length, 0);
	assert.deepEqual(snapshot(noPort.cwd), beforeNoPort);
});

test("host manuscript translation incremental preserves hand-edited target/formula with manual status and expectedHash failure writes nothing", async (t) => {
	const h = await openHost(t, { files: { "project/main.zh.tex": ZH_DOC } });
	const first = await h.apply({ action: "translate", content: EN_DOC });
	assert.equal(first.ok, true, JSON.stringify(first).slice(0, 2000));
	if (!first.ok) return;
	assert.equal(first.outcome, "committed");
	const firstData = first.result;
	assert.equal(firstData.mode, "full");
	assert.equal(firstData.changed, true);
	assert.equal(firstData.targetPath, "project/main.tex");
	assert.deepEqual(
		firstData.entries.map((entry: { key: string }) => entry.key),
		["sec-001", "sec-002", "sec-003"],
	);
	assert.ok(firstData.entries.every((entry: { ledgerStatus: string }) => entry.ledgerStatus === "translated"));
	assert.equal(statusFor(firstData.entryStatuses, "sec-001"), "fresh");
	assert.equal(h.readText("project/main.tex"), EN_DOC);
	assert.equal(existsSync(join(h.project, "project/translation/ledger.json")), true);

	const checkBefore = await h.apply({ action: "translate_check" });
	assert.equal(checkBefore.ok, true, JSON.stringify(checkBefore).slice(0, 2000));
	if (!checkBefore.ok) return;
	assert.equal(statusFor(checkBefore.result.entries, "sec-001"), "fresh");
	assert.equal(statusFor(checkBefore.result.entries, "sec-002"), "fresh");
	assert.equal(statusFor(checkBefore.result.entries, "sec-003"), "fresh");
	assert.equal(checkBefore.result.report.ok, true);
	assert.equal(checkBefore.result.reportPath, "project/review-translation.md");
	assert.match(h.readText("project/review-translation.md"), /## Entry statuses/);

	const manualTarget = EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL);
	h.write("project/main.tex", manualTarget);
	const zhEdited = ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_NEW);
	h.write("project/main.zh.tex", zhEdited);
	const candidateAfterSourceEdit = joinDoc(EN_SEC1_NEW, EN_SEC2, EN_SEC3);

	const incremental = await h.apply({ action: "translate", content: candidateAfterSourceEdit });
	assert.equal(incremental.ok, true, JSON.stringify(incremental).slice(0, 2000));
	if (!incremental.ok) return;
	assert.equal(incremental.outcome, "committed");
	const inc = incremental.result;
	assert.equal(inc.mode, "incremental");
	assert.equal(inc.changed, true);
	assert.equal(statusFor(inc.entries, "sec-001"), "fresh");
	assert.equal(statusFor(inc.entries, "sec-002"), "manual");
	assert.equal(statusFor(inc.entries, "sec-003"), "fresh");
	assert.equal(inc.manualPreserved.length, 1);
	assert.equal(inc.manualPreserved[0]?.key, "sec-002");
	assert.ok(inc.updatedKeys.includes("sec-001"));
	assert.ok(!inc.updatedKeys.includes("sec-003"));
	assert.equal(inc.conflicts.length, 0);
	const expectedTarget = manualTarget.replace(EN_SEC1, EN_SEC1_NEW);
	assert.equal(inc.translatedSha256, `sha256:${sha256(expectedTarget)}`);
	assert.match(inc.backupRef, /^project\/backup\//);
	assert.equal(h.readText(`${inc.backupRef}/files/project/main.tex`), manualTarget);
	assert.equal(h.readText("project/main.tex"), expectedTarget);
	assert.ok(h.readText("project/main.tex").includes(EN_SEC2_MANUAL));
	assert.ok(!h.readText("project/main.tex").includes(`${EN_SEC1}${EN_SEC2}`));

	const ledger = JSON.parse(h.readText("project/translation/ledger.json")) as {
		sourceSha256?: string;
		translatedSha256?: string;
		entries: { key: string; target: string; status: string }[];
	};
	assert.equal(statusFor(ledger.entries, "sec-001"), "translated");
	assert.equal(statusFor(ledger.entries, "sec-002"), "manual");
	assert.equal(statusFor(ledger.entries, "sec-003"), "translated");
	assert.equal(ledger.entries[1]?.target.includes("This section contains an equation environment:"), true);
	assert.equal(ledger.entries[1]?.target.includes("b^2 + a^2 = c^2"), false);
	assert.equal(ledger.sourceSha256, `sha256:${sha256(zhEdited)}`);
	assert.equal(ledger.translatedSha256, `sha256:${sha256(expectedTarget)}`);

	const ledgerBeforeCheck = h.readText("project/translation/ledger.json");
	const check = await h.apply({ action: "translate_check" });
	assert.equal(check.ok, true, JSON.stringify(check).slice(0, 2000));
	if (!check.ok) return;
	assert.equal(statusFor(check.result.entries, "sec-001"), "fresh");
	assert.equal(statusFor(check.result.entries, "sec-002"), "manual");
	assert.equal(statusFor(check.result.entries, "sec-003"), "fresh");
	assert.equal(statusFor(check.result.report.ledger.entries, "sec-002"), "manual");
	assert.equal(check.result.report.ledger.summary.manual, 1);
	assert.equal(check.result.report.ok, true);
	assert.match(check.result.report.warnings.join("\n"), /translation entry sec-002: manual/);
	assert.equal(h.readText("project/translation/ledger.json"), ledgerBeforeCheck);

	const beforeFailure = snapshot(h.cwd);
	const confirmsBeforeFailure = h.state.confirms;
	const targetBeforeFailure = h.readText("project/main.tex");
	const failed = await h.apply({ action: "translate", content: EN_DOC, expectedHash: "deadbeef" });
	assert.equal(failed.ok, false);
	if (failed.ok) return;
	assert.equal(failed.op, "manuscript");
	assert.equal(failed.outcome, "not_committed");
	assert.equal(failed.error.code, "CONFLICT");
	assert.equal(h.state.confirms, confirmsBeforeFailure);
	assert.deepEqual(snapshot(h.cwd), beforeFailure);
	assert.equal(h.readText("project/main.tex"), targetBeforeFailure);
	assert.equal(h.readText("project/translation/ledger.json"), ledgerBeforeCheck);
});
