// Private cell annotations live in the normal layout cache. Only the final viewport pass emits graphics.
import { renderLatex } from "./latex.ts";
import type { Component } from "./tui.ts";
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "./utils.ts";

export type InlineSource =
	| { kind: "formula"; source: string; tex: string; display: boolean }
	| { kind: "image"; source: string; data: string; mimeType: string; zoom?: number; pan?: { x: number; y: number } };

type LocalImage = { kind: "localImage"; source: string; href: string };
type ImageSource = Extract<InlineSource, { kind: "image" }>;

export interface InlineGraphic {
	columns: number;
	/** One independently drawable strip per cell row. */
	rows: readonly string[];
}

export interface InlineRenderer {
	draw(source: InlineSource, width: number, height: number): Promise<InlineGraphic | undefined>;
	open(image: ImageSource): void;
	loadImage?(href: string): Promise<{ data: string; mimeType: string } | undefined>;
	refresh(): void;
	key(): string;
	sourceMode(): boolean;
	mathGraphics(): boolean;
}

let renderer: InlineRenderer | undefined;
let next = 0;
const prefix = `\x1b]931;${Math.random().toString(36).slice(2)};`;
const pattern = new RegExp(`${prefix.replace("]", "\\]")}(\\d+);(-?\\d+)\\x07`, "g");
const encodedPattern = new RegExp(`${pattern.source}(⠀*)`, "g");
const cells = "⠀"; // Braille blank has width one, survives whitespace trimming, and is replaced before writing.
type Slot = {
	id: number;
	input: InlineSource | LocalImage;
	graphic?: InlineGraphic;
	start?: () => void;
	failed?: boolean;
	text?: string;
};
const byId = new Map<number, WeakRef<Slot>>();
const collect = new FinalizationRegistry<number>((id) => byId.delete(id));
const byOwner = new WeakMap<Component, { key: string; slots: Map<string, Slot> }>();

/** Install at the same boundary as the terminal image transcoder. No typesetter dependency in pi-tui. */
export function setInlineRenderer(value: InlineRenderer | undefined): void {
	renderer = value;
}
export function hasInlineRenderer(): boolean {
	return renderer !== undefined;
}

export function rendersMathGraphics(): boolean {
	return !!renderer && !renderer.sourceMode() && renderer.mathGraphics();
}

function mark(id: number, row: number): string {
	return `${prefix + id};${row}\x07`;
}
function placeholder(slot: Slot, row: number): string {
	return mark(slot.id, row) + cells.repeat(slot.graphic!.columns);
}

async function loadLocal(active: InlineRenderer, input: LocalImage): Promise<ImageSource | undefined> {
	const image = await active.loadImage?.(input.href);
	if (image && renderer === active) return { kind: "image", source: input.source, ...image };
	return undefined;
}

export function renderInline(
	owner: Component,
	input: InlineSource | LocalImage,
	width: number,
	height: number,
): string | undefined {
	const active = renderer;
	if (!active || (input.kind === "localImage" && !active.loadImage)) return undefined;
	if (input.kind === "formula" && active.sourceMode()) return input.source;
	const key = `${active.key()}:${input.kind === "image" ? width : 0}`;
	let cache = byOwner.get(owner);
	if (!cache || cache.key !== key) {
		cache = { key, slots: new Map() };
		byOwner.set(owner, cache);
	}
	const slotKey = (input.kind === "localImage" ? input.href + "\0" : "") + `${width}:${height}:${input.source}`;
	let slot = cache.slots.get(slotKey);
	if (!slot) {
		const current: Slot = { id: ++next, input };
		slot = current;
		cache.slots.set(slotKey, current);

		byId.set(current.id, new WeakRef(current));
		collect.register(current, current.id);
		if (input.kind === "formula" && !active.mathGraphics()) {
			const fallback = renderLatex(input.tex);
			if (fallback && !fallback.includes("\n") && visibleWidth(fallback) <= width) current.text = fallback;
			else current.failed = true;
		} else
			current.start = () => {
				current.start = undefined;
				// Keep only a reference in the transcript. File bytes are read on visibility and on click.
				const pending =
					input.kind === "localImage"
						? loadLocal(active, input).then((image) => image && active.draw(image, width, height))
						: active.draw(input, width, height);
				void pending.then((graphic) => {
					if (renderer !== active || byOwner.get(owner) !== cache) return;
					current.graphic = graphic;
					current.failed = !graphic;
					owner.invalidate();
					active.refresh();
				});
			};
	}
	if (slot.graphic) return placeholder(slot, 0);
	if (slot.text) return mark(slot.id, -2) + slot.text;
	if (slot.failed && input.kind !== "image") return input.source;
	// Queue work only after this marker survives scrolling, folding and overlay compositing.
	return mark(slot.id, -1) + input.source;
}

