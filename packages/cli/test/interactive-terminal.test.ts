import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Image, Markdown, parseColor, stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";
import { defaultMarkdownTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { mountResearch } from "../src/interactive/research.ts";
import { resizeUpdates, writeFrame } from "../src/interactive/terminal.ts";

const frame = `\x1b[?2026h计算结果 👩‍🔬 ${"θ".repeat(50000)}\x1b[?2026l`;
function io(code: string) {
	return Object.assign(new Error("synthetic I/O failure"), { code });
}
test("fullscreen tty recovers a transient EIO on resize after a partial UTF-8 write without replay", () => {
	const seen: Buffer[] = [];
	const delays: number[] = [];
	let count = 0;
	writeFrame(
		frame,
		(buffer, offset, length) => {
			count++;
			if (count === 2) throw io("EIO");
			if (count === 4) throw io("EINTR");
			if (count === 5) throw io("EAGAIN");
			const written = Math.min(length, count === 1 ? 9 : 8401);
			seen.push(buffer.subarray(offset, offset + written));
			return written;
		},
		(n) => delays.push(n),
	);
	assert.deepEqual(Buffer.concat(seen), Buffer.from(frame));
	assert.ok(delays.length >= 2);
	assert.ok(delays.reduce((a, n) => a + n, 0) < 150);
});
test("permanently detached tty propagates failure after a bounded retry, no spinning or masking other errors", () => {
	for (const code of ["EIO", "EPIPE", "ENOTTY", "EBADF"]) {
		let count = 0;
		const error = io(code);
		assert.throws(
			() =>
				writeFrame(
					frame,
					() => {
						count++;
						throw error;
					},
					() => {},
				),
			(e) => e === error,
		);
		if (code === "EIO") assert.ok(count > 1 && count <= 6);
		else assert.equal(count, 1);
	}
	assert.throws(
		() =>
			writeFrame(
				frame,
				() => 0,
				() => {},
			),
		{ code: "EIO" },
	);
});
test("resize bursts cause one repaint with latest dimensions and do not survive terminal stop", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const widths: number[] = [];
	let width = 101;
	const updates = resizeUpdates(() => widths.push(width));
	for (; width < 170; width++) updates.request();
	t.mock.timers.tick(50);
	assert.deepEqual(widths, [170]);
	updates.request();
	updates.dispose();
	t.mock.timers.tick(100);
	assert.deepEqual(widths, [170]);
});

test("visible math and images use the viewport, retain one selectable source and survive reflow", async (t) => {
	const original = process.env.PHYS_GO_GRAPHICS;
	process.env.PHYS_GO_GRAPHICS = "sixel";
	const terminal = new VirtualTerminal(49, 26);
	const writes: string[] = [];
	terminal.write = (data) => {
		writes.push(data);
	};
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	const theme = { colors: { text: parseColor("#ccddee") }, appearance: "dark" };
	const image = {
		data: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAUCAIAAABj86gYAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAK0lEQVQ4jWNgaGCgLWIYtYBhNIgYRlNRw2hGYxgtKhpGS1OG0QqnAV8YAADOmEAQAEooJQAAAABJRU5ErkJggg==",
		mimeType: "image/png",
	};
	let app = mountResearch(tui, theme as unknown as Theme, () => [image])!;
	const start = "计算 $x_i^2+1";
	const paragraph = `${start}$ here and further long text continued for a while after the second row.`;
	const matrix = "$$\\begin{pmatrix} a&b\\\\c&d\\end{pmatrix}$$";
	const code = "    abcdefghijklmnopqrstuvwxyz1234567890123456789012345678901234567890";
	const md = new Markdown(start, 1, 0, defaultMarkdownTheme);
	tui.addChild(md);
	tui.start();
	t.after(() => {
		tui.stop();
		app.dispose();
		if (original === undefined) delete process.env.PHYS_GO_GRAPHICS;
		else process.env.PHYS_GO_GRAPHICS = original;
	});
	const screen = () => tui.getScreenLines().map((line) => stripTerminalSequences(line).trim());
	const wait = async (condition: () => boolean) => {
		const end = Date.now() + 4000;
		while (!condition() && Date.now() < end) await terminal.waitForRender();
		assert.ok(condition(), screen().join("\n"));
	};
	await wait(() => screen()[0]?.includes(start));
	assert.ok(!writes.join("").includes("\x1bP"));
	md.setText(`${paragraph}\n\n${matrix}\n\n$\\nosuchmacro$ ok\n\n\`\`\`py\n${code}\n\`\`\``);
	tui.addChild(
		new Image(
			image.data,
			image.mimeType,
			{ fallbackColor: (txt) => txt },
			{ filename: "Snapshot", maxWidthCells: 8 },
		),
	);
	tui.requestRender();
	await wait(
		() =>
			screen()[0]?.includes("⠀") &&
			screen()[4]?.includes("⠀") &&
			screen().includes("Snapshot") &&
			screen()[screen().indexOf("Snapshot") + 1]?.includes("⠀"),
	);
	assert.ok(writes.some((write) => write.includes("\x1bP0;") && write.includes("\x1b\\")));
	assert.ok(!writes.some((write) => write.includes("\x1b]931;")));
	const last = screen().lastIndexOf("```") + 1;
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput(`\x1b[<32;49;${last}M`);
	terminal.sendInput(`\x1b[<0;49;${last}m`);
	assert.ok(copied[0].startsWith(paragraph));
	assert.equal(copied[0].split(matrix).length, 2);
	assert.ok(copied[0].includes(code));
	assert.ok(copied[0].includes("$\\nosuchmacro$ ok"));
	terminal.sendInput("\x1b[<0;4;5M");
	terminal.sendInput("\x1b[<0;4;5m");
	assert.equal(copied.at(-1), matrix);
	tui.resetTextSelection();
	app.toggle();
	await wait(() => screen().some((line) => line.includes(matrix)));
	theme.appearance = "light";
	theme.colors.text = parseColor("#111111");
	terminal.resize(43, 24);
	app.dispose();
	process.env.PHYS_GO_GRAPHICS = "kitty";
	app = mountResearch(tui, theme as unknown as Theme, () => [image])!;
	tui.invalidate();
	tui.requestRender();
	await wait(() => writes.some((write) => write.includes("\x1b_Ga=T")));
	assert.equal(app.view(), true);
	await wait(() => screen().some((line) => line.includes("Esc Close")));
	terminal.sendInput("\x1b");
	assert.equal(tui.hasOverlay(), false);
});
