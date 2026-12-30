// Legacy Pi UI adapter entry must stay importable as a single explicit barrel
// after the product root barrel drops all Pi coding-agent dependent exports.
import assert from "node:assert/strict";
import { test } from "node:test";

test("legacy Pi UI host barrel exports removed legacy adapters", async () => {
	const legacy = (await import("../src/legacy-pi-host.ts")) as unknown as Record<string, unknown>;
	const expected = [
		"createContextViewHost",
		"registerCapture",
		"registerCompactionTracking",
		"readLiveSettings",
		"PI_WEB_CLAIM_UI_EVENT",
		"renderTranscript",
		"parseUserPromptText",
		"prepareToolPreview",
		"readTranscriptSnapshot",
		"renderSubagentsOverview",
		"openSubagentSettings",
		"AgentDetailView",
		"buildChildContextLines",
		"DiscussPanel",
		"openSidebarSettings",
	];
	for (const name of expected) {
		assert.notEqual(legacy[name], undefined, `legacy barrel missing export ${name}`);
	}
});
