import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import { FileSummary } from "../src/interactive/file-summary.ts";
import { summarizeExtensionTool, summarizeResult } from "../src/interactive/tool-view.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "phase1-cli-tools-"));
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

async function visionHost(fx: ReturnType<typeof fixture>, input: ("text" | "image")[]) {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({ models: [{ id: "vision", contextWindow: 8192, maxTokens: 2048, input }] });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "vision");
	assert.ok(model);
	return fx.open({ session: { modelRuntime, model, thinkingLevel: "off" } });
}

test("grep centers long hit lines at file:line:column with bounded ellipses and reports large-file skip", async (t) => {
	const fx = fixture(t);
	const csv = join(fx.work, "wide.csv");
	const prefix = "a,".repeat(440); // magnetization starts at 0-based index 880 -> column 881
	const line = `${prefix}magnetization=0.75,${"z".repeat(400)}`;
	writeFileSync(csv, `${line}\n`, "utf8");
	const big = join(fx.work, "huge.log");
	const bigText = `header\n${"y".repeat(1_150_000)}\nconvergence=failed\n`;
	writeFileSync(big, bigText, "utf8");
	const runtime = await fx.open();

	const hit = await runtime.executeTool("grep", { path: "work/wide.csv", pattern: "magnetization=0.75" });
	assert.notEqual(hit.isError, true, JSON.stringify(hit));
	const hitText = hit.content.map((block) => block.text).join("\n");
	assert.match(hitText, /wide\.csv:1:881: /);
	assert.match(hitText, /…[^\n]*magnetization=0\.75[^\n]*…/);
	const hitDetails = hit.details as Record<string, unknown>;
	assert.equal(hitDetails.complete, true);
	assert.equal((hitDetails.counts as Record<string, unknown>).matches, 1);

	const skipped = await runtime.executeTool("grep", { path: "work", pattern: "convergence" });
	assert.notEqual(skipped.isError, true, JSON.stringify(skipped));
	const skippedText = skipped.content.map((block) => block.text).join("\n");
	assert.match(skippedText, /skipped large file: work\/huge\.log \(1\d{6} bytes > 1048576 byte limit\)/);
	assert.match(skippedText, /search skipped/i);
	assert.doesNotMatch(skippedText, /^\(no matches\)$/);
	const skipDetails = skipped.details as {
		complete?: boolean;
		reason?: string | null;
		skipped?: { path?: string; reason?: string; size?: number }[];
		counts?: { matches?: number; skipped?: number; returned?: number };
	};
	assert.equal(skipDetails.complete, false);
	assert.equal(skipDetails.reason, "skipped");
	assert.equal(skipDetails.counts?.matches, 0);
	assert.equal(skipDetails.counts?.skipped, 1);
	assert.ok(
		skipDetails.skipped?.some(
			(item) => item.path === "work/huge.log" && item.reason === "large-file" && (item.size ?? 0) > 1024 * 1024,
		),
	);

	const readTail = await runtime.executeTool("read", { path: "work/huge.log", tail: 1 });
	assert.notEqual(readTail.isError, true, JSON.stringify(readTail));
	assert.match(readTail.content.map((block) => block.text).join(""), /convergence=failed/);

	const missing = await runtime.executeTool("grep", { path: "work/wide.csv", pattern: "NO_SUCH_TOKEN" });
	assert.notEqual(missing.isError, true, JSON.stringify(missing));
	assert.equal(missing.content.map((block) => block.text).join(""), "(no matches)");
	const missingDetails = missing.details as { complete?: boolean; counts?: { matches?: number; returned?: number } };
	assert.equal(missingDetails.complete, true);
	assert.equal(missingDetails.counts?.matches, 0);
	assert.equal(missingDetails.counts?.returned, 0);
});

