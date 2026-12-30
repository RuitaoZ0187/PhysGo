import assert from "node:assert/strict";
import test from "node:test";
import { findMatchingBrace, findMatchingParen, splitTopLevelFields } from "../src/engine/literature/bibtex-fields.ts";
import {
	compareMetadata,
	metadataFromParsedBib,
	parseBibWithOffsets,
	renderBibEntry,
} from "../src/engine/references/bibtex.ts";

test("BibTeX import and audit respect nested fields, escaped delimiters and incomplete input", () => {
	const fields = ["key", "title={A, {B} and (C)}", 'note="x, y \\"quoted\\" } )"', "author={A \\} B}"];
	const body = fields.join(",");
	assert.deepEqual(splitTopLevelFields(body), fields);
	for (const [start, end, scan] of [
		["{", "}", findMatchingBrace],
		["(", ")", findMatchingParen],
	] as const) {
		const prefix = "@article";
		const record = prefix + start + body;
		assert.equal(scan(record, prefix.length), -1);
		assert.equal(scan(record + end + " trailing", prefix.length), record.length);
	}
});

test("library and batch agree on identifiers, duplicate keys and nested fields without losing update offsets", () => {
	const record = [
		"@misc{Optics, title={光学, {A}}, author={Li and Lee}, date={2026-01},",
		"doi={https://dx.doi.org/10.1234/AbC}, eprint={https://arxiv.org/pdf/2501.12345v2.pdf}}",
	].join("\n");
	const source = `@comment{说明}\n${record}\n`;
	for (const mode of ["library", "batch"] as const) {
		const { entries, errors } = parseBibWithOffsets(source, mode);
		assert.deepEqual(errors, []);
		assert.equal(entries.length, 1);
		const entry = entries[0]!;
		assert.equal(source.slice(entry.start, entry.end), record);
		const metadata = metadataFromParsedBib(entry);
		assert.deepEqual(metadata, {
			key: "Optics",
			type: "preprint",
			title: "光学, {A}",
			authors: ["Li", "Lee"],
			year: 2026,
			doi: "10.1234/AbC",
			arxiv: "2501.12345v2",
			refs: [],
		});
		const roundTrip = metadataFromParsedBib(parseBibWithOffsets(renderBibEntry(metadata), mode).entries[0]!);
		assert.deepEqual(compareMetadata(metadata, { ...roundTrip, doi: "10.1234/abc" }), []);
		assert.deepEqual(parseBibWithOffsets(source + record, mode).errors, ["duplicate BibTeX key: Optics"]);
	}
	// The index accepts literal inch marks, batch imports honor quoted delimiters.
	assert.deepEqual(parseBibWithOffsets('@book{A,title={3" aperture}}', "library").errors, []);
	assert.equal(parseBibWithOffsets('@book{A,title="a } b"}', "batch").entries[0]?.fields.title, "a } b");
});
