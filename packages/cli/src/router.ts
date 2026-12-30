import { createLlamaProvider, LLAMA_PROVIDER_ID, type ModelRuntime } from "@earendil-works/pi-coding-agent";
export function endpoint(value: string): string {
	let url: URL;
	try {
		if (!value.trim() || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error();
		url = new URL(value);
	} catch {
		throw new Error("accounts: invalid provider base URL");
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error("accounts: provider base URL cannot contain credentials, a query, or a fragment");
	}
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
		throw new Error("accounts: provider base URL requires HTTPS or a loopback HTTP address");
	}
	return url.href.replace(/\/+$/, "");
}

type Router = ReturnType<typeof createLlamaProvider>;
// Only share model metadata within a single profile. Credentials stay with the calling runtime.
const profiles = new Map<string, Router>();
const attached = new WeakMap<ModelRuntime, Router>();
export function nativeRouter(runtime: ModelRuntime) {
	return attached.get(runtime);
}
export function resetRouter(dir: string) {
	profiles.delete(dir);
}
export async function attachRouter(runtime: ModelRuntime, dir: string) {
	if (runtime.getProvider(LLAMA_PROVIDER_ID)) return;
	const router = profiles.get(dir) ?? createLlamaProvider(endpoint);
	profiles.set(dir, router);
	attached.set(runtime, router);
	runtime.registerNativeProvider(router.provider);
	await runtime.refresh({ allowNetwork: false, providers: [LLAMA_PROVIDER_ID] });
}