test("find and ls support continuation; find resumes past 5000 entries and ls paginates", async (t) => {
	const fx = fixture(t);
	const findRoot = join(fx.work, "findroot");
	mkdirSync(findRoot);
	for (let index = 0; index < 5001; index++) {
		mkdirSync(join(findRoot, `d${String(index).padStart(5, "0")}`));
	}
	const targetDir = join(findRoot, "z-target");
	mkdirSync(targetDir);
	writeFileSync(join(targetDir, "run42.dat"), "target");
	const lsRoot = join(fx.work, "lsroot");
	mkdirSync(lsRoot);
	for (const name of ["a", "b", "c", "d", "e"]) writeFileSync(join(lsRoot, name), name);
	const emptyRoot = join(fx.work, "emptyroot");
	mkdirSync(emptyRoot);
	const runtime = await fx.open();

	const first = await runtime.executeTool("find", { path: "work/findroot", pattern: "run42.dat" });
	assert.notEqual(first.isError, true, JSON.stringify(first));
	const firstDetails = first.details as {
		complete?: boolean;
		reason?: string;
		scannedEntries?: number;
		counts?: { scannedEntries?: number; returned?: number };
		nextOffset?: number;
		nextCursor?: string;
	};
	assert.equal(firstDetails.complete, false);
	assert.equal(firstDetails.reason, "entry-limit");
	assert.equal(firstDetails.scannedEntries, 5000);
	assert.equal(firstDetails.nextOffset, 5000);
	assert.equal(typeof firstDetails.nextCursor, "string");
	assert.match(first.content.map((block) => block.text).join(""), /Search limit reached/);
	assert.doesNotMatch(first.content.map((block) => block.text).join(""), /run42\.dat/);

	const resumed = await runtime.executeTool("find", {
		path: "work/findroot",
		pattern: "run42.dat",
		cursor: firstDetails.nextCursor,
	});
	assert.notEqual(resumed.isError, true, JSON.stringify(resumed));
	const resumedText = resumed.content.map((block) => block.text).join("\n");
	assert.match(resumedText, /z-target\/run42\.dat/);
	const resumedDetails = resumed.details as {
		complete?: boolean;
		scannedEntries?: number;
		counts?: { scannedEntries?: number; returned?: number };
	};
	assert.equal(resumedDetails.complete, true);
	assert.ok((resumedDetails.scannedEntries ?? 0) > 5000);
	assert.equal(resumedDetails.counts?.returned, 1);

	const resumedByOffset = await runtime.executeTool("find", {
		path: "work/findroot",
		pattern: "run42.dat",
		offset: firstDetails.nextOffset,
	});
	assert.match(resumedByOffset.content.map((block) => block.text).join("\n"), /z-target\/run42\.dat/);

	const page1 = await runtime.executeTool("ls", { path: "work/lsroot", limit: 2 });
	const page1Details = page1.details as {
		complete?: boolean;
		truncated?: boolean;
		listingEntries?: number;
		nextOffset?: number;
		nextCursor?: string;
		counts?: { returned?: number };
	};
	assert.equal(page1Details.counts?.returned, 2);
	assert.equal(page1Details.listingEntries, 2);
	assert.equal(page1Details.complete, false);
	assert.equal(page1Details.truncated, true);
	assert.equal(page1Details.nextOffset, 2);
	assert.equal(typeof page1Details.nextCursor, "string");
	const page1Names = page1.content
		.map((block) => block.text)
		.join("\n")
		.split("\n")
		.slice(0, 2);
	assert.deepEqual(page1Names, ["a", "b"]);

	const page2 = await runtime.executeTool("ls", { path: "work/lsroot", limit: 2, cursor: page1Details.nextCursor });
	const page2Details = page2.details as { listingEntries?: number; nextOffset?: number; nextCursor?: string };
	assert.equal(page2Details.listingEntries, 2);
	assert.deepEqual(
		page2.content
			.map((block) => block.text)
			.join("\n")
			.split("\n")
			.slice(0, 2),
		["c", "d"],
	);
	const page3 = await runtime.executeTool("ls", { path: "work/lsroot", limit: 2, offset: page2Details.nextOffset });
	const page3Details = page3.details as { complete?: boolean; listingEntries?: number; nextCursor?: string };
	assert.equal(page3Details.listingEntries, 1);
	assert.equal(page3Details.complete, true);
	assert.equal(page3Details.nextCursor, undefined);
	assert.match(page3.content.map((block) => block.text).join("\n"), /^e/);

	const empty = await runtime.executeTool("ls", { path: "work/emptyroot" });
	const emptyDetails = empty.details as {
		complete?: boolean;
		reason?: string | null;
		listingEntries?: number;
		counts?: { returned?: number; scannedEntries?: number; skipped?: number };
		skipped?: unknown[];
	};
	assert.equal(emptyDetails.complete, true);
	assert.equal(emptyDetails.reason, null);
	assert.equal(emptyDetails.listingEntries, 0);
	assert.equal(emptyDetails.counts?.returned, 0);
	assert.equal(emptyDetails.counts?.scannedEntries, 0);
	assert.deepEqual(emptyDetails.skipped, []);

	// Explicit ignore rules are classified rather than silently disappearing.
	const ignored = await runtime.executeTool("grep", { path: "work/findroot", pattern: "needle" });
	const ignoredDetails = ignored.details as { skipped?: { reason?: string }[]; counts?: { skipped?: number } };
	assert.equal(ignoredDetails.counts?.skipped, 0);
	symlinkSync(join(fx.root, "outside"), join(lsRoot, "link"));
	mkdirSync(join(lsRoot, ".git"));
	mkdirSync(join(lsRoot, "node_modules"));
	const filtered = await runtime.executeTool("ls", { path: "work/lsroot" });
	const filteredDetails = filtered.details as { skipped?: { reason?: string; path?: string }[] };
	const reasons = new Set((filteredDetails.skipped ?? []).map((item) => item.reason));
	assert.ok(reasons.has("symlink"));
	assert.ok(reasons.has("ignored-dir"));
});

