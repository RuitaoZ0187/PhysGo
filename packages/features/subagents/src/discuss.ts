/**
 * /chat command parsing and small pure helpers.
 */
export const MAX_CHAT_MESSAGE_CHARS = 16_000;

export type DiscussCommand =
	| { action: "open" }
	| { action: "new"; contextMode?: "clean" | "fork" }
	| { action: "select"; alias: string };

export function parseDiscussCommand(rawArgs: string): { command?: DiscussCommand; error?: string } {
	const args = String(rawArgs ?? "").trim();
	if (args.length === 0) return { command: { action: "open" } };
	const parts = args.split(/\s+/);
	if (parts[0] === "new") {
		if (parts.length === 1) return { command: { action: "new" } };
		if (parts.length === 2 && parts[1] === "clean") return { command: { action: "new", contextMode: "clean" } };
		if (parts.length === 2 && parts[1] === "fork") return { command: { action: "new", contextMode: "fork" } };
		if (parts.length === 3 && parts[1] === "fork" && parts[2] === "all") {
			return { command: { action: "new", contextMode: "fork" } };
		}
		return { error: "Usage: /chat new [clean|fork]" };
	}
	if (parts.length === 1 && /^\d+$/.test(parts[0]!)) {
		const n = Number(parts[0]);
		if (!Number.isSafeInteger(n) || n <= 0) return { error: "Thread number must be a positive integer." };
		return { command: { action: "select", alias: `discuss-${n}` } };
	}
	return { error: "Usage: /chat | /chat new [clean|fork] | /chat N" };
}

/** Map a role or a thread ID only at display boundaries. Never rewrite user text or stored aliases. */
export function chatLabel(value: string): string {
	return value === "discuss" ? "Chat" : value.replace(/^discuss-(\d+)$/, "Chat #$1");
}

/** Format the user-facing creation notice shared by extension and tests. */
export function formatDiscussCreatedNotice(alias: string, context: Record<string, any> | undefined): string {
	const mode = context?.mode === "fork" ? "fork" : "clean";
	const noticeParts = [mode];
	if (mode === "fork") {
		const turns = context?.turnsSelected;
		if (typeof turns === "number") {
			noticeParts.push(`${turns} completed ${turns === 1 ? "turn" : "turns"}`);
		}
		const tokens = context?.snapshotTokens;
		if (typeof tokens === "number" && tokens > 0) noticeParts.push(`~${tokens} tokens`);
	}
	return `Created ${chatLabel(alias)} (${noticeParts.join(" · ")})`;
}
