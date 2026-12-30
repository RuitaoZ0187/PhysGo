/**
 * Subagent return-envelope parsing and host-side acceptance checks.
 * Returns content is untrusted: artifact paths are canonicalized and bounded
 * to the workspace/writable roots, rejecting Secret/pseudo paths and symlink
 * escapes; never bypasses permission or reads arbitrary large files.
 */
import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export type TaskMode = "artifact" | "evidence";

export interface ReturnEnvelope {
	status?: string;
	task_mode?: string;
	verdict?: string;
	summary?: string;
	files_written?: string[];
	evidence?: unknown[];
	discrepancies?: unknown[];
	[key: string]: unknown;
}

export interface AcceptanceResult {
	verdict: "pass" | "warning" | "needs_revision" | "unverified";
	taskMode: TaskMode;
	envelope?: ReturnEnvelope;
	filesVerified: string[];
	errors: string[];
	summary: string;
}

function canonicalOrResolve(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function isWithin(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function extractJsonCandidates(text: string): string[] {
	const out: string[] = [];
	const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
	let m: RegExpExecArray | null = fenceRe.exec(text);
	while (m) {
		if (m[1]?.trim()) out.push(m[1].trim());
		m = fenceRe.exec(text);
	}
	const trimmed = text.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) out.push(trimmed);
	// Fallback: brace scan from each occurrence of "physgo_return".
	let search = 0;
	while (true) {
		const marker = text.indexOf('"physgo_return"', search);
		if (marker < 0) break;
		const start = text.lastIndexOf("{", marker);
		if (start >= 0) {
			let depth = 0;
			let inString = false;
			let escaped = false;
			for (let i = start; i < text.length; i++) {
				const ch = text[i];
				if (inString) {
					if (escaped) escaped = false;
					else if (ch === "\\") escaped = true;
					else if (ch === '"') inString = false;
					continue;
				}
				if (ch === '"') inString = true;
				else if (ch === "{") depth++;
				else if (ch === "}") {
					depth--;
					if (depth === 0) {
						out.push(text.slice(start, i + 1));
						break;
					}
				}
			}
		}
		search = marker + 1;
	}
	return out;
}

export function parseReturnEnvelope(text: string): { envelope?: ReturnEnvelope; error?: string } {
	if (typeof text !== "string" || text.trim().length === 0) {
		return { error: "no final assistant text / return envelope" };
	}
	const candidates = extractJsonCandidates(text);
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === "object" && parsed.physgo_return && typeof parsed.physgo_return === "object") {
				return { envelope: parsed.physgo_return as ReturnEnvelope };
			}
			if (
				parsed &&
				typeof parsed === "object" &&
				(typeof parsed.status === "string" || typeof parsed.verdict === "string")
			) {
				return { envelope: parsed as ReturnEnvelope };
			}
		} catch {
			// try next candidate
		}
	}
	return { error: "no valid physgo_return JSON envelope found" };
}

export interface VerifyArtifactOptions {
	workspace: string;
	writableRoots?: string[];
	agentDir?: string;
	homeDir?: string;
}

