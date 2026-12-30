// Overleaf zip guard/parser (SEC-03). Ported from overleaf-sync-engine
// zipguard.py (MIT License). Parses only the central directory metadata and
// never touches the filesystem.

import { crc32, inflateRawSync } from "node:zlib";
import { OverleafZipLimitError } from "./errors.ts";

export interface ZipLimits {
	maxTotalUncompressed: number;
	maxFiles: number;
	maxFileUncompressed: number;
	maxRatio: number;
}

export const ZIP_LIMITS: ZipLimits = Object.freeze({
	maxTotalUncompressed: 300 * 1024 * 1024,
	maxFiles: 20_000,
	maxFileUncompressed: 150 * 1024 * 1024,
	maxRatio: 1000,
});

const ENV_KEYS: Record<keyof ZipLimits, string> = {
	maxTotalUncompressed: "PHYSGO_OVERLEAF_ZIP_MAX_TOTAL",
	maxFiles: "PHYSGO_OVERLEAF_ZIP_MAX_FILES",
	maxFileUncompressed: "PHYSGO_OVERLEAF_ZIP_MAX_FILE",
	maxRatio: "PHYSGO_OVERLEAF_ZIP_MAX_RATIO",
};

function parseEnvInt(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) ? value : undefined;
}

export function zipLimits(env: NodeJS.ProcessEnv = process.env): ZipLimits {
	const limits: ZipLimits = { ...ZIP_LIMITS };
	for (const key of Object.keys(ENV_KEYS) as (keyof ZipLimits)[]) {
		const value = parseEnvInt(env[ENV_KEYS[key]]);
		if (value !== undefined) limits[key] = value;
	}
	return limits;
}

export interface ZipEntry {
	name: string;
	size: number;
	compressedSize: number;
	method: number;
	isDirectory: boolean;
}

interface ParsedEntry extends ZipEntry {
	flags: number;
	localHeaderOffset: number;
	crc: number;
}

const SIG_LOCAL_HEADER = 0x04034b50;
const SIG_CENTRAL_DIRECTORY = 0x02014b50;
const SIG_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const EOCD_SIZE = 22;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const MAX_COMMENT_LENGTH = 0xffff;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const utf8NameDecoder = new TextDecoder("utf-8", { fatal: true });

function unreadable(detail: string): OverleafZipLimitError {
	return new OverleafZipLimitError(`zip unreadable: ${detail}`);
}

function asBuffer(zip: Buffer | Uint8Array): Buffer {
	return Buffer.isBuffer(zip) ? zip : Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
}

function need(buf: Buffer, offset: number, length: number, what: string): void {
	if (offset < 0 || length < 0 || offset + length > buf.length) {
		throw unreadable(`${what} out of bounds`);
	}
}

function decodeName(bytes: Uint8Array, flags: number): string {
	if ((flags & 0x0800) !== 0) {
		try {
			return utf8NameDecoder.decode(bytes);
		} catch {
			throw unreadable("invalid UTF-8 entry name");
		}
	}
	try {
		return utf8NameDecoder.decode(bytes);
	} catch {
		// Legacy zip entries without the UTF-8 flag may carry raw latin1 names.
		return Buffer.from(bytes).toString("latin1");
	}
}

function findEndOfCentralDirectory(buf: Buffer): number {
	const minOffset = Math.max(0, buf.length - (MAX_COMMENT_LENGTH + EOCD_SIZE));
	for (let offset = buf.length - EOCD_SIZE; offset >= minOffset; offset -= 1) {
		if (buf.readUInt32LE(offset) !== SIG_END_OF_CENTRAL_DIRECTORY) continue;
		const commentLength = buf.readUInt16LE(offset + 20);
		if (offset + EOCD_SIZE + commentLength === buf.length) return offset;
	}
	throw unreadable("end of central directory not found");
}

