// Overleaf HTTP/Socket.IO client. Protocol behaviour is ported from
// overleaf-sync-engine (fork of moritzgloeckl/overleaf-sync olclient.py,
// MIT License, Copyright (c) 2021 Moritz Glöckl).

import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { OverleafApiError, OverleafAuthError } from "./errors.ts";

export interface OverleafProfile {
	cookie: Record<string, string>;
	csrf: string;
}

export interface OverleafSocket {
	nextMessage(timeoutMs: number): Promise<string | null>;
	close(): void;
}

export type OpenOverleafSocket = (url: string, cookieHeader: string, timeoutMs: number) => Promise<OverleafSocket>;

export interface OverleafApiOptions {
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	maxAttempts?: number;
	retryBaseDelayMs?: number;
	retryMaxDelayMs?: number;
	retryAfterCapMs?: number;
	timeouts?: {
		dashboardMs?: number;
		downloadMs?: number;
		uploadMs?: number;
		handshakeMs?: number;
		wsMs?: number;
	};
	openSocket?: OpenOverleafSocket;
}

const DEFAULT_BASE_URL = "https://www.overleaf.com";
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 800;
const DEFAULT_RETRY_MAX_DELAY_MS = 8000;
const DEFAULT_RETRY_AFTER_CAP_MS = 30000;
const DEFAULT_TIMEOUTS = {
	dashboardMs: 30000,
	downloadMs: 120000,
	uploadMs: 120000,
	handshakeMs: 20000,
	wsMs: 20000,
} as const;
const MAX_WEBSOCKET_MESSAGE_BYTES = 16 * 1024 * 1024;

const HTTP_TAXONOMY: Record<number, { errorCode: string; retryable: boolean }> = {
	401: { errorCode: "auth_expired", retryable: false },
	403: { errorCode: "forbidden", retryable: false },
	404: { errorCode: "not_found", retryable: false },
	409: { errorCode: "conflict", retryable: false },
	422: { errorCode: "unprocessable", retryable: false },
	429: { errorCode: "rate_limited", retryable: true },
};

export function classifyHttpStatus(status: number): { errorCode: string; retryable: boolean } {
	const known = HTTP_TAXONOMY[status];
	if (known) return { errorCode: known.errorCode, retryable: known.retryable };
	if (status >= 500 && status <= 599) return { errorCode: "server_error", retryable: true };
	return { errorCode: `http_${status}`, retryable: false };
}

