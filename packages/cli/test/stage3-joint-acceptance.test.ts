// Stage 3 joint acceptance subset: one synthetic project/material chain
// spanning 0.0.8 -> 0.0.11 with W04/W05/W06/W07/W09/W10.1/W10.2/W03.
// Covered: reference five-column notes + Save Work referenceNotes + claim-source
// quote/contentHash bound to synthetic main.md; profile/derivation review and
// stale; real local python3 + xelatex multi-file/ref.bib citation + pdftotext;
// real pdflatex failure preserving old PDF; LOGIC-MEMORY preview/backup/restore;
// run-plan revise/budget-exhaustion/unknown/partial-gaps/negative awaiting
// acceptance; mock SSH fixed argv/deny/drift/unknown; mock Overleaf bind/status/
// diff/push grant reuse/new host session/revoke/rebind/pull/conflict and .git
// sentinel; mock peer 3/5 seats + onlineChecks verified/offline/not-found and
// wrong quorum rejection; translation manual/conflict/invariant/glossary/ledger
// schema gates; A03.3 read offset/line/PDF-unverified. Added: 0.0.8 web/paper
// mock loop (real staged %PDF- bytes + extracted text/quote bound to claim C1
// and reference main.md, HTML login rejection, title/author/version mismatch,
// explicit offline zero requests); SSH target workflow.json drift and
// readOnlyScripts hash/unregistered rejection; Overleaf copied parent-branch
// grant under a different sessionId (fork) re-confirm/deny zero push plus pull
// conflict zero local overwrite/remote conflict-copy backup. Host wiring is
// asserted directly (no PENDING fallback).
// Not covered / not claimed: real remote SSH/Overleaf hosts/accounts, real
// network/public web/paper APIs (mocked transport only), real model dispatch,
// visual PDF review (always BLOCKED), SessionManager.forkFrom API (copied-branch
// different-sessionId grant isolation is covered), semantic RG-MC
// over-extrapolation/scientific correctness, automatic
// acceptance/REVIEW/CLOSE/phase-status transitions.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ToolResult, WorkflowLocalDispatchPort, WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import { OVERLEAF_BINDING_RELATIVE_PATH } from "../../features/workflow/src/engine/connectors/overleaf.ts";
import type {
	HostProcessPort,
	OverleafRemoteFile,
	OverleafRemoteSnapshot,
	OverleafTransportPort,
	SubagentDispatchReceipt,
	SubagentPort,
	ValidatedProcessInvocation,
	WebConnectorPort,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../../features/workflow/src/engine/contracts/ports.ts";
import { failResult, okRead } from "../../features/workflow/src/engine/result.ts";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";
import { createLocalWorkflowProcessPort } from "../src/workflow-process-port.ts";

type Payload = Record<string, unknown>;
type EntryStatusRow = { readonly key: string; readonly status?: string; readonly ledgerStatus?: string };

interface Envelope {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly readOnly?: boolean;
	readonly write?: boolean;
	readonly result?: unknown;
	readonly warnings?: readonly string[];
	readonly error?: { readonly code: string; readonly message: string; readonly details?: Payload };
}

interface HostState {
	approvals: number;
	confirms: number;
	decisionAction: "approve" | "deny" | "cancel";
	readonly confirmationBodies: string[];
}

const PAPER_ID = "abcdefabcdefabcdefabcde6";
const READ = "workflow_read";
const APPLY = "workflow_apply";
const TOOLS = ["read", "write", "edit", "bash", READ, APPLY];

const PLAN_C1_C2 = `# Plan

大目标：Joint synthetic acceptance run-plan verification

完成标准：
- C1: produce a checked numeric result
- C2: produce a reproducible negative control
`;

const PLAN_C1 = `# Plan

完成标准：
- C1: distinguish the null hypothesis from the tested signal
`;

const JOINT_PAPER_TEXT = [
	"Synthetic Joint Paper (RefJoint2026)",
	"Abstract: A synthetic reference with a reproducible numerical control.",
	"Section 2 Results: Exact quoted conclusion from Table 2 confirms energy scaling.",
	"Conclusion: status=FAIL at h=0.125 must be preserved in downstream evidence.",
	"",
].join("\n");
const JOINT_QUOTE = "Exact quoted conclusion from Table 2 confirms energy scaling.";

const BRIEF = {
	objective: "Measure synthetic quantities under the bounded brief",
	backgroundFiles: ["work/input.txt"],
	constraints: ["Keep output within work"],
	outputFormat: "One synthetic structured result",
};

const DERIV_SCRIPT = `from pathlib import Path

h = 1 / 8
x0 = 1.0
f = lambda x: x * x
derivative = (f(x0 + h) - f(x0)) / h
error = abs(derivative - 2.0)
status = "PASS" if error < 0.08 else "FAIL"
line = f"h={h} derivative={derivative:.3f} error={error:.3f} status={status}"
Path("work/out.txt").write_text(line + "\\n", encoding="utf-8")
Path("research/compute-work/forward-diff.txt").write_text(line + "\\n", encoding="utf-8")
print(line)
`;

const PARAMS_TOML = 'step = 0.125\nlabel = "synthetic"\n';
const MAKEFILE = "run:\n\tpython3 leaf-01/run.py\n\tpython3 leaf-02/run.py\n";
const SINGLE_SCRIPT = "print('synthetic single-file entry')\n";
const NOTEBOOK = `${JSON.stringify(
	{
		cells: [
			{
				cell_type: "code",
				execution_count: null,
				metadata: {},
				outputs: [],
				source: ["print('synthetic notebook entry')\n"],
			},
		],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5,
	},
	null,
	2,
)}\n`;
const FORTRAN_SOLVER = [
	"! Synthetic multi-form compute entry; reads template/params.toml and calls single/run.py.",
	"program solver",
	"  implicit none",
	"  print *, 'synthetic fortran entry'",
	"end program solver",
	"",
].join("\n");

const OLD_PDF = Buffer.from("%PDF-1.4\nold synthetic joint deliverable bytes\n%%EOF\n", "latin1");

const CTEX_JOINT_DOC = [
	"\\documentclass{ctexart}",
	"\\usepackage{amsmath}",
	"\\usepackage{graphicx}",
	"\\begin{document}",
	"\\title{合成联合验收标题}",
	"\\maketitle",
	"\\section{Introduction}\\label{sec:intro}",
	"RefJoint2026 provides the synthetic reference bound cited here \\cite{RefJoint2026}.",
	"\\input{sections/results}",
	"\\bibliographystyle{plain}",
	"\\bibliography{ref}",
	"\\end{document}",
	"",
].join("\n");

const CTEX_RESULTS_SECTION = [
	"\\section{Results}\\label{sec:results}",
	"The leaf-01 computation produced energy=0.125000; the forward-difference control at h=0.125 returned derivative=2.125 error=0.125 status=FAIL.",
	"\\begin{equation}\\label{eq:energy}",
	"E_{\\mathrm{leaf-01}} = 0.125000",
	"\\end{equation}",
	"\\begin{table}[h]",
	"\\centering",
	"\\begin{tabular}{cc}",
	"Item & Value \\\\",
	"Energy & 0.125000 \\\\",
	"Status & FAIL \\\\",
	"\\end{tabular}",
	"\\caption{Leaf computation result for RefJoint2026.}\\label{tab:results}",
	"\\end{table}",
	"",
].join("\n");

const JOINT_REF_BIB = [
	"@article{RefJoint2026,",
	" author = {A. Example},",
	" title = {Synthetic Joint Reference},",
	" journal = {Synthetic Journal},",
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
	"我们在本节报告总能量 $E = mc^2$ 与数值 42。参见文献 \\cite{RefJoint2026} 和图 \\ref{fig:one}。",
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
	"结果数值为 42，引用 \\cite{RefJoint2026}。",
	"\\end{document}",
	"",
].join("\n");

const ZH_SEC1_OLD = "我们在本节报告总能量 $E = mc^2$ 与数值 42。参见文献 \\cite{RefJoint2026} 和图 \\ref{fig:one}。";
const ZH_SEC1_NEW =
	"我们在本节给出总能量 $E = mc^2$、数值 42 与文献 \\cite{RefJoint2026} 的对照，并引用图 \\ref{fig:one}。";
const ZH_SEC1_CONFLICT =
	"我们在冲突测试中重述总能量 $E = mc^2$、数值 42 与文献 \\cite{RefJoint2026} 的关系及图 \\ref{fig:one}。";

const EN_SEC1 = [
	"\\section{Introduction}\\label{sec:intro}",
	"We report total energy $E = mc^2$ and the value 42 in this section. See Ref. \\cite{RefJoint2026} and Fig.~\\ref{fig:one}.",
	"\\begin{figure}",
	"\\centering",
	"\\caption{Schematic}\\label{fig:one}",
	"\\end{figure}",
	"",
].join("\n");

const EN_SEC1_NEW = [
	"\\section{Introduction}\\label{sec:intro}",
	"We present total energy $E = mc^2$, the value 42, and the comparison with Ref. \\cite{RefJoint2026}, and refer to Fig.~\\ref{fig:one}.",
	"\\begin{figure}",
	"\\centering",
	"\\caption{Schematic}\\label{fig:one}",
	"\\end{figure}",
	"",
].join("\n");
const EN_SEC1_CONFLICT = [
	"\\section{Introduction}\\label{sec:intro}",
	"Hand-edited first section keeps total energy $E = mc^2$, the value 42, and a note on Ref. \\cite{RefJoint2026} plus Fig.~\\ref{fig:one}.",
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

const EN_SEC3 = [
	"\\section{Results}\\label{sec:results}",
	"The result value is 42, citing \\cite{RefJoint2026}.",
	"",
].join("\n");

function joinDoc(sec1: string, sec2: string, sec3: string): string {
	return `\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n${sec1}${sec2}${sec3}\\end{document}\n`;
}

const EN_DOC = joinDoc(EN_SEC1, EN_SEC2, EN_SEC3);

function leafScript(leaf: string, offset: number): string {
	return `import pathlib

params_path = pathlib.Path(__file__).resolve().parent.parent / "template" / "params.toml"
values = {}
for line in params_path.read_text(encoding="utf-8").splitlines():
    if "=" in line:
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
step = float(values["step"])
energy = ${offset} + step
out_path = pathlib.Path(__file__).resolve().parent / "out.dat"
out_path.write_text(f"leaf=${leaf} energy={energy:.6f}\\n", encoding="utf-8")
print(f"${leaf} energy={energy:.6f}")
`;
}

function manualContent(alphaLine: string): string {
	return `${[
		"# Custom Lab Manual (free-form; no fixed template headings are required)",
		"",
		"Handwritten preface: this text must survive every local update.",
		"",
		"## Entry Points",
		"",
		"Single entry: single/run.py",
		"Leaf tree: leaf-01/run.py and leaf-02/run.py with template/params.toml",
		"Notebook: analysis.ipynb; Fortran entry: fortran/solver.f90",
		"Make targets: Makefile",
		alphaLine,
		"",
		"## Notes",
		"",
		"handwritten note line that must survive section updates",
	].join("\n")}\n`;
}

function sha256Hex(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function sha256(value: Buffer | string): string {
	return `sha256:${sha256Hex(value)}`;
}

function makeTextPdf(lines: readonly string[]): Buffer {
	const pdfEscape = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
	const content = `${["BT /F1 12 Tf 50 740 Td 16 TL", ...lines.map((line) => `(${pdfEscape(line)}) Tj T*`), "ET", ""].join("\n")}`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (const [index, body] of objects.entries()) {
		offsets.push(Buffer.byteLength(pdf, "latin1"));
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
	}
	const xrefOffset = Buffer.byteLength(pdf, "latin1");
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(pdf, "latin1");
}

function snapshotTree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const stat = lstatSync(path);
			if (stat.isDirectory()) walk(path);
			else if (stat.isFile()) out[relative(root, path).split(sep).join("/")] = sha256(readFileSync(path));
			else out[relative(root, path).split(sep).join("/")] = "special";
		}
	};
	walk(root);
	return out;
}

function listFilePaths(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			const stat = lstatSync(path);
			if (stat.isDirectory()) walk(path);
			else out.push(relative(root, path).split(sep).join("/"));
		}
	};
	walk(root);
	return out.sort();
}

function writeFile(root: string, rel: string, content: string | Buffer): void {
	const path = join(root, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 1000));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 1000));
	return value;
}

function toolText(result: ToolResult): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function okRun(stdout = "mock-output\n") {
	return {
		ok: true as const,
		outcome: "read_only" as const,
		data: { code: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 1 },
	};
}

function unknownPortFailure() {
	return {
		ok: false as const,
		outcome: "unknown" as const,
		error: {
			code: "IO_FAILED" as const,
			message: "synthetic ssh process failure",
			details: { reason: "synthetic_process_failure" },
		},
	};
}

function tailAfterAlias(argv: readonly string[], alias = "lab"): string[] {
	const index = argv.indexOf(alias);
	assert.ok(index >= 0, `alias ${alias} missing in argv ${argv.join(" ")}`);
	return argv.slice(index + 1);
}

function encodeBytes(bytes: Buffer): { readonly encoding: "utf8" | "base64"; readonly content: string } {
	if (bytes.includes(0)) return { encoding: "base64", content: bytes.toString("base64") };
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { encoding: "base64", content: bytes.toString("base64") };
	return { encoding: "utf8", content: text };
}

interface StoredRemoteFile {
	readonly bytes: Buffer;
}

class MockOverleafPort implements OverleafTransportPort {
	readonly accountScope = "fixture-account";
	readonly kind = "overleaf" as const;

	disabled = false;

	readonly projects = new Map<string, { readonly files: Map<string, StoredRemoteFile>; revision: number }>();

	pushCalls = 0;

	fetchCalls = 0;

	constructor(projectId: string) {
		this.projects.set(projectId, { files: new Map(), revision: 0 });
	}

	setRemote(projectId: string, path: string, bytes: Buffer | string): void {
		const project = this.project(projectId);
		project.files.set(path, { bytes: Buffer.from(bytes) });
		project.revision += 1;
	}

	remoteBytes(projectId: string, path: string): Buffer | undefined {
		return this.project(projectId).files.get(path)?.bytes;
	}

	private project(projectId: string) {
		let project = this.projects.get(projectId);
		if (!project) {
			project = { files: new Map(), revision: 0 };
			this.projects.set(projectId, project);
		}
		return project;
	}

	async fetchSnapshot(input: { readonly projectId: string }): Promise<WorkflowResult<OverleafRemoteSnapshot>> {
		this.fetchCalls += 1;
		const project = this.project(input.projectId);
		const files: OverleafRemoteFile[] = [...project.files.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, stored]) => {
				const encoded = encodeBytes(stored.bytes);
				return { path, content: encoded.content, sha256: sha256(stored.bytes), encoding: encoded.encoding };
			});
		return okRead({ projectId: input.projectId, revision: `rev-${project.revision}`, files });
	}

	async pushFiles(input: {
		readonly projectId: string;
		readonly baseRevision: string;
		readonly files: readonly OverleafRemoteFile[];
	}): Promise<
		WorkflowResult<{
			readonly revision: string;
			readonly requestId: string;
			readonly files: readonly OverleafRemoteFile[];
		}>
	> {
		this.pushCalls += 1;
		const project = this.project(input.projectId);
		if (input.baseRevision !== `rev-${project.revision}`) {
			return failResult({
				code: "CONFLICT",
				message: `baseRevision mismatch: expected rev-${project.revision}, got ${input.baseRevision}`,
			});
		}
		for (const file of input.files) {
			const bytes =
				file.encoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
			assert.equal(sha256(bytes), file.sha256);
			project.files.set(file.path, { bytes });
		}
		project.revision += 1;
		return okRead({ revision: `rev-${project.revision}`, requestId: `req-${this.pushCalls}`, files: input.files });
	}
}

class MockWebPort implements WebConnectorPort {
	readonly kind = "web" as const;

	disabled = false;

	readonly calls: { method: string; input: Record<string, unknown> }[] = [];

	readonly failIdentifiers = new Set<string>();

	readonly notFoundIdentifiers = new Set<string>();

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
					title: "Public synthetic joint hit",
					authors: ["A. Author"],
					year: 2020,
					url: "https://example.org/joint-hit",
					source: "mock",
					fetchedAt: "2026-12-29T10:00:00.000Z",
				},
			],
			fetchedAt: "2026-12-29T10:00:00.000Z",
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
		if (this.notFoundIdentifiers.has(input.identifier)) {
			return okRead({
				identifier: input.identifier,
				identifierKind: input.kind ?? "doi",
				found: false,
				fetchedAt: "2026-12-29T10:00:00.000Z",
				source: "mock",
			});
		}
		return okRead({
			identifier: input.identifier,
			identifierKind: input.kind ?? "doi",
			found: true,
			title: "Public synthetic joint paper",
			authors: ["A. Author"],
			year: 2020,
			fetchedAt: "2026-12-29T10:00:00.000Z",
			source: "mock",
		});
	}

	async fetchUrl(input: {
		readonly url: string;
	}): Promise<WorkflowResult<{ readonly url: string; readonly content: string; readonly fetchedAt: string }>> {
		this.calls.push({ method: "fetchUrl", input: { ...input } });
		return okRead({ url: input.url, content: "public synthetic page", fetchedAt: "2026-12-29T10:00:00.000Z" });
	}
}

function stringLeaves(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) stringLeaves(item, out);
	else if (typeof value === "object" && value !== null)
		for (const item of Object.values(value)) stringLeaves(item, out);
	return out;
}

interface ReceiptSpec {
	readonly status?: SubagentDispatchReceipt["status"];
	readonly role?: string;
	readonly reviewVerdict?: SubagentDispatchReceipt["reviewVerdict"];
	readonly evidence?: string[];
	readonly filesWritten?: string[];
}

function workerJob(extra: Payload = {}): Payload {
	return { role: "worker", taskMode: "artifact", brief: BRIEF, ...extra };
}

function reviewerJob(args: { readonly reviewOf: string; readonly criterionIds: string[] }): Payload {
	return {
		role: "reviewer",
		taskMode: "evidence",
		brief: BRIEF,
		reviewOf: args.reviewOf,
		criterionIds: args.criterionIds,
		reviewMode: "new",
	};
}

function assignmentsFor(seats: readonly string[]): Payload[] {
	return seats.map((seat, index) => ({
		reviewerId: `reviewer-${index + 1}`,
		seat,
		role: seat,
	}));
}

function latestOverleafBackup(projectRoot: string, localRoot = "overleaf"): { dir: string; manifest: Payload } {
	const backupRoot = join(projectRoot, ...localRoot.split("/"), "backup");
	assert.ok(existsSync(backupRoot), "expected an overleaf backup root");
	const names = readdirSync(backupRoot)
		.filter((name) => name.startsWith("overleaf-"))
		.sort();
	assert.ok(names.length > 0, "expected an overleaf backup directory");
	const dir = join(backupRoot, names[names.length - 1]!);
	const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Payload;
	return { dir, manifest };
}

function statusFor(entries: readonly { key: string; status?: string; ledgerStatus?: string }[], key: string) {
	return entries.find((entry) => entry.key === key);
}

