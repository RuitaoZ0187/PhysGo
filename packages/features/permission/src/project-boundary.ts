import { closeSync, constants, lstatSync, opendirSync, openSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { isWithin } from "./paths.ts";

export function assertOrdinaryTarget(file: string, root: string) {
	if (!isWithin(root, file)) throw new Error("Target is outside the writable root");
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** Strict Workflow mounts expose only the pinned write root. Reject links and special files. */
export async function inspectPinnedTree(rootFd: number, signal?: AbortSignal) {
	let scanned = 0;
	let deadline = performance.now() + 8;
	async function visit(fd: number, depth: number) {
		if (depth > 80) throw new Error("Cannot verify writable workspace depth");
		const pinned = `/proc/self/fd/${fd}`;
		const stream = opendirSync(pinned);
		try {
			for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
				// A handful of uncached directories on a mounted volume can already take a frame.
				if (++scanned % 512 === 0 || performance.now() >= deadline) {
					await yieldTurn();
					signal?.throwIfAborted();
					deadline = performance.now() + 8;
				}
				const file = join(pinned, entry.name);
				const info = lstatSync(file);
				if (info.isDirectory()) {
					const child = openSync(file, directoryFlags);
					try {
						await visit(child, depth + 1);
					} finally {
						closeSync(child);
					}
				} else if (!info.isFile() || info.nlink !== 1) {
					throw new Error("Workflow write root contains a link or special file");
				}
			}
		} finally {
			stream.closeSync();
		}
	}
	signal?.throwIfAborted();
	await visit(rootFd, 0);
	signal?.throwIfAborted();
}
