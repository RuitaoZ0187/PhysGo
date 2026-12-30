import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import {
	classifyHttpStatus,
	OverleafAPI,
	type OverleafApiOptions,
	type OverleafProfile,
	type OverleafSocket,
	parseRootFolderId,
} from "../src/overleaf/api.ts";
import { OverleafApiError, OverleafAuthError } from "../src/overleaf/errors.ts";

const BASE = "https://ol.test";
const PROJECT_ID = "a".repeat(24);
const FOLDER_ID = "b".repeat(24);
const ROOT_ID = "0123456789abcdef01234567";

interface FetchCall {
	url: string;
	init: RequestInit;
	headers: Headers;
}

type ScriptStep = Response | Error | ((call: FetchCall) => Response | Promise<Response>);

function createClient(
	responses: ScriptStep[],
	options: { profile?: Partial<OverleafProfile>; apiOptions?: OverleafApiOptions } = {},
) {
	const calls: FetchCall[] = [];
	const sleeps: number[] = [];
	let index = 0;
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const call: FetchCall = { url, init: init ?? {}, headers: new Headers(init?.headers) };
		calls.push(call);
		const step = responses[Math.min(index, responses.length - 1)];
		index++;
		if (step === undefined) throw new Error("test script exhausted");
		if (step instanceof Error) throw step;
		if (typeof step === "function") return await step(call);
		return step;
	};
	const api = new OverleafAPI(
		{ cookie: { k: "v" }, csrf: "csrf-token", ...options.profile },
		{
			baseUrl: BASE,
			fetchImpl,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			random: () => 0,
			...options.apiOptions,
		},
	);
	return { api, calls, sleeps };
}

function jsonResponse(
	body: unknown,
	options: { status?: number; url?: string; headers?: Headers | Record<string, string> } = {},
): Response {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const res = new Response(text, { status: options.status ?? 200, headers: options.headers });
	if (options.url) {
		Object.defineProperty(res, "url", { value: options.url, configurable: true });
	}
	return res;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected promise to reject");
}

function assertApiError(error: unknown, errorCode: string, retryable: boolean): OverleafApiError {
	assert.ok(error instanceof OverleafApiError, `expected OverleafApiError, got ${String(error)}`);
	assert.equal(error.errorCode, errorCode);
	assert.equal(error.retryable, retryable);
	return error;
}

function makeFakeSocket(frames: Array<string | null | Error>, onClose: () => void): OverleafSocket {
	let index = 0;
	return {
		async nextMessage() {
			const frame = frames[Math.min(index, frames.length - 1)];
			index++;
			if (frame instanceof Error) throw frame;
			return frame ?? null;
		},
		close() {
			onClose();
		},
	};
}

function buildServerFrame(opcode: number, payload: Buffer, fin = true): Buffer {
	const first = (fin ? 0x80 : 0x00) | opcode;
	const length = payload.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([first, length]);
	} else if (length < 65536) {
		header = Buffer.alloc(4);
		header[0] = first;
		header[1] = 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = first;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([header, payload]);
}

test("classifyHttpStatus maps the full taxonomy", () => {
	const cases: Array<[number, string, boolean]> = [
		[200, "http_200", false],
		[401, "auth_expired", false],
		[403, "forbidden", false],
		[404, "not_found", false],
		[409, "conflict", false],
		[422, "unprocessable", false],
		[429, "rate_limited", true],
		[500, "server_error", true],
		[503, "server_error", true],
		[418, "http_418", false],
	];
	for (const [status, errorCode, retryable] of cases) {
		assert.deepEqual(classifyHttpStatus(status), { errorCode, retryable }, `status ${status}`);
	}
});

test("parseRootFolderId extracts the root folder id", () => {
	const frame = `42:["joinProjectResponse",{"project":{"rootFolder":[{"_id":"${ROOT_ID}"}]}}]`;
	assert.equal(parseRootFolderId(frame), ROOT_ID);
	assert.equal(parseRootFolderId("5:1::"), null);
	assert.equal(parseRootFolderId('"rootFolder":[{"_id":"short"}]'), null);
});

test("429 with Retry-After=2 sleeps then succeeds", async () => {
	const { api, calls, sleeps } = createClient([
		new Response("busy", { status: 429, headers: { "Retry-After": "2" } }),
		new Response(Buffer.from("zipdata"), { status: 200 }),
	]);
	const data = await api.downloadZip(PROJECT_ID);
	assert.equal(data.toString(), "zipdata");
	assert.equal(calls.length, 2);
	assert.equal(sleeps.length, 1);
	const sleep = sleeps[0] ?? -1;
	assert.ok(sleep >= 2000 && sleep < 2400, `unexpected sleep ${sleep}`);
});

