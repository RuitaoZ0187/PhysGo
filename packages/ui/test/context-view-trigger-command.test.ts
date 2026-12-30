// Synthetic tests for the migrated context-view settings/compaction/command/trigger modules.
// Uses isolated temp dirs and in-memory fakes only; never touches real home, sessions, or network.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { type ExtensionAPI, type ExtensionCommandContext, SettingsManager } from "@earendil-works/pi-coding-agent";

import {
	CONTEXT_COMMAND_DESCRIPTION,
	getContextArgumentCompletions,
	parseContextCommand,
	reportCommandMessage,
	reportCompactionInProgress,
	reportConfigDefaults,
	reportUnsupportedPi,
	reportViewUnavailable,
	resolveRequestSnapshot,
} from "../src/context-view/command.ts";
import { CompactionState, registerCompactionTracking } from "../src/context-view/compaction.ts";
import type { RequestSnapshot } from "../src/context-view/index.ts";
import { probeFailure } from "../src/context-view/probe/failure.ts";
import type { ProbeAttempt, SilentProbe } from "../src/context-view/probe/silent-probe.ts";
import { readProbeToken } from "../src/context-view/probe/token.ts";
import { type ProbeFailureCause, type ProbeOutcome, ProbeTrigger } from "../src/context-view/probe/trigger.ts";
import {
	readAutoCompactReserveTokens,
	readGlobalCacheWarmingMode,
	readLiveSettings,
	resolveAutoCompactReserveTokens,
} from "../src/context-view/settings.ts";
import type { SnapshotReader } from "../src/context-view/snapshot.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);

type InMemorySettings = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

function tempDir(prefix: string): string {
	mkdirSync(TEST_ROOT, { recursive: true });
	return mkdtempSync(path.join(TEST_ROOT, prefix));
}

function writeJson(filePath: string, value: unknown): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, JSON.stringify(value, undefined, 2), "utf8");
}

function createSettingsDir(prefix: string, settings: unknown): string {
	const dir = tempDir(prefix);
	writeJson(path.join(dir, "settings.json"), settings);
	return dir;
}

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// settings.ts
// ---------------------------------------------------------------------------

test("settings: readLiveSettings wraps live pi.getSettings", () => {
	const live = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: 1234 },
		cacheWarming: "streaming",
	}).getSettings();
	let calls = 0;
	const pi = {
		getSettings() {
			calls += 1;
			return live;
		},
	} as unknown as ExtensionAPI;

	const wrapped = readLiveSettings(pi);
	assert.equal(calls, 1);
	assert.equal(wrapped.getCompactionEnabled(), true);
	assert.equal(wrapped.getCompactionReserveTokens(), 1234);
	assert.equal(wrapped.getCacheWarmingMode(), "streaming");
});

test("settings: resolveAutoCompactReserveTokens handles enabled, model overrides, disabled, invalid, and throws", () => {
	const settings = SettingsManager.inMemory({
		compaction: {
			enabled: true,
			reserveTokens: 1234,
			modelOverrides: { "anthropic/model-a": { reserveTokens: 999 } },
		},
	});
	assert.equal(resolveAutoCompactReserveTokens(settings), 1234);
	assert.equal(resolveAutoCompactReserveTokens(settings, { provider: "anthropic", id: "model-a" }), 999);
	assert.equal(resolveAutoCompactReserveTokens(settings, { provider: "anthropic", id: "other" }), 1234);

	const disabled = SettingsManager.inMemory({
		compaction: { enabled: false, reserveTokens: 1234 },
	});
	assert.equal(resolveAutoCompactReserveTokens(disabled), undefined);

	const invalid = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: -5 },
	});
	assert.equal(resolveAutoCompactReserveTokens(invalid), undefined);

	const throwingEnabled = {
		getCompactionEnabled() {
			throw new Error("enabled check failed");
		},
	} as unknown as SettingsManager;
	assert.equal(resolveAutoCompactReserveTokens(throwingEnabled), undefined);

	const throwingReserve = {
		getCompactionEnabled: () => true,
		getCompactionReserveTokens() {
			throw new Error("reserve check failed");
		},
	} as unknown as SettingsManager;
	assert.equal(resolveAutoCompactReserveTokens(throwingReserve), undefined);
});

test("settings: readAutoCompactReserveTokens returns undefined when reading live settings throws", () => {
	const throwingPi = {
		getSettings() {
			throw new Error("settings unavailable");
		},
	} as unknown as ExtensionAPI;
	assert.equal(readAutoCompactReserveTokens(throwingPi), undefined);

	const disabledPi = {
		getSettings: () => SettingsManager.inMemory({ compaction: { enabled: false } }).getSettings(),
	} as unknown as ExtensionAPI;
	assert.equal(readAutoCompactReserveTokens(disabledPi), undefined);

	const enabledPi = {
		getSettings: () =>
			SettingsManager.inMemory({
				compaction: { enabled: true, reserveTokens: 4321 },
			}).getSettings(),
	} as unknown as ExtensionAPI;
	assert.equal(readAutoCompactReserveTokens(enabledPi), 4321);
});