const ROOT_FOLDER_RE = /"rootFolder":\[\{"_id":"([0-9a-f]{24})"/;

export function parseRootFolderId(frame: string): string | null {
	const match = ROOT_FOLDER_RE.exec(frame);
	return match ? match[1] : null;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function isTimeoutOrAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
	if (signal?.aborted) return true;
	if (typeof error === "object" && error !== null) {
		const name = (error as { name?: unknown }).name;
		if (name === "TimeoutError" || name === "AbortError") return true;
	}
	return false;
}

function redactUrlForMessage(url: string): string {
	return url.replace(/([?&]_csrf=)[^&]*/g, "$1[redacted]");
}

function extractHtmlAttribute(tag: string, attribute: string): string | null {
	const pattern = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
	const match = pattern.exec(tag);
	if (!match) return null;
	return match[1] ?? match[2] ?? null;
}

function extractCsrfToken(html: string): string | null {
	const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
	for (const tag of tags) {
		const name = extractHtmlAttribute(tag, "name");
		if (name !== "ol-csrfToken") continue;
		const content = extractHtmlAttribute(tag, "content");
		if (content) return content;
	}
	return null;
}

interface SocketWaiter {
	resolve: (value: string | null) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

class BuiltinSocket implements OverleafSocket {
	private readonly socket: Socket;
	private buffer: Buffer;
	private readonly fragments: Buffer[] = [];
	private fragmentBytes = 0;
	private readonly queue: string[] = [];
	private readonly waiters: SocketWaiter[] = [];
	private closed = false;

	constructor(socket: Socket, leftover: Buffer) {
		this.socket = socket;
		this.buffer = Buffer.alloc(0);
		this.socket.on("data", this.handleData);
		this.socket.on("error", this.handleError);
		this.socket.on("close", this.handleClose);
		this.socket.on("end", this.handleClose);
		if (leftover.length > 0) this.handleData(leftover);
	}

	private readonly handleData = (chunk: Buffer): void => {
		if (this.closed) return;
		this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
		this.parseFrames();
	};

	private readonly handleError = (error: Error): void => {
		if (this.closed) return;
		this.closed = true;
		for (const waiter of this.waiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
		try {
			this.socket.destroy();
		} catch {
			// ignore socket teardown errors
		}
	};

	private readonly handleClose = (): void => {
		if (this.closed) return;
		this.closed = true;
		for (const waiter of this.waiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.resolve(null);
		}
	};

	private deliverText(text: string): void {
		const waiter = this.waiters.shift();
		if (waiter) {
			clearTimeout(waiter.timer);
			waiter.resolve(text);
			return;
		}
		this.queue.push(text);
	}

	private parseFrames(): void {
		for (;;) {
			if (this.buffer.length < 2) return;
			const first = this.buffer[0] ?? 0;
			const second = this.buffer[1] ?? 0;
			const fin = (first & 0x80) !== 0;
			const opcode = first & 0x0f;
			if ((first & 0x70) !== 0) {
				this.failProtocol("unsupported websocket RSV bits");
				return;
			}
			const masked = (second & 0x80) !== 0;
			let payloadLength = second & 0x7f;
			let offset = 2;
			if (payloadLength === 126) {
				if (this.buffer.length < offset + 2) return;
				payloadLength = this.buffer.readUInt16BE(offset);
				offset += 2;
			} else if (payloadLength === 127) {
				if (this.buffer.length < offset + 8) return;
				const bigLength = this.buffer.readBigUInt64BE(offset);
				if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
					this.failProtocol("websocket frame too large");
					return;
				}
				payloadLength = Number(bigLength);
				offset += 8;
			}
			if (payloadLength > MAX_WEBSOCKET_MESSAGE_BYTES) {
				this.failProtocol("websocket frame too large");
				return;
			}
			let maskKey: Buffer | null = null;
			if (masked) {
				if (this.buffer.length < offset + 4) return;
				maskKey = this.buffer.subarray(offset, offset + 4);
				offset += 4;
			}
			if (this.buffer.length < offset + payloadLength) return;
			const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLength));
			if (maskKey) {
				for (let i = 0; i < payload.length; i++) {
					payload[i] = (payload[i] ?? 0) ^ (maskKey[i % 4] ?? 0);
				}
			}
			this.buffer = this.buffer.subarray(offset + payloadLength);
			this.handleFrame(fin, opcode, payload);
			if (this.closed) return;
		}
	}

	private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
		if (opcode === 0x1) {
			this.fragments.length = 0;
			this.fragmentBytes = 0;
			if (fin) {
				this.deliverText(payload.toString("utf8"));
			} else {
				this.fragments.push(payload);
				this.fragmentBytes = payload.length;
			}
			return;
		}
		if (opcode === 0x0) {
			if (this.fragments.length === 0) return;
			this.fragmentBytes += payload.length;
			if (this.fragmentBytes > MAX_WEBSOCKET_MESSAGE_BYTES) {
				this.failProtocol("websocket message too large");
				return;
			}
			this.fragments.push(payload);
			if (fin) {
				const complete = Buffer.concat(this.fragments);
				this.fragments.length = 0;
				this.fragmentBytes = 0;
				this.deliverText(complete.toString("utf8"));
			}
			return;
		}
		if (opcode === 0x8) {
			if (!fin) {
				this.failProtocol("invalid websocket close frame");
				return;
			}
			this.closed = true;
			for (const waiter of this.waiters.splice(0)) {
				clearTimeout(waiter.timer);
				waiter.resolve(null);
			}
			try {
				this.socket.destroy();
			} catch {
				// ignore socket teardown errors
			}
			return;
		}
		if (opcode === 0x9) {
			if (!fin || payload.length > 125) {
				this.failProtocol("invalid websocket ping frame");
				return;
			}
			this.sendControl(0xa, payload);
			return;
		}
		if (opcode === 0xa) {
			if (!fin || payload.length > 125) this.failProtocol("invalid websocket pong frame");
			return;
		}
		this.failProtocol(`unsupported websocket opcode ${opcode}`);
	}

	private sendControl(opcode: number, payload: Buffer): void {
		const mask = randomBytes(4);
		const masked = Buffer.from(payload);
		for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
		try {
			this.socket.write(Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | masked.length]), mask, masked]));
		} catch {
			// ignore write errors on a closing socket
		}
	}

	private failProtocol(message: string): void {
		this.closed = true;
		const error = new Error(message);
		for (const waiter of this.waiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
		try {
			this.socket.destroy();
		} catch {
			// ignore socket teardown errors
		}
	}

	nextMessage(timeoutMs: number): Promise<string | null> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		if (this.closed) return Promise.resolve(null);
		return new Promise((resolve, reject) => {
			const waiter: SocketWaiter = {
				resolve,
				reject,
				timer: setTimeout(() => {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) this.waiters.splice(index, 1);
					reject(new Error(`websocket message timed out after ${timeoutMs}ms`));
				}, timeoutMs),
			};
			this.waiters.push(waiter);
		});
	}

	close(): void {
		if (!this.closed) {
			this.closed = true;
			for (const waiter of this.waiters.splice(0)) {
				clearTimeout(waiter.timer);
				waiter.resolve(null);
			}
		}
		this.socket.removeListener("data", this.handleData);
		try {
			this.socket.destroy();
		} catch {
			// ignore socket teardown errors
		}
	}
}

