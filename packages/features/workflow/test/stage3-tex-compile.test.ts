import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type {
	HostProcessPort,
	ProcessRunResult,
	ValidatedProcessInvocation,
} from "../src/engine/contracts/connectors.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { inspectManuscriptTargetData, prepareManuscriptOperation } from "../src/engine/manuscript/index.ts";
import { fail } from "../src/engine/result.ts";

function sha256(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

const ONE_PIXEL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const ALLOWED_TOOLS = new Set(["latexmk", "xelatex", "pdflatex", "lualatex", "bibtex", "biber", "pdftotext"]);

const SAFE_ARG = /^[A-Za-z0-9_./=,:+-]+$/;

interface PortMode {
	readonly mode?: "real" | "noop" | "fake-invalid-pdf" | "fake-valid-pdf" | "fail-binary";
	readonly failBinary?: string;
	readonly tools?: readonly string[];
	readonly root?: string;
	readonly padLogBytes?: number;
}

type TestPort = HostProcessPort & {
	readonly calls: ValidatedProcessInvocation[];
	readonly root?: string;
	readonly kind: "process";
};

function makePort(root: string, options: PortMode = {}): TestPort {
	const calls: ValidatedProcessInvocation[] = [];
	const allowed = new Set(options.tools ?? [...ALLOWED_TOOLS]);
	const home = join(root, "tmp-home");
	const tmp = join(root, "tmp-spool");
	mkdirSync(home, { recursive: true });
	mkdirSync(tmp, { recursive: true });
	const port: TestPort = {
		kind: "process",
		root,
		calls,
		async run(invocation) {
			calls.push(invocation);
			if (!allowed.has(invocation.binary)) {
				return fail("DISABLED", `synthetic port denies tool: ${invocation.binary}`);
			}
			const resolvedRoot = resolve(root);
			const resolvedCwd = resolve(invocation.cwd);
			const rel = relative(resolvedRoot, resolvedCwd);
			if (rel.startsWith("..") || isAbsolute(rel)) {
				return fail("PATH_DENIED", "cwd outside isolated test root");
			}
			if (!existsSync(invocation.cwd)) return fail("PATH_DENIED", "cwd missing");
			for (const arg of invocation.argv) {
				assert.ok(arg.length > 0, "argv item non-empty");
				assert.match(arg, SAFE_ARG, `unsafe argv item: ${arg}`);
				assert.ok(
					!/^--?shell[-_]escape/i.test(arg) && !/^-(?:shell-escape|shell_escape|write18)/i.test(arg),
					`forbidden shell option: ${arg}`,
				);
			}
			const mode = options.mode ?? "real";
			if (mode === "fail-binary" && (options.failBinary ?? invocation.binary) === invocation.binary) {
				const data: ProcessRunResult = {
					code: 1,
					signal: null,
					stdout: "",
					stderr: "synthetic tool failure",
					truncated: false,
					durationMs: 1,
				};
				return { ok: true, outcome: "read_only", data };
			}
			if (mode === "noop") {
				const data: ProcessRunResult = {
					code: 0,
					signal: null,
					stdout: "",
					stderr: "",
					truncated: false,
					durationMs: 1,
				};
				return { ok: true, outcome: "read_only", data };
			}
			if (
				mode === "fake-invalid-pdf" &&
				(invocation.binary === "xelatex" || invocation.binary === "pdflatex" || invocation.binary === "lualatex")
			) {
				const outArg = invocation.argv.find((arg) => arg.startsWith("-output-directory="));
				const targetArg = invocation.argv[invocation.argv.length - 1];
				if (outArg !== undefined && targetArg !== undefined) {
					const outDir = resolve(invocation.cwd, outArg.slice("-output-directory=".length));
					const stem = basename(targetArg).replace(/\.(?:tex|ltx)$/i, "");
					mkdirSync(outDir, { recursive: true });
					writeFileSync(join(outDir, `${stem}.pdf`), "NOT_A_PDF_PAYLOAD");
				}
				const data: ProcessRunResult = {
					code: 0,
					signal: null,
					stdout: "",
					stderr: "",
					truncated: false,
					durationMs: 1,
				};
				return { ok: true, outcome: "read_only", data };
			}
			if (
				mode === "fake-valid-pdf" &&
				(invocation.binary === "xelatex" || invocation.binary === "pdflatex" || invocation.binary === "lualatex")
			) {
				const outArg = invocation.argv.find((arg) => arg.startsWith("-output-directory="));
				const targetArg = invocation.argv[invocation.argv.length - 1];
				if (outArg !== undefined && targetArg !== undefined) {
					const outDir = resolve(invocation.cwd, outArg.slice("-output-directory=".length));
					const stem = basename(targetArg).replace(/\.(?:tex|ltx)$/i, "");
					mkdirSync(outDir, { recursive: true });
					writeFileSync(join(outDir, `${stem}.pdf`), "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
					const header = "This is pdfTeX, Version fake (synthetic)\n";
					let logText = header;
					const targetBytes = options.padLogBytes ?? 0;
					if (targetBytes > 0) {
						const line = "padding-log-line\n";
						logText += line.repeat(
							Math.ceil((targetBytes - Buffer.byteLength(header, "utf8")) / line.length) + 1,
						);
					}
					writeFileSync(join(outDir, `${stem}.log`), logText);
				}
				const data: ProcessRunResult = {
					code: 0,
					signal: null,
					stdout: "",
					stderr: "",
					truncated: false,
					durationMs: 1,
				};
				return { ok: true, outcome: "read_only", data };
			}
			const spawnEnv: NodeJS.ProcessEnv = {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: home,
				TMPDIR: tmp,
				LANG: "C.UTF-8",
				LC_ALL: "C.UTF-8",
				...invocation.env,
			};
			const result = spawnSync(invocation.binary, [...invocation.argv], {
				cwd: invocation.cwd,
				env: spawnEnv,
				encoding: "utf8",
				timeout: invocation.timeoutMs,
				maxBuffer: Math.max(invocation.maxOutputBytes * 3, 2_000_000),
				shell: false,
			});
			const stdout = result.stdout ?? "";
			const stderr = result.stderr ?? "";
			const data: ProcessRunResult = {
				code: result.status,
				signal: result.signal ?? null,
				stdout,
				stderr: stderr.length > 0 ? stderr : result.error !== undefined ? result.error.message : "",
				truncated: false,
				durationMs: 1,
			};
			return { ok: true, outcome: "read_only", data };
		},
	};
	return port;
}

interface Fixture {
	readonly root: string;
	readonly clock: { now(): string };
	write(relativePath: string, content: string | Buffer): void;
	read(relativePath: string): Buffer;
	readText(relativePath: string): string;
	inspect(payload?: Record<string, unknown>): Record<string, unknown>;
	prepare(
		payload: Record<string, unknown>,
		options?: {
			readonly texConfig?: { readonly enabled: boolean; readonly tools?: readonly string[] };
			readonly processPort?: HostProcessPort;
		},
	): ReturnType<typeof prepareManuscriptOperation>;
	applyPrepared(
		prepared: ReturnType<typeof prepareManuscriptOperation>,
		confirm?: {
			readonly previewDigest: string;
			readonly baseStateHash: string;
		},
	): Promise<
		| {
				readonly ok: true;
				readonly outcome: string;
				readonly data: Record<string, any>;
		  }
		| {
				readonly ok: false;
				readonly outcome: string;
				readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, any> };
		  }
	>;
	apply(
		payload: Record<string, unknown>,
		options?: {
			readonly texConfig?: { readonly enabled: boolean; readonly tools?: readonly string[] };
			readonly processPort?: HostProcessPort;
		},
	): Promise<
		| {
				readonly ok: true;
				readonly outcome: string;
				readonly data: Record<string, any>;
		  }
		| {
				readonly ok: false;
				readonly outcome: string;
				readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, any> };
		  }
	>;
}

