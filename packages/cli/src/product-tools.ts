import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	type Dirent,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { basename, join, matchesGlob, relative } from "node:path";
import { Script } from "node:vm";
import type { Feature, ToolRegistration } from "@physgo/contracts";
import {
	canonicalize,
	isPseudoPath,
	isWithin,
	matchSecret,
	type PermissionService,
	resolveAgainst,
} from "@physgo/permission";

const scans = ["ls", "find", "grep"] as const;
const readers = ["read", ...scans];
const writers = ["write", "edit", "bash"];
const sessionTools = ["todo_write", "ask_user_question", "goal", "session_recall", "session_search"];

/** Product defaults. The host further narrows these by live capability.
 * Optional web and worker tools are only added for a configured host. */
export function productTools(workflow?: "read" | "local", _workRoot?: string): string[] {
	const tools = [...sessionTools, ...readers];
	if (workflow) tools.push("workflow_read");
	if (workflow === "local") tools.push("workflow_apply");
	if (!workflow || workflow === "local") tools.push(...writers);
	if (!workflow || workflow === "local") tools.push("background");
	return tools;
}

const MAX_ENTRIES = 5000;
const MAX_FILE = 1024 * 1024;
const MAX_BYTES = 8 * MAX_FILE;
const MAX_OUTPUT = 24000;
const MAX_CONTEXT = 10;
const MAX_REGEX_MS = 200;
const MAX_ROW_CHARS = 600;
const MAX_CENTERED_SNIPPET_CHARS = 500;
const MAX_SKIPPED_RECORDS = 200;
const regexMatchLines = new Script(`
	const expression = new RegExp(pattern, ignoreCase ? "iu" : "u");
	const matches = [];
	for (let index = 0; index < lines.length; index++) {
		const match = expression.exec(lines[index]);
		if (match) matches.push({ row: index, column: match.index });
		if (matches.length >= limit) break;
	}
	matches;
`);

type ScanName = (typeof scans)[number];
type SkipReason =
	| "large-file"
	| "binary"
	| "symlink"
	| "multiple-links"
	| "ignored-dir"
	| "secret"
	| "pseudo"
	| "read-error"
	| "special-file";

interface SkippedEntry {
	path: string;
	reason: SkipReason;
	size?: number;
	code?: string;
}

interface ScanCursor {
	v: 2;
	kind: ScanName;
	version: string;
	offset: number;
	row?: number;
}

function encodeCursor(kind: ScanName, version: string, offset: number, row?: number): string {
	const cursor: ScanCursor = { v: 2, kind, version, offset, ...(row === undefined ? {} : { row }) };
	return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(kind: ScanName, raw: string): ScanCursor {
	const invalid = "Invalid search cursor. Restart without cursor or offset.";
	let parsed: ScanCursor;
	try {
		parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
	} catch {
		throw new Error(invalid);
	}
	if (
		!parsed ||
		parsed.v !== 2 ||
		parsed.kind !== kind ||
		typeof parsed.version !== "string" ||
		!Number.isSafeInteger(parsed.offset) ||
		parsed.offset < 0 ||
		(parsed.row !== undefined && (!Number.isSafeInteger(parsed.row) || parsed.row < 0))
	) {
		throw new Error(invalid);
	}
	return parsed;
}

function simpleGlob(pattern: string): string {
	const glob = pattern.replace(/^(?:\.\/)+/u, "");
	if (!glob || /[[\]{}()!\\]/u.test(glob) || glob.split("*").length > 10) throw new Error("Use a simple * or ? glob");
	return glob;
}

function includesFile(glob: string, root: string, file: string): boolean {
	return matchesGlob(glob.includes("/") ? relative(root, file) : basename(file), glob);
}

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
	return undefined;
}

