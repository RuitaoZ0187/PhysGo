// @ts-nocheck
// Migrated from legacy plugins/subagents/src/dispatch.ts schema/handler surface.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import {
	buildSubagentTools,
	listAgentsToolSchema,
	SUBAGENT_TOOL_NAMES,
	sendMessageToolSchema,
	subagentToolSchema,
} from "../src/dispatch.ts";

function literalValues(schema: any): string[] {
	return (schema.anyOf ?? schema.oneOf ?? []).map((branch: any) => branch.const);
}

test("exports the three tool names in stable order", () => {
	assert.deepEqual([...SUBAGENT_TOOL_NAMES], ["subagent", "send_message", "list_agents"]);
});

test("subagent schema encodes role/task/mode unions, optional fields and descriptions", () => {
	const schema: any = subagentToolSchema;
	assert.equal(schema.type, "object");
	assert.deepEqual([...schema.required].sort(), ["context_mode", "role", "task", "task_mode"]);
	assert.deepEqual(literalValues(schema.properties.role), ["worker", "thinker", "reviewer", "codex"]);
	assert.equal(schema.properties.task.type, "string");
	assert.match(schema.properties.task.description, /Self-contained task brief/);
	assert.deepEqual(literalValues(schema.properties.task_mode), ["artifact", "evidence"]);
	assert.deepEqual(literalValues(schema.properties.context_mode), ["clean", "brief", "fork"]);
	assert.deepEqual(literalValues(schema.properties.reasoning_effort), ["low", "medium", "high", "xhigh", "max"]);
	for (const optional of ["context", "label", "model", "reasoning_effort", "new_agent_reason"]) {
		assert.equal(schema.required.includes(optional), false, `${optional} must be optional`);
		assert.ok(schema.properties[optional], `${optional} property missing`);
	}
	assert.equal(schema.properties.context.type, "string");
	assert.equal(schema.properties.label.type, "string");
	assert.equal(schema.properties.model.type, "string");
	assert.equal(schema.properties.new_agent_reason.type, "string");
	assert.match(schema.properties.context.description, /Required for brief/);
	assert.match(schema.properties.label.description, /Short sidebar label/);
	assert.match(schema.properties.model.description, /Codex only/);
	assert.match(schema.properties.new_agent_reason.description, /Reason to spawn new/);
	assert.equal(schema.additionalProperties, undefined);

	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "artifact",
			context_mode: "clean",
		}),
		true,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "artifact",
			context_mode: "brief",
			context: "background",
			label: "w1",
			model: "gpt-6.3-astra",
			reasoning_effort: "high",
			new_agent_reason: "busy",
		}),
		true,
	);
	assert.equal(
		Value.Check(schema, {
			role: "discuss",
			task: "do X",
			task_mode: "artifact",
			context_mode: "clean",
		}),
		false,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "other",
			context_mode: "clean",
		}),
		false,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "artifact",
			context_mode: "other",
		}),
		false,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "artifact",
			context_mode: "clean",
			reasoning_effort: "max",
		}),
		true,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task: "do X",
			task_mode: "artifact",
			context_mode: "clean",
			reasoning_effort: "extreme",
		}),
		false,
	);
	assert.equal(
		Value.Check(schema, {
			role: "worker",
			task_mode: "artifact",
			context_mode: "clean",
		}),
		false,
	);
});

test("send_message schema encodes optional mode union and required fields", () => {
	const schema: any = sendMessageToolSchema;
	assert.equal(schema.type, "object");
	assert.deepEqual([...schema.required].sort(), ["message", "to"]);
	assert.equal(schema.properties.to.type, "string");
	assert.equal(schema.properties.message.type, "string");
	assert.match(schema.properties.to.description, /Target alias/);
	assert.match(schema.properties.message.description, /Message text/);
	assert.deepEqual(literalValues(schema.properties.mode), ["followup", "inject", "interrupt"]);
	assert.equal(schema.required.includes("mode"), false);
	assert.equal(schema.additionalProperties, undefined);

	assert.equal(Value.Check(schema, { to: "main", message: "" }), true);
	assert.equal(Value.Check(schema, { to: "worker-1", message: "hi", mode: "inject" }), true);
	assert.equal(Value.Check(schema, { to: "main", message: "hi", mode: "bogus" }), false);
	assert.equal(Value.Check(schema, { to: "main" }), false);
});

