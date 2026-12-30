import { closeSync, constants, lstatSync, opendirSync, openSync } from "node:fs";
import { join } from "node:path";
import { type AutocompleteItem, type AutocompleteProvider, fuzzyFilter } from "@earendil-works/pi-tui";
import { isWithin, matchSecret, type PermissionServiceSnapshot } from "@physgo/permission";

const MAX_ENTRIES = 1_500;
const MAX_ITEMS = 60;
const MAX_DEPTH = 5;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

type FileAutocomplete = Pick<AutocompleteProvider, "getSuggestions" | "shouldTriggerFileCompletion">;

export function createPathCompletion(scope: () => PermissionServiceSnapshot | undefined): FileAutocomplete {
	return {
		shouldTriggerFileCompletion(lines, row, col) {
			return pathToken(lines, row, col) !== undefined;
		},
		async getSuggestions(lines, row, col, { signal, force }) {
			const permission = scope();
			const token = pathToken(lines, row, col);
			if (
				process.platform !== "linux" ||
				!permission?.workspace ||
				permission.configError ||
				!token ||
				signal.aborted
			)
				return null;
			const at = token.startsWith("@");
			if (!at && !force) return null;
			const quoted = token.startsWith(at ? '@"' : '"');
			const raw = token.slice(Number(at) + Number(quoted));
			const root = permission.workspace;
			const absolute = raw.startsWith("/");
			if (absolute && !raw.startsWith(`${root}/`)) return null;
			const relativePrefix = raw.startsWith("./") ? "./" : "";
			const relative = raw.slice(absolute ? root.length + 1 : relativePrefix.length);
			if (/[\\:\p{Cc}\p{Cf}]/u.test(relative) || relative.startsWith("~")) return null;
			const pieces = relative.split("/");
			const search = pieces.pop()!;
			if (pieces.some((part) => !safeName(part)) || (search && !safeName(search))) return null;
			const parent = join(root, ...pieces);
			if (!permitted(parent, permission)) return null;
			const deep = at && pieces.length === 0 && !absolute && !relativePrefix;
			const candidates = await collect(root, pieces, permission, signal, deep ? MAX_DEPTH : 0);
			if (signal.aborted) return null;
			const items = (
				deep
					? fuzzyFilter(candidates, search, (item) => item.path)
					: candidates.filter((item) => item.name.toLowerCase().startsWith(search.toLowerCase()))
			)
				.slice(0, MAX_ITEMS)
				.map((item): AutocompleteItem => {
					const left = absolute ? `${root}/` : relativePrefix;
					const path = left + item.path;
					const value = quoted || /[\s()[\]{}=<>]/u.test(path) ? `"${path}"` : path;
					return { value: (at ? "@" : "") + value, label: item.path };
				});
			return items.length ? { prefix: token, items } : null;
		},
	};
}

function pathToken(lines: string[], row: number, col: number): string | undefined {
	if (/^\s*[!/]/u.test(lines[0] ?? "")) return;
	const before = (lines[row] ?? "").slice(0, col);
	return (
		/(?:^|[\s([{=])(@?"[^"\r\n]*)$/u.exec(before)?.[1] ?? /(?:^|[\s([{=])([^\s"'=()<>{}[\]]*)$/u.exec(before)?.[1]
	);
}

function safeName(name: string): boolean {
	return (
		Boolean(name) &&
		!name.startsWith(".") &&
		!/[\\/"'\p{Cc}\p{Cf}]/u.test(name) &&
		!/^(?:auth(?:\..*)?|models(?:-store)?\.json|web-research\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|passwords?(?:\..*)?|tokens?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|node_modules)$/iu.test(
			name,
		) &&
		!/\.(?:pem|key|p12|pfx|kdbx)$|\.env(?:\.|$)/iu.test(name)
	);
}

function permitted(path: string, scope: PermissionServiceSnapshot): boolean {
	return (
		!matchSecret(path, scope.secrets) &&
		!isWithin(scope.agentDir, path) &&
		![scope.homeDir, scope.tmpDir].some(
			(root) => root && scope.workspace && isWithin(scope.workspace, root) && isWithin(root, path),
		) &&
		![scope.agentDir, scope.homeDir, scope.tmpDir].some((root) => root && isWithin(path, root))
	);
}

interface Candidate {
	name: string;
	path: string;
}

// Anchor each step to an open directory. Normal string-path checks race with replaced symlinks.
async function collect(
	root: string,
	pieces: string[],
	scope: PermissionServiceSnapshot,
	signal: AbortSignal,
	depth: number,
): Promise<Candidate[]> {
	let fd: number | undefined;
	let remaining = MAX_ENTRIES;
	const found: Candidate[] = [];

	let deadline = performance.now() + 4;
	async function list(directory: number, segments: string[], depthLeft: number): Promise<void> {
		const anchor = fdPath(directory);
		const entries = opendirSync(anchor);
		try {
			while (remaining > 0 && !signal.aborted) {
				if (performance.now() >= deadline) {
					// Allow newer keystrokes to cancel a large scan before reading more directories.
					await new Promise<void>((done) => setImmediate(done));
					if (signal.aborted) return;
					deadline = performance.now() + 4;
				}
				const entry = entries.readSync();
				if (!entry) break;
				remaining--;
				if (!safeName(entry.name) || entry.isSymbolicLink()) continue;
				const next = [...segments, entry.name];
				if (!permitted(join(root, ...next), scope)) continue;
				try {
					const path = join(anchor, entry.name);
					const info = lstatSync(path);
					if (info.isDirectory()) {
						found.push({ name: entry.name, path: `${next.join("/")}/` });
						if (depthLeft === 0) continue;
						const child = openSync(path, DIRECTORY_FLAGS);
						try {
							await list(child, next, depthLeft - 1);
						} finally {
							closeSync(child);
						}
					} else if (info.isFile() && info.nlink === 1) {
						found.push({ name: entry.name, path: next.join("/") });
					}
				} catch {
					// Files can disappear or become inaccessible between listing and checking.
				}
			}
		} finally {
			entries.closeSync();
		}
	}

	try {
		fd = openSync("/", DIRECTORY_FLAGS);
		for (const piece of [...root.split("/").filter(Boolean), ...pieces]) {
			const next = openSync(join(fdPath(fd), piece), DIRECTORY_FLAGS);
			closeSync(fd);
			fd = next;
		}
		await list(fd, pieces, depth);
		if (signal.aborted) return [];
		return found.sort((left, right) => left.path.localeCompare(right.path));
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function fdPath(fd: number): string {
	return `/proc/self/fd/${fd}`;
}
