// Immutable local screenshots for draft recovery and the bounded worker protocol.
// Session history receives real image blocks. These files are never project evidence.
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptImage } from "@physgo/contracts";
import { atomicWriteState } from "./session-state-file.ts";

function pathFor(agentDir: string, key: string): string {
	if (!/^[a-f0-9]{64}\.(png|jpeg|gif|webp)$/.test(key)) throw Error("Invalid image snapshot.");
	return join(agentDir, "physgo", "images", key);
}

function keyFor(image: PromptImage) {
	const digest = createHash("sha256").update(image.data).digest("hex");
	return `${digest}.${image.mimeType.slice("image/".length)}`;
}

export function storeImage(agentDir: string, image: PromptImage): string {
	const key = keyFor(image);
	const path = pathFor(agentDir, key);
	atomicWriteState("ui", path, image.data, false);
	return key;
}

function readLocal(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function readStoredImage(agentDir: string, key: string): PromptImage {
	try {
		const data = readLocal(pathFor(agentDir, key));
		const image: PromptImage = { type: "image", data, mimeType: `image/${key.slice(65)}` };
		if (keyFor(image) === key) return image;
	} catch {
		// Missing and altered snapshots both require a fresh paste, never a replacement at the same path.
	}
	throw Error("图片快照已更改或缺失，请删除标记并重新粘贴。");
}

type Snapshot = Pick<PromptImage, "mimeType" | "data">;
function sourcePath(agentDir: string, sessionId: string, entryId: string, index: number, image: Snapshot) {
	const hash = createHash("sha256")
		.update(`${sessionId}:${entryId}:${index}:${image.mimeType}:`)
		.update(image.data)
		.digest("hex");
	return join(agentDir, "physgo", "images", `${hash}.source`);
}

/** Only resizes need an original pointer. Never include private snapshot keys in model input. */
export function rememberOriginals(
	agentDir: string,
	sessionId: string,
	entryId: string,
	sent: Snapshot[],
	originals: PromptImage[],
) {
	if (sent.length !== originals.length) return;
	sent.forEach((image, index) => {
		const original = originals[index]!;
		if (image.data === original.data && image.mimeType === original.mimeType) return;
		atomicWriteState("ui", sourcePath(agentDir, sessionId, entryId, index, image), keyFor(original), false);
	});
}

export function originalImage(
	agentDir: string,
	sessionId: string,
	entryId: string,
	index: number,
	image: Snapshot,
): Snapshot {
	try {
		const key = readLocal(sourcePath(agentDir, sessionId, entryId, index, image));
		return readStoredImage(agentDir, key);
	} catch {
		return image;
	}
}
