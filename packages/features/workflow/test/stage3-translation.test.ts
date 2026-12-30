import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { prepareManuscriptOperation } from "../src/engine/manuscript/index.ts";
import { checkTranslationInvariants, extractMathExpressions } from "../src/engine/manuscript/translation-check.ts";

function sha256(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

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
const ZH_SEC1_CONFLICT =
	"我们在冲突测试中重述总能量 $E = mc^2$、数值 42 与文献 \\cite{RefA} 的关系及图 \\ref{fig:one}。";
const ZH_SEC3_OLD = "结果数值为 42，引用 \\cite{RefA}。";
const ZH_SEC3_NEW = "结果数值为 42，引用 \\cite{RefA}，并在本节给出最终说明。";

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

const EN_SEC1_CONFLICT = [
	"\\section{Introduction}\\label{sec:intro}",
	"Hand-edited first section keeps total energy $E = mc^2$, the value 42, and a note on Ref. \\cite{RefA} plus Fig.~\\ref{fig:one}.",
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

const EN_SEC3_NEW = [
	"\\section{Results}\\label{sec:results}",
	"The result value is 42, citing \\cite{RefA}, with a final statement in this section.",
	"",
].join("\n");

function joinDoc(sec1: string, sec2: string, sec3: string): string {
	return `\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n${sec1}${sec2}${sec3}\\end{document}\n`;
}

const EN_DOC = joinDoc(EN_SEC1, EN_SEC2, EN_SEC3);

interface Fixture {
	readonly root: string;
	readonly clock: { now(): string };
	write(relativePath: string, content: string): void;
	readText(relativePath: string): string;
	apply(payload: Record<string, unknown>): Promise<
		| { readonly ok: true; readonly outcome: string; readonly data: Record<string, any> }
		| {
				readonly ok: false;
				readonly outcome: string;
				readonly error: { readonly code: string; readonly message: string; readonly details?: Record<string, any> };
		  }
	>;
	readonly files: readonly string[];
}

function fixture(t: TestContext, options: { withTarget?: boolean; target?: string } = {}): Fixture {
	const root = mkdtempSync(join(tmpdir(), "physgo-stage3-translation-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "project"), { recursive: true });
	mkdirSync(join(root, "state"), { recursive: true });
	writeFileSync(join(root, "state/state.json"), '{"schemaVersion":"pg-state-1"}\n');
	const clock = { now: () => "2026-12-29T00:00:00.000Z" };
	const write = (relativePath: string, content: string): void => {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	write("project/main.zh.tex", ZH_DOC);
	if (options.withTarget !== false) write("project/main.tex", options.target ?? EN_DOC);
	const readText = (relativePath: string): string => readFileSync(join(root, relativePath), "utf8");
	let callSeq = 0;
	const apply: Fixture["apply"] = async (payload) => {
		callSeq += 1;
		const toolCallId = `synthetic-call-${callSeq}`;
		const prepared = withReadRoots([root], () =>
			prepareManuscriptOperation({
				projectRoot: root,
				payload,
				clock,
				options: {},
			}),
		);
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
					{ previewDigest: prepared.preview.previewDigest, baseStateHash: prepared.preview.baseStateHash },
					{ kind: "user", source: "command" },
				),
			),
		);
		return result as never;
	};
	return {
		root,
		clock,
		write,
		readText,
		apply,
		files: [
			"project/main.tex",
			"project/translation/ledger.json",
			"project/translation/terminology.json",
			"project/translation/glossary.json",
		],
	};
}

function readOptional(root: string, relativePath: string): string | null {
	const absolute = join(root, relativePath);
	return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
}

function snapshot(h: Fixture): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = {};
	for (const relativePath of h.files) {
		const absolute = join(h.root, relativePath);
		if (existsSync(absolute)) {
			out[relativePath] = { exists: true, sha256: sha256(readFileSync(absolute)) };
		} else {
			out[relativePath] = { exists: false };
		}
	}
	const backupDir = join(h.root, "project/backup");
	out.backup = {
		exists: existsSync(backupDir),
		entries: existsSync(backupDir) ? readdirSync(backupDir).sort() : [],
	};
	return out;
}

function ledgerOf(h: Fixture): {
	schemaVersion: string;
	sourceSha256?: string;
	translatedSha256?: string;
	entries: { key: string; source: string; target: string; status: string; note?: string }[];
} {
	return JSON.parse(h.readText("project/translation/ledger.json")) as never;
}

function statusFor(entries: readonly { key: string; status: string }[], key: string): string | undefined {
	return entries.find((entry) => entry.key === key)?.status;
}

async function translatedFixture(t: TestContext, extra: Record<string, unknown> = {}): Promise<Fixture> {
	const h = fixture(t, { withTarget: false });
	const result = await h.apply({ action: "translate", content: EN_DOC, ...extra });
	assert.equal(result.ok, true, JSON.stringify(result));
	return h;
}

test("stage3 translation incremental: first translate builds ledger, manual target edit is preserved, source-only change updates only that section, translate_check reports per-entry status", async (t) => {
	const h = await translatedFixture(t);
	assert.equal(existsSync(join(h.root, "project/main.tex")), true);
	assert.equal(h.readText("project/main.tex"), EN_DOC);
	const initialLedger = ledgerOf(h);
	assert.deepEqual(
		initialLedger.entries.map((entry) => entry.key),
		["sec-001", "sec-002", "sec-003"],
	);
	assert.ok(initialLedger.entries.every((entry) => entry.status === "translated"));
	assert.equal(initialLedger.entries[1]?.target.includes("a^2 + b^2 = c^2"), true);

	// First translate_check: all entries fresh and report written.
	const checkBefore = await h.apply({ action: "translate_check" });
	assert.equal(checkBefore.ok, true, JSON.stringify(checkBefore));
	if (checkBefore.ok) {
		assert.equal(statusFor(checkBefore.data.entries, "sec-001"), "fresh");
		assert.equal(statusFor(checkBefore.data.entries, "sec-002"), "fresh");
		assert.equal(statusFor(checkBefore.data.entries, "sec-003"), "fresh");
		assert.equal(checkBefore.data.report.ok, true);
		assert.equal(checkBefore.data.reportPath, "project/review-translation.md");
		assert.equal(existsSync(join(h.root, "project/review-translation.md")), true);
		assert.match(h.readText("project/review-translation.md"), /## Entry statuses/);
	}

	// Hand-edit English section 2 + formula; edit Chinese section 1 source.
	const manualTarget = EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL);
	h.write("project/main.tex", manualTarget);
	const zhEdited = ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_NEW);
	h.write("project/main.zh.tex", zhEdited);
	const candidateAfterSourceEdit = joinDoc(EN_SEC1_NEW, EN_SEC2, EN_SEC3);

	const incremental = await h.apply({ action: "translate", content: candidateAfterSourceEdit });
	assert.equal(incremental.ok, true, JSON.stringify(incremental));
	if (!incremental.ok) return;
	assert.equal(incremental.outcome, "committed");
	const data = incremental.data;
	assert.equal(data.mode, "incremental");
	assert.equal(data.changed, true);
	assert.equal(statusFor(data.entries, "sec-001"), "fresh");
	assert.equal(statusFor(data.entries, "sec-002"), "manual");
	assert.equal(statusFor(data.entries, "sec-003"), "fresh");
	assert.equal(data.manualPreserved.length, 1);
	assert.equal(data.manualPreserved[0]?.key, "sec-002");
	assert.ok(data.updatedKeys.includes("sec-001"));
	assert.ok(data.updatedKeys.includes("sec-003") === false);
	assert.equal(data.conflicts.length, 0);
	assert.equal(data.translatedSha256, `sha256:${sha256(manualTarget.replace(EN_SEC1, EN_SEC1_NEW))}`);
	assert.match(data.backupRef, /^project\/backup\//);
	assert.equal(h.readText(`${data.backupRef}/files/project/main.tex`), manualTarget);
	const expectedTarget = manualTarget.replace(EN_SEC1, EN_SEC1_NEW);
	assert.equal(h.readText("project/main.tex"), expectedTarget);
	assert.ok(h.readText("project/main.tex").includes(EN_SEC2_MANUAL));
	assert.ok(!h.readText("project/main.tex").includes(EN_SEC1 + EN_SEC2));

	const ledger = ledgerOf(h);
	assert.equal(statusFor(ledger.entries, "sec-001"), "translated");
	assert.equal(statusFor(ledger.entries, "sec-002"), "manual");
	assert.equal(statusFor(ledger.entries, "sec-003"), "translated");
	assert.equal(ledger.entries[1]?.target.includes("This section contains an equation environment:"), true);
	assert.equal(ledger.entries[1]?.target.includes("b^2 + a^2 = c^2"), false);
	assert.ok(ledger.entries[0]?.source.includes("我们在本节给出总能量"));
	assert.ok(ledger.entries[0]?.target.includes("We present total energy $E = mc^2$, the value 42"));
	assert.equal(ledger.sourceSha256, `sha256:${sha256(zhEdited)}`);
	assert.equal(ledger.translatedSha256, `sha256:${sha256(expectedTarget)}`);

	const ledgerBeforeCheck = h.readText("project/translation/ledger.json");
	const check = await h.apply({ action: "translate_check" });
	assert.equal(check.ok, true, JSON.stringify(check));
	if (check.ok) {
		assert.equal(statusFor(check.data.entries, "sec-001"), "fresh");
		assert.equal(statusFor(check.data.entries, "sec-002"), "manual");
		assert.equal(statusFor(check.data.entries, "sec-003"), "fresh");
		assert.equal(statusFor(check.data.report.ledger.entries, "sec-002"), "manual");
		assert.equal(check.data.report.ledger.summary.manual, 1);
		assert.equal(check.data.report.ok, true);
		assert.match(check.data.report.warnings.join("\n"), /translation entry sec-002: manual/);
	}
	assert.equal(h.readText("project/translation/ledger.json"), ledgerBeforeCheck);
});

test("stage3 translation incremental: source+target both changed conflict preserves segment, updates non-conflicting section, backs up old file, and translate_check reports conflict", async (t) => {
	const h = await translatedFixture(t);
	// First incremental: manual section 2, source-only section 1 update.
	const manualTarget = EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL);
	h.write("project/main.tex", manualTarget);
	h.write("project/main.zh.tex", ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_NEW));
	const first = await h.apply({
		action: "translate",
		content: joinDoc(EN_SEC1_NEW, EN_SEC2, EN_SEC3),
	});
	assert.equal(first.ok, true, JSON.stringify(first));
	assert.equal(h.readText("project/main.tex"), manualTarget.replace(EN_SEC1, EN_SEC1_NEW));

	// Now both Chinese and English section 1 change, while Chinese section 3 changes source-only.
	const targetBeforeConflict = h.readText("project/main.tex").replace(EN_SEC1_NEW, EN_SEC1_CONFLICT);
	h.write("project/main.tex", targetBeforeConflict);
	const zhConflict = ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_CONFLICT).replace(ZH_SEC3_OLD, ZH_SEC3_NEW);
	h.write("project/main.zh.tex", zhConflict);
	const candidateConflict = EN_DOC.replace(EN_SEC1, EN_SEC1_NEW).replace(EN_SEC3, EN_SEC3_NEW);

	const conflictResult = await h.apply({ action: "translate", content: candidateConflict });
	assert.equal(conflictResult.ok, true, JSON.stringify(conflictResult));
	if (!conflictResult.ok) return;
	assert.equal(conflictResult.outcome, "committed");
	const data = conflictResult.data;
	assert.equal(data.mode, "incremental");
	assert.equal(data.conflicts.length, 1);
	const conflict = data.conflicts[0];
	assert.equal(conflict?.key, "sec-001");
	assert.equal(conflict?.kind, "source_and_target_changed");
	assert.equal(conflict?.source?.changed, true);
	assert.equal(conflict?.target?.changed, true);
	assert.equal(conflict?.target?.preserved, true);
	assert.ok(conflict?.source?.baseline.excerpt.length > 0);
	assert.ok(conflict?.source?.current.excerpt.length > 0);
	assert.ok(conflict?.target?.baseline.excerpt.length > 0);
	assert.ok(conflict?.target?.current.excerpt.length > 0);
	assert.equal(statusFor(data.entries, "sec-001"), "conflict");
	assert.equal(statusFor(data.entries, "sec-002"), "manual");
	assert.equal(statusFor(data.entries, "sec-003"), "fresh");
	assert.ok(data.updatedKeys.includes("sec-003"));
	assert.ok(!data.updatedKeys.includes("sec-001"));
	assert.match(data.backupRef, /^project\/backup\//);
	assert.equal(h.readText(`${data.backupRef}/files/project/main.tex`), targetBeforeConflict);

	const expectedTarget = targetBeforeConflict.replace(EN_SEC3, EN_SEC3_NEW);
	assert.equal(h.readText("project/main.tex"), expectedTarget);
	assert.ok(h.readText("project/main.tex").includes(EN_SEC1_CONFLICT));
	assert.ok(h.readText("project/main.tex").includes(EN_SEC2_MANUAL));
	assert.ok(!h.readText("project/main.tex").includes(`${EN_SEC3}\\end{document}`));

	const ledger = ledgerOf(h);
	assert.equal(statusFor(ledger.entries, "sec-001"), "conflict");
	assert.equal(statusFor(ledger.entries, "sec-002"), "manual");
	assert.equal(statusFor(ledger.entries, "sec-003"), "translated");
	assert.equal(ledger.entries[0]?.target.includes("We present total energy"), true);
	assert.ok(ledger.entries[2]?.source.includes("最终说明"));
	assert.ok(ledger.entries[2]?.target.includes("final statement"));

	const check = await h.apply({ action: "translate_check" });
	assert.equal(check.ok, true, JSON.stringify(check));
	if (check.ok) {
		assert.equal(statusFor(check.data.entries, "sec-001"), "conflict");
		assert.equal(statusFor(check.data.entries, "sec-002"), "manual");
		assert.equal(statusFor(check.data.entries, "sec-003"), "fresh");
		assert.equal(check.data.report.ledger.summary.conflict, 1);
		assert.equal(check.data.report.ledger.summary.manual, 1);
	}
});

