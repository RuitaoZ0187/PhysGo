// Local-only Git helpers for new-format projects. They never talk to a remote,
// disable project hooks and signing, and commit only the requested working tree scope
// while leaving unrelated index and worktree state untouched.
import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	type Stats,
	statSync,
	unlinkSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface LocalGitResult {
	readonly ok: boolean;
	readonly initialized?: boolean;
	readonly committed?: boolean;
	readonly reason?: string;
	readonly repoRoot?: string;
	readonly commit?: string;
	readonly branch?: string;
	readonly files?: readonly string[];
	readonly error?: string;
	readonly conflict?: boolean;
}

const GIT_GLOBAL_ARGS = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"commit.gpgsign=false",
	"-c",
	"core.quotepath=false",
	"-c",
	"core.fsmonitor=false",
] as const;

const MAX_SCOPE_FILES = 256;
const MAX_MESSAGE_LENGTH = 4000;
const FORBIDDEN_COMPONENTS = new Set([".git", "node_modules", "venv", "__pycache__"]);
const FALLBACK_NAME = "PhysGo Agent";
const FALLBACK_EMAIL = "physgo@local";

interface GitOutcome {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly error?: string;
}

interface PathValidation {
	readonly ok: true;
	readonly exists: boolean;
}

type PathValidationFailure = { readonly ok: false; readonly error: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isMissingError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	const code = (error as { code?: unknown }).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function resolveGitBinary(): string | undefined {
	for (const candidate of ["/usr/bin/git", "/usr/local/bin/git"]) {
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// try the next candidate
		}
	}
	const searchPath = process.env.PATH ?? "";
	for (const directory of searchPath.split(delimiter)) {
		if (directory.length === 0) continue;
		const candidate = join(directory, "git");
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

function gitEnvironment(readOnly: boolean): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_CEILING_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
		"GIT_SHALLOW_FILE",
		"GIT_GRAFT_FILE",
		"GIT_CONFIG_PARAMETERS",
		"GIT_CONFIG_COUNT",
	]) {
		delete env[key];
	}
	for (const key of Object.keys(env)) {
		if (/^GIT_CONFIG_(?:KEY|VALUE)_/.test(key)) delete env[key];
	}
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.LC_ALL = "C";
	env.LANG = "C";
	if (readOnly) env.GIT_OPTIONAL_LOCKS = "0";
	else delete env.GIT_OPTIONAL_LOCKS;
	return env;
}

function runGit(
	args: readonly string[],
	cwd: string,
	readOnly = false,
	envOverrides?: Readonly<Record<string, string>>,
): GitOutcome {
	const binary = resolveGitBinary();
	if (!binary) {
		return {
			status: null,
			stdout: "",
			stderr: "",
			error: "Git executable not found (checked /usr/bin/git, /usr/local/bin/git and PATH)",
		};
	}
	try {
		const env = gitEnvironment(readOnly);
		if (envOverrides) Object.assign(env, envOverrides);
		const result = spawnSync(binary, [...GIT_GLOBAL_ARGS, ...args], {
			cwd,
			env,
			encoding: "utf8",
			shell: false,
			maxBuffer: 16 * 1024 * 1024,
		});
		const stdout = typeof result.stdout === "string" ? result.stdout : "";
		const stderr = typeof result.stderr === "string" ? result.stderr : "";
		if (result.error) {
			return { status: result.status, stdout, stderr, error: result.error.message };
		}
		return { status: result.status, stdout, stderr };
	} catch (error) {
		return { status: null, stdout: "", stderr: "", error: errorMessage(error) };
	}
}

function failureDetail(outcome: GitOutcome): string {
	const lines = [outcome.stderr.trim(), outcome.stdout.trim()].filter((line) => line.length > 0);
	const detail = lines.join("\n");
	const combined = outcome.error ? (detail ? `${outcome.error}: ${detail}` : outcome.error) : detail;
	if (combined.length > 0) return combined.slice(0, 8000);
	return `git exited with status ${outcome.status ?? "unknown"}`;
}

