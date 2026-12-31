/**
 * Tool schemas and thin handlers for the main-process subagents API.
 * All policy/runtime work lives in runtime.ts; this module keeps schemas and
 * descriptions terse to control prompt token cost.
 */
import { Type } from "typebox";

export const SUBAGENT_TOOL_NAMES = ["subagent", "send_message", "list_agents"] as const;

const ROLES = ["worker", "thinker", "reviewer", "codex"] as const;
const ALL_ROLES = ["worker", "thinker", "reviewer", "codex", "discuss"] as const;
const TASK_MODES = ["artifact", "evidence"] as const;
const CONTEXT_MODES = ["clean", "brief", "fork"] as const;
const MESSAGE_MODES = ["followup", "inject", "interrupt"] as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export const subagentToolSchema = Type.Object({
	role: Type.Union(ROLES.map((r) => Type.Literal(r))),
	task: Type.String({ description: "Self-contained task brief (goal, files, constraints, output)." }),
	task_mode: Type.Union(TASK_MODES.map((m) => Type.Literal(m))),
	context_mode: Type.Union(CONTEXT_MODES.map((m) => Type.Literal(m))),
	context: Type.Optional(Type.String({ description: "Required for brief; optional extra for clean/fork." })),
	label: Type.Optional(Type.String({ description: "Short sidebar label." })),
	model: Type.Optional(Type.String({ description: "Codex only; model id in allowed range." })),
	reasoning_effort: Type.Optional(Type.Union(EFFORTS.map((e) => Type.Literal(e)))),
	reuse: Type.Optional(
		Type.Boolean({ description: "Allow matching idle follow-up. Unlabelled clean starts fresh by default." }),
	),
	blind: Type.Optional(
		Type.Object(
			{
				directory: Type.String({
					description:
						"New dedicated blind-* directory directly in writable root. Stage only listed original files and conventions. Use workspace-relative paths.",
				}),
				files: Type.Array(Type.String(), { minItems: 1 }),
			},
			{ additionalProperties: false },
		),
	),
	new_agent_reason: Type.Optional(Type.String({ description: "Reason to spawn new despite idle same-role agents." })),
});

export const sendMessageToolSchema = Type.Object({
	to: Type.String({ description: 'Target alias ("main" from leaf agents) or "worker-1" etc.' }),
	message: Type.String({ description: "Message text; may be empty for interrupt." }),
	mode: Type.Optional(Type.Union(MESSAGE_MODES.map((m) => Type.Literal(m)))),
});

export const listAgentsToolSchema = Type.Object({
	timeout: Type.Optional(
		Type.Number({
			exclusiveMinimum: 0,
			maximum: 2147483,
			description: "With aliases: seconds to wait. Leaves agents running.",
		}),
	),
	full: Type.Optional(Type.Boolean({ description: "Retrieve complete available results even if delivered." })),
	aliases: Type.Optional(
		Type.Array(Type.String(), { minItems: 1, description: "Suspend until named agents settle, without polling." }),
	),
	waitFor: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")])),
	role: Type.Optional(Type.Union(ALL_ROLES.map((r) => Type.Literal(r)))),
	status: Type.Optional(Type.Union(["running", "idle", "offline", "failed"].map((s) => Type.Literal(s)))),
	cursor: Type.Optional(Type.String()),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

export interface SubagentToolRuntime {
	dispatch(params: any, ctx: any): Promise<any>;
	sendMessage(params: any, ctx: any, source?: "main" | "child"): Promise<any>;
	listAgents(params: any, ctx: any): Promise<any>;
}

function toolResult(payload: any) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

export const subagentPrompt = {
	promptSnippet: "subagent: dispatch one background leaf agent",
	promptGuidelines: [
		"Keep critical work local. Prefer available managed jobs for computation. Delegate bounded, independent judgments only when authorized and worth the added cost. Use send_message for same-task followup and list_agents aliases to wait when blocked.",
		"Choose context per task. Prefer clean, brief for minimal background, fork only if every completed turn is needed. Cite exact files/lines for codex.",
		"Start independent tasks together, avoid overlapping writes, continue working and verify returned evidence. Clean context does not isolate files. For blind checks use clean with blind materials only or disclose the limitation.",
	],
};

export function buildSubagentTools(runtime: SubagentToolRuntime) {
	return {
		subagent: {
			name: "subagent",
			label: "Subagent",
			description:
				"Dispatch one background subagent (worker/thinker/reviewer/codex). context_mode clean|brief|fork; brief requires main-authored context; fork passes all completed parent turns (excluding the in-flight turn). Codex is manual-gated; model/effort overrides require clean|brief.",
			...subagentPrompt,
			parameters: subagentToolSchema,
			async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
				return toolResult(await runtime.dispatch(params, ctx));
			},
		},
		send_message: {
			name: "send_message",
			label: "Send message",
			description:
				"Message within the tree. Leaf agents: to='main' only (mode=inject). main: any alias. followup starts a turn; inject delivers without starting one; interrupt aborts the current turn. Main→codex requires approval.",
			parameters: sendMessageToolSchema,
			async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
				return toolResult(await runtime.sendMessage(params, ctx, "main"));
			},
		},
		list_agents: {
			name: "list_agents",
			label: "List agents",
			description: "List agent aliases, status, route, context usage and last result (main only, paginated).",
			parameters: listAgentsToolSchema,
			async execute(_id: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
				return toolResult(await runtime.listAgents(params, ctx));
			},
		},
	};
}
