import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
	branchKey,
	extractDraftAttachmentPaths,
	inspectDraftAttachments,
	MAX_DISCUSSION_DRAFT_CHARS,
	MAX_MAIN_DRAFT_CHARS,
	missingDraftAttachments,
	type SessionUiBranchState,
	SessionUiStore,
	sessionUiStatePath,
} from "../src/session-ui-state.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-session-ui-state-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture(): { root: string; agentDir: string; sessionId: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const root = mkdtempSync(join(TEST_ROOT, "case-"));
	const agentDir = join(root, "agent");
	const sessionId = "session-1";
	return { root, agentDir, sessionId };
}

function sha256Of(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

test("path validation, branchKey encoding, and session id traversal rejection", () => {
	const { root, agentDir } = fixture();
	try {
		const path = sessionUiStatePath(agentDir, "session-1");
		assert.equal(path, join(agentDir, "physgo", "session-ui", "session-1.json"));
		for (const bad of ["", "../evil", "a/b", "a\\b", ".hidden", "a b", "a\0b", "x".repeat(201)]) {
			assert.throws(() => sessionUiStatePath(agentDir, bad), /invalid sessionId|sessionId/, bad);
			assert.throws(() => new SessionUiStore({ agentDir, sessionId: bad }), /invalid sessionId|sessionId/);
		}
		assert.throws(() => sessionUiStatePath("", "session-1"), /agentDir/);
		assert.throws(() => sessionUiStatePath(agentDir, "a\0b"), /sessionId/);
		assert.equal(existsSync(join(root, "evil.json")), false);

		assert.equal(branchKey(null), "root");
		assert.equal(branchKey(undefined), "root");
		assert.equal(branchKey("root"), "root");
		assert.equal(branchKey("leaf-1"), "leaf-1");
		assert.notEqual(branchKey("leaf-1"), "root");
		const encoded1 = branchKey("../evil");
		const encoded2 = branchKey("__proto__");
		const encoded3 = branchKey("constructor");
		assert.match(encoded1, /^~/);
		assert.match(encoded2, /^~/);
		assert.match(encoded3, /^~/);
		assert.notEqual(encoded1, encoded2);
		assert.notEqual(encoded2, encoded3);
		assert.equal(branchKey("中文/分支"), `~${Buffer.from("中文/分支", "utf8").toString("base64url")}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("draft round-trips across restart with branch isolation, attachments and permissions", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const imagePath = join(root, "image.png");
		writeFileSync(imagePath, "fake-image-bytes");
		const text = `中文草稿 🙂\n第二行\n/tmp/not-a-command\n\`code\`\n${"长文本".repeat(500)}`;
		const store = new SessionUiStore({ agentDir, sessionId });
		assert.equal(store.path, join(agentDir, "physgo", "session-ui", `${sessionId}.json`));
		assert.equal(store.lastError, undefined);
		assert.equal(store.get(), undefined);
		assert.deepEqual(store.snapshot(), {
			version: 1,
			sessionId,
			branches: {},
			updatedAt: store.snapshot().updatedAt,
		});

		store.saveMainDraft(null, text, [
			{ path: imagePath, sha256: sha256Of("fake-image-bytes"), size: 16, kind: "image" },
		]);
		store.saveMainDraft("leaf-A", "branch A 草稿\n🧪");
		store.saveMainDraft("leaf-B", "branch B");
		store.saveDiscussionDraft("leaf-A", "worker-1", "discuss 中文");
		store.saveDiscussionDraft(null, "root-alias", "root discussion");

		assert.equal(statSync(store.path).mode & 0o777, 0o600);
		assert.equal(statSync(join(agentDir, "physgo")).mode & 0o777, 0o700);
		assert.equal(statSync(join(agentDir, "physgo", "session-ui")).mode & 0o777, 0o700);
		assert.equal(existsSync(join(agentDir, "physgo", "session-ui", `${sessionId}.json`)), true);
		assert.deepEqual(readdirSync(agentDir), ["physgo"]);

		const rootBranch = store.get(null);
		assert.equal(rootBranch?.draft?.text, text);
		assert.deepEqual(rootBranch?.draft?.attachments, [
			{ path: imagePath, sha256: sha256Of("fake-image-bytes"), size: 16, kind: "image" },
		]);
		assert.equal(store.get()?.draft?.text, text);
		assert.equal(store.get("leaf-A")?.draft?.text, "branch A 草稿\n🧪");
		assert.equal(store.get("leaf-B")?.draft?.text, "branch B");
		assert.equal(store.get("missing-leaf"), undefined);
		assert.deepEqual(store.getDiscussionDrafts("leaf-A"), { "worker-1": "discuss 中文" });
		assert.deepEqual(store.getDiscussionDrafts(null), { "root-alias": "root discussion" });
		assert.deepEqual(store.getDiscussionDrafts("leaf-B"), {});

		const onDisk = JSON.parse(readFileSync(store.path, "utf8")) as {
			version: number;
			sessionId: string;
			branches: Record<string, SessionUiBranchState>;
		};
		assert.equal(onDisk.version, 1);
		assert.equal(onDisk.sessionId, sessionId);
		assert.equal(onDisk.branches.root?.draft?.text, text);
		assert.equal(onDisk.branches["leaf-A"]?.discussionDrafts?.["worker-1"], "discuss 中文");

		const reopened = new SessionUiStore({ agentDir, sessionId });
		assert.equal(reopened.lastError, undefined);
		assert.equal(reopened.get()?.draft?.text, text);
		assert.equal(reopened.get("leaf-A")?.draft?.text, "branch A 草稿\n🧪");
		assert.deepEqual(reopened.get("leaf-A")?.discussionDrafts, { "worker-1": "discuss 中文" });
		assert.equal(reopened.snapshot().branches.root?.draft?.attachments?.[0]?.path, imagePath);

		// Another session (fork/clone/other conversation) has isolated storage.
		const other = new SessionUiStore({ agentDir, sessionId: "session-2" });
		assert.notEqual(other.path, reopened.path);
		assert.equal(other.get(), undefined);
		assert.equal(other.snapshot().branches.root, undefined);
		assert.equal(existsSync(other.path), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("empty text clears drafts, attachments-only drafts survive, discussion drafts prune", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const store = new SessionUiStore({ agentDir, sessionId });
		store.saveMainDraft(null, "keep me");
		store.saveMainDraft("leaf-1", "branch draft");
		store.saveDiscussionDraft("leaf-1", "alias-a", "discussion A");
		store.saveDiscussionDraft("leaf-1", "alias-b", "discussion B");

		store.saveMainDraft(null, "");
		assert.equal(store.get(null), undefined);
		assert.equal(store.snapshot().branches.root, undefined);

		const attachment = { path: "/tmp/attachment-only.png", kind: "image" as const };
		store.saveMainDraft(null, "", [attachment]);
		assert.equal(store.get(null)?.draft?.text, "");
		assert.deepEqual(store.get(null)?.draft?.attachments, [attachment]);

		store.clearMainDraft(null);
		assert.equal(store.get(null), undefined);
		store.clearMainDraft(null);
		assert.equal(store.get(null), undefined);

		store.saveDiscussionDraft("leaf-1", "alias-a", "");
		assert.deepEqual(store.getDiscussionDrafts("leaf-1"), { "alias-b": "discussion B" });
		store.clearDiscussionDraft("leaf-1", "alias-b");
		assert.deepEqual(store.getDiscussionDrafts("leaf-1"), {});
		assert.equal(store.get("leaf-1")?.draft?.text, "branch draft");
		store.clearMainDraft("leaf-1");
		assert.equal(store.get("leaf-1"), undefined);
		assert.equal(store.snapshot().branches["leaf-1"], undefined);

		assert.throws(() => store.saveDiscussionDraft(null, " ", "x"), /alias/);
		assert.throws(() => store.saveMainDraft(null, 123 as unknown as string), /text must be a string/);
		assert.throws(() => store.saveMainDraft(null, "x", [{ path: "" }]), /attachment path/);

		const reopened = new SessionUiStore({ agentDir, sessionId });
		assert.equal(reopened.lastError, undefined);
		assert.equal(reopened.get("leaf-1"), undefined);
		assert.deepEqual(reopened.snapshot().branches, {});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("corrupt state is fail-closed on load and backed up before next save", () => {
	const { agentDir, sessionId } = fixture();
	try {
		const initial = new SessionUiStore({ agentDir, sessionId });
		initial.saveMainDraft(null, "seed");
		const corruptBytes = "{not valid json\n";
		writeFileSync(initial.path, corruptBytes, { encoding: "utf8", mode: 0o600 });

		const loaded = new SessionUiStore({ agentDir, sessionId });
		assert.ok(loaded.lastError);
		assert.match(loaded.lastError ?? "", /valid JSON/);
		assert.deepEqual(loaded.get(), undefined);
		assert.deepEqual(loaded.snapshot().branches, {});
		assert.equal(readFileSync(initial.path, "utf8"), corruptBytes);

		loaded.saveMainDraft(null, "recovered 中文 ✅");
		assert.equal(loaded.lastError, undefined);
		const entries = readdirSync(join(agentDir, "physgo", "session-ui"));
		const backupNames = entries.filter((name) => name.includes(".corrupt-"));
		assert.equal(backupNames.length, 1, entries.join(","));
		const backupPath = join(agentDir, "physgo", "session-ui", backupNames[0]!);
		assert.match(backupNames[0]!, /\.json\.corrupt-\d+/);
		assert.equal(readFileSync(backupPath, "utf8"), corruptBytes);

		const reloaded = new SessionUiStore({ agentDir, sessionId });
		assert.equal(reloaded.lastError, undefined);
		assert.equal(reloaded.get(null)?.draft?.text, "recovered 中文 ✅");

		writeFileSync(initial.path, JSON.stringify({ version: 99, sessionId, branches: {}, updatedAt: 1 }));
		const wrongVersion = new SessionUiStore({ agentDir, sessionId });
		assert.ok(wrongVersion.lastError);
		assert.equal(wrongVersion.get(), undefined);
		writeFileSync(
			initial.path,
			JSON.stringify({ version: 1, sessionId: "other-session", branches: {}, updatedAt: 1 }),
		);
		const wrongSession = new SessionUiStore({ agentDir, sessionId });
		assert.ok(wrongSession.lastError);
		assert.equal(wrongSession.get(), undefined);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("size limits reject oversized main/discussion/total states without changing disk", () => {
	const { agentDir, sessionId } = fixture();
	try {
		const store = new SessionUiStore({ agentDir, sessionId });
		store.saveMainDraft(null, "safe");
		const before = readFileSync(store.path, "utf8");

		assert.throws(() => store.saveMainDraft(null, "a".repeat(MAX_MAIN_DRAFT_CHARS + 1)), /exceeds/);
		assert.ok(store.lastError);
		assert.equal(readFileSync(store.path, "utf8"), before);
		assert.equal(store.get()?.draft?.text, "safe");

		assert.throws(() => store.saveDiscussionDraft(null, "a", "b".repeat(MAX_DISCUSSION_DRAFT_CHARS + 1)), /exceeds/);
		assert.equal(readFileSync(store.path, "utf8"), before);

		// Keep adding large branches until the total serialized state crosses 1MB.
		let rejected = false;
		for (let index = 0; index < 8; index++) {
			try {
				store.saveMainDraft(`leaf-${index}`, "x".repeat(190_000));
			} catch (error) {
				rejected = true;
				assert.match(String(error), /exceeds/);
				break;
			}
		}
		assert.equal(rejected, true);
		const snapshot = store.snapshot();
		const validReload = new SessionUiStore({ agentDir, sessionId });
		assert.equal(validReload.lastError, undefined);
		assert.deepEqual(validReload.snapshot().branches, snapshot.branches);
		assert.ok(Buffer.byteLength(readFileSync(store.path), "utf8") <= 1024 * 1024);

		store.saveMainDraft(null, "small again");
		assert.equal(store.lastError, undefined);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("symlink ancestors and symlink state files are rejected without touching targets", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const outside = join(root, "outside");
		mkdirSync(outside);
		mkdirSync(agentDir);
		symlinkSync(outside, join(agentDir, "physgo"));
		assert.throws(() => sessionUiStatePath(agentDir, sessionId), /symbolic link/);
		assert.throws(() => new SessionUiStore({ agentDir, sessionId }), /symbolic link/);
		assert.deepEqual(readdirSync(outside), []);

		const fixture2 = fixture();
		try {
			const realDir = join(fixture2.agentDir, "physgo", "session-ui");
			mkdirSync(realDir, { recursive: true });
			const statePath = join(realDir, `${fixture2.sessionId}.json`);
			const victim = join(fixture2.root, "victim.json");
			writeFileSync(victim, "victim-data");
			symlinkSync(victim, statePath);
			assert.throws(() => sessionUiStatePath(fixture2.agentDir, fixture2.sessionId), /symbolic link/);
			assert.throws(
				() => new SessionUiStore({ agentDir: fixture2.agentDir, sessionId: fixture2.sessionId }),
				/symbolic link/,
			);
			assert.equal(readFileSync(victim, "utf8"), "victim-data");
			assert.equal(lstatSync(statePath).isSymbolicLink(), true);
		} finally {
			rmSync(fixture2.root, { recursive: true, force: true });
		}

		// A directory at the state file path is also refused.
		const fixture3 = fixture();
		try {
			const dirAtPath = join(fixture3.agentDir, "physgo", "session-ui", `${fixture3.sessionId}.json`);
			mkdirSync(dirAtPath, { recursive: true });
			assert.throws(
				() => new SessionUiStore({ agentDir: fixture3.agentDir, sessionId: fixture3.sessionId }),
				/not a regular file/,
			);
		} finally {
			rmSync(fixture3.root, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("attachment path extraction, missing detection, and hash inspection", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const imagePath = join(root, "shot.png");
		const spacePath = join(root, "with space.pdf");
		const missingExplicit = join(root, "missing-explicit.png");
		writeFileSync(imagePath, "image-content");
		writeFileSync(spacePath, "pdf-content");

		const extracted = extractDraftAttachmentPaths(
			`see ${imagePath} and "${spacePath}" plus pi-clipboard-abc-123.png; again ${imagePath}. ` +
				`https://example.com/a.png ./relative.png /no/such/pi-clipboard-xyz.png C:\\tmp\\win.png end`,
		);
		assert.ok(extracted.includes(imagePath));
		assert.ok(extracted.includes(spacePath));
		assert.ok(extracted.includes("pi-clipboard-abc-123.png"));
		assert.ok(extracted.includes("/no/such/pi-clipboard-xyz.png"));
		assert.ok(extracted.includes("C:\\tmp\\win.png"));
		assert.equal(extracted.filter((entry) => entry === imagePath).length, 1);
		assert.equal(extracted.includes("https://example.com/a.png"), false);
		assert.equal(extracted.includes("./relative.png"), false);
		assert.equal(extracted.includes("example.com/a.png"), false);
		assert.deepEqual(extractDraftAttachmentPaths("no paths here"), []);
		assert.throws(() => extractDraftAttachmentPaths(1 as unknown as string), /text must be a string/);
		assert.equal(extractDraftAttachmentPaths("it's a quote and /tmp/inside.png isn't hidden")[0], "/tmp/inside.png");

		const branch: SessionUiBranchState = {
			draft: {
				text: `unsent ${imagePath}\n${missingExplicit}\ntext path /tmp/missing-text-image.png`,
				updatedAt: 1,
				attachments: [
					{
						path: imagePath,
						sha256: sha256Of("image-content"),
						size: "image-content".length,
						kind: "image",
					},
					{
						path: missingExplicit,
						sha256: sha256Of("never-existed"),
						kind: "file",
					},
					{
						path: spacePath,
						sha256: "0000-bad-hash",
						kind: "file",
					},
				],
			},
		};
		const missing = missingDraftAttachments(branch);
		assert.deepEqual(missing.sort(), [missingExplicit, "/tmp/missing-text-image.png"].sort());
		assert.deepEqual(missingDraftAttachments(branch, (path) => path !== spacePath).sort(), [spacePath]);
		assert.deepEqual(
			missingDraftAttachments(branch, () => true),
			[],
		);

		const inspected = inspectDraftAttachments(branch);
		const image = inspected.find((entry) => entry.path === imagePath);
		assert.equal(image?.exists, true);
		assert.equal(image?.changed, false);
		assert.equal(image?.actualSha256, sha256Of("image-content"));
		const changed = inspected.find((entry) => entry.path === spacePath);
		assert.equal(changed?.exists, true);
		assert.equal(changed?.changed, true);
		assert.equal(changed?.expectedSha256, "0000-bad-hash");
		const missingInfo = inspected.find((entry) => entry.path === missingExplicit);
		assert.equal(missingInfo?.exists, false);
		assert.equal(missingInfo?.actualSha256, undefined);
		const textOnly = inspected.find((entry) => entry.path === "/tmp/missing-text-image.png");
		assert.equal(textOnly?.explicit, false);
		assert.equal(textOnly?.exists, false);

		// Missing attachments from a saved draft survive restart and remain reportable.
		const store = new SessionUiStore({ agentDir, sessionId });
		store.saveMainDraft(null, `ready "${spacePath}"`, [
			{ path: missingExplicit, kind: "image" },
			{ path: spacePath, kind: "file" },
		]);
		const reopened = new SessionUiStore({ agentDir, sessionId });
		const restored = reopened.get(null);
		assert.ok(restored);
		assert.deepEqual(missingDraftAttachments(restored).sort(), [missingExplicit].sort());
		assert.deepEqual(
			missingDraftAttachments(restored, () => true),
			[],
		);
		rmSync(spacePath);
		assert.deepEqual(missingDraftAttachments(restored).sort(), [missingExplicit, spacePath].sort());
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