function spans(line: string) {
	const spans: { slot: Slot; row: number; x: number; end: number }[] = [];
	if (!line.includes(prefix)) return spans;
	for (const match of line.matchAll(pattern)) {
		const slot = byId.get(Number(match[1]))?.deref();
		if (!slot) continue;
		const row = Number(match[2]);
		const x = visibleWidth(line.slice(0, match.index));
		const columns = row < 0 ? visibleWidth(slot.text ?? slot.input.source) : slot.graphic?.columns;
		if (!columns) continue;
		if (row >= 0 && !line.startsWith(cells.repeat(columns), match.index + match[0].length)) continue;
		spans.push({ slot, row, x, end: x + columns });
	}
	return spans;
}

/** Additional rows are visual continuations of the same logical line. */
export function expandInline(line: string): string[] {
	const parts = spans(line).filter((s) => s.row === 0 && s.slot.graphic!.rows.length > 1);
	const rows = [line];
	for (let i = 1; parts.length; i++) {
		let current = "",
			col = 0;
		for (const { slot, x, end } of parts) {
			if (i >= slot.graphic!.rows.length) continue;
			current += " ".repeat(Math.max(0, x - col)) + placeholder(slot, i);
			col = end;
		}
		if (!current) break;
		rows.push(current);
	}
	return rows;
}

export function wrapMarkdown(line: string, width: number, padding: number, indent: number): string[] {
	const wrapped = wrapTextWithAnsi(line, width);
	if (!renderer) return wrapped;
	if (!line && !padding) return wrapped;
	const result: string[] = [];
	const plain = wrapped.length > 1 ? stripTerminalSequences(line) : "";
	let pos = 0;
	for (const [i, text] of wrapped.entries()) {
		// Slot zero describes this line’s margin and spaces lost at a soft wrap.
		let spaces = -1;
		if (i > 0 && plain[pos] !== "\n") {
			spaces = 0;
			if (!stripTerminalSequences(text).startsWith(" "))
				while (plain[pos] === " ") {
					spaces++;
					pos++;
				}
		}
		if (plain[pos] === "\n") pos++;
		if (plain) pos += stripTerminalSequences(text).length;
		const margin = padding + (i === 0 ? indent : 0);
		const annotation = margin || spaces >= 0 ? mark(0, margin) + (spaces >= 0 ? mark(0, spaces) : "") : "";
		for (const part of expandInline(text)) result.push(annotation + part);
	}
	return result;
}

export function appendSelection(lines: string[], line: string, start: number, end: number, first: boolean): void {
	const marks = line.includes(prefix) ? Array.from(line.matchAll(pattern)).filter((m) => m[1] === "0") : [];
	const margin = Number(marks[0]?.[2] ?? 0);
	const join = Number(marks[1]?.[2] ?? -1);
	const read = (from: number, to: number) =>
		stripTerminalSequences(sliceByColumn(line, from, Math.max(0, to - from), true));
	let pos = Math.max(margin, start),
		text = "";
	const items = spans(line).filter((s) => s.row !== -1);
	// A selection beginning midway through a tall formula still copies its source.
	if (!first && items.length && items.every((p) => p.row > 0)) return;
	for (const { slot, x, end: right } of items) {
		if (right <= pos || x >= end) continue;
		text += read(pos, x) + slot.input.source;
		pos = right;
	}
	text += read(pos, end);
	text = text.trimEnd();
	if (join >= 0 && lines.length) lines[lines.length - 1] += " ".repeat(join) + text;
	else lines.push(text);
}

export function activateInline(line: string, column: number, copy: (text: string) => void): boolean {
	const hit = spans(line).find((s) => s.x <= column && s.end > column);
	if (!hit || !renderer) return false;
	const input = hit.slot.input;
	if (input.kind === "localImage") {
		const active = renderer;
		void loadLocal(active, input).then((image) => {
			if (image) active.open(image);
		});
	} else if (input.kind === "image") renderer.open(input);
	else copy(input.source);
	return true;
}

/** Remove annotations from text. Raster bytes are never parsed as text or included in selections. */
export function inlineText(line: string): string {
	if (!line.includes(prefix)) return line;
	return line.replace(encodedPattern, (_match, id, row, blanks: string) =>
		id !== "0" && Number(row) >= 0 ? " ".repeat(blanks.length) : blanks,
	);
}
export function hasInlineGraphics(line: string): boolean {
	return line.includes(prefix) && line.includes(cells);
}
export function paintInline(line: string, y: number): string {
	let bytes = "";
	for (const { slot, row, x } of spans(line)) {
		if (row < 0) slot.start?.();
		else bytes += `\x1b[${y + 1};${x + 1}H${slot.graphic!.rows[row]}`;
	}
	return bytes;
}