test("stage3 translation alignment: missing baseline fails closed and append/prepend/delete sections do not permanently block stable sections", async (t) => {
	// Existing target without any ledger baseline: must not silently overwrite.
	const noBaseline = fixture(t, { withTarget: true, target: EN_DOC.replace(EN_SEC1, EN_SEC1_CONFLICT) });
	const before = noBaseline.readText("project/main.tex");
	await assert.rejects(
		() => noBaseline.apply({ action: "translate", content: EN_DOC }),
		(error: { code?: string; details?: { reason?: string } }) =>
			error.code === "CONFLICT" && error.details?.reason === "no_baseline",
	);
	assert.equal(noBaseline.readText("project/main.tex"), before);
	assert.equal(existsSync(join(noBaseline.root, "project/translation/ledger.json")), false);

	const methodsZhOld = "本节包含公式环境：";
	const methodsZhNew = "本节给出公式环境：";
	const methodsEnOld = "This section contains an equation environment:";
	const methodsEnNew = "This section gives an equation environment:";

	// Append a new source section: old sections still update; new section is reported missing/conflict.
	const appendFixture = await translatedFixture(t);
	appendFixture.write(
		"project/main.zh.tex",
		ZH_DOC.replace(methodsZhOld, methodsZhNew).replace(
			"\\end{document}",
			"\\section{附录}\\label{sec:appendix}\n补充说明。\n\\end{document}",
		),
	);
	const appendCandidate = EN_DOC.replace(methodsEnOld, methodsEnNew).replace(
		"\\end{document}",
		"\\section{Appendix}\\label{sec:appendix}\nAdditional note.\n\\end{document}",
	);
	const appended = await appendFixture.apply({ action: "translate", content: appendCandidate });
	assert.equal(appended.ok, true, JSON.stringify(appended));
	if (!appended.ok) return;
	assert.equal(appended.data.changed, true);
	assert.ok(
		appended.data.missing.some(
			(item: { reason: string }) => item.reason === "source_segment_without_ledger_baseline",
		),
	);
	assert.ok(appended.data.conflicts.some((item: { kind: string }) => item.kind === "baseline_not_located"));
	assert.equal(appendFixture.readText("project/main.tex"), EN_DOC.replace(methodsEnOld, methodsEnNew));
	assert.ok(!appendFixture.readText("project/main.tex").includes("\\section{Appendix}"));
	assert.equal(statusFor(appended.data.entries, "sec-002"), "fresh");
	assert.equal(ledgerOf(appendFixture).entries.length, 3);

	// Prepend a new source section: key positions shift, but labeled old sections still align and update.
	const prependFixture = await translatedFixture(t);
	prependFixture.write(
		"project/main.zh.tex",
		ZH_DOC.replace(
			"\\begin{document}\n",
			"\\begin{document}\n\\section{前言}\\label{sec:preface}\n前言说明。\n",
		).replace(methodsZhOld, methodsZhNew),
	);
	const prependCandidate = EN_DOC.replace(
		"\\begin{document}\n",
		"\\begin{document}\n\\section{Preface}\\label{sec:preface}\nPreface note.\n",
	).replace(methodsEnOld, methodsEnNew);
	const prepended = await prependFixture.apply({ action: "translate", content: prependCandidate });
	assert.equal(prepended.ok, true, JSON.stringify(prepended));
	if (!prepended.ok) return;
	assert.equal(prepended.data.changed, true);
	assert.ok(prepended.data.missing.some((item: { key: string }) => item.key === "new:sec-001"));
	assert.equal(prependFixture.readText("project/main.tex"), EN_DOC.replace(methodsEnOld, methodsEnNew));
	assert.ok(!prependFixture.readText("project/main.tex").includes("\\section{Preface}"));
	assert.equal(statusFor(prepended.data.entries, "sec-002"), "fresh");

	// Delete a source section: target section is preserved and reported, stable sections still update.
	const deleteFixture = await translatedFixture(t);
	const resultsStart = ZH_DOC.indexOf("\\section{结果}");
	const endDocIndex = ZH_DOC.indexOf("\\end{document}");
	const zhDeleted = `${ZH_DOC.slice(0, resultsStart).replace(methodsZhOld, methodsZhNew)}${ZH_DOC.slice(endDocIndex)}`;
	deleteFixture.write("project/main.zh.tex", zhDeleted);
	const deleteCandidate = EN_DOC.replace(methodsEnOld, methodsEnNew).replace(EN_SEC3, "");
	const deleted = await deleteFixture.apply({ action: "translate", content: deleteCandidate });
	assert.equal(deleted.ok, true, JSON.stringify(deleted));
	if (!deleted.ok) return;
	assert.equal(deleted.data.changed, true);
	assert.ok(
		deleted.data.missing.some(
			(item: { key: string; reason: string }) =>
				item.key === "sec-003" && item.reason.includes("source_segment_deleted"),
		),
	);
	assert.equal(deleted.data.restructured.length, 0);
	assert.equal(statusFor(deleted.data.entries, "sec-003"), "missing");
	assert.equal(statusFor(ledgerOf(deleteFixture).entries, "sec-003"), "missing");
	assert.equal(deleteFixture.readText("project/main.tex"), EN_DOC.replace(methodsEnOld, methodsEnNew));
	assert.ok(deleteFixture.readText("project/main.tex").includes(EN_SEC3));
	assert.ok(deleted.data.backupRef?.startsWith("project/backup/"));
});