test("Retry-After=NaN is ignored and backoff is used", async () => {
	const { api, calls, sleeps } = createClient([
		new Response("", { status: 429, headers: { "Retry-After": "NaN" } }),
		new Response("", { status: 500 }),
		new Response("", { status: 500 }),
		new Response("", { status: 500 }),
	]);
	const error = assertApiError(await rejection(api.downloadZip(PROJECT_ID)), "server_error", true);
	assert.match(error.message, /HTTP 500/);
	assert.equal(calls.length, 4);
	assert.equal(sleeps.length, 3);
	assert.equal(sleeps[0], 800);
	assert.equal(sleeps[1], 1600);
	assert.equal(sleeps[2], 3200);
});

test("500 x4 exhausts attempts and surfaces server_error", async () => {
	const { api, calls, sleeps } = createClient([
		new Response("", { status: 500 }),
		new Response("", { status: 500 }),
		new Response("", { status: 500 }),
		new Response("", { status: 500 }),
	]);
	assertApiError(await rejection(api.downloadZip(PROJECT_ID)), "server_error", true);
	assert.equal(calls.length, 4);
	assert.equal(sleeps.length, 3);
});

test("timeout errors exhaust attempts and surface timeout", async () => {
	const timeoutError = new Error("timed out");
	timeoutError.name = "TimeoutError";
	const { api, calls, sleeps } = createClient([timeoutError, timeoutError, timeoutError, timeoutError]);
	const error = assertApiError(await rejection(api.downloadZip(PROJECT_ID)), "timeout", true);
	assert.match(error.message, /GET .*\/download\/zip timed out/);
	assert.equal(calls.length, 4);
	assert.equal(sleeps.length, 3);
	assert.equal(sleeps[0], 800);
});

test("connection errors exhaust attempts and surface network", async () => {
	const networkError = new TypeError("fetch failed");
	const { api, calls, sleeps } = createClient([networkError, networkError, networkError, networkError]);
	const error = assertApiError(await rejection(api.downloadZip(PROJECT_ID)), "network", true);
	assert.match(error.message, /connection failed/);
	assert.equal(calls.length, 4);
	assert.equal(sleeps.length, 3);
});

test("404 is not retried and surfaces not_found", async () => {
	const { api, calls, sleeps } = createClient([new Response("", { status: 404 })]);
	assertApiError(await rejection(api.downloadZip(PROJECT_ID)), "not_found", false);
	assert.equal(calls.length, 1);
	assert.equal(sleeps.length, 0);
});

test("cookie jar sends profile cookies, applies Set-Cookie updates, and deletes Max-Age=0", async () => {
	const { api, calls } = createClient(
		[
			(call) => {
				assert.equal(call.headers.get("cookie"), "k=v; z=old");
				const headers = new Headers();
				headers.append("set-cookie", "a=1; Path=/; HttpOnly");
				headers.append("set-cookie", "z=2; Max-Age=0");
				return new Response("", { status: 500, headers });
			},
			(call) => {
				const cookie = call.headers.get("cookie") ?? "";
				assert.match(cookie, /(^|; )k=v(; |$)/);
				assert.match(cookie, /(^|; )a=1(; |$)/);
				assert.ok(!cookie.includes("z=old"));
				return new Response(Buffer.from("ok"), { status: 200 });
			},
		],
		{ profile: { cookie: { k: "v", z: "old" } } },
	);
	const data = await api.downloadZip(PROJECT_ID);
	assert.equal(data.toString(), "ok");
	assert.equal(calls.length, 2);
});

test("auth error messages do not leak cookies or response bodies", async () => {
	const { api } = createClient([new Response("body-with-session-secret", { status: 401 })], {
		profile: { cookie: { session: "top-secret-cookie" } },
	});
	const error = await rejection(api.downloadZip(PROJECT_ID));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.ok(!error.message.includes("top-secret-cookie"));
	assert.ok(!error.message.includes("body-with-session-secret"));
});

test("dashboard 401 raises auth_expired", async () => {
	const { api, calls } = createClient([new Response("", { status: 401 })], { profile: { csrf: "" } });
	const error = await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex"));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url, `${BASE}/project`);
});

