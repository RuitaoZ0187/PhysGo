// Shared strict web-research config/domain/header validators (pure, no agentDir/filesystem).

import { validateHeaderValue } from "node:http";
import path from "node:path";

export function normalizeDomainPattern(d: string): string {
	return String(d || "")
		.trim()
		.toLowerCase()
		.replace(/\.$/, "")
		.replace(/^\*\./, "");
}

/** Strict hostname/domain pattern check for an already-normalized pattern (no re-normalization). */
export function isValidDomainPattern(value: string): boolean {
	if (typeof value !== "string") return false;
	const p = value.toLowerCase();
	if (p.length === 0 || p.length > 253 || !p.includes(".")) return false;
	if (!/^[a-z0-9.-]+$/.test(p)) return false;
	if (p.startsWith(".") || p.endsWith(".") || p.includes("..")) return false;
	const labels = p.split(".");
	return labels.every(
		(label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
	);
}

/** Strictly validate raw domain strings (reject whitespace/controls/duplicate wildcard or dots before normalization). */
export function normalizeValidDomainList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || /[\u0000-\u001F\u007F\s]/.test(item)) return undefined;
		const lower = item.toLowerCase();
		let host = lower;
		if (host.startsWith("*.")) host = host.slice(2);
		if (host.endsWith(".")) host = host.slice(0, -1);
		if (!host || host.includes("*") || host.startsWith(".") || host.endsWith(".")) return undefined;
		const normalized = normalizeDomainPattern(item);
		if (normalized !== host || !isValidDomainPattern(host)) return undefined;
		out.push(normalized);
	}
	return out;
}

export function validHttpUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (!/^https?:\/\//i.test(value)) return false;
	if (/[\u0000-\u001F\u007F\s]/.test(value)) return false;
	const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1];
	if (!authority || authority.includes("@")) return false;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		if (parsed.username.length > 0 || parsed.password.length > 0) return false;
		return parsed.hostname.length > 0;
	} catch {
		return false;
	}
}

export function validUserAgent(value: unknown): value is string {
	if (typeof value !== "string" || value.trim().length === 0) return false;
	if (/[\u0000-\u001F\u007F]/.test(value)) return false;
	try {
		validateHeaderValue("user-agent", value);
		return true;
	} catch {
		return false;
	}
}

export function validApiKey(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) return false;
	if (/[\s\u0000-\u001F\u007F]/.test(value)) return false;
	try {
		validateHeaderValue("x-subscription-token", value);
		return true;
	} catch {
		return false;
	}
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const ALLOWED_CONFIG_KEYS = new Set([
	"policy",
	"searchProvider",
	"arxivBaseUrl",
	"crossrefBaseUrl",
	"stagingDir",
	"limits",
	"allowedPorts",
	"userAgent",
	"paperDownloadEnabled",
	"now",
	"approvalProvider",
	"approvalBinding",
]);
const ALLOWED_POLICY_KEYS = new Set(["mode", "allowedDomains", "scope"]);
const ALLOWED_LIMIT_KEYS = new Set([
	"timeoutMs",
	"maxWebBytes",
	"maxSearchBytes",
	"maxPaperBytes",
	"maxTextChars",
	"maxRedirects",
	"maxSearchLimit",
]);

