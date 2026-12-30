// The reference controller can only run its fixed commands on an isolated copy.
// Only the native journaled writer can publish a reviewed change to the project.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createReference, type OwnerRunner } from "../../reference/adapter.ts";
import { GIT_COMMIT_PY } from "../../reference/src/gateway.ts";
import { safeProjectRelativePath } from "../../reference/src/preflight.ts";
import { existsSync, lstatSync, WorkflowLinkError, withReadRoots } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, validateNoForbiddenKeys } from "./contract.ts";
import { directoryPlan } from "./owner-directories.ts";
import {
	type Check,
	createMetadata,
	type ReadScope,
	restoreStageMetadata,
	SnapshotLimitError,
	safe,
	snapshot,
	snapshotAsync,
} from "./owner-snapshot.ts";

const owner = fileURLToPath(new URL("../../owner", import.meta.url));
const run = promisify(execFile);
const work = "/project";
const installed = "/engine";
const routingReads = ["next", "anchor", "progress"];
export const ownerReads = [
	...routingReads,
	"health",
	"state_validate",
	"run_plan",
	"review_preflight",
	"archive_plan",
	"archive_list",
	"archive_show",
	"archive_verify",
	"health_fix_preview",
	"phase_assign_id_preview",
	"phase_migrate_ghosts_preview",
	"phase_recover_preview",
	"phase_refs",
	"roadmap_analyze",
	"proof_validate",
	"review_status",
	"review_validate",
	"project_ignore_preview",
	"docs_preview",
	"docs_status",
	"docs_audit",
	"server_status",
	"server_check",
	"server_plan",
	"git_pre_check",
];
export const ownerWrites = [
	"archive_apply",
	"phase_remove",
	"project_ensure_ignore",
	"docs_apply",
	"server_approve",
	"phase_assign_id_apply",
	"phase_migrate_ghosts_apply",
	"phase_recover_apply",
	"health_fix_apply",
	"proof_skeleton",
	"proof_finalize",
];
export function ownerStageRunner(stage: string, write: boolean, signal?: AbortSignal) {
	return runner(stage, write, signal);
}
// The pre-existing bridge still performs the commit and verifies the path set.
// Surface a bounded diff of the resulting commit, never the unrelated index.
const reviewCommit = `import contextlib, io, json, subprocess
capture=io.StringIO()
with contextlib.redirect_stdout(capture):
${GIT_COMMIT_PY.split("\n")
	.map((line) => "    " + line)
	.join("\n")}
result=json.loads(capture.getvalue())
if result.get("committed"):
    def git(*args):
        return subprocess.check_output(["/usr/bin/git",*args])
    result["commit"]=git("rev-parse","HEAD").decode().strip()
    result["review"]=git("show","--format=","--no-color","--no-ext-diff","--no-textconv","--no-renames","HEAD").decode("utf8","replace")
print(json.dumps(result))`;
function runner(stage: string, write: boolean, signal?: AbortSignal): OwnerRunner {
	return async (args, opts, operation) => {
		if (operation.workspace !== work || (!write && operation.write) || !args.every((a) => typeof a === "string"))
			throw Error("Invalid owner command");
		let argv: string[];
		if (args[0] === "-I") {
			if (args.slice(0, 5).join(" ") !== "-I -B -X utf8 -c" || args[6] !== installed + "/src" || args[7] !== work)
				throw Error("Invalid engine invocation");
			argv = args.slice(4);
			if (write && argv[1] === GIT_COMMIT_PY) argv[1] = reviewCommit;
		} else {
			if (args[0]?.startsWith("-") || args[args.indexOf("--cwd") + 1] !== work || !args.includes("--cwd"))
				throw Error("Expected bound project");
			argv = [
				"-c",
				"import sys;sys.path.insert(0,'/engine/src');from physgo.cli import main;sys.exit(main())",
				...args,
			];
		}
		const { stdout } = await run(
			"/usr/bin/bwrap",
			[
				"--unshare-all",
				"--new-session",
				"--die-with-parent",
				"--clearenv",
				"--setenv",
				"PATH",
				"/usr/bin:/bin",
				"--setenv",
				"LANG",
				"C.UTF-8",
				"--setenv",
				"HOME",
				"/tmp",
				"--setenv",
				"GIT_ALLOW_PROTOCOL",
				"",
				"--setenv",
				"GIT_LITERAL_PATHSPECS",
				"1",
				"--setenv",
				"GIT_TERMINAL_PROMPT",
				"0",
				"--setenv",
				"GIT_CONFIG_NOSYSTEM",
				"1",
				"--setenv",
				"GIT_CONFIG_COUNT",
				"7",
				"--setenv",
				"GIT_CONFIG_KEY_2",
				"pull.ff",
				"--setenv",
				"GIT_CONFIG_VALUE_2",
				"only",
				"--setenv",
				"GIT_CONFIG_KEY_3",
				"fetch.fsckObjects",
				"--setenv",
				"GIT_CONFIG_VALUE_3",
				"true",
				"--setenv",
				"GIT_CONFIG_KEY_4",
				"gc.auto",
				"--setenv",
				"GIT_CONFIG_VALUE_4",
				"0",
				"--setenv",
				"GIT_CONFIG_KEY_5",
				"maintenance.auto",
				"--setenv",
				"GIT_CONFIG_VALUE_5",
				"false",
				"--setenv",
				"GIT_CONFIG_KEY_6",
				"commit.gpgSign",
				"--setenv",
				"GIT_CONFIG_VALUE_6",
				"false",
				"--setenv",
				"GIT_CONFIG_KEY_0",
				"core.hooksPath",
				"--setenv",
				"GIT_CONFIG_VALUE_0",
				"/dev/null",
				"--setenv",
				"GIT_CONFIG_KEY_1",
				"core.fsmonitor",
				"--setenv",
				"GIT_CONFIG_VALUE_1",
				"false",
				"--setenv",
				"GIT_OPTIONAL_LOCKS",
				"0",
				"--ro-bind",
				"/usr",
				"/usr",
				"--symlink",
				"usr/lib",
				"/lib",
				"--symlink",
				"usr/lib64",
				"/lib64",
				"--symlink",
				"usr/bin",
				"/bin",
				"--dev",
				"/dev",
				"--tmpfs",
				"/tmp",
				"--ro-bind",
				owner,
				installed,
				write ? "--bind" : "--ro-bind",
				stage,
				work,
				"--chdir",
				work,
				"--",
				"/usr/bin/python3",
				"-I",
				"-B",
				"-S",
				"-X",
				"utf8",
				...argv,
			],
			{
				env: {},
				encoding: "utf8",
				signal,
				timeout: Math.min(opts.timeout || 10000, 15000),
				maxBuffer: Math.min(opts.maxBuffer || 1048576, 2097152),
				killSignal: "SIGKILL",
			},
		);
		return { stdout };
	};
}
/** Keep the original plugin's bounded preview caches with a single registered
 * session. Each operation runs on a new private copy, including concurrent reads. */