function fixture(t: TestContext): Fixture {
	const root = mkdtempSync(join(tmpdir(), "physgo-stage3-tex-compile-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "project"), { recursive: true });
	mkdirSync(join(root, "state"), { recursive: true });
	writeFileSync(join(root, "state/state.json"), '{"schemaVersion":"pg-state-1"}\n');
	const clock = { now: () => "2026-12-29T00:00:00.000Z" };
	const write = (relativePath: string, content: string | Buffer): void => {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	const read = (relativePath: string): Buffer => readFileSync(join(root, relativePath));
	const readText = (relativePath: string): string => read(relativePath).toString("utf8");
	let callSeq = 0;
	const inspect = (payload: Record<string, unknown> = {}): Record<string, unknown> =>
		withReadRoots([root], () =>
			inspectManuscriptTargetData({
				projectRoot: root,
				clock,
				texConfig: { enabled: true, tools: [...ALLOWED_TOOLS] },
				texPortAvailable: true,
				...payload,
			}),
		) as Record<string, unknown>;
	const prepare: Fixture["prepare"] = (payload, options = {}) =>
		withReadRoots([root], () =>
			prepareManuscriptOperation({
				projectRoot: root,
				payload,
				clock,
				options: {
					texConfig: options.texConfig ?? { enabled: false },
					...(options.processPort !== undefined ? { processPort: options.processPort } : {}),
				},
			}),
		);
	const applyPrepared: Fixture["applyPrepared"] = async (prepared, confirm) => {
		callSeq += 1;
		const toolCallId = `synthetic-call-${callSeq}`;
		const binding = {
			projectRoot: root,
			sessionId: "synthetic-session",
			toolCallId,
			digest: "synthetic-digest",
			unchanged: () => true,
			assertActive() {},
		};
		const result = await withReadRoots([root], () =>
			withWriteAccess(binding, () =>
				prepared.apply(
					confirm ?? {
						previewDigest: prepared.preview.previewDigest,
						baseStateHash: prepared.preview.baseStateHash,
					},
					{ kind: "user", source: "command" },
				),
			),
		);
		return result as never;
	};
	const apply: Fixture["apply"] = async (payload, options = {}) => applyPrepared(prepare(payload, options));
	return { root, clock, write, read, readText, inspect, prepare, applyPrepared, apply };
}

const CTEX_DOCUMENT = [
	"\\documentclass{ctexart}",
	"\\title{合成编译标题}",
	"\\begin{document}",
	"\\maketitle",
	"\\section{引言}",
	"这是中文测试段落，包含公式 $E = mc^2$。",
	"\\end{document}",
	"",
].join("\n");

const OLD_PDF = Buffer.from("%PDF-1.4\nold synthetic deliverable bytes\n%%EOF\n", "latin1");

function manifestOf(
	fixture: Fixture,
	backupRef: string,
): {
	schemaVersion: string;
	backupId: string;
	action: string;
	files: { path: string; sha256: string; bytes: number }[];
} {
	return JSON.parse(fixture.readText(`${backupRef}/manifest.json`)) as never;
}

test("stage3 tex compile: Chinese ctexart xelatex succeeds, parses log/pdftotext, backs up old main.pdf and installs new PDF", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write("project/main.tex", CTEX_DOCUMENT);
	const port = makePort(h.root, { tools: ["xelatex", "pdftotext"] });
	const result = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex", "pdftotext"] }, processPort: port },
	);
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	const data = result.data;
	assert.equal(result.outcome, "committed");
	assert.equal(data.tool, "xelatex");
	assert.equal(data.engine, "xelatex");
	assert.equal(data.targetDir, "project");
	assert.equal(data.compileStatus, "completed");
	assert.equal(data.visualStatus, "BLOCKED");
	assert.equal(data.liveStatus, "BLOCKED");
	assert.equal(data.pdfProduced, true);
	assert.equal(data.delivered, true);
	assert.equal(data.deliverablePath, "project/main.pdf");
	assert.equal(data.readBackOk, true);
	assert.match(data.buildDir, /^project\/build\/r-[0-9a-f]{16}$/);
	assert.ok(data.logPath.startsWith(`${data.buildDir}/main.log`));
	assert.ok(existsSync(join(h.root, data.logPath)));
	assert.equal(data.log.exists, true);
	assert.equal(data.log.path, data.logPath);
	assert.equal(data.log.counts.undefinedCitations, 0);
	assert.equal(data.log.counts.undefinedReferences, 0);
	assert.equal(data.log.counts.missingCharacters, 0);
	assert.equal(data.log.counts.fatalErrors, 0);
	assert.equal(data.textCheck.tool, "pdftotext");
	assert.equal(data.textCheck.status, "ok");
	assert.equal(data.textCheck.ok, true);
	assert.ok(data.textCheck.pages >= 1);
	assert.equal(data.textCheck.hasTextLayer, true);
	assert.match(data.textCheck.excerpt, /合成编译标题/);
	assert.match(data.textCheck.excerpt, /中文测试段落/);
	assert.equal(data.previousDeliverable.exists, true);
	assert.equal(data.previousDeliverable.path, "project/main.pdf");
	assert.equal(data.previousDeliverable.sha256, `sha256:${sha256(OLD_PDF)}`);
	assert.equal(data.previousDeliverable.bytes, OLD_PDF.length);
	assert.match(data.backupRef, /^project\/backup\/pdf-/);
	const manifest = manifestOf(h, data.backupRef);
	assert.equal(manifest.schemaVersion, "pg-manuscript-backup-1");
	assert.equal(manifest.files.length, 1);
	assert.equal(manifest.files[0]?.path, "project/main.pdf");
	assert.equal(manifest.files[0]?.sha256, sha256(OLD_PDF));
	assert.equal(manifest.files[0]?.bytes, OLD_PDF.length);
	assert.deepEqual(h.read(`${data.backupRef}/files/project/main.pdf`), OLD_PDF);

	const newPdf = h.read("project/main.pdf");
	assert.equal(newPdf.subarray(0, 5).toString("latin1"), "%PDF-");
	assert.notDeepEqual(newPdf, OLD_PDF);
	assert.equal(data.deliverableSha256, `sha256:${sha256(newPdf)}`);
	assert.equal(data.pdfSha256, `sha256:${sha256(newPdf)}`);
	assert.equal(data.pdfBytes, newPdf.length);
	assert.equal(data.deliverableBytes, newPdf.length);

	const xelatexCalls = port.calls.filter((call) => call.binary === "xelatex");
	assert.ok(xelatexCalls.length >= 1 && xelatexCalls.length <= 3);
	for (const call of xelatexCalls) {
		assert.equal(call.cwd, join(h.root, "project"));
		assert.ok(call.argv.includes("-no-shell-escape"));
		assert.ok(!call.argv.some((arg) => /^--?shell[-_]escape/i.test(arg)));
		assert.ok(call.argv.some((arg) => arg.startsWith("-output-directory=build/r-")));
	}
	assert.ok(port.calls.some((call) => call.binary === "pdftotext"));
	assert.ok(data.steps.some((step: { tool: string }) => step.tool === "xelatex"));
	assert.ok(data.steps.some((step: { tool: string }) => step.tool === "pdftotext"));
});

test("stage3 tex compile: multi-file revtex4-2 two-column + input/includegraphics/ref.bib/long equation via pdflatex+bibtex", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		[
			"\\documentclass[aps,prl,twocolumn,reprint]{revtex4-2}",
			"\\usepackage{graphicx}",
			"\\usepackage{amsmath}",
			"\\usepackage{natbib}",
			"\\begin{document}",
			"\\title{Synthetic multi-file manuscript}",
			"\\author{A. Example}",
			"\\date{\\today}",
			"\\begin{abstract}",
			"Synthetic abstract.",
			"\\end{abstract}",
			"\\maketitle",
			"\\input{sections/intro}",
			"\\input{sections/methods}",
			"\\bibliographystyle{plainnat}",
			"\\bibliography{ref}",
			"\\end{document}",
			"",
		].join("\n"),
	);
	h.write(
		"project/sections/intro.tex",
		[
			"\\section{Introduction}\\label{sec:intro}",
			"This is a synthetic multi-file test citing \\citep{RefA} and referencing Eq.~\\eqref{eq:long}.",
			"\\begin{figure}[t]",
			"\\centering",
			"\\includegraphics[width=0.3\\linewidth]{figures/one.png}",
			"\\caption{Synthetic one pixel figure.}\\label{fig:one}",
			"\\end{figure}",
			"",
		].join("\n"),
	);
	h.write(
		"project/sections/methods.tex",
		[
			"\\section{Methods}\\label{sec:methods}",
			"Long equation:",
			"\\begin{equation}\\label{eq:long}",
			"\\begin{split}",
			"E &= \\sum_{i=1}^{N} \\left( a_i x_i^2 + b_i y_i^2 + c_i z_i^2 + d_i w_i^2 \\right. \\\\",
			"&\\quad \\left. + \\sum_{j=1}^{M} \\frac{p_{ij} q_{ij}}{r_{ij} + s_{ij}} + \\frac{1}{2}\\sum_{k=1}^{L} \\left( u_k^2 + v_k^2 + w_k^2 \\right) \\right)",
			"\\end{split}",
			"\\end{equation}",
			"",
		].join("\n"),
	);
	h.write("project/figures/one.png", ONE_PIXEL_PNG);
	h.write(
		"project/ref.bib",
		[
			"@article{RefA,",
			" author = {A. Example and B. Sample},",
			" title = {Synthetic reference},",
			" journal = {Synthetic Journal},",
			" volume = {1},",
			" pages = {1--2},",
			" year = {2026},",
			"}",
			"",
		].join("\n"),
	);
	const port = makePort(h.root, { tools: ["pdflatex", "bibtex", "pdftotext"] });
	const result = await h.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "bibtex", "pdftotext"] }, processPort: port },
	);
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	const data = result.data;
	assert.equal(data.compileStatus, "completed");
	assert.equal(data.pdfProduced, true);
	assert.equal(data.delivered, true);
	assert.equal(data.bibTool, "bibtex");
	assert.equal(data.bibExitCode, 0);
	assert.equal(data.engineRuns, 3);
	if (data.auxConverged === false) {
		assert.ok(data.warnings.some((warning: string) => /did not converge/i.test(warning)));
	}
	assert.match(data.buildDir, /^project\/build\/r-[0-9a-f]{16}$/);
	assert.ok(existsSync(join(h.root, data.buildDir, "main.aux")));
	assert.ok(existsSync(join(h.root, data.buildDir, "main.bbl")));
	assert.ok(existsSync(join(h.root, data.buildDir, "main.log")));
	assert.equal(data.log.counts.undefinedCitations, 0);
	assert.equal(data.log.counts.undefinedReferences, 0);
	assert.equal(data.log.counts.missingCharacters, 0);
	assert.equal(data.log.counts.fatalErrors, 0);
	assert.equal(data.textCheck.status, "ok");
	assert.ok(data.textCheck.pages >= 2, `pages=${data.textCheck.pages}`);
	assert.match(data.textCheck.excerpt, /Synthetic multi-file manuscript/);
	assert.match(data.textCheck.excerpt, /INTRODUCTION/);
	assert.match(data.textCheck.excerpt, /Long equation/);
	assert.equal(data.previousDeliverable.exists, false);
	assert.equal(data.backupRef, undefined);
	assert.equal(h.read("project/main.pdf").subarray(0, 5).toString("latin1"), "%PDF-");
	const engineCalls = port.calls.filter((call) => call.binary === "pdflatex");
	assert.equal(engineCalls.length, 3);
	assert.ok(engineCalls.every((call) => call.cwd === join(h.root, "project")));
	const bibCalls = port.calls.filter((call) => call.binary === "bibtex");
	assert.equal(bibCalls.length, 1);
	const bibBuildDir = join(h.root, data.buildDir);
	assert.equal(bibCalls[0]?.cwd, bibBuildDir);
	assert.deepEqual(bibCalls[0]?.argv, ["main"]);
	assert.match(bibCalls[0]?.env.BIBINPUTS ?? "", /^(.+):(.+)$/);
	assert.ok(bibCalls[0]?.env.BIBINPUTS?.includes(join(h.root, "project")));
});

