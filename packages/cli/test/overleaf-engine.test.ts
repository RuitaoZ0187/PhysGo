import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import { normalizeOverleafSession, overleafClient, writeOverleafSession } from "../src/workflow-overleaf.ts";

const SESSION = "s%3Asynthetic-session2";
const COOKIE_HEADER = `overleaf_session2=${SESSION}`;
const PROJECT = "0123456789abcdef01234567";
const ROOT_FOLDER = "0123456789abcdef01234566";

function sha256(bytes: Buffer | string): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function buildZip(files: Map<string, Buffer> | Record<string, string | Buffer>): Buffer {
	const entries = files instanceof Map ? [...files.entries()] : Object.entries(files).map(([k, v]) => [k, v] as const);
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, value] of entries) {
		const content = Buffer.isBuffer(value) ? value : Buffer.from(value);
		const nameBytes = Buffer.from(name, "utf8");
		const crc = crc32(content) >>> 0;
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(content.length, 18);
		local.writeUInt32LE(content.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		locals.push(local, nameBytes, content);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(content.length, 20);
		central.writeUInt32LE(content.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBytes);
		offset += 30 + nameBytes.length + content.length;
	}
	const centralBuffer = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuffer.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, centralBuffer, eocd]);
}

function wsFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	const header = Buffer.alloc(4);
	header[0] = 0x81;
	header[1] = 126;
	header.writeUInt16BE(payload.length, 2);
	return Buffer.concat([header, payload]);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks);
}

class MockOverleaf {
	readonly projects = new Map<string, { files: Map<string, Buffer>; rootFolderId: string }>();
	readonly cookies: string[] = [];
	readonly uploadsSeen: Array<{
		query: URLSearchParams;
		name?: string;
		targetFolderId?: string;
		type?: string;
		relativePath?: string;
		fileName?: string;
		fileBytes?: Buffer;
		cookie: string;
	}> = [];
	downloads = 0;
	uploads = 0;
	dashboards = 0;
	handshakes = 0;
	mode: {
		downloadStatus?: number;
		downloadRaw?: Buffer;
		destroyDownload?: boolean;
		uploadStatus?: number;
		uploadBody?: string;
		failFirstUpload?: number;
		failDownloadAfter?: number;
		redirectDownload?: boolean;
	} = {};
	private readonly sockets = new Set<Duplex>();
	private readonly server: Server;
	baseUrl = "";

	constructor() {
		this.server = createServer((req, res) => {
			void this.handle(req, res).catch(() => {
				if (!res.headersSent) res.statusCode = 500;
				res.end("PRIVATE_DETAIL");
			});
		});
		this.server.on("upgrade", (req, socket) => this.upgrade(req, socket));
	}

	async start(): Promise<void> {
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		const address = this.server.address();
		if (!address || typeof address === "string") throw new Error("mock server has no port");
		this.baseUrl = `http://127.0.0.1:${address.port}`;
	}

