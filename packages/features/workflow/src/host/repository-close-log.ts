// A second, owner-readable close WAL inside the save receipt. Only the exact
// four paths from phase_ops are recoverable by the 1.1.0 close recovery code.
import { join } from "node:path";
import { existsSync, readFileSync, unlinkSync } from "../engine/files.ts";
import { sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import type { ContentEdit } from "./repository-content.ts";
import type { ClosureJournal } from "./repository-finalize.ts";
import { document } from "./repository-plan.ts";

export type OwnedLog = { name: string; value?: string };
export function ownLogEntry(base: string, name: string, log?: OwnedLog) {
	if (!log) return false;
	if (name === log.name) return log.value !== undefined && readFileSync(join(base, name), "utf8") === log.value;
	const prefix = `.${log.name}.tmp-${process.pid}-`;
	return name.startsWith(prefix) && /^[0-9a-f]{12}$/.test(name.slice(prefix.length));
}
const digest = (text: string | null) => (text === null ? "missing" : sha256Hex(text));
export function createCloseLog(base: string, wal: ClosureJournal, edits: ContentEdit[], held: () => boolean) {
	const { phase, plan, stamp, dir, files } = wal;
	const log: OwnedLog = { name: `.physgo-close-wal-${stamp}.json` };
	const path = join(base, log.name);
	const names = [...files.keys()].sort();
	const table = <T>(map: (file: string, before: string | null) => T) =>
		Object.fromEntries(names.map((file) => [join(base, file), map(file, files.get(file) ?? null)]));
	const allowed = table((file, before) => [
		...new Set([digest(before), ...edits.filter((e) => e.file === file).map((e) => digest(e.after))]),
	]);
	const current = (file: string) => (existsSync(join(base, file)) ? document(base, file, true) : null);
	function verify() {
		if (!held() || !log.value || readFileSync(path, "utf8") !== log.value) throw new Error("Unverified close WAL");
	}
	function write(step: "preflight" | "summary" | "promotion" | "acceptance") {
		const creating = step === "preflight";
		if (!creating) verify();
		if (!held() || (creating && existsSync(path))) throw new Error("Unexpected close WAL");
		const observed = table((file, before) => {
			const actual = current(file);
			if ((creating && actual !== before) || !allowed[join(base, file)].includes(digest(actual)))
				throw new Error("Unrecognized close target");
			return digest(actual);
		});
		const next = `${JSON.stringify({
			schema_version: 1,
			tx_id: `close-${stamp}`,
			op: "close_plan",
			stamp,
			status: creating ? "prepared" : "applying",
			step,
			phase,
			phase_dir: join("PhysGo", dir),
			plan,
			files: table((_, before) => (before === null ? null : Buffer.from(before, "utf8").toString("base64"))),
			observed_hashes: observed,
			allowed_hashes: allowed,
		})}\n`;
		writeFileAtomic(path, next, { createOnly: creating });
		log.value = next;
		verify();
	}
	function remove() {
		verify();
		unlinkSync(path);
		log.value = undefined;
	}
	function restore() {
		verify();
		// Do not overwrite another writer's changes, even if the path still matches.
		const observed = names.map((file) => ({ file, value: current(file) }));
		if (!observed.every(({ file, value }) => allowed[join(base, file)].includes(digest(value))))
			throw new Error("Close rollback conflict");
		for (const { file, value } of observed) {
			const before = files.get(file) ?? null;
			if (before === value) continue;
			verify();
			if (current(file) !== value) throw new Error("Close rollback conflict");
			if (before === null) unlinkSync(join(base, file));
			else writeFileAtomic(join(base, file), before);
			if (current(file) !== before) throw new Error("Close rollback unverified");
		}
		remove();
	}
	return { log, write, restore, remove };
}
