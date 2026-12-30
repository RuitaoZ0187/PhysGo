/**
 * Minimal fixed Secret/session manifest (PLAN §5).
 *
 * This is intentionally a fixed list; there is no user-editable secret
 * manifest or protection for PhysGo/.physgo/.git/.env/node_modules in v1.
 */

import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { canonicalize, isWithin } from "./paths.ts";
import type { ExistingSecretMask, SecretEntry, SecretManifest, SecretMatch } from "./types.ts";

interface SecretSpec {
	id: string;
	label: string;
	kind: "dir" | "file" | "glob";
	/** Path relative to homeDir unless agentRelative is true. */
	rel: string;
	/** If true, path is relative to agentDir instead of homeDir. */
	agentRelative?: boolean;
	prefix?: string;
}

const SECRET_SPECS: SecretSpec[] = [
	// The entire private agent directory is application state/credentials.
	{ id: "agent-root", label: "PhysGo agent directory", kind: "dir", rel: ".", agentRelative: true },
	// --- Secret directories (read deny + bash tmpfs/remount-ro + write hard deny) ---
	{ id: "pi-sessions", label: "Pi session transcripts", kind: "dir", rel: ".pi/agent/sessions" },
	{ id: "agent-sessions", label: "Pi agent session transcripts", kind: "dir", rel: "sessions", agentRelative: true },
	{ id: "pi-subagents", label: "PhysGo subagent transcripts", kind: "dir", rel: ".pi/agent/physgo/subagents" },
	{
		id: "agent-subagents",
		label: "PhysGo agent subagent transcripts",
		kind: "dir",
		rel: "physgo/subagents",
		agentRelative: true,
	},
	{ id: "ssh", label: "SSH keys and configuration", kind: "dir", rel: ".ssh" },
	{ id: "gnupg", label: "GnuPG keyrings", kind: "dir", rel: ".gnupg" },
	{ id: "aws", label: "AWS credentials/config", kind: "dir", rel: ".aws" },
	{ id: "kube", label: "Kubernetes credentials", kind: "dir", rel: ".kube" },
	{ id: "codex", label: "Codex credentials/state", kind: "dir", rel: ".codex" },
	{ id: "docker", label: "Docker credentials", kind: "dir", rel: ".docker" },
	{ id: "gh", label: "GitHub CLI credentials", kind: "dir", rel: ".config/gh" },
	{ id: "dsh-sessions", label: "DSH session transcripts", kind: "dir", rel: ".dsh/sessions" },
	{ id: "dsh-auth", label: "DSH authentication state", kind: "dir", rel: ".dsh/dsh-auth" },
	{ id: "claude", label: "Claude credentials/state", kind: "dir", rel: ".claude" },
	{ id: "gemini", label: "Gemini credentials/state", kind: "dir", rel: ".gemini" },
	{ id: "gcloud-dir", label: "gcloud configuration", kind: "dir", rel: ".config/gcloud" },

	// --- Secret files (read deny + bash /dev/null bind + write hard deny) ---
	{ id: "pi-auth", label: "Pi auth credentials", kind: "file", rel: ".pi/agent/auth.json" },
	{ id: "agent-auth", label: "Pi agent auth credentials", kind: "file", rel: "auth.json", agentRelative: true },
	{
		id: "pi-models-store",
		label: "Pi model credentials/config store",
		kind: "file",
		rel: ".pi/agent/models-store.json",
	},
	{
		id: "agent-models-store",
		label: "Pi agent model credentials/config store",
		kind: "file",
		rel: "models-store.json",
		agentRelative: true,
	},
	{ id: "pi-models", label: "Pi model config", kind: "file", rel: ".pi/agent/models.json" },
	{ id: "agent-models", label: "Pi agent model config", kind: "file", rel: "models.json", agentRelative: true },
	{
		id: "agent-web-research",
		label: "Web research provider credentials/config",
		kind: "file",
		rel: "web-research.json",
		agentRelative: true,
	},
	{ id: "netrc", label: "netrc credentials", kind: "file", rel: ".netrc" },
	{ id: "git-credentials", label: "Git credentials", kind: "file", rel: ".git-credentials" },
	{ id: "npmrc", label: "npm credentials", kind: "file", rel: ".npmrc" },
	{ id: "pypirc", label: "PyPI credentials", kind: "file", rel: ".pypirc" },
	{
		id: "gcloud-credentials",
		label: "gcloud credentials database",
		kind: "file",
		rel: ".config/gcloud/credentials.db",
	},
	{ id: "dsh-credentials", label: "DSH credentials", kind: "file", rel: ".dsh/.credentials.yaml" },
	{ id: "dsh-codex-auth", label: "DSH Codex auth", kind: "file", rel: ".dsh/.openai-codex-auth.json" },

	// --- Glob credential backups ---
	{
		id: "dsh-credentials-glob",
		label: "DSH credential backup/temp file",
		kind: "glob",
		rel: ".dsh/.credentials.yaml.*",
		prefix: ".credentials.yaml.",
	},
];

