/**
 * Unified subagent status presentation: a filled ● colored by state
 * (yellow running/starting, green completed/idle, red interrupted/failed,
 * gray offline).
 */
import type { ThemeColor } from "./native-theme.ts";

export type AgentDisplayStatus = "starting" | "running" | "idle" | "offline" | "failed" | "interrupted";

export function agentStatusColor(status: string): ThemeColor {
	switch (status) {
		case "running":
		case "starting":
			return "warning";
		case "idle":
			return "success";
		case "failed":
		case "interrupted":
			return "error";
		default:
			return "muted";
	}
}

/** All states use the same full circle; color and adjacent label carry the meaning. */
export function agentStatusGlyph(_status?: string): string {
	return "●";
}

export function isActiveStatus(status: string): boolean {
	return status === "running" || status === "starting";
}

export function isInterruptedStatus(status: string, interrupted?: boolean): boolean {
	return status === "failed" || status === "interrupted" || interrupted === true;
}
