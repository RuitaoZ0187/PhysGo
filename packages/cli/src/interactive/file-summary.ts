import { basename, sep } from "node:path";
import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { countLineChanges, wrapPlainText } from "@physgo/ui";
import type { FileChange } from "../turn-files.ts";

function display(path: string): string {
	return path.replace(/[\p{Cc}\p{Cf}]/gu, "�");
}

function summarize(changes: FileChange[]) {
	return changes.map(({ path, before, after }) => {
		let label = basename(path);
		const parts = path.split(sep);
		for (
			let depth = 2;
			depth <= parts.length && changes.some((other) => other.path !== path && other.path.endsWith(sep + label));
			depth++
		) {
			label = parts.slice(-depth).join(sep);
		}
		const stats =
			before !== undefined && after !== undefined ? countLineChanges(before ?? "", after ?? "") : undefined;
		return { path, label: display(label), stats };
	});
}

/** Transcript-only component. It holds labels and counts, never the file bodies. */
export class FileSummary implements Component {
	private readonly rows: ReturnType<typeof summarize>;
	private readonly colors: Pick<Theme, "fg">;
	private readonly tui: Pick<TUI, "requestRender">;
	private readonly copy: (text: string) => Promise<void>;
	private expanded = new Set<number>();
	private hits: Array<{ row: number; copy: boolean; end: number }> = [];
	private feedback?: { row: number; text: string };

	constructor(
		changes: FileChange[],
		colors: Pick<Theme, "fg">,
		tui: Pick<TUI, "requestRender">,
		copy = copyToClipboard,
	) {
		this.rows = summarize(changes);
		this.colors = colors;
		this.tui = tui;
		this.copy = copy;
	}

	invalidate() {}

	private async copyPath(row: number) {
		let text = "Copied";
		try {
			await this.copy(this.rows[row]!.path);
		} catch {
			text = "Copy failed";
		}
		const notice = { row, text };
		this.feedback = notice;
		this.tui.requestRender();
		setTimeout(() => {
			if (this.feedback !== notice) return;
			this.feedback = undefined;
			this.tui.requestRender();
		}, 1600).unref();
	}

	async choose(select: (title: string, items: string[]) => Promise<string | undefined>) {
		const paths = this.rows.map(({ path }, i) => `${i + 1}. ${display(path)}`);
		const choice = await select("Changed files · Enter Copy path · Esc Back", paths);
		if (choice && paths.includes(choice)) await this.copyPath(paths.indexOf(choice));
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type !== "click" || event.button !== "left") return;
		const hit = this.hits[event.y];
		if (!hit || event.x < 1 || event.x >= hit.end) return;
		if (hit.copy) void this.copyPath(hit.row);
		else if (!this.expanded.delete(hit.row)) this.expanded.add(hit.row);
		return { handled: true };
	}

	render(width: number): string[] {
		const lines: string[] = this.rows.length ? [""] : [];
		this.hits = [];
		const push = (row: number, copy: boolean, value: string) => {
			const line = truncateToWidth(value, Math.max(1, width));
			lines.push(line);
			this.hits[lines.length - 1] = { row, copy, end: visibleWidth(line) };
		};
		const colors = this.colors;
		const maxLabel = this.rows.reduce((max, row) => Math.max(max, visibleWidth(row.label)), 0);
		for (const [row, { label, path, stats }] of this.rows.entries()) {
			const open = this.expanded.has(row);
			const counts = stats
				? `  ${colors.fg("success", `+${stats.added}`)} ${colors.fg("error", `−${stats.removed}`)}`
				: "";
			const feedback = this.feedback?.row === row ? `  ${this.feedback.text}` : "";
			const labelWidth = Math.min(maxLabel, Math.max(5, width - 3 - visibleWidth(counts + feedback)));
			const text = truncateToWidth(label, labelWidth);
			const pad = counts ? " ".repeat(Math.max(0, labelWidth - visibleWidth(text))) : "";
			push(row, false, colors.fg("accent", ` ${open ? "▾" : "▸"} ${text}`) + pad + counts + feedback);
			if (open) {
				for (const part of wrapPlainText(display(path), width - 3))
					push(row, true, `   ${colors.fg("muted", part)}`);
			}
		}
		return lines;
	}
}
