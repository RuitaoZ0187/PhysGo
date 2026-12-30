/**
 * Minimal agentDir-only configuration loader (PLAN §6.7).
 *
 * Reads only `join(agentDir, "permission.json")`. There is no project
 * override and no environment-variable configuration of permissions.
 */

import { lstatSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalize, defaultHomeDir, expandHomePath, isSystemRoot } from "./paths.ts";
import { buildSecretManifest, isSecretAncestor, matchSecret } from "./secrets.ts";
import type { Config, ConfigLoadResult, SecretManifest } from "./types.ts";

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
export const MIN_APPROVAL_TIMEOUT_MS = 1_000;
export const MAX_APPROVAL_TIMEOUT_MS = 600_000;

export function defaultConfig(): Config {
	return {
		schemaVersion: 1,
		additionalWritableRoots: [],
		approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
	};
}

function validateAdditionalRoot(
	raw: string,
	homeDir: string,
	agentDir: string,
	manifest: SecretManifest,
): { path?: string; error?: string } {
	if (typeof raw !== "string" || raw.length === 0)
		return { error: "additionalWritableRoots entries must be non-empty strings" };
	const expanded = expandHomePath(raw, homeDir);
	if (!path.isAbsolute(expanded)) {
		return { error: `additional writable root must be absolute: ${raw}` };
	}
	const resolved = path.resolve(expanded);
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(resolved);
	} catch (error) {
		return { error: `additional writable root does not exist: ${raw} (${(error as Error).message})` };
	}
	if (lst.isSymbolicLink()) return { error: `additional writable root cannot be a symlink: ${raw}` };
	if (!lst.isDirectory()) return { error: `additional writable root is not a directory: ${raw}` };
	const canonical = canonicalize(resolved);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(canonical);
	} catch {
		return { error: `additional writable root cannot be resolved: ${raw}` };
	}
	if (!st.isDirectory()) return { error: `additional writable root is not a directory: ${raw}` };
	const canonHome = canonicalize(homeDir);
	const canonAgent = canonicalize(agentDir);
	if (canonical === "/") return { error: "additional writable root cannot be /" };
	if (canonical === canonHome) return { error: "additional writable root cannot be HOME" };
	if (canonical === canonAgent) return { error: "additional writable root cannot be agentDir" };
	if (isSystemRoot(canonical, [os.tmpdir(), process.env.TMPDIR ?? ""].filter(Boolean) as string[])) {
		return { error: `additional writable root cannot be a system/temp root: ${raw}` };
	}
	if (matchSecret(canonical, manifest)) {
		return { error: `additional writable root cannot overlap a Secret path: ${raw}` };
	}
	if (isSecretAncestor(canonical, manifest)) {
		return { error: `additional writable root cannot contain a Secret path: ${raw}` };
	}
	return { path: canonical };
}

function parseConfigWithContext(text: string, homeDir: string, agentDir: string): { config?: Config; error?: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { error: `invalid JSON: ${(error as Error).message}` };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { error: "configuration must be a JSON object" };
	}
	const obj = parsed as Record<string, unknown>;
	const allowedKeys = new Set(["schemaVersion", "additionalWritableRoots", "approvalTimeoutMs"]);
	for (const key of Object.keys(obj)) {
		if (!allowedKeys.has(key)) return { error: `unknown config key: ${key}` };
	}
	if (obj.schemaVersion !== 1) {
		return { error: "schemaVersion must be 1" };
	}
	let approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
	if (obj.approvalTimeoutMs !== undefined) {
		if (
			typeof obj.approvalTimeoutMs !== "number" ||
			!Number.isFinite(obj.approvalTimeoutMs) ||
			!Number.isInteger(obj.approvalTimeoutMs) ||
			obj.approvalTimeoutMs <= 0
		) {
			return { error: "approvalTimeoutMs must be a positive integer" };
		}
		approvalTimeoutMs = Math.min(MAX_APPROVAL_TIMEOUT_MS, Math.max(MIN_APPROVAL_TIMEOUT_MS, obj.approvalTimeoutMs));
	}
	const manifest = buildSecretManifest({ homeDir, agentDir });
	let rootsRaw: unknown = [];
	if (obj.additionalWritableRoots !== undefined) {
		if (!Array.isArray(obj.additionalWritableRoots)) {
			return { error: "additionalWritableRoots must be an array of strings" };
		}
		rootsRaw = obj.additionalWritableRoots;
	}
	const roots: string[] = [];
	for (const raw of rootsRaw as unknown[]) {
		if (typeof raw !== "string") return { error: "additionalWritableRoots entries must be strings" };
		const result = validateAdditionalRoot(raw, homeDir, agentDir, manifest);
		if (result.error || !result.path) return { error: result.error ?? "invalid additional writable root" };
		if (!roots.includes(result.path)) roots.push(result.path);
	}
	return {
		config: {
			schemaVersion: 1,
			additionalWritableRoots: roots,
			approvalTimeoutMs,
		},
	};
}

/** Load `join(agentDir, "permission.json")`. Missing file → defaults. */
export function loadConfig(agentDir: string, opts: { homeDir?: string } = {}): ConfigLoadResult {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0 || !path.isAbsolute(agentDir)) {
		return { error: "agentDir must be an explicit absolute path", path: "" };
	}
	const configPath = path.join(agentDir, "permission.json");
	const homeDir = opts.homeDir ?? defaultHomeDir();
	let text: string;
	try {
		text = readFileSync(configPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { config: defaultConfig(), path: configPath };
		return { error: `cannot read config ${configPath}: ${(error as Error).message}`, path: configPath };
	}
	const parsed = parseConfigWithContext(text, homeDir, agentDir);
	return { ...parsed, path: configPath };
}