test("stage3 translation incremental: omitted content still records manual preservation and missing-candidate conflict without overwriting target", async (t) => {
	const h = await translatedFixture(t);
	const manualTarget = EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL);
	h.write("project/main.tex", manualTarget);
	const noContentManual = await h.apply({ action: "translate" });
	assert.equal(noContentManual.ok, true, JSON.stringify(noContentManual));
	if (!noContentManual.ok) return;
	assert.equal(noContentManual.data.mode, "incremental");
	assert.equal(statusFor(noContentManual.data.entries, "sec-002"), "manual");
	assert.equal(h.readText("project/main.tex"), manualTarget);
	assert.equal(statusFor(ledgerOf(h).entries, "sec-002"), "manual");

	h.write("project/main.zh.tex", ZH_DOC.replace(ZH_SEC1_OLD, ZH_SEC1_NEW));
	const noContentStale = await h.apply({ action: "translate" });
	assert.equal(noContentStale.ok, true, JSON.stringify(noContentStale));
	if (!noContentStale.ok) return;
	assert.equal(noContentStale.data.conflicts.length, 1);
	assert.equal(noContentStale.data.conflicts[0]?.key, "sec-001");
	assert.equal(noContentStale.data.conflicts[0]?.kind, "missing_candidate");
	assert.equal(statusFor(noContentStale.data.entries, "sec-001"), "stale");
	assert.equal(h.readText("project/main.tex"), manualTarget);
	assert.equal(statusFor(ledgerOf(h).entries, "sec-001"), "conflict");
	assert.equal(statusFor(ledgerOf(h).entries, "sec-002"), "manual");
});