test("tool-view summaries recognize new details and never render empty/no-match as one entry/file", () => {
	const summary = (name: string, result: Record<string, unknown>, args: Record<string, unknown> = {}): string =>
		summarizeResult(name, result as never, args);

	const scan = { schemaVersion: "pg-legacy-references-1", partial: true, skippedCount: 1 };
	assert.match(
		summarizeExtensionTool("workflow_read", { content: [], details: { result: scan } }),
		/Partial.*1 reference skipped.*shared files/,
	);
	assert.equal(summary("read", { content: [{ type: "image" }], details: { format: "image" } }), "image");
	const unsupported = summary("read", {
		content: [{ type: "text", text: "Image file [image/png]" }],
		details: { format: "image", imageUnsupportedByModel: true },
	});
	assert.match(unsupported, /image/);
	assert.match(unsupported, /unsupported/);
	const more = summary("read", {
		content: [{ type: "text", text: "a\nb\n…[read: lines 1-2 of 10; next offset=3]" }],
		details: { truncated: true, hasMore: true, nextOffset: 3 },
	});
	assert.match(more, /more/i);

	assert.equal(
		summary("edit", {
			content: [{ type: "text", text: "Edited" }],
			details: { diff: "-1 old\n+1 new", diffTruncated: true, diffStats: { added: 1, removed: 1 } },
		}),
		"+1 −1 · truncated",
	);

	const bashSummary = summary("bash", {
		content: [{ type: "text", text: "exit=0\n..." }],
		details: {
			truncated: true,
			fullOutputPath: "/w/.tmp/physgo-bash-1.log",
			scientificFailure: true,
			warning: "exit=0 warning",
		},
	});
	assert.match(bashSummary, /truncated/);
	assert.match(bashSummary, /\.tmp\/physgo-bash-1\.log/);
	assert.match(bashSummary, /warning/);

	assert.equal(
		summary("ls", {
			content: [{ type: "text", text: "(no matches)" }],
			details: { complete: true, reason: null, counts: { returned: 0, skipped: 0 }, skipped: [] },
		}),
		"Empty",
	);
	assert.equal(
		summary("grep", {
			content: [{ type: "text", text: "(no matches)" }],
			details: {
				complete: true,
				reason: null,
				counts: { matches: 0, files: 0, returned: 0, skipped: 0 },
				skipped: [],
			},
		}),
		"No matches",
	);
	assert.equal(
		summary("find", {
			content: [{ type: "text", text: "(no matches)" }],
			details: { complete: true, reason: null, counts: { returned: 0, skipped: 0 }, skipped: [] },
		}),
		"No files",
	);
	const skippedGrep = summary("grep", {
		content: [
			{
				type: "text",
				text: "(no matches in searched entries; skipped or unreadable entries remain)\n[search skipped: 1 entries (large-file=1)]",
			},
		],
		details: {
			complete: false,
			reason: "skipped",
			truncated: false,
			counts: { matches: 0, files: 0, returned: 0, skipped: 1, skippedByReason: { "large-file": 1 } },
			skipped: [{ path: "work/huge.log", reason: "large-file", size: 1_200_000 }],
		},
	});
	assert.match(skippedGrep, /No matches/);
	assert.match(skippedGrep, /skipped/);
	assert.match(skippedGrep, /large-file/);
	assert.doesNotMatch(skippedGrep, /1 match/);

	const truncatedFind = summary("find", {
		content: [{ type: "text", text: "(no matches in searched range; search incomplete)" }],
		details: {
			complete: false,
			reason: "entry-limit",
			truncated: true,
			scannedEntries: 5000,
			nextOffset: 5000,
			counts: { returned: 0, skipped: 0 },
			skipped: [],
		},
	});
	assert.match(truncatedFind, /No files/);
	assert.match(truncatedFind, /limit reached/);
	assert.match(truncatedFind, /next offset=5000/);

	// Legacy upstream text formats remain recognized.
	assert.equal(summary("grep", { content: [{ type: "text", text: "No matches found" }] }), "No matches");
	assert.equal(summary("find", { content: [{ type: "text", text: "No files found matching pattern" }] }), "No files");
	assert.equal(summary("ls", { content: [{ type: "text", text: "(empty directory)" }] }), "Empty");
});

