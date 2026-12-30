import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import type { FeatureContext, ToolRegistration } from "@physgo/contracts";
import {
	CONFIG_FILE_NAME,
	classifyIpAddress,
	createPinnedFetch,
	createResearchTools,
	createWebResearchFeature,
	createWebServices,
	domainAllowed,
	getWebConfigPath,
	loadWebConfig,
	UNTRUSTED_NOTICE,
	validateUrlSyntax,
	validateWebConfig,
	type WebConfig,
	WebError,
} from "../src/index.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../../.tmp/web-research-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture(prefix = "web-") {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const agent = path.join(base, "agent");
	const workspace = path.join(base, "workspace");
	mkdirSync(agent, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	return { base, agent, workspace, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const MINIMAL_PDF = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 12 Tf 20 100 Td (Hello PDF Integration) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF
`;

const ARXIV_FEED = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2301.12345v2</id>
    <title>Test Paper</title>
    <summary>This is an arXiv abstract for the synthetic test paper.</summary>
    <published>2024-01-01T00:00:00Z</published>
    <author><name>A. Author</name></author>
    <arxiv:doi>10.1038/nature14539</arxiv:doi>
    <link href="http://arxiv.org/abs/2301.12345v2" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/2301.12345v2" rel="related" type="application/pdf"/>
  </entry>
</feed>`;

function response(body: string | Buffer, type: string, status = 200) {
	return new Response(body as ConstructorParameters<typeof Response>[0], {
		status,
		headers: type ? { "content-type": type } : {},
	});
}

function fakeDns() {
	return async () => [{ address: "93.184.216.34", family: 4 }];
}

function baseLimits(maxWebBytes = 200 * 1024) {
	return {
		timeoutMs: 2000,
		maxWebBytes,
		maxSearchBytes: 200 * 1024,
		maxPaperBytes: 200 * 1024,
		maxTextChars: 10000,
		maxRedirects: 2,
		maxSearchLimit: 20,
	};
}

function makePdfBashCtx(outputText: string) {
	const calls: Array<{ name: string; args: unknown }> = [];
	return {
		calls,
		ctx: {
			executeTool: async (name: string, args: Record<string, unknown>) => {
				calls.push({ name, args });
				if (name !== "bash")
					return { isError: true, result: { content: [{ type: "text", text: "unexpected tool" }] } };
				const command = typeof args?.command === "string" ? args.command : "";
				const match = /^\/usr\/bin\/pdftotext '([^']+)' '([^']+)'$/.exec(command);
				if (!match) return { isError: true, result: { content: [{ type: "text", text: "unexpected command" }] } };
				writeFileSync(match[2]!, outputText);
				return { isError: false, result: { content: [{ type: "text", text: "" }] } };
			},
		},
	};
}

function makeFeatureContext(register: (tool: ToolRegistration) => void, workspace = "/tmp/workspace"): FeatureContext {
	return {
		session: {
			id: "s1",
			generation: 1,
			cwd: workspace,
			getBranch: () => [],
			appendCustomEntry: () => "",
			subscribe: () => () => {},
			prompt: async () => {},
			abort: async () => {},
		},
		events: { subscribe: () => () => {} },
		tools: {
			register(tool) {
				register(tool);
				return () => {};
			},
			list: () => [],
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {
			request: async (request: { requestId: string }) => ({
				requestId: request.requestId,
				action: "cancel" as const,
			}),
		},
	};
}

test("web-research source stays free of Pi/UI imports and legacy paths", () => {
	for (const file of ["index.ts", "config.ts", "feature.ts", "research-tools.ts", "validation.ts", "web.ts"]) {
		const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
		assert.equal(/@earendil-works|@physgo\/runtime|@physgo\/todo|typeof layoutRoot/.test(source), false, file);
		assert.equal(/\/home\/[A-Za-z0-9_.-]+/.test(source), false, file);
		assert.equal(/reference\/old-probes|src\/host\/pi/.test(source), false, file);
	}
});

test("web config defaults public, requires explicit agentDir, and fails closed on bad values", () => {
	const fx = fixture("config-");
	try {
		assert.equal(getWebConfigPath(fx.agent), path.join(fx.agent, CONFIG_FILE_NAME));
		const missing = loadWebConfig(fx.agent);
		assert.equal(missing.config.policy?.mode, "public");
		assert.equal(missing.config.stagingDir, path.join(fx.agent, "web-staging"));
		assert.equal(missing.warnings.length, 0);

		const invalidAgent = loadWebConfig("relative/agent");
		assert.equal(invalidAgent.config.policy?.mode, "off");
		assert.ok(invalidAgent.warnings.some((w) => w.includes("explicit absolute agentDir")));

		const cfgPath = path.join(fx.agent, CONFIG_FILE_NAME);
		const base = { mode: "enabled", allowedDomains: ["example.com"], scope: "lit" };
		const writeAndLoad = (value: unknown) => {
			writeFileSync(cfgPath, JSON.stringify(value));
			return loadWebConfig(fx.agent);
		};
		assert.ok(writeAndLoad({ mode: "enabled", scope: "lit" }).warnings.some((w) => w.includes("allowedDomains")));
		assert.ok(
			writeAndLoad({ mode: "enabled", allowedDomains: ["arxiv.org"] }).warnings.some((w) => w.includes("scope")),
		);
		assert.ok(writeAndLoad({ ...base, extra: 1 }).warnings.some((w) => w.includes("unknown")));
		const offInvalid = writeAndLoad({ mode: "off", allowedDomains: ["bad domain"], stagingDir: "/etc" });
		assert.equal(offInvalid.config.policy?.mode, "off");
		assert.ok(offInvalid.warnings.some((w) => w.includes("allowedDomains")));
		assert.equal(writeAndLoad({ ...base, userAgent: 123 }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: [] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, crossrefBaseUrl: "ftp://x" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, scope: 5 }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, stagingDir: fx.workspace }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, stagingDir: fx.agent }).config.policy?.mode, "off");
		assert.equal(
			writeAndLoad({ ...base, searchProvider: { type: "searxng", baseUrl: "https://x.example", apiKey: "secret" } })
				.config.policy?.mode,
			"off",
		);
		assert.equal(
			writeAndLoad({ ...base, searchProvider: { type: "searxng", baseUrl: "searx.example" } }).config.policy?.mode,
			"off",
		);
		assert.equal(
			writeAndLoad({ ...base, searchProvider: { type: "brave", apiKey: "k", endpoint: "not-a-url" } }).config.policy
				?.mode,
			"off",
		);
		assert.equal(
			writeAndLoad({ ...base, searchProvider: { type: "brave", apiKey: "k", extra: 1 } }).config.policy?.mode,
			"off",
		);
		assert.equal(writeAndLoad({ ...base, allowedPorts: ["80"] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, allowedDomains: ["."] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, allowedDomains: ["localhost"] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ mode: "ask", allowedDomains: ["."], scope: "t" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, userAgent: "bad\r\nheader" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: "https:example.com" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: "https://example.com/\n" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, allowedDomains: [" example.com "] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, allowedDomains: ["example.com\n"] }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: " https://example.com " }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: "https://@example.com" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, arxivBaseUrl: "https://:@example.com" }).config.policy?.mode, "off");
		assert.equal(writeAndLoad({ ...base, userAgent: "foo\tbar" }).config.policy?.mode, "off");
		assert.equal(
			writeAndLoad({ ...base, searchProvider: { type: "brave", apiKey: "bad key" } }).config.policy?.mode,
			"off",
		);

		const good = {
			mode: "enabled",
			allowedDomains: ["export.arxiv.org", "api.crossref.org"],
			scope: "literature",
			paperDownloadEnabled: true,
			searchProvider: { type: "searxng", baseUrl: "https://searx.example" },
		};
		writeFileSync(cfgPath, JSON.stringify(good));
		const loaded = loadWebConfig(fx.agent);
		assert.equal(loaded.config.policy?.mode, "enabled");
		assert.deepEqual(loaded.config.policy?.allowedDomains, ["export.arxiv.org", "api.crossref.org"]);
		assert.equal(loaded.config.paperDownloadEnabled, true);
		assert.equal(loaded.config.stagingDir, path.join(fx.agent, "web-staging"));
		assert.equal(writeAndLoad({ mode: "public" }).config.policy?.mode, "public");
		assert.equal(writeAndLoad({ mode: "public", allowedDomains: ["example.com"] }).config.policy?.mode, "public");
		assert.equal(writeAndLoad({ mode: "off" }).config.policy?.mode, "off");
		assert.ok(
			writeAndLoad({ mode: "public", allowedDomains: ["."] }).warnings.some((w) => w.includes("allowedDomains")),
		);
		assert.equal(
			validateWebConfig(
				{ policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "x" }, stagingDir: "/tmp/outside" },
				fx.agent,
			) !== undefined,
			true,
		);
		const validBase: WebConfig = {
			policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "x" },
			stagingDir: path.join(fx.agent, "web-staging"),
		};
		assert.ok(
			validateWebConfig({ ...validBase, extra: 1 } as unknown as WebConfig, fx.agent)?.includes(
				"unknown config key",
			),
		);
		assert.ok(
			validateWebConfig(
				{ ...validBase, policy: { ...validBase.policy, extra: 1 } } as unknown as WebConfig,
				fx.agent,
			)?.includes("unknown key"),
		);
		assert.ok(
			validateWebConfig(
				{ ...validBase, policy: { ...validBase.policy, allowedDomains: ["."] } } as WebConfig,
				fx.agent,
			)?.includes("allowedDomains"),
		);
		for (const badDomain of ["example.com..", "*.*.example.com", "..example.com"]) {
			assert.ok(
				validateWebConfig(
					{ ...validBase, policy: { ...validBase.policy, allowedDomains: [badDomain] } } as WebConfig,
					fx.agent,
				)?.includes("allowedDomains"),
				badDomain,
			);
		}
		assert.ok(validateWebConfig({ ...validBase, userAgent: "foo\tbar" }, fx.agent)?.includes("userAgent"));
		assert.ok(
			validateWebConfig({ ...validBase, arxivBaseUrl: " https://example.com " }, fx.agent)?.includes("arxivBaseUrl"),
		);
		assert.ok(validateWebConfig({ ...validBase, userAgent: "bad\n" }, fx.agent)?.includes("userAgent"));
		assert.ok(
			validateWebConfig({ ...validBase, arxivBaseUrl: "https:example.com" }, fx.agent)?.includes("arxivBaseUrl"),
		);
		assert.ok(
			validateWebConfig({ ...validBase, arxivBaseUrl: "https://example.com/\n" }, fx.agent)?.includes(
				"arxivBaseUrl",
			),
		);
		// Symlinked ancestor to another directory is rejected even when the final staging leaf is missing.
		const outsideDir = path.join(fx.base, "outside-staging");
		mkdirSync(outsideDir, { recursive: true });
		symlinkSync(outsideDir, path.join(fx.agent, "link"));
		assert.ok(
			validateWebConfig(
				{ ...validBase, stagingDir: path.join(fx.agent, "link", "missing-leaf") },
				fx.agent,
			)?.includes("stagingDir"),
		);
		mkdirSync(path.join(fx.agent, "real-inside"), { recursive: true });
		symlinkSync(path.join(fx.agent, "real-inside"), path.join(fx.agent, "link-inside"));
		assert.ok(
			validateWebConfig(
				{ ...validBase, stagingDir: path.join(fx.agent, "link-inside", "missing-leaf") },
				fx.agent,
			)?.includes("symlink"),
		);
		mkdirSync(path.join(fx.agent, "real-inside", "existing-sub"), { recursive: true });
		assert.ok(
			validateWebConfig(
				{ ...validBase, stagingDir: path.join(fx.agent, "link-inside", "existing-sub") },
				fx.agent,
			)?.includes("symlink"),
		);
		assert.equal(
			validateWebConfig({ ...validBase, stagingDir: path.join(fx.agent, "real-inside", "existing-sub") }, fx.agent),
			undefined,
		);
		mkdirSync(path.join(fx.agent, "..staging"), { recursive: true });
		assert.equal(
			validateWebConfig({ ...validBase, stagingDir: path.join(fx.agent, "..staging") }, fx.agent),
			undefined,
		);
	} finally {
		fx.cleanup();
	}
});