test("stage3 tex compile: syntax error and missing figure fail closed, keep old PDF bytes and report failure log", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	const oldSha = sha256(h.read("project/main.pdf"));
	h.write(
		"project/main.tex",
		"\\documentclass{article}\n\\begin{document}\n\\undefinedcontrolsequence\n\\end{document}\n",
	);
	const port = makePort(h.root, { tools: ["pdflatex", "pdftotext"] });
	const syntax = await h.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] }, processPort: port },
	);
	assert.equal(syntax.ok, false, JSON.stringify(syntax));
	if (!syntax.ok) {
		assert.equal(syntax.error.details?.compileStatus, "failed");
		assert.equal(syntax.error.details?.pdfProduced, false);
		assert.equal(syntax.error.details?.visualStatus, "BLOCKED");
		assert.equal(syntax.error.details?.reason, "process_failed");
		assert.equal(syntax.error.details?.previousDeliverable.sha256, `sha256:${oldSha}`);
		assert.equal(syntax.error.details?.previousDeliverable.bytes, OLD_PDF.length);
		assert.equal(syntax.error.details?.delivered, false);
		const logPath = syntax.error.details?.logPath as string;
		assert.ok(existsSync(join(h.root, logPath)));
		assert.ok(
			Number(syntax.error.details?.log.counts.fatalErrors) >= 1 ||
				Number(syntax.error.details?.log.counts.warnings) >= 1,
		);
		assert.ok(
			String(syntax.error.details?.stdout ?? "").length > 0 || String(syntax.error.details?.stderr ?? "").length > 0,
		);
	}
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	// Missing graphic fails too; old deliverable bytes remain untouched.
	h.write(
		"project/main.tex",
		[
			"\\documentclass{article}",
			"\\usepackage{graphicx}",
			"\\begin{document}",
			"\\includegraphics{figures/does-not-exist.png}",
			"\\end{document}",
			"",
		].join("\n"),
	);
	const missing = await h.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] }, processPort: port },
	);
	assert.equal(missing.ok, false, JSON.stringify(missing));
	if (!missing.ok) {
		assert.equal(missing.error.details?.compileStatus, "failed");
		assert.equal(missing.error.details?.pdfProduced, false);
		assert.equal(missing.error.details?.previousDeliverable.sha256, `sha256:${oldSha}`);
		const logPath = missing.error.details?.logPath as string;
		assert.ok(existsSync(join(h.root, logPath)));
		assert.ok(Number(missing.error.details?.log.counts.fatalErrors) >= 1);
	}
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);
	assert.equal(
		existsSync(join(h.root, "project/backup")) && readdirSync(join(h.root, "project/backup")).length > 0,
		false,
	);
});