test("runtime read delivers image blocks only for a vision model and keeps text-only models unsupported", async (t) => {
	const fx = fixture(t);
	const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZKJ0AAAAASUVORK5CYII=";
	writeFileSync(join(fx.work, "pixel.png"), Buffer.from(pixel, "base64"));
	const vision = await visionHost(fx, ["text", "image"]);
	const supported = await vision.executeTool("read", { path: "work/pixel.png" });
	assert.notEqual(supported.isError, true, JSON.stringify(supported));
	const image = supported.content.find((block) => block.type === "image");
	assert.ok(image && image.type === "image");
	assert.equal(image.mimeType, "image/png");
	assert.equal(image.data, pixel);
	assert.equal(
		supported.content.some((block) => block.type === "text" && block.text.length > 0),
		true,
	);
	assert.ok(!supported.content.some((block) => block.type === "text" && block.text.includes("iVBOR")));

	const textOnly = await visionHost(fx, ["text"]);
	const unsupported = await textOnly.executeTool("read", { path: "work/pixel.png" });
	assert.notEqual(unsupported.isError, true, JSON.stringify(unsupported));
	assert.equal(
		unsupported.content.some((block) => block.type === "image"),
		false,
	);
	assert.equal((unsupported.details as { imageUnsupportedByModel?: boolean }).imageUnsupportedByModel, true);
	assert.match(JSON.stringify(unsupported.content), /image|vision|模型|vision/i);
});

test("find cursors bind the query and visited directories while allowing a new page size", async (t) => {
	const fx = fixture(t);
	const runs = join(fx.work, "series", "runs");
	mkdirSync(runs, { recursive: true });
	for (const name of ["01.dat", "02.dat", "03.dat", "04.dat"]) writeFileSync(join(runs, name), name);
	const runtime = await fx.open();
	const query = { path: "work/series", pattern: "*.dat", limit: 2 };
	const start = async () => {
		const page = await runtime.executeTool("find", query);
		const { nextCursor } = page.details as { nextCursor?: string };
		assert.ok(nextCursor);
		return nextCursor;
	};
	const resume = async (cursor: string, pattern = query.pattern) =>
		runtime.executeTool("find", { ...query, cursor, pattern, limit: 4 });
	const expired = async (cursor: string, pattern?: string) => {
		const result = await resume(cursor, pattern);
		assert.equal(result.isError, true);
		assert.match(result.content.map((part) => part.text).join(""), /restart without cursor or offset/i);
	};
	const cursor = await start();
	const rest = await resume(cursor);
	assert.equal((rest.details as { complete: boolean }).complete, true);
	assert.equal(rest.content[0]?.text, "work/series/runs/03.dat\nwork/series/runs/04.dat");
	await expired(cursor, "*.in");
	writeFileSync(join(runs, "00.dat"), "new");
	await expired(cursor);
	const afterInsert = await start();
	rmSync(join(runs, "01.dat"));
	await expired(afterInsert);
});