test("web config validates default stagingDir symlink even when stagingDir is omitted", () => {
	const fx = fixture("default-staging-");
	try {
		const outside = path.join(fx.base, "outside-staging");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, path.join(fx.agent, "web-staging"));
		const cfgPath = path.join(fx.agent, CONFIG_FILE_NAME);
		writeFileSync(cfgPath, JSON.stringify({ mode: "enabled", allowedDomains: ["example.com"], scope: "lit" }));
		const loaded = loadWebConfig(fx.agent);
		assert.equal(loaded.config.policy?.mode, "off");
		assert.ok(loaded.warnings.some((warning) => warning.includes("symlink")));
		const override = validateWebConfig(
			{ policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "lit" } },
			fx.agent,
		);
		assert.ok(override?.includes("symlink"));
	} finally {
		fx.cleanup();
	}
});

test("web core explicit off rejects every method before transport/DNS or tool execution", async () => {
	let calls = 0;
	const services = createWebServices({
		config: { policy: { mode: "off" } },
		fetchImpl: async () => {
			calls += 1;
			throw new Error("transport must not run");
		},
		dnsResolve: async () => {
			calls += 1;
			return [];
		},
	});
	const fns = [
		() => services.search({ query: "x" }),
		() => services.fetchPage({ url: "https://example.com/" }),
		() => services.paperResolve({ arxivId: "2301.12345" }),
		() => services.paperSearch({ query: "x" }),
		() => services.paperFetch({ arxivId: "2301.12345" }),
	];
	for (const fn of fns) {
		await assert.rejects(fn, (error: unknown) => error instanceof WebError && error.code === "E_WEB_DISABLED");
	}
	assert.equal(calls, 0);
	assert.deepEqual(
		createResearchTools(services).map((tool) => tool.name),
		["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"],
	);
	const enabled = createWebServices({
		config: {
			policy: { mode: "enabled", allowedDomains: ["export.arxiv.org"], scope: "t" },
			paperDownloadEnabled: true,
			stagingDir: path.join(TEST_ROOT, "never-written"),
		},
	});
	assert.deepEqual(
		createResearchTools(enabled).map((tool) => tool.name),
		["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"],
	);
});

