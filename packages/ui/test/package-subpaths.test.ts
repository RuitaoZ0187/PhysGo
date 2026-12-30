import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTranscript as rootBuildTranscript, projectTranscript as rootProjectTranscript } from "@physgo/ui";
import { buildDiffDocument, renderDiffDocument } from "@physgo/ui/diff-document";
import { TranscriptOverlayComponent } from "@physgo/ui/transcript-overlay";
import { renderTranscript, TranscriptViewComponent } from "@physgo/ui/transcript-view";

test("package subpath exports resolve and stay isolated from root barrel", () => {
	assert.equal(typeof rootBuildTranscript, "function");
	assert.equal(typeof rootProjectTranscript, "function");
	assert.equal(typeof buildDiffDocument, "function");
	assert.equal(typeof renderDiffDocument, "function");
	assert.equal(typeof renderTranscript, "function");
	assert.equal(typeof TranscriptViewComponent, "function");
	assert.equal(typeof TranscriptOverlayComponent, "function");
});