function classifyGitFailure(outcome: GitOutcome): { readonly conflict: boolean; readonly reason?: string } {
	const text = `${outcome.stderr}\n${outcome.stdout}`.toLowerCase();
	if (/\.lock\b|lock file|another git process|unable to create .*\.lock/.test(text)) {
		return { conflict: true, reason: "locked" };
	}
	if (
		/conflict|unmerged|needs merge|during a merge|you have not concluded your merge|resolve your current index/.test(
			text,
		)
	) {
		return { conflict: true, reason: "conflict" };
	}
	return { conflict: false };
}

function validateDirectory(input: string, label: string): { ok: true; path: string } | PathValidationFailure {
	if (typeof input !== "string" || input.length === 0 || input.includes("\0")) {
		return { ok: false, error: `${label} must be a non-empty path` };
	}
	const absolute = resolve(input);
	let stat: Stats;
	try {
		stat = lstatSync(absolute);
	} catch (error) {
		return { ok: false, error: `${label} does not exist: ${absolute} (${errorMessage(error)})` };
	}
	if (stat.isSymbolicLink()) return { ok: false, error: `${label} must not be a symbolic link: ${absolute}` };
	if (!stat.isDirectory()) return { ok: false, error: `${label} is not a directory: ${absolute}` };
	return { ok: true, path: absolute };
}

function validateMessage(message: unknown): { ok: true; value: string } | PathValidationFailure {
	if (typeof message !== "string") return { ok: false, error: "Commit message must be a string" };
	if (message.includes("\0")) return { ok: false, error: "Commit message must not contain NUL" };
	if (message.trim().length === 0) return { ok: false, error: "Commit message must not be empty" };
	if (message.length > MAX_MESSAGE_LENGTH) {
		return { ok: false, error: `Commit message must not exceed ${MAX_MESSAGE_LENGTH} characters` };
	}
	return { ok: true, value: message };
}

function validateRelativePath(file: unknown, projectRoot: string): PathValidation | PathValidationFailure {
	if (typeof file !== "string") return { ok: false, error: "File path must be a string" };
	if (file.length === 0) return { ok: false, error: "File path must not be empty" };
	if (file.trim() !== file)
		return { ok: false, error: `File path must not have leading or trailing whitespace: ${file}` };
	if (file.includes("\0")) return { ok: false, error: "File path must not contain NUL" };
	if (file.includes("\n") || file.includes("\r")) return { ok: false, error: "File path must not contain newlines" };
	if (file.includes("\\")) return { ok: false, error: `File path must not contain backslashes: ${file}` };
	if (isAbsolute(file) || file.startsWith("/")) return { ok: false, error: `File path must be relative: ${file}` };
	if (/^[A-Za-z]:/.test(file)) return { ok: false, error: `File path must be relative: ${file}` };
	const segments = file.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			return { ok: false, error: `File path has an invalid component: ${file}` };
		}
		if (FORBIDDEN_COMPONENTS.has(segment)) {
			return { ok: false, error: `File path uses forbidden component "${segment}": ${file}` };
		}
	}
	let current = projectRoot;
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index]!;
		current = join(current, segment);
		let stat: Stats;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if (isMissingError(error)) return { ok: true, exists: false };
			return { ok: false, error: `Cannot inspect project path ${file}: ${errorMessage(error)}` };
		}
		if (stat.isSymbolicLink()) return { ok: false, error: `File path traverses a symbolic link: ${file}` };
		if (index < segments.length - 1) {
			if (!stat.isDirectory()) return { ok: false, error: `Parent of file path is not a directory: ${file}` };
			continue;
		}
		if (stat.isDirectory()) return { ok: false, error: `File path is a directory: ${file}` };
		if (!stat.isFile()) return { ok: false, error: `File path is not a regular file: ${file}` };
		return { ok: true, exists: true };
	}
	return { ok: true, exists: false };
}

function repoRelativePath(projectRoot: string, repoRoot: string, file: string): string | undefined {
	const absolute = resolve(projectRoot, file);
	const rel = relative(repoRoot, absolute);
	if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
	const normalized = rel.split(sep).join("/");
	if (normalized.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		return undefined;
	}
	return normalized;
}

