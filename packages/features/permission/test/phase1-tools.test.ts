import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { FeatureContext, ToolExecutionContext, ToolRegistration } from "@physgo/contracts";
import { createManagedBuiltinToolsFeature } from "../src/managed-tools.ts";
import { createPermissionService } from "../src/service.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../../.tmp/phase1-tools-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function makeHarness(prefix: string) {
	mkdirSync(TEST_ROOT, { recursive: true });
	const root = mkdtempSync(join(TEST_ROOT, `${prefix}-`));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [workspace, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	const permission = createPermissionService({
		workspaceCwd: workspace,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir },
		probeSandbox: () => ({ ok: true, message: "test" }),
	});
	const tools = new Map<string, ToolRegistration>();
	createManagedBuiltinToolsFeature(permission).register({
		tools: {
			register(tool: ToolRegistration) {
				tools.set(tool.name, tool);
				return () => {
					tools.delete(tool.name);
				};
			},
			list: () => [...tools.values()],
		},
	} as unknown as FeatureContext);
	const readContext: ToolExecutionContext = {
		toolCallId: "call-read",
		sessionId: "session-1",
		cwd: workspace,
		sandbox: { mode: "none", writableRoots: [] },
	};
	const writeContext: ToolExecutionContext = {
		toolCallId: "call-write",
		sessionId: "session-1",
		cwd: workspace,
		sandbox: {
			mode: "workspace-write",
			workspace: permission.snapshot.workspace ?? workspace,
			writableRoots: permission.snapshot.writableRoots,
		},
	};
	return { root, workspace, permission, tools, readContext, writeContext };
}

function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