test("grep continuation resumes inside a file and never reports complete before all hits are returned", async (t) => {
	const fx = fixture(t);
	const hitsDir = join(fx.work, "grep-cont");
	mkdirSync(hitsDir);
	writeFileSync(join(hitsDir, "hits.txt"), Array.from({ length: 8 }, (_, i) => `hit ${i}`).join("\n") + "\n");
	writeFileSync(join(hitsDir, "other.txt"), "hit other\n");
	const runtime = await fx.open();
	const collect = async (path: string, limit: number, context = 0) => {
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const result = await runtime.executeTool("grep", {
				path,
				pattern: "hit",
				limit,
				context,
				...(cursor ? { cursor } : {}),
			});
			assert.notEqual(result.isError, true, JSON.stringify(result));
			const text = result.content.map((block) => block.text).join("\n");
			seen.push(...text.split("\n").filter((line) => /hit(?: \d+| other)/.test(line)));
			const details = result.details as { complete?: boolean; nextCursor?: string };
			if (details.complete) return { seen, lastComplete: true, pages: page + 1 };
			assert.ok(details.nextCursor, "incomplete page must expose nextCursor");
			cursor = details.nextCursor;
		}
		throw new Error("grep continuation did not terminate");
	};
	const single = await collect("work/grep-cont/hits.txt", 2);
	assert.equal(single.lastComplete, true);
	const singleHits = new Set(single.seen.flatMap((line) => line.match(/hit \d+/g) ?? []));
	assert.deepEqual([...singleHits].sort(), Array.from({ length: 8 }, (_, i) => `hit ${i}`).sort());
	const dir = await collect("work/grep-cont", 2);
	const dirHits = new Set(dir.seen.flatMap((line) => line.match(/hit (?:\d+|other)/g) ?? []));
	assert.equal(dirHits.size, 9);

	const query = { path: "work/grep-cont/hits.txt", pattern: "hit", limit: 2 };
	const page = await runtime.executeTool("grep", query);
	const { nextCursor } = page.details as { nextCursor?: string };
	assert.ok(nextCursor);
	writeFileSync(join(hitsDir, "hits.txt"), "first\rhit changed\rlast\r");
	const changed = await runtime.executeTool("grep", { ...query, cursor: nextCursor });
	assert.equal(changed.isError, true);
	assert.match(changed.content.map((part) => part.text).join(""), /restart without cursor or offset/i);
	const fresh = await runtime.executeTool("grep", query);
	assert.equal(fresh.content[0]?.text, "hits.txt:2: hit changed");

	// The character cap can land inside the leading context of the next hit.
	const blocks = Array.from({ length: 8 }, (_, i) => [...Array(10).fill("x".repeat(600)), `hit ${i}`]);
	writeFileSync(join(hitsDir, "hits.txt"), blocks.flat().join("\n"));
	const withContext = await collect("work/grep-cont/hits.txt", 100, 10);
	assert.ok(withContext.pages > 1);
	assert.deepEqual(
		withContext.seen.map((line) => line.match(/hit \d+/)?.[0]),
		blocks.map((rows) => rows.at(-1)),
	);
});

test("ls and find expose continuation when character output limit truncates a page", async (t) => {
	const fx = fixture(t);
	const longDir = join(fx.work, "longnames");
	mkdirSync(longDir);
	for (let i = 0; i < 120; i++) writeFileSync(join(longDir, `${String(i).padStart(3, "0")}-${"x".repeat(230)}`), "x");
	const runtime = await fx.open();
	for (const [name, args] of [
		["ls", { path: "work/longnames", limit: 200 }],
		["find", { path: "work/longnames", pattern: "*", limit: 200 }],
	] as const) {
		const names: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const result = await runtime.executeTool(name, { ...args, ...(cursor ? { cursor } : {}) });
			assert.notEqual(result.isError, true, JSON.stringify(result));
			const text = result.content.map((block) => block.text).join("\n");
			names.push(...text.split("\n").filter((line) => line.includes("x".repeat(230))));
			const details = result.details as { complete?: boolean; nextCursor?: string };
			if (details.complete) {
				assert.equal(page > 0, true, `${name} should need continuation for long names`);
				break;
			}
			assert.ok(details.nextCursor, `${name} missing nextCursor`);
			cursor = details.nextCursor;
		}
		assert.equal(new Set(names).size, 120, name);
	}
});

