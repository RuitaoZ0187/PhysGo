// Adapted from pi-open-tui 0.4.10 and the pi-clean trimmed profile. See licenses/pi-open-tui-MIT.txt.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertAgentDirectory, readAgentJson } from "../provider-config.ts";
export type CursorStyle = "block" | "bar" | "underline";
export type ToolViewMode = "native" | "compact";

export interface ToolViewConfig {
	mode: ToolViewMode;
	/** In compact mode, also collapse tools that are not Pi's own built-ins. */
	extensionTools: boolean;
}

/**
 * PhysGo trimmed open-tui config. Only keys that are actually consumed by the
 * plugin remain; upstream copy-button / settings / footer-segment / telemetry /
 * thinking-peek options were removed with their features (no dead config).
 */
export interface OpenTuiConfig {
	enabled: boolean;
	/** Override Pi's header with the open-tui header. */
	header: boolean;
	cursorStyle: CursorStyle;
	toolView: ToolViewConfig;
}

export const DEFAULT_CONFIG: OpenTuiConfig = {
	enabled: true,
	header: true,
	cursorStyle: "block",
	toolView: {
		mode: "compact",
		extensionTools: true,
	},
};

function normalizeToolView(value: unknown): ToolViewConfig {
	const source =
		typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Partial<Record<keyof ToolViewConfig, unknown>>)
			: {};
	return {
		mode: source.mode === "native" || source.mode === "compact" ? source.mode : DEFAULT_CONFIG.toolView.mode,
		extensionTools:
			typeof source.extensionTools === "boolean" ? source.extensionTools : DEFAULT_CONFIG.toolView.extensionTools,
	};
}

export function normalizeOpenTui(raw: Record<string, unknown>): OpenTuiConfig {
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
		header: typeof raw.header === "boolean" ? raw.header : DEFAULT_CONFIG.header,
		cursorStyle:
			raw.cursorStyle === "bar" || raw.cursorStyle === "underline" || raw.cursorStyle === "block"
				? raw.cursorStyle
				: DEFAULT_CONFIG.cursorStyle,
		toolView: normalizeToolView(raw.toolView),
	};
}

// Session boundaries only. No project lookup and no filesystem operations during rendering.
export async function loadOpenTui(agentDir: string, warn: (message: string) => void): Promise<OpenTuiConfig> {
	try {
		await assertAgentDirectory(agentDir);
		const raw = await readAgentJson(agentDir, "open-tui.json", true);
		if (raw !== undefined) return normalizeOpenTui(raw);
		try {
			await writeFile(join(agentDir, "open-tui.json"), JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", {
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				return normalizeOpenTui((await readAgentJson(agentDir, "open-tui.json", true)) ?? {});
			}
			// A read-only profile still uses the same defaults.
		}
	} catch {
		warn("Cannot read open-tui.json. Using the default terminal settings.");
	}
	return structuredClone(DEFAULT_CONFIG);
}
