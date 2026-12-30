import { relative } from "node:path";
import type { SessionPermissionGrant } from "@physgo/contracts";
import { existingSecretMaskEntries, type PermissionServiceSnapshot } from "@physgo/permission";
import { redactRuntimeErrorText } from "@physgo/runtime";

interface StatusInputs {
	snapshot: PermissionServiceSnapshot;
	active: readonly string[];
	generation: number;
	sessionId: string;
	workflow?: "local" | "read";
	work?: string;
	details?: boolean;
	headless?: boolean;
}

function visible(text: string, limit = 200) {
	return redactRuntimeErrorText(text, limit).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

/** Filter diagnostics and never include manifest paths, approval payloads or raw probe stderr. */
function protectedCount(snapshot: PermissionServiceSnapshot) {
	try {
		return String(existingSecretMaskEntries(snapshot.secrets).length);
	} catch {
		return "unknown";
	}
}
function sandboxStatus(p: PermissionServiceSnapshot) {
	if (!p.sandbox.ok) return "bwrap: UNAVAILABLE";
	const version = /^(?:bubblewrap|bwrap)\s+\d+(?:\.\d+){1,3}$/.test(p.sandbox.version ?? "")
		? p.sandbox.version
		: undefined;
	const path =
		p.sandbox.path && /^\/(?:usr\/)?(?:local\/)?bin\/bwrap$/.test(p.sandbox.path) ? p.sandbox.path : undefined;
	const components = [path, version].filter(Boolean);
	return `bwrap: ok${components.length ? ` (${components.join(", ")})` : ""}`;
}

/** The policy gate can grant less than its configured roots, never more than the bound product tools. */
export function permissionStatus({
	snapshot: p,
	active,
	generation,
	sessionId,
	workflow,
	work,
	details,
	headless,
}: StatusInputs): string[] {
	const blocked = !p.initialized || !p.workspace || !!(p.workspaceError || p.configError || p.tmpDirError);
	const enabled = (...names: string[]) => !blocked && names.some((name) => active.includes(name));
	const shell = p.sandbox.ok && enabled("bash");
	const writes = enabled("write", "edit") || shell;
	const relativeWork = p.workspace && work ? relative(p.workspace, work) : undefined;
	const local = blocked
		? "blocked"
		: !writes || workflow === "read"
			? "read only"
			: relativeWork
				? "./" + visible(relativeWork, 90)
				: "workspace";
	const apply = active.includes("workflow_apply") && workflow === "local" && !!p.workspace && !p.configError;
	const workflowPolicy = !workflow
		? "off"
		: apply
			? "project preview · external actions require approval"
			: active.includes("workflow_read")
				? "read only"
				: "off";
	const extra = p.config?.additionalWritableRoots ?? [];
	const roots = p.config
		? extra.length
			? extra
					.slice(0, 2)
					.map((s) => visible(s, 120))
					.join(", ") + (extra.length > 2 ? ` · +${extra.length - 2} more` : "")
			: "(none)"
		: "unavailable";
	const out = [
		"PhysGo permission status",
		`Workspace: ${p.workspace ? visible(p.workspace) : "(unavailable)"}`,
		`Config path: ${p.configPath ? visible(p.configPath) : "(not loaded)"}`,
		...(p.configError ? ["Config error: invalid or unreadable permission.json"] : []),
		...(p.workspaceError ? ["Workspace error: validation failed"] : []),
		...(p.tmpDirError ? ["TMPDIR error: validation failed"] : []),
		`Additional writable roots: ${roots}`,
		...(extra.length ? ["Configured roots do not extend the product write scope."] : []),
		`Epoch: ${generation}${/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId) ? ` (session ${sessionId})` : ""}`,
		`Policy: ${blocked ? "managed tools blocked" : "workspace-write · no bypass switch"}`,
		`Workflow: ${workflowPolicy}`,
		`Local writes: ${local}`,
		`Secrets (fixed manifest): ${p.secrets.entries.length} entries, ${protectedCount(p)} existing mask targets`,
		`No approval timeout · ${sandboxStatus(p)}`,
		"Shell and background tasks use the workspace write scope and a private /tmp.",
		headless ? "/permission details" : "/permissions details · scroll with PgUp or mouse wheel",
	];
	if (details) {
		out.push("Protected objects · fixed rules");
		for (const label of new Set(p.secrets.entries.map((entry) => entry.label))) out.push(`  ${visible(label, 90)}`);
		if (extra.length)
			out.push("Configured additional writable roots", ...extra.map((path) => `  ${visible(path, 420)}`));
		out.push(
			"Effective product policy",
			`Read / search: ${enabled("read", "ls", "find", "grep") ? (p.ordinaryWorkspace ? "ordinary files, excluding protected paths" : "workspace only") : "unavailable"}`,
			`File tools: ${blocked ? "blocked" : enabled("write", "edit") ? local : "read only"}`,
			`Bash: ${shell ? "bwrap · private temporary storage · network isolated" : "unavailable · no shell fallback"}`,
			`Background: ${shell && enabled("background") ? "same shell restrictions" : "unavailable"}`,
			`Subagent dispatch: ${enabled("subagent") ? (workflow === "read" ? "read only" : "role and task policy") : "unavailable"}`,
			`Workflow: ${workflowPolicy}`,
			"Protected: sessions, credentials, SSH and cloud keys",
			"No bypass switch. Scroll with PgUp / PgDn or wheel.",
		);
	}
	// Native notifications bound individual messages. Preserve an entire list by splitting only at row boundaries.
	const records: string[] = [];
	for (const row of out) {
		const last = records.length - 1;
		if (last < 0 || records[last].length + row.length > 1850) records.push(row);
		else records[last] += `\n${row}`;
	}
	return records;
}

const operationLabels: Record<string, string> = {
	write: "Write/Edit",
	edit: "Write/Edit",
	delete: "Delete",
	move: "Move",
	mkdir: "Create directory",
	meta: "Change attributes",
	link: "Create link",
	bash: "Shell",
};

function grantOperation(grant: SessionPermissionGrant): string {
	const operations = [...new Set(grant.targets.map((target) => target.operation ?? "write"))];
	return operations
		.map((operation) => {
			const chat = /^chat:discuss-(\d+):\d+:(.*)$/u.exec(operation);
			const name = chat ? chat[2] || "write" : operation;
			return (chat ? "Chat #" + chat[1] : "Main") + " · " + (operationLabels[name] ?? visible(name, 120));
		})
		.join(", ");
}

/** Lines for `/permissions`: workspace, each saved session grant and revocation usage. */
export function sessionGrantLines(grants: readonly SessionPermissionGrant[], workspace: string | undefined): string[] {
	const out = [
		"PhysGo session permissions",
		`Workspace: ${workspace ? visible(workspace) : "(unavailable)"}`,
		`Session grants: ${grants.length}`,
	];
	if (grants.length === 0) {
		out.push("No extra session grants for this conversation.");
		return out;
	}
	grants.forEach((grant, index) => {
		const targets = grant.targets
			.map(
				(target) =>
					`${target.kind === "directory" && !target.operationPath ? "dir " : ""}${visible(target.operationPath ?? target.display ?? target.path, 240)}`,
			)
			.join("; ");
		out.push(`${index + 1}. ${grant.id.slice(0, 8)} · ${grantOperation(grant)} · ${targets}`);
	});
	out.push("Revoke: /permissions revoke <number|id|all>");
	return out;
}
