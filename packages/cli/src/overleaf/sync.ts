// Local/remote sync planning for the built-in Overleaf engine. Behaviour is
// ported from overleaf-sync-engine sync.py (MIT, see errors.ts attribution).
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { OverleafApiError, OverleafAuthError, OverleafSyncError } from "./errors.ts";
import { extractZipFiles } from "./zip.ts";

export interface PullPlan {
	new: string[];
	updated: string[];
	deleted: string[];
	skipped: string[];
	unchanged: string[];
}

export interface PushPlan {
	new: string[];
	updated: string[];
	remote_only: string[];
	skipped: string[];
	unchanged: string[];
}

export interface PushFailure {
	name: string;
	error_code: string;
	retryable: boolean;
	detail?: string;
}

export interface PushResult {
	uploaded: string[];
	failed: PushFailure[];
	remaining: string[];
	aborted: string | null;
}

export interface OverleafUploader {
	uploadFile(
		projectId: string,
		folderId: string,
		fileName: string,
		content: Buffer,
		mimeType: string,
		relativePath?: string,
	): Promise<void>;
}

export function parseLastUpdated(iso: string | null | undefined): number | null {
	if (!iso) return null;
	const parsed = Date.parse(iso);
	return Number.isNaN(parsed) ? null : parsed / 1000;
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Resolve existing path components before writing. Symlinks anywhere in a
// destination path (including broken links) are refused so a directory link
// inside the sync root cannot redirect writes outside of it.
function assertWriteTarget(root: string, name: string): string {
	const rootResolved = resolve(root);
	const target = resolve(rootResolved, name);
	if (!isInside(rootResolved, target)) throw new OverleafSyncError(`unsafe path: '${name}'`);
	const rootReal = realpathSync(rootResolved);
	const segments = name.split("/");
	if (segments.some((part) => !part || part === "." || part === ".."))
		throw new OverleafSyncError(`unsafe path: '${name}'`);
	let current = rootResolved;
	for (const segment of segments) {
		current = join(current, segment);
		let st: Stats;
		try {
			st = lstatSync(current);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) throw new OverleafSyncError(`unsafe path: '${name}'`);
		if (!isInside(rootReal, realpathSync(current))) throw new OverleafSyncError(`unsafe path: '${name}'`);
	}
	return target;
}

/** Mirrors sync.py `_local_entry` containment: symlinks must resolve inside the root. */
export function localEntry(localDir: string, name: string): string {
	const root = realpathSync(localDir);
	const target = join(localDir, name);
	let st: Stats;
	try {
		st = lstatSync(target);
	} catch {
		throw new OverleafSyncError(`local file unavailable: '${name}'`);
	}
	if (st.isSymbolicLink()) {
		let resolved: string;
		let resolvedStat: Stats;
		try {
			resolved = realpathSync(target);
			resolvedStat = statSync(resolved);
		} catch {
			throw new OverleafSyncError(`broken/unsafe symlink target: '${name}'`);
		}
		if (!isInside(root, resolved)) throw new OverleafSyncError(`unsafe symlink outside sync root: '${name}'`);
		if (!resolvedStat.isFile()) throw new OverleafSyncError(`broken/unsafe symlink target: '${name}'`);
		return resolved;
	}
	if (!st.isFile()) throw new OverleafSyncError(`non-regular file refused: '${name}'`);
	return target;
}

function fnmatchRegex(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i]!;
		if (char === "*") {
			out += ".*";
		} else if (char === "?") {
			out += ".";
		} else if (char === "[") {
			let end = i + 1;
			if (pattern[end] === "!") end++;
			if (pattern[end] === "]") end++;
			while (end < pattern.length && pattern[end] !== "]") end++;
			if (end >= pattern.length) {
				out += "\\[";
				continue;
			}
			let stuff = pattern.slice(i + 1, end);
			if (stuff.startsWith("!")) stuff = `^${stuff.slice(1)}`;
			out += `[${stuff.replaceAll("\\", "\\\\")}]`;
			i = end;
		} else {
			out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`${out}$`, "s");
}

const ignoreCache = new Map<string, RegExp>();

/** Python fnmatch.fnmatch on POSIX: `*` also matches `/`. */
export function matchesIgnore(name: string, patterns: readonly string[]): boolean {
	for (const pattern of patterns) {
		let regex = ignoreCache.get(pattern);
		if (!regex) {
			regex = fnmatchRegex(pattern);
			ignoreCache.set(pattern, regex);
		}
		if (regex.test(name)) return true;
	}
	return false;
}