function parseCentralDirectory(zip: Buffer | Uint8Array): ParsedEntry[] {
	const buf = asBuffer(zip);
	if (buf.length < EOCD_SIZE) throw unreadable("archive too small");
	const eocd = findEndOfCentralDirectory(buf);
	const diskNumber = buf.readUInt16LE(eocd + 4);
	const centralDirectoryDisk = buf.readUInt16LE(eocd + 6);
	const entriesOnDisk = buf.readUInt16LE(eocd + 8);
	const totalEntries = buf.readUInt16LE(eocd + 10);
	const centralDirectorySize = buf.readUInt32LE(eocd + 12);
	const centralDirectoryOffset = buf.readUInt32LE(eocd + 16);
	if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) {
		throw unreadable("multi-disk archives are not supported");
	}
	if (
		totalEntries === 0xffff ||
		entriesOnDisk === 0xffff ||
		centralDirectorySize === 0xffffffff ||
		centralDirectoryOffset === 0xffffffff
	) {
		throw unreadable("zip64 archives are not supported");
	}
	need(buf, centralDirectoryOffset, centralDirectorySize, "central directory");
	const entries: ParsedEntry[] = [];
	let position = centralDirectoryOffset;
	for (let index = 0; index < totalEntries; index += 1) {
		need(buf, position, CENTRAL_HEADER_SIZE, "central directory header");
		if (buf.readUInt32LE(position) !== SIG_CENTRAL_DIRECTORY) {
			throw unreadable("bad central directory header signature");
		}
		const flags = buf.readUInt16LE(position + 8);
		const method = buf.readUInt16LE(position + 10);
		const crc = buf.readUInt32LE(position + 16) >>> 0;
		const compressedSize = buf.readUInt32LE(position + 20);
		const uncompressedSize = buf.readUInt32LE(position + 24);
		const nameLength = buf.readUInt16LE(position + 28);
		const extraLength = buf.readUInt16LE(position + 30);
		const commentLength = buf.readUInt16LE(position + 32);
		const localHeaderOffset = buf.readUInt32LE(position + 42);
		if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
			throw unreadable("zip64 entries are not supported");
		}
		need(buf, position + CENTRAL_HEADER_SIZE, nameLength + extraLength + commentLength, "central directory entry");
		const nameBytes = buf.subarray(position + CENTRAL_HEADER_SIZE, position + CENTRAL_HEADER_SIZE + nameLength);
		const name = decodeName(nameBytes, flags);
		entries.push({
			name,
			size: uncompressedSize,
			compressedSize,
			method,
			isDirectory: name.endsWith("/"),
			flags,
			localHeaderOffset,
			crc,
		});
		position += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
	}
	if (position > centralDirectoryOffset + centralDirectorySize) {
		throw unreadable("central directory size mismatch");
	}
	return entries;
}

function quoteName(name: string): string {
	return JSON.stringify(name);
}

function checkEntryName(name: string): void {
	if (!name || name.includes("\0") || name.includes("\n") || name.includes("\r")) {
		throw new OverleafZipLimitError(`zip rejected: illegal entry name ${quoteName(name)}`);
	}
	if (
		name.startsWith("/") ||
		name.startsWith("~") ||
		name.startsWith("//") ||
		name.includes("\\") ||
		WINDOWS_DRIVE_RE.test(name)
	) {
		throw new OverleafZipLimitError(`zip rejected: unsafe entry path ${quoteName(name)}`);
	}
	if (name.split("/").some((part) => part === "." || part === "..")) {
		throw new OverleafZipLimitError(`zip rejected: '.'/'..' entry path ${quoteName(name)}`);
	}
}

function publicEntry(entry: ParsedEntry): ZipEntry {
	return {
		name: entry.name,
		size: entry.size,
		compressedSize: entry.compressedSize,
		method: entry.method,
		isDirectory: entry.isDirectory,
	};
}

