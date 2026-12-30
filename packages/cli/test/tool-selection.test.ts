import assert from "node:assert/strict";
import test from "node:test";
import { selectProductTools } from "../src/tool-selection.ts";

// Active tools observed with the default twelve extensions and no configured web provider.
const available = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"ask_user_question",
	"background",
	"todo_write",
	"goal",
	"session_recall",
	"subagent",
	"send_message",
	"list_agents",
	"workflow_read",
	"workflow_apply",
];
test("Product selection starts with the authorized default extension tools", () => {
	assert.deepEqual(selectProductTools(available, {}), available);
	assert.deepEqual(selectProductTools(available, { noTools: true }), []);
	assert.deepEqual(selectProductTools(available, { noTools: true, noBuiltinTools: true }), []);
	assert.deepEqual(selectProductTools(available, { tools: [] }), []);
	assert.deepEqual(selectProductTools(available, { noBuiltinTools: true }), available);
	assert.deepEqual(selectProductTools(["read", "powershell", "goal"], { noBuiltinTools: true }), ["read", "goal"]);
});
test("Pi allowlists use literal names and anchored star patterns, with exclusions last", () => {
	assert.deepEqual(selectProductTools(available, { tools: ["read", "workflow*", "not-registered"] }), [
		"read",
		"workflow_read",
		"workflow_apply",
	]);
	assert.deepEqual(
		selectProductTools(available, { tools: ["*"], excludeTools: ["read", "*write"] }),
		available.filter((name) => name !== "read" && !name.endsWith("write")),
	);
	assert.deepEqual(selectProductTools(available, { tools: ["workflow*"], excludeTools: ["*"] }), []);
	assert.deepEqual(selectProductTools(available, { tools: ["w?r*", "read.*", "READ", "[f]*"] }), []);
	assert.deepEqual(selectProductTools(available, { tools: ["*read"], excludeTools: ["workflow*"] }), ["read"]);
});
test("An explicit selection may follow --no-tools but never exceeds the host grant", () => {
	const restricted = ["read", "workflow_read", "todo_write"];
	assert.deepEqual(
		selectProductTools(restricted, { noTools: true, tools: ["*", "bash", "workflow_apply"] }),
		restricted,
	);
	assert.deepEqual(
		selectProductTools(restricted, { noTools: true, tools: ["+read", "+workflow_read", "+write", "-read"] }),
		["workflow_read"],
	);
	assert.deepEqual(
		selectProductTools(restricted, {
			noTools: true,
			tools: ["+read", "-read", "+read", "+workflow_read"],
			excludeTools: ["workflow*"],
		}),
		["read"],
	);
	assert.deepEqual(selectProductTools(restricted, { tools: ["+bash", "+background", "+workflow_apply"] }), restricted);
	assert.deepEqual(selectProductTools([], { tools: ["*"] }), []);
});
test("Pi modifier diagnostics reject mixed lists and glob modifiers before selection", () => {
	assert.throws(() => selectProductTools(available, { tools: ["read", "+grep"] }), /tool names cannot be mixed/);
	assert.throws(() => selectProductTools(available, { tools: ["-gr*"] }), /take exact tool names/);
});
test("Every selector is a non-mutating intersection even on a read-only Workflow host", () => {
	const grant = ["read", "workflow_read", "read", "todo_write"];
	Object.freeze(grant);
	for (const tools of [undefined, [], ["*"], ["workflow*", "bash"], ["+workflow_apply", "+bash", "+read"], ["-read"]])
		for (const noTools of [true, false])
			for (const noBuiltinTools of [true, false]) {
				const selected = selectProductTools(grant, { tools, noTools, noBuiltinTools, excludeTools: ["*write"] });
				assert.ok(selected.every((name) => name === "read" || name === "workflow_read"));
				assert.equal(new Set(selected).size, selected.length);
			}
});

test("Explicit removals stay effective even for automatically activated extension overrides", () => {
	const tools = ["-read", "-write", "-todo_write"];
	const expected = available.filter((name) => !["read", "write", "todo_write"].includes(name));
	assert.deepEqual(selectProductTools(available, { tools }), expected);
	assert.deepEqual(selectProductTools(available, { tools, noBuiltinTools: true }), expected);
	assert.deepEqual(selectProductTools(available, { tools: [...tools, "+read", "+todo_write", "+write"] }), available);
});