test("runtime accepts large vision image blocks and reports unsupported models without reading oversized images", async (t) => {
	const fx = fixture(t);
	const big = Buffer.alloc(25 * 1024 * 1024);
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZKJ0AAAAASUVORK5CYII=",
		"base64",
	).copy(big);
	writeFileSync(join(fx.work, "big.png"), big);
	const huge = join(fx.work, "huge.png");
	writeFileSync(huge, big.subarray(0, 1024));
	// Sparse tail beyond the image read cap: magic only is needed for the unsupported branch.
	const { openSync, ftruncateSync, closeSync } = await import("node:fs");
	const fd = openSync(huge, "r+");
	ftruncateSync(fd, 65 * 1024 * 1024);
	closeSync(fd);
	const vision = await visionHost(fx, ["text", "image"]);
	const supported = await vision.executeTool("read", { path: "work/big.png" });
	assert.notEqual(supported.isError, true, JSON.stringify(supported));
	assert.ok(supported.content.some((block) => block.type === "image"));
	const textOnly = await visionHost(fx, ["text"]);
	const unsupported = await textOnly.executeTool("read", { path: "work/huge.png" });
	assert.notEqual(unsupported.isError, true, JSON.stringify(unsupported));
	assert.equal((unsupported.details as { imageUnsupportedByModel?: boolean }).imageUnsupportedByModel, true);
});

test("Turn files use verified net writes, excluding prior edits, reverted work, failures and scratch files", async (t) => {
	const fx = fixture(t);
	const host = await createRuntimeHost(fx.options);
	t.after(() => host.dispose());
	const { runtime, turnFiles } = host;
	assert.ok(turnFiles);
	const path = join(fx.work, "manuscript.tex");
	const prior = "uncommitted\ncoarse grid\n";
	writeFileSync(path, prior);
	turnFiles.start(runtime.session.id);
	const failed = await runtime.executeTool("edit", { path, oldText: "absent", newText: "ignored" });
	assert.equal(failed.isError, true);
	const write = async (name: string, content: string) => {
		const result = await runtime.executeTool("write", { path: name, content });
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.doesNotMatch(JSON.stringify(result), /uncommitted/);
	};
	await write(path, "uncommitted\nfine grid\n");
	const edit = await runtime.executeTool("edit", { path, oldText: "fine grid", newText: "not converged\nrecheck" });
	assert.notEqual(edit.isError, true, JSON.stringify(edit));
	assert.match((edit.details as { diff: string }).diff, /-2 fine grid/);
	await write(join(fx.work, "chart.png"), "image");
	await write(join(fx.cwd, ".tmp", "plot.py"), "scratch");
	const script = join(fx.work, "fit.py");
	writeFileSync(script, "start");
	await write(script, "draft");
	await write(script, "start");
	const late = turnFiles.capture(runtime.session.id, "late");
	const changes = turnFiles.finish();
	assert.deepEqual(changes, [{ path, before: prior, after: "uncommitted\nnot converged\nrecheck\n" }]);
	const copied: string[] = [];
	const card = new FileSummary(changes, { fg: (_, text) => text }, { requestRender() {} }, async (text) => {
		copied.push(text);
	});
	assert.deepEqual(card.render(50), ["", " ▸ manuscript.tex  +2 −1"]);
	const click = (y: number) =>
		card.handleMouse({
			type: "click",
			button: "left",
			x: 4,
			y,
			screenX: 4,
			screenY: y,
			width: 120,
			height: 3,
			ctrl: false,
			alt: false,
			shift: false,
		});
	assert.equal(click(0), undefined);
	assert.ok(click(1)?.handled);
	assert.equal(card.render(240)[2]?.trim(), path);
	assert.ok(click(2)?.handled);
	assert.deepEqual(copied, [path]);
	copied.length = 0;
	await card.choose(async (_title, choices) => choices[0]);
	assert.deepEqual(copied, [path]);
	turnFiles.start(runtime.session.id);
	late?.(script, null, "late");
	await write(path, "first");
	writeFileSync(path, "outside change");
	await write(path, "second");
	assert.deepEqual(turnFiles.finish(), [{ path }]);
});