function validateEntries(entries: ParsedEntry[], limits: ZipLimits): ZipEntry[] {
	const result: ZipEntry[] = [];
	let total = 0;
	let fileCount = 0;
	for (const entry of entries) {
		if (entry.isDirectory) {
			// Directory entries are skipped for counting and name validation.
			result.push(publicEntry(entry));
			continue;
		}
		fileCount += 1;
		if (fileCount > limits.maxFiles) {
			throw new OverleafZipLimitError(`zip rejected: ${fileCount} entries exceed max_files=${limits.maxFiles}`);
		}
		checkEntryName(entry.name);
		const size = entry.size;
		if (size > limits.maxFileUncompressed) {
			throw new OverleafZipLimitError(
				`zip rejected: entry ${quoteName(entry.name)} size ${size} exceeds max_file_uncompressed=${limits.maxFileUncompressed}`,
			);
		}
		total += size;
		if (total > limits.maxTotalUncompressed) {
			throw new OverleafZipLimitError(
				`zip rejected: total uncompressed ${total} exceeds max_total_uncompressed=${limits.maxTotalUncompressed}`,
			);
		}
		if (entry.compressedSize > 0 && size > entry.compressedSize * limits.maxRatio) {
			throw new OverleafZipLimitError(
				`zip rejected: entry ${quoteName(entry.name)} compression ratio ${size}/${entry.compressedSize} exceeds max_ratio=${limits.maxRatio} (possible zip bomb)`,
			);
		}
		result.push(publicEntry(entry));
	}
	return result;
}

/**
 * Parse and validate a zip archive from its central directory only (no
 * decompression, no disk writes). Throws OverleafZipLimitError on malformed
 * archives, unsafe names, or limit violations.
 */
export function validateZip(zip: Buffer | Uint8Array, env?: NodeJS.ProcessEnv): ZipEntry[] {
	const limits = zipLimits(env);
	const entries = parseCentralDirectory(zip);
	return validateEntries(entries, limits);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function extractEntryData(buf: Buffer, entry: ParsedEntry): Buffer {
	const localOffset = entry.localHeaderOffset;
	need(buf, localOffset, LOCAL_HEADER_SIZE, "local file header");
	if (buf.readUInt32LE(localOffset) !== SIG_LOCAL_HEADER) {
		throw unreadable(`bad local header signature for ${quoteName(entry.name)}`);
	}
	const localCrc = buf.readUInt32LE(localOffset + 14) >>> 0;
	if ((entry.flags & 0x8) === 0 && localCrc !== entry.crc) {
		throw unreadable(`CRC mismatch between local and central headers for ${quoteName(entry.name)}`);
	}
	const nameLength = buf.readUInt16LE(localOffset + 26);
	const extraLength = buf.readUInt16LE(localOffset + 28);
	const dataStart = localOffset + LOCAL_HEADER_SIZE + nameLength + extraLength;
	need(buf, dataStart, entry.compressedSize, `compressed data for ${quoteName(entry.name)}`);
	const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
	let data: Buffer;
	if (entry.method === 0) {
		data = Buffer.from(raw);
	} else if (entry.method === 8) {
		try {
			data = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size + 1) });
		} catch (error) {
			throw unreadable(`cannot inflate ${quoteName(entry.name)}: ${errorMessage(error)}`);
		}
	} else {
		throw unreadable(`unsupported compression method ${entry.method} for ${quoteName(entry.name)}`);
	}
	if (data.length !== entry.size) {
		throw unreadable(`size mismatch for ${quoteName(entry.name)}: expected ${entry.size}, got ${data.length}`);
	}
	const actualCrc = crc32(data) >>> 0;
	if (actualCrc !== entry.crc) {
		throw unreadable(
			`CRC mismatch for ${quoteName(entry.name)}: expected ${entry.crc.toString(16)}, got ${actualCrc.toString(16)}`,
		);
	}
	return data;
}

/**
 * Validate first, then extract all files in central-directory order. Returns
 * name -> content; duplicate names keep the last entry (Python dict semantics).
 */
export function extractZipFiles(zip: Buffer | Uint8Array, env?: NodeJS.ProcessEnv): Map<string, Buffer> {
	validateZip(zip, env);
	const entries = parseCentralDirectory(zip);
	const buf = asBuffer(zip);
	const files = new Map<string, Buffer>();
	for (const entry of entries) {
		if (entry.isDirectory) continue;
		files.set(entry.name, extractEntryData(buf, entry));
	}
	return files;
}