test("web URL/IP/domain guards block SSRF targets including 6to4/Teredo and unlisted domains", () => {
	for (const raw of [
		"http://127.0.0.1/",
		"http://2130706433/",
		"http://0x7f.0.0.1/",
		"http://0177.0.0.1/",
		"http://169.254.169.254/latest/meta-data",
		"http://[::1]/",
		"http://[::ffff:127.0.0.1]/",
		"file:///etc/passwd",
		"ftp://example.com/file",
		"https://user:pass@example.com/",
		"https://@example.com/",
		"https://:@example.com/",
		"https:example.com",
		" https://example.com ",
		"https://example.com/a b",
	]) {
		assert.throws(
			() => validateUrlSyntax(raw),
			(error: unknown) => error instanceof WebError,
			raw,
		);
	}
	assert.throws(
		() => validateUrlSyntax("http://example.com:8080/"),
		(error: unknown) => error instanceof WebError && error.code === "E_WEB_URL_PORT",
	);
	assert.equal(classifyIpAddress("2002:a9fe:a9fe::").blocked, true);
	assert.equal(classifyIpAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2").blocked, true);
	assert.equal(classifyIpAddress("93.184.216.34").blocked, false);
	assert.equal(domainAllowed("example.com", ["example.com"]), true);
	assert.equal(domainAllowed("sub.example.com", ["example.com"]), true);
	assert.equal(domainAllowed("example.com", ["other.com"]), false);
	assert.equal(domainAllowed("evil-example.com", ["example.com"]), false);
});

test("web tools execute all five tools with mock transport, untrusted markers, sha256 and 0600 staging", async () => {
	const fx = fixture("tools-");
	try {
		const stagingDir = path.join(fx.agent, "staging");
		const pdfBytes = Buffer.from(MINIMAL_PDF);
		const gzipBytes = zlib.gzipSync("synthetic tex source");
		const fetchCalls: string[] = [];
		const fetchImpl = async (url: string) => {
			fetchCalls.push(url);
			const target = new URL(url);
			if (target.hostname === "searx.example") {
				return response(
					JSON.stringify({
						results: [
							{ title: "Paper", url: "https://arxiv.org/abs/2301.12345", content: "snippet", engine: "arxiv" },
						],
					}),
					"application/json",
				);
			}
			if (target.hostname === "example.com" && target.pathname === "/doc.pdf") {
				return response(pdfBytes, "application/pdf");
			}
			if (target.hostname === "example.com") {
				return response("<html><head><title>Doc</title></head><body><p>Hello doc</p></body></html>", "text/html");
			}
			if (target.hostname === "export.arxiv.org" && target.pathname === "/api/query") {
				return response(ARXIV_FEED, "application/atom+xml");
			}
			if (target.hostname === "api.crossref.org") {
				return response(
					JSON.stringify({
						message: {
							title: ["Crossref Paper"],
							author: [{ given: "B", family: "Writer" }],
							DOI: "10.1038/nature14539",
							published: { "date-parts": [[2024, 2, 3]] },
							"container-title": ["Journal"],
							abstract: "<jats:p>Crossref synthetic abstract text.</jats:p>",
						},
					}),
					"application/json",
				);
			}
			if (target.hostname === "export.arxiv.org" && target.pathname.includes("/pdf/")) {
				return response(pdfBytes, "application/pdf");
			}
			if (target.hostname === "export.arxiv.org" && target.pathname.includes("/e-print/")) {
				return response(gzipBytes, "application/gzip");
			}
			return response("not found", "text/plain", 404);
		};
		const services = createWebServices({
			config: {
				policy: {
					mode: "enabled",
					allowedDomains: ["example.com", "searx.example", "arxiv.org", "export.arxiv.org", "api.crossref.org"],
					scope: "test",
				},
				searchProvider: { type: "searxng", baseUrl: "https://searx.example" },
				paperDownloadEnabled: true,
				stagingDir,
				limits: baseLimits(),
			},
			fetchImpl,
			dnsResolve: fakeDns(),
		});
		const tools = createResearchTools(services);
		assert.deepEqual(
			tools.map((tool) => tool.name),
			["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"],
		);
		const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
		const parse = (result: { readonly content: ReadonlyArray<{ readonly text?: string }> }) =>
			JSON.parse(result.content[0]?.text ?? "{}");

		const search = parse(await byName.web_search.execute("s", { query: "site:arxiv.org test" }));
		assert.equal(search.ok, true);
		assert.equal(search.untrusted, true);
		assert.equal(search.items.length, 1);
		assert.equal(search.items[0].url, "https://arxiv.org/abs/2301.12345");

		const page = parse(await byName.web_fetch.execute("f", { url: "https://example.com/doc" }));
		assert.equal(page.ok, true);
		assert.equal(page.title, "Doc");
		assert.match(page.text, /Hello doc/);
		assert.equal(page.untrustedNotice, UNTRUSTED_NOTICE);

		const resolved = parse(await byName.paper_resolve.execute("r", { arxivId: "2301.12345v2" }));
		assert.equal(resolved.ok, true);
		assert.equal(resolved.title, "Test Paper");
		assert.equal(resolved.version, 2);
		assert.equal(resolved.versionKind, "preprint");
		assert.match(resolved.abstract, /arXiv abstract/);
		assert.equal(resolved.evidenceLevel, "abstract");
		assert.equal(resolved.verifiedLevel, "metadata-only");
		assert.equal(resolved.fullTextSupported, false);
		assert.equal(resolved.contentKind, "metadata");
		assert.match(resolved.contentSha256, /^[0-9a-f]{64}$/);
		const crossref = parse(await byName.paper_resolve.execute("r2", { doi: "10.1038/nature14539" }));
		assert.equal(crossref.source, "crossref");
		assert.equal(crossref.title, "Crossref Paper");
		assert.equal(crossref.versionKind, "publisher");
		assert.equal(crossref.abstract, "Crossref synthetic abstract text.");
		assert.equal(crossref.evidenceLevel, "abstract");
		assert.equal(crossref.verifiedLevel, "metadata-only");
		assert.equal(crossref.fullTextSupported, false);
		const paperSearch = parse(await byName.paper_search.execute("ps", { query: "test physics" }));
		assert.equal(paperSearch.items.length, 1);
		assert.match(paperSearch.items[0].abstract, /arXiv abstract/);
		assert.equal(paperSearch.items[0].version, 2);
		assert.equal(paperSearch.items[0].fullTextSupported, false);

		const pdfText = "Attention Is All You Need\nPDF extracted text\n";
		const { ctx: pdfCtx, calls: pdfCalls } = makePdfBashCtx(pdfText);
		const pfetch = parse(
			await byName.paper_fetch.execute("pf", { arxivId: "2301.12345v2", kind: "pdf" }, undefined, undefined, pdfCtx),
		);
		assert.equal(pfetch.ok, true);
		assert.equal(pfetch.staging.bytes, pdfBytes.length);
		assert.equal(pfetch.staging.sha256, crypto.createHash("sha256").update(pdfBytes).digest("hex"));
		assert.equal(pfetch.staging.textPreview, pdfText);
		const stagedPath = pfetch.staging.path as string;
		assert.equal(stagedPath, path.join(stagingDir, pfetch.staging.filename));
		assert.equal(statSync(stagedPath).mode & 0o777, 0o600);
		assert.equal(pfetch.staging.textPath, stagedPath.replace(/\.pdf$/, ".txt"));
		assert.equal(statSync(pfetch.staging.textPath).mode & 0o777, 0o600);
		assert.equal(pdfCalls.length, 1);
		assert.match(String((pdfCalls[0]?.args as { command?: string })?.command), /^\/usr\/bin\/pdftotext '/);

		const eprint = parse(
			await byName.paper_fetch.execute(
				"pf2",
				{ arxivId: "2301.12345v2", kind: "e-print" },
				undefined,
				undefined,
				pdfCtx,
			),
		);
		assert.equal(eprint.ok, true);
		assert.equal(eprint.staging.bytes, gzipBytes.length);
		assert.equal(eprint.staging.textPath, undefined);
		assert.equal(pdfCalls.length, 1);
		assert.equal(statSync(eprint.staging.path).mode & 0o777, 0o600);

		const noCtxPdf = parse(await byName.paper_fetch.execute("pf3", { arxivId: "2301.12345v2", kind: "pdf" }));
		assert.equal(noCtxPdf.staging.path, stagedPath);
		assert.ok(noCtxPdf.warnings.some((w: string) => w.includes("bash tool context unavailable")));

		const webPdfCtx = makePdfBashCtx("web pdf text\n");
		const webPdf = parse(
			await byName.web_fetch.execute(
				"wf-pdf",
				{ url: "https://example.com/doc.pdf" },
				undefined,
				undefined,
				webPdfCtx.ctx,
			),
		);
		assert.equal(webPdf.binary, true);
		assert.equal(webPdf.staging.textPreview, "web pdf text\n");
		assert.equal(readFileSync(webPdf.staging.textPath, "utf8"), "web pdf text\n");

		const bad = await byName.web_search.execute("bad", { query: "x", approval: { granted: true } });
		assert.equal(bad.isError, true);
		assert.equal(JSON.parse(bad.content[0]?.text ?? "{}").code, "E_WEB_INPUT");
	} finally {
		fx.cleanup();
	}
});

test("web transport failure paths fail closed and keep error URLs diagnosable", async () => {
	let mode: "private-dns" | "redirect-private" | "large" | "type" | "encoding" | "404" | "hang" = "private-dns";
	const services = createWebServices({
		config: {
			policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
			limits: { ...baseLimits(20), timeoutMs: 30 },
		},
		dnsResolve: async () =>
			mode === "private-dns" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }],
		fetchImpl: async (_url) => {
			if (mode === "hang") return await new Promise(() => {});
			if (mode === "redirect-private") {
				return new Response("", { status: 302, headers: { location: "http://127.0.0.1/" } });
			}
			if (mode === "large") return response("x".repeat(100), "text/html");
			if (mode === "type") return response("{}", "application/octet-stream");
			if (mode === "encoding")
				return new Response("x", {
					status: 200,
					headers: { "content-type": "text/html", "content-encoding": "gzip" },
				});
			return response("not found", "text/plain", 404);
		},
	});
	const expectCode = async (code: string) => {
		await assert.rejects(
			() => services.fetchPage({ url: "https://example.com/doc" }),
			(error: unknown) => error instanceof WebError && error.code === code,
		);
	};
	await expectCode("E_WEB_DNS_BLOCKED");
	mode = "redirect-private";
	await expectCode("E_WEB_URL_BLOCKED");
	mode = "large";
	await expectCode("E_WEB_TOO_LARGE");
	mode = "type";
	await expectCode("E_WEB_CONTENT_TYPE");
	mode = "encoding";
	await expectCode("E_WEB_CONTENT_TYPE");
	mode = "hang";
	await expectCode("E_WEB_TIMEOUT");
	mode = "404";
	const tools = createResearchTools(services);
	const webFetch = tools.find((tool) => tool.name === "web_fetch");
	assert.ok(webFetch);
	const notFound = await webFetch.execute("f404", { url: "https://example.com/missing" });
	assert.equal(notFound.isError, true);
	const payload = JSON.parse(notFound.content[0]?.text ?? "{}") as { code: string; detail: string };
	assert.equal(payload.code, "E_WEB_HTTP_STATUS");
	assert.match(payload.detail, /https:\/\/example\.com\/missing/);
	assert.equal(payload.detail.includes("http[path]"), false);
});

