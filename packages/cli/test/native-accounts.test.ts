import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAccountStore } from "../src/accounts.ts";
import { resolveProviderModelRuntime } from "../src/provider-config.ts";

test("native Pi API-key login writes explicit credentials and native logout clears the saved default", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "physgo-native-account-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	t.mock.method(globalThis, "fetch", () => assert.fail("authentication fixture must stay offline"));
	const account = createAccountStore(agentDir);
	const runtime = await account.createAuthRuntime();
	const key = "!fixture-$PHYSGO_LITERAL_AUTH_KEY";
	let requested = false;
	await runtime.login("openai", "api_key", {
		signal: new AbortController().signal,
		async prompt(prompt) {
			assert.equal(prompt.type, "secret");
			requested = true;
			return key;
		},
		notify() {},
	});
	assert.equal(requested, true);
	const selection = { provider: "openai", model: "gpt-4o" };
	await account.setDefault(selection);
	const resolved = await resolveProviderModelRuntime({ agentDir, ...selection });
	assert.partialDeepStrictEqual((await resolved.modelRuntime.getAuth(resolved.model))?.auth, { apiKey: key });
	assert.deepEqual(await createAccountStore(agentDir).getDefault(), selection);
	await (await account.createAuthRuntime()).logout("openai");
	assert.equal(await account.getDefault(), null);
	assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), {});
});

test("native Pi OAuth dispatch persists the offline Provider token and supports local logout", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "physgo-native-oauth-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	t.mock.method(globalThis, "fetch", () => assert.fail("OAuth fixture must stay offline"));
	const account = createAccountStore(agentDir);
	const runtime = await account.createAuthRuntime();
	const { provider } = fauxProvider({ provider: "oauth-fixture" });
	const value = {
		type: "oauth",
		access: "fixture-access",
		refresh: "fixture-refresh",
		expires: Date.now() + 3_600_000,
	} as const;
	runtime.registerNativeProvider({
		...provider,
		auth: {
			oauth: {
				name: "Offline fixture",
				async login({ prompt }) {
					assert.equal(await prompt({ type: "manual_code", message: "Fixture code" }), "fixture-code");
					return value;
				},
				async refresh() {
					return value;
				},
				async toAuth(credential) {
					return { apiKey: credential.access };
				},
			},
		},
	});
	await runtime.login("oauth-fixture", "oauth", {
		signal: new AbortController().signal,
		async prompt() {
			return "fixture-code";
		},
		notify() {},
	});
	assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), { "oauth-fixture": value });
	await runtime.logout("oauth-fixture");
	assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), {});
});

test("native account and API key menus can enumerate the built-in Pi providers offline", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "physgo-native-provider-list-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	t.mock.method(globalThis, "fetch", () => assert.fail("provider enumeration must stay offline"));
	const runtime = await createAccountStore(agentDir).createAuthRuntime();
	const providers = runtime.getProviders();
	assert.ok(providers.some(({ id, auth }) => id === "openai-codex" && auth.oauth?.login));
	assert.equal(
		providers.some(({ id }) => id === "radius" || id === "google-ai-ultra"),
		false,
	);
	assert.ok(providers.some(({ id, auth }) => id === "openai" && auth.apiKey?.login));
	assert.ok(providers.some(({ id, auth }) => id === "anthropic" && auth.apiKey?.login));
});
