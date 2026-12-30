/**
 * Unified inline dialog dock renderer (D-026/H-01).
 *
 * Pure view renderer: title rule + body + options/editor + hint. Security
 * semantics live in the feature/broker; this module only enforces presentation:
 * approval/confirm docks are pointer-inert (no option hit targets), options use
 * `●/○`/`[x]/[ ]`/`✎`, and hints are explicit keyboard instructions.
 */

import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { type ColorMode, createStyler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth, wrapText } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export type DockKind = "approval" | "question" | "confirm" | "settings" | "picker";

export interface DockOption {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly marker?: "single" | "multi" | "other" | "none";
	readonly selected?: boolean;
	readonly focused?: boolean;
	readonly disabled?: boolean;
}

export interface DockEditor {
	readonly label: string;
	readonly value: string;
	readonly error?: string;
	readonly hint?: string;
}

export interface DockView {
	readonly kind: DockKind;
	readonly title: string;
	readonly progress?: { readonly current: number; readonly total: number };
	readonly body?: string;
	readonly warning?: string;
	readonly options?: readonly DockOption[];
	readonly editor?: DockEditor;
	readonly error?: string;
	readonly hint?: string;
	/** Max body lines to render; if content exceeds, show honest truncation warning. */
	readonly maxBodyLines?: number;
}

export interface DockOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface DockOptionHit {
	readonly id: string;
	readonly y: number;
	readonly start: number;
	readonly end: number;
}

export interface DockRenderResult {
	readonly lines: readonly string[];
	readonly plainLines: readonly string[];
	readonly optionHits: readonly DockOptionHit[];
	readonly pointerInert: boolean;
	readonly contentTruncated: boolean;
}

export function isPointerInertDock(kind: DockKind): boolean {
	return kind === "approval" || kind === "confirm";
}

function defaultHint(kind: DockKind, i18n: I18n): string {
	switch (kind) {
		case "approval":
			return i18n.t("dialog.hint.approval");
		case "question":
			return i18n.t("dialog.hint.question");
		default:
			return i18n.t("dialog.hint.select");
	}
}

function optionMarker(option: DockOption): string {
	const marker = option.marker ?? "single";
	switch (marker) {
		case "multi":
			return option.selected ? "[x]" : "[ ]";
		case "other":
			return "✎";
		case "none":
			return " ";
		default:
			return option.selected ? "●" : "○";
	}
}

export function renderDock(view: DockView, width: number, options: DockOptions = {}): DockRenderResult {
	const w = Math.max(1, Math.floor(width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(tokens, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const pointerInert = isPointerInertDock(view.kind);
	const lines: string[] = [];
	const plainLines: string[] = [];
	const optionHits: DockOptionHit[] = [];
	let contentTruncated = false;

	const push = (styled: string, plain: string) => {
		const clippedPlain = truncateToWidth(plain, w);
		const line = visibleWidth(styled) <= w ? fitLine(styled, w) : fitLine(styler.fg("text", clippedPlain), w);
		lines.push(line);
		plainLines.push(fitLine(clippedPlain, w));
	};

	// Title rule: ─ title ───── 1/2
	const progressText = view.progress ? `${view.progress.current}/${view.progress.total}` : "";
	const titleRaw = truncateToWidth(view.title, Math.max(1, w - 4 - visibleWidth(progressText)));
	const left = `─ ${titleRaw} `;
	const right = progressText ? ` ${progressText}` : "";
	const fillCount = Math.max(0, w - visibleWidth(left) - visibleWidth(right));
	const rulePlain = `${left}${"─".repeat(fillCount)}${right}`;
	const ruleStyled =
		styler.fg("borderMuted", "─ ") +
		styler.fg("accent", titleRaw, { bold: true }) +
		styler.fg("borderMuted", ` ${"─".repeat(fillCount)}`) +
		(progressText ? styler.fg("muted", right) : "");
	push(ruleStyled, rulePlain);

	// Body
	if (view.body) {
		const bodyLines = wrapText(view.body, w);
		const maxBody = view.maxBodyLines ?? bodyLines.length;
		const shown = bodyLines.slice(0, Math.max(0, maxBody));
		if (shown.length < bodyLines.length) {
			contentTruncated = true;
			const remaining = bodyLines.length - shown.length;
			shown.push(truncateToWidth(i18n.t("transcript.truncated_lines", { count: remaining }), w));
		}
		for (const raw of shown) {
			push(styler.fg("text", raw), raw);
		}
	}

	if (view.warning) {
		for (const raw of wrapText(view.warning, w)) {
			push(styler.fg("warning", raw), raw);
		}
	}

	if (contentTruncated && (view.kind === "approval" || view.kind === "confirm")) {
		const warn = i18n.t("dialog.content_incomplete");
		for (const raw of wrapText(warn, w)) push(styler.fg("error", raw, { bold: true }), raw);
	}

	// Options
	if (view.options && view.options.length > 0) {
		lines.push(" ".repeat(w));
		plainLines.push(" ".repeat(w));
		for (const option of view.options) {
			const marker = optionMarker(option);
			const focusPrefix = option.focused ? "❯ " : "  ";
			const labelRaw = `${focusPrefix}${marker} ${option.label}`;
			const labelPlain = truncateToWidth(labelRaw, w);
			let styled: string;
			if (option.disabled) {
				styled = styler.fg("muted", labelPlain, { dim: true });
			} else if (option.focused) {
				styled =
					styler.fg("accent", focusPrefix, { bold: true }) +
					styler.fg("accent", `${marker} ${option.label}`, { bold: true });
			} else {
				styled = styler.fg("text", labelPlain);
			}
			const y = lines.length;
			push(styled, labelPlain);
			if (!pointerInert && !option.disabled) {
				optionHits.push({ id: option.id, y, start: 0, end: Math.min(w, visibleWidth(labelPlain)) });
			}
			if (option.description) {
				for (const part of wrapText(option.description, Math.max(1, w - 4))) {
					const desc = `    ${part}`;
					push(styler.fg("muted", truncateToWidth(desc, w), { dim: true }), truncateToWidth(desc, w));
				}
			}
		}
	}

	// Editor
	if (view.editor) {
		lines.push(" ".repeat(w));
		plainLines.push(" ".repeat(w));
		const label = truncateToWidth(view.editor.label, w);
		push(styler.fg("muted", label), label);
		const valueRaw = `${view.editor.value}▏`;
		const valuePlain = truncateToWidth(valueRaw, w);
		push(styler.fg("text", valuePlain), valuePlain);
		if (view.editor.error) {
			for (const raw of wrapText(view.editor.error, w)) push(styler.fg("error", raw), raw);
		}
		if (view.editor.hint) {
			for (const raw of wrapText(view.editor.hint, w)) push(styler.fg("muted", raw, { dim: true }), raw);
		}
	}

	if (view.error) {
		for (const raw of wrapText(view.error, w)) push(styler.fg("error", raw), raw);
	}

	const hint = view.hint ?? (view.editor ? i18n.t("dialog.hint.editor") : defaultHint(view.kind, i18n));
	if (hint) {
		lines.push(" ".repeat(w));
		plainLines.push(" ".repeat(w));
		const raw = truncateToWidth(hint, w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	}

	return { lines, plainLines, optionHits, pointerInert, contentTruncated };
}
