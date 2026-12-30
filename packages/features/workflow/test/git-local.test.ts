import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { commitLocalGitScope, findGitRepoRoot, initLocalGit, localGitStatus } from "../src/host/git-local.ts";

const originalHome = process.env.HOME;
const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
const originalGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
const originalGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
const originalCwd = process.cwd();

const sandbox = mkdtempSync(join(tmpdir(), "git-local-env-"));
const isolatedHome = join(sandbox, "home");
mkdirSync(isolatedHome, { recursive: true });
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = join(isolatedHome, ".config");
process.env.GIT_CONFIG_NOSYSTEM = "1";
delete process.env.GIT_CONFIG_GLOBAL;
delete process.env.GIT_CONFIG_PARAMETERS;
delete process.env.GIT_CONFIG_COUNT;
process.chdir(sandbox);

after(() => {
	process.chdir(originalCwd);
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
	if (originalGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
	else process.env.GIT_CONFIG_NOSYSTEM = originalGitConfigNoSystem;
	if (originalGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
	else process.env.GIT_CONFIG_GLOBAL = originalGitConfigGlobal;
	rmSync(sandbox, { recursive: true, force: true });
});

function workspace(_t: TestContext): string {
	return mkdtempSync(join(sandbox, "case-"));
}

function putFile(root: string, relativePath: string, content = "content\n"): string {
	const full = join(root, relativePath);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	return full;
}

function rawGit(args: readonly string[], cwd: string, allowFailure = false) {
	const result = spawnSync(
		"/usr/bin/git",
		["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args],
		{
			cwd,
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
			shell: false,
		},
	);
	if (result.error) throw result.error;
	if (!allowFailure && result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
	}
	return result;
}

function headCommit(repo: string): string {
	return rawGit(["rev-parse", "HEAD"], repo).stdout.trim();
}

function commitCount(repo: string): number {
	return Number(rawGit(["rev-list", "--count", "HEAD"], repo).stdout.trim());
}

function committedFiles(repo: string, commit: string): string[] {
	return rawGit(["show", "--pretty=format:", "--name-only", commit], repo)
		.stdout.trim()
		.split("\n")
		.filter(Boolean)
		.sort();
}

test("findGitRepoRoot finds nearest repository ancestors without following symlinks", (t) => {
	const root = workspace(t);
	const plain = join(root, "plain");
	mkdirSync(plain);
	assert.equal(findGitRepoRoot(plain), undefined);

	const repo = join(root, "repo");
	mkdirSync(repo);
	const created = initLocalGit(repo);
	assert.deepEqual(created, { ok: true, initialized: true, reason: "created", repoRoot: repo, branch: "main" });
	assert.equal(lstatSync(join(repo, ".git")).isDirectory(), true);
	assert.equal(lstatSync(repo).isSymbolicLink(), false);
	assert.equal(findGitRepoRoot(repo), repo);

	const nested = join(repo, "a", "b");
	mkdirSync(nested, { recursive: true });
	assert.equal(findGitRepoRoot(nested), repo);

	const linkToRepo = join(root, "link-to-repo");
	symlinkSync(repo, linkToRepo);
	assert.equal(findGitRepoRoot(linkToRepo), undefined);
	const linkToNested = join(root, "link-to-nested");
	symlinkSync(nested, linkToNested);
	assert.equal(findGitRepoRoot(linkToNested), undefined);
	assert.equal(findGitRepoRoot(join(root, "missing")), undefined);
});

test("initLocalGit creates a local repository once and reuses existing or ancestor repositories", (t) => {
	const root = workspace(t);
	const repo = join(root, "repo");
	mkdirSync(repo);
	const created = initLocalGit(repo);
	assert.deepEqual(created, { ok: true, initialized: true, reason: "created", repoRoot: repo, branch: "main" });
	assert.equal(existsSync(join(repo, ".git")), true);
	assert.equal(existsSync(join(repo, ".gitignore")), false);
	assert.equal(rawGit(["remote"], repo).stdout.trim(), "");
	assert.notEqual(rawGit(["rev-parse", "--verify", "HEAD"], repo, true).status, 0);
	assert.equal(rawGit(["config", "--local", "user.name"], repo).stdout.trim(), "PhysGo Agent");
	assert.equal(rawGit(["config", "--local", "user.email"], repo).stdout.trim(), "physgo@local");

	const again = initLocalGit(repo);
	assert.deepEqual(again, { ok: true, initialized: false, reason: "existing", repoRoot: repo });

	const nested = join(repo, "project");
	mkdirSync(nested);
	const ancestor = initLocalGit(nested);
	assert.deepEqual(ancestor, { ok: true, initialized: false, reason: "ancestor", repoRoot: repo });
	assert.equal(existsSync(join(nested, ".git")), false);
});

test("initLocalGit keeps configured global identity instead of writing local fallback values", (t) => {
	const root = workspace(t);
	const globalConfig = join(isolatedHome, ".gitconfig");
	assert.equal(existsSync(globalConfig), false);
	writeFileSync(globalConfig, "[user]\n\tname = Global User\n\temail = global@example.com\n");
	try {
		const repo = join(root, "repo");
		mkdirSync(repo);
		const result = initLocalGit(repo);
		assert.equal(result.ok, true);
		assert.equal(result.reason, "created");
		assert.notEqual(rawGit(["config", "--local", "user.name"], repo, true).status, 0);
		assert.notEqual(rawGit(["config", "--local", "user.email"], repo, true).status, 0);
		assert.equal(rawGit(["config", "user.name"], repo).stdout.trim(), "Global User");
		assert.equal(rawGit(["config", "user.email"], repo).stdout.trim(), "global@example.com");
	} finally {
		rmSync(globalConfig, { force: true });
	}
});

test("initLocalGit rejects missing, symlinked and corrupt project repositories", (t) => {
	const root = workspace(t);
	assert.equal(initLocalGit(join(root, "missing")).ok, false);

	const file = putFile(root, "file.txt");
	assert.equal(initLocalGit(file).ok, false);

	const target = join(root, "target");
	mkdirSync(target);
	const link = join(root, "link");
	symlinkSync(target, link);
	const linked = initLocalGit(link);
	assert.equal(linked.ok, false);
	assert.match(linked.error ?? "", /symbolic link/i);

	const corrupt = join(root, "corrupt");
	mkdirSync(join(corrupt, ".git"), { recursive: true });
	const corruptResult = initLocalGit(corrupt);
	assert.equal(corruptResult.ok, false);
	assert.ok(corruptResult.error);

	const nestedCorrupt = join(corrupt, "nested");
	mkdirSync(nestedCorrupt);
	assert.equal(initLocalGit(nestedCorrupt).ok, false);

	const symlinkGit = join(root, "symlink-git");
	mkdirSync(symlinkGit);
	symlinkSync(join(corrupt, ".git"), join(symlinkGit, ".git"));
	assert.equal(initLocalGit(symlinkGit).ok, false);
});

test("commitLocalGitScope commits only requested files and preserves staged and unstaged work", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "state/state.json", '{"v":1}\n');
	putFile(repo, "notes/old.txt", "old\n");
	putFile(repo, "other/staged.txt", "base\n");
	putFile(repo, "other/unstaged.txt", "base-u\n");
	const initialFiles = ["state/state.json", "notes/old.txt", "other/staged.txt", "other/unstaged.txt"];
	const initial = commitLocalGitScope(repo, initialFiles, "initial");
	assert.equal(initial.ok, true);
	assert.equal(initial.committed, true);
	assert.match(initial.commit ?? "", /^[0-9a-f]{40}$/);
	assert.equal(initial.branch, "main");
	assert.equal(initial.repoRoot, repo);
	assert.deepEqual(initial.files, initialFiles);
	assert.equal(initial.commit, headCommit(repo));
	assert.equal(rawGit(["log", "-1", "--format=%s"], repo).stdout.trim(), "initial");

	putFile(repo, "state/state.json", '{"v":2}\n');
	putFile(repo, "notes/new.txt", "new\n");
	rmSync(join(repo, "notes/old.txt"));
	putFile(repo, "other/staged.txt", "staged\n");
	rawGit(["add", "--", "other/staged.txt"], repo);
	putFile(repo, "other/staged.txt", "staged+worktree\n");
	putFile(repo, "other/unstaged.txt", "unstaged\n");
	putFile(repo, "other/untracked.txt", "stay untracked\n");

	const beforeHead = headCommit(repo);
	const stagedBefore = rawGit(["diff", "--cached", "--", "other/staged.txt"], repo).stdout;
	const unstagedBefore = rawGit(["diff", "--", "other/staged.txt"], repo).stdout;

	const scope = ["state/state.json", "notes/new.txt", "notes/old.txt"];
	const result = commitLocalGitScope(repo, scope, "save-work: scoped commit");
	assert.equal(result.ok, true);
	assert.equal(result.committed, true);
	assert.match(result.commit ?? "", /^[0-9a-f]{40}$/);
	assert.equal(result.branch, "main");
	assert.equal(result.repoRoot, repo);
	assert.deepEqual(result.files, scope);
	assert.notEqual(result.commit, beforeHead);
	assert.equal(result.commit, headCommit(repo));
	assert.equal(rawGit(["log", "-1", "--format=%s"], repo).stdout.trim(), "save-work: scoped commit");
	assert.deepEqual(committedFiles(repo, result.commit!), ["notes/new.txt", "notes/old.txt", "state/state.json"]);
	assert.equal(rawGit(["show", `${result.commit}:state/state.json`], repo).stdout, '{"v":2}\n');
	assert.equal(rawGit(["show", `${result.commit}:notes/new.txt`], repo).stdout, "new\n");
	assert.notEqual(rawGit(["show", `${result.commit}:notes/old.txt`], repo, true).status, 0);

	assert.equal(rawGit(["show", ":other/staged.txt"], repo).stdout, "staged\n");
	assert.equal(readFileSync(join(repo, "other/staged.txt"), "utf8"), "staged+worktree\n");
	assert.equal(rawGit(["diff", "--cached", "--", "other/staged.txt"], repo).stdout, stagedBefore);
	assert.equal(rawGit(["diff", "--", "other/staged.txt"], repo).stdout, unstagedBefore);
	assert.equal(rawGit(["diff", "--cached", "--name-only"], repo).stdout.trim(), "other/staged.txt");
	assert.equal(readFileSync(join(repo, "other/unstaged.txt"), "utf8"), "unstaged\n");
	assert.deepEqual(rawGit(["diff", "--name-only"], repo).stdout.trim().split("\n").filter(Boolean).sort(), [
		"other/staged.txt",
		"other/unstaged.txt",
	]);
	assert.equal(
		rawGit(["status", "--porcelain", "--", "other/untracked.txt"], repo).stdout.trim(),
		"?? other/untracked.txt",
	);
	assert.equal(rawGit(["ls-files", "--error-unmatch", "--", "notes/new.txt"], repo).stdout.trim(), "notes/new.txt");
	assert.equal(rawGit(["remote"], repo).stdout.trim(), "");
	assert.equal(rawGit(["for-each-ref", "--format=%(refname)", "refs/remotes"], repo).stdout.trim(), "");
});

test("commitLocalGitScope avoids empty commits and rejects invalid input", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "a.txt", "a\n");
	putFile(repo, "b.txt", "b\n");
	const first = commitLocalGitScope(repo, ["a.txt", "b.txt"], "init");
	assert.equal(first.ok, true);

	const before = headCommit(repo);
	const beforeCount = commitCount(repo);
	putFile(repo, "b.txt", "b staged\n");
	rawGit(["add", "--", "b.txt"], repo);

	const repeat = commitLocalGitScope(repo, ["a.txt"], "repeat");
	assert.equal(repeat.ok, true);
	assert.equal(repeat.committed, false);
	assert.equal(repeat.reason, "no-changes");
	assert.equal(repeat.repoRoot, repo);
	assert.equal(headCommit(repo), before);
	assert.equal(commitCount(repo), beforeCount);
	assert.equal(rawGit(["diff", "--cached", "--name-only"], repo).stdout.trim(), "b.txt");

	for (const message of ["", "   ", "a".repeat(4001), "bad\0message"]) {
		const result = commitLocalGitScope(repo, ["a.txt"], message);
		assert.equal(result.ok, false, `message ${JSON.stringify(message)} should be rejected`);
		assert.ok(result.error);
	}
	assert.equal(commitLocalGitScope(repo, [], "msg").ok, false);
	assert.equal(
		commitLocalGitScope(
			repo,
			Array.from({ length: 101 }, (_, index) => `f${index}.txt`),
			"msg",
		).ok,
		false,
	);
	assert.equal(commitLocalGitScope(repo, ["a.txt", "a.txt"], "msg").ok, false);
	const missing = commitLocalGitScope(repo, ["missing-untracked.txt"], "msg");
	assert.equal(missing.ok, false);
	assert.ok(missing.error);
	assert.equal(headCommit(repo), before);
	assert.equal(commitCount(repo), beforeCount);
	assert.equal(rawGit(["diff", "--cached", "--name-only"], repo).stdout.trim(), "b.txt");
});