test("dashboard 403 raises forbidden", async () => {
	const { api, calls } = createClient([new Response("", { status: 403 })], { profile: { csrf: "" } });
	const error = await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex"));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "forbidden");
	assert.match(error.message, /forbidden \(HTTP 403\)/);
	assert.equal(calls.length, 1);
});

test("dashboard redirect to /login raises auth_expired", async () => {
	const { api, calls } = createClient([jsonResponse("", { status: 200, url: `${BASE}/login` })], {
		profile: { csrf: "" },
	});
	const error = await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex"));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.match(error.message, /redirected to login/);
	assert.equal(calls.length, 1);
});

test("CSRF token parsing supports attribute order and both quote styles", async (t) => {
	const cases = [
		{
			name: "name then content with double quotes",
			html: '<html><head><meta name="ol-csrfToken" content="tok-normal"></head></html>',
			token: "tok-normal",
		},
		{
			name: "content then name with single quotes",
			html: "<html><head><meta content='tok-reversed' name='ol-csrfToken'></head></html>",
			token: "tok-reversed",
		},
		{
			name: "extra attributes mixed quotes",
			html: `<meta id="m1" content="tok-mixed" name='ol-csrfToken' data-x="1">`,
			token: "tok-mixed",
		},
	];
	for (const item of cases) {
		await t.test(item.name, async () => {
			const { api, calls } = createClient([jsonResponse(item.html), jsonResponse({ success: true })], {
				profile: { csrf: "" },
			});
			await api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex");
			assert.equal(calls.length, 2);
			const uploadUrl = new URL(calls[1]?.url ?? "");
			assert.equal(uploadUrl.searchParams.get("_csrf"), item.token);
		});
	}
});

test("missing CSRF token raises auth_expired and does not upload", async () => {
	const { api, calls } = createClient(
		[jsonResponse('<meta name="other" content="x"><meta content="y" name="not-csrf">')],
		{ profile: { csrf: "" } },
	);
	const error = await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex"));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.match(error.message, /could not find ol-csrfToken/);
	assert.equal(calls.length, 1);
});

test("profile csrf skips dashboard fetch", async () => {
	const { api, calls } = createClient([jsonResponse({ success: true })], { profile: { csrf: "pre-token" } });
	await api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/x-tex");
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url.startsWith(`${BASE}/project/${PROJECT_ID}/upload?`), true);
	const url = new URL(calls[0]?.url ?? "");
	assert.equal(url.searchParams.get("_csrf"), "pre-token");
});

test("upload request carries query params and multipart fields", async () => {
	const content = Buffer.from("hello overleaf", "utf8");
	let inspected = false;
	const { api, calls } = createClient([
		async (call) => {
			const url = new URL(call.url);
			assert.equal(`${url.origin}${url.pathname}`, `${BASE}/project/${PROJECT_ID}/upload`);
			assert.equal(url.searchParams.get("folder_id"), FOLDER_ID);
			assert.equal(url.searchParams.get("_csrf"), "csrf-token");
			assert.equal(call.init.method, "POST");
			const form = call.init.body;
			assert.ok(form instanceof FormData);
			assert.equal(form.get("targetFolderId"), FOLDER_ID);
			assert.equal(form.get("name"), "sub/a.tex");
			assert.equal(form.get("type"), "application/x-tex");
			assert.equal(form.get("relativePath"), "sub/a.tex");
			const qqfile = form.get("qqfile");
			assert.ok(qqfile instanceof File);
			assert.equal(qqfile.name, "sub/a.tex");
			assert.equal(qqfile.type, "application/x-tex");
			const bytes = Buffer.from(await qqfile.arrayBuffer());
			assert.equal(bytes.toString("utf8"), "hello overleaf");
			inspected = true;
			return jsonResponse({ success: true });
		},
	]);
	await api.uploadFile(PROJECT_ID, FOLDER_ID, "sub/a.tex", content, "application/x-tex", "sub/a.tex");
	assert.equal(inspected, true);
	assert.equal(calls.length, 1);
});

test("upload without relativePath omits the relativePath field", async () => {
	const { api } = createClient([
		(call) => {
			const form = call.init.body;
			assert.ok(form instanceof FormData);
			assert.equal(form.has("relativePath"), false);
			const qqfile = form.get("qqfile");
			assert.ok(qqfile instanceof File);
			assert.equal(qqfile.name, "a.tex");
			return jsonResponse({ success: true });
		},
	]);
	await api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "application/octet-stream");
});

