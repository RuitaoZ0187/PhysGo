/**
 * Shared types for permission.
 *
 * The permission service implements one fixed mode: workspace-write.
 * - Ordinary reads are allowed everywhere except the minimal Secret manifest
 *   and pseudo-filesystem paths.
 * - Writes default to workspace + additionalWritableRoots + temp roots.
 * - Outside writes return an `ask` policy decision; the runtime owns the
 *   one-time approval/grant flow (headless permission only produces decisions).
 */

import type { PermissionTargetKind } from "@physgo/contracts";

export type TargetKind = PermissionTargetKind;

export interface RequestTarget {
	/** Canonical absolute path that will be operated on. */
	path: string;
	kind: TargetKind;
	/** Operation class used for session-scoped grants (write/delete/move/...). */
	operation?: string;
	/** Exact operation target when the sandbox must bind its parent directory. */
	operationPath?: string;
	/** Original spelling supplied by the model/tool, for display only. */
	raw?: string;
	/** Human-friendly path (~ shortened), for display only. */
	display?: string;
	/** True when a directory target will be bind-mounted recursively. */
	recursive?: boolean;
	/** Identity metadata captured at decision time, rechecked before execution. */
	dev?: number;
	ino?: number;
	mode?: number;
	nlink?: number;
	/** For new-file targets: canonical parent directory identity. */
	parentPath?: string;
	parentDev?: number;
	parentIno?: number;
	parentMode?: number;
}

export interface PolicyPermissionRequest {
	tool: string;
	targets: RequestTarget[];
}

export interface PolicyContext {
	/** Canonical session workspace (Wk). */
	workspace: string;
	/** Canonical current cwd; callers check it still equals workspace. */
	cwd: string;
	writableRoots: readonly string[];
	homeDir: string;
	agentDir: string;
	secrets: SecretManifest;
	configError?: string;
	workspaceError?: string;
	tmpDirError?: string;
	sandbox?: { ok: boolean; message?: string };
}

export type PolicyDecision =
	| {
			action: "allow";
			code: string;
			reason?: string;
	  }
	| {
			action: "deny";
			code: string;
			reason: string;
	  }
	| {
			action: "ask";
			code: string;
			reason: string;
			request: PolicyPermissionRequest;
	  };

export type ToolCategory =
	| "read"
	| "write"
	| "edit"
	| "scan"
	| "bash"
	| "powershell"
	| "web_research"
	| "background"
	| "subagent"
	| "unknown";

export interface Config {
	schemaVersion: 1;
	additionalWritableRoots: string[];
	approvalTimeoutMs: number;
}

export interface ConfigLoadResult {
	config?: Config;
	error?: string;
	path?: string;
}

export interface SecretEntry {
	id: string;
	label: string;
	kind: "dir" | "file" | "glob";
	/** Absolute lexical path constructed from homeDir/agentDir. */
	path: string;
	/** Canonical path of the entry (or its parent for glob entries). */
	canonicalPath: string;
	/** Glob basename prefix (for kind === "glob"). */
	prefix?: string;
}

export interface SecretManifest {
	homeDir: string;
	agentDir: string;
	entries: SecretEntry[];
}

export interface SecretMatch {
	hit: true;
	entry: SecretEntry;
	label: string;
	matchedPath: string;
}

export interface ExistingSecretMask {
	/** Canonical existing path to mount over. */
	path: string;
	/** Original configured/glob path (may be a symlink). */
	originalPath: string;
	isDir: boolean;
	label: string;
}

/** Effects detected by the dependency-free conservative bash analyzer. */
export type BashEffectKind =
	| "read"
	| "write-file"
	| "write-dir"
	| "write-new-file"
	| "write-delete"
	| "write-meta"
	| "unproven-write";

export interface BashEffect {
	kind: BashEffectKind;
	/** Raw token / redirect target text. */
	raw: string;
	/** Lexical absolute path resolved against effective cwd, when exact. */
	resolved?: string;
	/** Canonical path (symlinks resolved), when exact. */
	canonical?: string;
	/** True only when the target can be bound precisely for one call. */
	exact: boolean;
	source: "redirect" | "command" | "shell";
	command?: string;
	dynamic?: boolean;
	/** True when the target names an existing real directory. */
	isExistingDir?: boolean;
}

export interface BashAnalysis {
	effects: BashEffect[];
	/** Write effects outside the provided writable roots (all writes if no roots supplied). */
	outsideWrites: BashEffect[];
	unresolvedWrite: boolean;
	parseOk: boolean;
}

export interface PreparedTarget {
	path: string;
	kind: TargetKind;
	dev: number;
	ino: number;
	mode: number;
	createdPlaceholder?: boolean;
	recursive?: boolean;
}
