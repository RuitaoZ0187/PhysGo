import { join, resolve } from "node:path";
import {
	discoverWorkspaceSessions,
	loadWorkspaceSessionPreviews,
	SESSION_ID_PATTERN,
	sessionDirectoryExists,
} from "./session-browser.ts";

type SessionStartRequest = { kind: "continue" } | { kind: "session" | "fork" | "id"; value: string };

export async function resolveSessionStart(
	cwd: string,
	agentDir: string,
	request: SessionStartRequest,
): Promise<{
	sessionAction: "new" | "resume" | "fork";
	sessionId?: string;
	parentSessionId?: string;
}> {
	if (!cwd.trim() || !agentDir.trim()) throw new Error("session startup requires cwd and agentDir");
	if (request.kind === "continue") {
		const sessions = await loadWorkspaceSessionPreviews({ cwd, agentDir });
		// Managed startup persists the header before a conversation begins. A partial
		// preview may stop in the middle of a long first message, so keep it eligible.
		const latest = sessions.find((session) => session.messageCount > 0 || session.messageCountIsMinimum);
		return latest ? { sessionAction: "resume", sessionId: latest.id } : { sessionAction: "new" };
	}
	const { kind, value } = request;
	if (kind === "id" && !SESSION_ID_PATTERN.test(value)) throw new Error("invalid session id");
	if (!value.trim()) throw new Error("session id or path is required");
	const agent = resolve(agentDir);
	const files = sessionDirectoryExists(agent)
		? discoverWorkspaceSessions(resolve(cwd), join(agent, "sessions"))
		: new Map<string, never>();
	let id: string | undefined;
	if (kind === "id") {
		if (!files.has(value)) return { sessionAction: "new", sessionId: value };
		id = value;
	} else if (files.has(value)) {
		id = value;
	} else if (value.includes("/") || value.includes("\\") || value.endsWith(".jsonl")) {
		// Compare paths to the validated index. Never open a path supplied by the caller.
		const target = resolve(cwd, value);
		for (const file of files.values()) {
			if (file?.path === target) {
				id = file.id;
				break;
			}
		}
	} else {
		// Duplicate IDs remain in the index, so they cannot silently narrow a prefix.
		for (const candidate of files.keys()) {
			if (!candidate.startsWith(value)) continue;
			if (id !== undefined) throw new Error("session prefix is ambiguous for this workspace");
			id = candidate;
		}
	}
	if (!id) throw new Error("session not found in this workspace");
	if (!files.get(id)) throw new Error("session id is ambiguous for this workspace");
	return kind === "fork" ? { sessionAction: "fork", parentSessionId: id } : { sessionAction: "resume", sessionId: id };
}
