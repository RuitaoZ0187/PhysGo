import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Feature } from "@physgo/contracts";
import { personalProfile } from "@physgo/workflow";
import { atomicWriteState } from "./session-state-file.ts";

export function personal(agentDir: string, cwd: string, bound: boolean): Feature {
	const dir = join(agentDir, "physgo", "feedback");
	const records = () => {
		if (!existsSync(dir)) return [];
		if (realpathSync(dir) !== dir) throw Error("Linked inbox");
		return readdirSync(dir)
			.filter((name) => /^I-[a-f0-9-]+\.json$/.test(name))
			.sort()
			.map((name) => {
				const file = join(dir, name);
				const stat = lstatSync(file);
				if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid feedback file");
				return JSON.parse(readFileSync(file, "utf8")) as {
					id: string;
					status: string;
					history: { at: string; text: string }[];
				};
			});
	};
	return {
		id: "personal",
		register(ctx) {
			const profile = personalProfile(ctx, agentDir, cwd);
			ctx.commands.register({
				name: "issue",
				description: "Track improvement feedback or list local and project issues",
				async handler(args, command) {
					await command.sendUserMessage(
						[
							"User invoked /issue. For list, group by local inbox and current project with IDs, status and evidence. Check existing items before recording. Append evidence by ID only for the same issue. Ask only for material ambiguity. Never infer causes, send externally, start work, save preferences or adopt conclusions implicitly.",
							bound
								? "Use project Deficiencies for project-only improvements (maintain.record_deficiency or repository deficiency_add, inspect or deficiency_report)."
								: "No project bound. Do not guess a project.",
							"Use local_notes for product feedback or unbound issues. Keep one record. Redact private material. Record symptom, evidence and expectation. Read back and report location, ID and uncertainties. A user correction can redirect an item. A product fix does not revalidate results. Handle explicit preferences separately. Scientific questions are not defects.",
							args.trim() || "What improvement should be tracked?",
						].join("\n"),
					);
				},
			});
			ctx.tools.register({
				name: "local_notes",
				label: "Local feedback and preferences",
				promptSnippet: "Handle /issue feedback or relevant profile preferences. Never start these from Save.",
				executionMode: "sequential",
				description:
					"User-local only. /issue: list, add (text), append (id,text,status). Never create issues from Save. For applicable preferences use profile with payload.action search, review, profile_add, profile_update, profile_pause, profile_resume or profile_delete. Add with kind collaboration_preference, text, applicability, origin user_explicit. Update/delete by id. Query only for relevant work. Current instructions and project definitions take priority.",
				parameters: {
					type: "object",
					properties: {
						op: { type: "string", enum: ["list", "add", "append", "profile"] },
						id: { type: "string" },
						text: { type: "string" },
						status: { type: "string", enum: ["open", "resolved", "redirected"] },
						payload: { type: "object", additionalProperties: true },
					},
					required: ["op"],
					additionalProperties: false,
				},
				async execute(call, input) {
					const { op, id, text, status, payload } = input as {
						op: string;
						id?: string;
						text?: string;
						status?: string;
						payload?: unknown;
					};
					if (call.signal?.aborted || call.sessionId !== ctx.session.id || call.cwd !== cwd)
						throw Error("Session changed");
					if (op === "profile") return profile(call, payload);
					const items = records();
					let data: unknown = items;
					if (op !== "list") {
						if (!text?.trim() || !["append", "add"].includes(op)) throw Error("Feedback text required");
						const entry =
							op === "append"
								? items.find((item) => item.id === id)
								: { id: "I-" + randomUUID(), history: [], status: "open" };
						if (!entry) throw Error("Unknown local issue");
						entry.history.push({ at: new Date().toISOString(), text: text.trim() });
						if (status) entry.status = status;
						const file = join(dir, entry.id + ".json");
						if (!/^I-[a-f0-9-]+$/.test(entry.id)) throw Error("Invalid issue id");
						atomicWriteState("feedback", file, JSON.stringify(entry) + "\n", false);
						data = JSON.parse(readFileSync(file, "utf8"));
					}
					return { details: data, content: [{ type: "text", text: JSON.stringify(data) }] };
				},
			});
		},
	};
}