test("settings: readGlobalCacheWarmingMode reads global-only mode from explicit agentDir", () => {
	const cwd = tempDir("settings-cwd");
	const agentIdle = createSettingsDir("settings-agent-idle", { cacheWarming: "idle" });
	// Invalid project file proves projectTrusted:false skips project loading entirely.
	mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	writeFileSync(path.join(cwd, ".pi", "settings.json"), "{ broken", "utf8");
	assert.equal(readGlobalCacheWarmingMode(cwd, agentIdle), "idle");

	// A valid project override must not mask the global mode.
	writeJson(path.join(cwd, ".pi", "settings.json"), { cacheWarming: "off" });
	assert.equal(readGlobalCacheWarmingMode(cwd, agentIdle), "idle");

	const agentStreaming = createSettingsDir("settings-agent-streaming", { cacheWarming: "streaming" });
	writeJson(path.join(cwd, ".pi", "settings.json"), { cacheWarming: "idle" });
	assert.equal(readGlobalCacheWarmingMode(cwd, agentStreaming), "streaming");

	const agentOff = createSettingsDir("settings-agent-off", { cacheWarming: "off" });
	writeJson(path.join(cwd, ".pi", "settings.json"), { cacheWarming: "idle" });
	assert.equal(readGlobalCacheWarmingMode(cwd, agentOff), "off");
});

test("settings: readGlobalCacheWarmingMode rejects missing or invalid agentDir and unreadable settings", () => {
	const cwd = tempDir("settings-bad-cwd");
	assert.throws(() => readGlobalCacheWarmingMode(cwd, ""), /explicit agentDir/);
	assert.throws(() => readGlobalCacheWarmingMode(cwd, "   "), /explicit agentDir/);
	assert.throws(() => readGlobalCacheWarmingMode(cwd, undefined as unknown as string), /explicit agentDir/);

	const brokenAgent = tempDir("settings-broken-agent");
	writeFileSync(path.join(brokenAgent, "settings.json"), "{ broken", "utf8");
	assert.throws(() => readGlobalCacheWarmingMode(cwd, brokenAgent), /could not be read/);
});

// ---------------------------------------------------------------------------
// compaction.ts
// ---------------------------------------------------------------------------

test("compaction: CompactionState tracks signals, aborts, finish, and replacement", () => {
	const state = new CompactionState();
	assert.equal(state.isActive, false);

	const first = new AbortController();
	state.begin(first.signal);
	assert.equal(state.isActive, true);
	state.finish();
	assert.equal(state.isActive, false);

	const second = new AbortController();
	state.begin(second.signal);
	assert.equal(state.isActive, true);
	second.abort();
	assert.equal(state.isActive, false);

	const alreadyAborted = new AbortController();
	alreadyAborted.abort();
	state.begin(alreadyAborted.signal);
	assert.equal(state.isActive, false);

	const oldSignal = new AbortController();
	const newSignal = new AbortController();
	state.begin(oldSignal.signal);
	state.begin(newSignal.signal);
	assert.equal(state.isActive, true);
	oldSignal.abort();
	assert.equal(state.isActive, true);
	newSignal.abort();
	assert.equal(state.isActive, false);

	const nonAborted = new AbortController();
	state.begin(nonAborted.signal);
	assert.equal(state.isActive, true);
	state.finish();
	assert.equal(state.isActive, false);
});

test("compaction: registerCompactionTracking follows session lifecycle events", () => {
	type FakeHandler = (event: any) => any;
	const handlers = new Map<string, FakeHandler[]>();
	const pi = {
		on(event: string, handler: FakeHandler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	} as unknown as ExtensionAPI;
	const state = new CompactionState();
	registerCompactionTracking(pi, state);

	assert.deepEqual([...handlers.keys()].sort(), [
		"session_before_compact",
		"session_compact",
		"session_compact_failed",
		"session_shutdown",
		"session_start",
	]);
	const fire = (event: string, payload: unknown = {}) => {
		const list = handlers.get(event);
		assert.ok(list && list.length > 0, `missing handler for ${event}`);
		for (const handler of list) handler(payload);
	};

	const signal1 = new AbortController();
	fire("session_before_compact", { signal: signal1.signal });
	assert.equal(state.isActive, true);
	fire("session_compact");
	assert.equal(state.isActive, false);

	const signal2 = new AbortController();
	fire("session_before_compact", { signal: signal2.signal });
	assert.equal(state.isActive, true);
	fire("session_compact_failed");
	assert.equal(state.isActive, false);

	const signal3 = new AbortController();
	fire("session_before_compact", { signal: signal3.signal });
	assert.equal(state.isActive, true);
	fire("session_shutdown");
	assert.equal(state.isActive, false);

	const signal4 = new AbortController();
	fire("session_before_compact", { signal: signal4.signal });
	assert.equal(state.isActive, true);
	fire("session_start");
	assert.equal(state.isActive, false);
});

// ---------------------------------------------------------------------------
// command.ts
// ---------------------------------------------------------------------------

interface CommandContextOptions {
	readonly hasUI?: boolean;
	readonly events?: string[];
	readonly onWaitForIdle?: () => void;
}

function createCommandContext(options: CommandContextOptions = {}) {
	const notifications: { message: string; type: string | undefined }[] = [];
	const state = { waitForIdleCalls: 0 };
	const context = {
		hasUI: options.hasUI ?? true,
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
		},
		async waitForIdle() {
			state.waitForIdleCalls += 1;
			options.events?.push("waitForIdle");
			options.onWaitForIdle?.();
		},
	} as unknown as ExtensionCommandContext;
	return { context, notifications, state };
}