test("list_agents schema encodes all five roles, statuses and pagination limits", () => {
	const schema: any = listAgentsToolSchema;
	assert.equal(schema.type, "object");
	assert.deepEqual(schema.required ?? [], []);
	assert.deepEqual(literalValues(schema.properties.role), ["worker", "thinker", "reviewer", "codex", "discuss"]);
	assert.deepEqual(literalValues(schema.properties.status), ["running", "idle", "offline", "failed"]);
	assert.equal(schema.properties.cursor.type, "string");
	assert.equal(schema.properties.limit.type, "integer");
	assert.equal(schema.properties.limit.minimum, 1);
	assert.equal(schema.properties.limit.maximum, 50);
	assert.equal(schema.additionalProperties, undefined);

	assert.equal(Value.Check(schema, {}), true);
	assert.equal(Value.Check(schema, { role: "discuss", status: "idle", cursor: "c1", limit: 50 }), true);
	assert.equal(Value.Check(schema, { limit: 1 }), true);
	assert.equal(Value.Check(schema, { limit: 0 }), false);
	assert.equal(Value.Check(schema, { limit: 51 }), false);
	assert.equal(Value.Check(schema, { limit: 2.5 }), false);
	assert.equal(Value.Check(schema, { limit: "5" }), false);
	assert.equal(Value.Check(schema, { role: "subagent" }), false);
	assert.equal(Value.Check(schema, { status: "done" }), false);
});

test("tool objects expose names/labels/descriptions/prompt metadata and schemas", () => {
	const runtime = {
		dispatch: async () => ({}),
		sendMessage: async () => ({}),
		listAgents: async () => ({}),
	};
	const tools = buildSubagentTools(runtime);
	assert.deepEqual(Object.keys(tools).sort(), ["list_agents", "send_message", "subagent"]);

	const subagent: any = tools.subagent;
	assert.equal(subagent.name, "subagent");
	assert.equal(subagent.label, "Subagent");
	assert.equal(subagent.description.length > 0, true);
	assert.equal(subagent.description.includes("Codex is manual-gated"), true);
	assert.equal(subagent.promptSnippet, "subagent: dispatch one background leaf agent");
	assert.equal(Array.isArray(subagent.promptGuidelines), true);
	assert.equal(subagent.promptGuidelines.length, 3);
	for (const guideline of subagent.promptGuidelines) {
		assert.equal(typeof guideline, "string");
		assert.equal(guideline.trim().length > 0, true);
	}
	assert.equal(subagent.parameters, subagentToolSchema);

	const send: any = tools.send_message;
	assert.equal(send.name, "send_message");
	assert.equal(send.label, "Send message");
	assert.equal(send.description.length > 0, true);
	assert.equal(send.description.includes("Main→codex requires approval"), true);
	assert.equal(send.parameters, sendMessageToolSchema);

	const list: any = tools.list_agents;
	assert.equal(list.name, "list_agents");
	assert.equal(list.label, "List agents");
	assert.equal(list.description.length > 0, true);
	assert.equal(list.parameters, listAgentsToolSchema);
});

test("execute delegates to runtime with params/ctx and returns JSON text plus details", async () => {
	const calls: any[] = [];
	const ctx = { mode: "tui", sessionId: "s1" };
	const dispatchPayload = { status: "completed", id: "worker-1" };
	const sendPayload = { delivered: true, id: "m1" };
	const listPayload = { agents: [{ id: "worker-1" }], nextCursor: null };
	const runtime = {
		dispatch: async (params: any, receivedCtx: any) => {
			calls.push(["dispatch", params, receivedCtx]);
			return dispatchPayload;
		},
		sendMessage: async (params: any, receivedCtx: any, source?: string) => {
			calls.push(["sendMessage", params, receivedCtx, source]);
			return sendPayload;
		},
		listAgents: async (params: any, receivedCtx: any) => {
			calls.push(["listAgents", params, receivedCtx]);
			return listPayload;
		},
	};
	const tools: any = buildSubagentTools(runtime);

	const dispatchParams = {
		role: "worker",
		task: "inspect X",
		task_mode: "evidence",
		context_mode: "brief",
		context: "see docs",
	};
	const r1 = await tools.subagent.execute("call-1", dispatchParams, undefined, undefined, ctx);
	assert.deepEqual(calls[0], ["dispatch", dispatchParams, ctx]);
	assert.deepEqual(r1, {
		content: [{ type: "text", text: JSON.stringify(dispatchPayload) }],
		details: dispatchPayload,
	});
	assert.equal(r1.content[0].type, "text");
	assert.deepEqual(JSON.parse(r1.content[0].text), dispatchPayload);

	const sendParams = { to: "worker-1", message: "continue", mode: "followup" };
	const r2 = await tools.send_message.execute("call-2", sendParams, undefined, undefined, ctx);
	assert.equal(calls[1][0], "sendMessage");
	assert.deepEqual(calls[1][1], sendParams);
	assert.equal(calls[1][2], ctx);
	assert.equal(calls[1][3], "main");
	assert.equal(calls[1].length, 4);
	assert.deepEqual(r2, {
		content: [{ type: "text", text: JSON.stringify(sendPayload) }],
		details: sendPayload,
	});

	const listParams = { role: "worker", status: "idle", limit: 10 };
	const r3 = await tools.list_agents.execute("call-3", listParams, undefined, undefined, ctx);
	assert.deepEqual(calls[2], ["listAgents", listParams, ctx]);
	assert.deepEqual(r3, {
		content: [{ type: "text", text: JSON.stringify(listPayload) }],
		details: listPayload,
	});
});
