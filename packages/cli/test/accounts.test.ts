import assert from "node:assert/strict";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAccountStore } from "../src/accounts.ts";
import { resolveProviderModelRuntime } from "../src/provider-config.ts";
import { nativeRouter } from "../src/router.ts";

test("native llama.cpp login and explicit router refresh stay scoped to the selected account", async (t) => {
	const dir = agent(t);
	const store = createAccountStore(dir);
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.url ?? "");
		res.setHeader("Content-Type", "application/json");
		res.end(
			JSON.stringify(req.url === "/models" ? { data: [{ id: "fixture-chat", status: { value: "loaded" } }] } : {}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const url = "http://127.0.0.1:" + address.port;
	const login = await store.createAuthRuntime();
	assert.ok(nativeRouter(login));
	const signIn = (address: string) =>
		login.login("llama.cpp", "api_key", {
			signal: AbortSignal.timeout(4000),
			prompt: async (p) => (p.type === "text" ? address : ""),
			notify: () => {},
		});
	await assert.rejects(signIn("http://example.invalid"), /HTTPS/);
	assert.deepEqual(requests, []);
	await signIn(url);
	const runtime = await store.createAuthRuntime();
	assert.equal((await runtime.getAuth("llama.cpp"))?.env?.LLAMA_BASE_URL, url);
	assert.deepEqual(requests, ["/models"]);
	const result = await runtime.refresh({
		allowNetwork: true,
		providers: ["llama.cpp"],
		signal: AbortSignal.timeout(4000),
	});
	assert.deepEqual([...result.errors], []);
	assert.equal((await store.listModels("llama.cpp"))[0]?.id, "fixture-chat");
	const selected = await resolveProviderModelRuntime({ agentDir: dir, provider: "llama.cpp", model: "fixture-chat" });
	assert.equal(selected.model.baseUrl, url + "/v1");
	const other = await createAccountStore(agent(t)).createAuthRuntime();
	assert.equal(await other.getAuth("llama.cpp"), undefined);
	assert.equal(other.getModels("llama.cpp").length, 0);
	await runtime.logout("llama.cpp");
	assert.equal((await store.listModels("llama.cpp")).length, 0);
});
function agent(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "physgo-accounts-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function json(dir: string, file: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
}

test("accounts lists packaged providers and models without credentials or network discovery", async (t) => {
	const dir = agent(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("account discovery must stay offline"));
	const store = createAccountStore(dir);
	const providers = await store.listProviders();
	assert.equal(
		providers.some((provider) => provider.id === "google-ai-ultra"),
		false,
	);
	const openai = providers.find((provider) => provider.id === "openai");
	assert.ok(openai);
	assert.equal(openai.builtIn, true);
	assert.equal(openai.authType, null);
	assert.equal(openai.supportsApiKey, true);
	assert.ok((await store.listModels("openai")).some((model) => model.id === "gpt-4o"));
	assert.equal(await store.getDefault(), null);
});

test("accounts adds, rotates and logs out a key while persisting selection and preserving neighboring settings", async (t) => {
	const dir = agent(t);
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ another: { type: "api_key", key: "fixture-other" } }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "keep-me" }));
	const store = createAccountStore(dir);
	await store.saveApiKey("openai", "fixture-key-one");
	const selected = { provider: "openai", model: "gpt-4o" };
	await store.setDefault(selected);
	assert.deepEqual(await createAccountStore(dir).getDefault(), selected);
	assert.equal(json(dir, "settings.json").theme, "keep-me");
	assert.equal(statSync(join(dir, "auth.json")).mode & 0o777, 0o600);
	assert.ok((await store.listProviders()).some((entry) => entry.id === "openai" && entry.authType === "api_key"));
	await store.saveApiKey("openai", "fixture-key-two");
	assert.deepEqual(json(dir, "auth.json"), {
		another: { type: "api_key", key: "fixture-other" },
		openai: { type: "api_key", key: "fixture-key-two" },
	});
	assert.equal(JSON.stringify(await store.listProviders()).includes("fixture-key-two"), false);
	const resolved = await resolveProviderModelRuntime({ agentDir: dir, ...selected });
	assert.equal(resolved.model.id, selected.model);
	await store.logout("openai");
	assert.equal(await createAccountStore(dir).getDefault(), null);
	assert.deepEqual(json(dir, "auth.json"), { another: { type: "api_key", key: "fixture-other" } });
	assert.deepEqual(json(dir, "settings.json"), { theme: "keep-me" });
	await assert.rejects(resolveProviderModelRuntime({ agentDir: dir, ...selected }), /no configured auth/);
});

