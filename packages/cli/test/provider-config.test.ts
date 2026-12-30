import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type ResolveProviderModelRuntimeOptions, resolveProviderModelRuntime } from "../src/provider-config.ts";

type FixtureValue = string | Record<string, unknown>;

function makeAgentDir(files: { auth?: FixtureValue; models?: FixtureValue }): string {
	const dir = mkdtempSync(join(tmpdir(), "physgo-provider-config-"));
	if (files.auth !== undefined) {
		const content = typeof files.auth === "string" ? files.auth : JSON.stringify(files.auth, null, 2);
		writeFileSync(join(dir, "auth.json"), content);
	}
	if (files.models !== undefined) {
		const content = typeof files.models === "string" ? files.models : JSON.stringify(files.models, null, 2);
		writeFileSync(join(dir, "models.json"), content);
	}
	return dir;
}

async function withAgentDir(
	files: { auth?: FixtureValue; models?: FixtureValue },
	run: (dir: string) => Promise<void> | void,
): Promise<void> {
	const dir = makeAgentDir(files);
	try {
		await run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const VALID_AUTH = { openai: { type: "api_key", key: "sk-test-fake-key" } };
const VALID_MODELS = { providers: {} };

test("provider-config rejects missing and empty required arguments", async () => {
	await withAgentDir({ auth: VALID_AUTH, models: VALID_MODELS }, async (dir) => {
		const cases: readonly [string, unknown, RegExp][] = [
			["missing options", undefined, /options object is required/],
			["empty agentDir", { agentDir: "", provider: "openai", model: "gpt-4o" }, /agentDir is required/],
			["blank agentDir", { agentDir: "   ", provider: "openai", model: "gpt-4o" }, /agentDir is required/],
			["empty provider", { agentDir: dir, provider: "", model: "gpt-4o" }, /provider is required/],
			["blank provider", { agentDir: dir, provider: "  ", model: "gpt-4o" }, /provider is required/],
			["empty model", { agentDir: dir, provider: "openai", model: "" }, /model is required/],
			["blank model", { agentDir: dir, provider: "openai", model: "\t" }, /model is required/],
			[
				"missing agentDir path",
				{ agentDir: join(dir, "does-not-exist"), provider: "openai", model: "gpt-4o" },
				/agentDir does not exist/,
			],
		];
		for (const [label, input, expected] of cases) {
			await assert.rejects(
				resolveProviderModelRuntime(input as ResolveProviderModelRuntimeOptions),
				(error: unknown) => {
					assert.ok(error instanceof Error, `${label}: expected Error`);
					assert.match(error.message, expected, label);
					return true;
				},
				label,
			);
		}
	});
});

test("provider-config rejects missing auth.json and models.json", async () => {
	await withAgentDir({ models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/auth\.json is missing/,
		);
	});
	await withAgentDir({ auth: VALID_AUTH }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/models\.json is missing/,
		);
	});
});

test("provider-config rejects invalid JSON and non-object config files", async () => {
	await withAgentDir({ auth: "{ not-json", models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/invalid JSON in auth\.json/,
		);
	});
	await withAgentDir({ auth: VALID_AUTH, models: "not json" }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/invalid JSON in models\.json/,
		);
	});
	await withAgentDir({ auth: "[]", models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/auth\.json must contain a JSON object/,
		);
	});
});

test("provider-config rejects invalid models.json schema", async () => {
	await withAgentDir(
		{ auth: VALID_AUTH, models: { providers: { openai: { models: "not-an-array" } } } },
		async (dir) => {
			await assert.rejects(
				resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
				/invalid provider configuration/,
			);
		},
	);
});

test("provider-config rejects unknown provider and unknown model", async () => {
	await withAgentDir(
		{
			auth: { "unknown-provider": { type: "api_key", key: "sk-test-fake-key" } },
			models: VALID_MODELS,
		},
		async (dir) => {
			await assert.rejects(
				resolveProviderModelRuntime({ agentDir: dir, provider: "unknown-provider", model: "any-model" }),
				/unknown provider "unknown-provider"/,
			);
		},
	);
	await withAgentDir({ auth: VALID_AUTH, models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "no-such-model-xyz" }),
			/unknown model "no-such-model-xyz" for provider "openai"/,
		);
	});
});

test("provider-config rejects missing or malformed configured auth", async () => {
	await withAgentDir({ auth: {}, models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/no configured auth for provider "openai"/,
		);
	});
	await withAgentDir({ auth: { openai: { type: "api_key", key: "   " } }, models: VALID_MODELS }, async (dir) => {
		await assert.rejects(
			resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
			/invalid auth\.json credential for provider "openai"/,
		);
	});
	await withAgentDir(
		{ auth: { anthropic: { type: "api_key", key: "sk-test-other" } }, models: VALID_MODELS },
		async (dir) => {
			await assert.rejects(
				resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
				/no configured auth for provider "openai"/,
			);
		},
	);
});

test("provider-config rejects provider without runtime-configured auth", async () => {
	await withAgentDir(
		{ auth: { openai: { type: "api_key", key: "$PHYSGO_TEST_MISSING_ENV_KEY" } }, models: VALID_MODELS },
		async (dir) => {
			await assert.rejects(
				resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" }),
				/has no configured auth|invalid auth\.json credential/,
			);
		},
	);
});

test("provider-config resolves a built-in provider offline from explicit auth/models", async () => {
	await withAgentDir({ auth: VALID_AUTH, models: VALID_MODELS }, async (dir) => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (() => {
			throw new Error("provider-config test forbids network access");
		}) as typeof fetch;
		try {
			const resolved = await resolveProviderModelRuntime({
				agentDir: dir,
				provider: "openai",
				model: "gpt-4o",
			});
			assert.equal(resolved.provider, "openai");
			assert.equal(resolved.modelId, "gpt-4o");
			assert.equal(resolved.model.provider, "openai");
			assert.equal(resolved.model.id, "gpt-4o");
			assert.equal(resolved.modelRuntime.hasConfiguredAuth("openai"), true);
			assert.equal(resolved.modelRuntime.getModel("openai", "gpt-4o"), resolved.model);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

test("provider-config resolves a custom provider model from explicit models.json offline", async () => {
	const auth = { "local-test": { type: "api_key", key: "sk-local-fake-key" } };
	const models = {
		providers: {
			"local-test": {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				models: [{ id: "offline-model", name: "Offline Model" }],
			},
		},
	};
	await withAgentDir({ auth, models }, async (dir) => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (() => {
			throw new Error("provider-config test forbids network access");
		}) as typeof fetch;
		try {
			const resolved = await resolveProviderModelRuntime({
				agentDir: dir,
				provider: "local-test",
				model: "offline-model",
			});
			assert.equal(resolved.provider, "local-test");
			assert.equal(resolved.modelId, "offline-model");
			assert.equal(resolved.model.provider, "local-test");
			assert.equal(resolved.model.id, "offline-model");
			assert.equal(resolved.model.baseUrl, "https://example.invalid/v1");
			assert.equal(resolved.modelRuntime.hasConfiguredAuth("local-test"), true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
