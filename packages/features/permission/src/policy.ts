/**
 * Pure policy decisions (PLAN §2 / §6).
 *
 * No UI calls and no filesystem writes; only metadata (stat/lstat/realpath)
 * checks are performed here. All path classification uses canonical paths and
 * records the typed spelling for display.
 */

import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { analyzeBash, UNSUPPORTED_COMMANDS } from "./bash-parse.ts";
import {
	canonicalize,
	displayPath,
	isDiscardDevice,
	isPseudoPath,
	isUnsafeWriteSystemPath,
	isWithin,
	isWithinAnyRoots,
	resolveAgainst,
	resolveReadPath,
} from "./paths.ts";
import { isSecretAncestor, matchSecret } from "./secrets.ts";
import type {
	BashEffect,
	PolicyContext,
	PolicyDecision,
	PolicyPermissionRequest,
	RequestTarget,
	ToolCategory,
} from "./types.ts";

export const CODE_PREFIX = "[permission:";

export function formatReason(code: string, message: string): string {
	return `${CODE_PREFIX}${code}] ${message}`;
}

/** Exact local web-research tool names (feature: web-research). */
export const WEB_RESEARCH_TOOLS: ReadonlySet<string> = new Set([
	"web_search",
	"web_fetch",
	"paper_resolve",
	"paper_search",
	"paper_fetch",
]);

/** Exact local background tool name (feature: background). */
export const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["background"]);

/** Exact subagent tool names (feature: subagents). Not pass-through. */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["subagent", "send_message", "list_agents"]);

export function classifyTool(toolName: string): ToolCategory {
	switch (toolName) {
		case "read":
			return "read";
		case "write":
			return "write";
		case "edit":
			return "edit";
		case "grep":
		case "find":
		case "ls":
			return "scan";
		case "bash":
			return "bash";
		case "powershell":
			return "powershell";
		case "background":
			return "background";
		case "subagent":
		case "send_message":
		case "list_agents":
			return "subagent";
		default:
			return WEB_RESEARCH_TOOLS.has(toolName) ? "web_research" : "unknown";
	}
}

export function contextFailure(ctx: PolicyContext): PolicyDecision | null {
	if (ctx.configError) {
		return {
			action: "deny",
			code: "CONFIG_ERROR",
			reason: formatReason(
				"CONFIG_ERROR",
				`Configuration error: ${ctx.configError}. All managed tools are denied (fail-closed).`,
			),
		};
	}
	if (ctx.tmpDirError) {
		return {
			action: "deny",
			code: "TMPDIR_ERROR",
			reason: formatReason(
				"TMPDIR_ERROR",
				`TMPDIR validation failed: ${ctx.tmpDirError}. All managed tools are denied (fail-closed).`,
			),
		};
	}
	if (ctx.workspaceError) {
		return {
			action: "deny",
			code: "WORKSPACE_ERROR",
			reason: formatReason(
				"WORKSPACE_ERROR",
				`Workspace validation failed: ${ctx.workspaceError}. All managed tools are denied (fail-closed).`,
			),
		};
	}
	let cwdCanonical: string;
	try {
		cwdCanonical = canonicalize(ctx.cwd);
	} catch {
		cwdCanonical = ctx.cwd;
	}
	if (cwdCanonical !== ctx.workspace) {
		return {
			action: "deny",
			code: "WORKSPACE_CHANGED",
			reason: formatReason(
				"WORKSPACE_CHANGED",
				`Session cwd (${ctx.cwd}) no longer matches the validated workspace (${ctx.workspace}); operation denied (fail-closed).`,
			),
		};
	}
	return null;
}

function targetMetadata(targetPath: string): { dev?: number; ino?: number; mode?: number; nlink?: number } {
	try {
		const st = statSync(targetPath);
		return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink };
	} catch {
		return {};
	}
}

/** Decide reads (`read`). Ordinary files anywhere are allowed except Secret and pseudo paths.
 * Reads are intentionally independent of workspace/config validity (DSH reads are
 * unconfined); only Secret masking and pseudo-fs guards apply. */