/** Shared strict config validation used by load/override validation and createWebServices. */
export function validateWebConfigCore(config: unknown): string | undefined {
	if (!isRecord(config)) return "web-research config must be an object";
	for (const key of Object.keys(config)) {
		if (!ALLOWED_CONFIG_KEYS.has(key)) return `web-research has unknown config key "${key}"`;
	}
	for (const key of ["now", "approvalProvider", "approvalBinding"] as const) {
		const value = config[key];
		if (value !== undefined && typeof value !== "function") return `web-research ${key} must be a function`;
	}

	const policy = config.policy;
	if (!isRecord(policy)) return "web-research policy must be an object";
	for (const key of Object.keys(policy)) {
		if (!ALLOWED_POLICY_KEYS.has(key)) return `web-research policy has unknown key "${key}"`;
	}
	if (policy.mode !== "off" && policy.mode !== "ask" && policy.mode !== "public" && policy.mode !== "enabled") {
		return "web-research policy mode must be off|ask|public|enabled";
	}
	let normalizedDomains: string[] = [];
	if (policy.allowedDomains !== undefined) {
		const normalized = normalizeValidDomainList(policy.allowedDomains);
		if (!normalized) return "web-research allowedDomains must be a non-empty array of valid domains";
		normalizedDomains = normalized;
	}
	if (policy.mode === "enabled" && normalizedDomains.length === 0) {
		return "web-research mode=enabled requires non-empty allowedDomains";
	}
	if (policy.scope !== undefined && (typeof policy.scope !== "string" || policy.scope.trim().length === 0)) {
		return "web-research scope must be a non-empty string";
	}
	if (policy.mode === "enabled" && (typeof policy.scope !== "string" || policy.scope.trim().length === 0)) {
		return "web-research mode=enabled requires a non-empty scope";
	}

	const provider = config.searchProvider;
	if (provider !== undefined) {
		if (!isRecord(provider)) return "web-research searchProvider must be an object";
		if (provider.type === "searxng") {
			if (Object.keys(provider).some((key) => key !== "type" && key !== "baseUrl")) {
				return "web-research searxng searchProvider has unknown field(s)";
			}
			if (!validHttpUrl(provider.baseUrl)) {
				return "web-research searxng searchProvider requires an http(s) baseUrl without credentials";
			}
		} else if (provider.type === "brave") {
			if (Object.keys(provider).some((key) => key !== "type" && key !== "apiKey" && key !== "endpoint")) {
				return "web-research brave searchProvider has unknown field(s)";
			}
			if (!validApiKey(provider.apiKey)) {
				return "web-research brave searchProvider requires a valid apiKey";
			}
			if (provider.endpoint !== undefined) {
				if (!validHttpUrl(provider.endpoint)) {
					return "web-research brave searchProvider endpoint must be an http(s) URL without credentials";
				}
				if (new URL(provider.endpoint).protocol !== "https:") {
					return "web-research brave searchProvider endpoint must use https";
				}
			}
		} else {
			return "web-research searchProvider.type must be searxng or brave";
		}
	}

	if (config.paperDownloadEnabled !== undefined && typeof config.paperDownloadEnabled !== "boolean") {
		return "web-research paperDownloadEnabled must be boolean";
	}
	if (config.stagingDir !== undefined) {
		if (
			typeof config.stagingDir !== "string" ||
			config.stagingDir.trim().length === 0 ||
			!path.isAbsolute(config.stagingDir)
		) {
			return "web-research stagingDir must be an absolute path";
		}
	}
	if (config.limits !== undefined) {
		if (!isRecord(config.limits)) return "web-research limits must be an object";
		for (const key of Object.keys(config.limits)) {
			if (!ALLOWED_LIMIT_KEYS.has(key)) return `web-research unknown limits key "${key}"`;
			const value = config.limits[key];
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				return `web-research limits.${key} must be a non-negative number`;
			}
		}
		const maxRedirects = config.limits.maxRedirects;
		if (
			maxRedirects !== undefined &&
			(typeof maxRedirects !== "number" || !Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 20)
		) {
			return "web-research maxRedirects out of range";
		}
		const maxSearchLimit = config.limits.maxSearchLimit;
		if (
			maxSearchLimit !== undefined &&
			(typeof maxSearchLimit !== "number" ||
				!Number.isInteger(maxSearchLimit) ||
				maxSearchLimit < 1 ||
				maxSearchLimit > 100)
		) {
			return "web-research maxSearchLimit out of range";
		}
	}
	if (config.allowedPorts !== undefined) {
		if (
			!Array.isArray(config.allowedPorts) ||
			config.allowedPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)
		) {
			return "web-research allowedPorts must be an array of ports 1..65535";
		}
	}
	if (config.userAgent !== undefined && !validUserAgent(config.userAgent)) {
		return "web-research userAgent must be a valid non-empty HTTP header value";
	}
	if (config.arxivBaseUrl !== undefined && !validHttpUrl(config.arxivBaseUrl)) {
		return "web-research arxivBaseUrl must be an http(s) URL without credentials";
	}
	if (config.crossrefBaseUrl !== undefined && !validHttpUrl(config.crossrefBaseUrl)) {
		return "web-research crossrefBaseUrl must be an http(s) URL without credentials";
	}
	return undefined;
}
