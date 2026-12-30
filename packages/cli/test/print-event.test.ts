import assert from "node:assert/strict";
import test from "node:test";
import { serializePrintEvent } from "../src/startup.ts";

test("Print JSON keeps routing fields but no privileged prompt or private reasoning", () => {
	const serialized = serializePrintEvent({
		type: "agent_end",
		messages: [
			{ role: "system", content: "private prompt", timestamp: 1234 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private text", thinkingSignature: "private signature" },
					{ type: "text", text: "reply" },
				],
			},
		],
		assistantMessageEvent: { type: "thinking_delta", delta: "private fragment" },
		errorMessage: "Authorization: Bearer private-test-value",
	});
	assert.doesNotMatch(serialized, /private/);
	const result = JSON.parse(serialized);
	assert.deepEqual(result.messages[0], { role: "system", timestamp: 1234, content: "[redacted]" });
	assert.equal(result.messages[1].content[1].text, "reply");
	assert.equal(result.assistantMessageEvent.type, "thinking_delta");
});