export function buildSecretManifest(opts: {
	homeDir: string;
	agentDir: string;
	extraHomeDirs?: readonly string[];
	dataRoot?: string;
}): SecretManifest {
	const homeDir = path.resolve(opts.homeDir);
	const agentDir = path.resolve(opts.agentDir);
	const entries: SecretEntry[] = [];
	const seen = new Set<string>();
	const add = (id: string, label: string, kind: SecretEntry["kind"], rawPath: string, prefix?: string) => {
		const resolved = path.resolve(rawPath);
		const dedupeKey = `${kind}:${resolved}`;
		if (seen.has(dedupeKey)) return;
		seen.add(dedupeKey);
		entries.push({
			id,
			label,
			kind,
			path: resolved,
			canonicalPath: canonicalize(resolved),
			...(prefix ? { prefix } : {}),
		});
	};
	for (const spec of SECRET_SPECS) {
		if (spec.agentRelative) {
			add(spec.id, spec.label, spec.kind, path.join(agentDir, spec.rel), spec.prefix);
		} else {
			add(spec.id, spec.label, spec.kind, path.join(homeDir, spec.rel), spec.prefix);
		}
	}
	for (const extra of opts.extraHomeDirs ?? []) {
		if (typeof extra !== "string" || extra.trim().length === 0 || !path.isAbsolute(extra)) continue;
		const extraHome = path.resolve(extra);
		if (canonicalize(extraHome) === canonicalize(homeDir)) continue;
		for (const spec of SECRET_SPECS) {
			if (spec.agentRelative) continue;
			add(`${spec.id}-home`, spec.label, spec.kind, path.join(extraHome, spec.rel), spec.prefix);
		}
	}
	// Product data root: every version/profile directory other than the current
	// profile is old/private data and must stay unreadable through builtin tools.
	if (opts.dataRoot && path.isAbsolute(opts.dataRoot)) {
		const dataRoot = path.resolve(opts.dataRoot);
		let currentVersion: string | undefined;
		if (isWithin(dataRoot, agentDir)) {
			const rel = path.relative(dataRoot, agentDir);
			const first = rel.split(path.sep)[0];
			if (first && first !== "..") currentVersion = first;
		}
		try {
			for (const entry of readdirSync(dataRoot, { withFileTypes: true })) {
				if (entry.name === currentVersion) continue;
				if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
				add("physgo-data-old", "PhysGo old data directory", "dir", path.join(dataRoot, entry.name));
			}
		} catch {
			// Missing/unreadable data root: no extra old-data entries.
		}
	}
	// agentDir may differ from <home>/.pi/agent. If it is a different directory,
	// also protect <home>/.pi/agent equivalents that are not already covered by
	// the home-relative specs above (e.g. agentDir/sessions when agentDir moved).
	if (canonicalize(agentDir) !== canonicalize(path.join(homeDir, ".pi", "agent"))) {
		const homeAgentEntries: Array<[string, string, SecretEntry["kind"], string]> = [
			["agent-sessions-home", "Pi agent session transcripts", "dir", "sessions"],
			["agent-subagents-home", "PhysGo agent subagent transcripts", "dir", "physgo/subagents"],
			["agent-auth-home", "Pi agent auth credentials", "file", "auth.json"],
			["agent-models-store-home", "Pi agent model credentials/config store", "file", "models-store.json"],
			["agent-models-home", "Pi agent model config", "file", "models.json"],
			["agent-web-research-home", "Web research provider credentials/config", "file", "web-research.json"],
		];
		for (const [id, label, kind, rel] of homeAgentEntries) {
			add(id, label, kind, path.join(homeDir, ".pi", "agent", rel));
		}
	}
	return { homeDir: canonicalize(homeDir), agentDir: canonicalize(agentDir), entries };
}