test("stage3 tex compile: inspect reports mainPdf bytes/sha/staleCandidate, backup is readable and explicit PDF restore works", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write("project/main.tex", CTEX_DOCUMENT);
	// Make old main.pdf older than main.tex.
	const past = new Date(Date.now() - 60_000);
	utimesSync(join(h.root, "project/main.pdf"), past, past);

	const before = h.inspect();
	const layoutBefore = before.layout as { mainPdf: Record<string, unknown> };
	assert.equal(layoutBefore.mainPdf.exists, true);
	assert.equal(layoutBefore.mainPdf.bytes, OLD_PDF.length);
	assert.equal(layoutBefore.mainPdf.sha256, `sha256:${sha256(OLD_PDF)}`);
	assert.equal(layoutBefore.mainPdf.staleCandidate, true);
	assert.equal(layoutBefore.mainPdf.staleReason, "source_newer_than_pdf");
	assert.ok(typeof layoutBefore.mainPdf.ageVsSourceMs === "number" && layoutBefore.mainPdf.ageVsSourceMs < 0);

	const port = makePort(h.root, { tools: ["xelatex"] });
	const compiled = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: port },
	);
	assert.equal(compiled.ok, true, JSON.stringify(compiled));
	if (!compiled.ok) return;
	const data = compiled.data;
	assert.equal(data.delivered, true);
	assert.equal(data.textCheck.status, "skipped");
	assert.equal(data.textCheck.reason, "tool_not_enabled");
	const newPdf = h.read("project/main.pdf");
	const newSha = `sha256:${sha256(newPdf)}`;
	assert.equal(data.deliverableSha256, newSha);

	const after = h.inspect();
	const layoutAfter = after.layout as { mainPdf: Record<string, unknown> };
	assert.equal(layoutAfter.mainPdf.exists, true);
	assert.equal(layoutAfter.mainPdf.bytes, newPdf.length);
	assert.equal(layoutAfter.mainPdf.sha256, newSha);
	assert.equal(layoutAfter.mainPdf.staleCandidate, false);
	assert.equal(layoutAfter.mainPdf.magicValid, true);
	assert.ok(typeof layoutAfter.mainPdf.ageVsSourceMs === "number" && layoutAfter.mainPdf.ageVsSourceMs >= 0);

	const manifest = manifestOf(h, data.backupRef);
	assert.equal(manifest.files[0]?.sha256, sha256(OLD_PDF));
	assert.deepEqual(h.read(`${data.backupRef}/files/project/main.pdf`), OLD_PDF);

	const restored = await h.apply({ action: "restore", backupId: data.backupId, path: "project/main.pdf" });
	assert.equal(restored.ok, true, JSON.stringify(restored));
	if (restored.ok) {
		assert.equal(restored.outcome, "committed");
		assert.equal(restored.data.changed, true);
		assert.deepEqual(restored.data.restored, ["project/main.pdf"]);
		assert.equal(restored.data.restoredFiles[0]?.sha256, sha256(OLD_PDF));
		assert.ok(restored.data.preRestoreBackupRef?.startsWith("project/backup/pdf-"));
	}
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);

	// Explicit files backup of a PDF and restore of that backup also work.
	const explicitBackup = await h.apply({ action: "backup", files: ["project/main.pdf"], notes: "explicit pdf" });
	assert.equal(explicitBackup.ok, true, JSON.stringify(explicitBackup));
	if (!explicitBackup.ok) return;
	assert.equal(explicitBackup.data.files[0]?.path, "project/main.pdf");
	assert.equal(explicitBackup.data.files[0]?.sha256, sha256(OLD_PDF));
	assert.deepEqual(h.read(`${explicitBackup.data.backupRef}/files/project/main.pdf`), OLD_PDF);
	h.write("project/main.pdf", Buffer.from("%PDF-1.4\nchanged before explicit restore\n"));
	const restoreExplicit = await h.apply({
		action: "restore",
		backupId: explicitBackup.data.backupId,
		path: "project/main.pdf",
	});
	assert.equal(restoreExplicit.ok, true, JSON.stringify(restoreExplicit));
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);
});

test("stage3 tex compile: disabled/no-port/tool-failure/no-PDF/bad-magic fail closed with zero deliverable writes and blocked visual status", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write("project/main.tex", CTEX_DOCUMENT);
	const oldSha = sha256(h.read("project/main.pdf"));

	await assert.rejects(
		() => h.apply({ action: "compile", tool: "xelatex" }, { texConfig: { enabled: false } }),
		(error: { code?: string }) => error.code === "DISABLED",
	);
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	await assert.rejects(
		() => h.apply({ action: "compile", tool: "xelatex" }, { texConfig: { enabled: true } }),
		(error: { code?: string }) => error.code === "DISABLED",
	);
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	await assert.rejects(
		() =>
			h.apply(
				{ action: "compile", tool: "xelatex", visual: true },
				{ texConfig: { enabled: true }, processPort: makePort(h.root) },
			),
		(error: { code?: string; details?: { visualStatus?: string } }) =>
			error.code === "DISABLED" && error.details?.visualStatus === "BLOCKED",
	);
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	const failedPort = makePort(h.root, { mode: "fail-binary", failBinary: "xelatex", tools: ["xelatex"] });
	const failed = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: failedPort },
	);
	assert.equal(failed.ok, false, JSON.stringify(failed));
	if (!failed.ok) {
		assert.equal(failed.error.details?.compileStatus, "failed");
		assert.equal(failed.error.details?.pdfProduced, false);
		assert.equal(failed.error.details?.visualStatus, "BLOCKED");
		assert.equal(failed.error.details?.reason, "process_failed");
		assert.equal(failed.error.details?.previousDeliverable.sha256, `sha256:${oldSha}`);
		assert.ok(typeof failed.error.details?.logPath === "string");
		assert.equal(failed.error.details?.delivered, false);
	}
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	const noPdfPort = makePort(h.root, { mode: "noop", tools: ["xelatex"] });
	const noPdf = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: noPdfPort },
	);
	assert.equal(noPdf.ok, false, JSON.stringify(noPdf));
	if (!noPdf.ok) {
		assert.equal(noPdf.error.details?.reason, "no_pdf");
		assert.equal(noPdf.error.details?.compileStatus, "failed");
		assert.equal(noPdf.error.details?.pdfProduced, false);
		assert.equal(noPdf.error.details?.visualStatus, "BLOCKED");
		assert.equal(noPdf.error.details?.previousDeliverable.sha256, `sha256:${oldSha}`);
	}
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);

	const badMagicPort = makePort(h.root, { mode: "fake-invalid-pdf", tools: ["xelatex"] });
	const badMagic = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: badMagicPort },
	);
	assert.equal(badMagic.ok, false, JSON.stringify(badMagic));
	if (!badMagic.ok) {
		assert.equal(badMagic.error.details?.reason, "invalid_pdf_magic");
		assert.equal(badMagic.error.details?.compileStatus, "failed");
		assert.equal(badMagic.error.details?.pdfProduced, false);
		assert.equal(badMagic.error.details?.visualStatus, "BLOCKED");
		assert.equal(badMagic.error.details?.previousDeliverable.sha256, `sha256:${oldSha}`);
		assert.equal(badMagic.error.details?.delivered, false);
	}
	assert.equal(sha256(h.read("project/main.pdf")), oldSha);
	assert.equal(
		existsSync(join(h.root, "project/backup")) && readdirSync(join(h.root, "project/backup")).length > 0,
		false,
	);
});

test("stage3 tex compile: review reads project/build log and expands multi-file \\input targets", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		["\\documentclass{article}", "\\begin{document}", "\\input{sections/intro}", "\\end{document}", ""].join("\n"),
	);
	h.write(
		"project/sections/intro.tex",
		["\\section{Introduction}\\label{sec:intro}", "Cite \\cite{RefA} and Eq.~\\eqref{eq:missing}.", ""].join("\n"),
	);
	h.write("project/ref.bib", "@article{RefA, author={A. Example}, title={Synthetic}, journal={J}, year={2026}}\n");
	h.write(
		"project/build/r-test/main.log",
		[
			"LaTeX Warning: Citation `GhostKey' on page 1 undefined on input line 3.",
			"LaTeX Warning: Reference `ghostRef' on page 1 undefined on input line 4.",
			"Missing character: There is no 中 (U+4E2D) in font FandolSong-Regular!",
			"Overfull \\hbox (12.0pt too wide) in paragraph at lines 5--6",
			"Underfull \\hbox (badness 10000) in paragraph at lines 7--8",
			"! Undefined control sequence.",
			"",
		].join("\n"),
	);
	const result = await h.apply({ action: "review" });
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	assert.equal(result.outcome, "committed");
	const report = result.data.report as {
		ok: boolean;
		targetFiles: string[];
		buildLogs: {
			path: string;
			summary: {
				counts: {
					undefinedCitations: number;
					undefinedReferences: number;
					missingCharacters: number;
					fatalErrors: number;
					overfull: number;
					underfull: number;
				};
			};
		}[];
		findings: { code: string; locator: string; area?: string }[];
	};
	assert.equal(report.ok, false);
	assert.ok(report.targetFiles.includes("project/main.tex"));
	assert.ok(report.targetFiles.includes("project/sections/intro.tex"));
	assert.equal(report.buildLogs.length, 1);
	assert.equal(report.buildLogs[0]?.path, "project/build/r-test/main.log");
	const counts = report.buildLogs[0]?.summary.counts;
	assert.equal(counts?.undefinedCitations, 1);
	assert.equal(counts?.undefinedReferences, 1);
	assert.equal(counts?.missingCharacters, 1);
	assert.equal(counts?.fatalErrors, 1);
	assert.equal(counts?.overfull, 1);
	assert.equal(counts?.underfull, 1);
	const codes = report.findings.map((finding) => finding.code);
	assert.ok(codes.includes("LOG_UNDEFINED_CITATION"));
	assert.ok(codes.includes("LOG_UNDEFINED_REFERENCE"));
	assert.ok(codes.includes("LOG_ERROR"));
	assert.ok(
		report.findings.some(
			(finding) => finding.locator.startsWith("project/sections/intro.tex") && finding.code === "TEX_LABEL_MISSING",
		),
		JSON.stringify(report.findings),
	);
	assert.match(h.readText(result.data.reportPath as string), /## Build logs/);
});