test("upload 200 success:false raises payload", async () => {
	const { api, calls } = createClient([jsonResponse({ success: false })]);
	const error = assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"payload",
		false,
	);
	assert.match(error.message, /rejected by server/);
	assert.equal(calls.length, 1);
});

test("upload non-JSON 200 response raises payload", async () => {
	const { api } = createClient([jsonResponse("<html>nope</html>")]);
	const error = assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"payload",
		false,
	);
	assert.match(error.message, /invalid JSON payload/);
});

test("upload 422 folder_not_found preserves not_found", async () => {
	const { api, calls } = createClient([jsonResponse({ error: "folder_not_found" }, { status: 422 })]);
	const error = assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"not_found",
		false,
	);
	assert.match(error.message, /folder not found/);
	assert.equal(calls.length, 1);
});

test("upload other 422 raises unprocessable", async () => {
	const { api, calls } = createClient([jsonResponse({ error: "something_else" }, { status: 422 })]);
	const error = assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"unprocessable",
		false,
	);
	assert.match(error.message, /HTTP 422/);
	assert.equal(calls.length, 1);
});

test("upload 401 raises auth_expired with a single call", async () => {
	const { api, calls, sleeps } = createClient([new Response("", { status: 401 })]);
	const error = await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain"));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.equal(error.message, "upload a.tex: session invalid or expired");
	assert.equal(calls.length, 1);
	assert.equal(sleeps.length, 0);
});

test("upload 409 raises conflict", async () => {
	const { api, calls } = createClient([new Response("", { status: 409 })]);
	assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"conflict",
		false,
	);
	assert.equal(calls.length, 1);
});

test("upload retry rebuilds FormData with the complete qqfile payload", async () => {
	const payload = Buffer.alloc(2500, 65);
	const seenSizes: number[] = [];
	const seenForms = new Set<FormData>();
	const record = async (call: FetchCall): Promise<void> => {
		const form = call.init.body;
		assert.ok(form instanceof FormData);
		seenForms.add(form);
		const qqfile = form.get("qqfile");
		assert.ok(qqfile instanceof Blob);
		seenSizes.push(qqfile.size);
		const bytes = Buffer.from(await qqfile.arrayBuffer());
		assert.equal(bytes.length, payload.length);
		assert.equal(bytes[0], 65);
		assert.equal(bytes[bytes.length - 1], 65);
	};
	const { api, calls, sleeps } = createClient([
		async (call) => {
			await record(call);
			return new Response("", { status: 500 });
		},
		async (call) => {
			await record(call);
			return jsonResponse({ success: true });
		},
	]);
	await api.uploadFile(PROJECT_ID, FOLDER_ID, "big.tex", payload, "application/x-tex");
	assert.equal(calls.length, 2);
	assert.equal(sleeps.length, 1);
	assert.equal(sleeps[0], 800);
	assert.deepEqual(seenSizes, [payload.length, payload.length]);
	assert.equal(seenForms.size, 2);
});

test("upload timeout retries and does not leak csrf token in the error", async () => {
	const timeoutError = new Error("timed out");
	timeoutError.name = "TimeoutError";
	const { api, calls, sleeps } = createClient([timeoutError, timeoutError, timeoutError, timeoutError], {
		profile: { csrf: "secret-csrf-token" },
	});
	const error = assertApiError(
		await rejection(api.uploadFile(PROJECT_ID, FOLDER_ID, "a.tex", Buffer.from("x"), "text/plain")),
		"timeout",
		true,
	);
	assert.ok(!error.message.includes("secret-csrf-token"));
	assert.equal(calls.length, 4);
	assert.equal(sleeps.length, 3);
});

