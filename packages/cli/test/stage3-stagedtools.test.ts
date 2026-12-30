import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-cli-tools-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const work = join(cwd, "work");
	mkdirSync(work);
	const options: RuntimeHostOptions = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		productTools: true,
		probeSandbox: () => ({ ok: false, message: "unavailable" }),
		questionPort: {
			async ask({ requestId }) {
				return { requestId, status: "cancelled" };
			},
		},
		decisionPort: {
			async request({ requestId }) {
				return { requestId, action: "deny" };
			},
		},
	};
	t.after(() => rmSync(root, { recursive: true, force: true }));
	async function open(overrides: Partial<RuntimeHostOptions> = {}) {
		const host = await createRuntimeHost({ ...options, ...overrides });
		t.after(() => host.dispose());
		return host.runtime;
	}
	return { root, cwd, work, agentDir, options, open };
}

test("stage3 grep context and find long paths mark emit truncation without breaking hit format", async (t) => {
	const fx = fixture(t);
	const contextFile = join(fx.work, "long-context.txt");
	writeFileSync(contextFile, `${"a".repeat(1500)}\nneedle here\nafter\n`);
	const deepRoot = join(fx.work, "deep");
	mkdirSync(deepRoot);
	let deepDir = deepRoot;
	for (let index = 0; index < 3; index++) {
		const segment = `d${index}-${"x".repeat(195)}`;
		deepDir = join(deepDir, segment);
		mkdirSync(deepDir);
	}
	writeFileSync(join(deepDir, "target.txt"), "target");
	const longName = `${"n".repeat(240)}.txt`;
	writeFileSync(join(fx.work, longName), "short listing name");
	const runtime = await fx.open();

	const hit = await runtime.executeTool("grep", {
		path: "work/long-context.txt",
		pattern: "needle",
		context: 1,
	});
	assert.notEqual(hit.isError, true, JSON.stringify(hit));
	const hitText = hit.content.map((block) => block.text).join("\n");
	assert.match(hitText, /long-context\.txt:2: needle here/u);
	assert.match(hitText, /long-context\.txt-1- a+…\[truncated: \d+ omitted\]/u);

	const found = await runtime.executeTool("find", { path: "work/deep", pattern: "*.txt" });
	assert.notEqual(found.isError, true, JSON.stringify(found));
	const foundText = found.content.map((block) => block.text).join("\n");
	assert.match(foundText, /^work\/deep\/d0-/u);
	assert.match(foundText, /…\[truncated: \d+ omitted\]/u);
	const foundDetails = found.details as {
		complete?: boolean;
		counts?: { returned?: number };
	};
	assert.equal(foundDetails.complete, true);
	assert.equal(foundDetails.counts?.returned, 1);

	const listed = await runtime.executeTool("ls", { path: "work" });
	assert.notEqual(listed.isError, true, JSON.stringify(listed));
	const listedText = listed.content.map((block) => block.text).join("\n");
	assert.ok(listedText.includes(longName));
	assert.equal(listedText.includes("…[truncated:"), false);
});

test("stage3 runtime read footers expose path/lines and PDF fallback is explicitly UNVERIFIED", async (t) => {
	const fx = fixture(t);
	const linesFile = join(fx.work, "lines.txt");
	writeFileSync(linesFile, "one\ntwo\nthree\nfour\n");
	const pdfFile = join(fx.work, "paper.pdf");
	writeFileSync(pdfFile, "%PDF-1.4\n%stage3 pdf fixture\n");
	const runtime = await fx.open();

	const ranged = await runtime.executeTool("read", { path: "work/lines.txt", offset: 2, limit: 2 });
	assert.notEqual(ranged.isError, true, JSON.stringify(ranged));
	const rangedText = ranged.content.map((block) => block.text).join("");
	assert.match(rangedText, /two\nthree/u);
	assert.ok(rangedText.includes(`…[read: ${linesFile}; lines 2-3 of 4; next offset=4]`));

	const numbered = await runtime.executeTool("read", { path: "work/lines.txt", lineNumbers: true });
	assert.notEqual(numbered.isError, true, JSON.stringify(numbered));
	const numberedText = numbered.content.map((block) => block.text).join("");
	assert.match(numberedText, /^1: one\n2: two\n3: three\n4: four\n/u);
	assert.ok(numberedText.includes(`…[read: ${linesFile}; lines 1-4 of 4]`));

	const pdf = await runtime.executeTool("read", { path: "work/paper.pdf" });
	assert.notEqual(pdf.isError, true, JSON.stringify(pdf));
	const pdfText = pdf.content.map((block) => block.text).join("");
	assert.match(pdfText, /PDF text unavailable\/unverified; page content UNVERIFIED; manual: \/usr\/bin\/pdftotext/u);
	assert.doesNotMatch(pdfText, /format unknown/iu);
	const pdfDetails = pdf.details as {
		format?: string;
		formatKnown?: boolean;
		pageContentUnverified?: boolean;
		pdfTextExtracted?: boolean;
	};
	assert.equal(pdfDetails.format, "pdf");
	assert.equal(pdfDetails.formatKnown, true);
	assert.equal(pdfDetails.pageContentUnverified, true);
	assert.equal(pdfDetails.pdfTextExtracted, false);
});