function defaultOpenSocket(url: string, cookieHeader: string, timeoutMs: number): Promise<OverleafSocket> {
	return new Promise((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
		const host = parsed.hostname.replace(/^\[|\]$/g, "");
		const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
		const socket: Socket = secure ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port });
		let settled = false;
		let handshakeBuffer = Buffer.alloc(0);
		let timer: ReturnType<typeof setTimeout> | undefined;

		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			socket.removeListener("data", onData);
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
			try {
				socket.destroy();
			} catch {
				// ignore socket teardown errors
			}
			reject(error);
		};
		timer = setTimeout(() => {
			fail(new Error(`websocket handshake timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		const onError = (error: Error): void => {
			fail(error);
		};
		const onClose = (): void => {
			fail(new Error("websocket closed during handshake"));
		};
		const onData = (chunk: Buffer): void => {
			handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
			const headerEnd = handshakeBuffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) {
				if (handshakeBuffer.length > 64 * 1024) {
					fail(new Error("websocket handshake response too large"));
				}
				return;
			}
			if (headerEnd > 64 * 1024) {
				fail(new Error("websocket handshake response too large"));
				return;
			}
			const headerText = handshakeBuffer.subarray(0, headerEnd).toString("latin1");
			const leftover = handshakeBuffer.subarray(headerEnd + 4);
			const statusLine = headerText.split("\r\n")[0] ?? "";
			const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
			if (!match || Number(match[1]) !== 101) {
				fail(new Error(`websocket handshake failed: ${statusLine || "no status line"}`));
				return;
			}
			const headers = new Map<string, string>();
			for (const line of headerText.split("\r\n").slice(1)) {
				const separator = line.indexOf(":");
				if (separator > 0)
					headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
			}
			const expectedAccept = createHash("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			const upgrade = headers.get("upgrade")?.toLowerCase() ?? "";
			const connection = headers.get("connection")?.toLowerCase() ?? "";
			const connectionTokens = connection.split(",").map((token) => token.trim());
			if (
				upgrade !== "websocket" ||
				!connectionTokens.includes("upgrade") ||
				headers.get("sec-websocket-accept") !== expectedAccept
			) {
				fail(new Error("websocket handshake failed: invalid upgrade headers"));
				return;
			}
			settled = true;
			if (timer) clearTimeout(timer);
			socket.removeListener("data", onData);
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
			try {
				resolve(new BuiltinSocket(socket, leftover));
			} catch (error) {
				try {
					socket.destroy();
				} catch {
					// ignore socket teardown errors
				}
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		};

		socket.on("data", onData);
		socket.on("error", onError);
		socket.on("close", onClose);
		const key = randomBytes(16).toString("base64");
		const path = `${parsed.pathname}${parsed.search}`;
		const lines = [
			`GET ${path} HTTP/1.1`,
			`Host: ${parsed.host}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Key: ${key}`,
			"Sec-WebSocket-Version: 13",
		];
		if (cookieHeader) lines.push(`Cookie: ${cookieHeader}`);
		socket.write(`${lines.join("\r\n")}\r\n\r\n`);
	});
}

export class OverleafAPI {
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly random: () => number;
	private readonly maxAttempts: number;
	private readonly retryBaseDelayMs: number;
	private readonly retryMaxDelayMs: number;
	private readonly retryAfterCapMs: number;
	private readonly timeouts: {
		dashboardMs: number;
		downloadMs: number;
		uploadMs: number;
		handshakeMs: number;
		wsMs: number;
	};
	private readonly openSocket: OpenOverleafSocket;
	private readonly cookies = new Map<string, string>();
	private csrf: string;

	constructor(profile: OverleafProfile, options: OverleafApiOptions = {}) {
		this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.sleep = options.sleep ?? defaultSleep;
		this.random = options.random ?? Math.random;
		this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
		this.retryMaxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
		this.retryAfterCapMs = options.retryAfterCapMs ?? DEFAULT_RETRY_AFTER_CAP_MS;
		this.timeouts = {
			dashboardMs: options.timeouts?.dashboardMs ?? DEFAULT_TIMEOUTS.dashboardMs,
			downloadMs: options.timeouts?.downloadMs ?? DEFAULT_TIMEOUTS.downloadMs,
			uploadMs: options.timeouts?.uploadMs ?? DEFAULT_TIMEOUTS.uploadMs,
			handshakeMs: options.timeouts?.handshakeMs ?? DEFAULT_TIMEOUTS.handshakeMs,
			wsMs: options.timeouts?.wsMs ?? DEFAULT_TIMEOUTS.wsMs,
		};
		this.openSocket = options.openSocket ?? defaultOpenSocket;
		this.csrf = profile.csrf;
		for (const [name, value] of Object.entries(profile.cookie)) {
			this.cookies.set(name, value);
		}
	}

	private cookieHeader(): string {
		return Array.from(this.cookies.entries())
			.map(([name, value]) => `${name}=${value}`)
			.join("; ");
	}

	private updateCookies(res: Response): void {
		if (typeof res.headers?.getSetCookie !== "function") return;
		for (const raw of res.headers.getSetCookie()) {
			const parts = raw.split(";");
			const pair = parts[0] ?? "";
			const separator = pair.indexOf("=");
			if (separator <= 0) continue;
			const name = pair.slice(0, separator).trim();
			const value = pair.slice(separator + 1).trim();
			if (!name) continue;
			let expired = false;
			for (let i = 1; i < parts.length; i++) {
				const attribute = parts[i] ?? "";
				const attributeSeparator = attribute.indexOf("=");
				if (attributeSeparator < 0) continue;
				const key = attribute.slice(0, attributeSeparator).trim().toLowerCase();
				const rawValue = attribute.slice(attributeSeparator + 1).trim();
				if (key === "max-age") {
					const maxAge = Number(rawValue);
					if (Number.isFinite(maxAge) && maxAge <= 0) expired = true;
				} else if (key === "expires") {
					const expiresAt = Date.parse(rawValue);
					if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) expired = true;
				}
			}
			if (expired) {
				this.cookies.delete(name);
			} else {
				this.cookies.set(name, value);
			}
		}
	}

	private async request<T>(
		method: string,
		url: string,
		timeoutMs: number,
		initFactory: () => RequestInit,
		read: (res: Response, signal: AbortSignal | undefined) => Promise<T>,
	): Promise<T> {
		let delayMs = this.retryBaseDelayMs;
		const maxAttempts = Math.max(1, this.maxAttempts);
		const displayUrl = redactUrlForMessage(url);
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			let signal: AbortSignal | undefined;
			let res: Response;
			try {
				const init = initFactory();
				const headers = new Headers(init.headers);
				const cookie = this.cookieHeader();
				if (cookie) headers.set("Cookie", cookie);
				signal = AbortSignal.timeout(timeoutMs);
				res = await this.fetchImpl(url, { ...init, headers, signal });
			} catch (error) {
				const timedOut = isTimeoutOrAbortError(error, signal);
				if (attempt >= maxAttempts) {
					if (timedOut) {
						throw new OverleafApiError(`${method} ${displayUrl} timed out`, "timeout", true);
					}
					throw new OverleafApiError(`${method} ${displayUrl} connection failed`, "network", true);
				}
				await this.sleep((delayMs / 1000 + this.random() * 0.4) * 1000);
				delayMs = Math.min(delayMs * 2, this.retryMaxDelayMs);
				continue;
			}
			this.updateCookies(res);
			const classification = classifyHttpStatus(res.status);
			if (classification.retryable && attempt < maxAttempts) {
				let waitSeconds = delayMs / 1000;
				const retryAfter = res.headers.get("Retry-After");
				if (retryAfter !== null && retryAfter.trim() !== "") {
					const parsed = Number(retryAfter);
					if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 3600) {
						waitSeconds = Math.min(Math.max(parsed, 0.1), this.retryAfterCapMs / 1000);
					}
				}
				await this.sleep((waitSeconds + this.random() * 0.4) * 1000);
				delayMs = Math.min(delayMs * 2, this.retryMaxDelayMs);
				continue;
			}
			try {
				return await read(res, signal);
			} catch (error) {
				if (error instanceof OverleafApiError) throw error;
				const timedOut = isTimeoutOrAbortError(error, signal);
				if (attempt >= maxAttempts) {
					if (timedOut) {
						throw new OverleafApiError(`${method} ${displayUrl} timed out`, "timeout", true);
					}
					throw new OverleafApiError(`${method} ${displayUrl} connection failed`, "network", true);
				}
				await this.sleep((delayMs / 1000 + this.random() * 0.4) * 1000);
				delayMs = Math.min(delayMs * 2, this.retryMaxDelayMs);
			}
		}
		throw new OverleafApiError(`${method} ${displayUrl} failed after ${maxAttempts} attempts`, "network", true);
	}

	private assertNotLoginRedirect(res: Response): void {
		const raw = res.url ?? "";
		if (!raw) return;
		let pathname: string;
		try {
			pathname = new URL(raw).pathname;
		} catch {
			return;
		}
		if (pathname.replace(/\/+$/, "").endsWith("/login")) {
			throw new OverleafAuthError("session invalid or expired — redirected to login", "auth_expired");
		}
	}

	private expectOk(res: Response, what: string): void {
		if (res.status >= 200 && res.status < 300) return;
		const { errorCode, retryable } = classifyHttpStatus(res.status);
		if (errorCode === "auth_expired") {
			throw new OverleafAuthError(`${what}: session invalid or expired`, "auth_expired");
		}
		if (errorCode === "forbidden") {
			throw new OverleafAuthError(`${what}: forbidden (HTTP 403)`, "forbidden");
		}
		throw new OverleafApiError(`${what} failed: HTTP ${res.status}`, errorCode, retryable);
	}

	private async ensureCsrf(): Promise<string> {
		if (this.csrf) return this.csrf;
		const html = await this.request(
			"GET",
			`${this.baseUrl}/project`,
			this.timeouts.dashboardMs,
			() => ({ method: "GET" }),
			async (res) => {
				this.assertNotLoginRedirect(res);
				this.expectOk(res, "dashboard");
				return res.text();
			},
		);
		const token = extractCsrfToken(html);
		if (!token) {
			throw new OverleafAuthError("could not find ol-csrfToken on dashboard — session invalid?", "auth_expired");
		}
		this.csrf = token;
		return token;
	}

	async downloadZip(projectId: string): Promise<Buffer> {
		const url = `${this.baseUrl}/project/${projectId}/download/zip`;
		return this.request(
			"GET",
			url,
			this.timeouts.downloadMs,
			() => ({ method: "GET" }),
			async (res) => {
				this.assertNotLoginRedirect(res);
				this.expectOk(res, "download zip");
				return Buffer.from(await res.arrayBuffer());
			},
		);
	}

	async uploadFile(
		projectId: string,
		folderId: string,
		fileName: string,
		content: Buffer,
		mimeType: string,
		relativePath?: string,
	): Promise<void> {
		const csrf = await this.ensureCsrf();
		const query = new URLSearchParams({ folder_id: folderId, _csrf: csrf });
		const url = `${this.baseUrl}/project/${projectId}/upload?${query.toString()}`;
		const initFactory = (): RequestInit => {
			const form = new FormData();
			form.append("targetFolderId", folderId);
			form.append("name", fileName);
			form.append("type", mimeType);
			if (relativePath) form.append("relativePath", relativePath);
			const blob = new Blob([new Uint8Array(content)], { type: mimeType });
			form.append("qqfile", blob, fileName);
			return { method: "POST", body: form };
		};
		await this.request("POST", url, this.timeouts.uploadMs, initFactory, async (res) => {
			this.assertNotLoginRedirect(res);
			if (res.status === 422) {
				const text = await res.text();
				let payload: unknown = null;
				try {
					payload = JSON.parse(text);
				} catch {
					payload = null;
				}
				if (
					payload !== null &&
					typeof payload === "object" &&
					(payload as { error?: unknown }).error === "folder_not_found"
				) {
					throw new OverleafApiError(`upload ${fileName} failed: folder not found`, "not_found", false);
				}
				throw new OverleafApiError(`upload ${fileName} failed: HTTP 422`, "unprocessable", false);
			}
			this.expectOk(res, `upload ${fileName}`);
			const text = await res.text();
			let payload: unknown;
			try {
				payload = JSON.parse(text);
			} catch {
				throw new OverleafApiError(`upload ${fileName}: invalid JSON payload`, "payload", false);
			}
			if (payload !== null && typeof payload === "object" && (payload as { success?: unknown }).success === false) {
				throw new OverleafApiError(`upload ${fileName}: rejected by server`, "payload", false);
			}
		});
	}

	async getRootFolderId(projectId: string): Promise<string> {
		const handshakeUrl = `${this.baseUrl}/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
		const text = await this.request(
			"GET",
			handshakeUrl,
			this.timeouts.handshakeMs,
			() => ({ method: "GET" }),
			async (res) => {
				this.assertNotLoginRedirect(res);
				this.expectOk(res, "socket handshake");
				return res.text();
			},
		);
		const sid = text.split(":")[0] ?? "";
		if (!sid) {
			throw new OverleafApiError("socket handshake returned no sid");
		}
		const wsBase = this.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
		const wsUrl = `${wsBase}/socket.io/1/websocket/${sid}?projectId=${projectId}`;
		const cookieHeader = this.cookieHeader();
		let lastError: unknown = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			let socket: OverleafSocket | null = null;
			try {
				socket = await this.openSocket(wsUrl, cookieHeader, this.timeouts.wsMs);
				for (let index = 0; index < 6; index++) {
					const frame = await socket.nextMessage(this.timeouts.wsMs);
					if (frame === null) break;
					const rootFolderId = parseRootFolderId(frame);
					if (rootFolderId) return rootFolderId;
				}
			} catch (error) {
				lastError = error;
			} finally {
				if (socket) {
					try {
						socket.close();
					} catch {
						// ignore close failures
					}
				}
			}
			if (attempt === 0) await this.sleep(this.retryBaseDelayMs);
		}
		throw new OverleafApiError(
			`joinProjectResponse did not arrive (root folder id) / ws 断开: ${lastError}`,
			"ws_unreachable",
			true,
		);
	}
}