function readBranch(repoRoot: string): string | undefined {
	const result = runGit(["symbolic-ref", "--short", "HEAD"], repoRoot, true);
	if (result.status !== 0) return undefined;
	const branch = result.stdout.trim();
	return branch.length > 0 ? branch : undefined;
}

function pathInIndex(repoRoot: string, repoRelative: string): boolean {
	const result = runGit(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", repoRelative], repoRoot, true);
	return result.status === 0;
}

function pathInHead(repoRoot: string, repoRelative: string): boolean {
	const result = runGit(
		["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", repoRelative],
		repoRoot,
		true,
	);
	if (result.status !== 0) return false;
	return result.stdout.split("\0").includes(repoRelative);
}

function findGitLock(gitDir: string): string | undefined {
	try {
		for (const entry of readdirSync(gitDir, { withFileTypes: true })) {
			if (entry.name.endsWith(".lock")) return join(gitDir, entry.name);
		}
	} catch {
		return undefined;
	}
	const scan = (directory: string, depth: number): string | undefined => {
		if (depth > 6) return undefined;
		let entries: Dirent[];
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return undefined;
		}
		for (const entry of entries) {
			if (entry.name.endsWith(".lock")) return join(directory, entry.name);
			if (entry.isDirectory()) {
				const found = scan(join(directory, entry.name), depth + 1);
				if (found) return found;
			}
		}
		return undefined;
	};
	return scan(join(gitDir, "refs"), 0);
}

function identityFallbackArgs(repoRoot: string): string[] {
	const args: string[] = [];
	const name = runGit(["config", "user.name"], repoRoot, true);
	if (name.status !== 0 || name.stdout.trim().length === 0) args.push("-c", `user.name=${FALLBACK_NAME}`);
	const email = runGit(["config", "user.email"], repoRoot, true);
	if (email.status !== 0 || email.stdout.trim().length === 0) args.push("-c", `user.email=${FALLBACK_EMAIL}`);
	return args;
}

export function findGitRepoRoot(startDir: string): string | undefined {
	try {
		if (typeof startDir !== "string" || startDir.length === 0 || startDir.includes("\0")) return undefined;
		const absolute = resolve(startDir);
		const startStat = lstatSync(absolute);
		if (startStat.isSymbolicLink() || !startStat.isDirectory()) return undefined;
		let current = absolute;
		while (true) {
			const gitPath = join(current, ".git");
			let gitStat: Stats | undefined;
			try {
				gitStat = lstatSync(gitPath);
			} catch {
				gitStat = undefined;
			}
			if (gitStat && !gitStat.isSymbolicLink() && (gitStat.isDirectory() || gitStat.isFile())) return current;
			const parent = dirname(current);
			if (parent === current) return undefined;
			const parentStat = lstatSync(parent);
			if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return undefined;
			current = parent;
		}
	} catch {
		return undefined;
	}
}