export function decideRead(_toolName: string, rawPath: string, ctx: PolicyContext): PolicyDecision {
	if (typeof rawPath !== "string" || rawPath.length === 0) {
		return { action: "deny", code: "INVALID_INPUT", reason: formatReason("INVALID_INPUT", "read requires a path") };
	}
	const resolved = resolveReadPath(rawPath, ctx.cwd, ctx.homeDir);
	const canonical = canonicalize(resolved);
	const secret = matchSecret(resolved, ctx.secrets) ?? matchSecret(canonical, ctx.secrets);
	if (secret) {
		return {
			action: "deny",
			code: "SECRET_READ",
			reason: formatReason(
				"SECRET_READ",
				`Reading ${displayPath(resolved, ctx.homeDir)} is denied: protected Secret path (${secret.label}).`,
			),
		};
	}
	if (isPseudoPath(resolved) || isPseudoPath(canonical)) {
		return {
			action: "deny",
			code: "PSEUDO_READ",
			reason: formatReason(
				"PSEUDO_READ",
				`Reading pseudo-filesystem path ${displayPath(resolved, ctx.homeDir)} is denied.`,
			),
		};
	}
	return { action: "allow", code: "ALLOW_READ", reason: "ordinary read allowed" };
}

/** Decide directory scans (`grep`, `find`, `ls`). Default target is the workspace (or cwd
 * when the workspace is invalid). Like reads, scans are independent of workspace/config
 * validity; Secret containment/ancestor and pseudo-fs guards still apply. */
export function decideScan(toolName: string, rawPath: string | undefined, ctx: PolicyContext): PolicyDecision {
	const targetRaw = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : ctx.workspace || ctx.cwd;
	const resolved = resolveAgainst(ctx.cwd, targetRaw, ctx.homeDir);
	const canonical = canonicalize(resolved);
	const secret = matchSecret(resolved, ctx.secrets) ?? matchSecret(canonical, ctx.secrets);
	if (secret) {
		return {
			action: "deny",
			code: "SECRET_SCAN",
			reason: formatReason(
				"SECRET_SCAN",
				`Scanning ${displayPath(resolved, ctx.homeDir)} is denied: it is or touches a protected Secret path (${secret.label}).`,
			),
		};
	}
	if ((isSecretAncestor(resolved, ctx.secrets) || isSecretAncestor(canonical, ctx.secrets)) && toolName !== "ls") {
		return {
			action: "deny",
			code: "SECRET_SCAN",
			reason: formatReason(
				"SECRET_SCAN",
				`Scanning ${displayPath(resolved, ctx.homeDir)} is denied: the directory is an ancestor of protected Secret paths (recursive search could read them).`,
			),
		};
	}
	if (isPseudoPath(resolved) || isPseudoPath(canonical)) {
		return {
			action: "deny",
			code: "PSEUDO_SCAN",
			reason: formatReason(
				"PSEUDO_SCAN",
				`Scanning pseudo-filesystem path ${displayPath(resolved, ctx.homeDir)} is denied.`,
			),
		};
	}
	return { action: "allow", code: "ALLOW_SCAN", reason: "scan allowed" };
}

