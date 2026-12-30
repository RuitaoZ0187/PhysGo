import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
	hasSessionChanged,
	MAX_SELECTION_FIELD_LENGTH,
	MAX_SESSION_CONTEXT_BYTES,
	type ModelSelection,
	modelSelectionFromBranch,
	SESSION_CONTEXT_VERSION,
	SessionContextStore,
	sessionContextLeafKey,
	sessionContextPath,
	sessionFileFingerprint,
	THINKING_LEVELS,
	takeSessionFingerprint,
} from "../src/session-context-state.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-session-context-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture(): { root: string; agentDir: string; sessionId: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const root = mkdtempSync(join(TEST_ROOT, "case-"));
	const agentDir = join(root, "agent");
	const sessionId = "session-1";
	return { root, agentDir, sessionId };
}

test("path validation, strict session id checks, and safe leaf key encoding", () => {
	const { root, agentDir } = fixture();
	try {
		const path = sessionContextPath(agentDir, "session-1");
		assert.equal(path, join(agentDir, "physgo", "session-context", "session-1.json"));
		assert.equal(
			sessionContextPath(agentDir, "Ab.C_d-9"),
			join(agentDir, "physgo", "session-context", "Ab.C_d-9.json"),
		);

		for (const bad of [
			"",
			"../evil",
			"..",
			"a/b",
			"a\\b",
			".hidden",
			"a b",
			"a\0b",
			"-lead",
			"trail-",
			"x".repeat(201),
		]) {
			assert.throws(() => sessionContextPath(agentDir, bad), /invalid sessionId|sessionId/, bad);
			assert.throws(() => new SessionContextStore({ agentDir, sessionId: bad }), /invalid sessionId|sessionId/, bad);
		}
		assert.throws(() => sessionContextPath("", "session-1"), /agentDir/);
		assert.throws(() => sessionContextPath("   ", "session-1"), /agentDir/);
		assert.throws(() => sessionContextPath(agentDir, 123 as unknown as string), /sessionId/);
		assert.equal(existsSync(join(root, "evil.json")), false);

		assert.equal(sessionContextLeafKey(null), "root");
		assert.equal(sessionContextLeafKey(undefined), "root");
		assert.equal(sessionContextLeafKey("root"), "root");
		assert.equal(sessionContextLeafKey("leaf-1"), "leaf-1");
		const encodedProto = sessionContextLeafKey("__proto__");
		const encodedConstructor = sessionContextLeafKey("constructor");
		const encodedTraversal = sessionContextLeafKey("../evil");
		const encodedUnicode = sessionContextLeafKey("中文/分支");
		for (const encoded of [encodedProto, encodedConstructor, encodedTraversal, encodedUnicode])
			assert.match(encoded, /^~/);
		assert.equal(new Set([encodedProto, encodedConstructor, encodedTraversal, encodedUnicode]).size, 4);
		assert.notEqual(encodedProto, "root");
		assert.equal(
			sessionContextLeafKey("a".repeat(201)),
			`~${Buffer.from("a".repeat(201), "utf8").toString("base64url")}`,
		);
		assert.throws(() => sessionContextLeafKey(""), /leafId/);
		assert.throws(() => sessionContextLeafKey("a\0b"), /NUL/);
		assert.throws(() => sessionContextLeafKey(123 as unknown as string), /leafId/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("modelSelectionFromBranch recovers latest valid model_change and thinking entry", () => {
	const branch = [
		{ type: "message", id: "m1", role: "user" },
		{ type: "model_change", provider: "openai", modelId: "gpt-5", thinkingLevel: "low" },
		{ type: "thinking_level_change", thinkingLevel: "high" },
		{ type: "model_change", provider: "anthropic", modelId: "claude-sonnet", thinkingLevel: "medium" },
		{ type: "thinking_level_change", thinkingLevel: "bogus" },
		{ type: "model_change", provider: "bad", modelId: "" },
		{ type: "model_change", provider: "", modelId: "x" },
		null,
		"not-an-entry",
	];
	assert.deepEqual(modelSelectionFromBranch(branch), {
		provider: "anthropic",
		model: "claude-sonnet",
		thinking: "medium",
	});

	assert.deepEqual(
		modelSelectionFromBranch([
			{ type: "model_change", provider: "openai", modelId: "gpt-5" },
			{ type: "thinking_level_change", thinkingLevel: "low" },
			{ type: "model_change", provider: "anthropic", modelId: "claude" },
			{ type: "thinking_level_change", thinkingLevel: "xhigh" },
		]),
		{ provider: "anthropic", model: "claude", thinking: "xhigh" },
	);

	// Inline thinking on a model_change entry, legacy `model` field, and invalid thinking.
	assert.deepEqual(modelSelectionFromBranch([{ type: "model_change", provider: "openai", model: "gpt-4o" }]), {
		provider: "openai",
		model: "gpt-4o",
	});
	assert.deepEqual(
		modelSelectionFromBranch([
			{ type: "model_change", provider: "openai", modelId: "gpt-5" },
			{ type: "thinking_level_change", thinkingLevel: "ultra" },
		]),
		{ provider: "openai", model: "gpt-5" },
	);
	// Latest invalid model_change is skipped in favor of an older valid one.
	assert.deepEqual(
		modelSelectionFromBranch([
			{ type: "model_change", provider: "openai", modelId: "gpt-5" },
			{ type: "model_change", provider: " ", modelId: "nope" },
		]),
		{ provider: "openai", model: "gpt-5" },
	);
	// No model_change entry: assistant message metadata is not used.
	assert.equal(
		modelSelectionFromBranch([{ type: "message", role: "assistant", provider: "openai", model: "gpt-5" }]),
		undefined,
	);
	assert.equal(modelSelectionFromBranch([]), undefined);
	assert.throws(() => modelSelectionFromBranch(null as unknown as unknown[]), /branch must be an array/);
});

test("leaf and model round-trip across restart with branch priority, fallback and permissions", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		let clock = 1000;
		const now = () => ++clock;
		const store = new SessionContextStore({ agentDir, sessionId, now });
		assert.equal(store.path, join(agentDir, "physgo", "session-context", `${sessionId}.json`));
		assert.equal(store.lastError, undefined);
		assert.equal(store.getLeaf(), undefined);
		assert.equal(store.getModel(), undefined);
		assert.equal(existsSync(store.path), false);
		assert.equal(existsSync(join(agentDir, "physgo")), false);
		assert.deepEqual(store.snapshot(), {
			version: SESSION_CONTEXT_VERSION,
			sessionId,
			updatedAt: store.snapshot().updatedAt,
			lastOpenedAt: store.snapshot().updatedAt,
		});

		store.saveLeaf("leaf-A");
		assert.equal(store.getLeaf(), "leaf-A");
		const selectionA: ModelSelection = { provider: "openai", model: "gpt-5", thinking: "high" };
		store.saveModel("leaf-A", selectionA);
		store.saveModel("leaf-B", { provider: "anthropic", model: "claude-sonnet", thinking: "low" });

		assert.equal(statSync(store.path).mode & 0o777, 0o600);
		assert.equal(statSync(join(agentDir, "physgo")).mode & 0o777, 0o700);
		assert.equal(statSync(join(agentDir, "physgo", "session-context")).mode & 0o777, 0o700);
		assert.deepEqual(readdirSync(join(agentDir, "physgo", "session-context")), [`${sessionId}.json`]);
		assert.deepEqual(readdirSync(agentDir), ["physgo"]);

		// saveModel updates both the leaf entry and sessionModel (fallback).
		assert.deepEqual(store.getModel("leaf-A"), selectionA);
		assert.deepEqual(store.getModel("leaf-B"), { provider: "anthropic", model: "claude-sonnet", thinking: "low" });
		assert.deepEqual(store.getModel("leaf-missing"), {
			provider: "anthropic",
			model: "claude-sonnet",
			thinking: "low",
		});
		// Current leaf (saved above as leaf-A) takes priority over sessionModel.
		assert.deepEqual(store.getModel(), selectionA);

		store.saveSessionModel({ provider: "google", model: "gemini-2.5-pro" });
		assert.deepEqual(store.getModel("leaf-A"), selectionA);
		assert.deepEqual(store.getModel("leaf-missing"), { provider: "google", model: "gemini-2.5-pro" });
		assert.deepEqual(store.getModel(), selectionA);

		store.saveLeaf("leaf-C");
		assert.equal(store.getLeaf(), "leaf-C");
		assert.deepEqual(store.getModel(), { provider: "google", model: "gemini-2.5-pro" });

		store.saveLeaf(null);
		assert.equal(store.getLeaf(), null);
		const leafSavedAt = store.snapshot().leaf!.updatedAt;
		store.saveModel(undefined, { provider: "rootp", model: "rootm" });
		assert.deepEqual(store.getModel(), { provider: "rootp", model: "rootm" });
		assert.deepEqual(store.getModel(null), { provider: "rootp", model: "rootm" });
		assert.deepEqual(store.getModel("leaf-A"), selectionA);

		// On-disk shape.
		const onDisk = JSON.parse(readFileSync(store.path, "utf8")) as Record<string, unknown>;
		assert.equal(onDisk.version, 1);
		assert.equal(onDisk.sessionId, sessionId);
		assert.deepEqual(onDisk.leaf, { id: null, updatedAt: leafSavedAt });
		assert.deepEqual(onDisk.sessionModel, { provider: "rootp", model: "rootm" });
		const modelsByLeaf = onDisk.modelsByLeaf as Record<string, ModelSelection>;
		assert.deepEqual(modelsByLeaf["leaf-A"], selectionA);
		assert.deepEqual(modelsByLeaf["leaf-B"], { provider: "anthropic", model: "claude-sonnet", thinking: "low" });
		assert.deepEqual(modelsByLeaf.root, { provider: "rootp", model: "rootm" });
		assert.equal(typeof onDisk.updatedAt, "number");
		assert.equal(typeof onDisk.lastOpenedAt, "number");

		// Returned objects are deep clones: mutating them cannot change the store.
		const snapshot = store.snapshot();
		assert.deepEqual(snapshot, store.get());
		snapshot.leaf!.id = "hacked";
		snapshot.modelsByLeaf!["leaf-A"]!.model = "hacked";
		snapshot.sessionModel!.provider = "hacked";
		assert.equal(store.getLeaf(), null);
		assert.deepEqual(store.getModel("leaf-A"), selectionA);
		assert.equal(store.getModel()?.provider, "rootp");
		const modelCopy = store.getModel("leaf-A")!;
		modelCopy.thinking = "off";
		assert.equal(store.getModel("leaf-A")?.thinking, "high");

		// Restart reads the persisted state back.
		const reopened = new SessionContextStore({ agentDir, sessionId, now });
		assert.equal(reopened.lastError, undefined);
		assert.equal(reopened.getLeaf(), null);
		assert.deepEqual(reopened.getModel("leaf-A"), selectionA);
		assert.deepEqual(reopened.getModel("leaf-B"), { provider: "anthropic", model: "claude-sonnet", thinking: "low" });
		assert.deepEqual(reopened.getModel("leaf-missing"), { provider: "rootp", model: "rootm" });
		assert.equal(reopened.snapshot().updatedAt, store.snapshot().updatedAt);
		assert.equal(reopened.snapshot().lastOpenedAt, store.snapshot().lastOpenedAt);

		// clearLeaf removes the leaf and persists; clearing an absent leaf is a no-op.
		reopened.clearLeaf();
		assert.equal(reopened.getLeaf(), undefined);
		assert.equal(new SessionContextStore({ agentDir, sessionId, now }).getLeaf(), undefined);
		const fresh = new SessionContextStore({ agentDir, sessionId: "fresh", now });
		fresh.clearLeaf();
		assert.equal(existsSync(fresh.path), false);
		fresh.saveLeaf("leaf-1");
		fresh.clearLeaf();
		const freshReopened = new SessionContextStore({ agentDir, sessionId: "fresh", now });
		assert.equal(freshReopened.getLeaf(), undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("session isolation: new session ids (fork/clone/import) never inherit context", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const source = new SessionContextStore({ agentDir, sessionId });
		source.saveLeaf("leaf-source");
		source.saveModel("leaf-source", { provider: "openai", model: "gpt-5", thinking: "high" });
		source.saveSessionModel({ provider: "openai", model: "gpt-5", thinking: "high" });

		for (const derived of ["forked-session", "cloned-session", "imported-session"]) {
			const fresh = new SessionContextStore({ agentDir, sessionId: derived });
			assert.notEqual(fresh.path, source.path);
			assert.equal(fresh.lastError, undefined);
			assert.equal(fresh.getLeaf(), undefined);
			assert.equal(fresh.getModel(), undefined);
			assert.equal(fresh.getModel("leaf-source"), undefined);
			assert.equal(existsSync(fresh.path), false);
			fresh.saveLeaf("leaf-derived");
			assert.equal(source.getLeaf(), "leaf-source");
			assert.deepEqual(new SessionContextStore({ agentDir, sessionId }).getModel("leaf-source"), {
				provider: "openai",
				model: "gpt-5",
				thinking: "high",
			});
		}

		// A different agentDir with the same sessionId is isolated too.
		const otherAgent = join(root, "agent-other");
		const other = new SessionContextStore({ agentDir: otherAgent, sessionId });
		assert.notEqual(other.path, source.path);
		assert.equal(other.getLeaf(), undefined);
		assert.equal(other.getModel(), undefined);
		other.saveLeaf("leaf-other");
		assert.equal(source.getLeaf(), "leaf-source");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("prototype-like leaf ids are encoded as safe keys and never pollute prototypes", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const store = new SessionContextStore({ agentDir, sessionId });
		const selections: Array<[string | null, ModelSelection]> = [
			["__proto__", { provider: "p1", model: "m1" }],
			["constructor", { provider: "p2", model: "m2" }],
			["prototype", { provider: "p3", model: "m3" }],
			["../evil", { provider: "p4", model: "m4" }],
			["中文/分支", { provider: "p5", model: "m5", thinking: "high" }],
		];
		for (const [leaf, selection] of selections) store.saveModel(leaf, selection);
		for (const [leaf, selection] of selections) assert.deepEqual(store.getModel(leaf), selection);
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
		assert.equal(Object.hasOwn(Object.prototype, "p1"), false);

		const onDisk = JSON.parse(readFileSync(store.path, "utf8")) as {
			modelsByLeaf: Record<string, ModelSelection>;
		};
		const keys = Object.keys(onDisk.modelsByLeaf);
		for (const leaf of ["__proto__", "constructor", "prototype", "../evil", "中文/分支"]) {
			assert.equal(Object.hasOwn(onDisk.modelsByLeaf, leaf), false, leaf);
		}
		for (const key of keys) {
			assert.notEqual(key, "__proto__");
			assert.notEqual(key, "constructor");
			assert.notEqual(key, "prototype");
		}

		const reopened = new SessionContextStore({ agentDir, sessionId });
		assert.equal(reopened.lastError, undefined);
		for (const [leaf, selection] of selections) assert.deepEqual(reopened.getModel(leaf), selection);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("invalid inputs are rejected without changing persisted state", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const store = new SessionContextStore({ agentDir, sessionId });
		store.saveLeaf("leaf-ok");
		store.saveModel("leaf-ok", { provider: "openai", model: "gpt-5" });
		const beforeBytes = readFileSync(store.path, "utf8");
		const beforeState = store.snapshot();

		for (const badLeaf of ["", "a\0b", "x".repeat(501), 123 as unknown as string, undefined as unknown as string]) {
			assert.throws(() => store.saveLeaf(badLeaf as string | null), /leafId|sessionId/, String(badLeaf));
		}
		assert.throws(() => store.getModel(""), /leafId/);
		assert.throws(() => store.getModel("a\0b"), /NUL/);
		assert.throws(() => store.getModel(123 as unknown as string), /leafId/);
		assert.throws(() => store.saveModel("", { provider: "a", model: "b" }), /leafId/);
		assert.throws(() => store.saveModel("a\0b", { provider: "a", model: "b" }), /NUL/);

		const badSelections: unknown[] = [
			null,
			{},
			{ provider: "", model: "m" },
			{ provider: "p", model: "" },
			{ provider: "   ", model: "m" },
			{ provider: "p", model: "   " },
			{ provider: 123, model: "m" },
			{ provider: "p", model: 123 },
			{ provider: "p".repeat(MAX_SELECTION_FIELD_LENGTH + 1), model: "m" },
			{ provider: "p", model: "m".repeat(MAX_SELECTION_FIELD_LENGTH + 1) },
			{ provider: "p\0", model: "m" },
			{ provider: "p\n", model: "m" },
			{ provider: "p", model: "m", thinking: "extreme" },
			{ provider: "p", model: "m", thinking: "" },
			{ provider: "p", model: "m", thinking: 3 },
		];
		for (const bad of badSelections) {
			assert.throws(
				() => store.saveModel("leaf-ok", bad as ModelSelection),
				/model selection|thinking|provider|model/,
			);
			assert.throws(() => store.saveSessionModel(bad as ModelSelection), /model selection|thinking|provider|model/);
		}
		assert.equal(store.lastError !== undefined, true);
		assert.deepEqual(store.snapshot(), beforeState);
		assert.equal(readFileSync(store.path, "utf8"), beforeBytes);

		// Valid thinking levels from Pi's enum are accepted, including "minimal".
		for (const thinking of THINKING_LEVELS) {
			store.saveModel("leaf-ok", { provider: "p", model: "m", thinking });
			assert.equal(store.getModel()?.thinking, thinking);
		}

		// Invalid constructor options and now() results.
		assert.throws(
			() => new SessionContextStore(null as unknown as { agentDir: string; sessionId: string }),
			/options/,
		);
		assert.throws(() => new SessionContextStore({ agentDir: "", sessionId }), /agentDir/);
		assert.throws(() => new SessionContextStore({ agentDir, sessionId: "../evil" }), /sessionId/);
		assert.throws(
			() => new SessionContextStore({ agentDir, sessionId, now: 5 as unknown as () => number }),
			/now must be a function/,
		);
		assert.throws(() => new SessionContextStore({ agentDir, sessionId, now: () => -1 }), /now\(\)/);
		assert.throws(() => new SessionContextStore({ agentDir, sessionId, now: () => Number.NaN }), /now\(\)/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("corrupt state is fail-closed on load and backed up before the next save", () => {
	const { agentDir, sessionId } = fixture();
	try {
		const initial = new SessionContextStore({ agentDir, sessionId });
		initial.saveLeaf("seed");
		initial.saveModel("seed", { provider: "openai", model: "gpt-5", thinking: "high" });
		const corruptBytes = "{not valid json\n";
		writeFileSync(initial.path, corruptBytes, { encoding: "utf8", mode: 0o600 });

		const loaded = new SessionContextStore({ agentDir, sessionId });
		assert.ok(loaded.lastError);
		assert.match(loaded.lastError ?? "", /valid JSON/);
		assert.equal(loaded.getLeaf(), undefined);
		assert.equal(loaded.getModel(), undefined);
		assert.equal(loaded.snapshot().leaf, undefined);
		assert.equal(loaded.snapshot().sessionModel, undefined);
		assert.equal(loaded.snapshot().modelsByLeaf, undefined);
		assert.equal(readFileSync(initial.path, "utf8"), corruptBytes);

		loaded.saveLeaf("recovered 中文 ✅");
		assert.equal(loaded.lastError, undefined);
		const entries = readdirSync(join(agentDir, "physgo", "session-context"));
		const backupNames = entries.filter((name) => name.includes(".corrupt-"));
		assert.equal(backupNames.length, 1, entries.join(","));
		assert.match(backupNames[0]!, /\.json\.corrupt-\d+/);
		const backupPath = join(agentDir, "physgo", "session-context", backupNames[0]!);
		assert.equal(readFileSync(backupPath, "utf8"), corruptBytes);
		assert.equal(loaded.getLeaf(), "recovered 中文 ✅");

		const reloaded = new SessionContextStore({ agentDir, sessionId });
		assert.equal(reloaded.lastError, undefined);
		assert.equal(reloaded.getLeaf(), "recovered 中文 ✅");

		// Structural corruption: wrong version, wrong session id, invalid model entry,
		// invalid leaf shape, and unsafe stored branch keys all fail closed.
		const invalidStates: Array<[string, unknown]> = [
			["wrong version", { version: 99, sessionId, updatedAt: 1 }],
			["wrong session", { version: 1, sessionId: "other-session", updatedAt: 1 }],
			["invalid updatedAt", { version: 1, sessionId, updatedAt: -1 }],
			["invalid leaf", { version: 1, sessionId, updatedAt: 1, leaf: { id: 5, updatedAt: 1 } }],
			["invalid model", { version: 1, sessionId, updatedAt: 1, sessionModel: { provider: "", model: "m" } }],
			[
				"invalid thinking",
				{ version: 1, sessionId, updatedAt: 1, sessionModel: { provider: "p", model: "m", thinking: "ultra" } },
			],
			[
				"invalid leaf model",
				{
					version: 1,
					sessionId,
					updatedAt: 1,
					modelsByLeaf: { "leaf-a": { provider: "p", model: "" } },
				},
			],
		];
		for (const [label, state] of invalidStates) {
			writeFileSync(initial.path, JSON.stringify(state));
			const broken = new SessionContextStore({ agentDir, sessionId });
			assert.ok(broken.lastError, label);
			assert.equal(broken.getLeaf(), undefined, label);
			assert.equal(broken.getModel(), undefined, label);
		}

		// Unsafe stored key (raw __proto__) is rejected fail-closed and does not pollute.
		const protoPayload = `{"version":1,"sessionId":${JSON.stringify(sessionId)},"updatedAt":1,"modelsByLeaf":{"__proto__":{"provider":"a","model":"b"}}}`;
		writeFileSync(initial.path, protoPayload);
		const protoStore = new SessionContextStore({ agentDir, sessionId });
		assert.ok(protoStore.lastError);
		assert.match(protoStore.lastError ?? "", /invalid modelsByLeaf key/);
		assert.equal(protoStore.getLeaf(), undefined);
		assert.equal(({} as Record<string, unknown>).a, undefined);
		assert.equal(Object.getPrototypeOf({}), Object.prototype);

		// Non-JSON root values are corrupt too.
		for (const payload of ["[]\n", "null\n", '"string"\n']) {
			writeFileSync(initial.path, payload);
			const broken = new SessionContextStore({ agentDir, sessionId });
			assert.ok(broken.lastError);
			assert.equal(broken.getLeaf(), undefined);
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("oversized state is rejected fail-closed on load and before persisting", () => {
	const { agentDir, sessionId } = fixture();
	try {
		const store = new SessionContextStore({ agentDir, sessionId });
		store.saveLeaf("safe");
		mkdirSync(dirname(store.path), { recursive: true });

		// Larger than the 256KB limit: load reports lastError and yields an empty state.
		writeFileSync(store.path, "x".repeat(MAX_SESSION_CONTEXT_BYTES + 1), { mode: 0o600 });
		const oversized = new SessionContextStore({ agentDir, sessionId });
		assert.ok(oversized.lastError);
		assert.match(oversized.lastError ?? "", /exceeds/);
		assert.equal(oversized.getLeaf(), undefined);
		assert.equal(oversized.getModel(), undefined);

		// Build a valid compact state under the read limit whose pretty-printed
		// serialization crosses the write limit: the save is rejected without
		// touching the file or in-memory state.
		const bigProvider = "p".repeat(MAX_SELECTION_FIELD_LENGTH);
		const bigModel = "m".repeat(MAX_SELECTION_FIELD_LENGTH);
		let count = 500;
		let compact = "";
		const makePayload = (n: number): Record<string, unknown> => {
			const models: Record<string, { provider: string; model: string }> = {};
			for (let index = 0; index < n; index++) models[`k${index}`] = { provider: bigProvider, model: bigModel };
			return { version: 1, sessionId, updatedAt: 1, modelsByLeaf: models };
		};
		while (true) {
			compact = JSON.stringify(makePayload(count));
			const bytes = Buffer.byteLength(compact, "utf8");
			if (bytes > 250 * 1024) {
				assert.ok(bytes <= MAX_SESSION_CONTEXT_BYTES, `payload ${bytes} must fit read limit`);
				break;
			}
			count += 50;
		}
		writeFileSync(store.path, compact, { mode: 0o600 });
		const nearLimit = new SessionContextStore({ agentDir, sessionId });
		assert.equal(nearLimit.lastError, undefined);
		const before = nearLimit.snapshot();
		const beforeBytes = readFileSync(store.path, "utf8");
		assert.throws(() => nearLimit.saveLeaf("over-limit"), /exceeds/);
		assert.equal(nearLimit.lastError !== undefined, true);
		assert.equal(readFileSync(store.path, "utf8"), beforeBytes);
		assert.deepEqual(nearLimit.snapshot(), before);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("symlink ancestors, symlink state files and directories are rejected", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const outside = join(root, "outside");
		mkdirSync(outside);
		mkdirSync(agentDir);
		symlinkSync(outside, join(agentDir, "physgo"));
		assert.throws(() => sessionContextPath(agentDir, sessionId), /symbolic link/);
		assert.throws(() => new SessionContextStore({ agentDir, sessionId }), /symbolic link/);
		assert.deepEqual(readdirSync(outside), []);

		// Symlink at the state file path is refused and the target is untouched.
		const fixture2 = fixture();
		try {
			const realDir = join(fixture2.agentDir, "physgo", "session-context");
			mkdirSync(realDir, { recursive: true });
			const statePath = join(realDir, `${fixture2.sessionId}.json`);
			const victim = join(fixture2.root, "victim.json");
			writeFileSync(victim, "victim-data");
			symlinkSync(victim, statePath);
			assert.throws(() => sessionContextPath(fixture2.agentDir, fixture2.sessionId), /symbolic link/);
			assert.throws(
				() => new SessionContextStore({ agentDir: fixture2.agentDir, sessionId: fixture2.sessionId }),
				/symbolic link/,
			);
			assert.equal(readFileSync(victim, "utf8"), "victim-data");
			assert.equal(lstatSync(statePath).isSymbolicLink(), true);
		} finally {
			rmSync(fixture2.root, { recursive: true, force: true });
		}

		// A directory at the state path is refused.
		const fixture3 = fixture();
		try {
			const dirAtPath = join(fixture3.agentDir, "physgo", "session-context", `${fixture3.sessionId}.json`);
			mkdirSync(dirAtPath, { recursive: true });
			assert.throws(
				() => new SessionContextStore({ agentDir: fixture3.agentDir, sessionId: fixture3.sessionId }),
				/not a regular file|is not a directory/,
			);
		} finally {
			rmSync(fixture3.root, { recursive: true, force: true });
		}

		// A regular file where the managed `physgo` directory should be is refused.
		const fixture4 = fixture();
		try {
			mkdirSync(fixture4.agentDir, { recursive: true });
			writeFileSync(join(fixture4.agentDir, "physgo"), "not a directory");
			assert.throws(() => sessionContextPath(fixture4.agentDir, fixture4.sessionId), /not a directory/);
			assert.throws(
				() => new SessionContextStore({ agentDir: fixture4.agentDir, sessionId: fixture4.sessionId }),
				/not a directory/,
			);
		} finally {
			rmSync(fixture4.root, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("session file fingerprints detect disappearance, replacement, size/mtime changes and ignore symlinks", () => {
	const { root } = fixture();
	try {
		const sessionFile = join(root, "session.jsonl");
		writeFileSync(sessionFile, "line-1\n");
		const baseline = sessionFileFingerprint(sessionFile);
		assert.ok(baseline);
		const stat = statSync(sessionFile);
		assert.deepEqual(baseline, { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs });
		assert.deepEqual(takeSessionFingerprint(sessionFile), baseline);
		assert.equal(hasSessionChanged(sessionFile, baseline), false);
		assert.equal(hasSessionChanged(sessionFile, undefined), false);
		assert.equal(hasSessionChanged(sessionFile, null), false);
		// Missing baseline never claims a change, even when the file is absent.
		assert.equal(hasSessionChanged(join(root, "missing.jsonl"), undefined), false);

		// Same-size rewrite with changed mtime is detected.
		writeFileSync(sessionFile, "line-2\n");
		const mtimeAfter = new Date(Date.now() + 60_000);
		utimesSync(sessionFile, mtimeAfter, mtimeAfter);
		assert.equal(hasSessionChanged(sessionFile, baseline), true);
		const sizeChangedBaseline = sessionFileFingerprint(sessionFile);
		writeFileSync(sessionFile, "line-2-longer\n");
		assert.equal(hasSessionChanged(sessionFile, sizeChangedBaseline), true);

		// Replacement (new inode) with identical content and same mtime is detected.
		const replaced = sessionFileFingerprint(sessionFile);
		assert.ok(replaced);
		const temp = join(root, "replacement.tmp");
		writeFileSync(temp, readFileSync(sessionFile));
		utimesSync(temp, new Date(replaced.mtimeMs), new Date(replaced.mtimeMs));
		renameSync(temp, sessionFile);
		assert.equal(hasSessionChanged(sessionFile, replaced), true);

		// Deleted file is changed when a baseline exists.
		const beforeDelete = sessionFileFingerprint(sessionFile);
		assert.ok(beforeDelete);
		unlinkSync(sessionFile);
		assert.equal(sessionFileFingerprint(sessionFile), undefined);
		assert.equal(hasSessionChanged(sessionFile, beforeDelete), true);

		// Symlinks are not followed: fingerprint is undefined and counts as changed.
		const target = join(root, "real.jsonl");
		writeFileSync(target, "real-content\n");
		const targetBaseline = sessionFileFingerprint(target);
		assert.ok(targetBaseline);
		const link = join(root, "link.jsonl");
		symlinkSync(target, link);
		assert.equal(sessionFileFingerprint(link), undefined);
		assert.equal(hasSessionChanged(link, targetBaseline), true);
		assert.equal(hasSessionChanged(link, undefined), false);

		// Directories and missing paths have no fingerprint.
		assert.equal(sessionFileFingerprint(root), undefined);
		assert.equal(sessionFileFingerprint(join(root, "nope.jsonl")), undefined);

		assert.throws(() => sessionFileFingerprint(""), /sessionFile/);
		assert.throws(() => sessionFileFingerprint("a\0b"), /NUL/);
		assert.throws(() => hasSessionChanged(sessionFile, { dev: "x" } as unknown as never), /baseline/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("getLeafModel returns only explicit leaf entries while getModel keeps session fallback", () => {
	const { root, agentDir, sessionId } = fixture();
	try {
		const store = new SessionContextStore({ agentDir, sessionId });
		store.saveModel("leaf-latest", { provider: "second", model: "b", thinking: "high" });
		assert.equal(store.getLeafModel("leaf-older"), undefined);
		assert.deepEqual(store.getModel("leaf-older"), { provider: "second", model: "b", thinking: "high" });
		assert.deepEqual(store.getLeafModel("leaf-latest"), { provider: "second", model: "b", thinking: "high" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
