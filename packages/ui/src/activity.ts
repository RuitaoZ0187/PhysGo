/**
 * Activity strip model + pure formatter (D-027).
 *
 * One line above the editor. Only two forms are allowed:
 *   - foreground work: `⠋ <current action>… · <duration>`
 *   - background count: `⠋ 后台 N 运行中` / `{count} background running`
 * With foreground work the background segment may be appended with ` · `.
 * When a dialog dock is open the strip is hidden (caller sets `dialogOpen`).
 * The strip never shows job ids/titles; clicking the background range opens
 * the sidebar Subagents/Jobs section.
 */

import { formatDurationMs } from "./format.ts";
import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { type ColorMode, createStyler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export type ActivityForegroundKind = "thinking" | "tool" | "waiting" | "compacting" | "custom";

export interface ActivityForeground {
	readonly kind: ActivityForegroundKind;
	/** Localized/plain action label without spinner or duration. */
	readonly label: string;
	/** Real elapsed duration; omitted when unknown. */
	readonly durationMs?: number;
}

export interface ActivityModel {
	readonly foreground?: ActivityForeground | null;
	/** Number of running background jobs (>=1). No ids/titles here by design. */
	readonly backgroundJobs?: number;
	/** Current spinner frame, e.g. "⠋". */
	readonly spinner?: string;
	/** True while a decision dock is open: strip hidden. */
	readonly dialogOpen?: boolean;
}

export interface ActivityOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface ActivityResult {
	/** One line or null when hidden. */
	readonly line: string | null;
	readonly plainLine: string | null;
	/** Column range of the background clickable segment, if present. */
	readonly backgroundRange?: { readonly start: number; readonly end: number };
	/** Whether foreground is present. */
	readonly hasForeground: boolean;
}

const DEFAULT_SPINNER = "⠋";

function foregroundLabel(fg: ActivityForeground, i18n: I18n): string {
	// Callers may pass already-localized dynamic labels (e.g. `Reading src/foo.ts`).
	// Kind-based defaults are used only when label is empty.
	if (fg.label && fg.label.trim().length > 0) return fg.label;
	switch (fg.kind) {
		case "thinking":
			return `${i18n.t("activity.thinking")}…`;
		case "waiting":
			return `${i18n.t("activity.waiting")}…`;
		case "compacting":
			return `${i18n.t("activity.compacting")}…`;
		case "tool":
			return `${i18n.t("transcript.running")}…`;
		default:
			return "";
	}
}

/**
 * Render the activity strip. Returns `line: null` when there is nothing to show
 * or a dialog dock is open.
 */
export function formatActivity(model: ActivityModel, width: number, options: ActivityOptions = {}): ActivityResult {
	const w = Math.max(1, Math.floor(width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(tokens, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const spinner = model.spinner ?? DEFAULT_SPINNER;

	if (model.dialogOpen) {
		return { line: null, plainLine: null, hasForeground: false };
	}

	const fg = model.foreground ?? null;
	const bgCount =
		typeof model.backgroundJobs === "number" && Number.isFinite(model.backgroundJobs)
			? Math.max(0, Math.floor(model.backgroundJobs))
			: 0;

	if (!fg && bgCount === 0) {
		return { line: null, plainLine: null, hasForeground: false };
	}

	if (!fg) {
		const bgText = `${spinner} ${i18n.t("jobs.activity", { count: bgCount })}`;
		const clipped = truncateToWidth(bgText, w);
		const styled =
			styler.fg("activity", `${spinner} `) + styler.fg("muted", i18n.t("jobs.activity", { count: bgCount }));
		const line = fitLine(visibleWidth(styled) <= w ? styled : styler.fg("muted", clipped), w);
		return {
			line,
			plainLine: stripAnsiLocal(clipped),
			backgroundRange: { start: 0, end: Math.min(w, visibleWidth(clipped)) },
			hasForeground: false,
		};
	}

	const label = foregroundLabel(fg, i18n);
	const duration = formatDurationMs(fg.durationMs);
	const fgText = duration ? `${label} · ${duration}` : label;
	const fgFull = `${spinner} ${fgText}`;

	if (bgCount === 0) {
		const clipped = truncateToWidth(fgFull, w);
		const rawStyled = styler.fg("activity", `${spinner} `) + styler.fg("muted", fgText);
		const line = fitLine(visibleWidth(rawStyled) <= w ? rawStyled : styler.fg("muted", clipped), w);
		return { line, plainLine: stripAnsiLocal(clipped), hasForeground: true };
	}

	const bgStyledPart = `${styler.fg("activity", spinner)} ${styler.fg("muted", i18n.t("jobs.activity", { count: bgCount }))}`;
	const bgPlainPart = `${spinner} ${i18n.t("jobs.activity", { count: bgCount })}`;
	const combinedPlain = `${fgFull} · ${bgPlainPart}`;
	if (visibleWidth(combinedPlain) <= w) {
		const rawStyled = `${styler.fg("activity", spinner)} ${styler.fg("muted", fgText)} · ${bgStyledPart}`;
		const line = fitLine(rawStyled, w);
		const start = visibleWidth(`${fgFull} · `);
		return {
			line,
			plainLine: combinedPlain,
			backgroundRange: { start, end: start + visibleWidth(bgPlainPart) },
			hasForeground: true,
		};
	}

	// Not enough room for both: keep foreground (primary) and append truncated background count.
	const sep = " · ";
	const fgClipped = truncateToWidth(fgFull, Math.max(0, w - visibleWidth(sep) - 8));
	const remain = Math.max(0, w - visibleWidth(fgClipped) - visibleWidth(sep));
	if (remain >= 6) {
		const bgClipped = truncateToWidth(bgPlainPart, remain);
		const plain = `${fgClipped}${sep}${bgClipped}`;
		const start = visibleWidth(`${fgClipped}${sep}`);
		const styled = styler.fg("muted", plain);
		return {
			line: fitLine(styled, w),
			plainLine: plain,
			backgroundRange: { start, end: start + visibleWidth(bgClipped) },
			hasForeground: true,
		};
	}
	const fgOnly = truncateToWidth(fgFull, w);
	return { line: fitLine(styler.fg("muted", fgOnly), w), plainLine: fgOnly, hasForeground: true };
}

function stripAnsiLocal(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}