test("web feature validates config overrides, supports ask approval seam and routes PDF extraction", async () => {
	const fx = fixture("feature-");
	try {
		const offFeature = createWebResearchFeature({
			agentDir: fx.agent,
			config: { policy: { mode: "off" } },
		});
		assert.deepEqual(offFeature.plannedToolNames, []);
		const offTools: ToolRegistration[] = [];
		offFeature.register(makeFeatureContext((tool) => offTools.push(tool), fx.workspace));
		assert.equal(offTools.length, 0);
		const defaultFeature = createWebResearchFeature({ agentDir: fx.agent });
		assert.deepEqual([...defaultFeature.plannedToolNames].sort(), [
			"paper_fetch",
			"paper_resolve",
			"paper_search",
			"web_fetch",
			"web_search",
		]);

		const bypass = createWebResearchFeature({
			agentDir: fx.agent,
			config: {
				policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
				paperDownloadEnabled: true,
				stagingDir: fx.workspace,
			},
		});
		assert.deepEqual(bypass.plannedToolNames, []);
		assert.ok(bypass.warnings.some((warning) => warning.includes("stagingDir")));

		writeFileSync(
			path.join(fx.agent, CONFIG_FILE_NAME),
			JSON.stringify({
				mode: "enabled",
				allowedDomains: ["example.com"],
				scope: "test",
				stagingDir: path.join(fx.agent, "web-staging"),
			}),
		);
		let bashCalls = 0;
		const feature = createWebResearchFeature({
			agentDir: fx.agent,
			dnsResolve: fakeDns(),
			fetchImpl: async (url) => {
				const target = new URL(url);
				if (target.pathname.endsWith(".pdf")) {
					return response(MINIMAL_PDF, "application/pdf");
				}
				return response("<html><body>plain</body></html>", "text/html");
			},
			bashExecutor: async (name, args) => {
				bashCalls += 1;
				assert.equal(name, "bash");
				const command = (args as { command?: string } | undefined)?.command ?? "";
				const match = /^\/usr\/bin\/pdftotext '([^']+)' '([^']+)'$/.exec(command);
				assert.ok(match, `unexpected bash command: ${command}`);
				writeFileSync(match[2]!, "Hello PDF Integration\n");
				return {
					isError: false,
					result: { content: [{ type: "text", text: "" }], structuredContent: { exit_code: 0 } },
				};
			},
		});
		assert.deepEqual([...feature.plannedToolNames].sort(), [
			"paper_fetch",
			"paper_resolve",
			"paper_search",
			"web_fetch",
			"web_search",
		]);
		const registered: ToolRegistration[] = [];
		feature.register(makeFeatureContext((tool) => registered.push(tool), fx.workspace));
		assert.deepEqual(registered.map((tool) => tool.name).sort(), [
			"paper_fetch",
			"paper_resolve",
			"paper_search",
			"web_fetch",
			"web_search",
		]);
		const webFetch = registered.find((tool) => tool.name === "web_fetch");
		assert.ok(webFetch);
		const result = await webFetch.execute(
			{
				toolCallId: "wf-1",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/test.pdf" },
		);
		const parsed = JSON.parse(result.content[0]?.text ?? "{}");
		assert.equal(parsed.ok, true);
		assert.equal(parsed.binary, true);
		assert.match(parsed.text, /Hello PDF Integration/);
		assert.ok(parsed.staging?.path?.startsWith(path.join(fx.agent, "web-staging") + path.sep));
		assert.ok(parsed.staging?.textPath && existsSync(parsed.staging.textPath));
		assert.equal(readFileSync(parsed.staging.textPath, "utf8"), "Hello PDF Integration\n");
		assert.equal(bashCalls, 1);

		// ask mode is usable when an approval provider is supplied; missing approval still fails closed.
		const askConfig = {
			policy: { mode: "ask" as const, allowedDomains: ["example.com"], scope: "test" },
			stagingDir: path.join(fx.agent, "web-staging"),
		};
		const askFeature = createWebResearchFeature({
			agentDir: fx.agent,
			config: askConfig,
			dnsResolve: fakeDns(),
			fetchImpl: async () => response("<html><body>approved</body></html>", "text/html"),
			approvalProvider: async () => ({
				granted: true,
				requestId: "approval-1",
				allowedDomains: ["example.com"],
				expiresAt: Date.now() + 60_000,
				purpose: undefined,
			}),
		});
		const askTools: ToolRegistration[] = [];
		askFeature.register(makeFeatureContext((tool) => askTools.push(tool), fx.workspace));
		const askFetch = askTools.find((tool) => tool.name === "web_fetch");
		assert.ok(askFetch);
		const approved = await askFetch.execute(
			{
				toolCallId: "wf-2",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/doc" },
		);
		assert.equal(approved.isError, undefined);
		const unapprovedFeature = createWebResearchFeature({
			agentDir: fx.agent,
			config: askConfig,
			dnsResolve: fakeDns(),
			fetchImpl: async () => response("<html><body>nope</body></html>", "text/html"),
		});
		const unapprovedTools: ToolRegistration[] = [];
		unapprovedFeature.register(makeFeatureContext((tool) => unapprovedTools.push(tool), fx.workspace));
		const unapprovedFetch = unapprovedTools.find((tool) => tool.name === "web_fetch");
		const denied = await unapprovedFetch!.execute(
			{
				toolCallId: "wf-3",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/doc" },
		);
		assert.equal(denied.isError, true);
		assert.match(denied.content[0]?.text ?? "", /E_WEB_APPROVAL_REQUIRED/);
	} finally {
		fx.cleanup();
	}
});

test("web search limit cap is enforced even when limit is omitted", async () => {
	const services = createWebServices({
		config: {
			policy: { mode: "enabled", allowedDomains: ["example.com", "searx.example"], scope: "test" },
			searchProvider: { type: "searxng", baseUrl: "https://searx.example" },
			limits: { ...baseLimits(), maxSearchLimit: 1 },
		},
		dnsResolve: fakeDns(),
		fetchImpl: async () =>
			response(
				JSON.stringify({
					results: [
						{ title: "One", url: "https://example.com/1", content: "a" },
						{ title: "Two", url: "https://example.com/2", content: "b" },
					],
				}),
				"application/json",
			),
	});
	const result = await services.search({ query: "test" });
	assert.equal(result.items.length, 1);
	assert.ok(result.warnings.some((warning) => warning.includes("limit 1")));
	const tools = createResearchTools(services, { maxSearchLimit: 1 });
	const search = tools.find((tool) => tool.name === "web_search");
	const tooMany = await search.execute("s", { query: "test", limit: 2 });
	assert.equal(tooMany.isError, true);
	assert.equal(JSON.parse(tooMany.content[0]?.text ?? "{}").code, "E_WEB_INPUT");
});

test("web error detail sanitizer removes internal paths and URL queries while preserving safe URL diagnostics", async () => {
	const services = createWebServices({
		config: { policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" }, limits: baseLimits() },
		dnsResolve: fakeDns(),
		fetchImpl: async () => {
			throw new WebError(
				"E_WEB_NETWORK",
				"error:/fixture/private.txt at /fixture/private spaces/file.log https://example.com/path?token=CANARY",
			);
		},
	});
	const tools = createResearchTools(services);
	const webFetch = tools.find((tool) => tool.name === "web_fetch");
	const result = await webFetch.execute("f", { url: "https://example.com/doc" });
	assert.equal(result.isError, true);
	const payload = JSON.parse(result.content[0]?.text ?? "{}") as { detail: string };
	assert.equal(payload.detail.includes("/fixture/private.txt"), false);
	assert.equal(payload.detail.includes("spaces/file.log"), false);
	assert.equal(payload.detail.includes("CANARY"), false);
	assert.match(payload.detail, /\[path\]/);
	assert.match(payload.detail, /https:\/\/example\.com\/path/);
});

test("web error sanitizer redacts Windows/space paths and query tails, and direct config rejects trimmed domains", async () => {
	assert.throws(
		() =>
			createWebServices({
				config: { policy: { mode: "enabled", allowedDomains: [" example.com "], scope: "t" } },
			}),
		(error: unknown) => error instanceof WebError && error.code === "E_WEB_CONFIG",
	);
	const services = createWebServices({
		config: { policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" }, limits: baseLimits() },
		dnsResolve: fakeDns(),
		fetchImpl: async () => {
			throw new WebError(
				"E_WEB_NETWORK",
				"C:/Users/alice/secret.txt dir\\file.txt foo bar/baz.txt /my dir/secret.txt https://example.com/path?token=ab'cd",
			);
		},
	});
	const tools = createResearchTools(services);
	const webFetch = tools.find((tool) => tool.name === "web_fetch");
	const result = await webFetch.execute("f", { url: "https://example.com/doc" });
	const payload = JSON.parse(result.content[0]?.text ?? "{}") as { detail: string };
	for (const leak of ["alice", "secret.txt", "dir\\file.txt", "bar/baz.txt", "my dir", "token", "ab'cd"]) {
		assert.equal(payload.detail.includes(leak), false, leak);
	}
	assert.match(payload.detail, /\[path\]/);
	assert.match(payload.detail, /https:\/\/example\.com\/path/);
});

test("direct createWebServices applies shared strict config validation", () => {
	const base = {
		policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
		limits: baseLimits(),
	};
	for (const config of [
		{ ...base, arxivBaseUrl: "https://@example.com" },
		{ ...base, userAgent: "foo\tbar" },
		{ ...base, searchProvider: { type: "brave", apiKey: "bad key" } },
		{ ...base, extra: 1 },
		{ ...base, policy: { ...base.policy, extra: 1 } },
		{ ...base, limits: { ...base.limits, extra: 1 } },
	]) {
		assert.throws(
			() => createWebServices({ config: config as WebConfig }),
			(error: unknown) => error instanceof WebError && error.code === "E_WEB_CONFIG",
		);
	}
});

test("web error sanitizer never leaks space-containing path or URL query fragments", async () => {
	for (const badDetail of [
		"https://example.com/path?token='secret value'",
		"/tmp/My Secret",
		"foo /tmp/My Name bar",
	]) {
		let dnsCalls = 0;
		let fetchCalls = 0;
		const services = createWebServices({
			config: { policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" }, limits: baseLimits() },
			dnsResolve: async () => {
				dnsCalls += 1;
				return [{ address: "93.184.216.34", family: 4 }];
			},
			fetchImpl: async () => {
				fetchCalls += 1;
				throw new WebError("E_WEB_NETWORK", badDetail);
			},
		});
		const tools = createResearchTools(services);
		const webFetch = tools.find((tool) => tool.name === "web_fetch");
		const result = await webFetch.execute("f", { url: "https://example.com/doc" });
		const payload = JSON.parse(result.content[0]?.text ?? "{}") as { code: string; detail: string };
		assert.equal(payload.code, "E_WEB_NETWORK");
		assert.equal(dnsCalls, 1);
		assert.equal(fetchCalls, 1);
		const detail = payload.detail;
		for (const leak of ["secret", "value", "My", "Name", "token"]) {
			assert.equal(detail.toLowerCase().includes(leak.toLowerCase()), false, `${badDetail}: ${leak}`);
		}
		assert.match(detail, /\[path\]|https:\/\/example\.com\/path/);
		if (badDetail.startsWith("https://")) assert.match(detail, /https:\/\/example\.com\/path/);
	}
});

test("brave provider api keys are redacted from successful results, tool content and details", async () => {
	const token = "SYNTHETIC_BRAVE_TOKEN_123456";
	const services = createWebServices({
		config: {
			policy: {
				mode: "enabled",
				allowedDomains: ["api.search.brave.com", "example.com"],
				scope: "test",
			},
			searchProvider: { type: "brave", apiKey: token },
			limits: baseLimits(),
		},
		dnsResolve: fakeDns(),
		fetchImpl: async () =>
			response(
				JSON.stringify({
					web: {
						results: [
							{
								title: `leak ${token}`,
								url: "https://example.com/r",
								description: `desc ${token}`,
							},
						],
					},
				}),
				"application/json",
			),
	});
	const result = await services.search({ query: "test" });
	const serializedResult = JSON.stringify(result);
	assert.equal(serializedResult.includes(token), false);
	assert.ok(serializedResult.includes("[redacted]"));
	const tools = createResearchTools(services);
	const webSearch = tools.find((tool) => tool.name === "web_search");
	const toolResult = await webSearch.execute("s", { query: "test" });
	const serializedTool = `${toolResult.content[0]?.text ?? ""}${JSON.stringify(toolResult.details ?? {})}`;
	assert.equal(serializedTool.includes(token), false);
	assert.ok(serializedTool.includes("[redacted]"));
	assert.throws(
		() =>
			createWebServices({
				config: {
					policy: { mode: "enabled", allowedDomains: ["api.search.brave.com"], scope: "test" },
					searchProvider: {
						type: "brave",
						apiKey: token,
						endpoint: "http://api.search.brave.com/res/v1/web/search",
					},
					limits: baseLimits(),
				},
			}),
		(error: unknown) => error instanceof WebError && error.code === "E_WEB_CONFIG",
	);
});

test("pinned transport destroys hanging response bodies when timeout fires after headers", async () => {
	const stream = new PassThrough();
	(stream as unknown as { headers: Record<string, string> }).headers = { "content-type": "text/plain" };
	(stream as unknown as { statusCode: number }).statusCode = 200;
	let requestDestroyed = false;
	const fetchImpl = createPinnedFetch({
		requestImpl(_url, _options, callback) {
			const req = {
				on() {
					return req;
				},
				end() {},
				destroy() {
					requestDestroyed = true;
					stream.destroy();
				},
			};
			callback(stream);
			return req;
		},
	});
	const services = createWebServices({
		config: {
			policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
			limits: { ...baseLimits(), timeoutMs: 40 },
		},
		fetchImpl,
		dnsResolve: fakeDns(),
	});
	await assert.rejects(
		() => services.fetchPage({ url: "https://example.com/hang" }),
		(error: unknown) => error instanceof WebError && error.code === "E_WEB_TIMEOUT",
	);
	assert.equal(stream.destroyed, true);
	assert.equal(requestDestroyed, true);
	stream.destroy();
});

test("web_fetch rejects raw URL whitespace and missing authority before DNS or fetch", async () => {
	let dnsCalls = 0;
	let fetchCalls = 0;
	const services = createWebServices({
		config: { policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" }, limits: baseLimits() },
		dnsResolve: async () => {
			dnsCalls += 1;
			return [{ address: "93.184.216.34", family: 4 }];
		},
		fetchImpl: async () => {
			fetchCalls += 1;
			return response("ok", "text/plain");
		},
	});
	const tools = createResearchTools(services);
	const webFetch = tools.find((tool) => tool.name === "web_fetch");
	for (const rawUrl of [" https://example.com/doc ", "https://example.com/doc\n", "https:///example.com"]) {
		const result = await webFetch.execute("f", { url: rawUrl });
		assert.equal(result.isError, true, rawUrl);
		const payload = JSON.parse(result.content[0]?.text ?? "{}") as { code: string };
		assert.equal(payload.code, "E_WEB_URL_INVALID", rawUrl);
	}
	assert.equal(dnsCalls, 0);
	assert.equal(fetchCalls, 0);
});

test("direct createWebServices snapshots provider config so later mutation cannot drift auth or redaction", async () => {
	const token1 = "SYNTHETIC_BRAVE_TOKEN_ONE";
	const token2 = "SYNTHETIC_BRAVE_TOKEN_TWO";
	let seenUrl = "";
	let seenHeader = "";
	const config: WebConfig = {
		policy: { mode: "enabled", allowedDomains: ["api.search.brave.com", "example.com"], scope: "test" },
		searchProvider: {
			type: "brave",
			apiKey: token1,
			endpoint: "https://api.search.brave.com/res/v1/web/search",
		},
		limits: baseLimits(),
	};
	const services = createWebServices({
		config,
		dnsResolve: fakeDns(),
		fetchImpl: async (url, init) => {
			seenUrl = url;
			seenHeader = String(init?.headers?.["X-Subscription-Token"] ?? "");
			return response(
				JSON.stringify({
					web: {
						results: [
							{
								title: "t",
								url: "https://example.com/r",
								description: `echo ${seenHeader}`,
							},
						],
					},
				}),
				"application/json",
			);
		},
	});
	if (config.searchProvider?.type === "brave") {
		config.searchProvider.apiKey = token2;
		config.searchProvider.endpoint = "http://api.search.brave.com/res/v1/web/search";
	}
	const result = await services.search({ query: "test" });
	assert.ok(seenUrl.startsWith("https://api.search.brave.com/"));
	assert.equal(seenHeader, token1);
	const serialized = JSON.stringify(result);
	assert.equal(serialized.includes(token1), false);
	assert.equal(serialized.includes(token2), false);
	assert.ok(serialized.includes("[redacted]"));
});

test("web_fetch final result redacts provider keys added by PDF extraction warnings", async () => {
	const fx = fixture("pdf-redact-");
	try {
		const token = "SYNTHETIC_PDF_KEY_987654";
		const config: WebConfig = {
			policy: {
				mode: "enabled",
				allowedDomains: ["example.com", "api.search.brave.com"],
				scope: "test",
			},
			searchProvider: { type: "brave", apiKey: token },
			paperDownloadEnabled: true,
			stagingDir: path.join(fx.agent, token),
		};
		const feature = createWebResearchFeature({
			agentDir: fx.agent,
			config,
			dnsResolve: fakeDns(),
			fetchImpl: async () => response(MINIMAL_PDF, "application/pdf"),
			bashExecutor: async () => ({
				isError: true,
				result: { content: [{ type: "text", text: `pdftotext failed with ${token}` }] },
			}),
		});
		const registered: ToolRegistration[] = [];
		feature.register(makeFeatureContext((tool) => registered.push(tool), fx.workspace));
		const webFetch = registered.find((tool) => tool.name === "web_fetch");
		assert.ok(webFetch);
		const result = await webFetch.execute(
			{
				toolCallId: "wf-pdf-key",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/doc.pdf" },
		);
		const combined = `${result.content[0]?.text ?? ""}${JSON.stringify(result.details ?? {})}`;
		assert.equal(combined.includes(token), false);
		assert.ok(combined.includes("[redacted]"));
		assert.equal(result.isError, undefined);
	} finally {
		fx.cleanup();
	}
});

test("tool limit defaults and descriptions follow the services maxSearchLimit", async () => {
	const services = createWebServices({
		config: {
			policy: { mode: "enabled", allowedDomains: ["example.com", "searx.example"], scope: "test" },
			searchProvider: { type: "searxng", baseUrl: "https://searx.example" },
			limits: { ...baseLimits(), maxSearchLimit: 1 },
		},
		dnsResolve: fakeDns(),
		fetchImpl: async () =>
			response(
				JSON.stringify({ results: [{ title: "One", url: "https://example.com/1", content: "a" }] }),
				"application/json",
			),
	});
	const tools = createResearchTools(services);
	const webSearch = tools.find((tool) => tool.name === "web_search");
	const schema = webSearch.parameters as { properties: { limit: { description: string } } };
	assert.match(schema.properties.limit.description, /default 1/);
	const tooMany = await webSearch.execute("s", { query: "test", limit: 2 });
	assert.equal(tooMany.isError, true);
	assert.equal(JSON.parse(tooMany.content[0]?.text ?? "{}").code, "E_WEB_INPUT");
	const ok = await webSearch.execute("s", { query: "test" });
	assert.equal(ok.isError, undefined);
});

test("web feature snapshots config override so later host mutation cannot move stagingDir", async () => {
	const fx = fixture("feature-snapshot-");
	try {
		const fixedStaging = path.join(fx.agent, "fixed-staging");
		const mutableConfig: WebConfig = {
			policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
			stagingDir: fixedStaging,
		};
		const feature = createWebResearchFeature({
			agentDir: fx.agent,
			config: mutableConfig,
			dnsResolve: fakeDns(),
			fetchImpl: async (url) => {
				if (new URL(url).pathname.endsWith(".pdf")) return response(MINIMAL_PDF, "application/pdf");
				return response("<html><body>ok</body></html>", "text/html");
			},
			bashExecutor: async () => ({ isError: false, result: { content: [{ type: "text", text: "" }] } }),
		});
		const tools: ToolRegistration[] = [];
		feature.register(makeFeatureContext((tool) => tools.push(tool), fx.workspace));
		// Mutate host object after registration; feature must keep its validated snapshot.
		mutableConfig.stagingDir = fx.workspace;
		mutableConfig.policy = { mode: "enabled", allowedDomains: ["evil.example"], scope: "mutated" };
		const webFetch = tools.find((tool) => tool.name === "web_fetch");
		assert.ok(webFetch);
		const result = await webFetch.execute(
			{
				toolCallId: "wf-snapshot",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/test.pdf" },
		);
		const parsed = JSON.parse(result.content[0]?.text ?? "{}");
		assert.equal(parsed.ok, true);
		assert.ok(parsed.staging.path.startsWith(fixedStaging + path.sep));
		assert.equal(parsed.staging.path.startsWith(fx.workspace), false);

		const invalidOverride = createWebResearchFeature({
			agentDir: fx.agent,
			config: { ...mutableConfig, extra: true } as unknown as WebConfig,
		});
		assert.deepEqual(invalidOverride.plannedToolNames, []);
		assert.ok(invalidOverride.warnings.some((warning) => warning.includes("unknown config key")));
	} finally {
		fx.cleanup();
	}
});

test("web public default allows guarded fetch, keeps web_search diagnostic without provider, and paper download defaults on", async () => {
	const fx = fixture("public-");
	try {
		const loaded = loadWebConfig(fx.agent, undefined, { workspace: fx.workspace });
		assert.equal(loaded.warnings.length, 0);
		assert.equal(loaded.config.policy?.mode, "public");
		assert.equal(loaded.config.stagingDir, path.join(fx.workspace, ".tmp", "web-research"));
		assert.equal(loaded.config.paperDownloadEnabled, undefined);

		let dnsCalls = 0;
		let fetchCalls = 0;
		const feature = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			dnsResolve: async () => {
				dnsCalls += 1;
				return [{ address: "93.184.216.34", family: 4 }];
			},
			fetchImpl: async () => {
				fetchCalls += 1;
				return response(
					"<html><head><title>Password policy in physics</title></head><body><p>Normal article mentions password policy only</p></body></html>",
					"text/html",
				);
			},
		});
		assert.deepEqual([...feature.plannedToolNames].sort(), [
			"paper_fetch",
			"paper_resolve",
			"paper_search",
			"web_fetch",
			"web_search",
		]);
		const tools: ToolRegistration[] = [];
		feature.register(makeFeatureContext((tool) => tools.push(tool), fx.workspace));
		const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
		const parse = (result: { readonly content: ReadonlyArray<{ readonly text?: string }> }) =>
			JSON.parse(result.content[0]?.text ?? "{}");

		const pageResult = await byName.web_fetch!.execute(
			{
				toolCallId: "pub-fetch",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://example.com/article" },
		);
		const page = parse(pageResult);
		assert.equal(page.ok, true);
		assert.equal(page.contentKind, "html");
		assert.equal(page.source, "example.com");
		assert.match(page.contentSha256, /^[0-9a-f]{64}$/);
		assert.equal(page.evidenceLevel, "downloaded");
		assert.equal(page.version, null);
		assert.equal(page.versionKind, "unknown");
		assert.equal(page.truncated, false);
		assert.ok(page.warnings.some((w: string) => w.includes("HTML reduced to text")));
		assert.equal(
			page.warnings.some((w: string) => /login page/i.test(w)),
			false,
		);
		assert.equal(dnsCalls, 1);
		assert.equal(fetchCalls, 1);

		const searchResult = await byName.web_search!.execute(
			{
				toolCallId: "pub-search",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ query: "synthetic" },
		);
		assert.equal(searchResult.isError, true);
		const searchPayload = parse(searchResult);
		assert.equal(searchPayload.code, "E_WEB_CONFIG");
		assert.match(searchPayload.detail, /no search provider configured/);
		assert.equal(fetchCalls, 1);
		assert.equal(dnsCalls, 1);
		for (const name of ["web_fetch", "paper_resolve", "paper_search", "paper_fetch"]) {
			assert.ok(byName[name], `${name} remains registered without a search provider`);
		}

		let narrowedFetch = 0;
		const narrowed = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			config: {
				policy: { mode: "public", allowedDomains: ["allowed.example"] },
				stagingDir: path.join(fx.workspace, "stage"),
			},
			dnsResolve: fakeDns(),
			fetchImpl: async () => {
				narrowedFetch += 1;
				return response("ok", "text/plain");
			},
		});
		const narrowedTools: ToolRegistration[] = [];
		narrowed.register(makeFeatureContext((tool) => narrowedTools.push(tool), fx.workspace));
		const narrowedFetchTool = narrowedTools.find((tool) => tool.name === "web_fetch")!;
		const blocked = await narrowedFetchTool.execute(
			{
				toolCallId: "narrow-blocked",
				sessionId: "s1",
				cwd: fx.workspace,
				sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
			},
			{ url: "https://blocked.example/doc" },
		);
		assert.equal(blocked.isError, true);
		assert.equal(parse(blocked).code, "E_WEB_DOMAIN_BLOCKED");
		assert.equal(narrowedFetch, 0);

		const defaultServices = createWebServices({
			config: { policy: { mode: "public" }, stagingDir: path.join(fx.workspace, "stage") },
		});
		assert.equal(defaultServices.capabilities.paperFetch, true);
		assert.deepEqual(
			createResearchTools(defaultServices).map((tool) => tool.name),
			["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"],
		);
		const disabledServices = createWebServices({
			config: {
				policy: { mode: "public" },
				paperDownloadEnabled: false,
				stagingDir: path.join(fx.workspace, "stage"),
			},
		});
		assert.equal(disabledServices.capabilities.paperFetch, false);
		assert.deepEqual(
			createResearchTools(disabledServices).map((tool) => tool.name),
			["web_search", "web_fetch", "paper_resolve", "paper_search"],
		);
		await assert.rejects(
			() => disabledServices.paperFetch({ arxivId: "2301.12345" }),
			(error: unknown) =>
				error instanceof WebError &&
				error.code === "E_WEB_CONFIG" &&
				error.detail.includes("paperDownloadEnabled=false"),
		);
		assert.equal(validateWebConfig({ policy: { mode: "public" } }, fx.agent), undefined);
		assert.equal(
			validateWebConfig({ policy: { mode: "public", allowedDomains: ["example.com"] } }, fx.agent),
			undefined,
		);
		assert.ok(
			validateWebConfig({ policy: { mode: "enabled", allowedDomains: ["example.com"] } }, fx.agent)?.includes(
				"scope",
			),
		);
		assert.ok(validateWebConfig({ policy: { mode: "enabled", scope: "lit" } }, fx.agent)?.includes("allowedDomains"));
		assert.throws(
			() => createWebServices({ config: { policy: { mode: "public", unknown: 1 } } as unknown as WebConfig }),
			(error: unknown) => error instanceof WebError && error.code === "E_WEB_CONFIG",
		);
	} finally {
		fx.cleanup();
	}
});

test("workspace staging defaults to .tmp/web-research, accepts explicit contained dirs, and rejects escape/symlinks", async () => {
	const fx = fixture("workspace-staging-");
	try {
		assert.equal(validateWebConfig({ policy: { mode: "public" } }, fx.agent, fx.workspace), undefined);
		assert.equal(
			validateWebConfig(
				{ policy: { mode: "public" }, stagingDir: path.join(fx.workspace, "custom-stage") },
				fx.agent,
				fx.workspace,
			),
			undefined,
		);
		assert.equal(
			validateWebConfig(
				{ policy: { mode: "public" }, stagingDir: path.join(fx.agent, "agent-stage") },
				fx.agent,
				fx.workspace,
			),
			undefined,
		);
		assert.ok(
			validateWebConfig({ policy: { mode: "public" }, stagingDir: fx.workspace }, fx.agent, fx.workspace)?.includes(
				"stagingDir",
			),
		);
		assert.ok(
			validateWebConfig(
				{ policy: { mode: "public" }, stagingDir: path.join(fx.workspace, "..", "outside") },
				fx.agent,
				fx.workspace,
			)?.includes("stagingDir"),
		);
		const outside = path.join(fx.base, "outside-staging");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, path.join(fx.workspace, "link"));
		assert.ok(
			validateWebConfig(
				{ policy: { mode: "public" }, stagingDir: path.join(fx.workspace, "link", "missing-leaf") },
				fx.agent,
				fx.workspace,
			)?.includes("symlink"),
		);
		assert.equal(
			validateWebConfig(
				{ policy: { mode: "public" }, stagingDir: path.join(fx.workspace, "real-stage") },
				fx.agent,
			) !== undefined,
			true,
			"without workspace, a workspace-only stagingDir is rejected",
		);

		writeFileSync(path.join(fx.workspace, "STATE.md"), "state snapshot");
		writeFileSync(path.join(fx.workspace, "CONTEXT.md"), "context snapshot");
		writeFileSync(path.join(fx.workspace, "notes.md"), "notes snapshot");
		const topBefore = readdirSync(fx.workspace).filter((name) => name !== ".tmp");

		const explicitStage = path.join(fx.workspace, "chosen-stage");
		const explicitFeature = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			config: { policy: { mode: "public" }, stagingDir: explicitStage },
			dnsResolve: fakeDns(),
			fetchImpl: async () => response(MINIMAL_PDF, "application/pdf"),
		});
		const explicitTools: ToolRegistration[] = [];
		explicitFeature.register(makeFeatureContext((tool) => explicitTools.push(tool), fx.workspace));
		const explicitFetch = explicitTools.find((tool) => tool.name === "web_fetch")!;
		const explicitParsed = JSON.parse(
			(
				await explicitFetch.execute(
					{
						toolCallId: "explicit-stage",
						sessionId: "s1",
						cwd: fx.workspace,
						sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
					},
					{ url: "https://example.com/doc.pdf" },
				)
			).content[0]?.text ?? "{}",
		);
		assert.equal(explicitParsed.ok, true);
		assert.ok(explicitParsed.staging.path.startsWith(explicitStage + path.sep));
		assert.equal(existsSync(path.join(fx.workspace, ".tmp")), false);

		const defaultFeature = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			dnsResolve: fakeDns(),
			fetchImpl: async () => response(MINIMAL_PDF, "application/pdf"),
		});
		const defaultTools: ToolRegistration[] = [];
		defaultFeature.register(makeFeatureContext((tool) => defaultTools.push(tool), fx.workspace));
		const defaultFetch = defaultTools.find((tool) => tool.name === "web_fetch")!;
		const invoke = async () =>
			JSON.parse(
				(
					await defaultFetch.execute(
						{
							toolCallId: "default-stage",
							sessionId: "s1",
							cwd: fx.workspace,
							sandbox: { mode: "workspace-write", workspace: fx.workspace, writableRoots: [fx.workspace] },
						},
						{ url: "https://example.com/doc.pdf" },
					)
				).content[0]?.text ?? "{}",
			);
		const first = await invoke();
		const second = await invoke();
		const defaultStage = path.join(fx.workspace, ".tmp", "web-research");
		assert.ok(first.staging.path.startsWith(defaultStage + path.sep));
		assert.equal(second.staging.path, first.staging.path, "identical bytes reuse the same staging path");
		assert.equal(existsSync(first.staging.path), true);
		assert.equal(readdirSync(defaultStage).filter((name) => name.endsWith(".pdf")).length, 1);
		assert.equal(readFileSync(path.join(fx.workspace, "STATE.md"), "utf8"), "state snapshot");
		assert.equal(readFileSync(path.join(fx.workspace, "CONTEXT.md"), "utf8"), "context snapshot");
		assert.equal(readFileSync(path.join(fx.workspace, "notes.md"), "utf8"), "notes snapshot");
		assert.deepEqual(
			readdirSync(fx.workspace)
				.filter((name) => name !== ".tmp")
				.sort(),
			[...topBefore, "chosen-stage"].sort(),
		);
	} finally {
		fx.cleanup();
	}
});

test("web_fetch validates PDF magic, rejects HTML/login pages, and reports complete evidence fields", async () => {
	const fx = fixture("pdf-guard-");
	try {
		const stage = path.join(fx.workspace, "stage");
		let mode: "html" | "html-login" | "fake-pdf-html" | "fake-pdf-text" | "pdf-path-html" | "pdf-valid" = "html";
		const pdfBytes = Buffer.from(MINIMAL_PDF);
		const services = createWebServices({
			config: { policy: { mode: "public" }, stagingDir: stage, limits: baseLimits() },
			dnsResolve: fakeDns(),
			fetchImpl: async () => {
				if (mode === "html") return response("<html><body><p>Normal article</p></body></html>", "text/html");
				if (mode === "html-login")
					return response("<html><body>Please login with password</body></html>", "text/html");
				if (mode === "fake-pdf-html")
					return response(
						"<html><body><form><input type='password' name='p'>Please sign in</form></body></html>",
						"application/pdf",
					);
				if (mode === "fake-pdf-text") return response("not a pdf payload", "application/pdf");
				if (mode === "pdf-path-html")
					return response("<html><body>Please login with password</body></html>", "text/html");
				return response(pdfBytes, "application/pdf");
			},
		});
		const tools = createResearchTools(services);
		const webFetch = tools.find((tool) => tool.name === "web_fetch")!;
		const fetchJson = async (url: string) =>
			JSON.parse((await webFetch.execute("f", { url })).content[0]?.text ?? "{}");

		const html = await services.fetchPage({ url: "https://example.com/article" });
		assert.equal(html.contentKind, "html");
		assert.equal(html.source, "example.com");
		assert.equal(html.evidenceLevel, "downloaded");
		assert.match(html.contentSha256, /^[0-9a-f]{64}$/);
		assert.equal(html.truncated, false);
		assert.ok(html.warnings.some((warning) => warning.includes("HTML reduced to text")));
		assert.equal(
			html.warnings.some((warning) => /login page/i.test(warning)),
			false,
		);

		mode = "html-login";
		const loginHtml = await services.fetchPage({ url: "https://example.com/account" });
		assert.equal(loginHtml.ok, true);
		assert.equal(loginHtml.contentKind, "html");
		assert.equal(loginHtml.binary, undefined);
		assert.ok(
			loginHtml.warnings.some(
				(warning) => warning.includes("login/authentication markers") && warning.includes("full text not obtained"),
			),
		);

		mode = "fake-pdf-html";
		await assert.rejects(
			() => services.fetchPage({ url: "https://example.com/doc.pdf" }),
			(error: unknown) =>
				error instanceof WebError &&
				error.code === "E_WEB_CONTENT_TYPE" &&
				/full text not obtained/i.test(error.detail) &&
				/login/i.test(error.detail),
		);
		const fakeTool = await fetchJson("https://example.com/doc.pdf");
		assert.equal(fakeTool.ok, false);
		assert.equal(fakeTool.code, "E_WEB_CONTENT_TYPE");
		assert.match(fakeTool.detail, /full text not obtained/);
		assert.match(fakeTool.detail, /login/i);
		assert.equal(existsSync(stage), false, "rejected HTML/login page is not staged as PDF");

		mode = "fake-pdf-text";
		await assert.rejects(
			() => services.fetchPage({ url: "https://example.com/doc.pdf" }),
			(error: unknown) =>
				error instanceof WebError &&
				error.code === "E_WEB_CONTENT_TYPE" &&
				/full text not obtained/i.test(error.detail),
		);
		mode = "pdf-path-html";
		await assert.rejects(
			() => services.fetchPage({ url: "https://example.com/paper.pdf" }),
			(error: unknown) =>
				error instanceof WebError &&
				error.code === "E_WEB_CONTENT_TYPE" &&
				/full text not obtained/i.test(error.detail) &&
				/login/i.test(error.detail),
		);
		assert.equal(existsSync(stage), false);

		mode = "pdf-valid";
		const pdf = await services.fetchPage({ url: "https://example.com/doc.pdf" });
		assert.equal(pdf.contentKind, "pdf");
		assert.equal(pdf.binary, true);
		assert.equal(pdf.evidenceLevel, "downloaded");
		assert.equal(pdf.contentSha256, crypto.createHash("sha256").update(pdfBytes).digest("hex"));
		assert.equal(pdf.versionKind, "unknown");
		assert.equal(pdf.version, null);
		assert.equal(pdf.truncated, false);
		assert.equal(pdf.source, "example.com");
		assert.ok(pdf.staging?.path.startsWith(stage + path.sep));
		const again = await services.fetchPage({ url: "https://example.com/doc.pdf" });
		assert.equal(again.staging?.path, pdf.staging?.path);
		assert.equal(readdirSync(stage).filter((name) => name.endsWith(".pdf")).length, 1);
	} finally {
		fx.cleanup();
	}
});

test("paper_fetch supports URL PDF and supplement, verifies expected fields only with extracted text, and rejects fake PDFs", async () => {
	const fx = fixture("paper-fetch-");
	try {
		const stage = path.join(fx.workspace, "stage");
		const pdfBytes = Buffer.from(MINIMAL_PDF);
		const gzipBytes = zlib.gzipSync("synthetic supplement gzip");
		const zipBytes = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from("synthetic zip bytes")]);
		const csvBytes = Buffer.from("column,value\na,1\n");
		const fetchImpl = async (url: string) => {
			const target = new URL(url);
			if (target.hostname === "export.arxiv.org" && target.pathname.includes("/pdf/")) {
				return response(pdfBytes, "application/pdf");
			}
			if (target.hostname === "export.arxiv.org" && target.pathname.includes("/e-print/")) {
				return response(gzipBytes, "application/gzip");
			}
			if (target.pathname.endsWith("login.pdf")) {
				return response(
					"<html><body><form><input type='password'>Please login</form></body></html>",
					"application/pdf",
				);
			}
			if (target.pathname.endsWith("html.pdf")) {
				return response("<html><body>Please login with password</body></html>", "text/html");
			}
			if (target.pathname.endsWith("article.pdf")) return response(pdfBytes, "application/pdf");
			if (target.pathname.endsWith("supplement.zip")) return response(zipBytes, "application/zip");
			if (target.pathname.endsWith("supplement.gz")) return response(gzipBytes, "application/gzip");
			if (target.pathname.endsWith("data.csv")) return response(csvBytes, "text/csv");
			if (target.pathname.endsWith("bad.zip")) return response("notzip", "application/zip");
			if (target.pathname.endsWith("login.txt"))
				return response("<html><body>Please login with password</body></html>", "text/plain");
			return response("not found", "text/plain", 404);
		};
		const services = createWebServices({
			config: { policy: { mode: "public" }, stagingDir: stage, limits: baseLimits() },
			dnsResolve: fakeDns(),
			fetchImpl,
		});
		const tools = createResearchTools(services);
		const paperFetch = tools.find((tool) => tool.name === "paper_fetch")!;
		const parse = (result: { readonly content: ReadonlyArray<{ readonly text?: string }> }) =>
			JSON.parse(result.content[0]?.text ?? "{}");
		const exec = async (params: Record<string, unknown>, ctx?: unknown) =>
			parse(
				await paperFetch.execute(
					"pf",
					params,
					undefined,
					undefined,
					ctx ?? {
						cwd: fx.workspace,
						signal: undefined,
					},
				),
			);

		const urlPdf = await exec({ url: "https://publisher.example/article.pdf" });
		assert.equal(urlPdf.ok, true);
		assert.equal(urlPdf.kind, "pdf");
		assert.equal(urlPdf.contentKind, "pdf");
		assert.equal(urlPdf.source, "publisher.example");
		assert.equal(urlPdf.url, "https://publisher.example/article.pdf");
		assert.match(urlPdf.retrievedAt, /^\d{4}-\d{2}-\d{2}T/);
		assert.equal(urlPdf.version, null);
		assert.equal(urlPdf.versionKind, "unknown");
		assert.equal(urlPdf.contentSha256, crypto.createHash("sha256").update(pdfBytes).digest("hex"));
		assert.equal(urlPdf.truncated, false);
		assert.equal(urlPdf.evidenceLevel, "downloaded");
		assert.equal(urlPdf.verification.status, "unchecked");
		assert.ok(urlPdf.staging.path.startsWith(stage + path.sep));
		assert.equal(urlPdf.staging.contentKind, "pdf");
		assert.equal(urlPdf.staging.version, null);
		assert.equal(urlPdf.staging.evidenceLevel, "downloaded");

		const { ctx: pdfCtx } = makePdfBashCtx("Attention Match\nA. Author\n");
		const matched = await exec(
			{
				url: "https://publisher.example/article.pdf",
				expected: { title: "Attention Match", authors: ["A. Author"] },
			},
			pdfCtx,
		);
		assert.equal(matched.verification.status, "matched");
		assert.equal(matched.verification.fields.title.status, "matched");
		assert.equal(matched.verification.fields.authors.status, "matched");
		assert.equal(matched.staging.path, urlPdf.staging.path, "same download reuses the same staging path");

		const mismatched = await exec(
			{
				url: "https://publisher.example/article.pdf",
				expected: { title: "Different Title" },
			},
			pdfCtx,
		);
		assert.equal(mismatched.verification.status, "mismatch");
		assert.equal(mismatched.verification.fields.title.status, "mismatch");

		const unchecked = await exec({
			url: "https://publisher.example/article.pdf",
			expected: { title: "Attention Match" },
		});
		assert.equal(unchecked.verification.status, "unchecked");
		assert.ok(unchecked.warnings.some((warning: string) => warning.includes("verification is unchecked")));

		const arxivMatched = await exec(
			{
				arxivId: "2301.12345v2",
				kind: "pdf",
				expected: { title: "Attention Match", authors: ["A. Author"], version: "v2" },
			},
			pdfCtx,
		);
		assert.equal(arxivMatched.ok, true);
		assert.equal(arxivMatched.version, 2);
		assert.equal(arxivMatched.versionKind, "preprint");
		assert.equal(arxivMatched.contentKind, "pdf");
		assert.equal(arxivMatched.staging.version, 2);
		assert.equal(arxivMatched.verification.status, "matched");
		assert.equal(arxivMatched.verification.fields.version.status, "matched");

		const versionMismatch = await exec(
			{
				arxivId: "2301.12345v2",
				kind: "pdf",
				expected: { version: 3 },
			},
			pdfCtx,
		);
		assert.equal(versionMismatch.verification.status, "mismatch");
		assert.equal(versionMismatch.verification.fields.version.actual, 2);

		for (const [url, expectedExt] of [
			["https://publisher.example/supplement.zip", ".zip"],
			["https://publisher.example/supplement.gz", ".gz"],
			["https://publisher.example/data.csv", ".csv"],
		] as const) {
			const supplement = await exec({
				url,
				kind: "supplement",
				expected: { title: "Should stay unchecked" },
			});
			assert.equal(supplement.ok, true, url);
			assert.equal(supplement.kind, "supplement");
			assert.equal(supplement.contentKind, "supplement");
			assert.equal(supplement.evidenceLevel, "downloaded");
			assert.equal(supplement.staging.path.endsWith(expectedExt), true, url);
			assert.ok(supplement.warnings.some((warning: string) => warning.includes("supplement")));
			assert.ok(
				supplement.warnings.some((warning: string) => warning.includes("not treated as the paper full text")),
			);
			assert.equal(supplement.verification.status, "unchecked");
		}

		for (const [url, kind] of [
			["https://publisher.example/login.pdf", "pdf"],
			["https://publisher.example/html.pdf", "pdf"],
			["https://publisher.example/bad.zip", "supplement"],
			["https://publisher.example/login.txt", "supplement"],
		] as const) {
			const beforeFiles = existsSync(stage) ? readdirSync(stage).length : 0;
			const rejected = await exec({ url, kind });
			assert.equal(rejected.ok, false, `${url} must not succeed`);
			assert.equal(rejected.code, "E_WEB_CONTENT_TYPE", url);
			assert.match(rejected.detail, /not obtained/i, url);
			if (url.endsWith(".pdf") || url.endsWith("login.txt"))
				assert.match(rejected.detail, /full text not obtained/i, url);
			const afterFiles = existsSync(stage) ? readdirSync(stage).length : 0;
			assert.equal(afterFiles, beforeFiles, `${url} must not write a staged file`);
		}

		for (const params of [
			{},
			{ arxivId: "2301.12345", url: "https://publisher.example/article.pdf" },
			{ arxivId: "2301.12345", kind: "supplement" },
			{ url: "https://publisher.example/article.pdf", kind: "bad" },
		]) {
			const invalid = await exec(params);
			assert.equal(invalid.ok, false, JSON.stringify(params));
			assert.equal(invalid.code, "E_WEB_INPUT", JSON.stringify(params));
		}
		await assert.rejects(
			() => services.paperFetch({ url: "https://publisher.example/login.pdf", kind: "pdf" }),
			(error: unknown) =>
				error instanceof WebError &&
				error.code === "E_WEB_CONTENT_TYPE" &&
				/full text not obtained/i.test(error.detail),
		);
	} finally {
		fx.cleanup();
	}
});