test("accounts adds and uses OpenAI-compatible models offline while preserving existing models", async (t) => {
	const dir = agent(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("account configuration must stay offline"));
	const store = createAccountStore(dir);
	const first = {
		id: "local-lab",
		name: "Local Lab",
		baseUrl: "http://127.0.0.1:18080/v1/",
		model: "lab-model",
		key: "fixture-local-key",
	};
	await store.saveCustomProvider(first);
	await store.saveCustomProvider({ ...first, model: "lab-model-v2" });
	const models = await store.listModels("local-lab");
	assert.deepEqual(models.map((model) => model.id).sort(), ["lab-model", "lab-model-v2"]);
	assert.equal(JSON.stringify(json(dir, "models.json")).includes("fixture-local-key"), false);
	await store.setDefault({ provider: first.id, model: first.model });
	const resolved = await resolveProviderModelRuntime({ agentDir: dir, provider: first.id, model: first.model });
	assert.equal(resolved.model.baseUrl, "http://127.0.0.1:18080/v1");
	assert.equal(resolved.model.api, "openai-completions");
	await assert.rejects(store.saveCustomProvider({ ...first, id: "openai" }), /built-in/i);
	await assert.rejects(
		store.saveCustomProvider({ ...first, baseUrl: "https://different.invalid/v1" }),
		/endpoint|base URL/i,
	);
	await assert.rejects(
		store.saveCustomProvider({ ...first, id: "unsafe", baseUrl: "http://example.invalid/v1" }),
		/HTTPS|loopback/i,
	);
});

test("accounts refuses malformed and linked storage without exposing or modifying credential data", async (t) => {
	const dir = agent(t);
	const outside = join(dir, "outside");
	const inside = join(dir, "agent");
	for (const subdir of [outside, inside]) mkdirSync(subdir);
	const keyfile = join(outside, "auth.json");
	writeFileSync(keyfile, "fixture-cannot-be-disclosed");
	symlinkSync(keyfile, join(inside, "auth.json"));
	await assert.rejects(createAccountStore(inside).saveApiKey("openai", "replacement"), /regular|link/i);
	assert.equal(readFileSync(keyfile, "utf8"), "fixture-cannot-be-disclosed");
	writeFileSync(join(outside, "models.json"), JSON.stringify({ providers: {} }));
	await assert.rejects(
		resolveProviderModelRuntime({ agentDir: outside, provider: "openai", model: "gpt-4o" }),
		(error: unknown) =>
			error instanceof Error &&
			/invalid JSON/.test(error.message) &&
			!error.message.includes("fixture-cannot-be-disclosed"),
	);
});

test("accounts serializes concurrent additions and treats a pasted key as literal text", async (t) => {
	const dir = agent(t);
	const one = createAccountStore(dir);
	const two = createAccountStore(dir);
	const key = "!fixture-$PHYSGO_LITERAL_TEST";
	await Promise.all([
		one.saveApiKey("openai", key),
		two.saveCustomProvider({
			id: "other-fixture",
			baseUrl: "https://example.invalid/v1",
			model: "fixture-model",
			key: "fixture-other-key",
		}),
	]);
	assert.equal(Object.keys(json(dir, "auth.json")).length, 2);
	const resolved = await resolveProviderModelRuntime({ agentDir: dir, provider: "openai", model: "gpt-4o" });
	assert.partialDeepStrictEqual((await resolved.modelRuntime.getAuth(resolved.model))?.auth, { apiKey: key });
	assert.deepEqual(readdirSync(join(dir, "sessions")), []);
});

test("accounts refuses to create a storage directory through a symbolic-link ancestor", async (t) => {
	const dir = agent(t);
	const outside = join(dir, "outside");
	mkdirSync(outside);
	const alias = join(dir, "alias");
	symlinkSync(outside, alias, "dir");
	await assert.rejects(createAccountStore(join(alias, "agent")).saveApiKey("openai", "fixture-key"), /symbolic links/);
	assert.deepEqual(readdirSync(outside), []);
});

test("accounts does not attach a new key to redirected built-ins or mixed custom endpoints", async (t) => {
	const dir = agent(t);
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				openai: { baseUrl: "https://different.invalid/v1" },
				"mixed-lab": {
					baseUrl: "https://one.invalid/v1",
					api: "openai-completions",
					models: [{ id: "first" }, { id: "second", baseUrl: "https://two.invalid/v1" }],
				},
			},
		}),
	);
	const store = createAccountStore(dir);
	await assert.rejects(store.saveApiKey("openai", "fixture-openai"), /built-in.*custom endpoint/);
	await assert.rejects(store.saveApiKey("mixed-lab", "fixture-other"), /one HTTPS or loopback endpoint/);
	assert.equal(readdirSync(dir).includes("auth.json"), false);
});