function globMatches(entry: SecretEntry, candidate: string): boolean {
	if (entry.kind !== "glob") return false;
	const prefix = entry.prefix ?? "";
	const dirs = [path.dirname(entry.path), path.dirname(entry.canonicalPath)];
	const parent = path.dirname(candidate);
	return dirs.includes(parent) && path.basename(candidate).startsWith(prefix);
}

function entryMatchesPath(entry: SecretEntry, candidate: string): boolean {
	if (entry.kind === "dir") {
		return isWithin(entry.path, candidate) || isWithin(entry.canonicalPath, candidate);
	}
	if (entry.kind === "file") {
		return candidate === entry.path || candidate === entry.canonicalPath;
	}
	return globMatches(entry, candidate);
}

/**
 * Match a candidate path against the Secret manifest. Both the candidate's
 * lexical spelling and its canonical (symlink-resolved) form are checked, so
 * a symlink from an ordinary path into a Secret is still a hit.
 */
export function matchSecret(candidate: string, manifest: SecretManifest): SecretMatch | null {
	if (!candidate) return null;
	const lexical = path.resolve(candidate);
	const canonical = canonicalize(lexical);
	const candidates = lexical === canonical ? [lexical] : [lexical, canonical];
	for (const entry of manifest.entries) {
		for (const cand of candidates) {
			if (entryMatchesPath(entry, cand)) {
				return { hit: true, entry, label: entry.label, matchedPath: cand };
			}
		}
	}
	return null;
}

/**
 * True when `dir` is a Secret path itself or an ancestor of any Secret path.
 * Directory scans refuse such roots so recursive search cannot read secrets.
 */
export function isSecretAncestor(dir: string, manifest: SecretManifest): boolean {
	if (!dir) return false;
	const lexical = path.resolve(dir);
	const canonical = canonicalize(lexical);
	for (const entry of manifest.entries) {
		for (const target of [entry.path, entry.canonicalPath]) {
			if (isWithin(lexical, target) || isWithin(canonical, target)) return true;
		}
	}
	return false;
}

/** Return existing Secret paths (canonical mount targets) for bwrap masks. */
export function existingSecretMaskEntries(manifest: SecretManifest): ExistingSecretMask[] {
	const out: ExistingSecretMask[] = [];
	const seen = new Set<string>();
	const push = (mask: ExistingSecretMask) => {
		if (seen.has(mask.path)) return;
		seen.add(mask.path);
		out.push(mask);
	};
	const addExisting = (originalPath: string, label: string) => {
		try {
			const canonical = canonicalize(originalPath);
			const st = statSync(canonical);
			push({ path: canonical, originalPath, isDir: st.isDirectory(), label });
		} catch {
			// Missing paths cannot leak and must not be mounted (mounting a missing
			// target under a rw bind can create host mount-point side effects).
		}
	};
	// Shorter paths first so a masked directory subsumes nested Secret files
	// (mounting a file inside the empty read-only tmpfs would fail in bwrap).
	const entries = [...manifest.entries].sort((a, b) => {
		const ad = a.path.split(path.sep).length;
		const bd = b.path.split(path.sep).length;
		if (ad !== bd) return ad - bd;
		return a.path.localeCompare(b.path);
	});
	const maskedDirs: string[] = [];
	for (const entry of entries) {
		if (entry.kind === "glob") {
			const dir = path.dirname(entry.path);
			const prefix = entry.prefix ?? "";
			let names: string[];
			try {
				names = readdirSync(dir).sort();
			} catch {
				continue;
			}
			for (const name of names) {
				if (!name.startsWith(prefix)) continue;
				addExisting(path.join(dir, name), entry.label);
			}
			continue;
		}
		const canonical = canonicalize(entry.path);
		if (maskedDirs.some((dir) => isWithin(dir, canonical))) continue;
		const beforeCount = out.length;
		addExisting(entry.path, entry.label);
		if (out.length > beforeCount && out[out.length - 1].isDir) {
			maskedDirs.push(out[out.length - 1].path);
		}
	}
	return out;
}