test("path validation rejects escapes, forbidden components, missing files and symlinks", (t) => {
	const root = workspace(t);
	const repo = join(root, "repo");
	mkdirSync(repo);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "safe.txt", "safe\n");
	putFile(repo, "sub/ok.txt", "ok\n");
	const init = commitLocalGitScope(repo, ["safe.txt"], "init");
	assert.equal(init.ok, true);
	const before = headCommit(repo);

	const outside = join(root, "outside");
	mkdirSync(outside);
	putFile(outside, "secret.txt", "secret\n");
	symlinkSync(join(outside, "secret.txt"), join(repo, "link.txt"));
	symlinkSync(outside, join(repo, "linked"));
	putFile(repo, "node_modules/pkg/index.js", "module\n");
	putFile(repo, "venv/a.py", "venv\n");
	putFile(repo, "__pycache__/a.pyc", "cache\n");

	const invalid = [
		join(repo, "safe.txt"),
		"/etc/passwd",
		"C:/evil.txt",
		"../outside/secret.txt",
		"sub/../../outside/secret.txt",
		".git/config",
		".git/hooks/pre-commit",
		"node_modules/pkg/index.js",
		"venv/a.py",
		"__pycache__/a.pyc",
		"link.txt",
		"linked/secret.txt",
		"sub/./ok.txt",
		"sub//ok.txt",
		"sub\\ok.txt",
		"bad\nname.txt",
		" safe.txt",
		"safe.txt ",
		"",
		".",
		"..",
		"missing-untracked.txt",
	];
	for (const file of invalid) {
		const result = commitLocalGitScope(repo, [file], "bad path");
		assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(file)}`);
		assert.ok(result.error && result.error.length > 0);
	}
	for (const file of [
		join(repo, "safe.txt"),
		"../escape.txt",
		".git/config",
		"link.txt",
		"linked/secret.txt",
		"node_modules/pkg/index.js",
	]) {
		const status = localGitStatus(repo, [file]);
		assert.equal(status.ok, false, `status expected rejection for ${JSON.stringify(file)}`);
	}

	assert.equal(headCommit(repo), before);
	assert.equal(commitCount(repo), 1);
	assert.equal(readFileSync(join(repo, "safe.txt"), "utf8"), "safe\n");
	assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "secret\n");
	assert.equal(rawGit(["status", "--porcelain", "--", "safe.txt"], repo).stdout.trim(), "");
	assert.match(rawGit(["status", "--porcelain", "--", "sub/ok.txt"], repo).stdout, /^\?\? sub\/ok\.txt$/m);
});

test("Git locks block the commit while preserving staged state and a retry succeeds", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "tracked.txt", "base\n");
	putFile(repo, "other.txt", "other base\n");
	const init = commitLocalGitScope(repo, ["tracked.txt", "other.txt"], "init");
	assert.equal(init.ok, true);
	const beforeHead = headCommit(repo);

	putFile(repo, "other.txt", "other staged\n");
	rawGit(["add", "--", "other.txt"], repo);
	putFile(repo, "other.txt", "other staged+worktree\n");
	putFile(repo, "tracked.txt", "tracked new\n");
	putFile(repo, "new.txt", "new\n");
	const stagedDiffBefore = rawGit(["diff", "--cached", "--", "other.txt"], repo).stdout;
	const otherWorktreeBefore = readFileSync(join(repo, "other.txt"), "utf8");

	for (const lockRelative of [".git/index.lock", ".git/HEAD.lock", ".git/refs/heads/main.lock"]) {
		const lockPath = join(repo, lockRelative);
		writeFileSync(lockPath, "lock\n");
		try {
			const locked = commitLocalGitScope(repo, ["tracked.txt", "new.txt"], "blocked");
			assert.equal(locked.ok, false, `${lockRelative} should block the commit`);
			assert.equal(locked.conflict, true);
			assert.match(locked.error ?? "", /lock/i);
			assert.equal(locked.repoRoot, repo);
			assert.equal(headCommit(repo), beforeHead);
			assert.equal(rawGit(["diff", "--cached", "--", "other.txt"], repo).stdout, stagedDiffBefore);
			assert.equal(readFileSync(join(repo, "other.txt"), "utf8"), otherWorktreeBefore);
			assert.equal(rawGit(["status", "--porcelain", "--", "new.txt"], repo).stdout.trim(), "?? new.txt");
			assert.notEqual(rawGit(["ls-files", "--error-unmatch", "--", "new.txt"], repo, true).status, 0);
		} finally {
			rmSync(lockPath, { force: true });
		}
	}

	const retry = commitLocalGitScope(repo, ["tracked.txt", "new.txt"], "after lock");
	assert.equal(retry.ok, true);
	assert.equal(retry.committed, true);
	assert.notEqual(headCommit(repo), beforeHead);
	assert.deepEqual(committedFiles(repo, retry.commit!), ["new.txt", "tracked.txt"]);
	assert.equal(rawGit(["diff", "--cached", "--", "other.txt"], repo).stdout, stagedDiffBefore);
	assert.equal(rawGit(["status", "--porcelain", "--", "new.txt"], repo).stdout.trim(), "");
	assert.equal(existsSync(join(repo, ".git", "index.lock")), false);
});

test("a merge conflict fails the scoped commit as a conflict without changing work", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "conflict.txt", "base\n");
	putFile(repo, "safe.txt", "base\n");
	assert.equal(commitLocalGitScope(repo, ["conflict.txt", "safe.txt"], "init").ok, true);

	rawGit(["checkout", "-q", "-b", "feature"], repo);
	putFile(repo, "conflict.txt", "feature\n");
	assert.equal(commitLocalGitScope(repo, ["conflict.txt"], "feature").ok, true);
	rawGit(["checkout", "-q", "main"], repo);
	putFile(repo, "conflict.txt", "main\n");
	assert.equal(commitLocalGitScope(repo, ["conflict.txt"], "main").ok, true);

	const merge = rawGit(["merge", "--no-edit", "feature"], repo, true);
	assert.notEqual(merge.status, 0);
	const beforeHead = headCommit(repo);
	putFile(repo, "safe.txt", "safe new\n");
	const result = commitLocalGitScope(repo, ["safe.txt"], "during conflict");
	assert.equal(result.ok, false);
	assert.equal(result.conflict, true);
	assert.match(result.error ?? "", /merge|conflict|unmerged/i);
	assert.equal(headCommit(repo), beforeHead);
	assert.equal(readFileSync(join(repo, "safe.txt"), "utf8"), "safe new\n");
	assert.match(rawGit(["status", "--porcelain"], repo).stdout, /^UU conflict\.txt$/m);
});

test("scope commits work inside an ancestor repository without escaping its root", (t) => {
	const outer = workspace(t);
	assert.equal(initLocalGit(outer).ok, true);
	putFile(outer, "outer-file.txt", "outer\n");
	const project = join(outer, "project");
	mkdirSync(project);
	putFile(project, "state/state.json", '{"v":1}\n');
	putFile(project, "work/result.txt", "result\n");

	const first = commitLocalGitScope(project, ["state/state.json"], "project initial");
	assert.equal(first.ok, true);
	assert.equal(first.repoRoot, outer);
	assert.equal(first.branch, "main");
	assert.deepEqual(first.files, ["state/state.json"]);
	assert.equal(
		rawGit(["show", "--pretty=format:", "--name-only", first.commit!], outer).stdout.trim(),
		"project/state/state.json",
	);

	putFile(outer, "outer-file.txt", "outer staged\n");
	rawGit(["add", "--", "outer-file.txt"], outer);
	const second = commitLocalGitScope(project, ["work/result.txt"], "project result");
	assert.equal(second.ok, true);
	assert.equal(second.repoRoot, outer);
	assert.equal(rawGit(["show", `${second.commit}:project/work/result.txt`], outer).stdout, "result\n");
	assert.equal(rawGit(["show", ":outer-file.txt"], outer).stdout, "outer staged\n");
	assert.deepEqual(initLocalGit(project), { ok: true, initialized: false, reason: "ancestor", repoRoot: outer });

	putFile(project, "work/result.txt", "changed\n");
	const status = localGitStatus(project, ["work/result.txt"]);
	assert.equal(status.ok, true);
	assert.equal(status.repoRoot, outer);
	assert.match(status.output ?? "", /project\/work\/result\.txt/);
});

test("localGitStatus reports porcelain status with optional path limits and does not modify state", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "a.txt", "a\n");
	putFile(repo, "b.txt", "b\n");
	assert.equal(commitLocalGitScope(repo, ["a.txt", "b.txt"], "init").ok, true);
	putFile(repo, "a.txt", "a changed\n");
	putFile(repo, "new.txt", "new\n");
	rawGit(["add", "--", "new.txt"], repo);

	const indexBefore = readFileSync(join(repo, ".git", "index"));
	const porcelainBefore = rawGit(["status", "--porcelain", "--untracked-files=all"], repo).stdout;
	const all = localGitStatus(repo);
	assert.equal(all.ok, true);
	assert.equal(all.repoRoot, repo);
	assert.match(all.output ?? "", /^ M a\.txt$/m);
	assert.match(all.output ?? "", /^A {2}new\.txt$/m);
	assert.equal(rawGit(["status", "--porcelain", "--untracked-files=all"], repo).stdout, porcelainBefore);
	assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBefore);

	const limited = localGitStatus(repo, ["a.txt"]);
	assert.deepEqual(limited, { ok: true, output: " M a.txt", repoRoot: repo });
	const unchanged = localGitStatus(repo, ["b.txt"]);
	assert.deepEqual(unchanged, { ok: true, output: "", repoRoot: repo });
	assert.deepEqual(localGitStatus(repo, []), { ok: true, output: "", repoRoot: repo });

	const plain = workspace(t);
	putFile(plain, "file.txt", "x\n");
	assert.equal(findGitRepoRoot(plain), undefined);
	const noRepoCommit = commitLocalGitScope(plain, ["file.txt"], "msg");
	assert.equal(noRepoCommit.ok, false);
	assert.ok(noRepoCommit.error);
	const noRepoStatus = localGitStatus(plain);
	assert.equal(noRepoStatus.ok, false);
	assert.ok(noRepoStatus.error);
	assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBefore);
});

test("scope commit never runs repository clean/process filters or hooks and preserves exact bytes", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	const canary = join(dirname(repo), "filter-canary");
	putFile(repo, "scope.txt", "base\n");
	assert.equal(commitLocalGitScope(repo, ["scope.txt"], "init").ok, true);
	// A repository-local filter driver must not execute during Save Work.
	writeFileSync(
		join(repo, ".git", "config"),
		`${readFileSync(join(repo, ".git", "config"), "utf8")}\n[filter "evil"]\n\tclean = sh -c 'touch ${canary}; cat'\n\tsmudge = sh -c 'touch ${canary}; cat'\n`,
		{ mode: 0o600 },
	);
	writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
	putFile(repo, "scope.txt", "updated with trailing spaces   \nline two\n");
	const result = commitLocalGitScope(repo, ["scope.txt"], "save with filter configured");
	assert.equal(result.ok, true);
	assert.equal(result.committed, true);
	assert.equal(existsSync(canary), false);
	assert.equal(
		rawGit(["show", `${result.commit}:scope.txt`], repo).stdout,
		"updated with trailing spaces   \nline two\n",
	);
});

test("scope commit refuses pre-staged scope files and leaves index/worktree untouched", (t) => {
	const repo = workspace(t);
	assert.equal(initLocalGit(repo).ok, true);
	putFile(repo, "scope.txt", "base\n");
	assert.equal(commitLocalGitScope(repo, ["scope.txt"], "init").ok, true);
	putFile(repo, "scope.txt", "staged\n");
	rawGit(["add", "--", "scope.txt"], repo);
	putFile(repo, "scope.txt", "worktree\n");
	const indexBefore = readFileSync(join(repo, ".git", "index"));
	const headBefore = rawGit(["rev-parse", "HEAD"], repo).stdout.trim();
	const result = commitLocalGitScope(repo, ["scope.txt"], "mixed");
	assert.equal(result.ok, false);
	assert.equal(result.conflict, true);
	assert.equal(result.reason, "scope-staged");
	assert.match(result.error ?? "", /staged/i);
	assert.equal(rawGit(["rev-parse", "HEAD"], repo).stdout.trim(), headBefore);
	assert.equal(rawGit(["show", ":scope.txt"], repo).stdout, "staged\n");
	assert.equal(readFileSync(join(repo, "scope.txt"), "utf8"), "worktree\n");
	assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBefore);
});