function readSortedDirents(dir: string): Dirent[] {
	const stream = opendirSync(dir);
	try {
		const entries: Dirent[] = [];
		for (let entry = stream.readSync(); entry; entry = stream.readSync()) entries.push(entry);
		entries.sort((first, second) => {
			if (first.name < second.name) return -1;
			if (first.name > second.name) return 1;
			return 0;
		});
		return entries;
	} finally {
		stream.closeSync();
	}
}

type WalkEntryKind = "file" | "directory" | "symlink" | "other";

type WalkItem =
	| {
			kind: "entry";
			index: number;
			path: string;
			name: string;
			entryKind: WalkEntryKind;
			info?: Stats;
			pathError?: unknown;
	  }
	| { kind: "read-error"; path: string; error: unknown };

function* walkEntries(
	root: string,
	recursive: boolean,
	canDescend: (path: string, name: string) => boolean,
): Generator<WalkItem> {
	let index = 0;
	interface Frame {
		dir: string;
		entries: Dirent[];
		at: number;
	}
	const stack: Frame[] = [{ dir: root, entries: readSortedDirents(root), at: 0 }];
	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		if (frame.at >= frame.entries.length) {
			stack.pop();
			continue;
		}
		const dirent = frame.entries[frame.at++]!;
		const path = join(frame.dir, dirent.name);
		let entryKind: WalkEntryKind;
		let info: Stats | undefined;
		let pathError: unknown;
		try {
			info = lstatSync(path);
			entryKind = info.isSymbolicLink()
				? "symlink"
				: info.isDirectory()
					? "directory"
					: info.isFile()
						? "file"
						: "other";
		} catch (error) {
			pathError = error;
			entryKind = dirent.isSymbolicLink()
				? "symlink"
				: dirent.isDirectory()
					? "directory"
					: dirent.isFile()
						? "file"
						: "other";
		}
		yield { kind: "entry", index: index++, path, name: dirent.name, entryKind, info, pathError };
		if (recursive && pathError === undefined && entryKind === "directory" && canDescend(path, dirent.name)) {
			try {
				const entries = readSortedDirents(path);
				stack.push({ dir: path, entries, at: 0 });
			} catch (error) {
				yield { kind: "read-error", path, error };
			}
		}
	}
}

