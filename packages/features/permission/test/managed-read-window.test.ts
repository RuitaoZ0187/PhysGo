import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
	FeatureContext,
	SessionPort,
	ToolExecutionContext,
	ToolRegistration,
	ToolResult,
} from "@physgo/contracts";
import { createManagedBuiltinToolsFeature } from "../src/managed-tools.ts";
import { createPermissionService } from "../src/service.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../../.tmp/managed-read-window-tests-${process.pid}/`, import.meta.url));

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
	const auditEvents: Array<{ customType: string; data: unknown }> = [];
	const sessionSink = {
		appendCustomEntry(customType: string, data?: unknown) {
			auditEvents.push({ customType, data });
		},
	};
	const tools = new Map<string, ToolRegistration>();
	createManagedBuiltinToolsFeature(permission, { session: sessionSink as unknown as SessionPort }).register({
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
	const bashContext: ToolExecutionContext = {
		toolCallId: "call-bash",
		sessionId: "session-1",
		cwd: workspace,
		sandbox: {
			mode: "workspace-write",
			workspace: permission.snapshot.workspace ?? workspace,
			writableRoots: permission.snapshot.writableRoots,
		},
	};
	return { root, workspace, permission, tools, readContext, bashContext, auditEvents };
}

function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

function processMarkerAlive(marker: string): boolean {
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/u.test(entry)) continue;
		try {
			const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ");
			if (cmdline.includes(marker)) return true;
		} catch {
			// Process disappeared while scanning.
		}
	}
	return false;
}