	async close(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	addProject(id: string, files: Record<string, string | Buffer>, rootFolderId = ROOT_FOLDER): void {
		const map = new Map<string, Buffer>();
		for (const [name, value] of Object.entries(files))
			map.set(name, Buffer.isBuffer(value) ? value : Buffer.from(value));
		this.projects.set(id, { files: map, rootFolderId });
	}

	project(id: string) {
		return this.projects.get(id);
	}

	private authorized(req: IncomingMessage): boolean {
		const cookie = String(req.headers.cookie ?? "");
		this.cookies.push(cookie);
		return cookie.includes(COOKIE_HEADER);
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", this.baseUrl);
		if (!this.authorized(req)) {
			res.statusCode = 401;
			res.end("session invalid PRIVATE_DETAIL");
			return;
		}
		const download = /^\/project\/([0-9a-f]{24})\/download\/zip$/.exec(url.pathname);
		if (req.method === "GET" && download) return this.download(req, res, download[1]!);
		if (req.method === "GET" && url.pathname === "/project") return this.dashboard(res);
		if (req.method === "GET" && url.pathname === "/login") {
			res.setHeader("content-type", "text/html");
			res.end("<html><body>login</body></html>");
			return;
		}
		const upload = /^\/project\/([0-9a-f]{24})\/upload$/.exec(url.pathname);
		if (req.method === "POST" && upload) return this.upload(req, res, url, upload[1]!);
		if (req.method === "GET" && url.pathname === "/socket.io/1/") {
			this.handshakes += 1;
			res.setHeader("content-type", "text/plain");
			res.end("synthetic-sid:60000:60000:websocket");
			return;
		}
		res.statusCode = 404;
		res.end("not found");
	}

	private download(req: IncomingMessage, res: ServerResponse, projectId: string): void {
		this.downloads += 1;
		if (this.mode.redirectDownload) {
			res.statusCode = 302;
			res.setHeader("location", "/login");
			res.end();
			return;
		}
		if (this.mode.destroyDownload) {
			req.socket.destroy();
			return;
		}
		if (this.mode.downloadRaw !== undefined) {
			res.setHeader("content-type", "application/zip");
			res.end(this.mode.downloadRaw);
			return;
		}
		if (this.mode.downloadStatus !== undefined) {
			res.statusCode = this.mode.downloadStatus;
			res.end("PRIVATE_DETAIL download");
			return;
		}
		if (this.mode.failDownloadAfter !== undefined && this.downloads > this.mode.failDownloadAfter) {
			res.statusCode = 500;
			res.end("PRIVATE_DETAIL download");
			return;
		}
		const project = this.projects.get(projectId);
		if (!project) {
			res.statusCode = 404;
			res.end("PRIVATE_DETAIL project not found");
			return;
		}
		res.setHeader("content-type", "application/zip");
		res.end(buildZip(project.files));
	}

	private dashboard(res: ServerResponse): void {
		this.dashboards += 1;
		res.setHeader("set-cookie", "GCLB=synthetic-gclb; Path=/");
		res.setHeader("content-type", "text/html");
		res.end('<html><head><meta name="ol-csrfToken" content="synthetic-csrf"></head></html>');
	}

	private async upload(req: IncomingMessage, res: ServerResponse, url: URL, projectId: string): Promise<void> {
		this.uploads += 1;
		const body = await readBody(req);
		const contentType = String(req.headers["content-type"] ?? "");
		const form = await new Request("http://127.0.0.1/", {
			method: "POST",
			headers: { "content-type": contentType },
			body: body as unknown as ConstructorParameters<typeof Response>[0],
		}).formData();
		const text = (name: string) => {
			const value = form.get(name);
			return typeof value === "string" ? value : undefined;
		};
		const file = form.get("qqfile");
		let fileName: string | undefined;
		let fileBytes: Buffer | undefined;
		if (file && typeof file !== "string") {
			fileName = file.name;
			fileBytes = Buffer.from(await file.arrayBuffer());
		}
		this.uploadsSeen.push({
			query: url.searchParams,
			name: text("name"),
			targetFolderId: text("targetFolderId"),
			type: text("type"),
			relativePath: text("relativePath"),
			fileName,
			fileBytes,
			cookie: String(req.headers.cookie ?? ""),
		});
		if (this.mode.failFirstUpload && this.mode.failFirstUpload > 0) {
			this.mode.failFirstUpload -= 1;
			res.statusCode = 500;
			res.end("PRIVATE_DETAIL upload retry");
			return;
		}
		if (this.mode.uploadStatus !== undefined) {
			res.statusCode = this.mode.uploadStatus;
			res.end(this.mode.uploadBody ?? "PRIVATE_DETAIL upload");
			return;
		}
		const project = this.projects.get(projectId);
		if (!project || !fileName || !fileBytes) {
			res.statusCode = 422;
			res.end('{"error":"folder_not_found"}');
			return;
		}
		if (
			url.searchParams.get("_csrf") !== "synthetic-csrf" ||
			url.searchParams.get("folder_id") !== project.rootFolderId ||
			text("targetFolderId") !== project.rootFolderId
		) {
			res.statusCode = 500;
			res.end("missing csrf or folder mismatch");
			return;
		}
		project.files.set(text("relativePath") ?? fileName, fileBytes);
		res.setHeader("content-type", "application/json");
		res.end('{"success":true}');
	}

	private upgrade(req: IncomingMessage, socket: Duplex): void {
		this.sockets.add(socket);
		socket.on("close", () => this.sockets.delete(socket));
		socket.on("error", () => this.sockets.delete(socket));
		const url = new URL(req.url ?? "/", this.baseUrl);
		const projectId = url.searchParams.get("projectId") ?? "";
		const project = this.projects.get(projectId);
		if (
			!project ||
			!String(req.headers.cookie ?? "").includes(COOKIE_HEADER) ||
			!url.pathname.startsWith("/socket.io/1/websocket/synthetic-sid")
		) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		const key = String(req.headers["sec-websocket-key"] ?? "");
		const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		socket.write(
			wsFrame(
				JSON.stringify({
					name: "joinProjectResponse",
					args: [{ rootFolder: [{ _id: project.rootFolderId }] }],
				}),
			),
		);
		setTimeout(() => {
			try {
				socket.end();
			} catch {
				/* already closed */
			}
		}, 100);
	}
}

async function setup(t: TestContext) {
	const mock = new MockOverleaf();
	await mock.start();
	const root = mkdtempSync(join(tmpdir(), "pg-overleaf-engine-"));
	const agentDir = join(root, "agent");
	const tmpDir = join(root, "tmp");
	mkdirSync(agentDir);
	mkdirSync(tmpDir);
	t.after(async () => {
		await mock.close();
		rmSync(root, { recursive: true, force: true });
	});
	return { mock, root, agentDir, tmpDir };
}

function makeClient(agentDir: string, tmpDir: string, mock: MockOverleaf) {
	return overleafClient(agentDir, tmpDir, {
		baseUrl: mock.baseUrl,
		sleep: async () => {},
		random: () => 0,
		timeouts: { downloadMs: 5000, uploadMs: 5000, dashboardMs: 5000, handshakeMs: 5000, wsMs: 5000 },
	});
}

test("Overleaf only uses the private client profile and never launches an interactive login", async (t) => {
	const { mock, agentDir, tmpDir } = await setup(t);
	mock.addProject(PROJECT, { "main.tex": "initial" });
	const client = makeClient(agentDir, tmpDir, mock);
	const input = { projectId: PROJECT };
	assert.equal(client.authStatus, "missing");
	assert.equal((await client.fetchSnapshot(input)).ok, false);
	assert.equal(mock.downloads, 0);
	const store = join(agentDir, "overleaf-session");
	writeFileSync(store, "synthetic", { mode: 0o600 });
	assert.equal(client.authStatus, "invalid");
	assert.equal((await client.fetchSnapshot(input)).ok, false);
	assert.equal(mock.downloads, 0);
	writeFileSync(store, "{}");
	assert.equal(client.authStatus, "invalid");
	writeFileSync(store, JSON.stringify({ cookie: { other: "unrelated" } }));
	assert.equal(client.authStatus, "invalid");
	const invalid = await client.fetchSnapshot(input);
	assert.ok(!invalid.ok);
	assert.equal(invalid.error.details?.reason, "auth_invalid");
	assert.equal(mock.downloads, 0);
	rmSync(store);
	writeFileSync(store, JSON.stringify({ cookie: { overleaf_session2: "synthetic-cli-token" } }), { mode: 0o600 });
	chmodSync(store, 0o644);
	assert.equal(client.authStatus, "invalid");
	rmSync(store);
	const target = join(agentDir, "profile-target");
	writeFileSync(target, JSON.stringify({ cookie: { overleaf_session2: "synthetic-cli-token" } }), { mode: 0o600 });
	symlinkSync(target, store);
	assert.equal(client.authStatus, "invalid");
	rmSync(store);
	linkSync(target, store);
	assert.equal(client.authStatus, "invalid");
	rmSync(store);
	rmSync(target);
	assert.equal(writeOverleafSession(agentDir, SESSION), true);
	assert.equal(client.authStatus, "unverified");
	const ok = await client.fetchSnapshot(input);
	assert.ok(ok.ok);
	assert.equal(mock.downloads, 1);
	assert.match(mock.cookies.at(-1) ?? "", new RegExp(COOKIE_HEADER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.doesNotMatch(JSON.stringify(ok), /synthetic-session2/);
});

test("Overleaf session input writes only the private client profile and rejects invalid values", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pg-session-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = join(root, "overleaf-session");
	assert.equal(normalizeOverleafSession("  overleaf_session2=s%3Asynthetic%3D  "), "s%3Asynthetic%3D");
	for (const bad of ["", "   ", "a b", "line\nbreak", "a".repeat(8193)]) {
		assert.equal(normalizeOverleafSession(bad), undefined);
		assert.equal(writeOverleafSession(root, bad), false);
		assert.equal(existsSync(store), false);
	}
	assert.equal(writeOverleafSession(root, "s%3Afirst"), true);
	const st = statSync(store);
	assert.equal(st.mode & 0o777, 0o600);
	assert.equal(st.nlink, 1);
	assert.equal(readFileSync(store, "utf8"), JSON.stringify({ cookie: { overleaf_session2: "s%3Afirst" }, csrf: "" }));
	assert.equal(overleafClient(root, root).authStatus, "unverified");
	const victim = join(root, "victim");
	writeFileSync(victim, "keep");
	rmSync(store);
	symlinkSync(victim, store);
	assert.equal(writeOverleafSession(root, "overleaf_session2=s%3Asecond"), true);
	assert.equal(readFileSync(victim, "utf8"), "keep");
	assert.equal(lstatSync(store).isSymbolicLink(), false);
	assert.equal(readFileSync(store, "utf8"), JSON.stringify({ cookie: { overleaf_session2: "s%3Asecond" }, csrf: "" }));
	assert.equal(writeOverleafSession(join(root, "missing"), "s%3Athird"), false);
});

test("Overleaf built-in client reads snapshots, uploads binary figures and rejects stale revisions", async (t) => {
	const { mock, agentDir, tmpDir } = await setup(t);
	const baseBytes = Buffer.from([0, 128, 255, 45, 66]);
	mock.addProject(PROJECT, { "main.tex": "initial\n", "figures/base.png": baseBytes });
	assert.equal(writeOverleafSession(agentDir, SESSION), true);
	const client = makeClient(agentDir, tmpDir, mock);
	const initial = await client.fetchSnapshot({ projectId: PROJECT });
	assert.ok(initial.ok);
	assert.equal(mock.downloads, 1);
	const firstRevision = initial.data.revision;
	assert.deepEqual(
		initial.data.files.map((f) => f.path),
		["figures/base.png", "main.tex"],
	);
	const baseFile = initial.data.files.find((f) => f.path === "figures/base.png")!;
	assert.equal(baseFile.content, baseBytes.toString("base64"));
	assert.equal(baseFile.sha256, sha256(baseBytes));
	assert.equal(baseFile.encoding, "base64");

	// Stale baseRevision: remote changed after the snapshot; zero uploads.
	mock.project(PROJECT)!.files.set("main.tex", Buffer.from("collaborator\n"));
	const figure = Buffer.from([1, 2, 3, 254, 255]);
	const staleFiles = [
		{
			path: "figure.png",
			content: figure.toString("base64"),
			encoding: "base64" as const,
			sha256: sha256(figure),
		},
	];
	const conflict = await client.pushFiles({ projectId: PROJECT, baseRevision: firstRevision, files: staleFiles });
	assert.ok(!conflict.ok);
	assert.equal(conflict.error.code, "CONFLICT");
	assert.equal(conflict.outcome, "not_committed");
	assert.equal(mock.uploads, 0);
	assert.equal(mock.project(PROJECT)!.files.has("figure.png"), false);

	const fresh = await client.fetchSnapshot({ projectId: PROJECT });
	assert.ok(fresh.ok);
	const updatedMain = Buffer.from("updated\n");
	const nested = Buffer.from([9, 8, 7, 0, 255]);
	const files = [
		{
			path: "main.tex",
			content: updatedMain.toString("base64"),
			encoding: "base64" as const,
			sha256: sha256(updatedMain),
		},
		{
			path: "figures/new.png",
			content: nested.toString("base64"),
			encoding: "base64" as const,
			sha256: sha256(nested),
		},
	];
	const sent = await client.pushFiles({ projectId: PROJECT, baseRevision: fresh.data.revision, files });
	assert.ok(sent.ok);
	assert.equal(sent.outcome, "committed");
	assert.equal(mock.uploads, 2);
	assert.equal(mock.dashboards, 1);
	assert.equal(mock.handshakes, 1);
	const uploadByPath = new Map(mock.uploadsSeen.map((u) => [u.relativePath ?? u.name ?? "", u]));
	const mainUpload = uploadByPath.get("main.tex")!;
	assert.equal(mainUpload.name, "main.tex");
	assert.equal(mainUpload.fileName, "main.tex");
	assert.equal(mainUpload.type, "text/x-tex");
	assert.equal(mainUpload.relativePath, undefined);
	assert.equal(mainUpload.targetFolderId, ROOT_FOLDER);
	assert.equal(mainUpload.query.get("folder_id"), ROOT_FOLDER);
	assert.equal(mainUpload.query.get("_csrf"), "synthetic-csrf");
	assert.equal(mainUpload.fileBytes?.toString(), "updated\n");
	const nestedUpload = uploadByPath.get("figures/new.png")!;
	assert.equal(nestedUpload.name, "new.png");
	assert.equal(nestedUpload.fileName, "new.png");
	assert.equal(nestedUpload.type, "image/png");
	assert.equal(nestedUpload.relativePath, "figures/new.png");
	assert.deepEqual(nestedUpload.fileBytes, nested);
	for (const upload of mock.uploadsSeen) {
		assert.match(upload.cookie, new RegExp(COOKIE_HEADER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(upload.cookie, /GCLB=synthetic-gclb/);
	}
	assert.doesNotMatch(JSON.stringify(sent), /synthetic-session2/);

	const result = await client.fetchSnapshot({ projectId: PROJECT });
	assert.ok(result.ok);
	assert.equal(result.data.revision, sent.data.revision);
	assert.ok(!result.data.files.some((f) => f.path === "figures/base.png" && f.sha256 !== sha256(baseBytes)));
	assert.equal(result.data.files.find((f) => f.path === "main.tex")!.sha256, sha256(updatedMain));
	assert.equal(result.data.files.find((f) => f.path === "figures/new.png")!.sha256, sha256(nested));
	assert.deepEqual(readdirSync(tmpDir), []);
	assert.equal(existsSync(join(agentDir, ".git")), false);

	const nameOnly = await client.fetchSnapshot({ projectId: "Project name" });
	assert.ok(!nameOnly.ok);
	assert.equal(nameOnly.error.details?.reason, "project_id_mismatch");
});

test("Overleaf built-in client maps auth, network, zip and upload failures without leaking details", async (t) => {
	const { mock, agentDir, tmpDir } = await setup(t);
	mock.addProject(PROJECT, { "main.tex": "initial\n" });
	assert.equal(writeOverleafSession(agentDir, SESSION), true);
	const client = makeClient(agentDir, tmpDir, mock);
	const input = { projectId: PROJECT };
	for (const [status, reason, calls] of [
		[401, "auth_expired", 1],
		[403, "permission_denied", 1],
		[404, "permission_denied", 1],
		[500, "network_error", 4],
	] as const) {
		mock.mode.downloadStatus = status;
		const before = mock.downloads;
		const result = await client.fetchSnapshot(input);
		assert.ok(!result.ok);
		assert.equal(result.error.details?.reason, reason);
		assert.equal(mock.downloads - before, calls);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DETAIL|synthetic-session2/);
	}
	delete mock.mode.downloadStatus;
	mock.mode.redirectDownload = true;
	const beforeRedirect = mock.downloads;
	const redirected = await client.fetchSnapshot(input);
	assert.ok(!redirected.ok);
	assert.equal(redirected.error.details?.reason, "auth_expired");
	assert.equal(mock.downloads - beforeRedirect, 1);
	delete mock.mode.redirectDownload;
	mock.mode.destroyDownload = true;
	const beforeDestroy = mock.downloads;
	const network = await client.fetchSnapshot(input);
	assert.ok(!network.ok);
	assert.equal(network.error.details?.reason, "network_error");
	assert.equal(mock.downloads - beforeDestroy, 4);
	delete mock.mode.destroyDownload;
	mock.mode.downloadRaw = Buffer.from("not-a-real-zip");
	const badZip = await client.fetchSnapshot(input);
	assert.ok(!badZip.ok);
	assert.equal(badZip.error.details?.reason, "incomplete");
	delete mock.mode.downloadRaw;

	const fresh = await client.fetchSnapshot(input);
	assert.ok(fresh.ok);
	const newContent = Buffer.from("new\n");
	const approved = [
		{
			path: "new.tex",
			content: newContent.toString("base64"),
			encoding: "base64" as const,
			sha256: sha256(newContent),
		},
	];
	mock.mode.uploadStatus = 401;
	const unauth = await client.pushFiles({ projectId: PROJECT, baseRevision: fresh.data.revision, files: approved });
	assert.ok(!unauth.ok);
	assert.equal(unauth.outcome, "unknown");
	assert.equal(unauth.error.code, "IO_FAILED");
	assert.equal(unauth.error.details?.reason, "auth_expired");
	assert.equal(mock.uploads, 1);
	assert.equal(mock.project(PROJECT)!.files.has("new.tex"), false);
	assert.doesNotMatch(JSON.stringify(unauth), /PRIVATE_DETAIL|synthetic-session2/);

	mock.mode.uploadStatus = 422;
	mock.mode.uploadBody = '{"error":"folder_not_found"}';
	const missingFolder = await client.pushFiles({
		projectId: PROJECT,
		baseRevision: fresh.data.revision,
		files: approved,
	});
	assert.ok(!missingFolder.ok);
	assert.equal(missingFolder.outcome, "unknown");
	assert.equal(missingFolder.error.code, "IO_FAILED");
	assert.equal(missingFolder.error.details?.reason, "incomplete");
	assert.equal(mock.uploads, 2);
});

test("Overleaf built-in client retries a failed upload with the full multipart body", async (t) => {
	const { mock, agentDir, tmpDir } = await setup(t);
	mock.addProject(PROJECT, { "main.tex": "initial\n" });
	assert.equal(writeOverleafSession(agentDir, SESSION), true);
	const client = makeClient(agentDir, tmpDir, mock);
	const fresh = await client.fetchSnapshot({ projectId: PROJECT });
	assert.ok(fresh.ok);
	const bytes = Buffer.from("A".repeat(2048) + "\n");
	const files = [
		{
			path: "big.tex",
			content: bytes.toString("base64"),
			encoding: "base64" as const,
			sha256: sha256(bytes),
		},
	];
	mock.mode.failFirstUpload = 1;
	const sent = await client.pushFiles({ projectId: PROJECT, baseRevision: fresh.data.revision, files });
	assert.ok(sent.ok);
	assert.equal(sent.outcome, "committed");
	assert.equal(mock.uploads, 2);
	assert.deepEqual(
		mock.uploadsSeen.map((u) => u.fileBytes?.length),
		[bytes.length, bytes.length],
	);
	assert.equal(mock.project(PROJECT)!.files.get("big.tex")?.toString(), bytes.toString());
});

test("Overleaf built-in client keeps pre-upload failures as not_committed", async (t) => {
	const { mock, agentDir, tmpDir } = await setup(t);
	mock.addProject(PROJECT, { "main.tex": "initial\n" });
	assert.equal(writeOverleafSession(agentDir, SESSION), true);
	const client = makeClient(agentDir, tmpDir, mock);
	const initial = await client.fetchSnapshot({ projectId: PROJECT });
	assert.ok(initial.ok);
	// The next push reads the manifest once (ok), then the planning download fails.
	mock.mode.failDownloadAfter = 2;
	const content = Buffer.from("new\n");
	const result = await client.pushFiles({
		projectId: PROJECT,
		baseRevision: initial.data.revision,
		files: [
			{
				path: "new.tex",
				content: content.toString("base64"),
				encoding: "base64",
				sha256: sha256(content),
			},
		],
	});
	assert.ok(!result.ok);
	assert.equal(result.outcome, "not_committed");
	assert.equal(result.error.details?.reason, "network_error");
	assert.equal(mock.uploads, 0);
	assert.equal(mock.project(PROJECT)!.files.has("new.tex"), false);
});