test("getRootFolderId handshake, ws url, cookie header, root folder parse and close", async () => {
	const opened: Array<{ url: string; cookieHeader: string; timeoutMs: number }> = [];
	let closeCalls = 0;
	let messageCalls = 0;
	const frame = `42:["joinProjectResponse",{"project":{"rootFolder":[{"_id":"${ROOT_ID}"}]}}]`;
	const handshakeHeaders = new Headers();
	handshakeHeaders.append("set-cookie", "wsid=abc; Path=/");
	const { api, calls, sleeps } = createClient(
		[new Response("sid123:1:2:3:4:5", { status: 200, headers: handshakeHeaders })],
		{
			apiOptions: {
				baseUrl: "https://ol.test",
				timeouts: { wsMs: 12345 },
				openSocket: async (url, cookieHeader, timeoutMs) => {
					opened.push({ url, cookieHeader, timeoutMs });
					return {
						async nextMessage() {
							messageCalls++;
							return messageCalls === 1 ? "5:1::" : frame;
						},
						close() {
							closeCalls++;
						},
					};
				},
			},
		},
	);
	const id = await api.getRootFolderId(PROJECT_ID);
	assert.equal(id, ROOT_ID);
	assert.equal(closeCalls, 1);
	assert.equal(messageCalls, 2);
	assert.equal(sleeps.length, 0);
	assert.equal(calls.length, 1);
	const handshakeUrl = calls[0]?.url ?? "";
	assert.ok(handshakeUrl.startsWith(`${BASE}/socket.io/1/?projectId=${PROJECT_ID}&t=`));
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, `wss://ol.test/socket.io/1/websocket/sid123?projectId=${PROJECT_ID}`);
	assert.equal(opened[0]?.cookieHeader, "k=v; wsid=abc");
	assert.equal(opened[0]?.timeoutMs, 12345);
});

test("getRootFolderId socket failures retry twice and surface ws_unreachable", async () => {
	let openCalls = 0;
	let closeCalls = 0;
	const { api, sleeps } = createClient([new Response("sid:1:2", { status: 200 })], {
		apiOptions: {
			openSocket: async () => {
				openCalls++;
				return makeFakeSocket([new Error("boom")], () => {
					closeCalls++;
				});
			},
		},
	});
	const error = assertApiError(await rejection(api.getRootFolderId(PROJECT_ID)), "ws_unreachable", true);
	assert.match(error.message, /joinProjectResponse did not arrive \(root folder id\) \/ ws 断开: Error: boom/);
	assert.equal(openCalls, 2);
	assert.equal(closeCalls, 2);
	assert.equal(sleeps.length, 1);
	assert.equal(sleeps[0], 800);
});

test("getRootFolderId retries when the socket closes without a frame", async () => {
	let openCalls = 0;
	let closeCalls = 0;
	const { api, sleeps } = createClient([() => new Response("sid:1:2", { status: 200 })], {
		apiOptions: {
			openSocket: async () => {
				openCalls++;
				return makeFakeSocket([null], () => {
					closeCalls++;
				});
			},
		},
	});
	assertApiError(await rejection(api.getRootFolderId(PROJECT_ID)), "ws_unreachable", true);
	assert.equal(openCalls, 2);
	assert.equal(closeCalls, 2);
	assert.equal(sleeps.length, 1);
});

test("getRootFolderId handshake empty sid raises unknown error without opening ws", async () => {
	let openCalls = 0;
	const { api, calls } = createClient([new Response(":1:2:3", { status: 200 })], {
		apiOptions: {
			openSocket: async () => {
				openCalls++;
				return makeFakeSocket([null], () => {});
			},
		},
	});
	const error = assertApiError(await rejection(api.getRootFolderId(PROJECT_ID)), "unknown", false);
	assert.match(error.message, /socket handshake returned no sid/);
	assert.equal(openCalls, 0);
	assert.equal(calls.length, 1);
});

test("getRootFolderId handshake 401 raises auth_expired", async () => {
	const { api, calls } = createClient([new Response("", { status: 401 })]);
	const error = await rejection(api.getRootFolderId(PROJECT_ID));
	assert.ok(error instanceof OverleafAuthError);
	assert.equal(error.errorCode, "auth_expired");
	assert.match(error.message, /socket handshake: session invalid or expired/);
	assert.equal(calls.length, 1);
});