function scanTool(name: ScanName, permission: PermissionService): ToolRegistration {
	const description = {
		ls: "List a workspace directory. Directory entries end in a slash. Supports limit plus offset/cursor pagination and reports skipped entries.",
		find: "Find workspace files by a simple glob, e.g. *.ts or src/**/*.ts. A pattern without a slash matches basenames. Supports limit and offset/cursor continuation; incomplete scans report reason, scannedEntries and nextCursor.",
		grep: "Search workspace text files using a regex or literal string, with optional file glob and surrounding lines. Skips binary files, symlinks/ignored dirs and files larger than 1 MiB; long hit lines are centered on the match column with file:line:column. Supports limit and offset/cursor continuation.",
	}[name];
	return {
		name,
		promptSnippet: {
			ls: "List a directory.",
			find: "Locate files by glob.",
			grep: "Search workspace text. Locate relevant lines before reading large logs.",
		}[name],
		description,
		label: name,
		executionMode: "parallel",
		annotations: { readOnlyHint: true },
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				path: {
					type: "string",
					description:
						name === "grep" ? "Workspace directory or file, defaults to ." : "Workspace directory, defaults to .",
				},
				limit: { type: "integer", minimum: 1, maximum: 200 },
				offset: {
					type: "integer",
					minimum: 0,
					description: "Raw entry index without change detection. Prefer cursor for continuation.",
				},
				cursor: {
					type: "string",
					minLength: 1,
					maxLength: 1000,
					description: "Use nextCursor with the same query. Limit may change. Restart if the cursor expires.",
				},
				...(name === "ls" ? {} : { pattern: { type: "string", minLength: 1, maxLength: 200 } }),
				...(name === "grep"
					? {
							glob: { type: "string", description: "Filter file names by glob", minLength: 1, maxLength: 200 },
							ignoreCase: { type: "boolean" },
							literal: { type: "boolean", description: "Match the pattern as plain text" },
							context: { type: "integer", minimum: 0, maximum: MAX_CONTEXT },
						}
					: {}),
			},
			required: name === "ls" ? [] : ["pattern"],
		},
		async execute({ cwd, signal }, input) {
			signal?.throwIfAborted();
			const { workspace, homeDir, secrets } = permission.snapshot;
			if (!workspace || realpathSync(cwd) !== workspace) throw new Error("Workspace unavailable");
			const {
				path = ".",
				limit = 100,
				offset,
				cursor,
				pattern = "",
				ignoreCase = false,
				glob,
				literal = false,
				context = 0,
			} = input as {
				path?: string;
				limit?: number;
				offset?: number;
				cursor?: string;
				pattern?: string;
				ignoreCase?: boolean;
				glob?: string;
				literal?: boolean;
				context?: number;
			};
			if (
				typeof path !== "string" ||
				!Number.isInteger(limit) ||
				limit < 1 ||
				limit > 200 ||
				(offset !== undefined && (!Number.isInteger(offset) || offset < 0)) ||
				(offset !== undefined && cursor !== undefined) ||
				(cursor !== undefined && (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 1000)) ||
				typeof pattern !== "string" ||
				pattern.length > 200 ||
				(name !== "ls" && !pattern) ||
				typeof ignoreCase !== "boolean" ||
				typeof literal !== "boolean" ||
				(glob !== undefined && (typeof glob !== "string" || glob.length > 200)) ||
				!Number.isInteger(context) ||
				context < 0 ||
				context > MAX_CONTEXT
			)
				throw new Error("Invalid search parameters");
			const cursorState = cursor !== undefined ? decodeCursor(name, cursor) : undefined;
			const startOffset = cursorState?.offset ?? offset ?? 0;
			const startRow = cursorState?.row;
			const fileGlob = name === "find" ? simpleGlob(pattern) : glob === undefined ? undefined : simpleGlob(glob);
			if (name === "grep" && !literal) new RegExp(pattern, ignoreCase ? "iu" : "u");
			const root = canonicalize(resolveAgainst(cwd, path, homeDir));
			const safe = (file: string): boolean => {
				if (isPseudoPath(file) || matchSecret(file, secrets)) return false;
				try {
					return realpathSync(file) === file;
				} catch {
					return false;
				}
			};
			if (!safe(root)) throw new Error("A real ordinary path is required");
			const rootInfo = lstatSync(root);
			const directory = rootInfo.isDirectory();
			if (!directory && (name !== "grep" || !rootInfo.isFile() || rootInfo.nlink !== 1))
				throw new Error("A real workspace directory or regular search file is required");
			// Reuse the deterministic walk to fingerprint the already observed prefix, including
			// its next entry. Changing page size is safe. A shifted index or edited grep file isn't.
			const snapshot = createHash("sha256").update(
				JSON.stringify([workspace, root, name, pattern, glob, ignoreCase, literal, context]),
			);
			const observe = (file: string, info?: Stats) => {
				snapshot.update(JSON.stringify([file, info?.dev, info?.ino, info?.size, info?.mtimeMs, info?.ctimeMs]));
			};
			observe(root, rootInfo);
			const versionAt = (index: number, row?: number) =>
				snapshot
					.copy()
					.update(JSON.stringify([index, row]))
					.digest("base64url");
			const resumeAt = (index: number | undefined) => {
				if (cursorState && (index !== startOffset || cursorState.version !== versionAt(startOffset, startRow))) {
					throw new Error("Search query or files changed. Restart without cursor or offset.");
				}
			};
			const lines: string[] = [];
			let entries = 0;
			let scannedEntries = 0;
			let priorEntries = 0;
			let scannedFiles = 0;
			let matchedFiles = 0;
			let bytes = 0;
			let chars = 0;
			let matches = 0;
			let skippedCount = 0;
			let readErrors = 0;
			const skipped: SkippedEntry[] = [];
			const skippedByReason: Record<string, number> = {};
			let truncated = false;
			let stopReason: string | undefined;
			let nextOffset: number | undefined;
			let nextRow: number | undefined;
			let regexTime = MAX_REGEX_MS;
			const needle = ignoreCase ? pattern.toLowerCase() : pattern;
			const displayPath = (file: string): string =>
				isWithin(workspace, file) ? relative(workspace, file) || "." : relative(root, file) || ".";
			const recordSkip = (file: string, reason: SkipReason, extra: { size?: number; code?: string } = {}): void => {
				skippedCount++;
				skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
				if (reason === "read-error") readErrors++;
				if (skipped.length < MAX_SKIPPED_RECORDS) {
					skipped.push({
						path: displayPath(file),
						reason,
						...(extra.size === undefined ? {} : { size: extra.size }),
						...(extra.code === undefined ? {} : { code: extra.code }),
					});
				}
			};
			function emit(text: string, cap = MAX_ROW_CHARS): boolean {
				const sanitized = text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
				const sliced = sanitized.slice(0, cap);
				const omitted = sanitized.length - sliced.length;
				const row = omitted > 0 ? `${sliced}…[truncated: ${omitted} omitted]` : sliced;
				lines.push(row);
				chars += row.length;
				return chars >= MAX_OUTPUT;
			}
			const classifyEntry = (
				item: Extract<WalkItem, { kind: "entry" }>,
			): { ok: true } | { reason: SkipReason; size?: number; code?: string } => {
				if (item.pathError !== undefined) {
					return {
						reason: "read-error",
						...(errorCode(item.pathError) ? { code: errorCode(item.pathError) } : {}),
					};
				}
				if (item.entryKind === "symlink") return { reason: "symlink" };
				if (isPseudoPath(item.path)) return { reason: "pseudo" };
				if (matchSecret(item.path, secrets)) return { reason: "secret" };
				try {
					if (realpathSync(item.path) !== item.path) return { reason: "symlink" };
				} catch (error) {
					return { reason: "read-error", ...(errorCode(error) ? { code: errorCode(error) } : {}) };
				}
				if (item.entryKind === "directory" && (item.name === ".git" || item.name === "node_modules")) {
					return { reason: "ignored-dir" };
				}
				if (item.entryKind === "file" && item.info !== undefined && item.info.nlink !== 1) {
					return { reason: "multiple-links" };
				}
				if (item.entryKind === "other") return { reason: "special-file" };
				return { ok: true };
			};
			const sanitizeRow = (row: string): string => row.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
			const buildCenteredHit = (display: string, rowNumber: number, row: string, column: number): string => {
				const raw = sanitizeRow(row);
				if (raw.length <= MAX_ROW_CHARS) {
					return `${display}:${rowNumber}: ${raw}`;
				}
				const matchColumn = Math.max(0, Math.min(column, Math.max(0, raw.length - 1)));
				const half = Math.floor(MAX_CENTERED_SNIPPET_CHARS / 2);
				let start = Math.max(0, matchColumn - half);
				const end = Math.min(raw.length, start + MAX_CENTERED_SNIPPET_CHARS);
				if (end - start < MAX_CENTERED_SNIPPET_CHARS) start = Math.max(0, end - MAX_CENTERED_SNIPPET_CHARS);
				const left = start > 0 ? "…" : "";
				const right = end < raw.length ? "…" : "";
				const snippet = `${left}${raw.slice(start, end)}${right}`;
				return `${display}:${rowNumber}:${matchColumn + 1}: ${snippet}`;
			};
			function searchFile(
				file: string,
				info: Stats,
				resumeRow?: number,
			): { reason: "result-limit" | "output-limit" | "byte-limit"; nextRow?: number } | undefined {
				if (fileGlob && !includesFile(fileGlob, root, file)) return undefined;
				if (info.size > MAX_FILE) {
					recordSkip(file, "large-file", { size: info.size });
					return undefined;
				}
				bytes += info.size;
				if (bytes > MAX_BYTES) return { reason: "byte-limit" };
				scannedFiles++;
				let fd: number;
				try {
					fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
				} catch (error) {
					recordSkip(file, "read-error", {
						size: info.size,
						...(errorCode(error) ? { code: errorCode(error) } : {}),
					});
					return undefined;
				}
				let data: Buffer;
				try {
					const disk = fstatSync(fd);
					if (
						!disk.isFile() ||
						disk.nlink !== 1 ||
						disk.dev !== info.dev ||
						disk.ino !== info.ino ||
						!safe(file)
					) {
						throw new Error("File changed during search");
					}
					const buffer = Buffer.alloc(info.size);
					let total = 0;
					while (total < info.size) {
						const read = readSync(fd, buffer, total, info.size - total, total);
						if (read <= 0) break;
						total += read;
					}
					data = buffer.subarray(0, total);
				} catch (error) {
					recordSkip(file, "read-error", {
						size: info.size,
						...(errorCode(error) ? { code: errorCode(error) } : {}),
					});
					return undefined;
				} finally {
					closeSync(fd);
				}
				if (data.includes(0)) {
					recordSkip(file, "binary", { size: info.size });
					return undefined;
				}
				let decoded: string;
				try {
					decoded = new TextDecoder("utf-8", { fatal: true }).decode(data);
				} catch {
					recordSkip(file, "binary", { size: info.size });
					return undefined;
				}
				const rows = decoded.split(/\r\n?|\n/u);
				if (rows.at(-1) === "") rows.pop();
				const rowStart = Math.max(0, resumeRow ?? 0);
				const remaining = limit - matches;
				const hits: { row: number; column: number }[] = [];
				if (literal || !/[.*+?()[\]{}^$|\\]/u.test(pattern)) {
					for (let index = rowStart; index < rows.length && hits.length < remaining; index++) {
						const row = ignoreCase ? rows[index]!.toLowerCase() : rows[index]!;
						const column = row.indexOf(needle);
						if (column >= 0) hits.push({ row: index, column });
					}
				} else {
					if (regexTime <= 0) throw new Error("Search regex exceeded its time budget");
					const started = performance.now();
					const indices = regexMatchLines.runInNewContext(
						{ pattern, ignoreCase, lines: rows.slice(rowStart), limit: remaining },
						{ timeout: regexTime, contextCodeGeneration: { strings: false, wasm: false } },
					) as { row: number; column: number }[];
					regexTime -= Math.ceil(performance.now() - started);
					hits.push(...indices.map((hit) => ({ ...hit, row: hit.row + rowStart })));
				}
				let matchedHere = false;
				const highlight = new Set(hits.map((hit) => hit.row));
				const display = directory ? relative(root, file) : basename(file);
				let previous = rowStart - 1;
				let outputStoppedAt: number | undefined;
				for (const hit of hits) {
					for (
						let row = Math.max(0, hit.row - context, previous + 1);
						row <= Math.min(rows.length - 1, hit.row + context);
						row++
					) {
						previous = row;
						// Context can fill the page before the target, or include a later hit.
						// Advance by what was actually emitted, not by the outer loop's hit.
						if (highlight.has(row)) {
							if (!matchedHere) matchedFiles++;
							matchedHere = true;
							matches++;
							const hitEntry = hit.row === row ? hit : hits.find((candidate) => candidate.row === row)!;
							const line = buildCenteredHit(display, row + 1, rows[row]!, hitEntry.column);
							if (emit(line, MAX_ROW_CHARS + 220)) {
								outputStoppedAt = row + 1;
								break;
							}
						} else if (emit(`${display}-${row + 1}- ${rows[row]}`)) {
							outputStoppedAt = row + 1;
							break;
						}
					}
					if (outputStoppedAt !== undefined) break;
				}
				if (outputStoppedAt !== undefined) return { reason: "output-limit", nextRow: outputStoppedAt };
				if (matches >= limit) {
					const next = hits.length > 0 ? hits[hits.length - 1]!.row + 1 : rowStart;
					return { reason: "result-limit", nextRow: next };
				}
				return undefined;
			}

			// A single search file is handled without directory traversal.
			if (!directory) {
				resumeAt(0);
				const stop = searchFile(root, rootInfo, startRow);
				if (stop !== undefined) {
					truncated = true;
					stopReason = stop.reason;
					if (stop.reason !== "byte-limit" && stop.nextRow !== undefined) {
						nextOffset = 0;
						nextRow = stop.nextRow;
					}
				}
				scannedEntries = 1;
			} else {
				const iterator = walkEntries(root, name !== "ls", (dir, entryName) => {
					if (entryName === ".git" || entryName === "node_modules") return false;
					return safe(dir);
				})[Symbol.iterator]();
				const nextActual = (): Extract<WalkItem, { kind: "entry" }> | undefined => {
					while (true) {
						const next = iterator.next();
						if (next.done) return undefined;
						const item = next.value;
						if (item.kind === "read-error") {
							observe(item.path);
							recordSkip(item.path, "read-error", {
								...(errorCode(item.error) ? { code: errorCode(item.error) } : {}),
							});
							continue;
						}
						observe(item.path, item.info);
						return item;
					}
				};
				let current = nextActual();
				while (current && current.index < startOffset) {
					priorEntries++;
					current = nextActual();
				}
				scannedEntries = priorEntries;
				resumeAt(current?.index);
				while (current) {
					if (entries >= MAX_ENTRIES) {
						truncated = true;
						stopReason = stopReason ?? "entry-limit";
						nextOffset = current.index;
						break;
					}
					entries++;
					scannedEntries = priorEntries + entries;
					signal?.throwIfAborted();
					const classification = classifyEntry(current);
					if ("reason" in classification) {
						recordSkip(current.path, classification.reason, {
							...(classification.size === undefined ? {} : { size: classification.size }),
							...(classification.code === undefined ? {} : { code: classification.code }),
						});
						current = nextActual();
						continue;
					}
					let stopAfterEntry:
						| { reason: string; nextOffset?: number; row?: number; truncated: boolean }
						| undefined;
					if (name === "ls") {
						const line = current.entryKind === "directory" ? `${current.name}/` : current.name;
						if (emit(line)) {
							const peek = nextActual();
							stopAfterEntry = {
								reason: "output-limit",
								...(peek ? { nextOffset: peek.index } : {}),
								truncated: peek !== undefined,
							};
						}
						if (!stopAfterEntry && lines.length >= limit) {
							const peek = nextActual();
							if (peek) {
								stopAfterEntry = {
									reason: "result-limit",
									nextOffset: peek.index,
									truncated: true,
								};
							} else {
								// Exactly at the end of the directory: this page is complete.
							}
						}
					} else if (name === "find") {
						if (current.entryKind === "file" && fileGlob && includesFile(fileGlob, root, current.path)) {
							const display = isWithin(workspace, current.path)
								? relative(workspace, current.path)
								: relative(root, current.path);
							if (emit(display)) {
								const peek = nextActual();
								stopAfterEntry = {
									reason: "output-limit",
									...(peek ? { nextOffset: peek.index } : {}),
									truncated: peek !== undefined,
								};
							}
							if (!stopAfterEntry && lines.length >= limit) {
								const peek = nextActual();
								if (peek) {
									stopAfterEntry = {
										reason: "result-limit",
										nextOffset: peek.index,
										truncated: true,
									};
								}
							}
						}
					} else if (current.entryKind === "file" && current.info) {
						const resume = current.index === startOffset ? startRow : undefined;
						const stop = searchFile(current.path, current.info, resume);
						if (stop !== undefined) {
							if (stop.reason === "byte-limit") {
								stopAfterEntry = {
									reason: "byte-limit",
									nextOffset: current.index,
									truncated: true,
								};
							} else if (stop.nextRow !== undefined) {
								stopAfterEntry = {
									reason: stop.reason,
									nextOffset: current.index,
									row: stop.nextRow,
									truncated: true,
								};
							} else {
								const peek = nextActual();
								stopAfterEntry = {
									reason: stop.reason,
									nextOffset: peek?.index ?? current.index + 1,
									truncated: true,
								};
							}
						}
					}
					if (stopAfterEntry) {
						truncated = stopAfterEntry.truncated;
						stopReason = stopReason ?? stopAfterEntry.reason;
						nextOffset = stopAfterEntry.nextOffset;
						nextRow = stopAfterEntry.row;
						break;
					}
					current = nextActual();
				}
			}
			const complete = !truncated && skippedCount === 0 && readErrors === 0;
			const reason = truncated
				? (stopReason ?? "search-limit")
				: skippedCount > 0
					? "skipped"
					: readErrors > 0
						? "read-error"
						: undefined;
			const nextCursor =
				truncated && nextOffset !== undefined
					? encodeCursor(name, versionAt(nextOffset, nextRow), nextOffset, nextRow)
					: undefined;
			const counts = {
				scannedEntries,
				scannedFiles,
				returned: lines.length,
				...(name === "grep" ? { matches, files: matchedFiles } : {}),
				skipped: skippedCount,
				readErrors,
				skippedByReason,
			};
			const notices: string[] = [];
			if (skippedCount > 0 || readErrors > 0) {
				const summary = Object.entries(skippedByReason)
					.map(([skipReason, count]) => `${skipReason}=${count}`)
					.join(", ");
				notices.push(`[search skipped: ${skippedCount} entries (${summary})]`);
				for (const item of skipped) {
					if (item.reason === "large-file" && item.size !== undefined) {
						notices.push(
							`[skipped large file: ${item.path} (${item.size} bytes > ${MAX_FILE} byte limit); use read with offset/tail or search a narrower path]`,
						);
					} else if (item.reason === "binary") {
						notices.push(
							`[skipped binary file: ${item.path}${item.size === undefined ? "" : ` (${item.size} bytes)`}]`,
						);
					} else if (item.reason === "read-error") {
						notices.push(`[read error: ${item.path}${item.code === undefined ? "" : ` (${item.code})`}]`);
					}
				}
			}
			if (truncated) {
				const cursorInfo =
					nextOffset === undefined
						? ""
						: `; next offset=${nextOffset}${nextCursor ? `; cursor=${nextCursor}` : ""}`;
				notices.push(
					`[Search limit reached: reason=${reason ?? "limit"}; scannedEntries=${scannedEntries}${cursorInfo}]`,
				);
			}
			let text = lines.join("\n");
			if (lines.length === 0) {
				if (complete) text = "(no matches)";
				else if (truncated) text = "(no matches in searched range; search incomplete)";
				else text = "(no matches in searched entries; skipped or unreadable entries remain)";
			}
			if (notices.length > 0) text = text ? `${text}\n${notices.join("\n")}` : notices.join("\n");
			return {
				content: [{ type: "text", text: text || "(no matches)" }],
				details: {
					complete,
					reason: reason ?? null,
					counts,
					skipped,
					...(skipped.length >= MAX_SKIPPED_RECORDS ? { skippedTruncated: true } : {}),
					truncated,
					scannedEntries,
					...(nextOffset === undefined ? {} : { nextOffset, nextCursor }),
					...(name === "ls" ? { listingEntries: lines.length } : {}),
				},
			};
		},
	};
}

export function createWorkspaceScans(permission: PermissionService): Feature {
	return {
		id: "workspace-search",
		register(context) {
			for (const name of scans) context.tools.register(scanTool(name, permission));
		},
	};
}