export function probeLocalGitInit(projectRoot: string): LocalGitResult {
	try {
		const checked = validateDirectory(projectRoot, "Project root");
		if (!checked.ok) return { ok: false, error: checked.error };
		const root = checked.path;
		let ownGit: Stats | undefined;
		try {
			ownGit = lstatSync(join(root, ".git"));
		} catch (error) {
			if (!isMissingError(error)) {
				return { ok: false, error: `Cannot inspect project .git: ${errorMessage(error)}`, repoRoot: root };
			}
		}
		if (ownGit) {
			if (ownGit.isSymbolicLink() || !(ownGit.isDirectory() || ownGit.isFile())) {
				return {
					ok: false,
					error: `Project .git is not a readable repository: ${join(root, ".git")}`,
					repoRoot: root,
				};
			}
			const probe = runGit(["rev-parse", "--show-toplevel"], root, true);
			if (probe.status !== 0) {
				return {
					ok: false,
					error: `Existing Git repository is unreadable: ${failureDetail(probe)}`,
					repoRoot: root,
				};
			}
			if (resolve(probe.stdout.trim()) !== root) {
				return {
					ok: false,
					error: `Existing .git does not belong to project root: ${probe.stdout.trim()}`,
					repoRoot: root,
				};
			}
			return { ok: true, initialized: false, reason: "existing", repoRoot: root };
		}
		const ancestor = findGitRepoRoot(root);
		if (ancestor && ancestor !== root) {
			const probe = runGit(["rev-parse", "--show-toplevel"], ancestor, true);
			if (probe.status !== 0 || resolve(probe.stdout.trim()) !== ancestor) {
				return {
					ok: false,
					error: `Ancestor Git repository is unreadable: ${failureDetail(probe)}`,
					repoRoot: ancestor,
				};
			}
			return { ok: true, initialized: false, reason: "ancestor", repoRoot: ancestor };
		}
		if (!resolveGitBinary()) {
			return {
				ok: false,
				error: "Git executable not found (checked /usr/bin/git, /usr/local/bin/git and PATH)",
			};
		}
		return { ok: true, initialized: false, reason: "ready" };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

export function initLocalGit(projectRoot: string): LocalGitResult {
	try {
		const checked = validateDirectory(projectRoot, "Project root");
		if (!checked.ok) return { ok: false, error: checked.error };
		const root = checked.path;
		let ownGit: Stats | undefined;
		try {
			ownGit = lstatSync(join(root, ".git"));
		} catch (error) {
			if (!isMissingError(error)) {
				return { ok: false, error: `Cannot inspect project .git: ${errorMessage(error)}`, repoRoot: root };
			}
		}
		if (ownGit) {
			if (ownGit.isSymbolicLink() || !(ownGit.isDirectory() || ownGit.isFile())) {
				return {
					ok: false,
					error: `Project .git is not a readable repository: ${join(root, ".git")}`,
					repoRoot: root,
				};
			}
			const probe = runGit(["rev-parse", "--show-toplevel"], root, true);
			if (probe.status !== 0) {
				return {
					ok: false,
					error: `Existing Git repository is unreadable: ${failureDetail(probe)}`,
					repoRoot: root,
				};
			}
			const top = resolve(probe.stdout.trim());
			if (top !== root) {
				return {
					ok: false,
					error: `Existing .git does not belong to project root: ${probe.stdout.trim()}`,
					repoRoot: root,
				};
			}
			return { ok: true, initialized: false, reason: "existing", repoRoot: root };
		}
		const ancestor = findGitRepoRoot(root);
		if (ancestor && ancestor !== root) {
			const probe = runGit(["rev-parse", "--show-toplevel"], ancestor, true);
			if (probe.status !== 0 || resolve(probe.stdout.trim()) !== ancestor) {
				return {
					ok: false,
					error: `Ancestor Git repository is unreadable: ${failureDetail(probe)}`,
					repoRoot: ancestor,
				};
			}
			return { ok: true, initialized: false, reason: "ancestor", repoRoot: ancestor };
		}
		const init = runGit(["init", "-q", "-b", "main"], root);
		if (init.status !== 0) return { ok: false, error: `git init failed: ${failureDetail(init)}` };
		const verify = runGit(["rev-parse", "--show-toplevel"], root, true);
		if (verify.status !== 0 || resolve(verify.stdout.trim()) !== root) {
			return { ok: false, error: `git init did not create a readable repository: ${failureDetail(verify)}` };
		}
		const name = runGit(["config", "user.name"], root, true);
		if (name.status !== 0 || name.stdout.trim().length === 0) {
			const set = runGit(["config", "--local", "user.name", FALLBACK_NAME], root);
			if (set.status !== 0) {
				return { ok: false, error: `Cannot set local Git user.name: ${failureDetail(set)}`, repoRoot: root };
			}
		}
		const email = runGit(["config", "user.email"], root, true);
		if (email.status !== 0 || email.stdout.trim().length === 0) {
			const set = runGit(["config", "--local", "user.email", FALLBACK_EMAIL], root);
			if (set.status !== 0) {
				return { ok: false, error: `Cannot set local Git user.email: ${failureDetail(set)}`, repoRoot: root };
			}
		}
		const branch = readBranch(root);
		if (!branch) {
			const probe = runGit(["symbolic-ref", "--short", "HEAD"], root, true);
			return { ok: false, error: `Cannot read initialized branch: ${failureDetail(probe)}`, repoRoot: root };
		}
		return { ok: true, initialized: true, reason: "created", repoRoot: root, branch };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

export function localGitStatus(
	projectRoot: string,
	files?: readonly string[],
): { ok: boolean; output?: string; repoRoot?: string; error?: string } {
	try {
		const checked = validateDirectory(projectRoot, "Project root");
		if (!checked.ok) return { ok: false, error: checked.error };
		const root = checked.path;
		const repoRoot = findGitRepoRoot(root);
		if (!repoRoot) return { ok: false, error: `No local Git repository found for ${root}` };
		const repoPaths: string[] = [];
		if (files !== undefined) {
			if (!Array.isArray(files)) return { ok: false, repoRoot, error: "files must be an array" };
			const seen = new Set<string>();
			for (const file of files) {
				const validation = validateRelativePath(file, root);
				if (!validation.ok) return { ok: false, repoRoot, error: validation.error };
				if (seen.has(file)) return { ok: false, repoRoot, error: `Duplicate file path: ${file}` };
				seen.add(file);
				const mapped = repoRelativePath(root, repoRoot, file);
				if (!mapped) return { ok: false, repoRoot, error: `File is outside the repository root: ${file}` };
				repoPaths.push(mapped);
			}
			if (repoPaths.length === 0) return { ok: true, output: "", repoRoot };
		}
		const args = ["--literal-pathspecs", "status", "--porcelain", "--untracked-files=all"];
		if (files !== undefined) args.push("--", ...repoPaths);
		const result = runGit(args, repoRoot, true);
		if (result.status !== 0) return { ok: false, repoRoot, error: failureDetail(result) };
		return { ok: true, output: result.stdout.replace(/\r?\n$/, ""), repoRoot };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

export function commitLocalGitScope(projectRoot: string, files: readonly string[], message: string): LocalGitResult {
	try {
		const checked = validateDirectory(projectRoot, "Project root");
		if (!checked.ok) return { ok: false, error: checked.error };
		const root = checked.path;
		const validatedMessage = validateMessage(message);
		if (!validatedMessage.ok) return { ok: false, error: validatedMessage.error };
		if (!Array.isArray(files)) return { ok: false, error: "files must be an array" };
		if (files.length === 0) return { ok: false, error: "files must not be empty" };
		if (files.length > MAX_SCOPE_FILES) {
			return { ok: false, error: `files must contain at most ${MAX_SCOPE_FILES} paths` };
		}
		const seen = new Set<string>();
		const validatedFiles: string[] = [];
		const existsByFile = new Map<string, boolean>();
		for (const file of files) {
			const validation = validateRelativePath(file, root);
			if (!validation.ok) return { ok: false, error: validation.error };
			if (seen.has(file)) return { ok: false, error: `Duplicate file path: ${file}` };
			seen.add(file);
			validatedFiles.push(file);
			existsByFile.set(file, validation.exists);
		}
		const repoRoot = findGitRepoRoot(root);
		if (!repoRoot)
			return {
				ok: false,
				committed: false,
				reason: "not-a-repository",
				error: `No local Git repository found for ${root}`,
			};
		const gitDirProbe = runGit(["rev-parse", "--absolute-git-dir"], repoRoot, true);
		if (gitDirProbe.status !== 0) {
			return { ok: false, repoRoot, error: `Git repository is unreadable: ${failureDetail(gitDirProbe)}` };
		}
		const gitDir = resolve(repoRoot, gitDirProbe.stdout.trim());
		const repoPaths: string[] = [];
		for (const file of validatedFiles) {
			const mapped = repoRelativePath(root, repoRoot, file);
			if (!mapped) return { ok: false, repoRoot, error: `File is outside the repository root: ${file}` };
			repoPaths.push(mapped);
		}
		for (let index = 0; index < validatedFiles.length; index++) {
			const file = validatedFiles[index]!;
			if (existsByFile.get(file) === true) continue;
			if (!pathInIndex(repoRoot, repoPaths[index]!) && !pathInHead(repoRoot, repoPaths[index]!)) {
				return { ok: false, repoRoot, error: `Path does not exist and is not tracked in Git: ${file}` };
			}
		}
		const lock = findGitLock(gitDir);
		if (lock) {
			return {
				ok: false,
				conflict: true,
				reason: "locked",
				repoRoot,
				error: `Git lock file exists: ${lock}`,
			};
		}
		const headProbe = runGit(["rev-parse", "--verify", "HEAD^{commit}"], repoRoot, true);
		const headExists = headProbe.status === 0 && /^[0-9a-f]{40,64}$/.test(headProbe.stdout.trim());
		const headCommit = headExists ? headProbe.stdout.trim() : undefined;
		if (headExists) {
			const staged = runGit(
				["--literal-pathspecs", "diff", "--cached", "--name-only", "-z", "HEAD", "--", ...repoPaths],
				repoRoot,
				true,
			);
			if (staged.status !== 0) {
				return { ok: false, repoRoot, error: `Cannot inspect staged scope changes: ${failureDetail(staged)}` };
			}
			if (staged.stdout.length > 0) {
				const paths = staged.stdout.split("\0").filter((item) => item.length > 0);
				return {
					ok: false,
					conflict: true,
					reason: "scope-staged",
					repoRoot,
					error: `Scope files have pre-existing staged changes; commit or unstage them separately before Save Work: ${paths.join(", ")}`,
				};
			}
			const unmerged = runGit(["--literal-pathspecs", "ls-files", "-u", "-z", "--", ...repoPaths], repoRoot, true);
			if (unmerged.status === 0 && unmerged.stdout.length > 0) {
				return {
					ok: false,
					conflict: true,
					reason: "conflict",
					repoRoot,
					error: "Scope files have unresolved merge conflicts; resolve them before Save Work",
				};
			}
		} else {
			const staged = runGit(["--literal-pathspecs", "ls-files", "-z", "--", ...repoPaths], repoRoot, true);
			if (staged.status === 0 && staged.stdout.length > 0) {
				const paths = staged.stdout.split("\0").filter((item) => item.length > 0);
				return {
					ok: false,
					conflict: true,
					reason: "scope-staged",
					repoRoot,
					error: `Scope files are already staged in the index; unstage them before Save Work: ${paths.join(", ")}`,
				};
			}
		}
		const headTree = headExists
			? runGit(["rev-parse", "HEAD^{tree}"], repoRoot, true)
			: { status: 0, stdout: "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n", stderr: "" };
		if (headTree.status !== 0) {
			return { ok: false, repoRoot, error: `Cannot read HEAD tree: ${failureDetail(headTree)}` };
		}
		const unmergedAny = runGit(["ls-files", "-u", "-z"], repoRoot, true);
		if (unmergedAny.status === 0 && unmergedAny.stdout.length > 0) {
			return {
				ok: false,
				conflict: true,
				reason: "conflict",
				repoRoot,
				error: "Git repository has unresolved merge conflicts; resolve them before Save Work",
			};
		}
		if (existsSync(join(gitDir, "MERGE_HEAD"))) {
			return {
				ok: false,
				conflict: true,
				reason: "conflict",
				repoRoot,
				error: "Git merge is in progress; finish or abort it before Save Work",
			};
		}
		const identityArgs = identityFallbackArgs(repoRoot);
		const tempIndex = join(
			gitDir,
			`.physgo-save-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		);
		const indexEnv = { GIT_INDEX_FILE: tempIndex };
		const touched: Array<{
			readonly path: string;
			readonly exists: boolean;
			readonly mode?: string;
			readonly blob?: string;
		}> = [];
		try {
			const readTree = headExists
				? runGit(["read-tree", headCommit!], repoRoot, false, indexEnv)
				: runGit(["read-tree", "--empty"], repoRoot, false, indexEnv);
			if (readTree.status !== 0) {
				return { ok: false, repoRoot, error: `Cannot prepare temporary Git index: ${failureDetail(readTree)}` };
			}
			for (let index = 0; index < validatedFiles.length; index++) {
				const file = validatedFiles[index]!;
				const repoPath = repoPaths[index]!;
				if (existsByFile.get(file) === true) {
					// hash-object --no-filters bypasses .gitattributes clean/process drivers entirely.
					const hashed = runGit(["hash-object", "-w", "--no-filters", "--", repoPath], repoRoot, false);
					const blob = hashed.stdout.trim();
					if (hashed.status !== 0 || !/^[0-9a-f]{40,64}$/.test(blob)) {
						return {
							ok: false,
							repoRoot,
							error: `Cannot hash scoped file ${file} without filters: ${failureDetail(hashed)}`,
						};
					}
					const stat = lstatSync(join(root, file));
					const mode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
					const updated = runGit(
						["update-index", "--add", "--cacheinfo", `${mode},${blob},${repoPath}`],
						repoRoot,
						false,
						indexEnv,
					);
					if (updated.status !== 0) {
						return {
							ok: false,
							repoRoot,
							error: `Cannot stage scoped blob in temporary index: ${failureDetail(updated)}`,
						};
					}
					touched.push({ path: repoPath, exists: true, mode, blob });
				} else {
					const removed = runGit(["update-index", "--force-remove", "--", repoPath], repoRoot, false, indexEnv);
					if (removed.status !== 0) {
						return {
							ok: false,
							repoRoot,
							error: `Cannot remove deleted scoped file from temporary index: ${failureDetail(removed)}`,
						};
					}
					touched.push({ path: repoPath, exists: false });
				}
			}
			const writeTree = runGit(["write-tree"], repoRoot, false, indexEnv);
			const treeHash = writeTree.stdout.trim();
			if (writeTree.status !== 0 || !/^[0-9a-f]{40,64}$/.test(treeHash)) {
				return { ok: false, repoRoot, error: `Cannot write scoped Git tree: ${failureDetail(writeTree)}` };
			}
			if (treeHash === headTree.stdout.trim()) {
				return {
					ok: true,
					committed: false,
					reason: "no-changes",
					repoRoot,
					files: validatedFiles,
				};
			}
			const commitArgs = [...identityArgs, "commit-tree", treeHash];
			if (headExists) commitArgs.push("-p", headCommit!);
			commitArgs.push("-m", validatedMessage.value);
			const commit = runGit(commitArgs, repoRoot, false);
			const newCommit = commit.stdout.trim();
			if (commit.status !== 0 || !/^[0-9a-f]{40,64}$/.test(newCommit)) {
				const classification = classifyGitFailure(commit);
				return {
					ok: false,
					conflict: classification.conflict,
					...(classification.reason ? { reason: classification.reason } : {}),
					repoRoot,
					error: `git commit-tree failed: ${failureDetail(commit)}`,
				};
			}
			const zero = "0".repeat(newCommit.length);
			const updatedRef = runGit(
				["update-ref", "-m", "physgo-save", "HEAD", newCommit, headExists ? headCommit! : zero],
				repoRoot,
				false,
			);
			if (updatedRef.status !== 0) {
				const classification = classifyGitFailure(updatedRef);
				return {
					ok: false,
					conflict: classification.conflict,
					...(classification.reason ? { reason: classification.reason } : {}),
					repoRoot,
					error: `git update-ref failed: ${failureDetail(updatedRef)}`,
				};
			}
			// Synchronize only the scoped paths in the real index; unrelated staged entries stay intact.
			for (const entry of touched) {
				const sync = entry.exists
					? runGit(
							["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.blob},${entry.path}`],
							repoRoot,
							false,
						)
					: runGit(["update-index", "--force-remove", "--", entry.path], repoRoot, false);
				if (sync.status !== 0) {
					return {
						ok: true,
						committed: true,
						commit: newCommit,
						...(readBranch(repoRoot) ? { branch: readBranch(repoRoot) } : {}),
						files: validatedFiles,
						repoRoot,
						error: `Committed ${newCommit} but could not update the working index for ${entry.path}: ${failureDetail(sync)}`,
					};
				}
			}
			runGit(["update-index", "--refresh"], repoRoot, false);
			const branch = readBranch(repoRoot);
			return {
				ok: true,
				committed: true,
				commit: newCommit,
				...(branch ? { branch } : {}),
				files: validatedFiles,
				repoRoot,
			};
		} finally {
			try {
				unlinkSync(tempIndex);
			} catch {
				// temp index may not exist if read-tree failed
			}
		}
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}