export function createOwnerSession() {
	const calls = new AsyncLocalStorage<OwnerRunner>();
	const api = createReference((...args) => {
		const run = calls.getStore();
		if (!run) throw Error("Missing isolated operation");
		return run(...args);
	}, installed);
	return (execute: OwnerRunner, write: boolean, input: Record<string, unknown>) =>
		calls.run(execute, () => (write ? api.apply : api.read)(input, work));
}
type OwnerSession = ReturnType<typeof createOwnerSession>;
export async function invokeGit(
	controller: OwnerSession,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	signal?: AbortSignal,
) {
	if (input.op !== "git_commit") throw Error("Expected a Git commit");
	return invoke(controller, root, input, allow, true, signal, true);
}
// Only operations independent of the legacy reference library can omit it.
// Full audits, evidence checks and publication still require the complete guarded tree.
function readScope(root: string, op: string, input: Record<string, unknown>): ReadScope | undefined {
	// With a repository git status needs all tracked files. Without one the engine only reports its normal refusal.
	if (op === "git_pre_check" && !existsSync(join(root, ".git"))) return "no-git";
	if (op === "proof_validate" || op === "review_status") {
		const path = safeProjectRelativePath(input.path);
		if (!path || !safe(path)) throw Error("INVALID_PARAMS");
		return { kind: op === "proof_validate" ? "proof" : "review", path };
	}
	if (op === "archive_list") return "archive";
	if (op === "state_validate") return "state";
	if (op === "phase_refs") return "phase_refs";
	if (op === "docs_status" || (op === "docs_audit" && !input.full)) return "docs";
	if (op === "server_status") return "server";
	if (op === "roadmap_analyze") return "roadmap";
	if (op === "health" || op === "health_fix_preview") return "project";
	if (routingReads.includes(op)) return "PhysGo";
	return undefined;
}
async function invoke(
	controller: OwnerSession,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	write: boolean,
	signal?: AbortSignal,
	commit = false,
) {
	const op = String(input.op);
	const git = commit || op === "git_pre_check";
	if (
		(!commit && !(write ? ownerWrites : ownerReads).includes(op)) ||
		!validateNoForbiddenKeys(input).ok ||
		!allow(root) ||
		signal?.aborted
	)
		throw Error("Invalid owner operation");
	const retain = ["archive_plan", "archive_apply", "phase_remove"].includes(op);
	if (op === "phase_remove" && Object.keys(input).some((k) => !["op", "phase"].includes(k)))
		throw Error("Only non-purging phase removal is supported");
	if (
		op === "archive_apply" &&
		Object.keys(input).some((k) => !["op", "phase", "approvalQuote", "expectedPlanSha256"].includes(k))
	)
		throw Error("Use the exact reviewed plan");
	const old = retain ? createMetadata() : undefined;
	const next = retain && write ? createMetadata() : undefined;
	// Routing derives from PhysGo metadata, independently of unrelated work products.
	const routing = routingReads.includes(op);
	if (routing && Object.keys(input).some((key) => key !== "op")) throw Error("INVALID_PARAMS");
	const scope = write ? undefined : readScope(root, op, input);
	const gaps: string[] = [];
	const directories =
		scope || op === "health_fix_apply" || op === "phase_assign_id_apply" || op === "phase_assign_id_preview"
			? new Set<string>()
			: undefined;
	// Health already stages referenced evidence. Only the narrower state-only read may need escalation.
	let before = await snapshotAsync(root, allow, git, signal, old, scope, directories, gaps);
	if (typeof scope === "object" && scope.kind === "proof") {
		// A finalized proof checks a second file's digest. Stage that exact project-relative artifact as well.
		const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(before.get(scope.path)?.toString() ?? "")?.[1];
		const path = safeProjectRelativePath(header?.match(/^proof_artifact_path:[ \t]*(.+)$/m)?.[1]);
		if (path && path !== scope.path && safe(path)) {
			const artifact = await snapshotAsync(
				root,
				allow,
				false,
				signal,
				undefined,
				{ kind: "proof", path },
				directories,
			);
			for (const [file, bytes] of artifact) before.set(file, bytes);
		}
	}
	if (op === "state_validate") {
		let evidence = false;
		const state = before.get("PhysGo/state.json");
		if (state) {
			try {
				evidence = JSON.parse(state.toString("utf8"))?.current_synthesis != null;
			} catch {
				/* The engine returns structured diagnostics for malformed JSON. */
			}
		}
		if (evidence) {
			directories?.clear();
			gaps.length = 0;
			before = await snapshotAsync(root, allow, git, signal, old, "project", directories);
		}
	}
	const modes = new Map<string, number>();
	const stage = await mkdtemp(join(tmpdir(), "physgo-owner-"));
	try {
		if (directories) {
			for (const name of directories) {
				if (signal?.aborted) throw Error("Cancelled");
				await mkdir(join(stage, name), { recursive: true, mode: 0o700 });
			}
		}
		if (git && before.has(".git/HEAD")) {
			for (const dir of [".git/objects", ".git/refs/heads"]) {
				const origin = join(root, dir);
				if (!existsSync(origin) || !lstatSync(origin).isDirectory() || !allow(origin))
					throw Error("Incomplete Git directory");
				await mkdir(join(stage, dir), { recursive: true, mode: 0o700 });
			}
		}
		for (const [file, bytes] of before) {
			if (signal?.aborted) throw Error("Cancelled");
			const path = join(stage, file);
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			const executable = git && !file.startsWith(".git/") ? lstatSync(join(root, file)).mode & 0o100 : 0;
			if (commit && Array.isArray(input.files) && input.files.includes(file)) modes.set(file, executable);
			await writeFile(path, bytes, { flag: "wx", mode: 0o600 | executable });
		}
		if (old) await restoreStageMetadata(stage, old, signal);
		const reply = await controller(runner(stage, write, signal), write, input);
		if (signal?.aborted || !allow(root)) throw Error("Stale operation");
		const data = JSON.parse(reply.content[0]?.text ?? "null");
		if (reply.isError) throw Error(String(data?.error?.code ?? data?.code ?? "Owner refused operation"));
		if (gaps.length) {
			data.complete = false;
			data.unavailableSources = gaps;
			data.warnings = [...(Array.isArray(data.warnings) ? data.warnings : []), ...gaps];
			data.notAuthorization = true;
			if (routing) data.requiresHuman = true;
			if ("ok" in data) data.ok = false;
			if ("valid" in data) data.valid = false;
			if (op === "health_fix_preview") data.confirmationToken = null;
		}
		return {
			before,
			modes,
			old,
			next,
			data,
			after: write
				? await withReadRoots([stage], () => snapshotAsync(stage, () => true, git, signal, next))
				: before,
			observedDirs: write && directories ? phaseNames(directories) : undefined,
		};
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
export async function readOwner(
	controller: OwnerSession,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	signal?: AbortSignal,
) {
	const op = input.op;
	try {
		const { data } = await invoke(controller, root, input, allow, false, signal);
		return { ok: true, op, readOnly: true, outcome: "read_only", result: data };
	} catch (error) {
		if (op === "health" && error instanceof SnapshotLimitError)
			return {
				ok: false,
				op,
				readOnly: true,
				outcome: "read_only",
				error: { code: "SNAPSHOT_LIMIT", message: "Snapshot limit · " + error.limit },
			};
		const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "OWNER_UNAVAILABLE";
		// Do not include absolute paths, exception details or file contents in the reply.
		const reason = error instanceof Error ? error.message : "";
		const hint =
			error instanceof WorkflowLinkError
				? ` ${op} blocked by ${reason}. Check accessible records with workflow_read resume.`
				: reason === "Unsafe or oversized project" || reason === "Invalid file"
					? " Snapshot limits or unsafe inputs prevented copying. Check project size and links, then retry."
					: code === "OWNER_UNAVAILABLE"
						? " Check project access and local runtime dependencies with doctor, then retry."
						: "";
		return {
			ok: false,
			op,
			readOnly: true,
			outcome: "read_only",
			error: { code, message: `Cannot verify the requested operation against an isolated project snapshot.${hint}` },
		};
	}
}
function verifyPublication(op: unknown, file: string, result: Record<string, unknown>) {
	switch (op) {
		case "archive_apply":
		case "phase_remove":
			return (
				["state.json", "ROADMAP.md", "STATE.md", "CONTEXT.md"].includes(file) ||
				(op === "archive_apply" &&
					["archived/.physgo-archive-head.json", "archived/ARCHIVE-LOG.jsonl"].includes(file))
			);
		case "project_ensure_ignore":
			return file === ".gitignore" && result.relpath === file && result.written === true;
		case "docs_apply":
			return file.endsWith(".md") && result.written === true && result.relpath === "PhysGo/" + file;
		case "server_approve":
			return (
				file === "SERVER-ACTION.md" || /^server-actions\/sp-\d{8}-[0-9a-f]{12}\/(?:approval|plan)\.json$/.test(file)
			);
		default:
			return true;
	}
}
function phaseNames(dirs: Set<string>) {
	return Array.from(dirs)
		.filter((dir) => /^PhysGo\/phases\/[^/]+$/.test(dir))
		.sort();
}

export async function previewOwner(
	controller: OwnerSession,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	signal?: AbortSignal,
) {
	if (input.approvedAt !== undefined || input.confirmedAt !== undefined)
		throw Error("Confirmation time is assigned by the host");
	const { before, after, data, old, next, observedDirs } = await invoke(controller, root, input, allow, true, signal);
	const directories =
		data?.ok && old && next ? directoryPlan(root, input, data.result, before, after, old, next, allow) : undefined;
	if (!data?.ok || Array.from(before.keys()).some((k) => !after.has(k) && !directories?.includes(k)))
		throw Error("Unverified operation or removal");
	const edits: Array<{ file: string; before: string | null; after: string }> = [];
	for (const [path, bytes] of after) {
		const prior = before.get(path);
		if (directories?.includes(path) || prior?.equals(bytes)) continue;
		// The owner backs up its disposable copy. The host backs up the real
		// target separately under the project lock, bound to this approval.
		if (
			path === "PhysGo/.physgo-tmp/write-log.jsonl" ||
			(!prior &&
				(path.startsWith("PhysGo/.physgo-tmp/backups/owner-") ||
					/^PhysGo\/\.physgo-tmp\/backups\/[a-f0-9]{16}-[a-f0-9]{8}\/(?:PhysGo%2F[^/]+|\.gitignore)$/.test(path)))
		)
			continue;
		const ignore = input.op === "project_ensure_ignore" && path === ".gitignore";
		const file = ignore ? path : relative("PhysGo", path);
		if (
			(!ignore && (!path.startsWith("PhysGo/") || input.op === "project_ensure_ignore")) ||
			!safe(file) ||
			(existsSync(dirname(join(root, path))) && !allow(dirname(join(root, path)))) ||
			!verifyPublication(input.op, file, data.result) ||
			(!existsSync(dirname(join(root, path))) && input.op !== "server_approve" && input.op !== "archive_apply") ||
			!Buffer.from(bytes.toString()).equals(bytes) ||
			(prior && !Buffer.from(prior.toString()).equals(prior))
		)
			throw Error("Not a publishable project change");
		edits.push({ file, before: prior?.toString() ?? null, after: bytes.toString() });
	}
	if (edits.length > 32) throw Error("Change too large");
	const extra: string[] = [];
	if (directories) {
		if (!edits.length) throw Error("Missing project updates");
		extra.push(...directories.entries.map((e) => [e.path, e.before ?? "new", "→", e.after ?? "backup"].join(" ")));
		edits.sort((a, b) => Number(a.file === "state.json") - Number(b.file === "state.json"));
	}
	if (input.op === "project_ensure_ignore") {
		if (
			!data.result.ok ||
			data.result.preview_id !== input.previewId ||
			data.result.changed !== (edits.length === 1) ||
			edits.length > 1
		)
			throw Error("Ignore preview mismatch");
		if (
			edits.length &&
			(data.result.before_sha256 !== sha256Hex(edits[0].before ?? "") ||
				data.result.after_sha256 !== sha256Hex(edits[0].after))
		)
			throw Error("Ignore digest mismatch");
		delete data.result.backup;
		delete data.result.log;
		data.result.file = ".gitignore";
		extra.push("Project .gitignore only. No Git commands.", String(data.result.diff));
	}
	if (input.op === "docs_apply") {
		if (
			edits.length !== 1 ||
			!edits[0].before ||
			data.result.before_sha256 !== sha256Hex(edits[0].before) ||
			data.result.after_sha256 !== sha256Hex(edits[0].after)
		)
			throw Error("Document does not match the preview");
		// Drop paths belonging only to the disposable project. Host receipts describe real backups.
		delete data.result.backup;
		delete data.result.log;
		extra.push("Before", edits[0].before, "After", edits[0].after);
	}
	if (input.op === "server_approve") {
		const plan = edits.find((e) => e.file.endsWith("/plan.json"));
		const approval = edits.find((e) => e.file.endsWith("/approval.json"));
		if (!plan || !approval || edits.length !== 3 || plan.before !== null || approval.before !== null)
			throw Error("Incomplete server plan");
		extra.push("Local approval record only. No remote execution.", plan.after, approval.after);
		edits.sort((a, b) => Number(a.file === "SERVER-ACTION.md") - Number(b.file === "SERVER-ACTION.md"));
	}
	const stateHash = sha256Hex(after.get("PhysGo/state.json")!.toString());
	function recheck(n: number) {
		const meta = directories ? createMetadata() : undefined;
		const liveDirs = observedDirs ? new Set<string>() : undefined;
		const live = snapshot(root, allow, false, meta, liveDirs);
		if (observedDirs && liveDirs) {
			const names = phaseNames(liveDirs);
			if (names.length !== observedDirs.length || names.some((v, i) => v !== observedDirs[i])) return false;
		}
		const expected = new Map(before);
		if (meta && directories && !directories.check(meta, expected)) return false;
		for (const e of edits.slice(0, n))
			expected.set(input.op === "project_ensure_ignore" ? e.file : join("PhysGo", e.file), Buffer.from(e.after));
		return live.size === expected.size && Array.from(live).every(([k, v]) => expected.get(k)?.equals(v));
	}
	return {
		title: "Review " + String(input.op),
		lines: [JSON.stringify(input), ...extra, ...edits.map((e) => e.file + "  " + sha256Hex(e.after))],
		edits,
		stateHash,
		recheck,
		directories,
		digest: inputDigest([input, edits, directories?.entries ?? null, ...(observedDirs ? [observedDirs] : [])]),
		result: data.result as Record<string, unknown>,
	};
}
