/**
 * Unified status dots for all PhysGo UI surfaces.
 *
 * D-026/D-027: only the two simple circles `●` (filled) and `○` (hollow) are
 * allowed as status glyphs. Colors come from semantic theme tokens and every
 * status also has a text label (i18n key) so color is never the only signal.
 * No ✓/✗/⚠/ℹ/◯/… or emoji/Nerd Font status icons.
 */

export type StatusGlyph = "●" | "○";

export type StatusColorToken = "success" | "warning" | "error" | "dim" | "muted";

export type StatusState =
	| "starting"
	| "running"
	| "waiting"
	| "warning"
	| "completed"
	| "success"
	| "accepted"
	| "failed"
	| "error"
	| "stopped"
	| "cancelled"
	| "idle"
	| "offline"
	| "pending"
	| "not_started";

export interface StatusDefinition {
	readonly glyph: StatusGlyph;
	readonly color: StatusColorToken;
	readonly labelKey: string;
}

export const STATUS_GLYPHS: readonly StatusGlyph[] = ["●", "○"] as const;

/**
 * The single status map. `●` = active/terminal states, `○` = idle/offline/pending.
 * Texts intentionally distinguish running vs warning and idle vs offline.
 */
export const STATUS_DEFINITIONS: Readonly<Record<StatusState, StatusDefinition>> = {
	starting: { glyph: "●", color: "warning", labelKey: "status.starting" },
	running: { glyph: "●", color: "warning", labelKey: "status.running" },
	waiting: { glyph: "●", color: "warning", labelKey: "status.waiting" },
	warning: { glyph: "●", color: "warning", labelKey: "status.warning" },
	completed: { glyph: "●", color: "success", labelKey: "status.completed" },
	success: { glyph: "●", color: "success", labelKey: "status.success" },
	accepted: { glyph: "●", color: "success", labelKey: "status.accepted" },
	failed: { glyph: "●", color: "error", labelKey: "status.failed" },
	error: { glyph: "●", color: "error", labelKey: "status.error" },
	stopped: { glyph: "●", color: "error", labelKey: "status.stopped" },
	cancelled: { glyph: "○", color: "dim", labelKey: "status.cancelled" },
	idle: { glyph: "○", color: "success", labelKey: "status.idle" },
	offline: { glyph: "○", color: "dim", labelKey: "status.offline" },
	pending: { glyph: "○", color: "dim", labelKey: "status.pending" },
	not_started: { glyph: "○", color: "dim", labelKey: "status.not_started" },
};

export function getStatusDefinition(state: StatusState): StatusDefinition {
	return STATUS_DEFINITIONS[state];
}

/** True only for the allowed simple circles (guards against glyph regressions). */
export function isAllowedStatusGlyph(value: string): value is StatusGlyph {
	return value === "●" || value === "○";
}

/** Format `<glyph> <label>` using an injected translator. */
export function formatStatus(
	state: StatusState,
	t: (key: string) => string,
): { readonly glyph: StatusGlyph; readonly color: StatusColorToken; readonly label: string; readonly text: string } {
	const def = STATUS_DEFINITIONS[state];
	const label = t(def.labelKey);
	return { glyph: def.glyph, color: def.color, label, text: `${def.glyph} ${label}` };
}

/** Generic tool-row status mapping (same glyph/color grammar as rows). */
export type ToolRowStatus = "running" | "success" | "error" | "cancelled" | "pending";

export function getToolRowStatus(status: ToolRowStatus): StatusDefinition {
	switch (status) {
		case "running":
			return { glyph: "●", color: "warning", labelKey: "status.running" };
		case "success":
			return { glyph: "●", color: "success", labelKey: "status.success" };
		case "error":
			return { glyph: "●", color: "error", labelKey: "status.failed" };
		case "cancelled":
			return { glyph: "○", color: "dim", labelKey: "status.cancelled" };
		case "pending":
			return { glyph: "○", color: "dim", labelKey: "status.pending" };
	}
}