test("command: parseContextCommand grammar, casing, and invalid usage", () => {
	assert.equal(CONTEXT_COMMAND_DESCRIPTION, "[usage|injections|config] - Inspect context usage, injections");
	assert.deepEqual(parseContextCommand(""), { type: "view", view: "usage" });
	assert.deepEqual(parseContextCommand("   \t "), { type: "view", view: "usage" });
	assert.deepEqual(parseContextCommand("usage"), { type: "view", view: "usage" });
	assert.deepEqual(parseContextCommand("  USAGE  "), { type: "view", view: "usage" });
	assert.deepEqual(parseContextCommand("InJeCtIoNs"), { type: "view", view: "injections" });
	assert.deepEqual(parseContextCommand(" config "), { type: "config" });

	const invalid = { type: "invalid", message: "Usage: /context [usage|injections|config]" };
	for (const input of ["foo", "usage extra", "usage\tinjections", "config now", "injections usage", "usage,config"]) {
		assert.deepEqual(parseContextCommand(input), invalid, `input: ${JSON.stringify(input)}`);
	}
});

test("command: getContextArgumentCompletions filters and copies options", () => {
	const all = getContextArgumentCompletions("");
	assert.ok(all);
	assert.equal(all.length, 3);
	assert.deepEqual(
		all.map((item) => item.value),
		["usage", "injections", "config"],
	);
	assert.deepEqual(all[0], {
		value: "usage",
		label: "usage",
		description: "Show estimated context usage",
	});

	const injections = getContextArgumentCompletions("  INJ");
	assert.ok(injections);
	assert.deepEqual(
		injections.map((item) => item.value),
		["injections"],
	);

	const config = getContextArgumentCompletions("c");
	assert.ok(config);
	assert.deepEqual(
		config.map((item) => item.value),
		["config"],
	);

	assert.equal(getContextArgumentCompletions("zzz"), null);
	assert.equal(getContextArgumentCompletions("usage "), null);
});

function makeSnapshot(
	id: number,
	options: { origin?: RequestSnapshot["origin"]; guard?: RequestSnapshot["guard"] } = {},
): RequestSnapshot {
	return {
		id,
		origin: options.origin ?? "real-turn",
		leafId: null,
		changes: { conversation: [], system: [] },
		guard: options.guard ?? {
			status: "complete",
			dispatch: { provider: "anthropic", api: "anthropic-messages", model: "test-model" },
			findings: [],
		},
	};
}

function createSnapshotReaderFixture(initial?: RequestSnapshot) {
	let latest = initial;
	const events: string[] = [];
	const reader: SnapshotReader = {
		latest() {
			events.push("latest");
			return latest;
		},
		subscribe() {
			return () => {};
		},
	};
	return {
		reader,
		events,
		setLatest(snapshot: RequestSnapshot | undefined) {
			latest = snapshot;
		},
	};
}

