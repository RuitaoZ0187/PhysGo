import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_RATIO, MAX_COMPACT_HEIGHT, MIN_COMPACT_HEIGHT } from "./sidebar-geometry.ts";

export interface SidebarConfig {
	schemaVersion: 1;
	open: boolean;
	activePanel: string;
	widthRatio: number;
	compactHeight: number;
	discussSplitRatio?: number;
	disabledPanels: string[];
}

export const DEFAULT_SIDEBAR_CONFIG: SidebarConfig = {
	schemaVersion: 1,
	open: true,
	activePanel: "",
	widthRatio: DEFAULT_RATIO,
	compactHeight: DEFAULT_COMPACT_HEIGHT,
	disabledPanels: [],
};

/** Resolve the sidebar config path from an explicit agent directory (never the real home). */
export function sidebarConfigPath(agentDir: string): string {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0) {
		throw new Error("sidebar config requires an explicit agentDir");
	}
	return join(agentDir, "sidebar.json");
}

function defaultConfig(): SidebarConfig {
	return { ...DEFAULT_SIDEBAR_CONFIG, disabledPanels: [] };
}

function validRatio(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1;
}

function validCompactHeight(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isInteger(value) && value >= MIN_COMPACT_HEIGHT && value <= MAX_COMPACT_HEIGHT
	);
}

export function normalizeSidebarConfig(raw: unknown): SidebarConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultConfig();
	const record = raw as Record<string, unknown>;
	if (record.schemaVersion !== 1) return defaultConfig();
	const config = defaultConfig();
	if (typeof record.open === "boolean") config.open = record.open;
	if (typeof record.activePanel === "string") config.activePanel = record.activePanel;
	if (validRatio(record.discussSplitRatio)) config.discussSplitRatio = record.discussSplitRatio;
	if (validRatio(record.widthRatio)) config.widthRatio = record.widthRatio;
	if (validCompactHeight(record.compactHeight)) config.compactHeight = record.compactHeight;
	if (Array.isArray(record.disabledPanels)) {
		const ids = new Set<string>();
		for (const item of record.disabledPanels) {
			if (typeof item === "string" && item.trim().length > 0) ids.add(item.trim());
		}
		config.disabledPanels = [...ids];
	}
	return config;
}

export function loadSidebarConfig(agentDir: string): SidebarConfig {
	try {
		const text = readFileSync(sidebarConfigPath(agentDir), "utf8");
		return normalizeSidebarConfig(JSON.parse(text));
	} catch {
		return defaultConfig();
	}
}

export function saveSidebarConfig(agentDir: string, config: SidebarConfig): boolean {
	let temp: string | undefined;
	try {
		const path = sidebarConfigPath(agentDir);
		mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		temp = `${path}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temp, path);
		return true;
	} catch {
		if (temp) {
			try {
				unlinkSync(temp);
			} catch {
				// best-effort cleanup of a failed atomic temp file
			}
		}
		return false;
	}
}