test("stage3 translation gate: expectedHash, formula, number, reference and cite invariant failures write nothing", async (t) => {
	const cases: { readonly name: string; readonly content: string; readonly extra?: Record<string, unknown> }[] = [
		{ name: "expectedHash", content: EN_DOC, extra: { expectedHash: "deadbeef" } },
		{
			name: "formula-env",
			content: EN_DOC.replace(
				"\\begin{equation}\\label{eq:main}\na^2 + b^2 = c^2\n\\end{equation}",
				"a^2 + b^2 = c^2",
			),
		},
		{ name: "number", content: EN_DOC.replace("the value 42 in this section", "the value 43 in this section") },
		{ name: "reference", content: EN_DOC.replace("\\ref{fig:one}", "\\ref{fig:two}") },
		{ name: "cite", content: EN_DOC.replace("\\cite{RefA}", "\\cite{RefB}") },
	];
	for (const item of cases) {
		const h = await translatedFixture(t);
		const before = snapshot(h);
		await assert.rejects(
			() => h.apply({ action: "translate", content: item.content, ...(item.extra ?? {}) }),
			(error: { code?: string }) => error.code === "CONFLICT",
			`expected conflict for ${item.name}`,
		);
		assert.deepEqual(snapshot(h), before, `zero write expected for ${item.name}`);
	}
});