test("stage3 joint acceptance: 0.0.8->0.0.11 single synthetic project preserves artifacts, negative/uncovered/failed facts, and never auto-accepts", async (t: TestContext) => {
	const tempBase = join(process.cwd(), ".tmp");
	const createdTempBase = !existsSync(tempBase);
	mkdirSync(tempBase, { recursive: true });
	const root = mkdtempSync(join(tempBase, "stage3-joint-acceptance-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const projectRoot = join(cwd, "research");
	const workRoot = join(cwd, "work");
	const computeDir = join(projectRoot, "compute-work");
	const manuscriptRoot = join(projectRoot, "project");
	const sshConfigDir = join(root, "ssh-config");
	const sshConfigPath = join(sshConfigDir, "isolated_config");
	const statePath = join(projectRoot, "state", "state.json");
	let host: RuntimeHost | undefined;
	t.after(async () => {
		try {
			if (host) await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
			if (createdTempBase) {
				try {
					rmdirSync(tempBase);
				} catch {
					// another test/process may still use .tmp
				}
			}
		}
	});
	for (const dir of [
		cwd,
		projectRoot,
		workRoot,
		computeDir,
		manuscriptRoot,
		agentDir,
		homeDir,
		tmpDir,
		sshConfigDir,
	]) {
		mkdirSync(dir, { recursive: true });
	}
	seedProject(projectRoot);
	writeFileSync(sshConfigPath, "Host mock-joint\n  HostName 127.0.0.1\n  User phys\n");

	// Synthetic project materials: legacy reference library, compute tree,
	// uploads, bounded work evidence, and old manuscript inputs.
	writeFile(
		projectRoot,
		"PhysGo/reference/LegacyKey/main.tex",
		"\\documentclass{article}\\begin{document}Legacy\\end{document}\n",
	);
	writeFile(projectRoot, "PhysGo/reference/LegacyKey/main.pdf", "synthetic-legacy-pdf");
	writeFile(
		projectRoot,
		"PhysGo/reference/LegacyKey/notes.md",
		[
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
		].join("\n"),
	);
	writeFile(projectRoot, "PhysGo/reference/LegacyKey/review-2026-12-29.md", "# Legacy review\n");
	writeFile(
		projectRoot,
		"PhysGo/reference/LegacyKey/metadata.json",
		JSON.stringify({ title: "Legacy synthetic paper", doi: "10.1000/synthetic" }),
	);
	writeFile(computeDir, "template/params.toml", PARAMS_TOML);
	writeFile(computeDir, "leaf-01/run.py", leafScript("leaf-01", 0));
	writeFile(computeDir, "leaf-02/run.py", leafScript("leaf-02", 1));
	writeFile(computeDir, "single/run.py", SINGLE_SCRIPT);
	writeFile(computeDir, "Makefile", MAKEFILE);
	writeFile(computeDir, "analysis.ipynb", NOTEBOOK);
	writeFile(computeDir, "fortran/solver.f90", FORTRAN_SOLVER);
	writeFile(projectRoot, "uploads/sample.txt", "synthetic upload body\n");
	writeFile(projectRoot, "phases/01-energy/work/result.txt", "result");
	writeFile(workRoot, "input.txt", "synthetic bounded input");
	for (const name of [
		"c1-old.txt",
		"c2-old.txt",
		"c2-new.txt",
		"negative-result.txt",
		"review-c1.txt",
		"review-c2-old.txt",
		"review-c2-new.txt",
		"review-phase03.txt",
	]) {
		writeFile(projectRoot, `work/${name}`, `synthetic ${name} evidence\n`);
	}
	const overleafPort = new MockOverleafPort(PAPER_ID);
	const webPort = new MockWebPort();
	const publicDoi = "10.1103/PhysRevB.101.014001";
	const offlineDoi = "10.9999/joint.offline.1";
	const notFoundDoi = "10.9999/joint.notfound.1";
	const publicQuery = "public joint peer query";
	webPort.failIdentifiers.add(offlineDoi);
	webPort.notFoundIdentifiers.add(notFoundDoi);

	// Composite process port: ssh invocations are always answered by the mock
	// (never the real ssh binary or network); all other binaries (real local
	// xelatex/pdflatex/pdftotext) delegate to the real local process port.
	const localTexPort = createLocalWorkflowProcessPort({ allowedRoots: [root] });
	const sshCalls: ValidatedProcessInvocation[] = [];
	const localExecCalls: { readonly binary: string; readonly argv: readonly string[] }[] = [];
	const allowedLocalBinaries = new Set(["python3", "xelatex", "pdflatex", "bibtex", "pdftotext"]);
	const deniedLocalBinaries = new Set(["scp", "sftp", "rsync", "curl", "wget"]);
	let sshHandler: (invocation: ValidatedProcessInvocation) => unknown = () => okRun("mock srvstatus output\n");
	const processPort: HostProcessPort = {
		kind: "process",
		async run(invocation) {
			const copy: ValidatedProcessInvocation = {
				...invocation,
				argv: [...invocation.argv],
				env: { ...invocation.env },
			};
			if (invocation.binary === "ssh") {
				sshCalls.push(copy);
				return sshHandler(copy) as never;
			}
			if (deniedLocalBinaries.has(invocation.binary)) {
				return {
					ok: false,
					outcome: "not_committed",
					error: { code: "PATH_DENIED", message: `synthetic joint port denied ${invocation.binary}` },
				} as never;
			}
			if (!allowedLocalBinaries.has(invocation.binary)) {
				return {
					ok: false,
					outcome: "not_committed",
					error: { code: "PATH_DENIED", message: `synthetic joint port rejected ${invocation.binary}` },
				} as never;
			}
			localExecCalls.push({ binary: invocation.binary, argv: [...invocation.argv] });
			return localTexPort.run(copy as never) as never;
		},
	};

	// Fake subagent port: deterministic receipts only, no real model or network.
	const queue: ReceiptSpec[] = [];
	const hostPortCalls: {
		readonly dispatchId: string;
		readonly role: string;
		readonly taskMode: string;
		readonly phaseId: string;
		readonly runId: string;
		readonly budgetId: string;
	}[] = [];
	const localPortCalls: string[] = [];
	const receipts = new Map<string, SubagentDispatchReceipt>();
	const hostSubagentPort: SubagentPort = {
		kind: "subagents",
		async dispatch(request) {
			hostPortCalls.push({
				dispatchId: request.dispatchId,
				role: request.role,
				taskMode: request.taskMode,
				phaseId: request.phaseId,
				runId: request.runId,
				budgetId: request.budgetId,
			});
			const spec = queue.shift();
			assert.ok(spec, `receipt queue exhausted for ${request.role} ${request.dispatchId}`);
			const receipt: SubagentDispatchReceipt = {
				dispatchId: request.dispatchId,
				role: spec.role ?? request.role,
				status: spec.status ?? "completed",
				startedAt: "2026-12-29T00:00:00.000Z",
				...(spec.filesWritten !== undefined ? { filesWritten: spec.filesWritten } : {}),
				...(spec.evidence !== undefined ? { evidence: spec.evidence } : {}),
				...(request.role === "reviewer" && spec.reviewVerdict !== undefined
					? { reviewVerdict: spec.reviewVerdict }
					: {}),
			};
			receipts.set(request.dispatchId, receipt);
			return { ok: true, outcome: "read_only", data: receipt };
		},
		async status(dispatchId) {
			const receipt = receipts.get(dispatchId);
			return receipt === undefined
				? ({ ok: false, outcome: "not_committed", error: { code: "NOT_FOUND", message: dispatchId } } as never)
				: ({ ok: true, outcome: "read_only", data: receipt } as never);
		},
		async cancel(dispatchId) {
			const receipt: SubagentDispatchReceipt = {
				dispatchId,
				role: receipts.get(dispatchId)?.role ?? "worker",
				status: "cancelled",
				startedAt: "2026-12-29T00:00:00.000Z",
			};
			receipts.set(dispatchId, receipt);
			return { ok: true, outcome: "read_only", data: receipt };
		},
	};
	const localDispatch: WorkflowLocalDispatchPort = {
		async dispatch(request) {
			localPortCalls.push(request.dispatchId);
			const receipt: WorkflowLocalDispatchReceipt = { dispatchId: request.dispatchId, status: "completed" };
			return receipt;
		},
		async lookup() {
			return undefined;
		},
		async cancel() {
			return undefined;
		},
	};

	writeFile(
		agentDir,
		"workflow.json",
		JSON.stringify({
			schemaVersion: 3,
			projectRoot,
			computeDirs: [{ id: "local", path: computeDir }],
			connectors: {
				tex: { enabled: true },
				subagents: { enabled: true },
				overleaf: { enabled: true, projectId: PAPER_ID },
				ssh: {
					enabled: true,
					isolatedConfigPath: sshConfigPath,
					targets: [
						{ alias: "lab", host: "mock.lab.example", user: "phys", port: 22, description: "synthetic target" },
					],
				},
				web: { enabled: true },
			},
		}),
	);

	const hostState: HostState = {
		approvals: 0,
		confirms: 0,
		decisionAction: "approve",
		confirmationBodies: [],
	};
	host = await createRuntimeHost({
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
		workflowDispatch: localDispatch,
		workflowConnectorPorts: {
			process: processPort,
			subagents: hostSubagentPort,
			overleaf: overleafPort,
			web: webPort,
		},
		session: { tools: TOOLS },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeTodo: false,
		probeSandbox: () => ({ ok: true, message: "synthetic joint acceptance host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				hostState.approvals += 1;
				return { requestId: request.requestId, status: "approved" as const };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				hostState.confirms += 1;
				hostState.confirmationBodies.push(request.body ?? "");
				return {
					requestId: request.requestId,
					action: hostState.decisionAction,
					...(request.sessionChoice ? { scope: "session" as const } : {}),
				};
			},
		},
	});
	const activeHost = host;
	const apply = (op: string, payload: Payload) => activeHost.runtime.executeTool(APPLY, { op, payload });
	const read = (op: string, payload: Payload) => activeHost.runtime.executeTool(READ, { op, payload });
	const inspect = (target: string, payload: Payload = {}) =>
		activeHost.runtime.executeTool(READ, { op: "inspect", payload: { target, ...payload } });
	async function committed(op: string, payload: Payload): Promise<Payload> {
		const before = [hostState.approvals, hostState.confirms];
		const result = envelope(await apply(op, payload));
		assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1500));
		assert.equal(result.outcome, "committed", JSON.stringify(result).slice(0, 1500));
		assert.deepEqual(
			[hostState.approvals, hostState.confirms],
			before.map((count) => count + 1),
		);
		return result.result as Payload;
	}
	async function committedRead(target: string, payload: Payload = {}): Promise<Payload> {
		const gates = [hostState.approvals, hostState.confirms];
		const result = envelope(await inspect(target, payload));
		assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1500));
		assert.equal(result.outcome, "read_only", JSON.stringify(result).slice(0, 1500));
		assert.deepEqual([hostState.approvals, hostState.confirms], gates);
		return result.result as Payload;
	}

	// W04 minimal public web/paper mock loop on a separate product host (no real
	// network/account): real extractable PDF + text/quote bound to reference
	// main.md; HTML login page rejected; title/author/version mismatch flagged;
	// explicit offline environment exposes no web tools and makes zero requests.
	const webRoot = mkdtempSync(join(tmpdir(), "stage3-joint-web-"));
	t.after(() => rmSync(webRoot, { recursive: true, force: true }));
	const webWorkspace = join(webRoot, "workspace");
	const webAgentDir = join(webRoot, "agent");
	const webHome = join(webRoot, "home");
	const webTmp = join(webRoot, "tmp");
	for (const dir of [webWorkspace, webAgentDir, webHome, webTmp]) mkdirSync(dir, { recursive: true });
	const webCounters = { fetch: 0, dns: 0 };
	const webPaperPdf = makeTextPdf([
		"Synthetic Joint Paper",
		"A. Example",
		...JOINT_PAPER_TEXT.split("\n"),
		"Table 2 locator",
		"energy=0.125000 status=FAIL",
	]);
	const webFetchMock = async (url: string) => {
		const target = new URL(url);
		if (target.pathname.endsWith("login.pdf")) {
			return new Response("<html><body><form><input type='password'>Please login and sign in</form></body></html>", {
				status: 200,
				headers: { "content-type": "application/pdf" },
			});
		}
		if (target.pathname.endsWith("login.html") || target.pathname.endsWith("/account")) {
			return new Response("<html><body>Please login with password</body></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		}
		if (target.pathname.endsWith(".pdf")) {
			return new Response(webPaperPdf as unknown as ConstructorParameters<typeof Response>[0], {
				status: 200,
				headers: { "content-type": "application/pdf" },
			});
		}
		return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
	};
	const webDnsMock = async () => {
		webCounters.dns += 1;
		return [{ address: "93.184.216.34", family: 4 }];
	};
	const webHostOptions = {
		cwd: webWorkspace,
		agentDir: webAgentDir,
		homeDir: webHome,
		tmpDir: webTmp,
		productTools: true,
		includeSubagents: false,
		includeGoal: false,
		includeTodo: false,
		includeAskUser: false,
		probeSandbox: () => ({ ok: true, message: "synthetic web/paper mock host" }),
		webResearchOptions: {
			dnsResolve: webDnsMock,
			fetchImpl: async (url: string) => {
				webCounters.fetch += 1;
				return webFetchMock(url);
			},
		},
	};
	let webExtractedQuote = JOINT_QUOTE;
	let webExtractedLocator = "Table 2";
	const webHost = await createRuntimeHost({
		...webHostOptions,
		env: {
			HOME: webHome,
			TMPDIR: webTmp,
			PI_CODING_AGENT_DIR: webAgentDir,
			PATH: "/usr/bin:/bin",
			LANG: "C. UTF-8",
		},
	});
	const parseToolPayload = (result: ToolResult): Payload => JSON.parse(toolText(result) || "{}") as Payload;
	const savedWebTmpdir = process.env.TMPDIR;
	try {
		assert.ok(webHost.runtime.activeToolNames.includes("web_fetch"));
		assert.ok(webHost.runtime.activeToolNames.includes("paper_fetch"));
		const webFetchPdf = parseToolPayload(
			await webHost.runtime.executeTool("web_fetch", { url: "https://example.com/article.pdf" }),
		);
		assert.equal(webFetchPdf.ok, true);
		assert.equal(webFetchPdf.contentKind, "pdf");
		assert.equal(webFetchPdf.binary, true);
		assert.equal(webFetchPdf.evidenceLevel, "downloaded");
		assert.equal(webFetchPdf.contentSha256, sha256Hex(webPaperPdf));
		assert.match(String(webFetchPdf.contentSha256), /^[0-9a-f]{64}$/);
		const stagedPdfPath = String((webFetchPdf.staging as Payload).path);
		assert.ok(stagedPdfPath.startsWith(webWorkspace));
		assert.equal(existsSync(stagedPdfPath), true);
		const pdfExtractTmp = join(webWorkspace, ".tmp", "pdf-extract");
		mkdirSync(pdfExtractTmp, { recursive: true });
		process.env.TMPDIR = pdfExtractTmp;
		const matchedPaper = parseToolPayload(
			await webHost.runtime.executeTool("paper_fetch", {
				url: "https://example.com/article.pdf",
				expected: { title: "Synthetic Joint Paper", authors: ["A. Example"] },
			}),
		);
		assert.equal(matchedPaper.ok, true);
		assert.equal(matchedPaper.kind, "pdf");
		assert.equal(matchedPaper.contentKind, "pdf");
		assert.equal(matchedPaper.evidenceLevel, "downloaded");
		assert.equal(matchedPaper.contentSha256, sha256Hex(webPaperPdf));
		assert.equal(
			(matchedPaper.verification as Payload).status,
			"matched",
			JSON.stringify({ warnings: matchedPaper.warnings, staging: matchedPaper.staging }),
		);
		const matchedFields = (matchedPaper.verification as Payload).fields as Payload;
		assert.equal((matchedFields.title as Payload).status, "matched");
		assert.equal((matchedFields.authors as Payload).status, "matched");
		const preview = String((matchedPaper.staging as Payload).textPreview ?? "");
		assert.match(preview, /Synthetic Joint Paper/);
		assert.match(preview, /A\. Example/);
		assert.ok(preview.includes(JOINT_QUOTE));
		assert.match(preview, /energy=0\.125000 status=FAIL/);
		const previewLine = preview
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.includes("Exact quoted conclusion from Table 2"));
		const extractedLine = previewLine?.slice(previewLine.indexOf("Exact quoted conclusion from Table 2"));
		assert.equal(extractedLine, JOINT_QUOTE, "real staged PDF pdftotext preview must equal the claim quote");
		assert.ok(preview.includes("Table 2"));
		webExtractedQuote = extractedLine ?? JOINT_QUOTE;
		webExtractedLocator = "Table 2";

		const mismatchPaper = parseToolPayload(
			await webHost.runtime.executeTool("paper_fetch", {
				url: "https://example.com/article.pdf",
				expected: { title: "Different Title", authors: ["B. Other"] },
			}),
		);
		assert.equal(mismatchPaper.ok, true);
		assert.equal((mismatchPaper.verification as Payload).status, "mismatch");
		const mismatchFields = (mismatchPaper.verification as Payload).fields as Payload;
		assert.equal((mismatchFields.title as Payload).status, "mismatch");
		assert.equal((mismatchFields.authors as Payload).status, "mismatch");
		const versionMismatchPaper = parseToolPayload(
			await webHost.runtime.executeTool("paper_fetch", {
				arxivId: "2301.12345v2",
				kind: "pdf",
				expected: { version: 3 },
			}),
		);
		assert.equal(versionMismatchPaper.ok, true);
		assert.equal((versionMismatchPaper.verification as Payload).status, "mismatch");
		const versionFields = (versionMismatchPaper.verification as Payload).fields as Payload;
		assert.equal((versionFields.version as Payload).status, "mismatch");
		assert.equal((versionFields.version as Payload).actual, 2);

		const stagedBeforeLogin = existsSync(webWorkspace)
			? readdirSync(join(webWorkspace, ".tmp", "web-research")).length
			: 0;
		const loginPdf = parseToolPayload(
			await webHost.runtime.executeTool("paper_fetch", { url: "https://example.com/login.pdf" }),
		);
		assert.equal(loginPdf.ok, false);
		assert.equal(loginPdf.code, "E_WEB_CONTENT_TYPE");
		assert.match(String(loginPdf.detail), /full text not obtained/i);
		assert.match(String(loginPdf.detail), /login/i);
		assert.equal(
			readdirSync(join(webWorkspace, ".tmp", "web-research")).length,
			stagedBeforeLogin,
			"rejected HTML login page must not stage a PDF",
		);
		const loginHtml = parseToolPayload(
			await webHost.runtime.executeTool("web_fetch", { url: "https://example.com/account" }),
		);
		assert.equal(loginHtml.ok, true);
		assert.equal(loginHtml.contentKind, "html");
		assert.equal(loginHtml.binary, undefined);
		assert.ok(
			(loginHtml.warnings as string[]).some(
				(warning) => warning.includes("login/authentication markers") && warning.includes("full text not obtained"),
			),
		);
		assert.ok(webCounters.fetch >= 6);
		assert.ok(webCounters.dns >= 1);
	} finally {
		process.env.TMPDIR = savedWebTmpdir;
		await webHost.dispose();
	}
	const offlineCounters = { fetch: 0, dns: 0 };
	const offlineWebHost = await createRuntimeHost({
		...webHostOptions,
		env: {
			HOME: webHome,
			TMPDIR: webTmp,
			PI_CODING_AGENT_DIR: webAgentDir,
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			PI_OFFLINE: "1",
		},
		webResearchOptions: {
			dnsResolve: async () => {
				offlineCounters.dns += 1;
				return [{ address: "93.184.216.34", family: 4 }];
			},
			fetchImpl: async (url: string) => {
				offlineCounters.fetch += 1;
				return webFetchMock(url);
			},
		},
	});
	try {
		assert.equal(offlineWebHost.runtime.activeToolNames.includes("web_fetch"), false);
		assert.equal(offlineWebHost.runtime.activeToolNames.includes("paper_fetch"), false);
		const offlineResult = await offlineWebHost.runtime
			.executeTool("web_fetch", { url: "https://example.com/article.pdf" })
			.catch((error: unknown) => ({ isError: true, error: String(error) }));
		assert.equal(offlineResult.isError, true);
		assert.equal(offlineCounters.fetch, 0);
		assert.equal(offlineCounters.dns, 0);
	} finally {
		await offlineWebHost.dispose();
	}

	// -----------------------------------------------------------------------
	// W04 evidence (0.0.8): reference notes, notes not evidence, claim-source,
	// claim report, legacy read-only library.
	// -----------------------------------------------------------------------
	const refResult = await committed("record", {
		type: "reference",
		key: "RefJoint2026",
		metadata: {
			title: "Synthetic Joint Reference",
			authors: ["A. Example"],
			year: 2026,
			journal: "Synthetic Journal",
			version: "2",
		},
		mainContent: JOINT_PAPER_TEXT,
	});
	assert.equal(refResult.changed, true);
	const paperMainPath = join(projectRoot, "references/RefJoint2026/main.md");
	assert.equal(existsSync(paperMainPath), true);
	const paperMainText = readFileSync(paperMainPath, "utf8");
	assert.ok(
		paperMainText.includes(webExtractedQuote),
		"reference main.md must hold the exact quote extracted from the mocked PDF",
	);
	const notesPath = join(projectRoot, "references/RefJoint2026/notes.md");
	const notesContent = readFileSync(notesPath, "utf8");
	for (const section of ["问题", "方法", "结论", "与本研究关系", "引用注意"]) {
		assert.ok(notesContent.includes(`## ${section}`), `missing W04 notes section ${section}`);
	}
	assert.match(notesContent, /notesAreNotEvidence: true/);
	assert.match(notesContent, /version: "2"/);
	assert.match(notesContent, /readingStatus: pending-read/);
	assert.match(notesContent, /downloaded: false/);
	writeFileSync(notesPath, `${notesContent}\n手写段落保留。\n`);
	const saveNotes = await committed("save", {
		referenceNotes: [{ key: "RefJoint2026", section: "结论", content: JOINT_QUOTE }],
	});
	assert.equal(saveNotes.changed, true);
	assert.ok((saveNotes.writtenPaths as string[]).includes("references/RefJoint2026/notes.md"));
	const notesAfterSave = readFileSync(notesPath, "utf8");
	assert.ok(notesAfterSave.includes("手写段落保留。"));
	assert.ok(notesAfterSave.includes(JOINT_QUOTE));
	assert.equal((notesAfterSave.match(/wf:ref-note:start/g) ?? []).length, 1);
	const noteRepeat = envelope(
		await apply("save", {
			referenceNotes: [{ key: "RefJoint2026", section: "结论", content: JOINT_QUOTE }],
		}),
	);
	assert.equal(noteRepeat.ok, true, JSON.stringify(noteRepeat).slice(0, 1200));
	assert.equal((noteRepeat.result as Payload).changed, false);
	assert.deepEqual((noteRepeat.result as Payload).writtenPaths, []);
	assert.equal(readFileSync(notesPath, "utf8"), notesAfterSave);
	const notesBeforeMismatch = snapshotTree(join(projectRoot, "references/RefJoint2026"));
	const noteMismatch = envelope(
		await apply("save", {
			referenceNotes: [
				{
					key: "RefJoint2026",
					section: "方法",
					content: "并发",
					expectedExistingHash: "sha256:nope",
				},
			],
		}),
	);
	assert.equal(noteMismatch.ok, false);
	assert.equal(noteMismatch.error?.code, "CONFLICT");
	assert.deepEqual(snapshotTree(join(projectRoot, "references/RefJoint2026")), notesBeforeMismatch);

	const legacyRoot = join(projectRoot, "PhysGo/reference");
	const legacyBefore = snapshotTree(legacyRoot);
	const refInspect = envelope(await inspect("references", { query: "LegacyKey" }));
	assert.equal(refInspect.ok, true, JSON.stringify(refInspect).slice(0, 1200));
	assert.equal(refInspect.outcome, "read_only");
	const refInspectData = refInspect.result as Payload;
	const legacy = refInspectData.legacyReferences as Payload;
	assert.equal(legacy.exists, true);
	assert.equal(legacy.total, 1);
	assert.equal(legacy.notesAreNotEvidence, true);
	const legacyEntry = (legacy.entries as Payload[])[0] as Payload;
	assert.equal(legacyEntry.key, "LegacyKey");
	assert.equal((legacyEntry.notes as Payload).pendingRead, true);
	assert.equal((legacyEntry.notes as Payload).notesAreNotEvidence, true);
	assert.equal(legacyEntry.notesAreNotEvidence, true);
	assert.deepEqual(snapshotTree(legacyRoot), legacyBefore, "legacy reference inspect must be read-only");
	const ownRefInspect = await committedRead("references", { query: "RefJoint2026" });
	assert.equal(ownRefInspect.found, true);
	const ownNotesState = ownRefInspect.notesState as Payload;
	assert.equal(ownNotesState.notesAreNotEvidence, true);
	assert.equal(ownNotesState.downloaded, false);
	assert.equal(ownNotesState.readingStatus, "pending-read");
	assert.equal(ownNotesState.hasW04Sections, true);

	const confirmsBeforeLowDepth = hostState.confirms;
	const lowDepth = envelope(
		await apply("record", {
			type: "claim-source",
			phaseId: "01",
			statementId: "S-1",
			claimId: "C-LOW",
			claim: "Low-depth claim",
			verdict: "supported",
			locator: "Table 2",
			source: "RefJoint2026",
			readDepth: "metadata-only",
		}),
	);
	assert.equal(lowDepth.ok, false);
	assert.equal(lowDepth.error?.code, "INVALID_INPUT");
	assert.equal(
		hostState.confirms,
		confirmsBeforeLowDepth,
		"metadata-only supporting claim must fail before confirmation",
	);
	assert.equal(existsSync(join(projectRoot, "records/claim-sources/C-LOW.json")), false);

	await committed("record", {
		type: "claim-source",
		phaseId: "01",
		statementId: "S-1",
		claimId: "C1",
		claim: "Claim one",
		verdict: "supported",
		locator: webExtractedLocator,
		source: "RefJoint2026",
		version: "1",
		readDepth: "full-text",
		quote: webExtractedQuote,
		context: "Synthetic context",
		retrievedAt: "2026-12-29T00:00:00.000Z",
		contentHash: sha256(JOINT_PAPER_TEXT),
	});
	await committed("record", {
		type: "claim-source",
		phaseId: "01",
		statementId: "S-1",
		claimId: "C2",
		claim: "Claim two",
		verdict: "contradicted",
		locator: "Eq. (3)",
		source: "RefJoint2026",
		version: "2",
		sourceKind: "supplement",
		supersedes: "C1",
	});
	await committed("record", {
		type: "claim-source",
		phaseId: "01",
		statementId: "S-1",
		claimId: "C3",
		claim: "Claim three",
		verdict: "insufficient",
		source: "RefJoint2026",
		notes: "Notes remain non-evidence.",
	});
	const c3Raw = JSON.parse(readFileSync(join(projectRoot, "records/claim-sources/C3.json"), "utf8")) as Payload;
	assert.equal(c3Raw.locator, "");
	assert.equal(c3Raw.notesAreNotEvidence, true);
	const claimReport = await committed("literature", { action: "claim_report", phaseId: "01" });
	assert.equal(claimReport.totalClaims, 3);
	assert.equal(claimReport.notesAreNotEvidence, true);
	assert.equal(claimReport.advisory, true);
	assert.equal(claimReport.acceptance, false);
	const reportDoc = JSON.parse(
		readFileSync(join(projectRoot, "phases/01-energy/records/claim-report.json"), "utf8"),
	) as Payload;
	assert.equal(reportDoc.advisory, true);
	assert.equal(reportDoc.acceptance, false);
	assert.equal(reportDoc.notesAreNotEvidence, true);
	const claims = reportDoc.claims as Payload[];
	const claimC1 = claims.find((claim) => claim.claimId === "C1")!;
	const claimC2 = claims.find((claim) => claim.claimId === "C2")!;
	const claimC3 = claims.find((claim) => claim.claimId === "C3")!;
	assert.deepEqual(claimC1.supersededBy, ["C2"]);
	assert.equal(claimC1.readDepth, "full-text");
	assert.equal(claimC1.version, "1");
	assert.equal(claimC2.supersedes, "C1");
	assert.equal(claimC2.sourceKind, "supplement");
	assert.equal(claimC3.hasLocator, false);
	assert.equal(claimC3.source, "RefJoint2026");
	assert.ok(
		(reportDoc.warnings as string[]).some(
			(warning) => warning.includes("C3") && warning.includes("hasLocator=false"),
		),
	);
	const groups = reportDoc.statementGroups as Payload[];
	assert.equal(groups.length, 1);
	const group = groups[0]!;
	assert.equal(group.statementId, "S-1");
	assert.deepEqual(group.verdictCounts, { supported: 0, contradicted: 1, insufficient: 1, ambiguous: 0 });
	assert.equal(group.conflict, false);
	assert.equal(group.partialSupport, false);
	assert.equal(group.status, "mixed");
	assert.deepEqual(group.claimIds, ["C2", "C3"]);

	const litInspectData = await committedRead("literature");
	const claimSources = litInspectData.claimSources as Payload;
	assert.equal(claimSources.total, 3);
	const litC1 = (claimSources.records as Payload[]).find((record) => record.claimId === "C1")!;
	const litC3 = (claimSources.records as Payload[]).find((record) => record.claimId === "C3")!;
	assert.equal(litC1.readDepth, "full-text");
	assert.equal(litC1.version, "1");
	assert.equal(litC1.hasLocator, true);
	assert.equal(litC3.hasLocator, false);
	assert.equal(litC3.notesAreNotEvidence, true);
	assert.equal((litInspectData.claimReports as Payload[])[0]!.valid, true);
	assert.equal((litInspectData.legacyReferences as Payload).total, 1);
	assert.equal((litInspectData.legacyReferences as Payload).notesAreNotEvidence, true);

	const claimAudit = await (async () => {
		const gates = [hostState.approvals, hostState.confirms];
		const result = envelope(
			await read("audit", {
				kind: "claim-source",
				phaseId: "01",
				sourceText: JOINT_PAPER_TEXT,
			}),
		);
		assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1200));
		assert.equal(result.outcome, "read_only");
		assert.deepEqual([hostState.approvals, hostState.confirms], gates);
		return result.result as Payload;
	})();
	assert.equal(claimAudit.offlineOnly, true);
	assert.ok((claimAudit.missingLocatorCount as number) >= 1);
	const auditFindings = claimAudit.findings as Payload[];
	assert.ok(
		auditFindings.some((finding) => finding.code === "CLAIM_LOCATOR_MISSING" && finding.severity === "reminder"),
	);
	assert.ok(auditFindings.some((finding) => finding.code === "CLAIM_QUOTE_LOCATED"));
	const auditC3 = (claimAudit.records as Payload[]).find((record) => record.claimId === "C3")!;
	assert.equal(auditC3.hasLocator, false);
	assert.equal(auditC3.quoteStatus, null);
	const claimAuditNegative = await committedReadAudit();
	async function committedReadAudit(): Promise<Payload> {
		const result = envelope(
			await read("audit", {
				kind: "claim-source",
				phaseId: "01",
				sourceText: "Unrelated synthetic source text without the claimed quote.",
			}),
		);
		assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1200));
		return result.result as Payload;
	}
	assert.equal(claimAuditNegative.offlineOnly, true);
	assert.ok(
		(claimAuditNegative.findings as Payload[]).some((finding) => finding.code === "CLAIM_QUOTE_NOT_LOCATED"),
		"quote/source mismatch must be reported, not silently accepted",
	);

	// -----------------------------------------------------------------------
	// W05 profile/derivation (0.0.8): user profile sidecar, origin separation,
	// review lifecycle, derivation brief/checkpoint/review (advisory only).
	// -----------------------------------------------------------------------
	const profileFirst = await committed("maintain", {
		action: "profile_add",
		kind: "method_experience",
		text: "Use finite difference checks for derivative terms",
		directions: ["statistics", "sse"],
		methods: ["ed", "fd"],
		applicability: "when discretising derivatives in SSE/ED models",
		origin: "user_explicit",
	});
	const profileEntry = profileFirst.entry as Payload;
	assert.match(String(profileEntry.id), /^P-\d{3}$/);
	assert.equal(profileEntry.origin, "user_explicit");
	assert.equal(profileEntry.status, "active");
	const profileObserved = await committed("maintain", {
		action: "profile_add",
		kind: "method_experience",
		text: "Observed trick: normalize derivative residuals by two h",
		directions: ["statistics", "sse"],
		methods: ["ed"],
		applicability: "ED residual diagnostics",
		origin: "observed_inference",
	});
	const observedEntry = profileObserved.entry as Payload;
	const profileSearch = await committedRead("profile", { action: "search", directions: ["statistics"] });
	assert.equal(profileSearch.advisory, true);
	assert.equal(profileSearch.acceptance, false);
	assert.ok((profileSearch.entries as Payload[]).some((entry) => entry.id === profileEntry.id));
	assert.ok(!(profileSearch.entries as Payload[]).some((entry) => entry.origin === "observed_inference"));
	assert.ok(
		(profileSearch.suggestions as Payload[]).some(
			(entry) => entry.id === observedEntry.id && entry.origin === "observed_inference" && entry.advisory === true,
		),
	);
	const profileReviewBefore = await committedRead("profile", { action: "review" });
	assert.equal(profileReviewBefore.reviewedAt, null);
	assert.ok(
		(profileReviewBefore.pending as Payload).added &&
			((profileReviewBefore.pending as Payload).added as unknown[]).length >= 2,
	);
	assert.equal(profileReviewBefore.advisory, true);
	assert.equal(profileReviewBefore.acceptance, false);
	const profileMarked = await committed("maintain", { action: "profile_mark_reviewed" });
	assert.equal(profileMarked.changed, true);
	assert.equal(typeof profileMarked.reviewedAt, "string");
	const profileReviewAfter = await committedRead("profile", { action: "review" });
	assert.equal((profileReviewAfter.pending as Payload).total, 0);
	assert.equal((profileReviewAfter.summary as Payload).changesSinceReview, 0);

	await committed("plan", {
		phaseId: "02",
		phase: { kind: "derivation", slug: "derivation", title: "Synthetic derivation" },
		targetPlanState: "draft",
		content: "# Plan\nDerive the sign direction.\n",
	});
	await committed("plan", { phaseId: "02", targetPlanState: "approved" });
	const briefDoc = [
		"# PHYSICS-BRIEF",
		"",
		"## Problem",
		"Determine the sign direction of B - A.",
		"",
		"## Conventions",
		"Body text states B - A.",
		"",
		"## Assumptions",
		"Supplement table states A - B (v3).",
		"",
		"## Route",
		"Compare body and supplement statements.",
		"",
		"## Pre-registered branches",
		"Keep body convention if supplement version differs.",
		"",
		"## Blind boundaries",
		"Use only body, supplement and program output.",
		"",
	].join("\n");
	const briefResult = await committed("derivation", {
		action: "brief",
		phaseId: "02",
		content: briefDoc,
		status: "approved",
		approvalMarker: "user",
	});
	assert.match(String(briefResult.briefHash), /^sha256:[0-9a-f]{64}$/);
	assert.deepEqual(briefResult.staleReasons, []);
	const checkpoint = await committed("derivation", {
		action: "checkpoint",
		phaseId: "02",
		outcome: "provisional",
		summary: "Checkpoint bound to approved brief",
		assumptions: ["Body B - A; supplement A - B (v3)"],
		limits: ["Program output direction recorded separately (v2)"],
	});
	assert.equal(checkpoint.targetPath, "phases/02-derivation/work/02-01/DERIVATION-CHECKPOINT.json");
	assert.equal(checkpoint.briefHash, briefResult.briefHash);
	const derivationInspect = await committedRead("derivation", { phaseId: "02" });
	const derivCheckpoint = derivationInspect.checkpoint as Payload;
	assert.equal(derivCheckpoint.exists, true);
	assert.equal(derivCheckpoint.stale, false);
	assert.deepEqual(derivCheckpoint.staleReasons, []);
	assert.equal((derivCheckpoint.checkpoint as Payload).briefHash, briefResult.briefHash);
	const derivationReview = await committed("derivation", {
		action: "review",
		phaseId: "02",
		mode: "blind",
		verdict: "inconclusive",
		summary: "Blind review without isolation metadata",
		conventions: ["Body Eq.(3): B - A (v1)"],
		assumptions: ["Supplement Table S2: A - B (v3)"],
		limits: ["Program output direction (v2)"],
	});
	const reviewReport = derivationReview.report as Payload;
	assert.equal(reviewReport.advisory, true);
	assert.equal(reviewReport.acceptance, false);
	assert.equal(reviewReport.independentBlind, false);
	assert.ok(
		(derivationReview.warnings as string[]).some((warning) =>
			/lacks isolation evidence|not an independent blind/i.test(warning),
		),
	);
	const blindReportPath = join(projectRoot, "phases/02-derivation/work/02-01/reviews/DERIVATION-REVIEW-blind.json");
	assert.equal(existsSync(blindReportPath), true);
	const blindReportDoc = JSON.parse(readFileSync(blindReportPath, "utf8")) as Payload;
	assert.equal(blindReportDoc.advisory, true);
	assert.equal(blindReportDoc.acceptance, false);
	assert.equal(blindReportDoc.independentBlind, false);
	assert.equal(existsSync(join(projectRoot, "phases/02-derivation/REVIEW.json")), false);

	// -----------------------------------------------------------------------
	// W09 run-plan pre-acceptance setup: two approved plans (01 multi-criterion,
	// 03 negative), shared budget, initial dispatches, approved-plan revision.
	// -----------------------------------------------------------------------
	await committed("plan", { phaseId: "01", planId: "01-01", content: PLAN_C1_C2, targetPlanState: "draft" });
	await committed("plan", { phaseId: "01", targetPlanState: "approved" });
	await committed("plan", {
		phaseId: "03",
		phase: { slug: "work", title: "Work" },
		content: PLAN_C1,
		targetPlanState: "draft",
	});
	await committed("plan", { phaseId: "03", targetPlanState: "approved" });
	for (const phaseId of ["04", "05", "06"] as const) {
		await committed("plan", {
			phaseId,
			phase: { slug: `stress-${phaseId}`, title: `Stress ${phaseId}` },
			content: phaseId === "06" ? PLAN_C1_C2 : PLAN_C1,
			targetPlanState: "draft",
		});
		await committed("plan", { phaseId, targetPlanState: "approved" });
	}
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 8,
		roles: ["worker", "reviewer"],
	};
	const init1 = await committed("run-plan", {
		action: "init",
		phaseId: "01",
		budgetId: "joint-shared-budget",
		budget,
		multiPlan: true,
	});
	const init3 = await committed("run-plan", {
		action: "init",
		phaseId: "03",
		budgetId: "joint-shared-budget",
		budget,
		multiPlan: true,
	});
	const readRun = (result: Payload): Payload =>
		JSON.parse(readFileSync(join(projectRoot, String(result.runPath)), "utf8")) as Payload;
	assert.equal(readRun(init1).multiPlan, true);
	assert.equal(readRun(init3).multiPlan, true);
	assert.equal(readRun(init1).budgetId, "joint-shared-budget");
	assert.equal(readRun(init3).budgetId, "joint-shared-budget");

	queue.push(
		{ status: "completed", filesWritten: ["work/c1-old.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c1.txt"] },
		{ status: "completed", filesWritten: ["work/c2-old.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c2-old.txt"] },
		{ status: "completed", filesWritten: ["work/negative-result.txt"] },
		{ status: "completed", filesWritten: ["work/c2-new.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c2-new.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-phase03.txt"] },
	);
	const w1 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...workerJob({ criterionIds: ["C1"] }),
	});
	const r1 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] }),
	});
	const w2 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...workerJob({ criterionIds: ["C2"] }),
	});
	const r2 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] }),
	});
	const p3Worker = await committed("run-plan", {
		action: "dispatch",
		phaseId: "03",
		...workerJob({ criterionIds: ["C1"] }),
	});
	assert.equal(w1.role, "worker");
	assert.equal(r1.role, "reviewer");
	assert.equal(r1.verdict, "pass");
	assert.equal(r2.verdict, "pass");
	assert.equal(p3Worker.role, "worker");
	assert.equal(hostPortCalls.length, 5);
	assert.ok(hostPortCalls.every((call) => call.budgetId === "joint-shared-budget"));
	assert.equal(localPortCalls.length, 0, "host-injected SubagentPort must win over local dispatch");

	// Re-approve PLAN 01 with a C2 wording refinement before taking the
	// no-auto-acceptance baseline snapshot.
	await committed("advance", { phaseId: "01", transition: "reset", reason: "approved plan revision" });
	await committed("plan", {
		phaseId: "01",
		planId: "01-01",
		content: PLAN_C1_C2.replace(
			"- C2: produce a reproducible negative control",
			"- C2: produce a reproducible null-control result",
		),
		targetPlanState: "draft",
	});
	await committed("plan", { phaseId: "01", targetPlanState: "approved" });

	// Real local compute artifacts are generated before W09 delivery conditions
	// reference them as grounded evidence with declared sha256/bytes/value.
	const computePreWrite = await activeHost.runtime.executeTool("write", {
		path: "work/deriv.py",
		content: DERIV_SCRIPT,
	});
	assert.notEqual(computePreWrite.isError, true, JSON.stringify(computePreWrite).slice(0, 1000));
	const computePreBash = await activeHost.runtime.executeTool("bash", { command: "python3 -B work/deriv.py" });
	assert.equal((computePreBash.details as { exitCode?: number | null }).exitCode, 0, toolText(computePreBash));
	const computePreLeaf = await activeHost.runtime.executeTool("bash", {
		command: "python3 -B research/compute-work/leaf-01/run.py && python3 -B research/compute-work/leaf-02/run.py",
	});
	assert.equal((computePreLeaf.details as { exitCode?: number | null }).exitCode, 0, toolText(computePreLeaf));
	const computeLeaf1 = readFileSync(join(computeDir, "leaf-01", "out.dat"), "utf8");
	const computeLeaf2 = readFileSync(join(computeDir, "leaf-02", "out.dat"), "utf8");
	const computeForwardDiff = readFileSync(join(computeDir, "forward-diff.txt"), "utf8");
	assert.equal(computeLeaf1, "leaf=leaf-01 energy=0.125000\n");
	assert.equal(computeLeaf2, "leaf=leaf-02 energy=1.125000\n");
	assert.match(computeForwardDiff, /h=0\.125 derivative=2\.125 error=0\.125 status=FAIL/);
	const computeLeaf1Bytes = Buffer.byteLength(computeLeaf1);
	const computeForwardBytes = Buffer.byteLength(computeForwardDiff);
	const computeLeaf1Sha = sha256Hex(computeLeaf1);
	const computeForwardSha = sha256Hex(computeForwardDiff);

	const stateBeforeAcceptance = readFileSync(statePath, "utf8");
	const confirmsBeforeAcceptance = hostState.confirms;
	const approvalsBeforeAcceptance = hostState.approvals;

	// -----------------------------------------------------------------------
	// W09 run-plan completion: revise keeps old C1 evidence, marks C2 stale,
	// budget unchanged, re-dispatch C2; both runs stop at awaiting_acceptance;
	// negative outcome preserved; nothing writes state/REVIEW/CLOSE/acceptance.
	// -----------------------------------------------------------------------
	const revised = await committed("run-plan", { action: "revise", phaseId: "01", reason: "C2 refined" });
	assert.equal(revised.revision, 1);
	assert.equal(revised.scopeBounded, true);
	assert.deepEqual(revised.affectedCriteria, ["C2"]);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w2.dispatchId), String(r2.dispatchId)].sort(),
	);
	const phase01AfterRevise = readRun(init1);
	assert.equal(phase01AfterRevise.status, "running");
	assert.equal(phase01AfterRevise.revision, 1);
	assert.equal((phase01AfterRevise.dispatches as Payload[]).length, 4);
	assert.deepEqual(phase01AfterRevise.budget, budget);
	assert.equal(phase01AfterRevise.budgetId, "joint-shared-budget");
	const byIdRevise = new Map(
		(phase01AfterRevise.dispatches as Payload[]).map((dispatch) => [String(dispatch.dispatchId), dispatch]),
	);
	assert.notEqual(byIdRevise.get(String(w1.dispatchId))?.stale, true);
	assert.notEqual(byIdRevise.get(String(r1.dispatchId))?.stale, true);
	assert.equal(byIdRevise.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byIdRevise.get(String(r2.dispatchId))?.stale, true);
	assert.ok((byIdRevise.get(String(w2.dispatchId))?.staleReasons as string[]).includes("criterion_changed:C2"));

	const w2new = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...workerJob({ criterionIds: ["C2"] }),
	});
	const r2new = await committed("run-plan", {
		action: "dispatch",
		phaseId: "01",
		...reviewerJob({ reviewOf: String(w2new.dispatchId), criterionIds: ["C2"] }),
	});
	assert.equal(w2new.revision, 1);
	assert.equal(r2new.revision, 1);
	assert.equal(r2new.verdict, "pass");
	assert.equal((readRun(init1).dispatches as Payload[]).length, 6);
	const completed1 = await committed("run-plan", {
		action: "complete",
		phaseId: "01",
		summary: "C1 old review + C2 new review complete",
		conditions: [
			{
				id: "C1",
				status: "pass",
				outcome: "positive",
				evidence: [`compute-work/leaf-01/out.dat#sha256=${computeLeaf1Sha}`, "work/c1-old.txt"],
				reason: `real compute leaf-01 bytes=${computeLeaf1Bytes} value=energy=0.125000`,
				reviewerDispatchId: r1.dispatchId,
			},
			{
				id: "C2",
				status: "pass",
				outcome: "positive",
				evidence: [`compute-work/forward-diff.txt#sha256=${computeForwardSha}`, "work/c2-new.txt"],
				reason: `real compute control bytes=${computeForwardBytes} status=FAIL`,
				reviewerDispatchId: r2new.dispatchId,
			},
		],
	});
	assert.equal(completed1.status, "awaiting_acceptance");
	assert.equal(completed1.acceptanceWritten, false);
	assert.equal(completed1.deliveryStatus, "awaiting_acceptance");
	const delivery1 = completed1.delivery as Payload;
	assert.equal(delivery1.status, "awaiting_acceptance");
	assert.deepEqual(delivery1.gaps, []);
	assert.deepEqual(
		(delivery1.reviews as Payload[]).map((review) => [
			review.criterionId,
			review.reviewerDispatchId,
			review.accepted,
		]),
		[
			["C1", r1.dispatchId, true],
			["C2", r2new.dispatchId, true],
		],
	);
	const phase01Final = readRun(init1);
	assert.equal(phase01Final.status, "awaiting_acceptance");
	const byIdFinal = new Map(
		(phase01Final.dispatches as Payload[]).map((dispatch) => [String(dispatch.dispatchId), dispatch]),
	);
	assert.notEqual(byIdFinal.get(String(w1.dispatchId))?.stale, true);
	assert.equal(byIdFinal.get(String(r1.dispatchId))?.verdict, "pass");
	assert.equal(byIdFinal.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byIdFinal.get(String(r2.dispatchId))?.stale, true);

	const p3Reviewer = await committed("run-plan", {
		action: "dispatch",
		phaseId: "03",
		...reviewerJob({ reviewOf: String(p3Worker.dispatchId), criterionIds: ["C1"] }),
	});
	assert.equal(p3Reviewer.role, "reviewer");
	assert.equal(p3Reviewer.verdict, "pass");
	const completed3 = await committed("run-plan", {
		action: "complete",
		phaseId: "03",
		summary: "negative discrimination delivered",
		conditions: [
			{
				id: "C1",
				status: "pass",
				outcome: "negative",
				evidence: [`compute-work/forward-diff.txt#sha256=${computeForwardSha}`, "work/negative-result.txt"],
				reason: `real compute negative control bytes=${computeForwardBytes} status=FAIL`,
				reviewerDispatchId: p3Reviewer.dispatchId,
			},
		],
	});
	assert.equal(completed3.status, "awaiting_acceptance");
	assert.equal(completed3.acceptanceWritten, false);
	const delivery3 = completed3.delivery as Payload;
	assert.equal(delivery3.status, "awaiting_acceptance");
	assert.equal((delivery3.conditions as Payload[])[0]!.outcome, "negative");
	const phase03Final = readRun(init3);
	assert.equal(phase03Final.status, "awaiting_acceptance");
	const report3 = readFileSync(
		join(projectRoot, `phases/03-work/runs/${String(phase03Final.runId)}/RUN-REPORT.md`),
		"utf8",
	);
	assert.match(report3, /outcome=negative/);
	assert.doesNotMatch(report3, /outcome=positive/);
	assert.doesNotMatch(report3, /acceptanceWritten:\s*true/i);
	assert.doesNotMatch(report3, /^\s*##\s*Acceptance\b/im);
	assert.equal(report3.includes("Acceptance written: false"), true);

	assert.equal(hostPortCalls.length, 8);
	assert.deepEqual(
		hostPortCalls.map((call) => call.role),
		["worker", "reviewer", "worker", "reviewer", "worker", "worker", "reviewer", "reviewer"],
	);
	assert.ok(hostPortCalls.every((call) => call.budgetId === "joint-shared-budget"));
	assert.equal(localPortCalls.length, 0);
	const runPlanInspect = await committedRead("run-plan", { phaseId: "01" });
	const inspectedRun = (runPlanInspect.runs as Payload[])[0]!;
	assert.equal(inspectedRun.revision, 1);
	assert.equal(inspectedRun.multiPlan, true);
	assert.equal((inspectedRun.delivery as Payload).status, "awaiting_acceptance");
	assert.equal((inspectedRun.delivery as Payload).acceptanceWritten, false);
	assert.match(
		String((delivery1.conditions as Payload[])[0]!.reason),
		new RegExp(`bytes=${Buffer.byteLength(computeLeaf1)}`),
	);
	assert.ok(
		String(((delivery1.conditions as Payload[])[0]!.evidence as string[])[0]).includes(`#sha256=${computeLeaf1Sha}`),
	);
	assert.match(
		String((delivery1.conditions as Payload[])[1]!.reason),
		new RegExp(`bytes=${Buffer.byteLength(computeForwardDiff)}`),
	);
	assert.match(report3, /status=FAIL/);

	// -----------------------------------------------------------------------
	// 0.0.9 run-plan negative controls: shared budget exhaustion across plans,
	// unknown dispatch freeze without re-dispatch, and partial delivery gaps for
	// forged/missing evidence and missing independent reviewer.
	// -----------------------------------------------------------------------
	const gapsBudget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 4,
		roles: ["worker", "reviewer"],
	};
	const init6 = await committed("run-plan", {
		action: "init",
		phaseId: "06",
		budgetId: "joint-gaps-budget",
		budget: gapsBudget,
		multiPlan: true,
	});
	queue.push(
		{ status: "completed", filesWritten: ["work/c1-old.txt"] },
		{ status: "completed", filesWritten: ["work/c2-new.txt"] },
	);
	const w6c1 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "06",
		...workerJob({ criterionIds: ["C1"] }),
	});
	const w6c2 = await committed("run-plan", {
		action: "dispatch",
		phaseId: "06",
		...workerJob({ criterionIds: ["C2"] }),
	});
	const partial6 = await committed("run-plan", {
		action: "complete",
		phaseId: "06",
		summary: "deliberately incomplete conditions",
		conditions: [
			{
				id: "C1",
				status: "pass",
				outcome: "positive",
				evidence: [`compute-work/forward-diff.txt#sha256=${"0".repeat(64)}`],
			},
			{
				id: "C2",
				status: "pass",
				outcome: "positive",
				evidence: ["work/missing-evidence.txt"],
			},
		],
	});
	assert.equal(partial6.acceptanceWritten, false);
	const partial6Delivery = partial6.delivery as Payload;
	assert.equal(partial6Delivery.status, "partial");
	const partial6Gaps = partial6Delivery.gaps as string[];
	assert.ok(partial6Gaps.some((gap) => gap.includes("evidence unverified: C1") && gap.includes("sha256 mismatch")));
	assert.ok(partial6Gaps.some((gap) => gap.includes("evidence unverified: C2") && gap.includes("not found")));
	assert.ok(partial6Gaps.some((gap) => gap.includes("missing independent review: C1")));
	assert.ok(partial6Gaps.some((gap) => gap.includes("missing independent review: C2")));
	assert.ok(w6c1.dispatchId && w6c2.dispatchId);
	assert.ok(readRun(init6).runId);
	const report6 = readFileSync(
		join(projectRoot, `phases/06-stress-06/runs/${String(readRun(init6).runId)}/RUN-REPORT.md`),
		"utf8",
	);
	assert.match(report6, /evidence unverified: C1/);
	assert.match(report6, /missing independent review: C1/);
	assert.match(report6, /Acceptance written: false/);

	const init4 = await committed("run-plan", {
		action: "init",
		phaseId: "04",
		budgetId: "joint-shared-budget",
		budget,
		multiPlan: true,
	});
	const callsBeforeBudgetExhausted = hostPortCalls.length;
	const exhausted = envelope(
		await apply("run-plan", { action: "dispatch", phaseId: "04", ...workerJob({ criterionIds: ["C1"] }) }),
	);
	assert.equal(exhausted.ok, false);
	assert.equal(exhausted.error?.code, "CONFLICT");
	assert.match(exhausted.error?.message ?? "", /dispatch budget exhausted|maxDispatches/);
	assert.equal(hostPortCalls.length, callsBeforeBudgetExhausted, "budget rejection must not call SubagentPort");
	assert.ok(init4.runId);
	const cancelled4 = await committed("run-plan", {
		action: "cancel",
		phaseId: "04",
		reason: "shared budget exhaustion verified",
	});
	assert.equal(cancelled4.status, "cancelled");

	const unknownBudget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 2,
		roles: ["worker", "reviewer"],
	};
	const init5 = await committed("run-plan", {
		action: "init",
		phaseId: "05",
		budgetId: "joint-unknown-budget",
		budget: unknownBudget,
		multiPlan: true,
	});
	queue.push({ status: "unknown" });
	const unknownDispatch = await committed("run-plan", {
		action: "dispatch",
		phaseId: "05",
		...workerJob({ criterionIds: ["C1"] }),
	});
	assert.equal(unknownDispatch.status, "unknown");
	assert.equal(unknownDispatch.unknown, true);
	const callsAfterUnknown = hostPortCalls.length;
	const secondUnknown = envelope(
		await apply("run-plan", { action: "dispatch", phaseId: "05", ...workerJob({ criterionIds: ["C1"] }) }),
	);
	assert.equal(secondUnknown.ok, false);
	assert.equal(secondUnknown.error?.code, "CONFLICT");
	assert.equal(hostPortCalls.length, callsAfterUnknown, "unknown dispatch must freeze without re-dispatch");
	const completeUnknown = envelope(
		await apply("run-plan", {
			action: "complete",
			phaseId: "05",
			conditions: [{ id: "C1", status: "pass", outcome: "positive", evidence: ["compute-work/leaf-01/out.dat"] }],
		}),
	);
	assert.equal(completeUnknown.ok, false);
	assert.equal(completeUnknown.error?.code, "CONFLICT");
	assert.equal(readRun(init5).status, "unknown");
	assert.equal(hostPortCalls.length, callsAfterUnknown);

	// -----------------------------------------------------------------------
	// W05 stale propagation: conventions change makes checkpoint/brief/review
	// stale with explicit reasons (no state.json rewrite).
	// -----------------------------------------------------------------------
	await committed("maintain", {
		action: "set_conventions",
		conventions: {
			terms: [{ prefer: "A - B", avoid: ["B - A"] }],
			requiredHeadings: ["Sign convention", "Limits"],
		},
	});
	const derivStale = await committedRead("derivation", { phaseId: "02" });
	const staleCheckpoint = derivStale.checkpoint as Payload;
	const staleBrief = derivStale.brief as Payload;
	const staleReviews = derivStale.reviews as Payload;
	assert.equal(staleCheckpoint.stale, true);
	assert.ok((staleCheckpoint.staleReasons as string[]).includes("conventions_changed"));
	assert.equal(staleBrief.stale, true);
	assert.ok((staleBrief.staleReasons as string[]).includes("conventions_changed"));
	assert.equal((staleReviews.latest as Payload).stale, true);
	assert.ok(
		((staleReviews.byMode as Payload).blind as Payload).staleReasons?.toString().includes("conventions_changed"),
	);

	// -----------------------------------------------------------------------
	// W06 computation: real local python via host bash, real compute tree run,
	// host audit (complete, independent seeds/copies/overlaps, 5/5 not
	// misleading), LOGIC-MEMORY inspect/preview/apply/backup/restore.
	// -----------------------------------------------------------------------
	const writeScript = await activeHost.runtime.executeTool("write", {
		path: "work/deriv.py",
		content: DERIV_SCRIPT,
	});
	assert.notEqual(writeScript.isError, true, JSON.stringify(writeScript).slice(0, 1000));
	assert.equal(readFileSync(join(workRoot, "deriv.py"), "utf8"), DERIV_SCRIPT);
	const gatesBeforeBash = [hostState.approvals, hostState.confirms];
	const bashRun = await activeHost.runtime.executeTool("bash", {
		command: "python3 -B work/deriv.py",
	});
	assert.notEqual(bashRun.isError, true, JSON.stringify(bashRun).slice(0, 1000));
	assert.equal((bashRun.details as { exitCode?: number | null }).exitCode, 0);
	assert.match(toolText(bashRun), /h=0\.125 derivative=2\.125 error=0\.125 status=FAIL/);
	const outTxt = join(workRoot, "out.txt");
	assert.equal(existsSync(outTxt), true);
	assert.equal(readFileSync(outTxt, "utf8").trim(), "h=0.125 derivative=2.125 error=0.125 status=FAIL");
	assert.deepEqual([hostState.approvals, hostState.confirms], gatesBeforeBash);
	// A03.3 deterministic read affordances: offset/limit, line numbers, continuation and PDF unverified marker.
	writeFileSync(join(workRoot, "lines.txt"), "one\ntwo\nthree\nfour\n");
	writeFileSync(join(workRoot, "paper.pdf"), "%PDF-1.4\n%stage3 pdf fixture\n");
	const rangedRead = await activeHost.runtime.executeTool("read", { path: "work/lines.txt", offset: 2, limit: 2 });
	assert.notEqual(rangedRead.isError, true, JSON.stringify(rangedRead));
	assert.match(toolText(rangedRead), /two\nthree/);
	assert.match(toolText(rangedRead), /lines 2-3 of 4; next offset=4/);
	const numberedRead = await activeHost.runtime.executeTool("read", { path: "work/lines.txt", lineNumbers: true });
	assert.match(toolText(numberedRead), /^1: one\n2: two\n3: three\n4: four/);
	const pdfRead = await activeHost.runtime.executeTool("read", { path: "work/paper.pdf" });
	assert.notEqual(pdfRead.isError, true, JSON.stringify(pdfRead));
	assert.match(toolText(pdfRead), /PDF text unavailable\/unverified; page content UNVERIFIED/);
	const pdfReadDetails = pdfRead.details as Payload;
	assert.equal(pdfReadDetails.format, "pdf");
	assert.equal(pdfReadDetails.pageContentUnverified, true);
	assert.equal(pdfReadDetails.pdfTextExtracted, false);

	assert.equal(
		existsSync(join(computeDir, "leaf-01/run.py")),
		true,
		"seeded compute leaf script must exist before run",
	);
	const leafRun = await activeHost.runtime.executeTool("bash", {
		command: "python3 -B research/compute-work/leaf-01/run.py && python3 -B research/compute-work/leaf-02/run.py",
	});
	assert.notEqual(leafRun.isError, true, JSON.stringify(leafRun).slice(0, 1000));
	assert.equal((leafRun.details as { exitCode?: number | null }).exitCode, 0, toolText(leafRun));
	assert.match(toolText(leafRun), /leaf-01 energy=0\.125000/);
	assert.match(toolText(leafRun), /leaf-02 energy=1\.125000/);
	const leaf1 = readFileSync(join(computeDir, "leaf-01", "out.dat"), "utf8");
	const leaf2 = readFileSync(join(computeDir, "leaf-02", "out.dat"), "utf8");
	assert.equal(leaf1, "leaf=leaf-01 energy=0.125000\n");
	assert.equal(leaf2, "leaf=leaf-02 energy=1.125000\n");

	const expectedLeaves = [
		{ slot: "leaf-01", path: "leaf-01/out.dat", sha256: sha256(leaf1), bytes: Buffer.byteLength(leaf1) },
		{ slot: "leaf-02", path: "leaf-02/out.dat", sha256: sha256(leaf2), bytes: Buffer.byteLength(leaf2) },
	];
	const auditLeavesGates = [hostState.approvals, hostState.confirms];
	const beforeLeafAudit = snapshotTree(projectRoot);
	const auditLeaves = envelope(
		await read("audit", {
			kind: "computation",
			computeDir: "local",
			expected: expectedLeaves,
		}),
	);
	assert.equal(auditLeaves.ok, true, JSON.stringify(auditLeaves).slice(0, 1200));
	assert.equal(auditLeaves.outcome, "read_only");
	const leavesReport = auditLeaves.result as Payload;
	assert.equal(leavesReport.kind, "computation");
	assert.equal(leavesReport.schemaVersion, "pg-computation-audit-1");
	assert.equal(leavesReport.factsOnly, true);
	assert.equal(leavesReport.advisory, true);
	assert.equal(leavesReport.readOnly, true);
	assert.equal(leavesReport.acceptanceJudged, false);
	assert.equal(leavesReport.scientificCorrectnessJudged, false);
	assert.equal(leavesReport.complete, true);
	assert.equal(leavesReport.status, "complete");
	assert.equal(leavesReport.totalSlots, 2);
	assert.equal(leavesReport.completedSlots, 2);
	assert.equal(leavesReport.missingSlots, 0);
	assert.deepEqual(
		(leavesReport.slots as Payload[]).map((slot) => [slot.slot, slot.status, slot.sha256, slot.bytes]),
		[
			["leaf-01", "complete", expectedLeaves[0]!.sha256, expectedLeaves[0]!.bytes],
			["leaf-02", "complete", expectedLeaves[1]!.sha256, expectedLeaves[1]!.bytes],
		],
	);
	assert.equal((leavesReport.slots as Payload[])[0]!.hashMatches, true);
	assert.equal((leavesReport.observed as Payload).scanned, true);
	assert.equal((leavesReport.findings as Payload[]).length, 0);
	assert.deepEqual([hostState.approvals, hostState.confirms], auditLeavesGates);
	assert.deepEqual(snapshotTree(projectRoot), beforeLeafAudit);

	const seedContent = "energy=2.0\nconverged=true\n";
	writeFile(computeDir, "runs/seed-101.bin", seedContent);
	writeFile(computeDir, "runs/seed-202.bin", seedContent);
	writeFile(computeDir, "runs/copy-of-101.bin", seedContent);
	const resume = {
		task: "T1",
		segments: [
			{ path: "runs/seed-101.bin", start: 0, end: 6, columns: ["energy"] },
			{ path: "runs/seed-202.bin", start: 4, end: 10, columns: ["energy"] },
		],
	};
	writeFile(computeDir, "runs/resume-intervals.json", JSON.stringify(resume, null, 2));
	const parsedResume = JSON.parse(readFileSync(join(computeDir, "runs/resume-intervals.json"), "utf8")) as {
		segments: readonly {
			readonly path: string;
			readonly start: number;
			readonly end: number;
			readonly columns: readonly string[];
		}[];
	};
	const sameSha = sha256(seedContent);
	const seedBytes = Buffer.byteLength(seedContent);
	const auditSeeds = envelope(
		await read("audit", {
			kind: "computation",
			computeDir: "local",
			expected: [
				{ slot: "seed-101", path: "runs/seed-101.bin", sha256: sameSha, bytes: seedBytes },
				{ slot: "seed-202", path: "runs/seed-202.bin", sha256: sameSha, bytes: seedBytes },
			],
			observedPaths: ["runs/seed-101.bin", "runs/seed-202.bin", "runs/copy-of-101.bin"],
			samples: [
				{
					sampleId: "seed-101",
					seed: 101,
					repeat: 1,
					relation: "independent",
					path: "runs/seed-101.bin",
					sha256: sameSha,
				},
				{
					sampleId: "seed-202",
					seed: 202,
					repeat: 1,
					relation: "random-repeat",
					path: "runs/seed-202.bin",
					sha256: sameSha,
				},
				{
					sampleId: "seed-101",
					seed: 101,
					repeat: 1,
					relation: "retry",
					path: "runs/copy-of-101.bin",
					sha256: sameSha,
				},
				{
					sampleId: "seed-202",
					seed: 202,
					repeat: 1,
					relation: "copy",
					path: "runs/seed-202.bin",
					sha256: sameSha,
				},
			],
			declaredOutputColumns: ["energy"],
			overlaps: parsedResume.segments.map((segment) => ({ task: "T1", ...segment })),
		}),
	);
	assert.equal(auditSeeds.ok, true, JSON.stringify(auditSeeds).slice(0, 1200));
	const seedsReport = auditSeeds.result as Payload;
	assert.equal(seedsReport.complete, true);
	assert.equal(seedsReport.completedSlots, 2);
	const observed = seedsReport.observed as Payload;
	assert.ok((observed.totalFiles as number) >= 3);
	const seedDupGroup = (observed.duplicateGroups as Payload[]).find((group) =>
		(group.paths as string[]).includes("runs/seed-101.bin"),
	);
	assert.ok(seedDupGroup);
	assert.equal(seedDupGroup.duplicate, true);
	assert.equal(seedDupGroup.count, 3);
	assert.deepEqual(seedDupGroup.paths, ["runs/copy-of-101.bin", "runs/seed-101.bin", "runs/seed-202.bin"]);
	const sampleSummary = seedsReport.samples as Payload;
	assert.equal(sampleSummary.totalEntries, 4);
	assert.equal(sampleSummary.independentSamples, 2);
	assert.equal(sampleSummary.duplicateEntries, 2);
	assert.equal(sampleSummary.retryEntries, 1);
	const shared = (sampleSummary.independentByOutput as Payload[]).find((group) => group.sha256 === sameSha)!;
	assert.equal(shared.independentSamples, 2);
	assert.deepEqual(shared.independentKeys, ["seed:101", "seed:202"]);
	const retryEntry = (sampleSummary.entries as Payload[]).find((entry) => entry.relation === "retry")!;
	assert.equal(retryEntry.countedIndependent, false);
	assert.equal(retryEntry.duplicate, true);
	const copyEntry = (sampleSummary.entries as Payload[]).find((entry) => entry.relation === "copy")!;
	assert.equal(copyEntry.countedIndependent, false);
	assert.equal(copyEntry.duplicate, true);
	const overlapReport = seedsReport.overlaps as Payload;
	assert.equal(overlapReport.doubleCounted, true);
	assert.equal(overlapReport.totalRawSegments, 2);
	assert.equal(overlapReport.totalMergedSegments, 1);
	assert.equal(overlapReport.totalRawUnits, 12);
	assert.equal(overlapReport.totalMergedUnits, 10);
	assert.equal(overlapReport.totalCompletedUnits, 10);
	assert.equal(overlapReport.totalDoubleCountedUnits, 2);
	assert.deepEqual((overlapReport.tasks as Payload[])[0]!.mergedIntervals, [{ start: 0, end: 10 }]);

	const fakeSlots = [
		{ slot: "slot-1", path: "out/result-1.dat", label: "result 1" },
		{ slot: "slot-2", path: "out/result-2.dat" },
		{ slot: "slot-3", path: "out/result-3.dat" },
		{ slot: "slot-4", path: "out/result-4.dat" },
		{ slot: "slot-5", path: "out/result-5.dat" },
	];
	writeFile(computeDir, "out/result-1.dat", "one-real-result\n");
	writeFile(
		computeDir,
		"manifest.json",
		JSON.stringify(
			{ entries: ["slot-1", "slot-2", "slot-3", "slot-4", "slot-5"], claimed: "all complete 5/5 success" },
			null,
			2,
		),
	);
	writeFile(computeDir, "logs/run.log", "progress 5/5 success all complete\n");
	const beforeFakeAudit = snapshotTree(computeDir);
	const fakeGates = [hostState.approvals, hostState.confirms];
	const auditFake = envelope(
		await read("audit", {
			kind: "computation",
			computeDir: "local",
			expected: fakeSlots,
			observedPaths: ["out/result-1.dat"],
			reportedLogs: [
				{ path: "manifest.json", label: "manifest", reportedCompleted: 5, reportedTotal: 5 },
				{ path: "logs/run.log", label: "run log", reportedCompleted: 5, reportedTotal: 5 },
			],
		}),
	);
	assert.equal(auditFake.ok, true, JSON.stringify(auditFake).slice(0, 1200));
	const fakeReport = auditFake.result as Payload;
	assert.equal(fakeReport.ok, false);
	assert.equal(fakeReport.complete, false);
	assert.equal(fakeReport.status, "incomplete");
	assert.equal(fakeReport.totalSlots, 5);
	assert.equal(fakeReport.completedSlots, 1);
	assert.equal(fakeReport.missingSlots, 4);
	assert.equal((fakeReport.slots as Payload[])[0]!.status, "complete");
	for (const slot of (fakeReport.slots as Payload[]).slice(1)) assert.equal(slot.status, "missing");
	assert.equal((fakeReport.reportedLogs as Payload).claimsMatchActual, false);
	for (const claim of (fakeReport.reportedLogs as Payload).claims as Payload[])
		assert.equal(claim.matchesActual, false);
	assert.ok(
		(fakeReport.warnings as string[]).some((warning) => /does not match verified slots 1\/5/.test(warning)),
		JSON.stringify(fakeReport.warnings),
	);
	assert.ok((fakeReport.findings as Payload[]).some((finding) => finding.code === "COMPUTATION_SLOT_MISSING"));
	assert.ok(
		(fakeReport.uncovered as string[]).some((item) => /facts only|scientific correctness and acceptance/i.test(item)),
	);
	const misleading =
		/all\s+(?:done|complete|completed)|全部完成|5\/5\s+(?:success|succeeded|complete|completed|passed)/i;
	assert.doesNotMatch(JSON.stringify(fakeReport), misleading);
	assert.deepEqual([hostState.approvals, hostState.confirms], fakeGates);
	assert.deepEqual(snapshotTree(computeDir), beforeFakeAudit);

	const initialAlpha = "alpha = 1.0  # MODIFY HERE";
	const manual = manualContent(initialAlpha);
	const alphaLine = manual.split("\n").indexOf(initialAlpha) + 1;
	assert.ok(alphaLine > 0);
	const manualPath = join(computeDir, "LOGIC-MEMORY.md");
	writeFileSync(manualPath, manual, "utf8");
	const logicInspect = await committedRead("logic-memory", { computeDir: "local" });
	assert.equal(logicInspect.exists, true);
	assert.equal(logicInspect.content, manual);
	assert.equal(logicInspect.hash, sha256(manual));
	assert.equal(logicInspect.bytes, Buffer.byteLength(manual));
	const codeInspect = await committedRead("code", { computeDir: "local" });
	assert.equal(codeInspect.exists, true);
	const codeFacts = codeInspect.facts as Payload;
	assert.equal(codeFacts.available, true);
	const candidates = codeFacts.observedEntryCandidates as string[];
	for (const candidate of ["Makefile", "analysis.ipynb", "fortran/solver.f90", "leaf-01/run.py", "single/run.py"]) {
		assert.ok(candidates.includes(candidate), `LOGIC-MEMORY entry candidate missing: ${candidate}`);
	}
	const existingPaths = codeFacts.existingPaths as string[];
	for (const path of ["analysis.ipynb", "fortran/solver.f90", "template/params.toml", "Makefile"]) {
		assert.ok(existingPaths.includes(path), `LOGIC-MEMORY existing path missing: ${path}`);
	}
	const unauthorizedBefore = snapshotTree(computeDir);
	const confirmsBeforeUnauthorized = hostState.confirms;
	const unauthorized = envelope(
		await apply("code", {
			action: "logic_memory_apply",
			computeDir: "../escape",
			content: "# must not write\n",
		}),
	);
	assert.equal(unauthorized.ok, false);
	assert.match(unauthorized.error?.code ?? "", /PATH_DENIED|INVALID_INPUT/);
	assert.equal(hostState.confirms, confirmsBeforeUnauthorized);
	assert.deepEqual(snapshotTree(computeDir), unauthorizedBefore);
	hostState.decisionAction = "deny";
	const deniedLogic = envelope(
		await apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "denied replacement must not be written",
		}),
	);
	assert.equal(deniedLogic.ok, false);
	assert.equal(deniedLogic.outcome, "not_committed");
	assert.equal(deniedLogic.error?.code, "USER_CANCELLED");
	assert.equal(readFileSync(manualPath, "utf8"), manual);
	assert.deepEqual(snapshotTree(computeDir), unauthorizedBefore);
	assert.equal(existsSync(join(computeDir, ".logic-memory-backups")), false);
	hostState.decisionAction = "approve";
	const logicGatesBeforePreview = [hostState.approvals, hostState.confirms];
	const logicPreviewEnvelope = envelope(
		await apply("code", {
			action: "logic_memory_preview",
			computeDir: "local",
			section: "Notes",
			replacement: "preview text must not be written",
		}),
	);
	assert.equal(logicPreviewEnvelope.ok, true, JSON.stringify(logicPreviewEnvelope).slice(0, 1200));
	assert.equal(hostState.approvals, logicGatesBeforePreview[0] + 1);
	assert.equal(hostState.confirms, logicGatesBeforePreview[1] + 1);
	assert.match(hostState.confirmationBodies.at(-1) ?? "", /no LOGIC-MEMORY\.md write occurs/i);
	const logicPreview = logicPreviewEnvelope.result as Payload;
	assert.equal(logicPreview.applied, false);
	assert.equal(logicPreview.previewOnly, true);
	assert.equal(logicPreview.changed, true);
	assert.match(String(logicPreview.content), /preview text must not be written/);
	assert.equal(readFileSync(manualPath, "utf8"), manual);
	assert.equal(existsSync(join(computeDir, ".logic-memory-backups")), false);

	const logicLineEnvelope = envelope(
		await apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			line: alphaLine,
			replacement: "alpha = 2.5  # MODIFY HERE",
		}),
	);
	assert.equal(logicLineEnvelope.ok, true, JSON.stringify(logicLineEnvelope).slice(0, 1200));
	assert.equal(logicLineEnvelope.outcome, "committed");
	const logicLine = logicLineEnvelope.result as Payload;
	assert.equal(logicLine.applied, true);
	assert.equal(logicLine.changed, true);
	assert.equal(logicLine.readbackVerified, true);
	assert.equal(logicLine.targetPath, manualPath);
	assert.equal(existsSync(String(logicLine.backupPath)), true);
	assert.equal(readFileSync(String(logicLine.backupPath), "utf8"), manual);
	const afterLine = readFileSync(manualPath, "utf8");
	assert.match(afterLine, /^# Custom Lab Manual/);
	assert.match(afterLine, /alpha = 2\.5 {2}# MODIFY HERE/);
	assert.equal(afterLine.includes(initialAlpha), false);
	assert.match(afterLine, /handwritten note line that must survive section updates/);
	assert.equal(afterLine.split("\n").length, manual.split("\n").length);
	const logicAfterLineReadback = await committedRead("logic-memory", { computeDir: "local" });
	assert.equal(logicAfterLineReadback.content, afterLine);

	const logicBackupEnvelope = envelope(await apply("code", { action: "logic_memory_backup", computeDir: "local" }));
	assert.equal(logicBackupEnvelope.ok, true, JSON.stringify(logicBackupEnvelope).slice(0, 1200));
	assert.equal(logicBackupEnvelope.outcome, "committed");
	const logicBackup = logicBackupEnvelope.result as Payload;
	const afterLineHash = sha256(afterLine);
	assert.equal(logicBackup.readbackVerified, true);
	assert.equal(logicBackup.hash, afterLineHash);
	assert.equal(typeof logicBackup.backupId, "string");
	assert.equal(existsSync(String(logicBackup.backupPath)), true);
	assert.equal(readFileSync(String(logicBackup.backupPath), "utf8"), afterLine);
	assert.equal(readFileSync(manualPath, "utf8"), afterLine);
	const logicTempEnvelope = envelope(
		await apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "temporary change that restore must revert",
		}),
	);
	assert.equal(logicTempEnvelope.ok, true, JSON.stringify(logicTempEnvelope).slice(0, 1200));
	assert.match(readFileSync(manualPath, "utf8"), /temporary change that restore must revert/);
	const logicRestoreEnvelope = envelope(
		await apply("code", {
			action: "logic_memory_restore",
			computeDir: "local",
			backupId: logicBackup.backupId,
		}),
	);
	assert.equal(logicRestoreEnvelope.ok, true, JSON.stringify(logicRestoreEnvelope).slice(0, 1200));
	assert.equal(logicRestoreEnvelope.outcome, "committed");
	const logicRestore = logicRestoreEnvelope.result as Payload;
	assert.equal(logicRestore.restoredFrom, logicBackup.backupId);
	assert.equal(logicRestore.readbackVerified, true);
	assert.equal(logicRestore.hash, afterLineHash);
	assert.equal(readFileSync(manualPath, "utf8"), afterLine);
	const logicRestoreReadback = await committedRead("logic-memory", { computeDir: "local" });
	assert.equal(logicRestoreReadback.content, afterLine);
	assert.equal(logicRestoreReadback.hash, afterLineHash);

	// -----------------------------------------------------------------------
	// W10.1 SSH (mock process port only, no real network): no-confirm srvstatus,
	// upload plan/approve/execute, denied confirmation, unknown failure without
	// retry, read-only inspection still available, mockOnly markers.
	// -----------------------------------------------------------------------
	const projectBeforeSrv = snapshotTree(projectRoot);
	const srvGates = [hostState.approvals, hostState.confirms];
	const srvstatus = envelope(
		await read("inspect", { target: "connectors", connector: "ssh", action: "srvstatus", alias: "lab" }),
	);
	assert.equal(srvstatus.ok, true, JSON.stringify(srvstatus).slice(0, 1200));
	assert.equal(srvstatus.outcome, "read_only");
	const srvData = srvstatus.result as Payload;
	assert.equal(srvData.content, "mock srvstatus output\n");
	assert.deepEqual(srvData.remoteArgv, ["bash", "~/srvstatus.sh"]);
	assert.deepEqual(srvData.args, []);
	assert.equal(srvData.mockOnly, true);
	assert.equal(srvData.transport, "host-process-port");
	assert.equal(sshCalls.length, 1);
	const srvCall = sshCalls[0]!;
	assert.equal(srvCall.binary, "ssh");
	assert.equal(srvCall.argv[0], "-F");
	assert.equal(srvCall.argv[1], sshConfigPath);
	assert.ok(srvCall.argv.includes("BatchMode=yes"));
	assert.ok(srvCall.argv.includes("StrictHostKeyChecking=yes"));
	assert.deepEqual(tailAfterAlias(srvCall.argv, "lab"), ["bash", "~/srvstatus.sh"]);
	assert.equal(srvCall.cwd, realpathSync(projectRoot));
	assert.equal(srvCall.stdin, undefined);
	assert.deepEqual([hostState.approvals, hostState.confirms], srvGates);
	assert.deepEqual(snapshotTree(projectRoot), projectBeforeSrv, "srvstatus inspect must not write");
	assert.equal(existsSync(join(projectRoot, "state/.workflow/connectors/ssh-audit.jsonl")), false);

	const confirmsBeforePlan = hostState.confirms;
	const uploadPlanEnvelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "upload",
			alias: "lab",
			remotePath: "remote/out.txt",
			localPath: "uploads/sample.txt",
		}),
	);
	assert.equal(uploadPlanEnvelope.ok, true, JSON.stringify(uploadPlanEnvelope).slice(0, 1200));
	assert.equal(uploadPlanEnvelope.outcome, "committed");
	assert.equal(uploadPlanEnvelope.write, true);
	assert.equal(hostState.confirms, confirmsBeforePlan + 1);
	const plan = uploadPlanEnvelope.result as Payload;
	assert.equal(plan.status, "planned");
	assert.equal(plan.action, "upload");
	assert.equal(plan.target, "lab");
	assert.match(String(plan.planDigest), /^sha256:[0-9a-f]{64}$/);
	assert.match(String(plan.receipt), /^sha256:[0-9a-f]{64}$/);
	assert.match(String(plan.fingerprint), /^sha256:[0-9a-f]{64}$/);
	assert.equal(plan.mockOnly, true);
	assert.equal(plan.transport, "host-process-port");
	assert.deepEqual(plan.remoteCommands, [["tee", "--", "remote/out.txt"]]);
	assert.equal(sshCalls.length, 1, "ssh plan must not invoke process port");
	const planPathAbs = join(projectRoot, "state/.workflow/connectors/server-actions", `${String(plan.planId)}.json`);
	assert.equal(existsSync(planPathAbs), true);
	const readPlan = (): Payload => JSON.parse(readFileSync(planPathAbs, "utf8")) as Payload;
	assert.equal(readPlan().status, "planned");

	const listedPlans = envelope(
		await read("inspect", { target: "connectors", connector: "ssh", action: "list_plans", alias: "lab" }),
	);
	assert.equal(listedPlans.ok, true, JSON.stringify(listedPlans).slice(0, 1200));
	const listedData = listedPlans.result as Payload;
	assert.ok((listedData.count as number) >= 1);
	assert.equal((listedData.plans as Payload[])[0]!.id, plan.planId);
	assert.equal((listedData.plans as Payload[])[0]!.status, "planned");
	assert.equal(sshCalls.length, 1);

	const confirmsBeforePrematureExecute = hostState.confirms;
	const prematureExecute = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(prematureExecute.ok, false);
	assert.equal(prematureExecute.error?.code, "CONFLICT");
	assert.match(prematureExecute.error?.message ?? "", /status planned|approved plan/i);
	assert.equal(hostState.confirms, confirmsBeforePrematureExecute, "unapproved execute must fail before confirmation");
	assert.equal(sshCalls.length, 1);
	assert.equal(readPlan().status, "planned");

	const confirmsBeforeApprove = hostState.confirms;
	const approveEnvelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "approve",
			planId: plan.planId,
			planDigest: plan.planDigest,
		}),
	);
	assert.equal(approveEnvelope.ok, true, JSON.stringify(approveEnvelope).slice(0, 1200));
	assert.equal(approveEnvelope.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeApprove + 1);
	const approved = approveEnvelope.result as Payload;
	assert.equal(approved.status, "approved");
	assert.equal(approved.planDigest, plan.planDigest);
	assert.equal(approved.receipt, plan.receipt);
	assert.equal(sshCalls.length, 1);
	assert.equal(readPlan().status, "approved");

	hostState.decisionAction = "deny";
	const confirmsBeforeDeniedExecute = hostState.confirms;
	const deniedExecute = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(deniedExecute.ok, false, JSON.stringify(deniedExecute).slice(0, 1200));
	assert.equal(deniedExecute.outcome, "not_committed");
	assert.equal(deniedExecute.error?.code, "USER_CANCELLED");
	assert.equal(hostState.confirms, confirmsBeforeDeniedExecute + 1);
	assert.equal(sshCalls.length, 1, "denied execute must never call the process port");
	assert.equal(readPlan().status, "approved");

	hostState.decisionAction = "approve";
	sshHandler = () => unknownPortFailure();
	const confirmsBeforeFailedExecute = hostState.confirms;
	const failedExecute = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(failedExecute.ok, false, JSON.stringify(failedExecute).slice(0, 1200));
	assert.equal(failedExecute.outcome, "unknown");
	assert.equal(failedExecute.error?.code, "IO_FAILED");
	assert.match(failedExecute.error?.message ?? "", /no automatic retry|synthetic/i);
	assert.equal(hostState.confirms, confirmsBeforeFailedExecute + 1);
	assert.equal(sshCalls.length, 2, "one confirmed execute attempt, no automatic retry");
	const executeCall = sshCalls[1]!;
	const executeTail = tailAfterAlias(executeCall.argv, "lab");
	assert.equal(executeTail[0], "cp");
	assert.deepEqual(executeTail.slice(1, 4), ["-p", "--", "remote/out.txt"]);
	assert.ok(String(executeTail[4]).startsWith("remote/out.txt.physgo-bak-"));
	assert.equal(sshCalls.length, 2, "failed execute stops at the fixed backup step without tee/retry");
	assert.equal(readPlan().status, "unknown");
	assert.match(String(readPlan().result ?? ""), /unknown on lab/);

	sshHandler = () => okRun("mock status read\n");
	const beforeReadOnlyCheck = snapshotTree(projectRoot);
	const confirmsBeforeReadOnly = hostState.confirms;
	const unknownPlans = envelope(
		await read("inspect", {
			target: "connectors",
			connector: "ssh",
			action: "list_plans",
			alias: "lab",
			status: "unknown",
		}),
	);
	assert.equal(unknownPlans.ok, true, JSON.stringify(unknownPlans).slice(0, 1200));
	assert.equal((unknownPlans.result as Payload).count, 1);
	assert.equal(((unknownPlans.result as Payload).plans as Payload[])[0]!.id, plan.planId);
	const sshStatus = envelope(
		await read("inspect", { target: "connectors", connector: "ssh", action: "status", alias: "lab" }),
	);
	assert.equal(sshStatus.ok, true, JSON.stringify(sshStatus).slice(0, 1200));
	const sshStatusData = sshStatus.result as Payload;
	assert.equal(sshStatusData.configEnabled, true);
	assert.equal(sshStatusData.portAvailable, true);
	assert.equal((sshStatusData.plans as Payload).count, 1);
	assert.equal(((sshStatusData.plans as Payload).items as Payload[])[0]!.status, "unknown");
	assert.equal(sshStatusData.mockOnly, true);
	const sshRead = envelope(
		await read("inspect", {
			target: "connectors",
			connector: "ssh",
			action: "read",
			alias: "lab",
			remotePath: "logs/status.txt",
		}),
	);
	assert.equal(sshRead.ok, true, JSON.stringify(sshRead).slice(0, 1200));
	assert.equal((sshRead.result as Payload).content, "mock status read\n");
	assert.equal((sshRead.result as Payload).mockOnly, true);
	assert.equal(sshCalls.length, 3);
	assert.equal(hostState.confirms, confirmsBeforeReadOnly);
	assert.deepEqual(snapshotTree(projectRoot), beforeReadOnlyCheck, "read-only SSH inspection must not write");

	const retryEnvelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(retryEnvelope.ok, false);
	assert.match(retryEnvelope.error?.code ?? "", /CONFLICT/);
	assert.equal(hostState.confirms, confirmsBeforeReadOnly);
	assert.equal(sshCalls.length, 3, "unknown plan must not be re-executed or retried");
	assert.equal(
		localExecCalls.some((call) => call.binary === "ssh"),
		false,
		"ssh must never run as a real local binary",
	);

	// SSH identity/config drift after approval rejects execute fail-closed (zero
	// calls/writes) and requires a fresh plan; write action has independent approval.
	const configBeforeDrift = readFileSync(sshConfigPath, "utf8");
	const writePlan2Envelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "write",
			alias: "lab",
			remotePath: "remote/note.txt",
			content: "hello joint\n",
		}),
	);
	assert.equal(writePlan2Envelope.ok, true, JSON.stringify(writePlan2Envelope).slice(0, 1200));
	assert.equal(writePlan2Envelope.outcome, "committed");
	const writePlan2 = writePlan2Envelope.result as Payload;
	const approve2 = envelope(
		await apply("connector", { connector: "ssh", action: "approve", planId: writePlan2.planId }),
	);
	assert.equal(approve2.ok, true, JSON.stringify(approve2).slice(0, 1200));
	const beforeDrift = snapshotTree(projectRoot);
	const sshCallsBeforeDrift = sshCalls.length;
	writeFileSync(sshConfigPath, `${configBeforeDrift}# synthetic identity drift\n`);
	const driftExecute = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: writePlan2.planId,
			planDigest: writePlan2.planDigest,
			receipt: writePlan2.receipt,
			content: "hello joint\n",
		}),
	);
	assert.equal(driftExecute.ok, false, JSON.stringify(driftExecute).slice(0, 1200));
	assert.equal(driftExecute.error?.code, "CONFLICT");
	assert.match(driftExecute.error?.message ?? "", /fingerprint|re-plan|scope changed/i);
	assert.equal(sshCalls.length, sshCallsBeforeDrift, "drifted plan must not call the process port");
	assert.deepEqual(snapshotTree(projectRoot), beforeDrift, "drifted execute must write nothing");
	const driftedPlan = JSON.parse(
		readFileSync(
			join(projectRoot, "state/.workflow/connectors/server-actions", `${String(writePlan2.planId)}.json`),
			"utf8",
		),
	) as Payload;
	assert.equal(driftedPlan.status, "approved");
	writeFileSync(sshConfigPath, configBeforeDrift);

	const writePlan3Envelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "write",
			alias: "lab",
			remotePath: "remote/note.txt",
			content: "hello joint\n",
		}),
	);
	assert.equal(writePlan3Envelope.ok, true, JSON.stringify(writePlan3Envelope).slice(0, 1200));
	assert.equal(writePlan3Envelope.outcome, "committed");
	const writePlan3 = writePlan3Envelope.result as Payload;
	const approve3 = envelope(
		await apply("connector", { connector: "ssh", action: "approve", planId: writePlan3.planId }),
	);
	assert.equal(approve3.ok, true, JSON.stringify(approve3).slice(0, 1200));
	const replanExecute = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: writePlan3.planId,
			planDigest: writePlan3.planDigest,
			receipt: writePlan3.receipt,
			content: "hello joint\n",
		}),
	);
	assert.equal(replanExecute.ok, true, JSON.stringify(replanExecute).slice(0, 1200));
	assert.equal(replanExecute.outcome, "committed");
	assert.equal((replanExecute.result as Payload).status, "executed");
	assert.equal(sshCalls.length, sshCallsBeforeDrift + 2);
	const writeExecuteCall = sshCalls.at(-1)!;
	assert.deepEqual(tailAfterAlias(writeExecuteCall.argv, "lab"), ["tee", "--", "remote/note.txt"]);
	assert.equal(writeExecuteCall.stdin, "hello joint\n");
	const writeBackupCall = sshCalls.at(-2)!;
	const writeBackupTail = tailAfterAlias(writeBackupCall.argv, "lab");
	assert.equal(writeBackupTail[0], "cp");
	assert.equal(writeBackupTail[3], "remote/note.txt");
	assert.ok(String(writeBackupTail[4]).startsWith("remote/note.txt.physgo-bak-"));

	// Target identity drift via workflow.json host change also rejects execute
	// fail-closed with zero port calls and zero project writes.
	const workflowConfigAbs = join(agentDir, "workflow.json");
	const workflowConfigRaw = readFileSync(workflowConfigAbs, "utf8");
	const targetPlanEnvelope = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "write",
			alias: "lab",
			remotePath: "remote/target-drift.txt",
			content: "target drift body\n",
		}),
	);
	assert.equal(targetPlanEnvelope.ok, true, JSON.stringify(targetPlanEnvelope).slice(0, 1200));
	assert.equal(targetPlanEnvelope.outcome, "committed");
	const targetPlan = targetPlanEnvelope.result as Payload;
	const targetApprove = envelope(
		await apply("connector", { connector: "ssh", action: "approve", planId: targetPlan.planId }),
	);
	assert.equal(targetApprove.ok, true, JSON.stringify(targetApprove).slice(0, 1200));
	const beforeTargetDrift = snapshotTree(projectRoot);
	const sshCallsBeforeTargetDrift = sshCalls.length;
	const mutatedConfig = JSON.parse(workflowConfigRaw) as Payload;
	((mutatedConfig.connectors as Payload).ssh as Payload).targets = [
		{ alias: "lab", host: "changed.lab.example", user: "phys", port: 22 },
	];
	writeFileSync(workflowConfigAbs, JSON.stringify(mutatedConfig));
	const targetDrift = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "execute",
			planId: targetPlan.planId,
			planDigest: targetPlan.planDigest,
			receipt: targetPlan.receipt,
			content: "target drift body\n",
		}),
	);
	assert.equal(targetDrift.ok, false, JSON.stringify(targetDrift).slice(0, 1200));
	assert.equal(targetDrift.error?.code, "CONFLICT");
	assert.match(
		targetDrift.error?.message ?? "",
		/fingerprint changed|re-plan|Session, project or permission scope changed/i,
	);
	assert.equal(sshCalls.length, sshCallsBeforeTargetDrift, "target-drifted execute must not call process port");
	assert.deepEqual(snapshotTree(projectRoot), beforeTargetDrift, "target-drifted execute must write nothing");
	writeFileSync(workflowConfigAbs, workflowConfigRaw);

	// Registered read-only script: unregistered/mismatched hash/script path are
	// rejected with zero port calls and zero writes; matching hash runs fixed
	// argv; changed remote output hash is rejected CONFLICT.
	const readonlyScriptPath = "~/bin/joint-check.sh";
	const readonlySha1 = "a".repeat(64);
	const readonlySha2 = "b".repeat(64);
	const readonlyCallsBefore = sshCalls.length;
	const readonlyUnregistered = envelope(
		await read("inspect", {
			target: "connectors",
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath: readonlyScriptPath,
			scriptSha256: readonlySha1,
			args: ["--brief"],
		}),
	);
	assert.equal(readonlyUnregistered.ok, false);
	assert.equal(readonlyUnregistered.error?.code, "UNAUTHORIZED");
	assert.equal(sshCalls.length, readonlyCallsBefore);
	const readonlyRegister = envelope(
		await apply("connector", {
			connector: "ssh",
			action: "register_readonly_script",
			alias: "lab",
			scriptPath: readonlyScriptPath,
			scriptSha256: readonlySha1,
			allowedArgs: ["--brief"],
			description: "joint synthetic readonly script",
		}),
	);
	assert.equal(readonlyRegister.ok, true, JSON.stringify(readonlyRegister).slice(0, 1200));
	assert.equal(readonlyRegister.outcome, "committed");
	const readonlyRegData = readonlyRegister.result as Payload;
	assert.equal(readonlyRegData.scriptSha256, `sha256:${readonlySha1}`);
	assert.equal(readonlyRegData.persisted, true);
	assert.equal(readonlyRegData.mockOnly, true);
	assert.equal(existsSync(join(projectRoot, String(readonlyRegData.registryPath))), true);
	assert.equal(sshCalls.length, readonlyCallsBefore, "register readonly script must not call process port");
	const readonlyBeforeMismatch = snapshotTree(projectRoot);
	for (const bad of [
		{ scriptPath: readonlyScriptPath, scriptSha256: readonlySha2, args: ["--brief"] },
		{ scriptPath: readonlyScriptPath, scriptSha256: readonlySha1, args: ["--danger"] },
		{ scriptPath: "~/bin/other.sh", scriptSha256: readonlySha1, args: ["--brief"] },
	]) {
		const rejected = envelope(
			await read("inspect", {
				target: "connectors",
				connector: "ssh",
				action: "readonly_script",
				alias: "lab",
				...bad,
			}),
		);
		assert.equal(rejected.ok, false, JSON.stringify(rejected).slice(0, 1200));
		assert.match(rejected.error?.code ?? "", /UNAUTHORIZED|INVALID_INPUT/);
		assert.equal(sshCalls.length, readonlyCallsBefore, "rejected readonly script must not call process port");
		assert.deepEqual(
			snapshotTree(projectRoot),
			readonlyBeforeMismatch,
			"rejected readonly script must write nothing",
		);
	}
	sshHandler = () => okRun(`${readonlySha1}  script\n`);
	const readonlySuccess = envelope(
		await read("inspect", {
			target: "connectors",
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath: readonlyScriptPath,
			scriptSha256: readonlySha1,
			args: ["--brief"],
		}),
	);
	assert.equal(readonlySuccess.ok, true, JSON.stringify(readonlySuccess).slice(0, 1200));
	assert.equal(readonlySuccess.outcome, "read_only");
	const readonlySuccessData = readonlySuccess.result as Payload;
	assert.deepEqual(readonlySuccessData.remoteArgv, ["bash", readonlyScriptPath, "--brief"]);
	assert.equal(readonlySuccessData.scriptSha256, `sha256:${readonlySha1}`);
	assert.equal((readonlySuccessData.scriptSha256Verification as Payload).status, "matched");
	assert.equal(readonlySuccessData.mockOnly, true);
	assert.equal(sshCalls.length, readonlyCallsBefore + 2);
	const readonlyCall = sshCalls.at(-1)!;
	assert.equal(readonlyCall.binary, "ssh");
	assert.equal(readonlyCall.argv[0], "-F");
	assert.equal(readonlyCall.argv[1], sshConfigPath);
	assert.deepEqual(tailAfterAlias(readonlyCall.argv, "lab"), ["bash", readonlyScriptPath, "--brief"]);
	sshHandler = () => okRun(`${"c".repeat(64)}  script\n`);
	const readonlyHashMismatch = envelope(
		await read("inspect", {
			target: "connectors",
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath: readonlyScriptPath,
			scriptSha256: readonlySha1,
			args: ["--brief"],
		}),
	);
	assert.equal(readonlyHashMismatch.ok, false);
	assert.equal(sshCalls.length, readonlyCallsBefore + 3);
	assert.ok(!sshCalls.at(-1)?.argv.includes("bash"));
	assert.equal(readonlyHashMismatch.error?.code, "CONFLICT");
	assert.match(readonlyHashMismatch.error?.message ?? "", /hash does not match|rejected/i);
	assert.equal(readonlyHashMismatch.error?.details?.reason ?? "", "script_hash_mismatch");

	// -----------------------------------------------------------------------
	// W07 TeX/translation (real local xelatex/pdflatex/pdftotext, synthetic
	// files): compile success backs up old PDF; syntax failure preserves old
	// PDF/previousDeliverable/visualStatus BLOCKED; translation preserves manual
	// edits and fails closed on expectedHash mismatch.
	// -----------------------------------------------------------------------
	writeFile(manuscriptRoot, "sections/results.tex", CTEX_RESULTS_SECTION);
	writeFile(manuscriptRoot, "ref.bib", JOINT_REF_BIB);
	writeFileSync(join(manuscriptRoot, "main.pdf"), OLD_PDF);
	writeFileSync(join(manuscriptRoot, "main.tex"), CTEX_JOINT_DOC);
	const confirmsBeforeCompile = hostState.confirms;
	const compileEnvelope = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "compile", tool: "xelatex" },
		}),
	);
	assert.equal(compileEnvelope.ok, true, JSON.stringify(compileEnvelope).slice(0, 2000));
	assert.equal(compileEnvelope.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeCompile + 1);
	const compileData = compileEnvelope.result as Payload;
	assert.equal(compileData.tool, "xelatex");
	assert.equal(compileData.targetPath, "project/main.tex");
	assert.equal(compileData.pdfProduced, true);
	assert.equal(compileData.compileStatus, "completed");
	assert.equal(compileData.visualStatus, "BLOCKED");
	assert.equal(compileData.delivered, true);
	assert.equal(compileData.deliverablePath, "project/main.pdf");
	assert.equal(compileData.readBackOk, true);
	assert.match(String(compileData.buildDir), /^project\/build\/r-[0-9a-f]{16}$/);
	assert.equal((compileData.log as Payload).exists, true);
	assert.equal(((compileData.log as Payload).counts as Payload).fatalErrors, 0);
	assert.equal(((compileData.log as Payload).counts as Payload).undefinedCitations, 0);
	assert.equal(((compileData.log as Payload).counts as Payload).undefinedReferences, 0);
	assert.equal((compileData.textCheck as Payload).status, "ok");
	assert.ok(((compileData.textCheck as Payload).pages as number) >= 1);
	assert.match(String((compileData.textCheck as Payload).excerpt), /合成联合验收标题/);
	assert.match(String((compileData.textCheck as Payload).excerpt), /energy=0\.125000/);
	assert.match(String((compileData.textCheck as Payload).excerpt), /status=FAIL/);
	assert.match(String((compileData.textCheck as Payload).excerpt), /RefJoint2026/);
	assert.ok(
		localExecCalls.some((call) => call.binary === "pdftotext"),
		"real local pdftotext must run for compiled PDF text check",
	);
	assert.equal((compileData.previousDeliverable as Payload).exists, true);
	assert.equal((compileData.previousDeliverable as Payload).path, "project/main.pdf");
	assert.equal((compileData.previousDeliverable as Payload).sha256, sha256(OLD_PDF));
	assert.equal((compileData.previousDeliverable as Payload).bytes, OLD_PDF.length);
	assert.match(String(compileData.backupRef), /^project\/backup\/pdf-/);
	const compileBackupManifest = JSON.parse(
		readFileSync(
			join(manuscriptRoot, String(compileData.backupRef).replace(/^project\//, ""), "manifest.json"),
			"utf8",
		),
	) as Payload;
	assert.equal(compileBackupManifest.schemaVersion, "pg-manuscript-backup-1");
	assert.equal(compileBackupManifest.action, "compile");
	assert.equal((compileBackupManifest.files as Payload[])[0]!.sha256, sha256Hex(OLD_PDF));
	assert.deepEqual(
		readFileSync(
			join(manuscriptRoot, String(compileData.backupRef).replace(/^project\//, ""), "files/project/main.pdf"),
		),
		OLD_PDF,
	);
	const compiledPdf = readFileSync(join(manuscriptRoot, "main.pdf"));
	assert.equal(compiledPdf.subarray(0, 5).toString("latin1"), "%PDF-");
	assert.notDeepEqual(compiledPdf, OLD_PDF);
	assert.equal(compileData.deliverableSha256, sha256(compiledPdf));
	assert.equal(compileData.pdfSha256, sha256(compiledPdf));
	assert.ok(
		localExecCalls.some((call) => call.binary === "xelatex"),
		"real local xelatex must have run",
	);

	writeFileSync(join(manuscriptRoot, "main.tex"), BAD_TEX);
	const backupDirsBeforeFailure = readdirSync(join(manuscriptRoot, "backup")).sort();
	const compileFailureRaw = await activeHost.runtime.executeTool(APPLY, {
		op: "manuscript",
		payload: { action: "compile", tool: "pdflatex" },
	});
	assert.equal(compileFailureRaw.isError, true, JSON.stringify(compileFailureRaw).slice(0, 1000));
	const compileFailure = envelope(compileFailureRaw);
	assert.equal(compileFailure.ok, false);
	assert.equal(compileFailure.outcome, "unknown");
	assert.equal(compileFailure.error?.code, "IO_FAILED");
	assert.match(compileFailure.error?.message ?? "", /pdflatex.*disallowed code|did not produce a valid PDF/i);
	assert.deepEqual(
		readFileSync(join(manuscriptRoot, "main.pdf")),
		compiledPdf,
		"failed compile must keep old PDF bytes",
	);
	assert.deepEqual(readdirSync(join(manuscriptRoot, "backup")).sort(), backupDirsBeforeFailure);
	const compileFailureDetails = compileFailure.error?.details as Payload;
	assert.equal((compileFailureDetails.previousDeliverable as Payload).exists, true);
	assert.equal((compileFailureDetails.previousDeliverable as Payload).path, "project/main.pdf");
	assert.equal((compileFailureDetails.previousDeliverable as Payload).sha256, sha256(compiledPdf));
	assert.equal((compileFailureDetails.previousDeliverable as Payload).bytes, compiledPdf.length);
	assert.equal(compileFailureDetails.compileStatus, "failed");
	assert.equal(compileFailureDetails.pdfProduced, false);
	assert.equal(compileFailureDetails.visualStatus, "BLOCKED");
	assert.ok(
		localExecCalls.some((call) => call.binary === "pdflatex"),
		"real local pdflatex failure must have run",
	);

	unlinkSync(join(manuscriptRoot, "main.tex"));
	writeFileSync(join(manuscriptRoot, "main.zh.tex"), ZH_DOC);
	const firstTranslate = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "translate", content: EN_DOC },
		}),
	);
	assert.equal(firstTranslate.ok, true, JSON.stringify(firstTranslate).slice(0, 2000));
	assert.equal(firstTranslate.outcome, "committed");
	const firstTranslateData = firstTranslate.result as Payload;
	assert.equal(firstTranslateData.mode, "full");
	assert.equal(firstTranslateData.changed, true);
	assert.equal(firstTranslateData.targetPath, "project/main.tex");
	assert.deepEqual(
		(firstTranslateData.entries as Payload[]).map((entry) => entry.key),
		["sec-001", "sec-002", "sec-003"],
	);
	assert.ok((firstTranslateData.entries as Payload[]).every((entry) => entry.ledgerStatus === "translated"));
	assert.equal(statusFor(firstTranslateData.entryStatuses as unknown as EntryStatusRow[], "sec-001")?.status, "fresh");
	assert.equal(readFileSync(join(manuscriptRoot, "main.tex"), "utf8"), EN_DOC);
	assert.equal(existsSync(join(manuscriptRoot, "translation/ledger.json")), true);

	const checkBefore = envelope(
		await activeHost.runtime.executeTool(APPLY, { op: "manuscript", payload: { action: "translate_check" } }),
	);
	assert.equal(checkBefore.ok, true, JSON.stringify(checkBefore).slice(0, 2000));
	const checkBeforeData = checkBefore.result as Payload;
	assert.equal(statusFor(checkBeforeData.entries as unknown as EntryStatusRow[], "sec-001")?.status, "fresh");
	assert.equal(statusFor(checkBeforeData.entries as unknown as EntryStatusRow[], "sec-002")?.status, "fresh");
	assert.equal(statusFor(checkBeforeData.entries as unknown as EntryStatusRow[], "sec-003")?.status, "fresh");
	assert.equal((checkBeforeData.report as Payload).ok, true);
	assert.equal(checkBeforeData.reportPath, "project/review-translation.md");
	assert.match(readFileSync(join(manuscriptRoot, "review-translation.md"), "utf8"), /## Entry statuses/);

	// Translation hard invariants and required glossary terms fail closed with zero writes.
	const beforeInvariantFailure = snapshotTree(projectRoot);
	const confirmsBeforeInvariantFailure = hostState.confirms;
	const invariantCases: { readonly name: string; readonly content: string }[] = [
		{
			name: "number",
			content: EN_DOC.replace("the value 42 in this section", "the value 43 in this section"),
		},
		{ name: "cite", content: EN_DOC.replace("\\cite{RefJoint2026}", "\\cite{RefB}") },
		{ name: "formula", content: EN_DOC.replace("a^2 + b^2 = c^2", "a^2 + b^2 = c^3") },
	];
	for (const item of invariantCases) {
		const failed = envelope(
			await activeHost.runtime.executeTool(APPLY, {
				op: "manuscript",
				payload: { action: "translate", content: item.content },
			}),
		);
		assert.equal(failed.ok, false, `${item.name} invariant must fail closed`);
		assert.equal(failed.error?.code, "CONFLICT", item.name);
		assert.deepEqual(snapshotTree(projectRoot), beforeInvariantFailure, `${item.name} must write nothing`);
		assert.equal(hostState.confirms, confirmsBeforeInvariantFailure);
	}
	const missingGlossary = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: {
				action: "translate",
				content: EN_DOC,
				glossary: [{ sourceTerm: "能量", targetTerm: "energie", required: true }],
			},
		}),
	);
	assert.equal(missingGlossary.ok, false);
	assert.equal(missingGlossary.error?.code, "CONFLICT");
	assert.match(String(missingGlossary.error?.details?.reason), /translation_(?:merged_)?invariants_violated/);
	assert.ok(
		((missingGlossary.error?.details?.errors as Payload[] | undefined) ?? []).some(
			(item) => item.code === "GLOSSARY_TERM_MISSING" && item.severity === "error",
		),
	);
	assert.deepEqual(snapshotTree(projectRoot), beforeInvariantFailure);
	assert.equal(hostState.confirms, confirmsBeforeInvariantFailure);

	const manualTarget = EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL);
	writeFileSync(join(manuscriptRoot, "main.tex"), manualTarget);
	const zhEdited = ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_NEW);
	writeFileSync(join(manuscriptRoot, "main.zh.tex"), zhEdited);
	const candidateAfterSourceEdit = joinDoc(EN_SEC1_NEW, EN_SEC2, EN_SEC3);
	const incremental = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "translate", content: candidateAfterSourceEdit },
		}),
	);
	assert.equal(incremental.ok, true, JSON.stringify(incremental).slice(0, 2000));
	assert.equal(incremental.outcome, "committed");
	const incrementalData = incremental.result as Payload;
	assert.equal(incrementalData.mode, "incremental");
	assert.equal(incrementalData.changed, true);
	assert.equal(statusFor(incrementalData.entries as unknown as EntryStatusRow[], "sec-001")?.status, "fresh");
	assert.equal(statusFor(incrementalData.entries as unknown as EntryStatusRow[], "sec-002")?.status, "manual");
	assert.equal(statusFor(incrementalData.entries as unknown as EntryStatusRow[], "sec-003")?.status, "fresh");
	assert.equal((incrementalData.manualPreserved as Payload[]).length, 1);
	assert.equal((incrementalData.manualPreserved as Payload[])[0]!.key, "sec-002");
	assert.ok((incrementalData.updatedKeys as string[]).includes("sec-001"));
	assert.ok(!(incrementalData.updatedKeys as string[]).includes("sec-003"));
	assert.deepEqual(incrementalData.conflicts, []);
	const expectedTarget = manualTarget.replace(EN_SEC1, EN_SEC1_NEW);
	assert.equal(incrementalData.translatedSha256, sha256(expectedTarget));
	assert.match(String(incrementalData.backupRef), /^project\/backup\//);
	assert.equal(
		readFileSync(
			join(manuscriptRoot, String(incrementalData.backupRef).replace(/^project\//, ""), "files/project/main.tex"),
			"utf8",
		),
		manualTarget,
	);
	assert.equal(readFileSync(join(manuscriptRoot, "main.tex"), "utf8"), expectedTarget);
	assert.ok(readFileSync(join(manuscriptRoot, "main.tex"), "utf8").includes(EN_SEC2_MANUAL));
	assert.ok(!readFileSync(join(manuscriptRoot, "main.tex"), "utf8").includes(`${EN_SEC1}${EN_SEC2}`));
	const translationLedger = JSON.parse(
		readFileSync(join(manuscriptRoot, "translation/ledger.json"), "utf8"),
	) as Payload;
	assert.equal(statusFor(translationLedger.entries as unknown as EntryStatusRow[], "sec-001")?.status, "translated");
	assert.equal(statusFor(translationLedger.entries as unknown as EntryStatusRow[], "sec-002")?.status, "manual");
	assert.equal(statusFor(translationLedger.entries as unknown as EntryStatusRow[], "sec-003")?.status, "translated");
	assert.equal(translationLedger.sourceSha256, sha256(zhEdited));
	assert.equal(translationLedger.translatedSha256, sha256(expectedTarget));

	const ledgerBeforeCheck = readFileSync(join(manuscriptRoot, "translation/ledger.json"), "utf8");
	const checkAfter = envelope(
		await activeHost.runtime.executeTool(APPLY, { op: "manuscript", payload: { action: "translate_check" } }),
	);
	assert.equal(checkAfter.ok, true, JSON.stringify(checkAfter).slice(0, 2000));
	const checkAfterData = checkAfter.result as Payload;
	assert.equal(statusFor(checkAfterData.entries as unknown as EntryStatusRow[], "sec-001")?.status, "fresh");
	assert.equal(statusFor(checkAfterData.entries as unknown as EntryStatusRow[], "sec-002")?.status, "manual");
	assert.equal(statusFor(checkAfterData.entries as unknown as EntryStatusRow[], "sec-003")?.status, "fresh");
	const checkReport = checkAfterData.report as Payload;
	assert.equal(
		statusFor((checkReport.ledger as Payload).entries as unknown as EntryStatusRow[], "sec-002")?.status,
		"manual",
	);
	assert.equal(((checkReport.ledger as Payload).summary as Payload).manual, 1);
	assert.equal(checkReport.ok, true);
	assert.match((checkReport.warnings as string[]).join("\n"), /translation entry sec-002: manual/);
	assert.equal(readFileSync(join(manuscriptRoot, "translation/ledger.json"), "utf8"), ledgerBeforeCheck);

	// Source+target both changed conflict preserves the conflicting segment and surfaces conflict status.
	const conflictTarget = expectedTarget.replace(EN_SEC1_NEW, EN_SEC1_CONFLICT);
	writeFileSync(join(manuscriptRoot, "main.tex"), conflictTarget);
	writeFileSync(join(manuscriptRoot, "main.zh.tex"), zhEdited.replace(ZH_SEC1_NEW, ZH_SEC1_CONFLICT));
	const conflictTranslate = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "translate", content: candidateAfterSourceEdit },
		}),
	);
	assert.equal(conflictTranslate.ok, true, JSON.stringify(conflictTranslate).slice(0, 2000));
	assert.equal(conflictTranslate.outcome, "committed");
	const conflictData = conflictTranslate.result as Payload;
	assert.equal(conflictData.mode, "incremental");
	const conflicts = conflictData.conflicts as Payload[];
	assert.equal(conflicts.length, 1);
	assert.equal(conflicts[0]!.key, "sec-001");
	assert.equal(conflicts[0]!.kind, "source_and_target_changed");
	assert.equal(statusFor(conflictData.entries as unknown as EntryStatusRow[], "sec-001")?.status, "conflict");
	assert.equal(statusFor(conflictData.entries as unknown as EntryStatusRow[], "sec-002")?.status, "manual");
	assert.ok(readFileSync(join(manuscriptRoot, "main.tex"), "utf8").includes(EN_SEC1_CONFLICT));
	assert.ok(readFileSync(join(manuscriptRoot, "main.tex"), "utf8").includes(EN_SEC2_MANUAL));
	assert.match(String(conflictData.backupRef), /^project\/backup\//);
	const conflictCheck = envelope(
		await activeHost.runtime.executeTool(APPLY, { op: "manuscript", payload: { action: "translate_check" } }),
	);
	assert.equal(conflictCheck.ok, true, JSON.stringify(conflictCheck).slice(0, 2000));
	const conflictCheckData = conflictCheck.result as Payload;
	assert.equal(statusFor(conflictCheckData.entries as unknown as EntryStatusRow[], "sec-001")?.status, "conflict");
	assert.equal((((conflictCheckData.report as Payload).ledger as Payload).summary as Payload).conflict, 1);

	// Ledger schemaVersion/sha validation fails closed with zero writes.
	const ledgerPath = join(manuscriptRoot, "translation/ledger.json");
	const ledgerBeforeCorrupt = readFileSync(ledgerPath, "utf8");
	const corruptLedger = JSON.parse(ledgerBeforeCorrupt) as Payload;
	corruptLedger.schemaVersion = "pg-translation-ledger-1";
	writeFileSync(ledgerPath, JSON.stringify(corruptLedger, null, 2));
	const beforeCorruptApply = snapshotTree(projectRoot);
	const corruptResult = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "translate", content: candidateAfterSourceEdit },
		}),
	);
	assert.equal(corruptResult.ok, false);
	assert.equal(corruptResult.error?.code, "STATE_CORRUPT");
	assert.deepEqual(snapshotTree(projectRoot), beforeCorruptApply);
	writeFileSync(ledgerPath, ledgerBeforeCorrupt);

	const beforeTranslationFailure = snapshotTree(projectRoot);
	const confirmsBeforeTranslationFailure = hostState.confirms;
	const targetBeforeFailure = readFileSync(join(manuscriptRoot, "main.tex"), "utf8");
	const translationFailure = envelope(
		await activeHost.runtime.executeTool(APPLY, {
			op: "manuscript",
			payload: { action: "translate", content: EN_DOC, expectedHash: "deadbeef" },
		}),
	);
	assert.equal(translationFailure.ok, false);
	assert.equal(translationFailure.outcome, "not_committed");
	assert.equal(translationFailure.error?.code, "CONFLICT");
	assert.equal(hostState.confirms, confirmsBeforeTranslationFailure);
	assert.deepEqual(snapshotTree(projectRoot), beforeTranslationFailure);
	assert.equal(readFileSync(join(manuscriptRoot, "main.tex"), "utf8"), targetBeforeFailure);

	// -----------------------------------------------------------------------
	// W10.2 Overleaf (in-memory mock transport, host-only hard assertions):
	// bind/status/diff/push (same main.tex as project manuscript), backup +
	// readback, same-session grant reuse, new-host/session reconfirm, revoke/
	// rebind reinvalidation, pull backup, collaborator conflict zero-write, and
	// local .git sentinel unchanged.
	// -----------------------------------------------------------------------
	writeFile(projectRoot, ".git/HEAD", "ref: refs/heads/synthetic\n");
	writeFile(projectRoot, ".git/index", "synthetic-git-index\n");
	writeFile(projectRoot, ".git/refs/heads/synthetic", "0000000000000000000000000000000000000000\n");
	const gitBefore = snapshotTree(join(projectRoot, ".git"));
	const overleafBaseMain = expectedTarget;
	writeFileSync(join(manuscriptRoot, "main.tex"), overleafBaseMain);
	overleafPort.setRemote(PAPER_ID, "main.tex", overleafBaseMain);
	const bindingAbs = join(projectRoot, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
	const confirmsBeforeOverleafBind = hostState.confirms;
	const bindEnvelope = envelope(
		await apply("connector", {
			connector: "overleaf",
			action: "bind",
			projectId: PAPER_ID,
			localRoot: "project",
		}),
	);
	assert.equal(bindEnvelope.ok, true, JSON.stringify(bindEnvelope).slice(0, 1500));
	assert.equal(bindEnvelope.outcome, "committed");
	assert.equal(bindEnvelope.write, true);
	assert.equal(hostState.confirms, confirmsBeforeOverleafBind + 1);
	assert.equal(existsSync(bindingAbs), true, "wired bind must write the non-sensitive binding file");
	const rawBinding = readFileSync(bindingAbs, "utf8");
	assert.equal(/cookie|token|password|passwd|secret|private_key/i.test(rawBinding), false);
	assert.equal(overleafPort.fetchCalls, 0);
	assert.deepEqual((JSON.parse(rawBinding) as Payload).baseline, { files: {} });
	const initialPull = envelope(
		await apply("connector", { connector: "overleaf", action: "pull", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(initialPull.ok, true, JSON.stringify(initialPull).slice(0, 1500));
	assert.equal(initialPull.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeOverleafBind + 2);
	const binding = JSON.parse(readFileSync(bindingAbs, "utf8")) as Payload;
	assert.equal(binding.schemaVersion, "pg-overleaf-binding-1");
	assert.equal(binding.projectId, PAPER_ID);
	assert.equal(binding.localRoot, "project");
	assert.equal(((binding.baseline as Payload).files as Payload)["main.tex"], sha256(overleafBaseMain));
	assert.equal((binding.baseline as Payload).revision, "rev-1");

	const beforeStatus = snapshotTree(projectRoot);
	const fetchesBeforeStatus = overleafPort.fetchCalls;
	const statusRead = await committedRead("connectors", { connector: "overleaf", action: "status" });
	assert.equal(statusRead.readOnly, true);
	assert.equal(statusRead.connector, "overleaf");
	assert.equal(statusRead.action, "status");
	assert.equal(statusRead.pushFilesCalled, false);
	assert.equal(statusRead.bound, true);
	assert.equal(statusRead.projectId, PAPER_ID);
	assert.equal(statusRead.localRoot, "project");
	assert.equal(statusRead.enabled, true);
	assert.equal(statusRead.portAvailable, true);
	assert.equal((statusRead.capabilities as Payload).diff, true);
	assert.equal((statusRead.remote as Payload).status, "not_checked");
	assert.equal(overleafPort.fetchCalls, fetchesBeforeStatus);
	assert.equal(overleafPort.pushCalls, 0);
	assert.deepEqual(snapshotTree(projectRoot), beforeStatus, "overleaf status inspect must not write");

	const overleafEdit1 = overleafBaseMain.replace("The result value is 42", "The overleaf result value is 42");
	writeFileSync(join(manuscriptRoot, "main.tex"), overleafEdit1);
	const diffRead = await committedRead("connectors", { connector: "overleaf", action: "diff" });
	assert.equal(diffRead.readOnly, true);
	assert.equal(diffRead.action, "diff");
	assert.equal(diffRead.available, true);
	assert.equal(diffRead.status, "available");
	assert.equal(diffRead.remoteStatus, "verified");
	assert.equal(diffRead.pushFilesCalled, false);
	assert.equal(overleafPort.pushCalls, 0, "overleaf diff inspect must be dry-run");
	const diffPreview = (diffRead.preview ?? diffRead) as Payload;
	assert.equal(diffPreview.changed, true);
	assert.ok((diffPreview.targetFiles as string[]).includes("main.tex"));
	const diffEntries = (diffPreview.diff as Payload).entries as Payload[];
	assert.equal(diffEntries.find((entry) => entry.path === "main.tex")?.state, "local_changed");

	const confirmsBeforeOverleafPush = hostState.confirms;
	const pushEnvelope = envelope(
		await apply("connector", { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(pushEnvelope.ok, true, JSON.stringify(pushEnvelope).slice(0, 1500));
	assert.equal(pushEnvelope.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeOverleafPush + 1);
	assert.equal(overleafPort.pushCalls, 1, "one confirmed push calls pushFiles exactly once");
	assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), overleafEdit1);
	const pushData = pushEnvelope.result as Payload;
	assert.equal((pushData.readback as Payload).verified, true);
	assert.deepEqual((pushData.readback as Payload).verifiedFiles, ["main.tex"]);
	assert.equal((pushData.readback as Payload).revision, "rev-2");
	const bindingAfterPush = JSON.parse(readFileSync(bindingAbs, "utf8")) as Payload;
	assert.equal(((bindingAfterPush.baseline as Payload).files as Payload)["main.tex"], sha256(overleafEdit1));
	assert.equal((bindingAfterPush.baseline as Payload).revision, "rev-2");
	const pushBackup = latestOverleafBackup(projectRoot, "project");
	assert.equal(pushBackup.manifest.schemaVersion, "pg-overleaf-backup-1");
	assert.equal(pushBackup.manifest.operation, "push");
	assert.equal(pushBackup.manifest.baseRevision, "rev-1");
	const pushBackupMain = (pushBackup.manifest.files as Payload[]).find((file) => file.path === "main.tex")!;
	assert.equal(pushBackupMain.sha256, sha256(overleafEdit1));
	assert.equal(readFileSync(join(pushBackup.dir, "main.tex"), "utf8"), overleafEdit1);
	assert.equal(String((pushData.backup as Payload).relativePath).startsWith("project/backup/"), true);

	// Same-session same-scope second push reuses branch grant (no repeated confirmation).
	const overleafEdit2 = overleafEdit1.replace("The overleaf result value is 42", "The overleaf result value is 43");
	writeFileSync(join(manuscriptRoot, "main.tex"), overleafEdit2);
	const confirmsBeforePush2 = hostState.confirms;
	const push2 = envelope(
		await apply("connector", { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(push2.ok, true, JSON.stringify(push2).slice(0, 1500));
	assert.equal(push2.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforePush2, "same-session grant must skip repeated confirmation");
	assert.equal(overleafPort.pushCalls, 2);
	assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), overleafEdit2);
	assert.equal(
		(((JSON.parse(readFileSync(bindingAbs, "utf8")) as Payload).baseline as Payload).files as Payload)["main.tex"],
		sha256(overleafEdit2),
	);

	// Fork/copied-branch host carries the parent grant entry (old sessionId) but
	// a new sessionId, so the grant is not inherited: denied push writes nothing
	// and zero pushFiles; retry requires a fresh confirmation.
	const forkMain = `${overleafEdit2}\n% fork-session edit\n`;
	writeFileSync(join(manuscriptRoot, "main.tex"), forkMain);
	const parentBranch = activeHost.runtime.session.getBranch();
	const copiedCustomBranch = parentBranch
		.filter(
			(entry: { type?: string; customType?: string }) => entry.type === "custom" && entry.customType !== undefined,
		)
		.map((entry: { customType?: string; data?: unknown; timestamp?: string }, index: number) => ({
			type: "custom" as const,
			customType: entry.customType!,
			data: entry.data,
			id: `fork-seed-${index + 1}`,
			parentId: index === 0 ? null : `fork-seed-${index}`,
			timestamp: entry.timestamp ?? "2026-12-29T00:00:00.000Z",
		}));
	assert.ok(copiedCustomBranch.length > 0);
	assert.ok(
		copiedCustomBranch.some((entry) => typeof (entry.data as Payload | undefined)?.sessionId === "string"),
		"copied parent branch must carry a grant entry bound to the parent sessionId",
	);
	const forkManager = SessionManager.inMemory(cwd, { id: "joint-fork-session-child" }, copiedCustomBranch as never);
	const host2AgentDir = join(root, "agent-host2");
	mkdirSync(host2AgentDir, { recursive: true });
	writeFileSync(join(host2AgentDir, "workflow.json"), readFileSync(join(agentDir, "workflow.json")));
	let host2Confirms = 0;
	let host2Decision: "approve" | "deny" = "deny";
	const host2 = await createRuntimeHost({
		cwd,
		agentDir: host2AgentDir,
		homeDir,
		tmpDir,
		env: {
			HOME: homeDir,
			TMPDIR: tmpDir,
			PI_CODING_AGENT_DIR: host2AgentDir,
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
		},
		workflow: "local",
		workflowConnectorPorts: { overleaf: overleafPort },
		session: { tools: [READ, APPLY], sessionManager: forkManager },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic new-session overleaf host" }),
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" as const };
			},
		},
		decisionPort: {
			async request(request) {
				host2Confirms += 1;
				return { requestId: request.requestId, action: host2Decision };
			},
		},
	});
	try {
		assert.equal(host2.runtime.session.id, "joint-fork-session-child");
		assert.notEqual(host2.runtime.session.id, activeHost.runtime.session.id);
		const confirmsBeforeForkDeny = host2Confirms;
		const pushCallsBeforeForkDeny = overleafPort.pushCalls;
		const bindingBeforeForkDeny = readFileSync(bindingAbs, "utf8");
		const deniedForkPush = envelope(
			await host2.runtime.executeTool(APPLY, {
				op: "connector",
				payload: { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] },
			}),
		);
		assert.equal(deniedForkPush.ok, false, JSON.stringify(deniedForkPush).slice(0, 1500));
		assert.equal(deniedForkPush.outcome, "not_committed");
		assert.equal(deniedForkPush.error?.code, "USER_CANCELLED");
		assert.equal(host2Confirms, confirmsBeforeForkDeny + 1, "fork must request fresh confirmation");
		assert.equal(overleafPort.pushCalls, pushCallsBeforeForkDeny, "denied fork push must not call pushFiles");
		assert.equal(
			readFileSync(bindingAbs, "utf8"),
			bindingBeforeForkDeny,
			"denied fork push must not rewrite binding",
		);
		assert.equal(readFileSync(join(manuscriptRoot, "main.tex"), "utf8"), forkMain);
		assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), overleafEdit2);
		host2Decision = "approve";
		const confirmsBeforeForkApprove = host2Confirms;
		const pushNewSession = envelope(
			await host2.runtime.executeTool(APPLY, {
				op: "connector",
				payload: { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] },
			}),
		);
		assert.equal(pushNewSession.ok, true, JSON.stringify(pushNewSession).slice(0, 1500));
		assert.equal(pushNewSession.outcome, "committed");
		assert.equal(host2Confirms, confirmsBeforeForkApprove + 1, "fork session requires a fresh confirmed grant");
		assert.equal(overleafPort.pushCalls, 3);
		assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), forkMain);
	} finally {
		await host2.dispose();
	}
	const overleafEdit3 = readFileSync(join(manuscriptRoot, "main.tex"), "utf8");

	// Revoke clears session grant without touching files/binding; next push confirms.
	const beforeRevoke = snapshotTree(projectRoot);
	const confirmsBeforeRevoke = hostState.confirms;
	const revoke = envelope(await apply("connector", { connector: "overleaf", action: "revoke" }));
	assert.equal(revoke.ok, true, JSON.stringify(revoke).slice(0, 1500));
	assert.equal(revoke.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeRevoke + 1);
	assert.equal((revoke.result as Payload).revoked, true);
	assert.equal((revoke.result as Payload).hadActiveGrant, true);
	assert.deepEqual(snapshotTree(projectRoot), beforeRevoke, "revoke must not modify local files/binding");
	const overleafEdit4 = `${overleafEdit3}% after revoke\n`;
	writeFileSync(join(manuscriptRoot, "main.tex"), overleafEdit4);
	const confirmsBeforePushRevoke = hostState.confirms;
	const pushAfterRevoke = envelope(
		await apply("connector", { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(pushAfterRevoke.ok, true, JSON.stringify(pushAfterRevoke).slice(0, 1500));
	assert.equal(hostState.confirms, confirmsBeforePushRevoke + 1, "revoked grant requires confirmation");
	assert.equal(overleafPort.pushCalls, 4);

	// Rebind invalidates grant; next push must confirm and succeed.
	const reboundRoot = join(projectRoot, "manuscript");
	mkdirSync(reboundRoot, { recursive: true });
	writeFileSync(join(reboundRoot, "main.tex"), overleafEdit4);
	const confirmsBeforeRebind = hostState.confirms;
	const rebind = envelope(
		await apply("connector", {
			connector: "overleaf",
			action: "bind",
			projectId: PAPER_ID,
			localRoot: "manuscript",
			rebind: true,
		}),
	);
	assert.equal(rebind.ok, true, JSON.stringify(rebind).slice(0, 1500));
	assert.equal(hostState.confirms, confirmsBeforeRebind + 1);
	assert.deepEqual((JSON.parse(readFileSync(bindingAbs, "utf8")) as Payload).baseline, { files: {} });
	const reboundPull = envelope(
		await apply("connector", { connector: "overleaf", action: "pull", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(reboundPull.ok, true, JSON.stringify(reboundPull).slice(0, 1500));
	assert.equal(reboundPull.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforeRebind + 2);
	const overleafEdit5 = `${overleafEdit4}% after rebind\n`;
	writeFileSync(join(reboundRoot, "main.tex"), overleafEdit5);
	const confirmsBeforePushRebind = hostState.confirms;
	const pushAfterRebind = envelope(
		await apply("connector", { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(pushAfterRebind.ok, true, JSON.stringify(pushAfterRebind).slice(0, 1500));
	assert.equal(hostState.confirms, confirmsBeforePushRebind + 1, "rebound binding requires new grant confirmation");
	assert.equal(overleafPort.pushCalls, 5);

	// Pull remote change: local backup preserves prior bytes; readback verified.
	overleafPort.setRemote(PAPER_ID, "main.tex", "remote-pull-joint-content\n");
	const confirmsBeforePull = hostState.confirms;
	const pull = envelope(
		await apply("connector", { connector: "overleaf", action: "pull", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(pull.ok, true, JSON.stringify(pull).slice(0, 1500));
	assert.equal(pull.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforePull + 1);
	assert.equal(readFileSync(join(reboundRoot, "main.tex"), "utf8"), "remote-pull-joint-content\n");
	const pullData = pull.result as Payload;
	assert.equal((pullData.readback as Payload).verified, true);
	const pullBackup = latestOverleafBackup(projectRoot, "manuscript");
	assert.equal(pullBackup.manifest.operation, "pull");
	const pullBackupMain = (pullBackup.manifest.files as Payload[]).find((file) => file.path === "main.tex")!;
	assert.equal(pullBackupMain.sha256, sha256(overleafEdit5));
	assert.equal(readFileSync(join(pullBackup.dir, "main.tex"), "utf8"), overleafEdit5);

	// Pull conflict (local hand edit vs remote edit): local manuscript preserved
	// with zero manuscript overwrite; remote conflict copy is backed up.
	writeFileSync(join(reboundRoot, "main.tex"), "local-pull-conflict-edit\n");
	overleafPort.setRemote(PAPER_ID, "main.tex", "remote-pull-conflict-edit\n");
	const bindingBeforePullConflict = readFileSync(bindingAbs, "utf8");
	const confirmsBeforePullConflict = hostState.confirms;
	const pullConflict = envelope(
		await apply("connector", { connector: "overleaf", action: "pull", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(pullConflict.ok, false, JSON.stringify(pullConflict).slice(0, 1500));
	assert.equal(pullConflict.error?.code, "CONFLICT");
	assert.match(pullConflict.error?.message ?? "", /local edits would be overwritten|zero manuscript writes/i);
	assert.equal(
		hostState.confirms,
		confirmsBeforePullConflict + 1,
		"pull conflict surfaces through explicit confirmation",
	);
	assert.equal(readFileSync(join(reboundRoot, "main.tex"), "utf8"), "local-pull-conflict-edit\n");
	assert.equal(readFileSync(bindingAbs, "utf8"), bindingBeforePullConflict);
	assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), "remote-pull-conflict-edit\n");
	const conflictBackup = latestOverleafBackup(projectRoot, "manuscript");
	assert.equal(conflictBackup.manifest.operation, "pull");
	const remoteConflict = (conflictBackup.manifest.remoteConflicts as Payload[])[0]!;
	assert.equal(remoteConflict.path, "main.tex");
	assert.equal(remoteConflict.state, "both_changed_conflict");
	assert.equal(
		readFileSync(join(conflictBackup.dir, String(remoteConflict.backupPath)), "utf8"),
		"remote-pull-conflict-edit\n",
	);

	// Collaborator edit conflict (push): CONFLICT zero push/confirm/writes.
	writeFileSync(join(reboundRoot, "main.tex"), "local-conflict-edit\n");
	overleafPort.setRemote(PAPER_ID, "main.tex", "teammate-conflict-edit\n");
	const beforeConflict = snapshotTree(reboundRoot);
	const bindingBeforeConflict = readFileSync(bindingAbs, "utf8");
	const pushCallsBeforeConflict = overleafPort.pushCalls;
	const confirmsBeforeConflict = hostState.confirms;
	const conflict = envelope(
		await apply("connector", { connector: "overleaf", action: "push", projectId: PAPER_ID, paths: ["main.tex"] }),
	);
	assert.equal(conflict.ok, false, JSON.stringify(conflict).slice(0, 1500));
	assert.equal(conflict.error?.code, "CONFLICT");
	assert.match(conflict.error?.message ?? "", /conflict|zero writes/i);
	assert.equal(overleafPort.pushCalls, pushCallsBeforeConflict, "conflicting push must not call pushFiles");
	assert.equal(hostState.confirms, confirmsBeforeConflict, "conflicting push must fail before confirmation");
	assert.equal(readFileSync(join(reboundRoot, "main.tex"), "utf8"), "local-conflict-edit\n");
	assert.equal(overleafPort.remoteBytes(PAPER_ID, "main.tex")?.toString("utf8"), "teammate-conflict-edit\n");
	assert.equal(readFileSync(bindingAbs, "utf8"), bindingBeforeConflict);
	assert.deepEqual(snapshotTree(reboundRoot), beforeConflict, "conflicting push must write nothing");
	assert.deepEqual(
		snapshotTree(join(projectRoot, ".git")),
		gitBefore,
		"overleaf operations must not alter local .git state",
	);

	// -----------------------------------------------------------------------
	// W03/W10.2 peer review (host-only hard assertions): 3-seat panel with mock
	// web onlineChecks (verified/public, offline/uncovered, found:false/uncovered),
	// 5-seat preset success, wrong quorum rejection zero-write; advisory only; no
	// acceptance/REVIEW/CLOSE/state write. Finding locator/evidence is grounded in
	// the same compute/reference artifacts.
	// -----------------------------------------------------------------------
	const secretBody = "UNPUBLISHED_JOINT_MANUSCRIPT_SENTINEL_2QZ";
	const localSecretPath = "/home/synthetic-account/draft/main.tex";
	const secretToken = "cookie=session-joint-sentinel-5k2";
	const computeEvidenceText = readFileSync(join(computeDir, "leaf-01", "out.dat"), "utf8");
	assert.match(computeEvidenceText, /energy=0\.125000/);
	const paperRefMain = readFileSync(join(projectRoot, "references/RefJoint2026/main.md"), "utf8");
	assert.ok(paperRefMain.includes(JOINT_QUOTE));
	const validFinding = {
		message: "The claimed error bound must remain tied to the locator and real evidence.",
		locator: "Sec. 3 Results; Sec. 2 Methods Eq. (1); Sec. 1 Introduction Fig. 1",
		claim: `leaf-01 energy=0.125000 status=FAIL; quote: ${JOINT_QUOTE}`,
		conditions: "Synthetic h=0.125 forward-difference fixture only.",
		basis: "Real compute-work/leaf-01/out.dat output and references/RefJoint2026/main.md",
		evidenceRefs: ["compute-work/leaf-01/out.dat", "references/RefJoint2026/main.md"],
	};
	const onlinePayload: Payload = {
		action: "peer",
		phaseId: "01",
		mode: "panel",
		seatPreset: "three",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 3,
		summary: "Joint advisory peer report (host onlineChecks).",
		findings: [validFinding],
		onlineChecks: [
			{
				claimId: "H1",
				identifiers: [publicDoi],
				query: publicQuery,
				manuscriptExcerpt: secretBody,
				localPath: localSecretPath,
				token: secretToken,
			},
			{ claimId: "H2", identifiers: [offlineDoi] },
			{ claimId: "H3", identifiers: [notFoundDoi] },
		],
	};
	const onlineValidation = validateApplyToolInput({ op: "review", payload: onlinePayload });
	assert.equal(onlineValidation.ok, true, onlineValidation.ok ? "" : onlineValidation.message);
	const peerReportPath = join(projectRoot, "phases/01-energy/reviews/peer-panel.json");
	const stateBeforePeer = readFileSync(statePath, "utf8");
	const beforePeer = snapshotTree(projectRoot);
	const confirmsBeforePeer = hostState.confirms;
	const peerEnvelope = envelope(await activeHost.runtime.executeTool(APPLY, { op: "review", payload: onlinePayload }));
	assert.equal(peerEnvelope.ok, true, JSON.stringify(peerEnvelope).slice(0, 2000));
	assert.equal(peerEnvelope.outcome, "committed");
	assert.equal(hostState.confirms, confirmsBeforePeer + 1);
	const peerResult = peerEnvelope.result as Payload;
	assert.equal(peerResult.advisory, true);
	assert.equal(peerResult.acceptance, false);
	assert.ok(beforePeer["phases/01-energy/reviews/peer-panel.json"] === undefined);
	const storedPeer = JSON.parse(readFileSync(peerReportPath, "utf8")) as Payload;
	assert.equal(storedPeer.advisory, true);
	assert.equal(storedPeer.acceptance, false);
	assert.equal(storedPeer.dispatched, false);
	assert.equal(storedPeer.autoAccepted, false);
	assert.equal(storedPeer.mode, "panel");
	assert.equal(storedPeer.seatPreset, "three");
	assert.equal(storedPeer.seats, 3);
	assert.equal(storedPeer.quorum, 3);
	assert.equal((storedPeer.assignments as Payload[]).length, 3);
	const storedFinding = (storedPeer.findings as Payload[])[0]!;
	assert.equal(storedFinding.locator, validFinding.locator);
	assert.equal(storedFinding.claim, validFinding.claim);
	assert.equal(storedFinding.conditions, validFinding.conditions);
	assert.deepEqual(storedFinding.evidenceRefs, validFinding.evidenceRefs);
	const onlineEntries = storedPeer.onlineVerification as Payload[];
	const h1 = onlineEntries.find((entry) => entry.claimId === "H1")!;
	assert.equal(h1.status, "verified");
	assert.equal(h1.found, true);
	assert.ok((h1.evidenceRefs as string[]).includes(publicDoi));
	assert.equal((h1.publicInputs as Payload).query, publicQuery);
	const h2 = onlineEntries.find((entry) => entry.claimId === "H2")!;
	assert.equal(h2.status, "uncovered");
	assert.equal(h2.found, false);
	assert.match(String(h2.reason), /offline|IO_FAILED/);
	const h3 = onlineEntries.find((entry) => entry.claimId === "H3")!;
	assert.equal(h3.status, "uncovered");
	assert.equal(h3.found, false);
	assert.match(String(h3.reason), /not found|identifier/i);
	assert.ok((storedPeer.uncovered as string[]).some((item) => item.includes("H2:")));
	assert.ok((storedPeer.uncovered as string[]).some((item) => item.includes("H3:")));
	assert.equal(webPort.calls.length > 0, true, "host instance must call injected web port");
	assert.ok(webPort.calls.some((call) => call.method === "search" && call.input.query === publicQuery));
	assert.ok(webPort.calls.some((call) => call.method === "verifyIdentifier" && call.input.identifier === publicDoi));
	const allowedWebStrings = new Set([publicDoi, offlineDoi, notFoundDoi, publicQuery, "doi"]);
	const portCallsJson = JSON.stringify(webPort.calls);
	for (const sentinel of [secretBody, localSecretPath, secretToken, "cookie", "token", "main.tex"]) {
		assert.equal(portCallsJson.includes(sentinel), false, `web port received secret sentinel ${sentinel}`);
	}
	for (const call of webPort.calls) {
		for (const value of stringLeaves(call.input)) {
			assert.ok(allowedWebStrings.has(value), `web port received non-public input: ${value}`);
		}
	}
	const onlineJson = JSON.stringify(onlineEntries);
	for (const sentinel of [secretBody, localSecretPath, secretToken, "cookie", "token", "main.tex"]) {
		assert.equal(onlineJson.includes(sentinel), false, `onlineVerification leaked ${sentinel}`);
	}
	assert.equal(existsSync(join(projectRoot, "phases/01-energy/REVIEW.json")), false);
	assert.equal(existsSync(join(projectRoot, "phases/01-energy/CLOSE.json")), false);
	assert.equal(readFileSync(statePath, "utf8"), stateBeforePeer);

	// Five-seat preset succeeds as advisory-only.
	const fivePayload: Payload = {
		action: "peer",
		phaseId: "03",
		mode: "panel",
		seatPreset: "five",
		assignments: assignmentsFor(["reader", "literature", "math", "physics", "significance"]),
		quorum: 5,
		summary: "Joint five-seat advisory peer report.",
	};
	assert.equal(validateApplyToolInput({ op: "review", payload: fivePayload }).ok, true);
	const fiveEnvelope = envelope(await activeHost.runtime.executeTool(APPLY, { op: "review", payload: fivePayload }));
	assert.equal(fiveEnvelope.ok, true, JSON.stringify(fiveEnvelope).slice(0, 1500));
	assert.equal(fiveEnvelope.outcome, "committed");
	const fiveReportPath = join(projectRoot, "phases/03-work/reviews/peer-panel.json");
	const storedFive = JSON.parse(readFileSync(fiveReportPath, "utf8")) as Payload;
	assert.equal(storedFive.seatPreset, "five");
	assert.equal(storedFive.seats, 5);
	assert.equal(storedFive.quorum, 5);
	assert.equal((storedFive.assignments as Payload[]).length, 5);
	assert.equal(storedFive.advisory, true);
	assert.equal(storedFive.acceptance, false);
	assert.equal(readFileSync(statePath, "utf8"), stateBeforePeer);

	// Wrong quorum is rejected fail-closed before confirmation/zero writes.
	const badQuorumPayload: Payload = { ...fivePayload, quorum: 6, summary: "invalid quorum" };
	const badQuorumValidation = validateApplyToolInput({ op: "review", payload: badQuorumPayload });
	assert.equal(badQuorumValidation.ok, true);
	const beforeBadQuorum = snapshotTree(projectRoot);
	const confirmsBeforeBadQuorum = hostState.confirms;
	const badQuorum = envelope(await activeHost.runtime.executeTool(APPLY, { op: "review", payload: badQuorumPayload }));
	assert.equal(badQuorum.ok, false);
	assert.equal(badQuorum.error?.code, "INVALID_INPUT");
	assert.match(badQuorum.error?.message ?? "", /quorum/i);
	assert.equal(hostState.confirms, confirmsBeforeBadQuorum);
	assert.deepEqual(snapshotTree(projectRoot), beforeBadQuorum);

	// -----------------------------------------------------------------------
	// Cross-version final invariant: state.json bytes unchanged since the
	// acceptance-sensitive baseline; no phase status accepted; no automatic
	// acceptance/REVIEW.json/CLOSE.json/acceptance documents anywhere.
	// -----------------------------------------------------------------------
	assert.equal(
		readFileSync(statePath, "utf8"),
		stateBeforeAcceptance,
		"no stage may rewrite state/state.json automatically",
	);
	const finalState = JSON.parse(readFileSync(statePath, "utf8")) as Payload;
	const finalNodes = (finalState.workflow as Payload).nodes as Payload[];
	assert.ok(
		finalNodes.some((node) => node.id === "01") &&
			finalNodes.some((node) => node.id === "02") &&
			finalNodes.some((node) => node.id === "03") &&
			finalNodes.some((node) => node.id === "04") &&
			finalNodes.some((node) => node.id === "05") &&
			finalNodes.some((node) => node.id === "06"),
	);
	for (const node of finalNodes) {
		assert.notEqual(node.status, "accepted");
		assert.equal(node.status, "planned");
	}
	for (const phaseDir of ["01-energy", "02-derivation", "03-work", "04-stress-04", "05-stress-05", "06-stress-06"]) {
		assert.equal(
			existsSync(join(projectRoot, "phases", phaseDir, "REVIEW.json")),
			false,
			`${phaseDir} REVIEW.json must not be written`,
		);
		assert.equal(
			existsSync(join(projectRoot, "phases", phaseDir, "CLOSE.json")),
			false,
			`${phaseDir} CLOSE.json must not be written`,
		);
	}
	const allFiles = listFilePaths(cwd);
	const forbiddenArtifacts = allFiles.filter(
		(path) => /(?:^|\/)(?:REVIEW\.json|CLOSE\.json)$/.test(path) || /acceptance/i.test(path),
	);
	assert.deepEqual(forbiddenArtifacts, [], "no automatic acceptance/REVIEW/CLOSE artifact may exist");
	assert.ok(
		hostState.confirms > confirmsBeforeAcceptance,
		"acceptance-sensitive window still requested explicit confirmations",
	);
	assert.ok(hostState.approvals > approvalsBeforeAcceptance);

	// Distinguish real local vs mocked vs uncovered boundaries in test output.
	assert.ok(localExecCalls.some((call) => call.binary === "xelatex"));
	assert.ok(localExecCalls.some((call) => call.binary === "pdflatex"));
	assert.ok(localExecCalls.some((call) => call.binary === "bibtex"));
	assert.ok(localExecCalls.some((call) => call.binary === "pdftotext"));
	assert.ok(localExecCalls.every((call) => allowedLocalBinaries.has(call.binary)));
	assert.equal(
		sshCalls.every((call) => call.binary === "ssh"),
		true,
	);
	assert.equal(
		localExecCalls.some((call) => call.binary === "ssh"),
		false,
	);
	const deniedCurl = (await processPort.run({
		binary: "curl",
		argv: ["https://example.invalid"],
		cwd,
		timeoutMs: 1000,
		maxOutputBytes: 1024,
		env: {},
	} as never)) as { readonly ok: boolean; readonly error?: { readonly code?: string; readonly message?: string } };
	assert.equal(deniedCurl.ok, false);
	assert.equal(deniedCurl.error?.code, "PATH_DENIED");
	assert.match(deniedCurl.error?.message ?? "", /denied curl/);
	const deniedScp = (await processPort.run({
		binary: "scp",
		argv: ["a", "b"],
		cwd,
		timeoutMs: 1000,
		maxOutputBytes: 1024,
		env: {},
	} as never)) as { readonly ok: boolean; readonly error?: { readonly code?: string } };
	assert.equal(deniedScp.ok, false);
	assert.equal(deniedScp.error?.code, "PATH_DENIED");
	t.diagnostic(
		`TEMP BASE: createdTempBase=${String(createdTempBase)}; fixture root cleaned in t.after and created .tmp removed when empty.`,
	);
	t.diagnostic(
		"REAL LOCAL (synthetic only): host bash python3 -> work/out.txt + compute-work/forward-diff.txt (status=FAIL preserved); leaf python3 -> leaf out.dat (energy=0.125000); multi-file xelatex ctexart + bibtex ref.bib citation convergence + pdftotext verified title/RefJoint2026/energy/FAIL; pdflatex syntax failure preserves old PDF/previousDeliverable/visualStatus BLOCKED; translation invariants/conflict/manual/ledger schema checks; read offset/line/PDF-unverified; real host bash pdftotext on staged mocked PDF preview (quote bound to claim C1).",
	);
	t.diagnostic(
		"MOCKED ONLY (zero real network/model/account): SSH process port (mock ssh, mockOnly=true, config/target workflow.json drift/re-plan/unknown-no-retry, readonly script hash/unregistered reject), Overleaf in-memory transport port (grant reuse, copied-branch fork different-sessionId reconfirm/deny zero push, revoke/rebind, pull backup, pull/push conflict zero-write + remote conflict-copy backup, .git sentinel), Web in-memory connector port (verified/offline/found:false), public web/paper mock host (real %PDF- bytes staged and extracted via local pdftotext, HTML login page rejected/flagged, title/author/version mismatch flagged, explicit offline zero web tools/fetch/dns), fake SubagentPort receipt queue (budget exhaustion/unknown/gaps/revise), synthetic legacy reference fixture; denied scp/curl wrapper probes fail closed.",
	);
	t.diagnostic(
		"UNCOVERED / NOT CLAIMED: real remote SSH hosts/scripts; real Overleaf server/account and credential flows; real public web/paper download APIs/network (only in-memory mock transport/fetch used); real LLM/model peer execution; visual PDF review/layout/rendering (visualStatus=BLOCKED); semantic peer dispatch (dispatched=false); semantic RG-MC over-extrapolation and scientific correctness judged (facts only); SessionManager.forkFrom API not directly called (copied parent-branch grant with different sessionId covered); automatic acceptance/REVIEW.json/CLOSE.json/phase-status transitions (explicit user close required).",
	);
});