export function walkLocalFiles(localDir: string): string[] {
	const out: string[] = [];
	function visit(relDir: string): void {
		let entries: Dirent[];
		try {
			entries = readdirSync(relDir ? join(localDir, relDir) : localDir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw new OverleafSyncError(`local directory unreadable: '${relDir}'`);
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const name = entry.name;
			const path = relDir ? `${relDir}/${name}` : name;
			if (entry.isDirectory()) {
				if (!name.startsWith(".")) visit(path);
				continue;
			}
			if (entry.isSymbolicLink()) {
				try {
					if (statSync(join(localDir, path)).isDirectory()) continue;
				} catch {
					/* broken symlink is checked as a file below */
				}
			}
			if (name.startsWith(".")) continue;
			localEntry(localDir, path);
			out.push(path);
		}
	}
	visit("");
	return out;
}

export function planPull(
	zipBytes: Buffer,
	localDir: string,
	lastUpdated: string | null | undefined,
	ignore: readonly string[] = [],
): PullPlan {
	const remote = new Map<string, Buffer>();
	for (const [name, content] of extractZipFiles(zipBytes)) {
		if (!matchesIgnore(name, ignore)) remote.set(name, content);
	}
	const remoteNames = [...remote.keys()];
	const local = new Set(walkLocalFiles(localDir).filter((name) => !matchesIgnore(name, ignore)));
	const last = parseLastUpdated(lastUpdated);
	const plan: PullPlan = { new: [], updated: [], deleted: [], skipped: [], unchanged: [] };
	for (const name of remoteNames.sort()) {
		if (!local.has(name)) {
			plan.new.push(name);
			continue;
		}
		const entry = localEntry(localDir, name);
		if (readFileSync(entry).equals(remote.get(name)!)) {
			plan.unchanged.push(name);
			continue;
		}
		if (last !== null && statSync(entry).mtimeMs / 1000 > last) plan.skipped.push(name);
		else plan.updated.push(name);
	}
	for (const name of [...local].sort()) {
		if (!remote.has(name)) plan.deleted.push(name);
	}
	return plan;
}

export function applyPull(zipBytes: Buffer, plan: PullPlan, localDir: string, backupDir?: string): string[] {
	const remote = extractZipFiles(zipBytes);
	const root = resolve(localDir);
	for (const name of [...plan.new, ...plan.updated]) {
		const content = remote.get(name);
		if (!content) throw new OverleafSyncError(`unsafe path: '${name}'`);
		const target = assertWriteTarget(root, name);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	const backedUp: string[] = [];
	for (const name of plan.deleted) {
		const target = join(localDir, name);
		let st: Stats;
		try {
			st = statSync(target);
		} catch {
			continue;
		}
		if (!st.isFile()) continue;
		const bytes = readFileSync(localEntry(localDir, name));
		if (backupDir) {
			const backupRoot = resolve(backupDir);
			mkdirSync(backupRoot, { recursive: true });
			const dst = assertWriteTarget(backupRoot, name);
			mkdirSync(dirname(dst), { recursive: true });
			writeFileSync(dst, bytes);
			backedUp.push(name);
		}
		if (existsSync(target)) unlinkSync(target);
	}
	return backedUp;
}

export function planPush(
	localDir: string,
	zipBytes: Buffer,
	ignore: readonly string[] = [],
	lastUpdated: string | null | undefined = null,
): PushPlan {
	const remote = extractZipFiles(zipBytes);
	const local = walkLocalFiles(localDir).filter((name) => !matchesIgnore(name, ignore));
	const last = parseLastUpdated(lastUpdated);
	const plan: PushPlan = { new: [], updated: [], remote_only: [], skipped: [], unchanged: [] };
	const localSet = new Set(local);
	for (const name of [...local].sort()) {
		const remoteContent = remote.get(name);
		if (remoteContent === undefined) {
			plan.new.push(name);
			continue;
		}
		const entry = localEntry(localDir, name);
		if (readFileSync(entry).equals(remoteContent)) {
			plan.unchanged.push(name);
			continue;
		}
		if (last !== null && last > statSync(entry).mtimeMs / 1000) plan.skipped.push(name);
		else plan.updated.push(name);
	}
	for (const name of [...remote.keys()].sort()) {
		if (!localSet.has(name)) plan.remote_only.push(name);
	}
	return plan;
}

export async function applyPush(
	api: OverleafUploader,
	projectId: string,
	plan: PushPlan,
	localDir: string,
	rootFolderId: string,
	onUpload?: () => void,
): Promise<PushResult> {
	const result: PushResult = { uploaded: [], failed: [], remaining: [], aborted: null };
	const todo = [...plan.new, ...plan.updated];
	for (let index = 0; index < todo.length; index++) {
		const name = todo[index]!;
		const base = name.split("/").pop()!;
		try {
			let bytes: Buffer;
			try {
				bytes = readFileSync(localEntry(localDir, name));
			} catch (error) {
				throw error instanceof OverleafSyncError
					? error
					: new OverleafSyncError(`local file unreadable: '${name}'`);
			}
			onUpload?.();
			await api.uploadFile(
				projectId,
				rootFolderId,
				base,
				bytes,
				mimeFor(base),
				name.includes("/") ? name : undefined,
			);
			result.uploaded.push(name);
		} catch (error) {
			if (error instanceof OverleafAuthError) {
				result.aborted = error.errorCode;
				result.failed.push({ name, error_code: error.errorCode, retryable: false });
				result.remaining = todo.slice(index + 1);
				break;
			}
			if (error instanceof OverleafApiError) {
				result.failed.push({ name, error_code: error.errorCode, retryable: error.retryable });
				continue;
			}
			if (error instanceof OverleafSyncError) {
				result.failed.push({ name, error_code: "local", retryable: false, detail: error.message });
				continue;
			}
			result.failed.push({
				name,
				error_code: "local",
				retryable: false,
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return result;
}

export function mimeFor(name: string): string {
	const dot = name.lastIndexOf(".");
	const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
	return (
		{
			tex: "text/x-tex",
			bib: "text/x-bibtex",
			cls: "text/x-tex",
			sty: "text/x-tex",
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			gif: "image/gif",
			pdf: "application/pdf",
			svg: "image/svg+xml",
			eps: "application/postscript",
		}[ext] ?? "application/octet-stream"
	);
}