test("stage3 translation terms: required glossary downgrade is rejected fail-closed with zero writes", async (t) => {
	const h = fixture(t, { withTarget: false });
	const glossary = [{ sourceTerm: "能量", targetTerm: "energy", required: true }];
	const initial = await h.apply({ action: "translate", content: EN_DOC, glossary });
	assert.equal(initial.ok, true, JSON.stringify(initial));
	assert.equal(existsSync(join(h.root, "project/translation/glossary.json")), true);
	const glossaryBefore = JSON.parse(h.readText("project/translation/glossary.json")) as {
		entries: { sourceTerm: string; targetTerm: string; required: boolean }[];
	};
	assert.equal(glossaryBefore.entries[0]?.required, true);
	const before = snapshot(h);
	await assert.rejects(
		() =>
			h.apply({
				action: "translate",
				content: EN_DOC,
				glossary: [{ sourceTerm: "能量", targetTerm: "energy", required: false }],
			}),
		(error: { code?: string; details?: { reason?: string } }) =>
			error.code === "CONFLICT" && error.details?.reason === "translation_ledger_conflict",
	);
	assert.deepEqual(snapshot(h), before);
	const glossaryAfter = JSON.parse(h.readText("project/translation/glossary.json")) as {
		entries: { sourceTerm: string; targetTerm: string; required: boolean }[];
	};
	assert.equal(glossaryAfter.entries[0]?.required, true);
});

test("stage3 translation legacy compatibility: full content path, explicit ledger payload, unchanged re-run and translate_check drift gate", async (t) => {
	const h = fixture(t, { withTarget: false });
	const first = await h.apply({ action: "translate", content: EN_DOC });
	assert.equal(first.ok, true, JSON.stringify(first));
	if (!first.ok) return;
	assert.equal(first.outcome, "committed");
	assert.equal(first.data.mode, "full");
	assert.equal(first.data.changed, true);
	assert.equal(first.data.targetPath, "project/main.tex");
	assert.equal(h.readText("project/main.tex"), EN_DOC);
	assert.equal(first.data.backupRef, undefined);
	const ledger = ledgerOf(h);
	assert.equal(ledger.entries.length, 3);
	assert.equal(ledger.entries[0]?.status, "translated");

	// Re-running the identical full content is idempotent/read-only.
	const rerun = await h.apply({ action: "translate", content: EN_DOC });
	assert.equal(rerun.ok, true, JSON.stringify(rerun));
	if (rerun.ok) {
		assert.equal(rerun.outcome, "read_only");
		assert.equal(rerun.data.changed, false);
	}
	assert.equal(h.readText("project/main.tex"), EN_DOC);

	// Legacy full-content overwrite with expectedHash + backup + whole-document hard gate.
	const expectedHash = sha256(EN_DOC);
	const updatedDoc = EN_DOC.replace(EN_SEC1, EN_SEC1_NEW);
	const updated = await h.apply({ action: "translate", content: updatedDoc, expectedHash });
	assert.equal(updated.ok, true, JSON.stringify(updated));
	if (updated.ok) {
		assert.equal(updated.outcome, "committed");
		assert.equal(updated.data.changed, true);
		assert.match(updated.data.backupRef, /^project\/backup\//);
		assert.equal(h.readText(`${updated.data.backupRef}/files/project/main.tex`), EN_DOC);
	}
	assert.equal(h.readText("project/main.tex"), updatedDoc);

	// Explicit legacy ledger payload remains accepted with full content.
	const explicit = fixture(t, { withTarget: false });
	const explicitResult = await explicit.apply({
		action: "translate",
		content: EN_DOC,
		ledger: [
			{
				key: "legacy-key",
				source: "旧的中文基线",
				target: "old English baseline",
				status: "translated",
			},
		],
	});
	assert.equal(explicitResult.ok, true, JSON.stringify(explicitResult));
	if (explicitResult.ok) {
		assert.equal(explicitResult.data.mode, "full");
		assert.equal(explicitResult.data.changed, true);
	}
	const explicitLedger = ledgerOf(explicit);
	assert.deepEqual(
		explicitLedger.entries.map((entry) => entry.key),
		["legacy-key"],
	);
	assert.equal(explicit.readText("project/main.tex"), EN_DOC);

	// translate_check compatibility and hard drift gate (zero report write on failure).
	const check = await h.apply({ action: "translate_check" });
	assert.equal(check.ok, true, JSON.stringify(check));
	if (check.ok) {
		assert.equal(check.data.report.ok, true);
		assert.equal(check.data.entries.length, 3);
		assert.equal(statusFor(check.data.entries, "sec-001"), "fresh");
	}
	const reportBefore = readOptional(h.root, "project/review-translation.md");
	const editedTarget = updatedDoc.replace(EN_SEC2, EN_SEC2_MANUAL);
	h.write("project/main.tex", editedTarget);
	const ledgerBeforeDrift = h.readText("project/translation/ledger.json");
	await assert.rejects(
		() => h.apply({ action: "translate_check" }),
		(error: { code?: string; details?: { drift?: unknown[]; entries?: { status: string; key: string }[] } }) =>
			error.code === "CONFLICT" &&
			Array.isArray(error.details?.drift) &&
			error.details.drift.length > 0 &&
			error.details?.entries?.some((entry) => entry.key === "sec-002" && entry.status === "manual") === true,
	);
	assert.equal(readOptional(h.root, "project/review-translation.md"), reportBefore);
	assert.equal(h.readText("project/translation/ledger.json"), ledgerBeforeDrift);
});

function invariantReport(
	sourceTex: string,
	translatedTex: string,
	extra: { glossary?: Record<string, string>; requiredTerms?: string[] } = {},
): {
	readonly ok: boolean;
	readonly findings: readonly {
		readonly code: string;
		readonly severity: string;
		readonly details?: Readonly<Record<string, unknown>>;
	}[];
	readonly warnings: readonly string[];
} {
	const result = checkTranslationInvariants({ sourceTex, translatedTex, ...extra });
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) throw new Error("unreachable");
	return result.data;
}