test("command: resolveRequestSnapshot branches and waitForIdle ordering", async () => {
	// Existing snapshot: no idle wait and no probe.
	{
		const snapshot = makeSnapshot(1);
		const fixture = createSnapshotReaderFixture(snapshot);
		const ctx = createCommandContext({ events: fixture.events });
		let triggerCalls = 0;
		const trigger = {
			async request() {
				triggerCalls += 1;
			},
		} as unknown as ProbeTrigger;
		const result = await resolveRequestSnapshot(fixture.reader, trigger, ctx.context, true);
		assert.deepEqual(result, { type: "snapshot", snapshot });
		assert.deepEqual(fixture.events, ["latest"]);
		assert.equal(ctx.state.waitForIdleCalls, 0);
		assert.equal(triggerCalls, 0);
	}

	// No initial snapshot, but a real turn publishes one while waiting for idle.
	{
		const snapshot = makeSnapshot(2);
		const fixture = createSnapshotReaderFixture();
		const ctx = createCommandContext({
			events: fixture.events,
			onWaitForIdle: () => fixture.setLatest(snapshot),
		});
		let triggerCalls = 0;
		const trigger = {
			async request() {
				triggerCalls += 1;
			},
		} as unknown as ProbeTrigger;
		const result = await resolveRequestSnapshot(fixture.reader, trigger, ctx.context, true);
		assert.deepEqual(result, { type: "snapshot", snapshot });
		assert.deepEqual(fixture.events, ["latest", "waitForIdle", "latest"]);
		assert.equal(ctx.state.waitForIdleCalls, 1);
		assert.equal(triggerCalls, 0);
	}

	// autoProbing=false with an empty store resolves unprobed without triggering.
	{
		const fixture = createSnapshotReaderFixture();
		const ctx = createCommandContext({ events: fixture.events });
		let triggerCalls = 0;
		const trigger = {
			async request() {
				triggerCalls += 1;
			},
		} as unknown as ProbeTrigger;
		const result = await resolveRequestSnapshot(fixture.reader, trigger, ctx.context, false);
		assert.deepEqual(result, { type: "unprobed" });
		assert.deepEqual(fixture.events, ["latest", "waitForIdle", "latest"]);
		assert.equal(triggerCalls, 0);
	}

	// autoProbing=true: trigger publishes the probe snapshot and the store is read.
	{
		const probedSnapshot = makeSnapshot(3, { origin: "synthetic-probe" });
		const fixture = createSnapshotReaderFixture();
		const ctx = createCommandContext({ events: fixture.events });
		let triggerCalls = 0;
		let receivedContext: ExtensionCommandContext | undefined;
		const trigger = {
			async request(context: ExtensionCommandContext) {
				triggerCalls += 1;
				receivedContext = context;
				fixture.events.push("trigger.request");
				fixture.setLatest(probedSnapshot);
			},
		} as unknown as ProbeTrigger;
		const result = await resolveRequestSnapshot(fixture.reader, trigger, ctx.context, true);
		assert.deepEqual(result, { type: "snapshot", snapshot: probedSnapshot });
		assert.deepEqual(fixture.events, ["latest", "waitForIdle", "latest", "trigger.request", "latest"]);
		assert.equal(triggerCalls, 1);
		assert.equal(receivedContext, ctx.context);
	}

	// autoProbing=true but the trigger left the store empty resolves missing.
	{
		const fixture = createSnapshotReaderFixture();
		const ctx = createCommandContext({ events: fixture.events });
		const trigger = {
			async request() {
				fixture.events.push("trigger.request");
			},
		} as unknown as ProbeTrigger;
		const result = await resolveRequestSnapshot(fixture.reader, trigger, ctx.context, true);
		assert.deepEqual(result, { type: "missing" });
		assert.deepEqual(fixture.events, ["latest", "waitForIdle", "latest", "trigger.request", "latest"]);
	}
});

test("command: reportCommandMessage truncates, sanitizes, and routes UI vs stderr", () => {
	const originalWrite = process.stderr.write;
	const stderrChunks: string[] = [];
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as typeof process.stderr.write;

	try {
		const ui = createCommandContext({ hasUI: true });
		const raw = "\u001b[31mred\u001b[0m\tline\r\nnext\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007";
		reportCommandMessage(ui.context, raw, "warning");
		assert.deepEqual(ui.notifications, [{ message: "red    line\nnextlink", type: "warning" }]);
		assert.deepEqual(stderrChunks, []);

		const long = "x".repeat(600);
		reportCommandMessage(ui.context, long, "info");
		const truncated = ui.notifications.at(-1);
		assert.ok(truncated);
		assert.equal(truncated.type, "info");
		assert.equal(truncated.message.length, 500);
		assert.equal(truncated.message, `${"x".repeat(499)}…`);
		assert.deepEqual(stderrChunks, []);

		const headless = createCommandContext({ hasUI: false });
		reportCommandMessage(headless.context, "\u001b[31mheadless\u001b[0m", "error");
		assert.deepEqual(headless.notifications, []);
		assert.deepEqual(stderrChunks, ["headless\n"]);
	} finally {
		process.stderr.write = originalWrite;
	}
});

