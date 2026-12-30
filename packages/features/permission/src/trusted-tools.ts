/**
 * Exact allowlist of trusted, non-privileged tools that the permission gate
 * lets through untouched.
 *
 * `ask_user_question` only displays a UI dialog; `todo_write` and
 * `goal` only read/write session-local state and UI/automatic continuation;
 * `session_recall` only reads a bounded, filtered view of the current session
 * branch (no session/file writes, tool replay, UI, or approval side effects).
 * `workflow_read` only invokes fixed read-only PhysGo v1.1 workflow engine ops
 * (load project/phase/resume, progress json, suggest-next) with a configured
 * engine binary and the session cwd; no argv/path is model supplied and it
 * performs no project/state writes or approvals.
 * None of them writes files or exposes model-supplied shell/network operations,
 * and all must stay usable even when the permission gate itself is in a
 * fail-closed state (config/workspace/sandbox errors). Matching is exact: no
 * prefixes, suffixes, case folding, or MCP namespaces.
 */

export const TRUSTED_PASS_THROUGH_TOOLS: ReadonlySet<string> = new Set([
	"ask_user_question",
	"todo_write",
	"goal",
	"session_recall",
	"session_search",
	"workflow_read",
]);

export function isTrustedPassThroughTool(toolName: string): boolean {
	return TRUSTED_PASS_THROUGH_TOOLS.has(toolName);
}