function hasError(
	report: { readonly findings: readonly { readonly code: string; readonly severity: string }[] },
	code: string,
): boolean {
	return report.findings.some((finding) => finding.code === code && finding.severity === "error");
}

test("stage3 translation hard invariants: math environments and inline/bracket forms require identical token streams", () => {
	const doc = (math: { inline: string; paren: string; display: string; align: string; multline: string }): string =>
		[
			"\\documentclass{article}",
			"\\begin{document}",
			`A ${math.inline} and B ${math.paren} and C ${math.display}.`,
			"\\begin{align}",
			math.align,
			"\\end{align}",
			"\\begin{multline}",
			math.multline,
			"\\end{multline}",
			"\\end{document}",
			"",
		].join("\n");
	const base = {
		inline: "$a+b$",
		paren: "\\(x-y\\)",
		display: "\\[z=1\\]",
		align: "p&=q \\\\ r&=s",
		multline: "m+n",
	};
	const expressions = extractMathExpressions(doc(base));
	assert.equal(expressions.length, 5);
	assert.equal(expressions.filter((item) => item.kind === "environment").length, 2);
	const good = invariantReport(doc(base), doc(base));
	assert.equal(good.ok, true);

	const negatives: { name: string; math: typeof base; code: string }[] = [
		{ name: "inline variable", math: { ...base, inline: "$A+b$" }, code: "MATH_CONTENT_MISMATCH" },
		{ name: "operator", math: { ...base, paren: "\\(x+y\\)" }, code: "MATH_CONTENT_MISMATCH" },
		{ name: "fraction denominator", math: { ...base, display: "\\[\\frac{a}{b}\\]" }, code: "MATH_CONTENT_MISMATCH" },
		{ name: "line order", math: { ...base, align: "r&=s \\\\ p&=q" }, code: "MATH_CONTENT_MISMATCH" },
		{ name: "multline token", math: { ...base, multline: "m-n" }, code: "MATH_CONTENT_MISMATCH" },
	];
	for (const negative of negatives) {
		const bad = invariantReport(doc(base), doc(negative.math));
		assert.equal(bad.ok, false, negative.name);
		assert.equal(hasError(bad, negative.code), true, negative.name);
	}
	// Whitespace-only math reflow is normalized.
	const reflowed = invariantReport(doc(base), doc({ ...base, inline: "$ a + b $", display: "\\[ z = 1 \\]" }));
	assert.equal(reflowed.ok, true);
});

test("stage3 translation hard invariants: biblatex commands, citation multiset, one-layer macro and addbibresource", () => {
	const biblatexSource = [
		"\\documentclass{article}",
		"\\begin{document}",
		"See \\parencite[see][p.~2]{KeyA} and \\textcite{KeyB} and \\autocite{KeyC}.",
		"\\end{document}",
		"",
	].join("\n");
	const goodBiblatex = invariantReport(biblatexSource, biblatexSource);
	assert.equal(goodBiblatex.ok, true);
	const badBiblatex = invariantReport(biblatexSource, biblatexSource.replace("{KeyA}", "{KeyX}"));
	assert.equal(badBiblatex.ok, false);
	assert.equal(hasError(badBiblatex, "CITE_KEY_MISSING"), true);
	assert.equal(hasError(badBiblatex, "CITE_KEY_EXTRA"), true);

	const duplicateCite = invariantReport(
		"\\documentclass{article}\n\\begin{document}\n\\cite{KeyA}\n\\end{document}\n",
		"\\documentclass{article}\n\\begin{document}\n\\cite{KeyA} \\cite{KeyA}\n\\end{document}\n",
	);
	assert.equal(duplicateCite.ok, false);
	assert.equal(hasError(duplicateCite, "CITE_KEY_COUNT_MISMATCH"), true);

	const macroSource = [
		"\\documentclass{article}",
		"\\newcommand{\\mycite}[1]{\\cite{#1}}",
		"\\begin{document}",
		"\\mycite{KeyA}",
		"\\end{document}",
		"",
	].join("\n");
	const macroTarget = ["\\documentclass{article}", "\\begin{document}", "\\cite{KeyA}", "\\end{document}", ""].join(
		"\n",
	);
	const expanded = invariantReport(macroSource, macroTarget);
	assert.equal(expanded.ok, true, JSON.stringify(expanded.findings));
	const badMacro = invariantReport(macroSource, macroTarget.replace("KeyA", "KeyB"));
	assert.equal(badMacro.ok, false);
	assert.equal(hasError(badMacro, "CITE_KEY_MISSING"), true);

	const unknownWrapper = invariantReport(
		"\\documentclass{article}\n\\begin{document}\n\\weirdcite{KeyA}\n\\end{document}\n",
		"\\documentclass{article}\n\\begin{document}\n\\weirdcite{KeyA}\n\\end{document}\n",
	);
	assert.equal(unknownWrapper.ok, true);
	assert.ok(unknownWrapper.findings.some((finding) => finding.code === "CITE_MACRO_UNRESOLVED"));

	const bibSource = "\\documentclass{article}\n\\addbibresource{ref.bib}\n\\begin{document}\nText.\n\\end{document}\n";
	const bibGood = invariantReport(bibSource, bibSource);
	assert.equal(bibGood.ok, true);
	const bibBad = invariantReport(bibSource, bibSource.replace("ref.bib", "other.bib"));
	assert.equal(bibBad.ok, false);
	assert.equal(
		bibBad.findings.some((finding) => finding.code === "IDENTIFIER_MISMATCH"),
		true,
	);
});