test("managed read supports line ranges, tail, continuation and explicit empty/out-of-range results", async () => {
	const h = makeHarness("read-window");
	try {
		const file = join(h.workspace, "lines.txt");
		writeFileSync(file, Array.from({ length: 10 }, (_, index) => `line-${index + 1} α`).join("\n"), "utf8");
		const read = h.tools.get("read");
		assert.ok(read);

		const full = await read.execute(h.readContext, { path: "lines.txt" });
		assert.equal(textOf(full), Array.from({ length: 10 }, (_, index) => `line-${index + 1} α`).join("\n"));

		const middle = await read.execute(h.readContext, { path: "lines.txt", offset: 4, limit: 3 });
		const middleText = textOf(middle);
		assert.match(middleText, /line-4 α\nline-5 α\nline-6 α/);
		assert.match(middleText, /lines 4-6 of 10; next offset=7/);
		assert.equal((middle.details as { nextOffset?: number }).nextOffset, 7);
		assert.equal((middle.details as { hasMore?: boolean }).hasMore, true);

		const continued = await read.execute(h.readContext, {
			path: "lines.txt",
			offset: (middle.details as { nextOffset: number }).nextOffset,
			limit: 4,
		});
		assert.match(textOf(continued), /line-7 α\nline-8 α\nline-9 α\nline-10 α/);
		assert.match(textOf(continued), /lines 7-10 of 10/);
		assert.equal((continued.details as { hasMore?: boolean }).hasMore, false);

		const tail = await read.execute(h.readContext, { path: "lines.txt", tail: 2 });
		assert.match(textOf(tail), /line-9 α\nline-10 α/);
		assert.equal(textOf(tail).includes("line-8 α"), false);
		assert.match(textOf(tail), /lines 9-10 of 10/);

		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: "lines.txt", offset: 99 });
		}, /offset 99 is beyond the end of the file \(10 lines\)/);
		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: "lines.txt", tail: 2, offset: 1 });
		}, /tail cannot be combined with offset or limit/);
		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: "lines.txt", bogus: 1 });
		}, /unknown field: bogus/);
		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: "lines.txt", offset: 0 });
		}, /positive integer/);

		const emptyFile = join(h.workspace, "empty.txt");
		writeFileSync(emptyFile, "", "utf8");
		const empty = await read.execute(h.readContext, { path: "empty.txt" });
		assert.equal(textOf(empty), "");
		assert.equal((empty.details as { totalLines?: number }).totalLines, 0);
		assert.equal((empty.details as { bytes?: number }).bytes, 0);
		const emptyRange = await read.execute(h.readContext, { path: "empty.txt", offset: 1, limit: 5 });
		assert.match(textOf(emptyRange), /lines 0-0 of 0 \(empty file\)/);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed read bounds huge files/long lines with next-offset and truncation diagnostics", async () => {
	const h = makeHarness("read-bounds");
	try {
		const read = h.tools.get("read");
		assert.ok(read);
		const huge = join(h.workspace, "huge.txt");
		const hugeLines = Array.from(
			{ length: 4000 },
			(_, index) => `${String(index + 1).padStart(5, "0")} ${"x".repeat(90)}`,
		);
		writeFileSync(huge, hugeLines.join("\n"), "utf8");
		const first = await read.execute(h.readContext, { path: "huge.txt" });
		const firstText = textOf(first);
		assert.ok(Buffer.byteLength(firstText) < 16_300, `bounded read too large: ${firstText.length}`);
		assert.match(firstText, /…\[read: .*huge\.txt; lines 1-\d+ of 4000; next offset=\d+\]/);
		const details = first.details as {
			truncated?: boolean;
			hasMore?: boolean;
			nextOffset?: number;
			totalLines?: number;
		};
		assert.equal(details.truncated, true);
		assert.equal(details.hasMore, true);
		assert.equal(details.totalLines, 4000);
		assert.ok((details.nextOffset ?? 0) > 1);
		const nextLineText = textOf(
			await read.execute(h.readContext, { path: "huge.txt", offset: details.nextOffset, limit: 1 }),
		);
		const expectedPrefix = `${String(details.nextOffset).padStart(5, "0")} `;
		assert.match(nextLineText, new RegExp(`^${expectedPrefix}`));

		const longLine = join(h.workspace, "long-line.txt");
		writeFileSync(longLine, "z".repeat(250_000), "utf8");
		const long = await read.execute(h.readContext, { path: "long-line.txt", limit: 1 });
		const longText = textOf(long);
		assert.ok(longText.length < 200_300, `long line result too large: ${longText.length}`);
		assert.match(longText, /line 1 truncated at 200000 chars/);
		assert.match(longText, /next charOffset=200001/);
		assert.equal((long.details as { truncatedLine?: number }).truncatedLine, 1);
		assert.equal((long.details as { nextCharOffset?: number }).nextCharOffset, 200001);

		const unicode = join(h.workspace, "unicode.txt");
		writeFileSync(unicode, "第一行\n第二行\n第三行", "utf8");
		const selected = await read.execute(h.readContext, { path: "unicode.txt", offset: 2, limit: 2 });
		assert.match(textOf(selected), /^第二行\n第三行/);

		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: "/dev/zero" });
		}, /pseudo-filesystem/);
		await assert.rejects(async () => {
			await read.execute(h.readContext, { path: h.workspace });
		}, /regular file/);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed bash keeps exit, first error, tail and complete log when reducing long output", async () => {
	const h = makeHarness("bash-window");
	try {
		const bash = h.tools.get("bash");
		assert.ok(bash);
		const normal = await bash.execute(h.bashContext, { command: "printf 'hello\\n'" });
		assert.equal(textOf(normal), "exit=0\nhello\n");
		assert.equal((normal.details as { truncated?: boolean }).truncated, false);

		const command = [
			"printf 'ERROR_FIRST\\n'",
			"i=0; while [ $i -lt 1500 ]; do printf '%0100d\\n' 0; i=$((i+1)); done",
			"printf 'LAST_LINE\\n'",
			"exit 3",
		].join("; ");
		const result = await bash.execute(h.bashContext, { command });
		const body = textOf(result);
		assert.match(body, /^exit=3\nERROR_FIRST\n/);
		assert.match(
			body,
			/…\[output truncated: omitted \d+ chars; complete output saved to .*\.tmp\/physgo-bash-[^ ]+\.log \(\d+ bytes, \d+ lines\)\]/,
		);
		assert.ok(body.endsWith("LAST_LINE\n"));
		assert.ok(body.length <= 16_600, `bash output not bounded: ${body.length}`);
		const details = result.details as {
			exitCode?: number | null;
			truncated?: boolean;
			omittedChars?: number;
			fullOutputPath?: string;
			fullOutputBytes?: number;
			fullOutputLines?: number;
		};
		assert.equal(details.exitCode, 3);
		assert.equal(details.truncated, true);
		assert.ok((details.omittedChars ?? 0) > 0);
		assert.ok(details.fullOutputPath);
		assert.ok((details.fullOutputBytes ?? 0) > 100_000);
		assert.ok((details.fullOutputLines ?? 0) > 1500);
		assert.match(body, new RegExp(details.fullOutputPath!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

		const shortError = await bash.execute(h.bashContext, { command: "printf 'ERR\\n'; exit 7" });
		assert.equal(textOf(shortError), "exit=7\nERR\n");

		const nearLimit = await bash.execute(h.bashContext, {
			command: "i=0; while [ $i -lt 159 ]; do printf '%0100d' 0; i=$((i+1)); done",
		});
		const nearBody = textOf(nearLimit);
		assert.equal((nearLimit.details as { truncated?: boolean }).truncated, false);
		assert.equal(nearBody.includes("[output truncated:"), false);
		assert.equal(nearBody, "exit=0\n" + "0".repeat(15_900));

		const middle = await bash.execute(h.bashContext, {
			command:
				"head -c 35000 /dev/zero | tr '\\0' 0; echo; echo 'ERROR: solver residual 0.08'; head -c 35000 /dev/zero | tr '\\0' 1",
		});
		assert.match(textOf(middle), /first diagnostic at char 35002.*ERROR: solver residual 0\.08/);
		const mid = middle.details as { fullOutputPath: string; truncated: boolean };
		assert.equal(mid.truncated, true);
		assert.equal(
			readFileSync(mid.fullOutputPath, "utf8"),
			"0".repeat(35_000) + "\nERROR: solver residual 0.08\n" + "1".repeat(35_000),
		);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed read reports path/line-number footers and continues long lines with charOffset", async () => {
	const h = makeHarness("read-trace");
	try {
		const read = h.tools.get("read");
		assert.ok(read);
		const file = join(h.workspace, "trace.txt");
		writeFileSync(file, "alpha\nbeta\ngamma\ndelta\n", "utf8");

		const plain = textOf(await read.execute(h.readContext, { path: "trace.txt" }));
		assert.equal(plain, "alpha\nbeta\ngamma\ndelta\n");

		const numbered = await read.execute(h.readContext, { path: "trace.txt", lineNumbers: true });
		const numberedText = textOf(numbered);
		assert.match(numberedText, /^1: alpha\n2: beta\n3: gamma\n4: delta\n/u);
		assert.ok(numberedText.includes(`…[read: ${file}; lines 1-4 of 4]`));

		const ranged = await read.execute(h.readContext, {
			path: "trace.txt",
			offset: 2,
			limit: 2,
			lineNumbers: true,
		});
		const rangedText = textOf(ranged);
		assert.match(rangedText, /^2: beta\n3: gamma\n/u);
		assert.ok(rangedText.includes(`…[read: ${file}; lines 2-3 of 4; next offset=4]`));

		const longFile = join(h.workspace, "long-cont.txt");
		const first = "A".repeat(200_000);
		const second = "B".repeat(200_000);
		const third = "C".repeat(50_000);
		writeFileSync(longFile, `${first}${second}${third}`, "utf8");
		const stripFooter = (text: string): string => text.replace(/\n…\[read: [^\n]*\]$/u, "");

		const page1 = await read.execute(h.readContext, { path: "long-cont.txt", limit: 1 });
		const page1Text = textOf(page1);
		const page1Details = page1.details as {
			truncated?: boolean;
			truncatedLine?: number;
			nextCharOffset?: number;
		};
		assert.equal(page1Details.truncated, true);
		assert.equal(page1Details.truncatedLine, 1);
		assert.equal(page1Details.nextCharOffset, 200_001);
		assert.match(page1Text, /line 1 truncated at 200000 chars/u);
		assert.ok(
			page1Text.includes(
				`…[read: ${longFile}; lines 1-1 of 1; line 1 truncated at 200000 chars; next charOffset=200001]`,
			),
		);
		assert.equal(stripFooter(page1Text), first);

		const page2 = await read.execute(h.readContext, {
			path: "long-cont.txt",
			limit: 1,
			charOffset: page1Details.nextCharOffset,
		});
		const page2Text = textOf(page2);
		const page2Details = page2.details as { truncated?: boolean; nextCharOffset?: number };
		assert.equal(page2Details.truncated, true);
		assert.equal(page2Details.nextCharOffset, 400_001);
		assert.ok(page2Text.includes("next charOffset=400001"));
		assert.equal(stripFooter(page2Text), second);

		const page3 = await read.execute(h.readContext, {
			path: "long-cont.txt",
			limit: 1,
			charOffset: page2Details.nextCharOffset,
		});
		const page3Text = textOf(page3);
		const page3Details = page3.details as { truncated?: boolean; nextCharOffset?: number };
		assert.equal(page3Details.truncated, false);
		assert.equal(page3Details.nextCharOffset, undefined);
		assert.ok(page3Text.includes(`…[read: ${longFile}; lines 1-1 of 1]`));
		assert.equal(stripFooter(page3Text), third);

		await assert.rejects(
			async () => await read.execute(h.readContext, { path: "trace.txt", tail: 1, charOffset: 2 }),
			/charOffset cannot be combined with tail/u,
		);
		await assert.rejects(
			async () => await read.execute(h.readContext, { path: "trace.txt", charOffset: 0 }),
			/charOffset must be a positive integer/u,
		);
		await assert.rejects(
			async () => await read.execute(h.readContext, { path: "trace.txt", lineNumbers: "yes" }),
			/lineNumbers must be a boolean/u,
		);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed read preserves Unicode across default byte pages and explicit UTF-16 pages", async () => {
	const h = makeHarness("read-unicode");
	try {
		const read = h.tools.get("read");
		assert.ok(read);
		const path = "trace.txt";
		const line = `${"x".repeat(199_999)}𝜓END`;
		writeFileSync(join(h.workspace, path), `header\r\n${line}\r\nlast\r\n`);
		for (const range of [{ offset: 2, limit: 1 }, { tail: 2 }]) {
			const first = await read.execute(h.readContext, { path, ...range });
			const cursor = first.details as { truncatedLine: number; nextCharOffset: number };
			assert.equal(cursor.truncatedLine, 2);
			assert.equal(cursor.nextCharOffset, 200_000);
			assert.match(textOf(first), /line 2 truncated at 199999 chars; continue offset=2; next charOffset=200000/);
			const second = await read.execute(h.readContext, {
				path,
				offset: cursor.truncatedLine,
				limit: 1,
				charOffset: cursor.nextCharOffset,
			});
			const pages = [first, second].map((page) => Buffer.from(textOf(page).split("\n")[0]!).toString("utf8"));
			assert.equal(pages.join(""), line);
		}

		const saved = await read.execute(h.readContext, { path, offset: 2, limit: 1, charOffset: 200_001 });
		assert.equal(textOf(saved).split("\n")[0], "𝜓END");

		// The first byte window ends inside a symbol. Continuing without a count keeps the small budget.
		const log = `${"测".repeat(5_333)}🙂${"算".repeat(6_000)}`;
		writeFileSync(join(h.workspace, path), log);
		let charOffset: number | undefined;
		let restored = "";
		do {
			const page: ToolResult = await read.execute(h.readContext, { path, ...(charOffset ? { charOffset } : {}) });
			const body = textOf(page).split("\n")[0]!;
			assert.ok(body.length && Buffer.byteLength(body) <= 16_000);
			restored += Buffer.from(body).toString("utf8");
			charOffset = (page.details as { nextCharOffset?: number }).nextCharOffset;
			if (charOffset !== undefined) assert.equal(charOffset, restored.length + 1);
		} while (charOffset !== undefined);
		assert.equal(restored, log);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed read PDFs use managed bash pdftotext seam with UNVERIFIED page text or explicit unverified fallback", async () => {
	const h = makeHarness("read-pdf");
	try {
		const read = h.tools.get("read");
		assert.ok(read);
		const pdfName = "doc's file.pdf";
		const pdfPath = join(h.workspace, pdfName);
		writeFileSync(pdfPath, "%PDF-1.4\n%dummy pdf fixture\n", "utf8");

		const noSeam = await read.execute(h.readContext, { path: pdfName });
		const noSeamText = textOf(noSeam);
		assert.match(
			noSeamText,
			/PDF text unavailable\/unverified; page content UNVERIFIED; manual: \/usr\/bin\/pdftotext/u,
		);
		assert.match(noSeamText, /reason: managed bash executeTool seam is unavailable/u);
		assert.doesNotMatch(noSeamText, /format unknown/iu);
		const noSeamDetails = noSeam.details as {
			format?: string;
			formatKnown?: boolean;
			mimeType?: string;
			pageContentUnverified?: boolean;
			pdfTextExtracted?: boolean;
		};
		assert.equal(noSeamDetails.format, "pdf");
		assert.equal(noSeamDetails.formatKnown, true);
		assert.equal(noSeamDetails.mimeType, "application/pdf");
		assert.equal(noSeamDetails.pageContentUnverified, true);
		assert.equal(noSeamDetails.pdfTextExtracted, false);

		const commands: string[] = [];
		const seam: ToolExecutionContext["executeTool"] = async (name, args) => {
			assert.equal(name, "bash");
			commands.push((args as { command: string }).command);
			return {
				content: [{ type: "text", text: "exit=0\nPage one\fPage two" }],
				details: { exitCode: 0, output: "Page one\fPage two", truncated: false },
			} as unknown as ToolResult;
		};
		const ok = await read.execute({ ...h.readContext, executeTool: seam }, { path: pdfName, offset: 2, limit: 2 });
		const okText = textOf(ok);
		assert.equal(commands.length, 1);
		const expectedQuoted = `'${pdfPath.replace(/'/g, "'\\''")}'`;
		assert.equal(commands[0], `/usr/bin/pdftotext -f 2 -l 3 -layout ${expectedQuoted} -`);
		assert.match(okText, /\[pdf page 2 \(UNVERIFIED page content\)\]\nPage one/u);
		assert.match(okText, /\[pdf page 3 \(UNVERIFIED page content\)\]\nPage two/u);
		assert.ok(okText.includes(`…[read: ${pdfPath}; pdf pages 2-3 (UNVERIFIED page content)]`));
		const okDetails = ok.details as {
			format?: string;
			formatKnown?: boolean;
			pdfTextExtracted?: boolean;
			pageFrom?: number;
			pageTo?: number;
			pageContentUnverified?: boolean;
		};
		assert.equal(okDetails.format, "pdf");
		assert.equal(okDetails.formatKnown, true);
		assert.equal(okDetails.pdfTextExtracted, true);
		assert.equal(okDetails.pageFrom, 2);
		assert.equal(okDetails.pageTo, 3);
		assert.equal(okDetails.pageContentUnverified, true);

		const failureOutcomes: ToolResult[] = [
			{
				isError: true,
				content: [{ type: "text", text: "[permission] nested bash denied" }],
				details: {},
			},
			{
				content: [{ type: "text", text: "exit=1\nSyntax Error: bad pdf" }],
				details: { exitCode: 1, output: "" },
			},
			{
				content: [{ type: "text", text: "exit=0\n\f\n" }],
				details: { exitCode: 0, output: "\f\n" },
			},
		];
		for (const failure of failureOutcomes) {
			const result = await read.execute(
				{ ...h.readContext, executeTool: async () => failure },
				{ path: pdfName, offset: 1, limit: 1 },
			);
			const text = textOf(result);
			assert.match(
				text,
				/PDF text unavailable\/unverified; page content UNVERIFIED; manual: \/usr\/bin\/pdftotext -f 1 -l 1 -layout/u,
			);
			assert.doesNotMatch(text, /format unknown/iu);
			const details = result.details as {
				format?: string;
				formatKnown?: boolean;
				pdfTextExtracted?: boolean;
				pageContentUnverified?: boolean;
			};
			assert.equal(details.format, "pdf");
			assert.equal(details.formatKnown, true);
			assert.equal(details.pdfTextExtracted, false);
			assert.equal(details.pageContentUnverified, true);
		}
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});

test("managed bash timeout and abort preserve partial output, log path and stop reason without lingering processes", async () => {
	const h = makeHarness("bash-stop");
	try {
		const bash = h.tools.get("bash");
		assert.ok(bash);

		const timeoutMarker = `physgo-timeout-${process.pid}-${Date.now()}`;
		const timed = await bash.execute(h.bashContext, {
			command: `echo part; bash -c 'sleep 5; true' ${timeoutMarker}`,
			timeout: 0.2,
		});
		const timedText = textOf(timed);
		assert.equal(timed.isError, true);
		assert.match(timedText, /part/u);
		assert.match(timedText, /timeout/iu);
		const timedDetails = timed.details as {
			exitCode?: number | null;
			stopReason?: string;
			timeoutSeconds?: number;
			head?: string;
			tail?: string;
			omittedChars?: number;
			truncated?: boolean;
			fullOutputPath?: string;
		};
		assert.equal(timedDetails.exitCode, null);
		assert.equal(timedDetails.stopReason, "timeout");
		assert.equal(timedDetails.timeoutSeconds, 0.2);
		assert.ok(timedDetails.head?.includes("part"));
		assert.equal(typeof timedDetails.tail, "string");
		assert.equal(typeof timedDetails.omittedChars, "number");
		assert.equal(timedDetails.truncated, false);
		assert.equal(timedDetails.fullOutputPath, undefined);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(processMarkerAlive(timeoutMarker), false);
		assert.ok(
			h.auditEvents.some(
				(entry) =>
					entry.customType === "permission" &&
					(entry.data as { tool?: string; event?: string } | undefined)?.tool === "bash" &&
					(entry.data as { event?: string } | undefined)?.event === "execution-error",
			),
		);

		const abortMarker = `physgo-abort-${process.pid}-${Date.now()}`;
		const controller = new AbortController();
		let partSeen = false;
		const abortContext: ToolExecutionContext = {
			...h.bashContext,
			signal: controller.signal,
			onOutput: (data) => {
				if (data.includes("part") && !partSeen) {
					partSeen = true;
					controller.abort();
				}
			},
		};
		const fallback = setTimeout(() => controller.abort(), 3000);
		let aborted: Awaited<ReturnType<typeof bash.execute>>;
		try {
			aborted = await bash.execute(abortContext, {
				command: `echo part; bash -c 'sleep 5; true' ${abortMarker}`,
			});
		} finally {
			clearTimeout(fallback);
		}
		const abortedText = textOf(aborted);
		assert.equal(partSeen, true);
		assert.equal(aborted.isError, true);
		assert.match(abortedText, /part/u);
		assert.match(abortedText, /abort/iu);
		const abortDetails = aborted.details as {
			stopReason?: string;
			head?: string;
			omittedChars?: number;
			fullOutputPath?: string;
		};
		assert.equal(abortDetails.stopReason, "aborted");
		assert.ok(abortDetails.head?.includes("part"));
		assert.equal(typeof abortDetails.omittedChars, "number");
		assert.equal(abortDetails.fullOutputPath, undefined);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(processMarkerAlive(abortMarker), false);

		const bigMarker = `physgo-bigtimeout-${process.pid}-${Date.now()}`;
		const big = await bash.execute(h.bashContext, {
			command: `yes x | head -c 120000; echo PART; bash -c 'sleep 5; true' ${bigMarker}`,
			timeout: 0.5,
		});
		const bigText = textOf(big);
		assert.equal(big.isError, true);
		assert.match(bigText, /PART/u);
		const bigDetails = big.details as {
			stopReason?: string;
			truncated?: boolean;
			omittedChars?: number;
			fullOutputPath?: string;
			head?: string;
			tail?: string;
		};
		assert.equal(bigDetails.stopReason, "timeout");
		assert.equal(bigDetails.truncated, true);
		assert.ok((bigDetails.omittedChars ?? 0) > 0);
		assert.ok(bigDetails.fullOutputPath);
		assert.ok(existsSync(bigDetails.fullOutputPath));
		assert.ok(bigDetails.fullOutputPath.startsWith(join(h.workspace, ".tmp")));
		assert.ok(bigDetails.head?.length);
		assert.ok(bigDetails.tail?.includes("PART"));
		assert.match(textOf(big), new RegExp(bigDetails.fullOutputPath!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(processMarkerAlive(bigMarker), false);
	} finally {
		rmSync(h.root, { recursive: true, force: true });
	}
});
