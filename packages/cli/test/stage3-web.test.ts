import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolResult } from "@physgo/contracts";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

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

const WEB_TOOL_NAMES = ["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"] as const;

function makeFixture() {
	const root = mkdtempSync(join(tmpdir(), "stage3-web-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const env: NodeJS.ProcessEnv = {
		HOME: homeDir,
		TMPDIR: tmpDir,
		PI_CODING_AGENT_DIR: agentDir,
	};
	return { root, cwd, agentDir, homeDir, tmpDir, env };
}

function response(body: string | Buffer, type: string, status = 200) {
	return new Response(body as ConstructorParameters<typeof Response>[0], {
		status,
		headers: { "content-type": type },
	});
}

function parseResult(result: ToolResult): any {
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	return JSON.parse(text || "{}");
}

function webNames(tools: readonly string[]): string[] {
	return WEB_TOOL_NAMES.filter((name) => tools.includes(name));
}

function webFetchOptions(counters: { fetch: number; dns: number }, responses?: (url: URL) => Response) {
	return {
		dnsResolve: async () => {
			counters.dns += 1;
			return [{ address: "93.184.216.34", family: 4 }];
		},
		fetchImpl: async (url: string) => {
			counters.fetch += 1;
			const target = new URL(url);
			if (responses) return responses(target);
			if (target.pathname.endsWith(".pdf")) return response(MINIMAL_PDF, "application/pdf");
			if (target.pathname.endsWith(".csv")) return response("column,value\na,1\n", "text/csv");
			return response(
				"<html><head><title>Stage3</title></head><body>synthetic web content</body></html>",
				"text/html",
			);
		},
	};
}

async function openHost(
	fx: ReturnType<typeof makeFixture>,
	overrides: Partial<RuntimeHostOptions> = {},
): Promise<Awaited<ReturnType<typeof createRuntimeHost>>> {
	const base: RuntimeHostOptions = {
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		env: fx.env,
		productTools: true,
		probeSandbox: () => ({ ok: true, message: "synthetic capability" }),
		includeSubagents: false,
		includeGoal: false,
	};
	return createRuntimeHost({ ...base, ...overrides });
}

test("stage3 ordinary workspace: public web tools, workspace staging reuse, paper supplement and unchanged project state", async () => {
	const fx = makeFixture();
	try {
		const projectDir = join(fx.cwd, "PhysGo");
		mkdirSync(projectDir);
		writeFileSync(join(projectDir, "state.json"), JSON.stringify({ phase: "01" }));
		writeFileSync(join(projectDir, "STATE.md"), "state snapshot");
		writeFileSync(join(fx.cwd, "CONTEXT.md"), "context snapshot");
		writeFileSync(join(fx.cwd, "notes.md"), "notes snapshot");
		const stateBefore = {
			state: readFileSync(join(projectDir, "state.json"), "utf8"),
			mirror: readFileSync(join(projectDir, "STATE.md"), "utf8"),
			context: readFileSync(join(fx.cwd, "CONTEXT.md"), "utf8"),
			notes: readFileSync(join(fx.cwd, "notes.md"), "utf8"),
		};
		const topBefore = readdirSync(fx.cwd).filter((name) => name !== ".tmp");

		const counters = { fetch: 0, dns: 0 };
		const host = await openHost(fx, {
			webResearchOptions: webFetchOptions(counters),
		});
		let stagedPath = "";
		try {
			assert.deepEqual(webNames(host.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const search = await host.runtime.executeTool("web_search", { query: "synthetic" });
			assert.equal(search.isError, true);
			const searchPayload = parseResult(search);
			assert.equal(searchPayload.code, "E_WEB_CONFIG");
			assert.match(searchPayload.detail, /no search provider configured/);

			const fetched = await host.runtime.executeTool("web_fetch", { url: "https://example.com/doc.pdf" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
			const payload = parseResult(fetched);
			assert.equal(payload.ok, true);
			assert.equal(payload.contentKind, "pdf");
			assert.equal(payload.binary, true);
			assert.equal(payload.evidenceLevel, "downloaded");
			assert.equal(payload.versionKind, "unknown");
			assert.equal(payload.truncated, false);
			assert.match(payload.contentSha256, /^[0-9a-f]{64}$/);
			const expectedStaging = join(fx.cwd, ".tmp", "web-research");
			stagedPath = String(payload.staging.path);
			assert.ok(stagedPath.startsWith(expectedStaging + "/"), stagedPath);
			assert.equal(existsSync(stagedPath), true);
			assert.equal(
				payload.contentSha256,
				crypto.createHash("sha256").update(Buffer.from(MINIMAL_PDF)).digest("hex"),
			);

			const again = await host.runtime.executeTool("web_fetch", { url: "https://example.com/doc.pdf" });
			assert.notEqual(again.isError, true, JSON.stringify(again));
			assert.equal(parseResult(again).staging.path, stagedPath, "same bytes reuse the same staging path");
			assert.equal(readdirSync(expectedStaging).filter((name) => name.endsWith(".pdf")).length, 1);

			const supplement = await host.runtime.executeTool("paper_fetch", {
				url: "https://example.com/data.csv",
				kind: "supplement",
			});
			assert.notEqual(supplement.isError, true, JSON.stringify(supplement));
			const supplementPayload = parseResult(supplement);
			assert.equal(supplementPayload.ok, true);
			assert.equal(supplementPayload.kind, "supplement");
			assert.equal(supplementPayload.contentKind, "supplement");
			assert.equal(supplementPayload.evidenceLevel, "downloaded");
			assert.ok(String(supplementPayload.staging.path).startsWith(expectedStaging + "/"));
			assert.ok(supplementPayload.staging.path.endsWith(".csv"));
			assert.ok(supplementPayload.warnings.some((warning: string) => warning.includes("supplement")));
			assert.ok(
				supplementPayload.warnings.some((warning: string) =>
					warning.includes("not treated as the paper full text"),
				),
			);
			assert.equal(supplementPayload.verification.status, "unchecked");
			assert.equal(supplementPayload.staging.textPath, undefined);

			assert.equal(readFileSync(join(projectDir, "state.json"), "utf8"), stateBefore.state);
			assert.equal(readFileSync(join(projectDir, "STATE.md"), "utf8"), stateBefore.mirror);
			assert.equal(readFileSync(join(fx.cwd, "CONTEXT.md"), "utf8"), stateBefore.context);
			assert.equal(readFileSync(join(fx.cwd, "notes.md"), "utf8"), stateBefore.notes);
			assert.deepEqual(
				readdirSync(fx.cwd)
					.filter((name) => name !== ".tmp")
					.sort(),
				[...topBefore].sort(),
			);
			assert.equal(counters.fetch, 3);
			assert.equal(counters.dns, 3);
		} finally {
			await host.dispose();
		}

		// Rebuild/host-switch simulation: a fresh host in the same workspace exposes the
		// same public web tools and reuses the existing staging path.
		const counters2 = { fetch: 0, dns: 0 };
		const rebuilt = await openHost(fx, { webResearchOptions: webFetchOptions(counters2) });
		try {
			assert.deepEqual(webNames(rebuilt.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const fetched = await rebuilt.runtime.executeTool("web_fetch", { url: "https://example.com/doc.pdf" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
			assert.equal(parseResult(fetched).staging.path, stagedPath);
			assert.equal(counters2.fetch, 1);
			assert.equal(counters2.dns, 1);
		} finally {
			await rebuilt.dispose();
		}
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("stage3 offline flag propagates into subagent host env, worker runtime env and web precheck", () => {
	const hostSource = readFileSync(new URL("../src/subagent-host.ts", import.meta.url), "utf8");
	assert.match(hostSource, /sourceEnv\.PI_OFFLINE/u, "subagent child env must carry PI_OFFLINE");
	const workerSource = readFileSync(new URL("../src/subagent-worker.ts", import.meta.url), "utf8");
	assert.match(
		workerSource,
		/createRuntimeHost\(\{[\s\S]*PI_OFFLINE: process\.env\.PI_OFFLINE[\s\S]*includeWebResearch: runtimeConfig/,
	);
	assert.match(workerSource, /process\.env\.PI_OFFLINE/u, "worker host env must carry PI_OFFLINE");
});

test("stage3 explicit offline env forces host web policy off on create and rebuild with zero requests; normal rebuild restores public", async () => {
	const fx = makeFixture();
	try {
		const offlineConfigs: Array<Record<string, unknown> | undefined> = [
			undefined,
			{ policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "research" } },
		];
		for (const config of offlineConfigs) {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const counters = { fetch: 0, dns: 0 };
				const host = await openHost(fx, {
					env: { ...fx.env, PI_OFFLINE: "1" },
					webResearchOptions: {
						...(config ? { config: config as any } : {}),
						...webFetchOptions(counters),
					},
				});
				try {
					assert.deepEqual(webNames(host.runtime.activeToolNames), []);
					assert.deepEqual(webNames(host.runtime.tools.map((tool) => tool.name)), []);
					const blocked = await host.runtime
						.executeTool("web_fetch", { url: "https://example.com/doc.pdf" })
						.catch((error: unknown) => ({
							isError: true,
							content: [{ type: "text" as const, text: String(error) }],
						}));
					assert.equal(blocked.isError, true);
					assert.equal(counters.fetch, 0);
					assert.equal(counters.dns, 0);
				} finally {
					await host.dispose();
				}
			}
		}

		const counters = { fetch: 0, dns: 0 };
		const online = await openHost(fx, { webResearchOptions: webFetchOptions(counters) });
		try {
			assert.deepEqual(webNames(online.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const fetched = await online.runtime.executeTool("web_fetch", { url: "https://example.com/doc" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
			assert.equal(counters.fetch, 1);
			assert.equal(counters.dns, 1);
		} finally {
			await online.dispose();
		}

		const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
		const offlinePropagation =
			mainSource.match(
				/\.\.\.\(process\.env\.PI_OFFLINE === undefined \? \{\} : \{ PI_OFFLINE: process\.env\.PI_OFFLINE \}\)/g,
			) ?? [];
		assert.ok(offlinePropagation.length >= 2, "main.ts env construction must propagate PI_OFFLINE");
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("stage3 workflow read and local hosts compose web tools, fetch, and stay offline when PI_OFFLINE is set", async () => {
	const fx = makeFixture();
	try {
		const project = join(fx.cwd, "project");
		const work = join(fx.cwd, "work");
		mkdirSync(project);
		mkdirSync(work);
		writeFileSync(join(fx.agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));

		for (const mode of ["read", "local"] as const) {
			const counters = { fetch: 0, dns: 0 };
			const host = await openHost(fx, {
				workflow: mode,
				...(mode === "local" ? { workflowWriteRoot: work } : {}),
				decisionPort: {
					async request({ requestId }) {
						return { requestId, action: "deny" };
					},
				},
				webResearchOptions: webFetchOptions(counters),
			});
			try {
				assert.ok(host.runtime.activeToolNames.includes("workflow_read"), mode);
				assert.equal(host.runtime.activeToolNames.includes("workflow_apply"), mode === "local");
				assert.deepEqual(webNames(host.runtime.activeToolNames), [...WEB_TOOL_NAMES], mode);
				const fetched = await host.runtime.executeTool("web_fetch", { url: "https://example.com/workflow-doc" });
				assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
				const payload = parseResult(fetched);
				assert.equal(payload.ok, true);
				assert.equal(payload.contentKind, "html");
				assert.match(payload.text, /synthetic web content/);
				assert.equal(counters.fetch, 1, mode);
				assert.equal(counters.dns, 1, mode);
			} finally {
				await host.dispose();
			}
		}

		const offlineCounters = { fetch: 0, dns: 0 };
		const offline = await openHost(fx, {
			workflow: "local",
			workflowWriteRoot: work,
			env: { ...fx.env, PI_OFFLINE: "1" },
			webResearchOptions: webFetchOptions(offlineCounters),
		});
		try {
			assert.equal(offline.runtime.activeToolNames.includes("workflow_read"), true);
			assert.deepEqual(webNames(offline.runtime.activeToolNames), []);
			const blocked = await offline.runtime
				.executeTool("web_fetch", { url: "https://example.com/workflow-doc" })
				.catch((error: unknown) => ({
					isError: true,
					content: [{ type: "text" as const, text: String(error) }],
				}));
			assert.equal(blocked.isError, true);
			assert.equal(offlineCounters.fetch, 0);
			assert.equal(offlineCounters.dns, 0);
		} finally {
			await offline.dispose();
		}

		// Fresh read-mode session after dispose (resume/switch simulation).
		const counters = { fetch: 0, dns: 0 };
		const resumed = await openHost(fx, {
			workflow: "read",
			webResearchOptions: webFetchOptions(counters),
		});
		try {
			assert.deepEqual(webNames(resumed.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const fetched = await resumed.runtime.executeTool("web_fetch", { url: "https://example.com/workflow-doc" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
		} finally {
			await resumed.dispose();
		}
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("stage3 host staging prefers explicit contained dirs and rejects out-of-root or symlink staging", async () => {
	const fx = makeFixture();
	try {
		const custom = join(fx.cwd, "custom-stage");
		const counters = { fetch: 0, dns: 0 };
		const host = await openHost(fx, {
			webResearchOptions: {
				config: { policy: { mode: "public" }, stagingDir: custom },
				...webFetchOptions(counters),
			},
		});
		try {
			assert.deepEqual(webNames(host.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const fetched = await host.runtime.executeTool("web_fetch", { url: "https://example.com/doc.pdf" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
			const payload = parseResult(fetched);
			assert.ok(String(payload.staging.path).startsWith(custom + "/"));
			assert.equal(existsSync(join(fx.cwd, ".tmp")), false);
		} finally {
			await host.dispose();
		}

		const agentStage = join(fx.agentDir, "agent-stage");
		const counters2 = { fetch: 0, dns: 0 };
		const agentHost = await openHost(fx, {
			webResearchOptions: {
				config: { policy: { mode: "public" }, stagingDir: agentStage },
				...webFetchOptions(counters2),
			},
		});
		try {
			assert.deepEqual(webNames(agentHost.runtime.activeToolNames), [...WEB_TOOL_NAMES]);
			const fetched = await agentHost.runtime.executeTool("web_fetch", { url: "https://example.com/doc.pdf" });
			assert.notEqual(fetched.isError, true, JSON.stringify(fetched));
			assert.ok(String(parseResult(fetched).staging.path).startsWith(agentStage + "/"));
		} finally {
			await agentHost.dispose();
		}

		const outside = join(fx.root, "outside-stage");
		mkdirSync(outside);
		symlinkSync(outside, join(fx.cwd, "link"));
		for (const stagingDir of [outside, fx.cwd, join(fx.cwd, "link", "missing-leaf")]) {
			const counters3 = { fetch: 0, dns: 0 };
			const badHost = await openHost(fx, {
				webResearchOptions: {
					config: { policy: { mode: "public" }, stagingDir },
					...webFetchOptions(counters3),
				},
			});
			try {
				assert.deepEqual(webNames(badHost.runtime.activeToolNames), [], stagingDir);
				assert.deepEqual(webNames(badHost.runtime.tools.map((tool) => tool.name)), [], stagingDir);
				assert.equal(counters3.fetch, 0);
				assert.equal(counters3.dns, 0);
			} finally {
				await badHost.dispose();
			}
		}
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});