test("stage3 tex compile: latexmk parses safe .latexmkrc whitelist without -r and explicit engine override", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		"\\documentclass{article}\n\\begin{document}\nHello latexmk $E=mc^2$.\n\\end{document}\n",
	);
	h.write("project/.latexmkrc", "$pdf_mode = 1;\n");
	const port = makePort(h.root, { tools: ["latexmk"] });
	const rcResult = await h.apply(
		{ action: "compile", tool: "latexmk" },
		{ texConfig: { enabled: true, tools: ["latexmk"] }, processPort: port },
	);
	assert.equal(rcResult.ok, true, JSON.stringify(rcResult));
	if (!rcResult.ok) return;
	assert.equal(rcResult.data.engine, "pdflatex");
	assert.equal(rcResult.data.latexmkrc, ".latexmkrc");
	assert.equal(rcResult.data.latexmkrcPolicy, "safe_whitelist_engine");
	assert.equal(rcResult.data.latexmkrcInfo.policy, "safe");
	assert.equal(rcResult.data.latexmkrcInfo.engine, "pdflatex");
	assert.ok(rcResult.data.warnings.some((warning: string) => /safe whitelist|never executed/i.test(warning)));
	assert.equal(rcResult.data.pdfProduced, true);
	assert.equal(rcResult.data.compileStatus, "completed");
	const latexmkCalls = port.calls.filter((call) => call.binary === "latexmk");
	assert.ok(latexmkCalls.length >= 1);
	assert.ok(latexmkCalls[0]?.argv.includes("-norc"));
	assert.deepEqual(latexmkCalls[0]?.argv.slice(0, 4), [
		"-norc",
		"-interaction=nonstopmode",
		"-halt-on-error",
		"-no-shell-escape",
	]);
	assert.ok(!latexmkCalls[0]?.argv.includes("-r"));
	assert.ok(!latexmkCalls[0]?.argv.includes(".latexmkrc"));
	assert.ok(latexmkCalls[0]?.argv.includes("-pdflatex"));
	assert.ok(!latexmkCalls[0]?.argv.some((arg) => arg === "-xelatex" || arg === "-lualatex"));
	assert.equal(latexmkCalls[0]?.cwd, join(h.root, "project"));

	const override = await h.apply(
		{ action: "compile", tool: "latexmk", engine: "xelatex" },
		{ texConfig: { enabled: true, tools: ["latexmk"] }, processPort: port },
	);
	assert.equal(override.ok, true, JSON.stringify(override));
	if (override.ok) {
		assert.equal(override.data.engine, "xelatex");
		assert.equal(override.data.latexmkrcPolicy, "ignored_explicit_engine");
		const overrideCall = port.calls.filter((call) => call.binary === "latexmk").at(-1);
		assert.ok(overrideCall?.argv.includes("-xelatex"));
		assert.ok(!overrideCall?.argv.includes("-r"));
	}

	h.write("project/.latexmkrc", "$pdf_mode = 4;\n");
	const xelatexRc = await h.apply(
		{ action: "compile", tool: "latexmk" },
		{ texConfig: { enabled: true, tools: ["latexmk"] }, processPort: port },
	);
	assert.equal(xelatexRc.ok, true, JSON.stringify(xelatexRc));
	if (xelatexRc.ok) {
		assert.equal(xelatexRc.data.engine, "xelatex");
		assert.equal(xelatexRc.data.latexmkrcPolicy, "safe_whitelist_engine");
		const lastCall = port.calls.filter((call) => call.binary === "latexmk").at(-1);
		assert.ok(lastCall?.argv.includes("-xelatex"));
		assert.ok(!lastCall?.argv.includes("-r"));
	}
});

test("stage3 tex compile: optional pdftotext failure never fails real compilation and never claims visual pass", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		"\\documentclass{article}\n\\begin{document}\nHello text check $E=mc^2$.\n\\end{document}\n",
	);
	const port = makePort(h.root, { mode: "fail-binary", failBinary: "pdftotext", tools: ["pdflatex", "pdftotext"] });
	const result = await h.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] }, processPort: port },
	);
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	assert.equal(result.data.compileStatus, "completed");
	assert.equal(result.data.pdfProduced, true);
	assert.equal(result.data.visualStatus, "BLOCKED");
	assert.equal(result.data.textCheck.status, "failed");
	assert.equal(result.data.textCheck.ok, false);
	assert.equal(result.data.textCheck.reason, "pdftotext_nonzero_exit");
	assert.equal(result.data.pageCount, null);
	assert.equal(h.read("project/main.pdf").subarray(0, 5).toString("latin1"), "%PDF-");
});

test("stage3 tex compile: dangerous .latexmkrc directives are rejected fail-closed before any process execution", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write("project/main.tex", "\\documentclass{article}\n\\begin{document}\nSafe $E=mc^2$.\n\\end{document}\n");
	const port = makePort(h.root, { tools: ["latexmk"] });
	const variants = [
		'system("touch pwned");\n',
		"my $out = `touch pwned`;\n",
		"$pdflatex = 'pdflatex -shell-escape %O %S';\n",
		"open(my $fh, '>', 'project/main.pdf'); print $fh 'x'; close $fh;\n",
		'$engine = "xelatex"; system("touch pwned");\n',
		"$pdf_mode = 2;\n",
	];
	for (const rc of variants) {
		h.write("project/.latexmkrc", rc);
		await assert.rejects(
			() =>
				h.apply(
					{ action: "compile", tool: "latexmk" },
					{ texConfig: { enabled: true, tools: ["latexmk"] }, processPort: port },
				),
			(error: { code?: string; details?: Record<string, unknown> }) =>
				error.code === "INVALID_INPUT" && error.details?.reason === "latexmkrc_not_allowed",
		);
		assert.equal(port.calls.length, 0, rc);
		assert.equal(existsSync(join(h.root, "pwned")), false, rc);
		assert.equal(existsSync(join(h.root, "project/pwned")), false, rc);
		assert.deepEqual(h.read("project/main.pdf"), OLD_PDF, rc);
	}
	const directPort = makePort(h.root, { tools: ["xelatex"] });
	h.write("project/.latexmkrc", 'system("touch pwned");\n');
	await assert.rejects(
		() =>
			h.apply(
				{ action: "compile", tool: "xelatex" },
				{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: directPort },
			),
		(error: { code?: string }) => error.code === "INVALID_INPUT",
	);
	assert.equal(directPort.calls.length, 0);
	assert.equal(existsSync(join(h.root, "pwned")), false);
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);
});