test("web feature offline option forces policy off before any transport or DNS", async () => {
	const fx = fixture("offline-");
	try {
		let dnsCalls = 0;
		let fetchCalls = 0;
		const feature = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			offline: true,
			config: {
				policy: { mode: "public", allowedDomains: ["example.com"] },
				stagingDir: path.join(fx.workspace, "stage"),
			},
			dnsResolve: async () => {
				dnsCalls += 1;
				return [{ address: "93.184.216.34", family: 4 }];
			},
			fetchImpl: async () => {
				fetchCalls += 1;
				return response("never", "text/plain");
			},
		});
		assert.deepEqual(feature.plannedToolNames, []);
		const registered: ToolRegistration[] = [];
		feature.register(makeFeatureContext((tool) => registered.push(tool), fx.workspace));
		assert.equal(registered.length, 0);
		assert.equal(dnsCalls, 0);
		assert.equal(fetchCalls, 0);

		const explicitOff = createWebResearchFeature({
			agentDir: fx.agent,
			workspace: fx.workspace,
			config: { policy: { mode: "off" }, stagingDir: path.join(fx.workspace, "stage") },
			dnsResolve: async () => {
				dnsCalls += 1;
				return [{ address: "93.184.216.34", family: 4 }];
			},
			fetchImpl: async () => {
				fetchCalls += 1;
				return response("never", "text/plain");
			},
		});
		assert.deepEqual(explicitOff.plannedToolNames, []);
		const explicitTools: ToolRegistration[] = [];
		explicitOff.register(makeFeatureContext((tool) => explicitTools.push(tool), fx.workspace));
		assert.equal(explicitTools.length, 0);
		assert.equal(dnsCalls, 0);
		assert.equal(fetchCalls, 0);
	} finally {
		fx.cleanup();
	}
});
