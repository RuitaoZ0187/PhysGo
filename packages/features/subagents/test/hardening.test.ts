// @ts-nocheck
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const catalogMod = await loadTs("src/catalog.ts");
const treeMod = await loadTs("src/tree-state.ts");
const configMod = await loadTs("src/config.ts");

const ROUTE = { provider: "offline", model: "m", thinking: "high" };

function validEvent(overrides = {}) {
	return {
		v: 2,
		eventId: "evt-1",
		event: "registered",
		treeId: "tree-h",
		ownerGeneration: 1,
		agent: {
			alias: "worker-1",
			machineId: "wm-1",
			role: "worker",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		route: ROUTE,
		context: {},
		sessionState: "registered",
		recordedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function makeCatalog(agentDir, treeId, extra = {}) {
	return new catalogMod.SubagentCatalog({
		agentDir,
		treeId,
		ownerGeneration: 1,
		...extra,
	});
}

test("catalog rejects symlinked protected ancestors and journal files before creating/writing outside", () => {
	const fx = makeFixture("hard-symlink-");
	try {
		const outside = path.join(fx.base, "outside");
		mkdirSync(outside);
		symlinkSync(outside, path.join(fx.agent, "physgo"));
		assert.throws(
			() => makeCatalog(fx.agent, "tree-1"),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		assert.equal(existsSync(path.join(outside, "subagents", "pending")), false);
	} finally {
		cleanupFixture(fx);
	}
	const fx2 = makeFixture("hard-journal-symlink-");
	try {
		const outside2 = path.join(fx2.base, "outside2");
		mkdirSync(outside2);
		const pending = path.join(fx2.agent, "physgo", "subagents", "pending", "tree-2");
		mkdirSync(pending, { recursive: true });
		const victim = path.join(outside2, "victim.txt");
		writeFileSync(victim, "ORIGINAL");
		symlinkSync(victim, path.join(pending, "journal.jsonl"));
		assert.throws(
			() => makeCatalog(fx2.agent, "tree-2"),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");

		const cat = makeCatalog(fx2.agent, "tree-3");
		const victim3 = path.join(outside2, "victim3.txt");
		writeFileSync(victim3, "UNCHANGED");
		symlinkSync(victim3, cat.journalPath);
		assert.throws(
			() =>
				cat.registerAgent({
					alias: "worker-1",
					machineId: "wm-3",
					role: "worker",
					route: ROUTE,
				}),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		assert.equal(readFileSync(victim3, "utf8"), "UNCHANGED");
	} finally {
		cleanupFixture(fx2);
	}
});

test("ensureSecureDir/acquireLock reject symlink ancestors and tighten existing protected dirs to 0700", () => {
	const fx = makeFixture("hard-dir-");
	try {
		const outside = path.join(fx.base, "outside-dir");
		mkdirSync(outside);
		symlinkSync(outside, path.join(fx.base, "linkbase"));
		assert.throws(
			() => treeMod.ensureSecureDir(path.join(fx.base, "linkbase", "newchild")),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		assert.equal(existsSync(path.join(outside, "newchild")), false);

		const root = path.join(fx.agent, "physgo", "subagents", "trees");
		mkdirSync(path.join(root, "tree-1"), { recursive: true });
		for (const dir of [path.join(fx.agent, "physgo"), path.join(fx.agent, "physgo", "subagents"), root]) {
			chmodSync(dir, 0o755);
		}
		treeMod.openTreeState({ agentDir: fx.agent, treeId: "tree-1", ownerGeneration: 1 });
		for (const dir of [
			path.join(fx.agent, "physgo"),
			path.join(fx.agent, "physgo", "subagents"),
			root,
			path.join(root, "tree-1"),
		]) {
			assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
		}

		mkdirSync(path.join(fx.agent, "physgo", "subagents", "pending", "tree-lock"), { recursive: true });
		const lockPath = path.join(fx.agent, "physgo", "subagents", "pending", "tree-lock", "journal.lock");
		symlinkSync(outside, lockPath);
		assert.throws(
			() => treeMod.acquireLock(lockPath, { rootDir: fx.agent }),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		assert.equal(existsSync(path.join(outside, "owner.json")), false);
	} finally {
		cleanupFixture(fx);
	}
});

test("ensureSecureDir/acquireLock reject existing regular files without changing permissions", () => {
	const fx = makeFixture("hard-dir-file-");
	try {
		const regular = path.join(fx.agent, "regular-file");
		writeFileSync(regular, "data");
		chmodSync(regular, 0o644);
		const before = statSync(regular).mode & 0o777;
		assert.throws(
			() => treeMod.ensureSecureDir(regular),
			(error) => error.code === "dir-failed",
		);
		assert.equal(statSync(regular).mode & 0o777, before);
		assert.throws(
			() => treeMod.acquireLock(path.join(regular, "child.lock")),
			(error) => error.code === "dir-failed",
		);
		assert.equal(statSync(regular).mode & 0o777, before);
		assert.throws(
			() => treeMod.ensureSecureDir(path.join(regular, "nested"), fx.agent),
			(error) => error.code === "dir-failed" || error.code === "invalid-path",
		);
		assert.equal(statSync(regular).mode & 0o777, before);
	} finally {
		cleanupFixture(fx);
	}
});

test("TreeState rejects symlinked state file reads and catalog constructor rejects symlinked lock", () => {
	const fx = makeFixture("hard-read-symlink-");
	try {
		const ts = treeMod.openTreeState({ agentDir: fx.agent, treeId: "tree-read", ownerGeneration: 1 });
		const outside = path.join(fx.base, "outside-read.json");
		writeFileSync(
			outside,
			JSON.stringify({ schemaVersion: 1, treeId: "tree-read", counters: {}, ownerGeneration: 1 }),
		);
		unlinkSync(ts.statePath);
		symlinkSync(outside, ts.statePath);
		assert.throws(
			() => ts.getState(),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
		const victim = readFileSync(outside, "utf8");
		assert.match(victim, /tree-read/);

		const cat = makeCatalog(fx.agent, "tree-cat-lock");
		symlinkSync(outside, cat.lockPath);
		assert.throws(
			() =>
				cat.registerAgent({
					alias: "worker-1",
					machineId: "wm-lock",
					role: "worker",
					route: ROUTE,
				}),
			(error) => error.code === "invalid-symlink" || error.code === "path-escape",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("catalog rejects reserved runId prototype keys and never pollutes Object.prototype", () => {
	const fx = makeFixture("hard-proto-");
	try {
		const cat = makeCatalog(fx.agent, "tree-proto");
		cat.registerAgent({ alias: "worker-1", machineId: "wm-1", role: "worker", route: ROUTE });
		for (const runId of ["__proto__", "constructor", "prototype"]) {
			assert.throws(
				() => cat.recordStarted({ alias: "worker-1", runId }),
				(error) => error.code === "invalid-event",
			);
			assert.equal({}.status, undefined);
		}
		assert.equal(catalogMod.validateCatalogEvent(validEvent({ event: "started", runId: "__proto__" })).ok, false);
		const agent = cat.getAgent("worker-1");
		assert.equal(agent.runs.status, undefined);
		assert.equal(Object.hasOwn(agent.runs, "__proto__"), false);
	} finally {
		cleanupFixture(fx);
	}
});

test("config rejects prototype-sensitive model keys and normalizes allowed/defaultModel consistently", () => {
	const fx = makeFixture("hard-config-");
	try {
		const base = configMod.defaultConfig();
		const withDefault = (defaultModel, allowed) => ({
			...base,
			roles: {
				...base.roles,
				codex: { ...base.roles.codex, defaultModel, allowed },
			},
		});
		const bad1 = configMod.validateConfigObject(withDefault("toString", { "gpt-6.3-astra": ["high"] }));
		assert.match(bad1.error ?? "", /must be in roles\.codex\.allowed/);
		const protoRaw = JSON.parse(JSON.stringify(base));
		protoRaw.roles.codex.defaultModel = "__proto__";
		protoRaw.roles.codex.allowed = JSON.parse('{"__proto__":["high"]}');
		const bad2 = configMod.validateConfigObject(protoRaw);
		assert.match(bad2.error ?? "", /reserved|unknown|must be in/);
		const normalized = configMod.validateConfigObject(withDefault(" m", { " m": ["high"] }));
		assert.equal(normalized.error, undefined);
		assert.equal(normalized.config.roles.codex.defaultModel, "m");
		assert.deepEqual(normalized.config.roles.codex.allowed, { m: ["high"] });
		const saved = configMod.saveConfig(fx.agent, normalized.config);
		assert.equal(saved.ok, true, saved.error);
		const loaded = configMod.loadConfig(fx.agent);
		assert.equal(loaded.error, undefined, loaded.error);
		assert.deepEqual(loaded.config, normalized.config);
		const dup = configMod.validateConfigObject(withDefault("m", { m: ["high"], " m ": ["high"] }));
		assert.match(dup.error ?? "", /duplicate/);
	} finally {
		cleanupFixture(fx);
	}
});

test("catalog closed nested payload keys and notification state/type consistency", () => {
	const badCases = [
		validEvent({ route: { ...ROUTE, extra: 1 } }),
		validEvent({ context: { extra: 1 } }),
		validEvent({ event: "started", runId: "r1", route: { ...ROUTE, extra: 1 } }),
		validEvent({ event: "inbox-queued", inbox: { messageId: "m1", text: "x", extra: 1 } }),
		validEvent({ event: "settled", runId: "r1", outcome: { verdict: "ok", extra: 1 } }),
		validEvent({
			event: "notification-pending",
			notification: { deliveryId: "d1", state: "delivered" },
		}),
		validEvent({
			event: "notification-delivered",
			notification: { deliveryId: "d1", state: "pending" },
		}),
		validEvent({
			event: "notification-pending",
			notification: { deliveryId: "d1", extra: true },
		}),
	];
	for (const event of badCases) {
		const result = catalogMod.validateCatalogEvent(event);
		assert.equal(result.ok, false, JSON.stringify(event));
	}
	for (const event of [
		validEvent(),
		validEvent({ context: { mode: "brief", dispatchPayloadTokens: 120, sessionId: "s" } }),
		validEvent({
			context: { mode: "fork", contextSent: true, contextConsumedAt: 12345, sessionId: "s" },
		}),
		validEvent({ event: "notification-pending", notification: { deliveryId: "d1", state: "pending" } }),
		validEvent({ event: "notification-delivered", notification: { deliveryId: "d1", state: "delivered" } }),
		validEvent({ event: "settled", runId: "r1", outcome: { verdict: "pass", runUsageDelta: { input: 1 } } }),
	]) {
		assert.equal(catalogMod.validateCatalogEvent(event).ok, true, JSON.stringify(event));
	}
	const fx = makeFixture("hard-context-consumed-");
	try {
		const cat = makeCatalog(fx.agent, "tree-ctx");
		cat.registerAgent({
			alias: "discuss-1",
			machineId: "dm-1",
			role: "discuss",
			route: ROUTE,
			context: { mode: "fork", contextConsumedAt: 123 },
		});
		const started = cat.recordStarted({
			alias: "discuss-1",
			runId: "r-discuss",
			context: { mode: "fork", contextSent: true, contextConsumedAt: 12345, sessionId: "s" },
		});
		assert.equal(started.ok, true);
	} finally {
		cleanupFixture(fx);
	}
});