test("command: report helpers cover all branches", () => {
	const ui = createCommandContext({ hasUI: true });
	reportViewUnavailable(ui.context, "usage");
	reportViewUnavailable(ui.context, "injections");
	reportCompactionInProgress(ui.context, "usage");
	reportCompactionInProgress(ui.context, "injections");
	reportUnsupportedPi(ui.context, "1.2.9");
	reportConfigDefaults(ui.context, { type: "created", filePath: "cfg.json" });
	reportConfigDefaults(ui.context, { type: "completed", filePath: "cfg.json" });
	reportConfigDefaults(ui.context, { type: "unchanged", filePath: "cfg.json" });
	reportConfigDefaults(ui.context, { type: "failed", filePath: "cfg.json", reason: "disk full" });

	assert.deepEqual(ui.notifications, [
		{ message: "/context usage needs a UI that can show custom views.", type: "warning" },
		{ message: "/context injections needs a UI that can show custom views.", type: "warning" },
		{ message: "/context usage is unavailable while compaction is in progress.", type: "warning" },
		{ message: "/context injections is unavailable while compaction is in progress.", type: "warning" },
		{ message: "/context requires Pi 1.3.0 or newer. This is Pi 1.2.9. Nothing was captured.", type: "error" },
		{ message: "Created default configuration: cfg.json", type: "info" },
		{ message: "Configuration already exists. Added missing defaults: cfg.json", type: "info" },
		{ message: "Configuration already has every setting. Left unchanged: cfg.json", type: "info" },
		{ message: "Cannot write default configuration to cfg.json: disk full", type: "error" },
	]);
});

// ---------------------------------------------------------------------------
// probe/trigger.ts
// ---------------------------------------------------------------------------

function defaultProbeSettings(): InMemorySettings {
	return {
		cacheWarming: "off",
		compaction: { enabled: true, reserveTokens: 100 },
	};
}

function validModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		provider: "anthropic",
		api: "anthropic-messages",
		id: "test-model",
		...overrides,
	};
}

function validUsage(): { tokens: number; contextWindow: number; percent: number } {
	return { tokens: 100, contextWindow: 1000, percent: 10 };
}

function createDeferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs = 500): Promise<T> {
	return await new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`promise did not settle within ${timeoutMs}ms`)), timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

interface TriggerContextOptions {
	readonly cwd: string;
	readonly log?: string[];
	readonly waitForIdle?: () => void | Promise<void>;
	readonly hasPendingMessages?: boolean;
	readonly model?: Record<string, unknown>;
	readonly hasConfiguredAuth?: boolean;
	readonly onAuthCheck?: (model: unknown) => void;
	readonly contextUsage?: { tokens: number | null; contextWindow: number; percent?: number | null };
	readonly branch?: readonly Record<string, unknown>[];
}

function createTriggerContext(options: TriggerContextOptions) {
	const workingVisibility: boolean[] = [];
	const state = { waitForIdleCalls: 0 };
	const context = {
		cwd: options.cwd,
		hasUI: false,
		async waitForIdle() {
			state.waitForIdleCalls += 1;
			options.log?.push("waitForIdle");
			await options.waitForIdle?.();
		},
		hasPendingMessages: () => options.hasPendingMessages ?? false,
		model: options.model,
		modelRegistry: {
			hasConfiguredAuth(model: unknown) {
				options.onAuthCheck?.(model);
				return options.hasConfiguredAuth ?? true;
			},
		},
		getContextUsage: () => options.contextUsage,
		sessionManager: {
			getBranch: () => options.branch ?? [],
		},
		ui: {
			setWorkingVisible(visible: boolean) {
				workingVisibility.push(visible);
				options.log?.push(`working:${visible ? "visible" : "hidden"}`);
			},
		},
	};
	return {
		context: context as unknown as ExtensionCommandContext,
		workingVisibility,
		state,
	};
}

interface FakePiOptions {
	readonly settings?: InMemorySettings;
	readonly getSettings?: () => unknown;
	readonly sendErrorMessage?: unknown;
	readonly log?: string[];
}

function createFakePi(options: FakePiOptions = {}) {
	let getSettings: () => unknown;
	if (options.getSettings !== undefined) {
		getSettings = options.getSettings;
	} else {
		const manager = SettingsManager.inMemory(options.settings ?? defaultProbeSettings());
		getSettings = () => manager.getSettings();
	}
	const sendCalls: { content: string; token: string | undefined }[] = [];
	const pi = {
		getSettings,
		sendUserMessage(content: string) {
			sendCalls.push({ content, token: readProbeToken() });
			options.log?.push("sendUserMessage");
			if (options.sendErrorMessage !== undefined) throw options.sendErrorMessage;
		},
	};
	return { pi: pi as unknown as ExtensionAPI, sendCalls };
}

interface FakeProbeOptions {
	readonly token?: string;
	readonly started?: boolean;
	readonly completion?: Promise<ProbeOutcome>;
}

interface FakeProbeState {
	startCalls: number;
	readonly failCalls: { cause: ProbeFailureCause; detail?: string }[];
	readonly attempts: ProbeAttempt[];
}