export function verifyArtifactPath(
	rawPath: string,
	opts: VerifyArtifactOptions,
): { ok: boolean; canonical?: string; error?: string } {
	if (typeof rawPath !== "string" || rawPath.trim().length === 0) return { ok: false, error: "empty artifact path" };
	const workspace = canonicalOrResolve(opts.workspace);
	const roots = [workspace, ...(opts.writableRoots ?? []).map(canonicalOrResolve)];
	const candidateRaw = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspace, rawPath);
	const lexical = path.resolve(candidateRaw);
	if (!path.isAbsolute(rawPath)) {
		// relative paths are resolved against workspace; absolute allowed if inside roots
	}
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(lexical);
	} catch {
		return { ok: false, error: `artifact not found: ${rawPath}` };
	}
	if (st.isSymbolicLink()) {
		// allow only if canonical target still inside allowed roots (canonicalization checks below)
	}
	let canonical: string;
	try {
		canonical = realpathSync(lexical);
	} catch {
		return { ok: false, error: `artifact cannot be resolved: ${rawPath}` };
	}
	if (canonical.startsWith("/proc/") || canonical.startsWith("/sys/") || canonical.startsWith("/dev/")) {
		return { ok: false, error: `pseudo path rejected: ${rawPath}` };
	}
	const agentDir = opts.agentDir ? canonicalOrResolve(opts.agentDir) : undefined;
	const homeDir = opts.homeDir ? canonicalOrResolve(opts.homeDir) : undefined;
	if (agentDir && isWithin(agentDir, canonical))
		return { ok: false, error: `artifact inside agentDir/Secret area rejected: ${rawPath}` };
	if (homeDir && isWithin(path.join(homeDir, ".ssh"), canonical))
		return { ok: false, error: `secret path rejected: ${rawPath}` };
	if (!roots.some((root) => isWithin(root, canonical))) {
		return { ok: false, error: `artifact outside workspace/writable roots: ${rawPath}` };
	}
	let st2: ReturnType<typeof statSync>;
	try {
		st2 = statSync(canonical);
	} catch {
		return { ok: false, error: `artifact cannot be stat'ed: ${rawPath}` };
	}
	if (!st2.isFile()) return { ok: false, error: `artifact is not a regular file: ${rawPath}` };
	try {
		// Bounded readability check only (not content or size validation): read 1 byte.
		// Artifact file size is intentionally not capped; callers must not treat
		// this pass as proof of content completeness or bounded file storage.
		const fd = openSync(canonical, "r");
		try {
			const buf = Buffer.alloc(1);
			readSync(fd, buf, 0, 1, 0);
		} finally {
			closeSync(fd);
		}
	} catch {
		return { ok: false, error: `artifact unreadable: ${rawPath}` };
	}
	return { ok: true, canonical };
}

export function validateAcceptance(input: {
	text: string;
	taskMode: TaskMode;
	verifyFile?: (filename: string) => ReturnType<typeof verifyArtifactPath>;
	workspace: string;
	writableRoots?: string[];
	agentDir?: string;
	homeDir?: string;
}): AcceptanceResult {
	const parsed = parseReturnEnvelope(input.text);
	if (!parsed.envelope) {
		return {
			verdict: "needs_revision",
			taskMode: input.taskMode,
			filesVerified: [],
			errors: [parsed.error ?? "missing envelope"],
			summary: "Return envelope missing or invalid.",
		};
	}
	const env = parsed.envelope;
	const errors: string[] = [];
	const filesVerified: string[] = [];
	if (env.task_mode && env.task_mode !== input.taskMode) {
		errors.push(`task_mode mismatch: envelope=${String(env.task_mode)} expected=${input.taskMode}`);
	}
	let verdict: AcceptanceResult["verdict"] = "pass";
	if (env.status && !["completed", "pass"].includes(String(env.status))) {
		verdict = env.verdict === "fail" || String(env.status) === "failed" ? "needs_revision" : "warning";
	}
	if (env.verdict === "fail") verdict = "needs_revision";
	else if (env.verdict === "warning" && verdict === "pass") verdict = "warning";

	if (input.taskMode === "artifact") {
		if (!Array.isArray(env.files_written) || env.files_written.length === 0) {
			errors.push("artifact mode requires non-empty files_written");
		} else {
			for (const raw of env.files_written) {
				if (typeof raw !== "string" || !raw.trim()) {
					errors.push("invalid artifact name");
					continue;
				}
				const verified = input.verifyFile
					? input.verifyFile(String(raw))
					: verifyArtifactPath(String(raw), {
							workspace: input.workspace,
							writableRoots: input.writableRoots,
							agentDir: input.agentDir,
							homeDir: input.homeDir,
						});
				if (verified.ok && verified.canonical) filesVerified.push(verified.canonical);
				else errors.push(verified.error ?? `invalid artifact: ${String(raw)}`);
			}
		}
		if (typeof env.summary !== "string" || env.summary.trim().length === 0)
			errors.push("artifact mode requires summary");
	} else {
		if (!Array.isArray(env.evidence) || env.evidence.length === 0) {
			errors.push("evidence mode requires non-empty evidence");
		} else {
			const bad = env.evidence.filter((e) => {
				if (typeof e === "string") return e.trim().length === 0;
				return e === null || typeof e !== "object" || Array.isArray(e) || Object.keys(e).length === 0;
			});
			if (bad.length > 0) errors.push("evidence entries must be non-empty strings or objects");
		}
	}
	if (errors.length > 0) verdict = "needs_revision";
	return {
		verdict,
		taskMode: input.taskMode,
		envelope: env,
		filesVerified,
		errors,
		summary: errors.length > 0 ? errors.join("; ") : String(env.summary ?? "ok"),
	};
}