test("stage3 translation hard invariants: longtable/tabularx/tabular* shapes, verb and nested texttt code protection", () => {
	const tables = (variant: "same" | "bad") => {
		const table = variant === "same" ? "A & B \\\\ 1 & 2 \\\\" : "A & B & C \\\\ 1 & 2 \\\\";
		return [
			"\\documentclass{article}",
			"\\begin{document}",
			"\\begin{longtable}{cc}",
			table,
			"\\end{longtable}",
			"\\begin{tabularx}{\\linewidth}{cc}",
			"X & Y \\\\ 3 & 4 \\\\",
			"\\end{tabularx}",
			"\\begin{tabular*}{\\textwidth}{cc}",
			"U & V \\\\ 5 & 6 \\\\",
			"\\end{tabular*}",
			"\\end{document}",
			"",
		].join("\n");
	};
	assert.equal(invariantReport(tables("same"), tables("same")).ok, true);
	const badTable = invariantReport(tables("same"), tables("bad"));
	assert.equal(badTable.ok, false);
	assert.equal(hasError(badTable, "TABLE_STRUCTURE_MISMATCH"), true);

	const verbSource =
		"\\documentclass{article}\n\\begin{document}\nCode \\verb|a{b| and \\texttt{x_{1}}.\n\\end{document}\n";
	const verbGood = invariantReport(verbSource, verbSource);
	assert.equal(verbGood.ok, true, JSON.stringify(verbGood.findings));
	const verbBad = invariantReport(
		verbSource,
		verbSource.replace("\\verb|a{b|", "\\verb|a{b}|").replace("\\texttt{x_{1}}", "\\texttt{x_{2}}"),
	);
	assert.equal(verbBad.ok, false);
	assert.equal(hasError(verbBad, "CODE_IDENTIFIER_MISMATCH"), true);
});