test("stage3 tex compile: preview base state tracks include/graphics/bib/rc and stale apply returns CONFLICT zero execution", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		[
			"\\documentclass{article}",
			"\\usepackage{graphicx}",
			"\\begin{document}",
			"\\input{sections/a}",
			"\\includegraphics{figures/p.png}",
			"Cite \\cite{RefA}.",
			"\\bibliographystyle{plainnat}",
			"\\bibliography{ref}",
			"\\end{document}",
			"",
		].join("\n"),
	);
	const includeOriginal = "\\section{A} Synthetic.\n";
	const figureOriginal = ONE_PIXEL_PNG;
	const bibOriginal = "@article{RefA, author={A}, title={T}, journal={J}, year={2026}}\n";
	const rcOriginal = "$pdf_mode = 1;\n";
	h.write("project/sections/a.tex", includeOriginal);
	h.write("project/figures/p.png", figureOriginal);
	h.write("project/ref.bib", bibOriginal);
	h.write("project/.latexmkrc", rcOriginal);
	const port = makePort(h.root, { tools: ["pdflatex", "bibtex", "pdftotext"] });
	const options = {
		texConfig: { enabled: true, tools: ["pdflatex", "bibtex", "pdftotext"] },
		processPort: port,
	};
	const cases: { readonly path: string; readonly changed: string | Buffer }[] = [
		{ path: "project/sections/a.tex", changed: "\\section{A} Changed after preview.\n" },
		{ path: "project/figures/p.png", changed: Buffer.concat([ONE_PIXEL_PNG, Buffer.from([0])]) },
		{ path: "project/ref.bib", changed: `${bibOriginal}% changed after preview\n` },
		{ path: "project/.latexmkrc", changed: "$pdf_mode = 4;\n" },
	];
	for (const item of cases) {
		const prepared = h.prepare({ action: "compile", tool: "pdflatex" }, options);
		const binding = {
			previewDigest: prepared.preview.previewDigest,
			baseStateHash: prepared.preview.baseStateHash,
		};
		h.write(item.path, item.changed);
		const result = await h.applyPrepared(prepared, binding);
		assert.equal(result.ok, false, item.path);
		if (!result.ok) {
			assert.equal(result.error.code, "CONFLICT", `${item.path}: ${JSON.stringify(result)}`);
		}
		assert.equal(port.calls.length, 0, item.path);
		assert.equal(existsSync(join(h.root, "project/build")), false, item.path);
		h.write(
			item.path,
			item.path.endsWith(".png")
				? figureOriginal
				: item.path.endsWith(".tex")
					? includeOriginal
					: item.path.endsWith(".bib")
						? bibOriginal
						: rcOriginal,
		);
	}
	const prepared = h.prepare({ action: "compile", tool: "pdflatex" }, options);
	h.write("project/.latexmkrc", 'system("touch pwned");\n');
	const rejected = await h.applyPrepared(prepared, {
		previewDigest: prepared.preview.previewDigest,
		baseStateHash: prepared.preview.baseStateHash,
	});
	assert.equal(rejected.ok, false, JSON.stringify(rejected));
	if (!rejected.ok) {
		assert.equal(rejected.error.code, "INVALID_INPUT");
		assert.equal(rejected.error.details?.reason, "latexmkrc_not_allowed");
	}
	assert.equal(port.calls.length, 0);
	assert.equal(existsSync(join(h.root, "pwned")), false);
});

test("stage3 tex compile: phase docs compile/review write only phase work build/review outputs", async (t) => {
	const h = fixture(t);
	const docsRoot = "phases/01-energy/docs";
	h.write("project/main.pdf", OLD_PDF);
	h.write(
		`${docsRoot}/projection.tex`,
		["\\documentclass{article}", "\\begin{document}", "\\input{sections/intro}", "\\end{document}", ""].join("\n"),
	);
	h.write(`${docsRoot}/sections/intro.tex`, "\\section{Intro} Synthetic phase report.\n");
	const port = makePort(h.root, { tools: ["pdflatex", "pdftotext"] });
	const options = {
		texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] },
		processPort: port,
	};
	const compiled = await h.apply(
		{ action: "compile", tool: "pdflatex", phaseId: "01", target: `${docsRoot}/projection.tex` },
		options,
	);
	assert.equal(compiled.ok, true, JSON.stringify(compiled));
	if (!compiled.ok) return;
	const data = compiled.data;
	assert.equal(data.compileStatus, "completed");
	assert.equal(data.targetPath, `${docsRoot}/projection.tex`);
	assert.equal(data.targetDir, docsRoot);
	assert.match(data.buildDir, /^phases\/01-energy\/work\/build\/r-[0-9a-f]{16}$/);
	assert.equal(data.delivered, false);
	assert.ok(data.dependencies.includes(`${docsRoot}/sections/intro.tex`));
	assert.equal(existsSync(join(h.root, `${docsRoot}/build`)), false);
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);

	const review = await h.apply({ action: "review", phaseId: "01", path: `${docsRoot}/projection.tex` });
	assert.equal(review.ok, true, JSON.stringify(review));
	if (!review.ok) return;
	assert.equal(review.data.reportPath, "project/review-projection.md");
	assert.equal(existsSync(join(h.root, "project/review-projection.md")), true);
	assert.equal(existsSync(join(h.root, `${docsRoot}/review-projection.md`)), false);
	const report = review.data.report as {
		targetFiles: string[];
		buildLogs: { path: string }[];
	};
	assert.ok(report.targetFiles.includes(`${docsRoot}/projection.tex`));
	assert.ok(report.targetFiles.includes(`${docsRoot}/sections/intro.tex`));
	assert.ok(
		report.buildLogs.some((log) => log.path === data.logPath),
		JSON.stringify(report.buildLogs),
	);

	const mismatchPort = makePort(h.root, { tools: ["pdflatex"] });
	await assert.rejects(
		() =>
			h.apply(
				{ action: "compile", tool: "pdflatex", phaseId: "02", target: `${docsRoot}/projection.tex` },
				{ texConfig: { enabled: true, tools: ["pdflatex"] }, processPort: mismatchPort },
			),
		(error: { code?: string }) => error.code === "PATH_DENIED" || error.code === "NOT_FOUND",
	);
	assert.equal(mismatchPort.calls.length, 0);
	await assert.rejects(
		() =>
			h.apply({
				action: "review",
				phaseId: "01",
				path: `${docsRoot}/projection.tex`,
				outputPath: `${docsRoot}/out.md`,
			}),
		(error: { code?: string }) => error.code === "PATH_DENIED",
	);
	assert.equal(existsSync(join(h.root, `${docsRoot}/out.md`)), false);
});

