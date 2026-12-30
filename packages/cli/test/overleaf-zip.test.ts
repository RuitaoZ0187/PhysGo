import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { OverleafZipLimitError } from "../src/overleaf/errors.ts";
import { extractZipFiles, validateZip, ZIP_LIMITS, zipLimits } from "../src/overleaf/zip.ts";

interface ZipEntrySpec {
	name: string;
	data?: Buffer | string;
	method?: number;
	flags?: number;
	compressedOverride?: Buffer;
	centralCompressedSize?: number;
	centralUncompressedSize?: number;
	centralCrc?: number;
	localCrc?: number;
}

/** Build a minimal zip (local headers + central directory + EOCD) in memory. */
function makeZip(entries: ZipEntrySpec[]): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let localOffset = 0;
	for (const entry of entries) {
		const nameBytes = Buffer.from(entry.name, "utf8");
		const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : (entry.data ?? Buffer.alloc(0));
		const method = entry.method ?? 0;
		const compressed = entry.compressedOverride ?? (method === 8 ? deflateRawSync(data) : data);
		const flags = entry.flags ?? (/[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0);
		const crc = crc32(data) >>> 0;

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(entry.localCrc ?? crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		local.writeUInt16LE(0, 28);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(entry.centralCrc ?? crc, 16);
		central.writeUInt32LE(entry.centralCompressedSize ?? compressed.length, 20);
		central.writeUInt32LE(entry.centralUncompressedSize ?? data.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(localOffset, 42);

		localParts.push(local, nameBytes, compressed);
		centralParts.push(central, nameBytes);
		localOffset += local.length + nameBytes.length + compressed.length;
	}
	const centralDirectory = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralDirectory.length, 12);
	eocd.writeUInt32LE(localOffset, 16);
	return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function expectZipError(fn: () => unknown, prefix: "zip rejected" | "zip unreadable", pattern: RegExp): void {
	assert.throws(fn, (error: unknown) => {
		assert.ok(error instanceof OverleafZipLimitError, `expected OverleafZipLimitError, got ${String(error)}`);
		assert.ok(error.message.startsWith(`${prefix}: `), `unexpected message: ${error.message}`);
		assert.match(error.message, pattern);
		return true;
	});
}

test("zipLimits defaults and env overrides (invalid values fall back)", () => {
	assert.deepEqual(ZIP_LIMITS, {
		maxTotalUncompressed: 300 * 1024 * 1024,
		maxFiles: 20_000,
		maxFileUncompressed: 150 * 1024 * 1024,
		maxRatio: 1000,
	});
	assert.deepEqual(zipLimits({}), ZIP_LIMITS);
	assert.deepEqual(
		zipLimits({
			PHYSGO_OVERLEAF_ZIP_MAX_TOTAL: "12345",
			PHYSGO_OVERLEAF_ZIP_MAX_FILES: "4",
			PHYSGO_OVERLEAF_ZIP_MAX_FILE: "50",
			PHYSGO_OVERLEAF_ZIP_MAX_RATIO: "7",
		}),
		{ maxTotalUncompressed: 12345, maxFiles: 4, maxFileUncompressed: 50, maxRatio: 7 },
	);
	for (const invalid of ["abc", "", "12abc", "1.5", "  "]) {
		const limits = zipLimits({ PHYSGO_OVERLEAF_ZIP_MAX_FILE: invalid, PHYSGO_OVERLEAF_ZIP_MAX_RATIO: "8" });
		assert.equal(
			limits.maxFileUncompressed,
			ZIP_LIMITS.maxFileUncompressed,
			`invalid value ${JSON.stringify(invalid)}`,
		);
		assert.equal(limits.maxRatio, 8);
	}
});

test("validate and extract stored, deflate, binary, nested, and UTF-8 entries", () => {
	const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
	const stored = "\\documentclass{article}\n% stored\n";
	const chapter = "chapter text ".repeat(200);
	const zip = makeZip([
		{ name: "main.tex", data: stored, method: 0 },
		{ name: "chapters/one.tex", data: chapter, method: 8 },
		{ name: "figures/chapters/binary.bin", data: binary, method: 8 },
		{ name: "章节/图表 一.png", data: "中文内容", method: 8, flags: 0x0800 },
		{ name: "unflagged-utf8.txt", data: "ok", method: 0, flags: 0 },
	]);
	const names = [
		"main.tex",
		"chapters/one.tex",
		"figures/chapters/binary.bin",
		"章节/图表 一.png",
		"unflagged-utf8.txt",
	];
	const entries = validateZip(zip, {});
	assert.deepEqual(
		entries.map((entry) => entry.name),
		names,
	);
	assert.ok(entries.every((entry) => !entry.isDirectory));
	assert.equal(entries[0].method, 0);
	assert.equal(entries[0].size, Buffer.byteLength(stored));
	assert.equal(entries[0].compressedSize, Buffer.byteLength(stored));
	assert.equal(entries[1].method, 8);
	assert.equal(entries[1].size, Buffer.byteLength(chapter));
	assert.equal(entries[1].compressedSize, deflateRawSync(Buffer.from(chapter, "utf8")).length);
	assert.equal(entries[2].size, binary.length);

	for (const input of [zip, new Uint8Array(zip)]) {
		const files = extractZipFiles(input, {});
		assert.deepEqual(Array.from(files.keys()), names);
		assert.equal(files.get("main.tex")?.toString("utf8"), stored);
		assert.equal(files.get("chapters/one.tex")?.toString("utf8"), chapter);
		assert.deepEqual(files.get("figures/chapters/binary.bin"), binary);
		assert.equal(files.get("章节/图表 一.png")?.toString("utf8"), "中文内容");
		assert.equal(files.get("unflagged-utf8.txt")?.toString("utf8"), "ok");
	}
});

test("directory entries are skipped for counting and name validation", () => {
	const zip = makeZip([
		{ name: "figures/", data: Buffer.alloc(0), method: 0 },
		{ name: "figures/a.txt", data: "a", method: 8 },
		{ name: "empty/", data: Buffer.alloc(0), method: 0 },
	]);
	const entries = validateZip(zip, { PHYSGO_OVERLEAF_ZIP_MAX_FILES: "1" });
	assert.equal(entries.length, 3);
	assert.equal(entries[0].isDirectory, true);
	assert.equal(entries[1].isDirectory, false);
	assert.equal(entries[2].isDirectory, true);
	const files = extractZipFiles(zip, { PHYSGO_OVERLEAF_ZIP_MAX_FILES: "1" });
	assert.deepEqual(Array.from(files.keys()), ["figures/a.txt"]);

	// Directory names skip name validation too (central-directory '/'-suffix rule).
	const oddDirectory = makeZip([{ name: "../", data: Buffer.alloc(0), method: 0 }]);
	assert.doesNotThrow(() => validateZip(oddDirectory, { PHYSGO_OVERLEAF_ZIP_MAX_FILES: "0" }));
});

test("duplicate entry names keep the last content (dict semantics)", () => {
	const zip = makeZip([
		{ name: "dup.txt", data: "first", method: 0 },
		{ name: "other.txt", data: "other", method: 0 },
		{ name: "dup.txt", data: "second", method: 8 },
	]);
	assert.equal(validateZip(zip, {}).length, 3);
	const files = extractZipFiles(zip, {});
	assert.equal(files.size, 2);
	assert.deepEqual(Array.from(files.keys()), ["dup.txt", "other.txt"]);
	assert.equal(files.get("dup.txt")?.toString("utf8"), "second");
});

test("bad or malformed zips are rejected as unreadable", () => {
	const valid = makeZip([{ name: "ok.txt", data: "ok", method: 0 }]);
	const truncated = Buffer.from(valid).subarray(0, valid.length - 22);
	const badCentral = Buffer.from(valid);
	const centralOffset = badCentral.readUInt32LE(badCentral.length - 22 + 16);
	badCentral[centralOffset] = 0;
	const zip64Sentinel = Buffer.from(valid);
	zip64Sentinel.writeUInt32LE(0xffffffff, zip64Sentinel.length - 22 + 16);

	assert.throws(
		() => validateZip(Buffer.from("not-a-real-zip"), {}),
		(error: unknown) => {
			assert.ok(error instanceof OverleafZipLimitError);
			assert.ok(error.message.startsWith("zip unreadable: "));
			return true;
		},
	);
	for (const bad of [Buffer.alloc(0), Buffer.alloc(10), truncated, badCentral, zip64Sentinel]) {
		expectZipError(() => validateZip(bad, {}), "zip unreadable", /unreadable|zip64|central directory|too small/);
		expectZipError(() => extractZipFiles(bad, {}), "zip unreadable", /unreadable|zip64|central directory|too small/);
	}
	expectZipError(() => validateZip(Buffer.alloc(64, 0x41), {}), "zip unreadable", /end of central directory/);
});

test("illegal, unsafe, and dot-segment entry names are rejected", () => {
	const illegal = ["", "bad\nname", "bad\rname", "bad\0name"];
	for (const name of illegal) {
		const zip = makeZip([{ name, data: "x", method: 0 }]);
		expectZipError(() => validateZip(zip, {}), "zip rejected", /illegal entry name/);
		expectZipError(() => extractZipFiles(zip, {}), "zip rejected", /illegal entry name/);
	}
	const unsafe = ["/etc/passwd", "~/evil.tex", "//server/share/x.tex", "a\\b.tex", "C:/evil.tex", "c:evil.tex"];
	for (const name of unsafe) {
		const zip = makeZip([{ name, data: "x", method: 0 }]);
		expectZipError(() => validateZip(zip, {}), "zip rejected", /unsafe entry path/);
		expectZipError(() => extractZipFiles(zip, {}), "zip rejected", /unsafe entry path/);
	}
	const dotSegments = ["../evil.tex", "a/../../evil.tex", "./evil.tex", "sub/../evil.tex", "a/./b.tex", ".", ".."];
	for (const name of dotSegments) {
		const zip = makeZip([{ name, data: "x", method: 0 }]);
		expectZipError(() => validateZip(zip, {}), "zip rejected", /'\.'\/'\.\.' entry path/);
		expectZipError(() => extractZipFiles(zip, {}), "zip rejected", /'\.'\/'\.\.' entry path/);
	}
});

test("file count limit rejects entries above max_files", () => {
	const zip = makeZip(Array.from({ length: 5 }, (_, index) => ({ name: `f${index}.txt`, data: "x", method: 0 })));
	const env = { PHYSGO_OVERLEAF_ZIP_MAX_FILES: "3" };
	expectZipError(() => validateZip(zip, env), "zip rejected", /max_files=3/);
	expectZipError(() => extractZipFiles(zip, env), "zip rejected", /max_files=3/);
	assert.equal(validateZip(zip, { PHYSGO_OVERLEAF_ZIP_MAX_FILES: "5" }).length, 5);
	const three = makeZip(Array.from({ length: 3 }, (_, index) => ({ name: `f${index}.txt`, data: "x", method: 0 })));
	assert.equal(validateZip(three, env).length, 3);
});

test("total uncompressed limit rejects aggregate size above max_total_uncompressed", () => {
	const zip = makeZip([
		{ name: "a.txt", data: Buffer.alloc(100, 0x78), method: 0 },
		{ name: "b.txt", data: Buffer.alloc(100, 0x79), method: 0 },
	]);
	const env = { PHYSGO_OVERLEAF_ZIP_MAX_TOTAL: "150" };
	expectZipError(
		() => validateZip(zip, env),
		"zip rejected",
		/total uncompressed 200 exceeds max_total_uncompressed=150/,
	);
	expectZipError(() => extractZipFiles(zip, env), "zip rejected", /total uncompressed 200 exceeds/);
	assert.equal(validateZip(zip, { PHYSGO_OVERLEAF_ZIP_MAX_TOTAL: "200" }).length, 2);
});

test("single-file limit rejects size above max_file_uncompressed", () => {
	const zip = makeZip([{ name: "big.txt", data: Buffer.alloc(200, 0x78), method: 8 }]);
	const env = { PHYSGO_OVERLEAF_ZIP_MAX_FILE: "100" };
	expectZipError(() => validateZip(zip, env), "zip rejected", /max_file_uncompressed=100/);
	expectZipError(() => extractZipFiles(zip, env), "zip rejected", /max_file_uncompressed=100/);
	assert.equal(validateZip(zip, { PHYSGO_OVERLEAF_ZIP_MAX_FILE: "200" }).length, 1);
});

test("zip bomb compression ratio is rejected before extraction", () => {
	const zip = makeZip([{ name: "bomb.bin", data: Buffer.alloc(200_000, 0), method: 8 }]);
	const compressedLength = deflateRawSync(Buffer.alloc(200_000, 0)).length;
	assert.ok(compressedLength * 10 < 200_000, "fixture must actually compress at high ratio");
	const env = { PHYSGO_OVERLEAF_ZIP_MAX_RATIO: "10" };
	expectZipError(() => validateZip(zip, env), "zip rejected", /compression ratio/);
	expectZipError(() => extractZipFiles(zip, env), "zip rejected", /compression ratio/);
	expectZipError(() => validateZip(zip, env), "zip rejected", /possible zip bomb/);
});

test("extraction rejects unsupported methods, corrupt data, and size mismatches as unreadable", () => {
	const unsupported = makeZip([{ name: "stored.bin", data: Buffer.from("abc"), method: 12 }]);
	assert.equal(validateZip(unsupported, {}).length, 1);
	expectZipError(() => extractZipFiles(unsupported, {}), "zip unreadable", /unsupported compression method 12/);

	const corrupt = makeZip([
		{
			name: "broken.bin",
			data: Buffer.alloc(100),
			method: 8,
			compressedOverride: Buffer.from([0xff, 0xff, 0xff, 0xff]),
		},
	]);
	assert.equal(validateZip(corrupt, {}).length, 1);
	expectZipError(() => extractZipFiles(corrupt, {}), "zip unreadable", /cannot inflate/);

	const mismatch = makeZip([{ name: "short.txt", data: "abc", method: 0, centralUncompressedSize: 5 }]);
	assert.equal(validateZip(mismatch, {}).length, 1);
	expectZipError(() => extractZipFiles(mismatch, {}), "zip unreadable", /size mismatch/);
});

test("validation failures write no files to disk", () => {
	const directory = mkdtempSync(join(tmpdir(), "physgo-overleaf-zip-"));
	try {
		const bad = Buffer.from("not-a-real-zip");
		const bomb = makeZip([{ name: "bomb.bin", data: Buffer.alloc(200_000, 0), method: 8 }]);
		const traversal = makeZip([{ name: "../evil.tex", data: "x", method: 0 }]);
		assert.throws(() => validateZip(bad, {}), OverleafZipLimitError);
		assert.throws(() => extractZipFiles(bad, {}), OverleafZipLimitError);
		assert.throws(() => validateZip(bomb, { PHYSGO_OVERLEAF_ZIP_MAX_RATIO: "10" }), OverleafZipLimitError);
		assert.throws(() => extractZipFiles(bomb, { PHYSGO_OVERLEAF_ZIP_MAX_RATIO: "10" }), OverleafZipLimitError);
		assert.throws(() => extractZipFiles(traversal, {}), OverleafZipLimitError);
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("extraction rejects CRC mismatches in central headers or against local headers", () => {
	const badCentral = makeZip([{ name: "ok.tex", data: "good", centralCrc: 0xdeadbeef }]);
	expectZipError(() => extractZipFiles(badCentral, {}), "zip unreadable", /CRC mismatch/);
	const badLocal = makeZip([{ name: "ok.tex", data: "good", localCrc: 0xdeadbeef }]);
	expectZipError(() => extractZipFiles(badLocal, {}), "zip unreadable", /CRC mismatch/);
	const valid = makeZip([{ name: "ok.tex", data: "good" }]);
	assert.equal(extractZipFiles(valid, {}).get("ok.tex")?.toString(), "good");
});