test("stage3 translation alignment: section reorder marks restructured without miswriting, duplicate label fails closed", async (t) => {
	const h = await translatedFixture(t);
	const targetBefore = h.readText("project/main.tex");
	const reorder = (doc: string): string => {
		const start = doc.indexOf("\\section{");
		const end = doc.indexOf("\\end{document}");
		const sections = doc.slice(start, end).split(/(?=\\section\{)/);
		return `${doc.slice(0, start)}${sections[2] ?? ""}${sections[0] ?? ""}${sections[1] ?? ""}${doc.slice(end)}`;
	};
	const zhReordered = reorder(ZH_DOC);
	const enReordered = reorder(EN_DOC);
	h.write("project/main.zh.tex", zhReordered);
	const reordered = await h.apply({ action: "translate", content: enReordered });
	assert.equal(reordered.ok, true, JSON.stringify(reordered));
	if (!reordered.ok) return;
	assert.equal(reordered.data.restructured.length, 3);
	assert.ok(reordered.data.conflicts.every((item: { kind: string }) => item.kind === "structure_mismatch"));
	assert.equal(h.readText("project/main.tex"), targetBefore);
	assert.ok(reordered.data.backupRef?.startsWith("project/backup/"));
	const reorderedLedger = ledgerOf(h);
	assert.equal(reorderedLedger.schemaVersion, "pg-translation-ledger-2");
	assert.ok(reorderedLedger.entries.every((entry) => entry.status === "restructured"));

	const duplicateFixture = await translatedFixture(t);
	const duplicateTarget = duplicateFixture
		.readText("project/main.tex")
		.replace("\\label{sec:results}", "\\label{sec:intro}");
	duplicateFixture.write("project/main.tex", duplicateTarget);
	const before = snapshot(duplicateFixture);
	await assert.rejects(
		() => duplicateFixture.apply({ action: "translate", content: EN_DOC }),
		(error: { code?: string; details?: { reason?: string; errors?: { code: string }[] } }) =>
			error.code === "CONFLICT" &&
			error.details?.reason === "translation_merged_invariants_violated" &&
			Array.isArray(error.details?.errors) &&
			error.details.errors.some((item) => item.code === "LABEL_DUPLICATE"),
	);
	assert.deepEqual(snapshot(duplicateFixture), before);
});

test("stage3 translation whitespace: pure line-wrap edits are not manual/stale and survive idempotent incremental translate", async (t) => {
	const h = await translatedFixture(t);
	const wrappedTarget = EN_DOC.replace(
		"We report total energy $E = mc^2$ and the value 42 in this section.",
		"We report total energy $E = mc^2$\nand the value 42 in this section.",
	);
	h.write("project/main.tex", wrappedTarget);
	const result = await h.apply({ action: "translate" });
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	assert.equal(statusFor(result.data.entries, "sec-001"), "fresh");
	assert.equal(statusFor(ledgerOf(h).entries, "sec-001"), "translated");
	assert.equal(h.readText("project/main.tex"), wrappedTarget);
	assert.equal(ledgerOf(h).translatedSha256, `sha256:${sha256(wrappedTarget)}`);
	const check = await h.apply({ action: "translate_check" });
	assert.equal(check.ok, true, JSON.stringify(check));
	if (check.ok) {
		assert.equal(statusFor(check.data.entries, "sec-001"), "fresh");
		assert.equal(check.data.report.ledger.drift.length, 0);
	}
});

test("stage3 translation ledger: new statuses require v2 and sha256 format is validated", async (t) => {
	const h = await translatedFixture(t);
	// An incremental update with manual target edit writes v2.
	h.write("project/main.tex", EN_DOC.replace(EN_SEC2, EN_SEC2_MANUAL));
	const manual = await h.apply({ action: "translate" });
	assert.equal(manual.ok, true, JSON.stringify(manual));
	const ledgerV2 = ledgerOf(h);
	assert.equal(ledgerV2.schemaVersion, "pg-translation-ledger-2");
	assert.equal(statusFor(ledgerV2.entries, "sec-002"), "manual");

	const targetBefore = h.readText("project/main.tex");
	const ledgerPath = join(h.root, "project/translation/ledger.json");
	const raw = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
	raw.sourceSha256 = "not-a-sha256";
	writeFileSync(ledgerPath, `${JSON.stringify(raw, null, 2)}\n`);
	await assert.rejects(
		() => h.apply({ action: "translate", content: EN_DOC }),
		(error: { code?: string }) => error.code === "STATE_CORRUPT",
	);
	assert.equal(h.readText("project/main.tex"), targetBefore);

	// New status under legacy v1 schema is rejected as corrupt.
	const ledgerV1 = {
		...raw,
		schemaVersion: "pg-translation-ledger-1",
		sourceSha256: `sha256:${sha256(ledgerV2.entries[0]?.source ?? "")}`,
		translatedSha256: `sha256:${sha256(ledgerV2.entries[0]?.target ?? "")}`,
	};
	writeFileSync(ledgerPath, `${JSON.stringify(ledgerV1, null, 2)}\n`);
	await assert.rejects(
		() => h.apply({ action: "translate", content: EN_DOC }),
		(error: { code?: string }) => error.code === "STATE_CORRUPT",
	);
	assert.equal(h.readText("project/main.tex"), targetBefore);
});

test("stage3 translation terms: required glossary term missing raises error with zero writes", async (t) => {
	const h = fixture(t, { withTarget: false });
	const before = snapshot(h);
	await assert.rejects(
		() =>
			h.apply({
				action: "translate",
				content: EN_DOC,
				glossary: [{ sourceTerm: "能量", targetTerm: "energie", required: true }],
			}),
		(error: { code?: string; details?: { reason?: string; errors?: { code: string; severity: string }[] } }) =>
			error.code === "CONFLICT" &&
			error.details?.reason === "translation_invariants_violated" &&
			Array.isArray(error.details?.errors) &&
			error.details.errors.some((item) => item.code === "GLOSSARY_TERM_MISSING" && item.severity === "error"),
	);
	assert.deepEqual(snapshot(h), before);

	const optionalFixture = fixture(t, { withTarget: false });
	const optional = await optionalFixture.apply({
		action: "translate",
		content: EN_DOC,
		glossary: [{ sourceTerm: "能量", targetTerm: "energie", required: false }],
	});
	assert.equal(optional.ok, true, JSON.stringify(optional));
	if (optional.ok) {
		assert.ok(
			optional.data.warnings.some(
				(warning: string) => warning.includes("GLOSSARY_TERM_MISSING") || warning.includes("glossary term missing"),
			),
		);
	}
});

test("stage3 translation whitespace: CJK line wrap stays fresh without false stale/conflict", async (t) => {
	const h = await translatedFixture(t);
	const zhWrapped = ZH_DOC.replace("我们在本节报告总能量", "我们在本节报告总能\n量");
	h.write("project/main.zh.tex", zhWrapped);
	const targetBefore = h.readText("project/main.tex");
	const result = await h.apply({ action: "translate" });
	assert.equal(result.ok, true, JSON.stringify(result));
	if (!result.ok) return;
	assert.equal(statusFor(result.data.entries, "sec-001"), "fresh");
	assert.equal(result.data.conflicts.length, 0);
	assert.equal(h.readText("project/main.tex"), targetBefore);
});

test("stage3 translation tables: swapped numeric cells fail table structure invariant", () => {
	const source = "\\begin{tabular}{cc}\n1 & 2 \\\\\n3 & 4\n\\end{tabular}\n";
	const swapped = "\\begin{tabular}{cc}\n4 & 3 \\\\\n2 & 1\n\\end{tabular}\n";
	const result = checkTranslationInvariants({ sourceTex: source, translatedTex: swapped });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.data.ok, false);
	assert.ok(result.data.findings.some((item) => item.code === "TABLE_STRUCTURE_MISMATCH"));
});