function buildWriteTargets(canonical: string, rawPath: string, ctx: PolicyContext, operation: string): RequestTarget[] {
	const targets: RequestTarget[] = [];
	const meta = targetMetadata(canonical);
	if (meta.ino !== undefined) {
		targets.push({
			path: canonical,
			kind: "file",
			operation,
			raw: rawPath,
			display: displayPath(canonical, ctx.homeDir),
			...meta,
		});
		return targets;
	}
	// Missing target: list all missing parent directories and the final file.
	const missing: string[] = [];
	let current = canonical;
	while (true) {
		try {
			lstatSync(current);
			break;
		} catch {
			missing.unshift(current);
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	for (let i = 0; i < missing.length; i++) {
		const p = missing[i];
		const isFinal = i === missing.length - 1;
		if (isFinal) {
			const parentPath = path.dirname(canonical);
			let parentMeta: { dev?: number; ino?: number; mode?: number } = {};
			try {
				const pst = statSync(parentPath);
				parentMeta = { dev: pst.dev, ino: pst.ino, mode: pst.mode };
			} catch {
				// parent will itself be created; no identity yet
			}
			targets.push({
				path: p,
				kind: "new-file",
				operation,
				raw: rawPath,
				display: displayPath(p, ctx.homeDir),
				parentPath,
				parentDev: parentMeta.dev,
				parentIno: parentMeta.ino,
				parentMode: parentMeta.mode,
			});
		} else {
			targets.push({
				path: p,
				kind: "new-dir",
				operation,
				raw: rawPath,
				display: displayPath(p, ctx.homeDir),
			});
		}
	}
	return targets;
}

/** Decide writes/edits (`write`, `edit`). */
export function decideWrite(toolName: string, input: unknown, ctx: PolicyContext): PolicyDecision {
	const failure = contextFailure(ctx);
	if (failure) return failure;
	const params = typeof input === "string" ? { path: input } : (input as Record<string, unknown> | null);
	const rawPath = params && typeof params.path === "string" ? params.path : "";
	if (!rawPath) {
		return {
			action: "deny",
			code: "INVALID_INPUT",
			reason: formatReason("INVALID_INPUT", `${toolName} requires a path`),
		};
	}
	const resolved = resolveAgainst(ctx.cwd, rawPath, ctx.homeDir);
	const canonical = canonicalize(resolved);

	const secret = matchSecret(resolved, ctx.secrets) ?? matchSecret(canonical, ctx.secrets);
	if (secret) {
		return {
			action: "deny",
			code: "SECRET_WRITE",
			reason: formatReason(
				"SECRET_WRITE",
				`Writing ${displayPath(resolved, ctx.homeDir)} is denied: protected Secret path (${secret.label}).`,
			),
		};
	}
	if (isPseudoPath(resolved) || isPseudoPath(canonical)) {
		return {
			action: "deny",
			code: "PSEUDO_WRITE",
			reason: formatReason(
				"PSEUDO_WRITE",
				`Writing pseudo-filesystem path ${displayPath(resolved, ctx.homeDir)} is denied.`,
			),
		};
	}
	if (isDiscardDevice(resolved) || isDiscardDevice(canonical)) {
		return { action: "allow", code: "ALLOW_WRITE_DEVICE", reason: "write to /dev/null is harmless" };
	}
	if (resolved !== canonical && !isWithinAnyRoots(ctx.writableRoots, canonical)) {
		return {
			action: "deny",
			code: "SYMLINK_WRITE",
			reason: formatReason(
				"SYMLINK_WRITE",
				`Writing ${displayPath(resolved, ctx.homeDir)} is denied: the path traverses a symlink outside the workspace.`,
			),
		};
	}

	let existingStat: ReturnType<typeof statSync> | null = null;
	try {
		existingStat = statSync(canonical);
	} catch {
		existingStat = null;
	}
	if (existingStat?.isFile() && existingStat.nlink !== 1) {
		return {
			action: "deny",
			code: "HARDLINK_WRITE",
			reason: formatReason(
				"HARDLINK_WRITE",
				`Writing ${displayPath(canonical, ctx.homeDir)} is denied: the file has multiple hard links.`,
			),
		};
	}

	if (toolName === "edit") {
		// Edit of a missing/non-file target: let the native tool report its error
		// without prompting; Secret checks above already ran.
		if (!existingStat || !existingStat.isFile()) {
			return {
				action: "allow",
				code: existingStat ? "ALLOW_EDIT_NONFILE" : "ALLOW_EDIT_MISSING",
				reason: "edit target missing or not a regular file; native tool will report the error",
			};
		}
	} else {
		if (existingStat) {
			if (existingStat.isDirectory()) {
				return {
					action: "allow",
					code: "ALLOW_WRITE_NONFILE",
					reason: "write target is a directory; native tool will report the error",
				};
			}
			if (!existingStat.isFile()) {
				return {
					action: "deny",
					code: "UNSUPPORTED_TARGET",
					reason: formatReason(
						"UNSUPPORTED_TARGET",
						`Writing special file ${displayPath(canonical, ctx.homeDir)} is not supported.`,
					),
				};
			}
		}
	}

	if (isWithinAnyRoots(ctx.writableRoots, canonical)) {
		return { action: "allow", code: "ALLOW_WRITE", reason: "within writable roots" };
	}

	const targets = buildWriteTargets(canonical, rawPath, ctx, "write");
	if (targets.length === 0) {
		return {
			action: "deny",
			code: "UNSUPPORTED_TARGET",
			reason: formatReason(
				"UNSUPPORTED_TARGET",
				`Cannot determine write targets for ${displayPath(resolved, ctx.homeDir)}.`,
			),
		};
	}
	const request: PolicyPermissionRequest = {
		tool: toolName,
		targets,
	};
	return {
		action: "ask",
		code: "ASK_WRITE",
		reason: formatReason(
			"ASK_WRITE",
			`Writing ${displayPath(canonical, ctx.homeDir)} is outside the workspace and writable roots; one-time approval is required.`,
		),
		request,
	};
}

const UNSUPPORTED_EFFECT_COMMANDS = new Set(["rm", "rmdir", "unlink", "mv", "ln", "chmod", "chown", "chgrp", "mkdir"]);

function effectTarget(effect: BashEffect): string | undefined {
	return effect.canonical ?? effect.resolved;
}

function effectNeedsParentBinding(effect: BashEffect): boolean {
	if (effect.kind === "write-delete" || effect.kind === "write-meta") return true;
	if (effect.command === "mkdir" || effect.command === "ln") return true;
	if (effect.command === "mv") {
		return !(effect.kind === "write-dir" && effect.isExistingDir === true);
	}
	return false;
}

function effectOperationLabel(effect: BashEffect): string {
	switch (effect.command) {
		case "rm":
		case "rmdir":
		case "unlink":
			return "删除";
		case "mv":
			return "移动";
		case "mkdir":
			return "创建目录";
		case "chmod":
		case "chown":
		case "chgrp":
			return "修改属性";
		case "ln":
			return "创建链接";
		default:
			return "写入";
	}
}

function effectOperation(effect: BashEffect): string {
	switch (effect.command) {
		case "rm":
		case "rmdir":
		case "unlink":
			return "delete";
		case "mv":
			return "move";
		case "mkdir":
			return "mkdir";
		case "chmod":
		case "chown":
		case "chgrp":
			return "meta";
		case "ln":
			return "link";
		default:
			return "write";
	}
}

function effectDisplayText(effect: BashEffect, target: string, homeDir: string): string {
	return `${effectOperationLabel(effect)} ${displayPath(effect.resolved ?? target, homeDir)}`;
}

function isUnsafeBashTarget(
	effect: BashEffect,
	target: string,
	ctx: PolicyContext,
): { unsafe: boolean; detail?: string } {
	const home = canonicalize(ctx.homeDir);
	const agent = canonicalize(ctx.agentDir);
	if (target === "/") return { unsafe: true, detail: "filesystem root" };
	if (target === home) return { unsafe: true, detail: "HOME directory" };
	if (target === agent) return { unsafe: true, detail: "agentDir" };
	if (isPseudoPath(target)) return { unsafe: true, detail: "pseudo-filesystem path" };
	if (isUnsafeWriteSystemPath(target)) return { unsafe: true, detail: "system path" };
	if (matchSecret(target, ctx.secrets)) return { unsafe: true, detail: "Secret path" };
	if (effect.kind === "write-dir") {
		if (isSecretAncestor(target, ctx.secrets)) return { unsafe: true, detail: "directory contains Secret paths" };
		if (ctx.workspace !== target && isWithin(target, ctx.workspace)) {
			return { unsafe: true, detail: "ancestor of workspace" };
		}
		for (const root of ctx.writableRoots) {
			if (root !== target && isWithin(target, root)) {
				return { unsafe: true, detail: "ancestor of a writable root" };
			}
		}
	}
	if (effect.kind === "write-new-file") {
		if (path.dirname(target) === "/") return { unsafe: true, detail: "direct child of filesystem root" };
	}
	return { unsafe: false };
}

/** Decide bash execution (`bash`). Only write effects outside Wr matter for prompts. */
export function decideBash(command: string, ctx: PolicyContext): PolicyDecision {
	const failure = contextFailure(ctx);
	if (failure) return failure;
	if (!ctx.sandbox?.ok) {
		return {
			action: "deny",
			code: "SANDBOX_UNAVAILABLE",
			reason: formatReason(
				"SANDBOX_UNAVAILABLE",
				`bash sandbox is unavailable (${ctx.sandbox?.message ?? "probe failed"}); refusing execution with no raw-shell fallback.`,
			),
		};
	}
	if (typeof command !== "string") {
		return {
			action: "deny",
			code: "INVALID_INPUT",
			reason: formatReason("INVALID_INPUT", "bash requires a command string"),
		};
	}
	const analysis = analyzeBash(command, {
		cwd: ctx.cwd,
		homeDir: ctx.homeDir,
		writableRoots: ctx.writableRoots,
	});
	const writeEffects = analysis.effects.filter((e) => e.kind !== "read");

	// 1. Precise Secret write hard-deny (even if the target does not exist).
	for (const effect of writeEffects) {
		const target = effectTarget(effect);
		if (!target) continue;
		if (effect.dynamic) continue;
		const targetPath = effect.resolved ?? target;
		try {
			const st = statSync(canonicalize(targetPath));
			if (st.isFile() && st.nlink !== 1) {
				return {
					action: "deny",
					code: "HARDLINK_WRITE",
					reason: formatReason(
						"HARDLINK_WRITE",
						`Command writes ${displayPath(targetPath, ctx.homeDir)} which has multiple hard links: ${effect.raw}. The command was not started.`,
					),
				};
			}
		} catch {
			// Missing target: normal write policy handles it.
		}
		if (effect.kind === "unproven-write" && !effect.canonical && !effect.resolved) continue;
		const secret = matchSecret(effect.resolved ?? target, ctx.secrets) ?? matchSecret(target, ctx.secrets);
		if (secret) {
			return {
				action: "deny",
				code: "SECRET_WRITE",
				reason: formatReason(
					"SECRET_WRITE",
					`Command writes protected Secret path (${secret.label}): ${effect.raw}. The command was not started.`,
				),
			};
		}
	}

	// 2. Collect outside writes (exclude /dev/null discard).
	const outside = writeEffects.filter((effect) => {
		const target = effectTarget(effect);
		if (target && isDiscardDevice(target)) return false;
		if (!target) return true;
		return !isWithinAnyRoots(ctx.writableRoots, target);
	});
	if (outside.length === 0) {
		return {
			action: "allow",
			code: "ALLOW_BASH",
			reason: "bash allowed inside workspace-write sandbox",
		};
	}

	// 3-4. Plan every outside write. Delete/move/mkdir/meta operations require a
	// one-shot parent-directory bind (unlink/rename need write on the directory
	// entry). Any unsupported/unresolved effect stays sandboxed only.
	type PlannedEffect = { effect: BashEffect; target: string; parent?: string };
	const planned: PlannedEffect[] = [];
	const sandboxedOnly = (reason: string): PolicyDecision => ({
		action: "allow",
		code: "ALLOW_BASH_SANDBOXED",
		reason,
	});
	for (const effect of outside) {
		if (effect.kind === "unproven-write" || effect.dynamic) {
			return sandboxedOnly(
				"bash has outside writes that cannot be bound precisely; no approval popup is offered and the command runs in workspace-write sandbox only (OS will reject outside writes).",
			);
		}
		if (effectNeedsParentBinding(effect)) {
			const target = effect.resolved ?? effectTarget(effect);
			if (!target) {
				return sandboxedOnly("bash has an unresolved outside write; no approval popup is offered.");
			}
			const parent = canonicalize(path.dirname(target));
			let pst: ReturnType<typeof lstatSync>;
			try {
				pst = lstatSync(parent);
			} catch {
				return sandboxedOnly(
					"bash outside delete/move/mkdir/meta parent directory does not exist or is not accessible; runs sandboxed only.",
				);
			}
			if (!pst.isDirectory() || pst.isSymbolicLink()) {
				return sandboxedOnly(
					"bash outside delete/move/mkdir/meta parent is not a real directory; runs sandboxed only.",
				);
			}
			const parentEffect: BashEffect = {
				...effect,
				kind: "write-dir",
				exact: true,
				isExistingDir: true,
				resolved: parent,
				canonical: parent,
			};
			const unsafe = isUnsafeBashTarget(parentEffect, parent, ctx);
			if (unsafe.unsafe) {
				return {
					action: "deny",
					code: "UNSAFE_TARGET",
					reason: formatReason(
						"UNSAFE_TARGET",
						`Refusing to approve bash parent directory ${displayPath(parent, ctx.homeDir)} (${unsafe.detail}).`,
					),
				};
			}
			planned.push({ effect, target, parent });
			continue;
		}
		if (!effect.exact) {
			return sandboxedOnly(
				"bash has outside writes that cannot be bound precisely; no approval popup is offered and the command runs in workspace-write sandbox only (OS will reject outside writes).",
			);
		}
		if (
			effect.command &&
			(UNSUPPORTED_COMMANDS.has(effect.command) || UNSUPPORTED_EFFECT_COMMANDS.has(effect.command))
		) {
			return sandboxedOnly(
				"bash has outside writes that cannot be bound precisely; no approval popup is offered and the command runs in workspace-write sandbox only (OS will reject outside writes).",
			);
		}
		if (effect.kind === "write-dir" && !effect.isExistingDir) {
			return sandboxedOnly(
				"bash has outside writes that cannot be bound precisely; no approval popup is offered and the command runs in workspace-write sandbox only (OS will reject outside writes).",
			);
		}
		const target = effectTarget(effect);
		if (!target) {
			return sandboxedOnly("bash has an unresolved outside write; no approval popup is offered.");
		}
		const unsafe = isUnsafeBashTarget(effect, target, ctx);
		if (unsafe.unsafe) {
			return {
				action: "deny",
				code: "UNSAFE_TARGET",
				reason: formatReason(
					"UNSAFE_TARGET",
					`Refusing to approve bash write target ${displayPath(target, ctx.homeDir)} (${unsafe.detail}).`,
				),
			};
		}
		planned.push({ effect, target });
	}

	// 5. All outside writes are bindable: ask once for the whole command.
	const targets: RequestTarget[] = [];
	const byKey = new Map<string, RequestTarget>();
	for (const plan of planned) {
		const effect = plan.effect;
		let requestTarget: RequestTarget;
		if (plan.parent) {
			const meta = targetMetadata(plan.parent);
			requestTarget = {
				path: plan.parent,
				operationPath: plan.target,
				kind: "directory",
				operation: effectOperation(effect),
				raw: effect.raw,
				display: `${effectDisplayText(effect, plan.target, ctx.homeDir)}（临时写父目录 ${displayPath(plan.parent, ctx.homeDir)}）`,
				recursive: true,
				...meta,
			};
		} else if (effect.kind === "write-new-file") {
			const target = plan.target;
			const parentPath = canonicalize(path.dirname(target));
			let parentMeta: { dev?: number; ino?: number; mode?: number } = {};
			try {
				const pst = statSync(parentPath);
				parentMeta = { dev: pst.dev, ino: pst.ino, mode: pst.mode };
			} catch {
				// exactness already guarantees an existing parent directory
			}
			requestTarget = {
				path: target,
				kind: "new-file",
				operation: effectOperation(effect),
				raw: effect.raw,
				display: effectDisplayText(effect, target, ctx.homeDir),
				parentPath,
				parentDev: parentMeta.dev,
				parentIno: parentMeta.ino,
				parentMode: parentMeta.mode,
			};
		} else if (effect.kind === "write-dir") {
			const target = plan.target;
			const meta = targetMetadata(target);
			requestTarget = {
				path: target,
				kind: "directory",
				operation: effectOperation(effect),
				raw: effect.raw,
				display: effectDisplayText(effect, target, ctx.homeDir),
				recursive: true,
				...meta,
			};
		} else {
			const target = plan.target;
			const meta = targetMetadata(target);
			requestTarget = {
				path: target,
				kind: "file",
				operation: effectOperation(effect),
				raw: effect.raw,
				display: effectDisplayText(effect, target, ctx.homeDir),
				...meta,
			};
		}
		const key = JSON.stringify([
			requestTarget.kind,
			requestTarget.operation,
			requestTarget.path,
			requestTarget.operationPath,
		]);
		const existing = byKey.get(key);
		if (existing) {
			if (existing.display && requestTarget.display && !existing.display.includes(requestTarget.display)) {
				existing.display = `${existing.display}；${requestTarget.display}`;
			}
			continue;
		}
		byKey.set(key, requestTarget);
		targets.push(requestTarget);
	}
	if (targets.length === 0) {
		return {
			action: "allow",
			code: "ALLOW_BASH_SANDBOXED",
			reason: "bash outside write target set is empty after normalization; sandboxed only.",
		};
	}
	const request: PolicyPermissionRequest = {
		tool: "bash",
		targets,
	};
	return {
		action: "ask",
		code: "ASK_BASH",
		reason: formatReason(
			"ASK_BASH",
			"bash writes outside the workspace and writable roots; one-time approval is required for the listed target(s).",
		),
		request,
	};
}

export function denyUnclassified(toolName: string): PolicyDecision {
	return {
		action: "deny",
		code: "UNCLASSIFIED_TOOL",
		reason: formatReason(
			"UNCLASSIFIED_TOOL",
			`Tool "${toolName}" is not classified by permission; unknown tools are denied (fail-closed).`,
		),
	};
}

export function denyPowershell(): PolicyDecision {
	return {
		action: "deny",
		code: "POWERSHELL_DENIED",
		reason: formatReason(
			"POWERSHELL_DENIED",
			"PowerShell is not supported on this Linux-only workspace-write profile; denied (fail-closed).",
		),
	};
}

/**
 * Web research tools perform network reads through web-research feature's own
 * policy/guard (default off, explicit domains). The permission gate only
 * classifies the exact five tool names and keeps them fail-closed when the
 * managed session context is invalid; it does not grant network access itself.
 */
export function decideWebResearch(toolName: string, ctx: PolicyContext): PolicyDecision {
	if (!WEB_RESEARCH_TOOLS.has(toolName)) return denyUnclassified(toolName);
	const failure = contextFailure(ctx);
	if (failure) return failure;
	return {
		action: "allow",
		code: "ALLOW_WEB_RESEARCH",
		reason: formatReason(
			"ALLOW_WEB_RESEARCH",
			"exact web-research tool allowed; network policy is enforced by the web-research feature.",
		),
	};
}

/**
 * The single background tool may start/stop/inspect background jobs. Its
 * `run` action MUST delegate command execution to the registered bash tool
 * via ctx.executeTool("bash", ...), so the permission bash sandbox/approval
 * gate remains authoritative. This gate only admits the exact tool name.
 */
export function decideBackgroundTool(toolName: string, ctx: PolicyContext): PolicyDecision {
	if (!BACKGROUND_TOOLS.has(toolName)) return denyUnclassified(toolName);
	const failure = contextFailure(ctx);
	if (failure) return failure;
	return {
		action: "allow",
		code: "ALLOW_BACKGROUND",
		reason: formatReason(
			"ALLOW_BACKGROUND",
			"exact background tool allowed; shell execution delegates to the permission-gated bash tool.",
		),
	};
}

/**
 * Subagent control tools (feature: subagents): exactly subagent, send_message,
 * list_agents. They may spawn/control child model processes, so they are not
 * trusted pass-through; this gate only admits the exact names while the
 * managed session context is valid. Runtime dispatch still performs its own
 * readiness/permission/codex-gate checks.
 */
export function decideSubagentTool(toolName: string, ctx: PolicyContext): PolicyDecision {
	if (!SUBAGENT_TOOLS.has(toolName)) return denyUnclassified(toolName);
	const failure = contextFailure(ctx);
	if (failure) return failure;
	return {
		action: "allow",
		code: "ALLOW_SUBAGENT",
		reason: formatReason(
			"ALLOW_SUBAGENT",
			"exact subagent tool allowed; child processes remain permission-gated and fail-closed without UI approval.",
		),
	};
}