test("builtin socket completes loopback handshake and reassembles fragmented frame", async (t) => {
	const rootId = "abcdefabcdefabcdefabcdef";
	const frameText = `42:["joinProjectResponse",{"project":{"pad":"${"x".repeat(80)}","rootFolder":[{"_id":"${rootId}"}]}}]`;
	const payload = Buffer.from(frameText, "utf8");
	assert.ok(payload.length > 125, "frame payload should exercise 16-bit length");
	const splitAt = Math.floor(payload.length / 2);
	const frameBytes = Buffer.concat([
		buildServerFrame(0x1, payload.subarray(0, splitAt), false),
		buildServerFrame(0x0, payload.subarray(splitAt), true),
	]);
	const connections: Socket[] = [];
	const requests: string[] = [];
	const server = createServer((socket) => {
		connections.push(socket);
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk.toString("latin1");
			const end = received.indexOf("\r\n\r\n");
			if (end < 0) return;
			requests.push(received.slice(0, end));
			const key = /Sec-WebSocket-Key: ([^\r\n]+)\r\n/i.exec(received)?.[1]?.trim() ?? "";
			const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			const cut = Math.floor(frameBytes.length / 3);
			socket.write(frameBytes.subarray(0, cut));
			setTimeout(() => {
				if (!socket.destroyed) socket.write(frameBytes.subarray(cut));
			}, 5);
		});
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const socket of connections) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	const port = address.port;
	const { api, calls } = createClient([new Response("sid42:1:2", { status: 200 })], {
		apiOptions: { baseUrl: `http://127.0.0.1:${port}`, timeouts: { wsMs: 2000, handshakeMs: 2000 } },
	});
	const id = await api.getRootFolderId("b".repeat(24));
	assert.equal(id, rootId);
	assert.equal(calls.length, 1);
	const requestText = requests[0] ?? "";
	assert.match(requestText, /^GET \/socket\.io\/1\/websocket\/sid42\?projectId=b{24} HTTP\/1\.1/);
	assert.match(requestText, /Upgrade: websocket/);
	assert.match(requestText, /Sec-WebSocket-Version: 13/);
	assert.match(requestText, /Sec-WebSocket-Key: /);
	assert.match(requestText, /Cookie: k=v/);
});

test("builtin socket rejects non-101 handshake and retries twice", async (t) => {
	const connections: Socket[] = [];
	const server = createServer((socket) => {
		connections.push(socket);
		socket.on("data", () => {
			socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
			socket.end();
		});
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const socket of connections) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	const port = address.port;
	const { api, sleeps } = createClient([() => new Response("sid1:1:2", { status: 200 })], {
		apiOptions: {
			baseUrl: `http://127.0.0.1:${port}`,
			timeouts: { wsMs: 2000, handshakeMs: 2000 },
		},
	});
	assertApiError(await rejection(api.getRootFolderId("c".repeat(24))), "ws_unreachable", true);
	assert.equal(connections.length, 2);
	assert.equal(sleeps.length, 1);
});

test("builtin socket rejects an invalid Sec-WebSocket-Accept and retries twice", async (t) => {
	const connections: Socket[] = [];
	const server = createServer((socket) => {
		connections.push(socket);
		socket.on("data", () => {
			socket.write(
				"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: invalid\r\n\r\n",
			);
		});
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const socket of connections) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	const port = address.port;
	const { api, sleeps } = createClient([() => new Response("sid1:1:2", { status: 200 })], {
		apiOptions: {
			baseUrl: `http://127.0.0.1:${port}`,
			timeouts: { wsMs: 2000, handshakeMs: 2000 },
		},
	});
	assertApiError(await rejection(api.getRootFolderId("d".repeat(24))), "ws_unreachable", true);
	assert.equal(connections.length, 2);
	assert.equal(sleeps.length, 1);
});

test("download and handshake redirects to /login raise auth_expired", async () => {
	const { api: downloadApi, calls: downloadCalls } = createClient([
		jsonResponse("<html>login</html>", { status: 200, url: `${BASE}/login` }),
	]);
	const downloadError = await rejection(downloadApi.downloadZip(PROJECT_ID));
	assert.ok(downloadError instanceof OverleafAuthError);
	assert.equal(downloadError.errorCode, "auth_expired");
	assert.equal(downloadCalls.length, 1);
	const { api: handshakeApi, calls: handshakeCalls } = createClient([
		jsonResponse("<html>login</html>", { status: 200, url: `${BASE}/login?next=1` }),
	]);
	const handshakeError = await rejection(handshakeApi.getRootFolderId(PROJECT_ID));
	assert.ok(handshakeError instanceof OverleafAuthError);
	assert.equal(handshakeError.errorCode, "auth_expired");
	assert.equal(handshakeCalls.length, 1);
});

test("download retries when the response body stream fails", async () => {
	const broken = () =>
		new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array([1]));
					controller.error(new Error("stream broken"));
				},
			}),
			{ status: 200 },
		);
	const { api, calls, sleeps } = createClient([broken, () => new Response(Buffer.from("zipdata"), { status: 200 })]);
	const data = await api.downloadZip(PROJECT_ID);
	assert.equal(data.toString(), "zipdata");
	assert.equal(calls.length, 2);
	assert.equal(sleeps.length, 1);
});