test("stage3 tex compile: ordinary workspace-root compile/review targets are allowed read-only", async (t) => {
	const h = fixture(t);
	h.write("reports/notes.tex", "\\documentclass{article}\n\\begin{document}\nOrdinary report.\n\\end{document}\n");
	const port = makePort(h.root, { tools: ["pdflatex", "pdftotext"] });
	const compiled = await h.apply(
		{ action: "compile", tool: "pdflatex", target: "reports/notes.tex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] }, processPort: port },
	);
	assert.equal(compiled.ok, true, JSON.stringify(compiled));
	if (!compiled.ok) return;
	assert.equal(compiled.data.compileStatus, "completed");
	assert.equal(compiled.data.targetPath, "reports/notes.tex");
	assert.equal(compiled.data.targetDir, "reports");
	assert.match(compiled.data.buildDir, /^reports\/build\/r-[0-9a-f]{16}$/);
	assert.equal(compiled.data.delivered, false);
	assert.equal(existsSync(join(h.root, "reports/build")), true);

	const review = await h.apply({ action: "review", path: "reports/notes.tex" });
	assert.equal(review.ok, true, JSON.stringify(review));
	if (review.ok) {
		assert.equal(review.data.reportPath, "project/review-notes.md");
		assert.equal(existsSync(join(h.root, "project/review-notes.md")), true);
	}
	await assert.rejects(
		() => h.apply({ action: "review", path: "state/evil.tex" }),
		(error: { code?: string }) => error.code === "PATH_DENIED",
	);
});

test("stage3 tex compile: review scans phase work build logs and bounds >2MB logs with warning", async (t) => {
	const h = fixture(t);
	const phaseTarget = "phases/01-energy/work/report.tex";
	h.write(phaseTarget, "\\documentclass{article}\n\\begin{document}\nPhase report.\n\\end{document}\n");
	const phaseLog = "phases/01-energy/work/build/r-manual/report.log";
	h.write(phaseLog, "LaTeX Warning: Synthetic phase log warning.\n");
	const reviewed = await h.apply({ action: "review", phaseId: "01", path: phaseTarget });
	assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
	if (!reviewed.ok) return;
	assert.equal(reviewed.data.reportPath, "project/review-report.md");
	assert.equal(existsSync(join(h.root, "project/review-report.md")), true);
	const report = reviewed.data.report as {
		buildLogs: { path: string; summary: { counts: { warnings: number } } }[];
		findings: { code: string; locator: string }[];
	};
	assert.ok(
		report.buildLogs.some((log) => log.path === phaseLog),
		JSON.stringify(report.buildLogs),
	);
	assert.ok(report.findings.some((finding) => finding.code === "LOG_WARNING" && finding.locator.startsWith(phaseLog)));

	h.write("project/main.tex", "\\documentclass{article}\n\\begin{document}\nBig log.\n\\end{document}\n");
	const bigLog = "project/build/r-big/main.log";
	const bigContent = `LaTeX Warning: Synthetic big log warning.\n${"padding log line\n".repeat(130_000)}`;
	assert.ok(Buffer.byteLength(bigContent, "utf8") > 2 * 1024 * 1024);
	h.write(bigLog, bigContent);
	const big = await h.apply({ action: "review" });
	assert.equal(big.ok, true, JSON.stringify(big));
	if (!big.ok) return;
	const bigReport = big.data.report as {
		buildLogs: { path: string; bytes: number; truncated?: boolean; summary: { counts: { warnings: number } } }[];
		warnings: string[];
		findings: { code: string; locator: string }[];
	};
	const entry = bigReport.buildLogs.find((log) => log.path === bigLog);
	assert.ok(entry, JSON.stringify(bigReport.buildLogs));
	if (entry !== undefined) {
		assert.ok(entry.bytes > 2 * 1024 * 1024);
		assert.equal(entry.truncated, true);
		assert.ok(Number(entry.summary.counts.warnings) >= 1);
	}
	assert.ok(bigReport.warnings.some((warning) => /truncated/i.test(warning)));
	assert.ok(
		bigReport.findings.some((finding) => finding.code === "LOG_WARNING" && finding.locator.startsWith(bigLog)),
	);
});

test("stage3 tex compile: bib failures, missing keys and unresolved citations fail closed without installing PDF", async (t) => {
	const bibliographyDoc = [
		"\\documentclass{article}",
		"\\usepackage{natbib}",
		"\\begin{document}",
		"Cite \\cite{GhostKey}.",
		"\\bibliographystyle{plainnat}",
		"\\bibliography{ref}",
		"\\end{document}",
		"",
	].join("\n");
	const refBib = "@article{RefA, author={A. Example}, title={T}, journal={J}, year={2026}}\n";

	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write("project/main.tex", bibliographyDoc);
	h.write("project/ref.bib", refBib);
	const port = makePort(h.root, { tools: ["pdflatex", "bibtex", "pdftotext"] });
	const missing = await h.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "bibtex", "pdftotext"] }, processPort: port },
	);
	assert.equal(missing.ok, false, JSON.stringify(missing));
	if (!missing.ok) {
		assert.equal(missing.error.details?.compileStatus, "failed");
		assert.equal(missing.error.details?.delivered, false);
		assert.equal(missing.error.details?.reason, "bib_missing_key");
		assert.equal(missing.error.details?.bibTool, "bibtex");
		assert.equal(missing.error.details?.previousDeliverable.sha256, `sha256:${sha256(OLD_PDF)}`);
	}
	assert.deepEqual(h.read("project/main.pdf"), OLD_PDF);
	assert.equal(existsSync(join(h.root, "project/backup")), false);

	const failH = fixture(t);
	failH.write("project/main.pdf", OLD_PDF);
	failH.write("project/main.tex", bibliographyDoc);
	failH.write("project/ref.bib", refBib);
	const failPort = makePort(failH.root, {
		mode: "fail-binary",
		failBinary: "bibtex",
		tools: ["pdflatex", "bibtex", "pdftotext"],
	});
	const bibFail = await failH.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "bibtex", "pdftotext"] }, processPort: failPort },
	);
	assert.equal(bibFail.ok, false, JSON.stringify(bibFail));
	if (!bibFail.ok) {
		assert.equal(bibFail.error.details?.reason, "bibtex_failed");
		assert.equal(bibFail.error.details?.compileStatus, "failed");
		assert.equal(bibFail.error.details?.bibExitCode, 1);
		assert.equal(bibFail.error.details?.delivered, false);
	}
	assert.deepEqual(failH.read("project/main.pdf"), OLD_PDF);

	const citeH = fixture(t);
	citeH.write("project/main.pdf", OLD_PDF);
	citeH.write(
		"project/main.tex",
		"\\documentclass{article}\n\\begin{document}\nCite \\cite{NoBib}.\n\\end{document}\n",
	);
	const citePort = makePort(citeH.root, { tools: ["pdflatex", "pdftotext"] });
	const unresolved = await citeH.apply(
		{ action: "compile", tool: "pdflatex" },
		{ texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] }, processPort: citePort },
	);
	assert.equal(unresolved.ok, false, JSON.stringify(unresolved));
	if (!unresolved.ok) {
		assert.equal(unresolved.error.details?.reason, "unresolved_references");
		assert.equal(unresolved.error.details?.compileStatus, "failed");
		assert.equal(unresolved.error.details?.delivered, false);
		assert.ok(Number(unresolved.error.details?.log.counts.undefinedCitations) >= 1);
	}
	assert.deepEqual(citeH.read("project/main.pdf"), OLD_PDF);
});

test("stage3 tex compile: >4MB compile log is read as bounded prefix with exists/bytes/truncated", async (t) => {
	const h = fixture(t);
	h.write("project/main.tex", "\\documentclass{article}\n\\begin{document}\nBig log.\n\\end{document}\n");
	const port = makePort(h.root, {
		mode: "fake-valid-pdf",
		padLogBytes: 4 * 1024 * 1024 + 4096,
		tools: ["xelatex"],
	});
	const result = await h.apply(
		{ action: "compile", tool: "xelatex" },
		{ texConfig: { enabled: true, tools: ["xelatex"] }, processPort: port },
	);
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	const log = result.data.log as {
		exists: boolean;
		bytes: number;
		readBytes: number;
		truncated: boolean;
		sha256: string | null;
	};
	assert.equal(log.exists, true);
	assert.ok(log.bytes > 4 * 1024 * 1024, `bytes=${log.bytes}`);
	assert.equal(log.truncated, true);
	assert.equal(log.readBytes, 4 * 1024 * 1024);
	assert.ok(typeof log.sha256 === "string" && log.sha256.startsWith("sha256:"));
	assert.equal(result.data.compileStatus, "completed");
});

test("stage3 tex compile: page count preserves blank pages and maxPages failure keeps the old PDF", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	h.write(
		"project/main.tex",
		[
			"\\documentclass{article}",
			"\\pagestyle{empty}",
			"\\begin{document}",
			"\\thispagestyle{empty}\\mbox{}",
			"\\newpage",
			"\\thispagestyle{empty}\\mbox{}",
			"\\end{document}",
			"",
		].join("\n"),
	);
	const port = makePort(h.root, { tools: ["pdflatex", "pdftotext"] });
	const options = {
		texConfig: { enabled: true, tools: ["pdflatex", "pdftotext"] },
		processPort: port,
	};
	const blank = await h.apply({ action: "compile", tool: "pdflatex" }, options);
	assert.equal(blank.ok, true, JSON.stringify(blank));
	if (!blank.ok) return;
	assert.equal(blank.data.compileStatus, "completed");
	assert.equal(blank.data.textCheck.ok, true);
	assert.equal(blank.data.textCheck.pages, 2);
	assert.equal(blank.data.pageCount, 2);
	assert.equal(blank.data.textCheck.hasTextLayer, false);
	const delivered = h.read("project/main.pdf");
	assert.notDeepEqual(delivered, OLD_PDF);
	const backupsBefore = existsSync(join(h.root, "project/backup"))
		? readdirSync(join(h.root, "project/backup")).length
		: 0;

	const maxFail = await h.apply({ action: "compile", tool: "pdflatex", maxPages: 1 }, options);
	assert.equal(maxFail.ok, false, JSON.stringify(maxFail));
	if (!maxFail.ok) {
		assert.equal(maxFail.error.details?.reason, "max_pages_exceeded");
		assert.equal(maxFail.error.details?.compileStatus, "failed");
		assert.equal(maxFail.error.details?.delivered, false);
		assert.equal(maxFail.error.details?.pageCount, 2);
		assert.equal(maxFail.error.details?.maxPages, 1);
		assert.equal(maxFail.error.details?.previousDeliverable.sha256, `sha256:${sha256(delivered)}`);
	}
	assert.deepEqual(h.read("project/main.pdf"), delivered);
	const backupsAfter = existsSync(join(h.root, "project/backup"))
		? readdirSync(join(h.root, "project/backup")).length
		: 0;
	assert.equal(backupsAfter, backupsBefore);
});