function createFakeProbe(options: FakeProbeOptions = {}) {
	const deferred = createDeferred<ProbeOutcome>();
	const completion = options.completion ?? deferred.promise;
	const state: FakeProbeState = { startCalls: 0, failCalls: [], attempts: [] };
	const probe = {
		start() {
			state.startCalls += 1;
			const attempt: ProbeAttempt = {
				started: options.started ?? true,
				token: options.token ?? "synthetic-probe-token",
				completion,
			};
			state.attempts.push(attempt);
			return attempt;
		},
		fail(cause: ProbeFailureCause, detail?: string) {
			state.failCalls.push({ cause, detail });
			if (options.completion === undefined) deferred.resolve(probeFailure(cause, detail));
		},
	};
	return { probe: probe as unknown as SilentProbe, state, resolve: deferred.resolve };
}

function createFakeSnapshots() {
	let latest: RequestSnapshot | undefined;
	const listeners = new Set<(snapshot: RequestSnapshot) => void>();
	const reader: SnapshotReader = {
		latest: () => latest,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		reader,
		publish(snapshot: RequestSnapshot) {
			latest = snapshot;
			for (const listener of [...listeners]) listener(snapshot);
		},
		listenerCount: () => listeners.size,
	};
}

function fakeCompaction(active: boolean): CompactionState {
	return { isActive: active } as unknown as CompactionState;
}

interface TriggerFixtureOptions {
	readonly cwd: string;
	readonly agentDir: string;
	readonly settings?: InMemorySettings;
	readonly getSettings?: () => unknown;
	readonly context?: Omit<TriggerContextOptions, "cwd" | "log">;
	readonly compactionActive?: boolean;
	readonly snapshotGraceMs?: number;
	readonly probeOptions?: FakeProbeOptions;
	readonly sendErrorMessage?: unknown;
	readonly log?: string[];
}

function createTriggerFixture(options: TriggerFixtureOptions) {
	const piFixture = createFakePi({
		settings: options.settings,
		getSettings: options.getSettings,
		sendErrorMessage: options.sendErrorMessage,
		log: options.log,
	});
	const contextFixture = createTriggerContext({
		cwd: options.cwd,
		log: options.log,
		...(options.context ?? {}),
	});
	const probeFixture = createFakeProbe(options.probeOptions);
	const snapshots = createFakeSnapshots();
	const trigger = new ProbeTrigger({
		pi: piFixture.pi,
		probe: probeFixture.probe,
		snapshots: snapshots.reader,
		compaction: fakeCompaction(options.compactionActive ?? false),
		agentDir: options.agentDir,
		snapshotGraceMs: options.snapshotGraceMs,
	});
	return {
		context: contextFixture.context,
		workingVisibility: contextFixture.workingVisibility,
		waitForIdleState: contextFixture.state,
		sendCalls: piFixture.sendCalls,
		probeState: probeFixture.state,
		resolveProbe: probeFixture.resolve,
		snapshots,
		trigger,
	};
}