test("edit preserves CRLF/BOM, rejects fuzzy NFKC matches, and reports hint/ambiguity/overlap context", async () => {
	const h = makeHarness("edit");
	try {
		const edit = h.tools.get("edit");
		assert.ok(edit);
		const file = join(h.workspace, "crlf.txt");
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		writeFileSync(file, Buffer.concat([bom, Buffer.from("line1\r\nvalue old\r\nline3\r\n", "utf8")]));
		const edited = await edit.execute(h.writeContext, {
			path: "crlf.txt",
			oldText: "line1\nvalue old",
			newText: "line1\nvalue new\nadded",
		});
		assert.equal(
			Buffer.from(readFileSync(file)).toString("utf8"),
			`${bom.toString("utf8")}line1\r\nvalue new\r\nadded\r\nline3\r\n`,
		);
		const diffText = (edited.details as { diff?: string }).diff ?? "";
		assert.match(diffText, /-2 value old/);
		assert.match(diffText, /\+2 value new/);

		const nfkc = join(h.workspace, "sup.txt");
		writeFileSync(nfkc, "x² = 1\nkeep\n", "utf8");
		await assert.rejects(
			async () => await edit.execute(h.writeContext, { path: "sup.txt", oldText: "x2 = 1", newText: "X = 1" }),
			(error: Error) => {
				assert.match(error.message, /occurrences: 0/);
				assert.match(error.message, /edit index: 0/);
				assert.match(error.message, /NFKC|superscript|full-width/i);
				assert.match(error.message, /line 1:/);
				assert.match(error.message, /re-read/i);
				return true;
			},
		);
		assert.equal(readFileSync(nfkc, "utf8"), "x² = 1\nkeep\n");

		const quotes = join(h.workspace, "quotes.txt");
		writeFileSync(quotes, "label = “alpha”\n", "utf8");
		await assert.rejects(
			async () =>
				await edit.execute(h.writeContext, { path: "quotes.txt", oldText: 'label = "alpha"', newText: "x" }),
			/curly-quote/,
		);
		assert.equal(readFileSync(quotes, "utf8"), "label = “alpha”\n");

		const spaces = join(h.workspace, "spaces.txt");
		writeFileSync(spaces, "alpha    beta\n", "utf8");
		await assert.rejects(
			async () => await edit.execute(h.writeContext, { path: "spaces.txt", oldText: "alpha beta", newText: "x" }),
			/whitespace difference/,
		);
		assert.equal(readFileSync(spaces, "utf8"), "alpha    beta\n");

		const ambiguous = join(h.workspace, "ambiguous.txt");
		writeFileSync(ambiguous, "alpha\nbeta\nalpha\n", "utf8");
		await assert.rejects(
			async () => await edit.execute(h.writeContext, { path: "ambiguous.txt", oldText: "alpha", newText: "x" }),
			(error: Error) => {
				assert.match(error.message, /not unique/);
				assert.match(error.message, /occurrences: 2/);
				assert.match(error.message, /candidate lines: 1, 3/);
				assert.match(error.message, /line 1:/);
				assert.match(error.message, /line 3:/);
				assert.match(error.message, /re-read/i);
				return true;
			},
		);
		assert.equal(readFileSync(ambiguous, "utf8"), "alpha\nbeta\nalpha\n");

		const overlap = join(h.workspace, "overlap.txt");
		writeFileSync(overlap, "abcdef\n", "utf8");
		await assert.rejects(
			async () =>
				await edit.execute(h.writeContext, {
					path: "overlap.txt",
					edits: [
						{ oldText: "abc", newText: "x" },
						{ oldText: "bcd", newText: "y" },
					],
				}),
			(error: Error) => {
				assert.match(error.message, /overlap/);
				assert.match(error.message, /edit indexes: 0, 1/);
				assert.match(error.message, /re-read/i);
				return true;
			},
		);
		assert.equal(readFileSync(overlap, "utf8"), "abcdef\n");

		await assert.rejects(
			async () =>
				await edit.execute(h.writeContext, {
					path: "overlap.txt",
					edits: [
						{ oldText: "abc", newText: "x" },
						{ oldText: "absent", newText: "y" },
					],
				}),
			/oldText not found/,
		);
		assert.equal(readFileSync(overlap, "utf8"), "abcdef\n");
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("read supports 65MiB sparse tail, PNG image capability split, invalid UTF-8 binary and CSV/TSV attributes", async () => {
	const h = makeHarness("read");
	try {
		const read = h.tools.get("read");
		assert.ok(read);

		const sparse = join(h.workspace, "sparse.log");
		writeFileSync(sparse, "header\n");
		truncateSync(sparse, 65 * 1024 * 1024);
		appendFileSync(sparse, "\nconvergence=failed\n");
		const tail = await read.execute(h.readContext, { path: "sparse.log", tail: 1 });
		const tailText = textOf(tail);
		assert.match(tailText, /convergence=failed/);
		assert.equal(tailText.includes("\u0000"), false);
		const tailDetails = tail.details as {
			bytes?: number;
			totalLines?: number;
			encoding?: string;
			lineEnding?: string;
			hasMore?: boolean;
			truncated?: boolean;
		};
		assert.equal(tailDetails.bytes, 65 * 1024 * 1024 + "\nconvergence=failed\n".length);
		assert.equal(tailDetails.totalLines, 3);
		assert.equal(tailDetails.encoding, "utf-8");
		assert.equal(tailDetails.lineEnding, "lf");
		assert.equal(tailDetails.hasMore, false);
		assert.equal(tailDetails.truncated, false);

		const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const pngBytes = Buffer.from(pngBase64, "base64");
		writeFileSync(join(h.workspace, "pixel.png"), pngBytes);
		const withImages = await read.execute({ ...h.readContext, modelSupportsImages: true }, { path: "pixel.png" });
		const imageBlocks = withImages.content.filter(
			(block) => (block as { type?: string }).type === "image",
		) as unknown as { type: string; mimeType: string; data: string }[];
		assert.equal(imageBlocks.length, 1);
		assert.equal(imageBlocks[0]!.mimeType, "image/png");
		assert.equal(imageBlocks[0]!.data, pngBase64);
		assert.match(textOf(withImages), /image\/png/);
		assert.equal(textOf(withImages).includes("\ufffd"), false);
		const imageDetails = withImages.details as { format?: string; mimeType?: string; bytes?: number };
		assert.equal(imageDetails.format, "image");
		assert.equal(imageDetails.mimeType, "image/png");
		assert.equal(imageDetails.bytes, pngBytes.length);

		const withoutImages = await read.execute({ ...h.readContext, modelSupportsImages: false }, { path: "pixel.png" });
		assert.equal(
			withoutImages.content.some((block) => (block as { type?: string }).type === "image"),
			false,
		);
		assert.match(textOf(withoutImages), /does not support image input|not attached/i);
		assert.equal((withoutImages.details as { imageUnsupportedByModel?: boolean }).imageUnsupportedByModel, true);

		const binary = join(h.workspace, "broken.bin");
		writeFileSync(binary, Buffer.from([0x00, 0x80, 0xff, 0x81, 0x41, 0x42]));
		const binaryResult = await read.execute(h.readContext, { path: "broken.bin" });
		const binaryText = textOf(binaryResult);
		assert.match(binaryText, /binary file/i);
		assert.match(binaryText, /cannot be decoded as UTF-8 text/i);
		assert.equal(binaryText.includes("\ufffd"), false);
		const binaryDetails = binaryResult.details as { format?: string; formatKnown?: boolean; encoding?: string };
		assert.equal(binaryDetails.format, "binary");
		assert.equal(binaryDetails.formatKnown, false);
		assert.equal(binaryDetails.encoding, "binary");

		const csv = join(h.workspace, "data.csv");
		writeFileSync(
			csv,
			Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from("name,energy\r\nrun1,7.5\r\nrun2,8.0\r\n", "utf8"),
			]),
		);
		const csvResult = await read.execute(h.readContext, { path: "data.csv" });
		const csvDetails = csvResult.details as {
			bytes?: number;
			encoding?: string;
			bom?: boolean;
			bomType?: string | null;
			lineEnding?: string;
			totalLines?: number;
			format?: string;
			delimiter?: string;
			header?: string[];
			columns?: string[];
			sample?: string[][];
		};
		assert.equal(csvDetails.bytes, readFileSync(csv).length);
		assert.equal(csvDetails.encoding, "utf-8");
		assert.equal(csvDetails.bom, true);
		assert.equal(csvDetails.bomType, "utf-8");
		assert.equal(csvDetails.lineEnding, "crlf");
		assert.equal(csvDetails.totalLines, 3);
		assert.equal(csvDetails.format, "csv");
		assert.equal(csvDetails.delimiter, ",");
		assert.deepEqual(csvDetails.header, ["name", "energy"]);
		assert.deepEqual(csvDetails.columns, ["name", "energy"]);
		assert.deepEqual(csvDetails.sample, [
			["run1", "7.5"],
			["run2", "8.0"],
		]);
		assert.equal(textOf(csvResult).includes("\uFEFF"), false);

		const tsv = join(h.workspace, "data.tsv");
		writeFileSync(tsv, "x\ty\n1\t2\n3\t4\n", "utf8");
		const tsvDetails = (await read.execute(h.readContext, { path: "data.tsv" })).details as {
			format?: string;
			header?: string[];
			sample?: string[][];
		};
		assert.equal(tsvDetails.format, "tsv");
		assert.deepEqual(tsvDetails.header, ["x", "y"]);
		assert.deepEqual(tsvDetails.sample, [
			["1", "2"],
			["3", "4"],
		]);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("read counts CR, LF and split CRLF consistently while edit preserves CR bytes", async () => {
	const h = makeHarness("read-cr");
	try {
		const read = h.tools.get("read");
		const edit = h.tools.get("edit");
		assert.ok(read);
		assert.ok(edit);
		const path = "records.txt";
		const file = join(h.workspace, path);
		for (const [ending, source] of [
			["lf", "a\nb\nc\n"],
			["crlf", "a\r\nb\r\nc\r\n"],
			["mixed", "x".repeat(256 * 1024 - 1) + "\r\nb\rc\r"],
			["cr", "a\rb\rc\r"],
		] as const) {
			writeFileSync(file, source);
			const tail = await read.execute(h.readContext, { path, tail: 1, lineNumbers: true });
			const details = tail.details as { lineEnding: string; totalLines: number };
			assert.equal(details.lineEnding, ending);
			assert.equal(details.totalLines, 3);
			assert.match(textOf(tail), /^3: c\n/);
		}
		const middle = await read.execute(h.readContext, { path, offset: 2, limit: 1 });
		assert.match(textOf(middle), /^b\n.*next offset=3/);
		await edit.execute(h.writeContext, { path, oldText: "b", newText: "更新" });
		assert.equal(readFileSync(file, "utf8"), "a\r更新\rc\r");
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("bash persists complete >100k log, warns on exit0 scientific failure markers, and avoids false positives", async () => {
	const h = makeHarness("bash");
	try {
		const bash = h.tools.get("bash");
		const read = h.tools.get("read");
		assert.ok(bash);
		assert.ok(read);
		const command = [
			"printf 'HEAD_SENTINEL\\n'",
			"i=0; while [ $i -lt 1500 ]; do printf '%0100d\\n' $i; i=$((i+1)); done",
			"printf 'MIDDLE_SENTINEL\\nLAST_SENTINEL\\n'",
		].join("; ");
		const big = await bash.execute(h.writeContext, { command });
		const bigBody = textOf(big);
		const bigDetails = big.details as {
			exitCode?: number | null;
			truncated?: boolean;
			fullOutputPath?: string;
			fullOutputBytes?: number;
			fullOutputLines?: number;
		};
		assert.equal(bigDetails.exitCode, 0);
		assert.equal(bigDetails.truncated, true);
		assert.ok(bigDetails.fullOutputPath);
		assert.ok(bigDetails.fullOutputPath.includes("/.tmp/physgo-bash-"));
		assert.ok(bigDetails.fullOutputPath.startsWith(h.workspace));
		assert.ok(existsSync(bigDetails.fullOutputPath));
		assert.ok((bigDetails.fullOutputBytes ?? 0) > 100_000);
		assert.ok((bigDetails.fullOutputLines ?? 0) > 1500);
		assert.match(bigBody, /HEAD_SENTINEL/);
		assert.match(bigBody, /LAST_SENTINEL/);
		assert.ok(bigBody.includes(bigDetails.fullOutputPath));
		const logTail = await read.execute(h.readContext, { path: bigDetails.fullOutputPath, tail: 3 });
		const logTailText = textOf(logTail);
		assert.match(logTailText, /MIDDLE_SENTINEL/);
		assert.match(logTailText, /LAST_SENTINEL/);
		const disk = readFileSync(bigDetails.fullOutputPath, "utf8");
		const body = (text: string) => text.replace(/\n…\[read: [^\n]*\]$/u, "");
		assert.equal(body(logTailText), disk.split("\n").slice(-4, -1).join("\n"));
		const lines: string[] = [];
		let page = await read.execute(h.readContext, { path: bigDetails.fullOutputPath });
		assert.equal((page.details as { truncated: boolean }).truncated, true);
		while (true) {
			const details = page.details as {
				startLine: number;
				endLine: number;
				totalLines: number;
				nextOffset?: number;
				truncated: boolean;
			};
			assert.equal(details.startLine, lines.length + 1);
			lines.push(...body(textOf(page)).split("\n"));
			assert.equal(details.endLine, lines.length);
			assert.equal(details.totalLines, bigDetails.fullOutputLines);
			if (!details.truncated) break;
			assert.equal(details.nextOffset, details.endLine + 1);
			assert.ok(details.endLine < details.totalLines);
			page = await read.execute(h.readContext, { path: bigDetails.fullOutputPath, offset: details.nextOffset });
		}
		const logFull = lines.join("\n") + "\n";
		assert.match(logFull, /MIDDLE_SENTINEL/);
		assert.equal(disk.includes("MIDDLE_SENTINEL"), true);
		assert.equal(logFull, disk);

		const nonzero = await bash.execute(h.writeContext, { command: "printf 'done\\n'; exit 37" });
		assert.notEqual(nonzero.isError, true);
		assert.equal((nonzero.details as { exitCode: number }).exitCode, 37);
		assert.match(textOf(nonzero), /^exit=37\ndone/);

		const failed = await bash.execute(h.writeContext, { command: "printf 'convergence=failed\\n'; exit 0" });
		const failedBody = textOf(failed);
		assert.match(failedBody, /warning/i);
		assert.match(failedBody, /convergence=failed/);
		const failedDetails = failed.details as {
			exitCode?: number | null;
			scientificFailure?: boolean;
			scientificFailureMarkers?: string[];
		};
		assert.equal(failedDetails.exitCode, 0);
		assert.equal(failedDetails.scientificFailure, true);
		assert.deepEqual(failedDetails.scientificFailureMarkers, ["convergence=failed"]);

		const negative = await bash.execute(h.writeContext, {
			command: "printf 'one check failed once but retried successfully\\n'; exit 0",
		});
		const negativeBody = textOf(negative);
		assert.equal(negativeBody.includes("warning"), false);
		assert.equal((negative.details as { scientificFailure?: boolean }).scientificFailure, undefined);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("scientific failure marker patterns cover non-convergence forms without false positives", async () => {
	const h = makeHarness("failure-patterns");
	try {
		const bash = h.tools.get("bash");
		assert.ok(bash);
		const positive = [
			"did not converge",
			"failed to converge",
			"not converged",
			"converged: false",
			"converged: no",
			"converged: 0",
			"convergence: failed",
			"convergence_status: not converged",
			"convergence_status=not_converged",
			"convergenceStatus=false",
		];
		for (const marker of positive) {
			const result = await bash.execute(h.writeContext, {
				command: `printf '%s\\n' ${JSON.stringify(marker)}; exit 0`,
			});
			const body = textOf(result);
			const details = result.details as {
				scientificFailure?: boolean;
				scientificFailureMarkers?: string[];
			};
			assert.equal(details.scientificFailure, true, marker);
			assert.match(body, /warning/iu, marker);
			assert.ok((details.scientificFailureMarkers ?? []).length > 0, marker);
		}
		const negative = [
			"one check failed once but retried successfully",
			"0 failed",
			"failed checks: 0",
			"converged = true",
			"convergence = true",
			"convergence_status: converged",
			"convergence failed checks: 0",
		];
		for (const marker of negative) {
			const result = await bash.execute(h.writeContext, {
				command: `printf '%s\\n' ${JSON.stringify(marker)}; exit 0`,
			});
			const body = textOf(result);
			const details = result.details as { scientificFailure?: boolean };
			assert.equal(details.scientificFailure, undefined, marker);
			assert.equal(body.includes("warning"), false, marker);
		}
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("write auto-creates workspace .tmp at 0700 on first use and refuses symlinked .tmp", async () => {
	const h = makeHarness("tmp-auto");
	try {
		const write = h.tools.get("write");
		assert.ok(write);
		const tmpDir = join(h.workspace, ".tmp");
		assert.equal(existsSync(tmpDir), false);
		const result = await write.execute(h.writeContext, {
			path: ".tmp/calc.py",
			content: "print(1)\n",
		});
		assert.match(textOf(result), /Wrote \d+ bytes to \.tmp\/calc\.py/u);
		const details = result.details as { path?: string; existed?: boolean };
		const target = join(tmpDir, "calc.py");
		assert.equal(details.path, target);
		assert.equal(details.existed, false);
		assert.equal(readFileSync(target, "utf8"), "print(1)\n");
		assert.equal(statSync(tmpDir).mode & 0o777, 0o700);
		await assert.rejects(
			async () => await write.execute(h.writeContext, { path: ".tmp/nested/x.txt", content: "x" }),
			/ENOENT|no such file/iu,
		);
		assert.equal(existsSync(join(tmpDir, "nested")), false);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}

	const outsideHarness = makeHarness("tmp-symlink-outside");
	try {
		const write = outsideHarness.tools.get("write");
		assert.ok(write);
		const externalDir = join(outsideHarness.root, "external");
		mkdirSync(externalDir);
		writeFileSync(join(externalDir, "calc.py"), "ORIGINAL", "utf8");
		symlinkSync(externalDir, join(outsideHarness.workspace, ".tmp"));
		await assert.rejects(
			async () => await write.execute(outsideHarness.writeContext, { path: ".tmp/calc.py", content: "OVERWRITE" }),
			/symlink|traverse/iu,
		);
		assert.equal(readFileSync(join(externalDir, "calc.py"), "utf8"), "ORIGINAL");
		assert.equal(existsSync(join(externalDir, "other.txt")), false);
	} finally {
		rmSync(outsideHarness.root, { recursive: true, force: true });
	}

	const insideHarness = makeHarness("tmp-symlink-inside");
	try {
		const write = insideHarness.tools.get("write");
		assert.ok(write);
		const realDir = join(insideHarness.workspace, "real");
		mkdirSync(realDir);
		symlinkSync(realDir, join(insideHarness.workspace, ".tmp"));
		await assert.rejects(
			async () => await write.execute(insideHarness.writeContext, { path: ".tmp/calc.py", content: "x" }),
			/\.tmp is a symlink|not a real directory|symlink/iu,
		);
		assert.equal(existsSync(join(realDir, "calc.py")), false);
	} finally {
		rmSync(insideHarness.root, { recursive: true, force: true });
	}
});