test("stage3 tex compile: staleCandidate tracks include/graphics/bib/rc mtime newer than PDF", async (t) => {
	const h = fixture(t);
	h.write(
		"project/main.tex",
		[
			"\\documentclass{article}",
			"\\usepackage{graphicx}",
			"\\begin{document}",
			"\\input{sections/a}",
			"\\includegraphics{figures/p.png}",
			"\\bibliographystyle{plainnat}",
			"\\bibliography{ref}",
			"\\end{document}",
			"",
		].join("\n"),
	);
	h.write("project/sections/a.tex", "\\section{A} Synthetic.\n");
	h.write("project/figures/p.png", ONE_PIXEL_PNG);
	h.write("project/ref.bib", "@article{RefA, author={A}, title={T}, journal={J}, year={2026}}\n");
	h.write("project/.latexmkrc", "$pdf_mode = 1;\n");
	h.write("project/main.pdf", OLD_PDF);
	const past = new Date(Date.now() - 120_000);
	for (const file of [
		"project/main.tex",
		"project/sections/a.tex",
		"project/figures/p.png",
		"project/ref.bib",
		"project/.latexmkrc",
	]) {
		utimesSync(join(h.root, file), past, past);
	}
	const now = new Date();
	utimesSync(join(h.root, "project/main.pdf"), now, now);
	const clean = h.inspect();
	const cleanPdf = (clean.layout as { mainPdf: Record<string, any> }).mainPdf;
	assert.equal(cleanPdf.staleCandidate, false);
	const cases = [
		{ path: "project/sections/a.tex", content: "\\section{A} Updated.\n" },
		{ path: "project/figures/p.png", content: Buffer.concat([ONE_PIXEL_PNG, Buffer.from([0])]) },
		{
			path: "project/ref.bib",
			content: "% updated bib\n@article{RefA, author={A}, title={T}, journal={J}, year={2026}}\n",
		},
		{ path: "project/.latexmkrc", content: "$pdf_mode = 4;\n" },
	];
	for (const item of cases) {
		const original = readFileSync(join(h.root, item.path));
		h.write(item.path, item.content);
		const updated = new Date();
		utimesSync(join(h.root, item.path), updated, updated);
		const inspected = h.inspect();
		const pdf = (inspected.layout as { mainPdf: Record<string, any> }).mainPdf;
		assert.equal(pdf.staleCandidate, true, item.path);
		assert.equal(pdf.staleReason, "dependency_newer_than_pdf", item.path);
		assert.equal(pdf.dependencyStaleCandidate, true, item.path);
		assert.equal(pdf.newestDependencyPath, item.path, item.path);
		h.write(item.path, original);
		utimesSync(join(h.root, item.path), past, past);
		const restored = h.inspect();
		assert.equal((restored.layout as { mainPdf: Record<string, any> }).mainPdf.staleCandidate, false, item.path);
	}
});

test("stage3 tex compile: lint-only tools are rejected with a lint explanation and zero process calls", async (t) => {
	const h = fixture(t);
	h.write("project/main.tex", "\\documentclass{article}\n\\begin{document}\nLint.\n\\end{document}\n");
	const port = makePort(h.root, { tools: ["lacheck", "chktex", "latexindent"] });
	for (const tool of ["lacheck", "chktex", "latexindent"]) {
		await assert.rejects(
			() =>
				h.apply(
					{ action: "compile", tool },
					{
						texConfig: { enabled: true, tools: ["lacheck", "chktex", "latexindent"] },
						processPort: port,
					},
				),
			(error: { code?: string; message?: string; details?: Record<string, unknown> }) =>
				error.code === "INVALID_INPUT" &&
				error.details?.reason === "lint_tool_not_compile" &&
				/lint|never produces a PDF/i.test(error.message ?? ""),
		);
	}
	assert.equal(port.calls.length, 0);
});

test("stage3 tex compile: phase work PDF backup/restore accepts matching phaseId and rejects mismatch", async (t) => {
	const h = fixture(t);
	const phasePdf = "phases/01-energy/work/report.pdf";
	const oldPhasePdf = Buffer.from("%PDF-1.4\nphase report old\n%%EOF\n", "latin1");
	h.write(phasePdf, oldPhasePdf);
	h.write("phases/02-optics/work/other.pdf", Buffer.from("%PDF-1.4\nother\n%%EOF\n", "latin1"));
	const backup = await h.apply({ action: "backup", files: [phasePdf], notes: "phase work pdf" });
	assert.equal(backup.ok, true, JSON.stringify(backup));
	if (!backup.ok) return;
	const backupId = backup.data.backupId as string;
	const modified = Buffer.from("%PDF-1.4\nmodified\n%%EOF\n", "latin1");
	h.write(phasePdf, modified);
	await assert.rejects(
		() => h.apply({ action: "restore", backupId, path: phasePdf, phaseId: "02" }),
		(error: { code?: string }) => error.code === "PATH_DENIED",
	);
	assert.deepEqual(h.read(phasePdf), modified);
	const restored = await h.apply({ action: "restore", backupId, path: phasePdf, phaseId: "01" });
	assert.equal(restored.ok, true, JSON.stringify(restored));
	if (restored.ok) {
		assert.equal(restored.outcome, "committed");
		assert.deepEqual(restored.data.restored, [phasePdf]);
		assert.equal(restored.data.restoredFiles[0]?.sha256, sha256(oldPhasePdf));
		assert.ok(restored.data.preRestoreBackupRef?.startsWith("project/backup/"));
	}
	assert.deepEqual(h.read(phasePdf), oldPhasePdf);
});

test("stage3 tex compile: binary restore validates manifest bytes and rolls back replaced files on failure", async (t) => {
	const h = fixture(t);
	h.write("project/main.pdf", OLD_PDF);
	const backup = await h.apply({ action: "backup", files: ["project/main.pdf"] });
	assert.equal(backup.ok, true, JSON.stringify(backup));
	if (!backup.ok) return;
	const manifestPath = `${backup.data.backupRef}/manifest.json`;
	const manifest = JSON.parse(h.readText(manifestPath)) as {
		files: { path: string; sha256: string; bytes: number }[];
	};
	manifest.files[0]!.bytes += 1;
	h.write(manifestPath, JSON.stringify(manifest));
	const changed = Buffer.from("%PDF-1.4\nchanged before restore\n", "latin1");
	h.write("project/main.pdf", changed);
	await assert.rejects(
		() => h.apply({ action: "restore", backupId: backup.data.backupId, path: "project/main.pdf" }),
		(error: { code?: string }) => error.code === "STATE_CORRUPT" || error.code === "CONFLICT",
	);
	assert.deepEqual(h.read("project/main.pdf"), changed);

	const r = fixture(t);
	const oldA = Buffer.from("%PDF-1.4\nA old\n%%EOF\n", "latin1");
	const oldB = Buffer.from("%PDF-1.4\nB old\n%%EOF\n", "latin1");
	r.write("project/a.pdf", oldA);
	r.write("project/sub/b.pdf", oldB);
	const multi = await r.apply({ action: "backup", files: ["project/a.pdf", "project/sub/b.pdf"] });
	assert.equal(multi.ok, true, JSON.stringify(multi));
	if (!multi.ok) return;
	const currentA = Buffer.from("%PDF-1.4\nA current\n%%EOF\n", "latin1");
	const currentB = Buffer.from("%PDF-1.4\nB current\n%%EOF\n", "latin1");
	r.write("project/a.pdf", currentA);
	r.write("project/sub/b.pdf", currentB);
	chmodSync(join(r.root, "project/sub"), 0o555);
	let failed:
		| {
				readonly ok: false;
				readonly outcome: string;
				readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, any> };
		  }
		| { readonly ok: true; readonly outcome: string; readonly data: Record<string, any> };
	try {
		failed = await r.apply({ action: "restore", backupId: multi.data.backupId });
	} finally {
		chmodSync(join(r.root, "project/sub"), 0o755);
	}
	assert.equal(failed.ok, false, JSON.stringify(failed));
	if (!failed.ok) assert.equal(failed.error.code, "IO_FAILED");
	assert.deepEqual(r.read("project/a.pdf"), currentA);
	assert.deepEqual(r.read("project/sub/b.pdf"), currentB);
});