test("ProbeTrigger: refuses compaction, pending messages, missing model, virtual model, and missing auth", async () => {
	const cwd = tempDir("trigger-pre-cwd");
	const agentDir = createSettingsDir("trigger-pre-agent", { cacheWarming: "off" });

	// Compaction active.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			compactionActive: true,
			context: { model: validModel() },
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("compaction"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Pending messages.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			context: { model: validModel(), hasPendingMessages: true },
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("pending-messages"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Missing model; auth must not be consulted.
	{
		let authChecks = 0;
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			context: {
				onAuthCheck: () => {
					authChecks += 1;
				},
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("missing-model"));
		assert.equal(authChecks, 0);
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Virtual model; auth must not be consulted.
	{
		let authChecks = 0;
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			context: {
				model: validModel({ api: "pi-virtual" }),
				onAuthCheck: () => {
					authChecks += 1;
				},
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("virtual-model"));
		assert.equal(authChecks, 0);
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Missing auth includes the provider in the failure detail.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			context: {
				model: validModel({ provider: "openai" }),
				hasConfiguredAuth: false,
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("missing-auth", "openai"));
		assert.equal(fixture.probeState.startCalls, 0);
	}
});

test("ProbeTrigger: refuses idle warming from live and global settings", async () => {
	const cwd = tempDir("trigger-warm-cwd");
	const recentBranch = [
		{
			type: "message",
			message: { role: "assistant", timestamp: Date.now() - 1_000 },
		},
	];

	// Live settings report idle.
	{
		const agentDir = createSettingsDir("trigger-warm-live-agent", { cacheWarming: "off" });
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			settings: {
				cacheWarming: "idle",
				compaction: { enabled: true, reserveTokens: 100 },
			},
			context: {
				model: validModel({ promptCache: { enabled: true } }),
				branch: recentBranch,
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("idle-warming"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Live settings report off, but the explicit global settings file reports idle.
	{
		const agentDir = createSettingsDir("trigger-warm-global-agent", { cacheWarming: "idle" });
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			settings: {
				cacheWarming: "off",
				compaction: { enabled: true, reserveTokens: 100 },
			},
			context: {
				model: validModel({ promptCache: { enabled: true } }),
				branch: recentBranch,
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("idle-warming"));
		assert.equal(fixture.probeState.startCalls, 0);
	}
});

test("ProbeTrigger: refuses context limit and fails closed on settings errors", async () => {
	const cwd = tempDir("trigger-settings-cwd");
	const agentDir = createSettingsDir("trigger-settings-agent", { cacheWarming: "off" });

	// shouldCompact hits because 950 > 1000 - 100.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			context: {
				model: validModel(),
				contextUsage: { tokens: 950, contextWindow: 1000, percent: 95 },
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("context-limit"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Live settings read throws.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			getSettings() {
				throw new Error("settings exploded");
			},
			context: { model: validModel() },
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("settings"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Explicit global settings file is unreadable.
	{
		const brokenAgentDir = tempDir("trigger-settings-broken-agent");
		writeFileSync(path.join(brokenAgentDir, "settings.json"), "{ broken", "utf8");
		const fixture = createTriggerFixture({
			cwd,
			agentDir: brokenAgentDir,
			context: { model: validModel() },
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("settings"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Empty agentDir fails closed before idle-warming could match.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir: "",
			settings: {
				cacheWarming: "idle",
				compaction: { enabled: true, reserveTokens: 100 },
			},
			context: {
				model: validModel({ promptCache: { enabled: true } }),
				branch: [{ type: "message", message: { role: "assistant", timestamp: Date.now() - 1_000 } }],
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("settings"));
		assert.equal(fixture.probeState.startCalls, 0);
	}

	// Non-string agentDir is rejected without falling back to home or env.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir: undefined as unknown as string,
			settings: {
				cacheWarming: "idle",
				compaction: { enabled: true, reserveTokens: 100 },
			},
			context: {
				model: validModel({ promptCache: { enabled: true } }),
				branch: [{ type: "message", message: { role: "assistant", timestamp: Date.now() - 1_000 } }],
			},
		});
		assert.deepEqual(await fixture.trigger.request(fixture.context), probeFailure("settings"));
		assert.equal(fixture.probeState.startCalls, 0);
	}
});

test("ProbeTrigger: captures a settled synthetic-probe snapshot while hiding the working row", async () => {
	const cwd = tempDir("trigger-capture-cwd");
	const agentDir = createSettingsDir("trigger-capture-agent", { cacheWarming: "off" });
	const log: string[] = [];
	const fixture = createTriggerFixture({
		cwd,
		agentDir,
		log,
		snapshotGraceMs: 200,
		probeOptions: { token: "probe-token-1" },
		context: {
			model: validModel(),
			contextUsage: validUsage(),
		},
	});

	const pending = fixture.trigger.request(fixture.context);
	let settled = false;
	pending.then(() => {
		settled = true;
	});
	await flushMicrotasks();

	assert.equal(fixture.probeState.startCalls, 1);
	assert.deepEqual(fixture.sendCalls, [{ content: "", token: "probe-token-1" }]);
	assert.deepEqual(fixture.workingVisibility, [false]);
	const hiddenAt = log.indexOf("working:hidden");
	const sentAt = log.indexOf("sendUserMessage");
	assert.ok(hiddenAt >= 0 && sentAt > hiddenAt, `expected hide before send, log=${JSON.stringify(log)}`);
	assert.ok(log.includes("waitForIdle"));

	// Non-probe or pending-guard publications must not satisfy the wait.
	fixture.snapshots.publish(makeSnapshot(1, { origin: "real-turn" }));
	fixture.snapshots.publish(makeSnapshot(2, { origin: "synthetic-probe", guard: { status: "pending" } }));
	await flushMicrotasks();
	assert.equal(settled, false);

	fixture.resolveProbe({ status: "settled" });
	await flushMicrotasks();
	assert.equal(settled, false);

	fixture.snapshots.publish(
		makeSnapshot(3, {
			origin: "synthetic-probe",
			guard: {
				status: "complete",
				dispatch: { provider: "anthropic", api: "anthropic-messages", model: "test-model" },
				findings: [],
			},
		}),
	);
	const result = await settleWithin(pending);
	assert.deepEqual(result, { status: "captured" });
	assert.deepEqual(fixture.workingVisibility, [false, true]);
	assert.equal(fixture.snapshots.listenerCount(), 0);
});

test("ProbeTrigger: returns a probe failure outcome", async () => {
	const cwd = tempDir("trigger-fail-cwd");
	const agentDir = createSettingsDir("trigger-fail-agent", { cacheWarming: "off" });
	const fixture = createTriggerFixture({
		cwd,
		agentDir,
		snapshotGraceMs: 10_000,
		probeOptions: { token: "probe-token-fail" },
		context: { model: validModel(), contextUsage: validUsage() },
	});

	const pending = fixture.trigger.request(fixture.context);
	await flushMicrotasks();
	assert.deepEqual(fixture.workingVisibility, [false]);
	assert.deepEqual(fixture.sendCalls, [{ content: "", token: "probe-token-fail" }]);

	fixture.resolveProbe(probeFailure("timeout"));
	const result = await settleWithin(pending);
	assert.deepEqual(result, probeFailure("timeout"));
	assert.deepEqual(fixture.workingVisibility, [false, true]);
	assert.equal(fixture.snapshots.listenerCount(), 0);
});

test("ProbeTrigger: reports missing-snapshot after the grace period", async () => {
	const cwd = tempDir("trigger-missing-cwd");
	const agentDir = createSettingsDir("trigger-missing-agent", { cacheWarming: "off" });
	const fixture = createTriggerFixture({
		cwd,
		agentDir,
		snapshotGraceMs: 20,
		probeOptions: { token: "probe-token-missing" },
		context: { model: validModel(), contextUsage: validUsage() },
	});

	const pending = fixture.trigger.request(fixture.context);
	await flushMicrotasks();
	assert.deepEqual(fixture.workingVisibility, [false]);

	fixture.resolveProbe({ status: "settled" });
	const result = await settleWithin(pending);
	assert.deepEqual(result, probeFailure("missing-snapshot"));
	assert.deepEqual(fixture.workingVisibility, [false, true]);
	assert.equal(fixture.snapshots.listenerCount(), 0);
});

test("ProbeTrigger: concurrent and subsequent requests share one attempt", async () => {
	const cwd = tempDir("trigger-share-cwd");
	const agentDir = createSettingsDir("trigger-share-agent", { cacheWarming: "off" });
	const fixture = createTriggerFixture({
		cwd,
		agentDir,
		probeOptions: { token: "probe-token-share" },
		context: { model: validModel(), contextUsage: validUsage() },
	});
	const secondContext = createTriggerContext({
		cwd,
		model: validModel(),
		contextUsage: validUsage(),
	});

	const first = fixture.trigger.request(fixture.context);
	const second = fixture.trigger.request(secondContext.context);
	await flushMicrotasks();

	assert.equal(fixture.probeState.startCalls, 1);
	assert.deepEqual(fixture.sendCalls, [{ content: "", token: "probe-token-share" }]);
	assert.deepEqual(fixture.workingVisibility, [false]);
	assert.deepEqual(secondContext.workingVisibility, []);

	fixture.snapshots.publish(makeSnapshot(1, { origin: "synthetic-probe" }));
	const [firstResult, secondResult] = await settleWithin(Promise.all([first, second]));
	assert.deepEqual(firstResult, { status: "captured" });
	assert.deepEqual(secondResult, { status: "captured" });
	assert.deepEqual(fixture.workingVisibility, [false, true]);

	const subsequent = fixture.trigger.request(fixture.context);
	await flushMicrotasks();
	assert.equal(fixture.probeState.startCalls, 1);
	assert.equal(fixture.sendCalls.length, 1);
	assert.deepEqual(await settleWithin(subsequent), { status: "captured" });
	assert.deepEqual(fixture.workingVisibility, [false, true]);
});

test("ProbeTrigger: sendUserMessage throw marks startup failure and restores the working row", async () => {
	const cwd = tempDir("trigger-startup-cwd");
	const agentDir = createSettingsDir("trigger-startup-agent", { cacheWarming: "off" });

	// Error instance carries its message.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			snapshotGraceMs: 5_000,
			sendErrorMessage: new Error("boom"),
			probeOptions: { token: "probe-token-startup" },
			context: { model: validModel(), contextUsage: validUsage() },
		});
		const result = await settleWithin(fixture.trigger.request(fixture.context));
		assert.deepEqual(result, { status: "failed", cause: "startup", reason: "boom" });
		assert.deepEqual(fixture.probeState.failCalls, [{ cause: "startup", detail: "boom" }]);
		assert.deepEqual(fixture.sendCalls, [{ content: "", token: "probe-token-startup" }]);
		assert.deepEqual(fixture.workingVisibility, [false, true]);
		assert.equal(fixture.snapshots.listenerCount(), 0);
	}

	// Non-Error throw is stringified.
	{
		const fixture = createTriggerFixture({
			cwd,
			agentDir,
			snapshotGraceMs: 5_000,
			sendErrorMessage: "raw failure",
			probeOptions: { token: "probe-token-startup-2" },
			context: { model: validModel(), contextUsage: validUsage() },
		});
		const result = await settleWithin(fixture.trigger.request(fixture.context));
		assert.deepEqual(result, { status: "failed", cause: "startup", reason: "raw failure" });
		assert.deepEqual(fixture.probeState.failCalls, [{ cause: "startup", detail: "raw failure" }]);
		assert.deepEqual(fixture.workingVisibility, [false, true]);
	}
});
