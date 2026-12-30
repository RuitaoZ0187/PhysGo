import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseWorkingCheckpoint, STATE_ANCHOR_MARKER } from "@physgo/compaction";
import * as tree from "@physgo/subagents";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { completedVersion, recoverCompletedSession } from "../src/subagent-suspend.ts";
import { buildCheckpointFromPrompt, legacySentinel } from "./fixtures/checkpoint-model.ts";

interface CompletionRequest {
	max_tokens?: number;
	max_completion_tokens?: number;
	messages: { role: string; content: string | null | { text?: string }[] }[];
	tools?: { function: { name: string } }[];
}

for (const mode of ["default", "manual", "auto"] as const) {
	test(
		`Real worker threshold compaction (${mode}) survives suspension and cold recovery without tool widening`,
		{ timeout: 30000 },
		async (t) => {
			const root = mkdtempSync(join(tmpdir(), "child-compaction-"));
			const [workspace, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) =>
				join(root, name),
			);
			for (const dir of [workspace, agentDir, homeDir, tmpDir]) mkdirSync(dir);
			const model = "threshold-worker",
				provider = "synthetic-worker";
			const summaries: string[] = [],
				projections: string[] = [],
				invocations: string[][] = [];
			const label = "RETAINED_CHECKPOINT_A";
			let requestError: unknown;
			const server = createServer(async (req, res) => {
				try {
					let body = "";
					for await (const chunk of req) body += chunk;
					const request: CompletionRequest = JSON.parse(body);
					const text = request.messages
						.map((m) =>
							Array.isArray(m.content) ? m.content.map((c) => c.text ?? "").join("") : (m.content ?? ""),
						)
						.join("\n");
					const tools = request.tools?.map((t) => t.function.name).sort() ?? [];
					let content = "",
						call = false,
						usage = 12000;
					if (!tools.length) {
						if (text.includes("## Host metadata")) {
							summaries.push("working");
							content = buildCheckpointFromPrompt(text, label);
						} else {
							if (mode === "manual") assert.equal(request.max_tokens ?? request.max_completion_tokens, 16_384);
							summaries.push("native");
							content = legacySentinel;
						}
					} else {
						invocations.push(tools);
						projections.push(text);
						const last = request.messages.at(-1);
						if (
							last?.role === "user" &&
							(!text.includes("TAIL_USER") || text.includes("WARM_FOLLOW_UP") || text.includes("COLD_FOLLOW_UP"))
						) {
							call = true;
						} else if (last?.role === "user") {
							// Keep a whole final turn under Pi's default 20,000-token retention window.
							// Together the last user and assistant blocks just exceed that window.
							content = `TAIL_REPLY ${"tail ".repeat(15500)}`;
							usage = 55000;
						} else if (text.includes("COLD_FOLLOW_UP")) {
							content = "COLD_REPLY";
						} else if (text.includes("WARM_FOLLOW_UP")) {
							content = "WARM_REPLY";
						} else {
							content = `OLD_RAW_ANSWER ${"old ".repeat(6000)}`;
						}
					}
					res.writeHead(200, { "Content-Type": "text/event-stream" });
					const delta = call
						? {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: `listing_${invocations.length}`,
										type: "function",
										function: { name: "ls", arguments: '{"path":"."}' },
									},
								],
							}
						: { role: "assistant", content };
					const emit = (delta: unknown, finish_reason: string | null, usage?: object) =>
						res.write(
							`data: ${JSON.stringify({
								id: "x",
								object: "chat.completion.chunk",
								model,
								choices: [{ index: 0, delta, finish_reason }],
								usage,
							})}\n\n`,
						);
					emit(delta, null);
					emit({}, call ? "tool_calls" : "stop", {
						prompt_tokens: usage,
						completion_tokens: 32,
						total_tokens: usage + 32,
					});
					res.end("data: [DONE]\n\n");
				} catch (err) {
					requestError = err;
					res.writeHead(400);
					res.end("invalid fixture request");
				}
			});
			let host: tree.SubagentHostPort | undefined;
			t.after(async () => {
				await host?.shutdown?.();
				server.closeAllConnections();
				server.close();
				rmSync(root, { recursive: true, force: true });
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			assert.ok(address && typeof address !== "string");
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({ [provider]: { type: "api_key", key: "test-loopback" } }),
				{ mode: 0o600 },
			);
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: `http://127.0.0.1:${address.port}/v1`,
							api: "openai-completions",
							models: [{ id: model, name: model, contextWindow: 64000, maxTokens: 24000 }],
						},
					},
				}),
				{ mode: 0o600 },
			);
			if (mode !== "default")
				writeFileSync(join(agentDir, "compaction.json"), JSON.stringify({ schemaVersion: 1, mode }), {
					mode: 0o600,
				});
			const task = "INITIAL_SCREEN";
			const r: tree.SubagentHostStartRequest = {
				role: "worker",
				alias: "worker-1",
				task,
				systemPrompt: "Synthetic",
				contextMode: "clean",
				taskMode: "evidence",
				payload: tree.buildContextPayload({ mode: "clean", task }),
				route: { model, provider, thinking: "off" },
				parentSessionId: "cold-threshold",
				parentGeneration: 1,
				idleSuspendMinutes: 1,
				persistSession: true,
			};
			const events: tree.SubagentHostEvent[] = [];
			function create() {
				const h = createSubagentProcessHost({ workspace, agentDir, homeDir, tmpDir, maxProcesses: 1 });
				h.onEvent?.((e) => events.push(e));
				return h;
			}
			async function idle(prefix: string) {
				for (let i = 0; i < 500; i++) {
					if (requestError) throw requestError;
					const e = events.at(-1);
					if (e?.type === "status") {
						assert.notEqual(e.status, "failed", e.summary);
						if (e.status === "idle" && e.summary?.startsWith(prefix)) {
							assert.equal(e.terminal, "completed");
							return;
						}
					}
					await delay(15);
				}
				assert.fail(
					`Worker timed out ${JSON.stringify({
						prefix,
						summaries,
						invocations,
						events: events.map((e) => (e.type === "status" ? [e.status, e.summary?.slice(0, 80)] : e.type)),
					})}`,
				);
			}
			host = create();
			const child = await host.spawn(r);
			await idle("OLD_RAW_ANSWER");
			// Use the real anonymous descriptor and two new child processes. Only the
			// parent's idle timer is fast-forwarded, not the worker's execution.
			const supportsIdle = child.suspended !== undefined;
			if (supportsIdle) t.mock.timers.enable({ apis: ["setTimeout"] });
			await child.send(`TAIL_USER ${"z".repeat(3800)}`, "followup");
			await idle("TAIL_REPLY");
			if (supportsIdle) {
				t.mock.timers.tick(60000);
				t.mock.timers.reset();
				for (let i = 0; !child.suspended && i < 300; i++) await delay(15);
				assert.equal(child.suspended, true);
			} else t.diagnostic("Anonymous checkpoints unavailable; testing idle followup and cold recovery");
			await child.send("WARM_FOLLOW_UP", "followup");
			await idle("WARM_REPLY");
			await host.shutdown?.();
			const version = completedVersion(tree, agentDir, workspace, r);
			assert.ok(version);
			const saved = recoverCompletedSession(tree, agentDir, workspace, r, version);
			const summary = saved.find((e) => e.type === "compaction");
			const expected = mode !== "manual" ? label : "OLD_RAW_ANSWER";
			assert.deepEqual(summaries, mode !== "manual" ? ["working"] : []);
			if (mode === "manual") assert.equal(summary, undefined);
			if (mode !== "manual") {
				assert.ok(summary?.type === "compaction");
				assert.ok(summary.summary.includes(expected));
				assert.ok(parseWorkingCheckpoint(summary.summary).ok);
				const details = summary.details as {
					kind: string;
					derived: boolean;
					notAuthorization: boolean;
					notEvidence: boolean;
					modelCalls: number;
					checkpointId: string;
					workingCheckpointNoteId?: string;
				};
				assert.equal(details.kind, "working_checkpoint");
				assert.equal(details.derived, true);
				assert.equal(details.notEvidence, true);
				assert.equal(details.notAuthorization, true);
				assert.equal(details.modelCalls, 1);
				assert.equal(typeof details.workingCheckpointNoteId, "string");
				const notesDir = join(agentDir, "physgo", "checkpoint-notes");
				assert.equal(existsSync(notesDir), true);
				assert.equal(existsSync(join(workspace, "physgo", "checkpoint-notes")), false);
				const stored = readdirSync(notesDir)
					.filter((name) => name.endsWith(".json"))
					.flatMap((name) => {
						const parsed = JSON.parse(readFileSync(join(notesDir, name), "utf8")) as {
							notes?: { id: string; status: string; checkpointId?: string; derived?: boolean }[];
						};
						return parsed.notes ?? [];
					});
				const committed = stored.find((note) => note.id === details.workingCheckpointNoteId);
				assert.equal(committed?.status, "committed");
				assert.equal(committed?.checkpointId, details.checkpointId);
				assert.equal(committed?.derived, true);
			}
			host = create();
			const recovered = host.restore?.({ ...r, parentGeneration: 2 });
			assert.ok(recovered?.suspended);
			assert.equal(invocations.length, 5);
			await recovered.send("COLD_FOLLOW_UP", "followup");
			await idle("COLD_REPLY");
			assert.equal(invocations.length, 7);
			const warm = projections[3]!;
			for (const marker of [expected, "TAIL_USER", "TAIL_REPLY", "WARM_FOLLOW_UP"])
				assert.equal(warm.split(marker).length, 2, marker);
			assert.equal(warm.includes("OLD_RAW_ANSWER"), mode === "manual");
			const input = projections[5]!;
			for (const marker of [expected, "TAIL_USER", "TAIL_REPLY", "WARM_FOLLOW_UP", "WARM_REPLY", "COLD_FOLLOW_UP"])
				assert.equal(input.split(marker).length, 2, marker);
			assert.equal(input.includes("OLD_RAW_ANSWER"), mode === "manual");
			assert.equal(summaries.length, mode !== "manual" ? 1 : 0);
			for (const text of projections) assert.ok(!text.includes(STATE_ANCHOR_MARKER));
			// This unbound, ordinary worker inherits the permitted scientific and session
			// tools. Check the independent role contract first, then compare every restart.
			const ordinaryWorker = [
				"read",
				"ls",
				"find",
				"grep",
				"write",
				"edit",
				"bash",
				"background",
				"paper_fetch",
				"paper_resolve",
				"paper_search",
				"web_fetch",
				"web_search",
				"ask_user_question",
				"goal",
				"local_notes",
				"session_recall",
				"session_search",
				"todo_write",
				"send_message",
			].sort();
			const initial = invocations[0]!;
			assert.deepEqual(initial, ordinaryWorker);
			for (const [index, tools] of invocations.entries()) {
				assert.deepEqual(tools, initial, "worker request " + (index + 1));
				assert.ok(!tools.includes("subagent") && !tools.includes("list_agents"));
			}
			assert.deepEqual(
				events.flatMap((e) => (e.type === "tool" && e.tool.state === "ok" ? [e.tool.id] : [])),
				[1, 2, 3],
			);
			assert.deepEqual(readdirSync(workspace), []);
		},
	);
}
