// Existing-format records. Only produce a bounded change set for the shared writer.
import { dirname, join } from "node:path";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import type { ContentEdit } from "./repository-content.ts";
import { expectSave } from "./repository-content-plan.ts";
import { contractMode, importableContract, readContract } from "./repository-contract.ts";
import { projectStandaloneResult } from "./repository-findings.ts";
import { validateRepositoryMirror } from "./repository-mirror.ts";
import { optionalDocument, phaseDirectories, type Row, record } from "./repository-plan.ts";
import { standardConventions } from "./repository-records.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

export const recordWriteOps = ["result_add", "result_persist", "convention_set", "contract_set"];
const term = { type: "string", maxLength: 600 };
export const recordWriteFields = {
	contractMode,
	mode: contractMode,
	id: { type: "string", maxLength: 64 },
	description: { type: "string", maxLength: 2000 },
	equation: term,
	units: term,
	validity: term,
	verified: { type: "boolean" },
	key: { type: "string", maxLength: 80 },
	value: { type: "string", maxLength: 500 },
};
function text(value: unknown, max: number) {
	expectSave(
		typeof value === "string" &&
			!!value.trim() &&
			value.trim().length <= max &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
		"Invalid record field.",
	);
	return value.trim();
}
function checkKey(key: string) {
	expectSave(
		/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(key) &&
			!Object.hasOwn(Object.prototype, key) &&
			key !== "prototype" &&
			key !== "custom_conventions",
		"Invalid convention key.",
	);
}
function updateLock(markdown: string | null, lock: Row, key: string, value: string) {
	const original = markdown ?? "# Conventions\n\n## Convention Lock\n\n";
	expectSave(
		!/^\s*(?:~~~|\x60\x60\x60)/m.test(original) && !/[\u0085\u2028\u2029]/u.test(original),
		"Ambiguous conventions document.",
	);
	const lines = original.split(/\r\n?|\n/);
	if (lines.at(-1) === "") lines.pop();
	let start = -1,
		end = lines.length,
		level = 0;
	for (const [i, line] of lines.entries()) {
		const h = /^(#{1,6})\s+(.+)$/.exec(line.trim());
		if (!h) continue;
		if (h[2].trim() === "Convention Lock") {
			expectSave(start === -1, "Duplicate Convention Lock section.");
			start = i;
			level = h[1].length;
		} else if (start !== -1 && h[1].length <= level && end === lines.length) end = i;
	}
	if (start === -1) {
		if (lines.at(-1)?.trim()) lines.push("");
		start = lines.length;
		lines.push("## Convention Lock");
		end = lines.length;
	}
	const known = new Set([...standardConventions, ...Object.keys(lock), key]);
	const seen = new Set<string>();
	const body = lines.slice(start + 1, end).filter((line) => {
		const item = line.trim();
		if (["No conventions locked yet.", "None yet.", "None", "-"].includes(item)) return false;
		const pair = /^- ([A-Za-z0-9_.-]+): (.*)$/.exec(item);
		if (!pair || !known.has(pair[1]) || pair[1] === "custom_conventions") return true;
		expectSave(
			!seen.has(pair[1]) && Object.hasOwn(lock, pair[1]) && lock[pair[1]] === pair[2],
			"Divergent convention mirror.",
		);
		seen.add(pair[1]);
		return false;
	});
	const entries = Object.entries({ ...lock, [key]: value });
	const rows: string[] = [];
	for (const [name, item] of entries) {
		if (item == null || name === "custom_conventions") continue;
		checkKey(name);
		expectSave(text(item, 500) === item, "Noncanonical convention value.");
		rows.push(`- ${name}: ${item}`);
	}
	let at = body.length;
	while (at > 0 && !body[at - 1].trim()) at--;
	body.splice(at, 0, ...rows);
	return `${[...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join("\n")}\n`;
}
export function checkMirror(state: Row, markdown: string) {
	const result = validateRepositoryMirror(state, markdown);
	expectSave(
		!state.mirror_sync_pending && result.valid === true && result.diverged === false,
		"State and mirror must be valid and aligned.",
		"STATE_INVALID",
	);
}

export function projectSources(base: string) {
	const before = new Map<string, string | null>();
	const read = (file: string) => optionalDocument(base, file);
	const remember = (file: string) => {
		const value = read(file);
		before.set(file, value);
		return value;
	};
	const json = remember("state.json"),
		md = remember("STATE.md");
	expectSave(json && md, "Missing state or mirror.");
	const state: unknown = JSON.parse(json);
	const compact = json.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : ""));
	expectSave(isPlainObject(state) && JSON.stringify(state) === compact, "Ambiguous or lossy state document.");
	checkMirror(state, md);
	const edits: ContentEdit[] = [];
	function edit(file: string, after: string) {
		const prior = before.get(file);
		expectSave(prior !== undefined && Buffer.byteLength(after) <= 4 * 1024 * 1024, "Invalid record target.");
		if (prior !== after) edits.push({ file, before: prior, after });
	}
	return { before, read, remember, json, md, state, edits, edit };
}

export function previewRecordWrite(base: string, input: Row, timestamp: string, allowRoot: (dir: string) => boolean) {
	const { op, ...fields } = input;
	expectSave(
		typeof op === "string" && recordWriteOps.includes(op) && validateNoForbiddenKeys(input).ok,
		"Invalid record operation.",
	);
	const { before, read, remember, json, md, state, edits, edit } = projectSources(base);
	let result: Row;
	const lines = [op];
	let mirror = md;
	let folder: { phaseId: string; dirName: string } | undefined;
	let checkSource: (() => boolean) | undefined;
	let sourceHash: string | undefined;
	if (op === "contract_set") {
		expectSave(
			Object.keys(fields).every((k) => ["path", "mode", "contractMode"].includes(k)),
			"Unexpected contract field.",
		);
		const { data, validation, source, mode, recheck } = readContract(dirname(base), input, allowRoot);
		expectSave(
			validation.valid && importableContract(data, source),
			"Check contract_validate and supply unambiguous project data.",
			"contract_invalid",
		);
		sourceHash = sha256Hex(source);
		checkSource = recheck;
		lines.push(
			String(fields.path),
			sourceHash,
			"Replace entire project_contract (previous value)",
			JSON.stringify(state.project_contract, null, 2),
			`Proposed ${mode} contract`,
			JSON.stringify(data, null, 2),
			...validation.warnings,
		);
		if (JSON.stringify(state.project_contract) !== JSON.stringify(data)) {
			state.project_contract = data;
			state._synced_at = timestamp;
			edit("state.json", `${JSON.stringify(state, null, 2)}\n`);
		}
		result = {
			ok: true,
			set: true,
			schema_version: data.schema_version ?? null,
			validation: { valid: true, mode, warnings: validation.warnings },
		};
	} else if (op === "convention_set") {
		expectSave(Object.keys(fields).length === 2 && isPlainObject(state.convention_lock));
		const lock = state.convention_lock;
		const key = text(fields.key, 80),
			value = text(fields.value, 500);
		checkKey(key);
		const original = remember("CONVENTIONS.md");
		const after = updateLock(original, lock, key, value);
		lines.push(
			"Previous value",
			JSON.stringify(lock[key] ?? null),
			"Proposed convention",
			JSON.stringify({ key, value }),
		);
		if (lock[key] !== value || after !== original) {
			lock[key] = value;
			state._synced_at = timestamp;
			edit("state.json", `${JSON.stringify(state, null, 2)}\n`);
			edit("CONVENTIONS.md", after);
		}
		result = { ok: true, key, value };
	} else {
		const id = text(fields.id, 64);
		expectSave(
			/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && Array.isArray(state.intermediate_results),
			"Invalid result id.",
		);
		let row: Row;
		if (op === "result_add") {
			mirror = projectStandaloneResult(state, md, fields, timestamp);
			const records = state.intermediate_results;
			expectSave(Array.isArray(records));
			row = record(records.at(-1));
			result = { ok: true, written: true, added: row, result_count: records.length, mirror_sync_pending: false };
		} else {
			expectSave(Object.keys(fields).length === 1);
			const matches = state.intermediate_results.filter((r) => record(r).id === id);
			expectSave(matches.length === 1 && isPlainObject(matches[0]), "Result missing or ambiguous.");
			row = matches[0];
			expectSave(
				!row.archived &&
					!row.archive_ref &&
					row.status !== "archived" &&
					(row.verified === undefined || typeof row.verified === "boolean"),
				"Archived or invalid result.",
			);
			if (row.verified !== true) {
				row.verified = true;
				state._synced_at = timestamp;
			}
			result = { ok: true, persisted: row, verified: true };
		}
		if (row.phase != null) {
			const phase = normalizePhaseNumber(row.phase);
			expectSave(
				phase && !Object.keys(record(state.archived_phases)).some((p) => normalizePhaseNumber(p) === phase),
				"Archived or invalid phase.",
			);
			folder = phaseDirectories(base).find((f) => f.phaseId === phase);
			expectSave(folder, "Missing result phase.");
			for (const name of [".physgo-phase.json", ".physgo-status.json"]) {
				const source = remember(join("phases", folder.dirName, name));
				expectSave(source, "Missing phase metadata.");
				const meta: unknown = JSON.parse(source);
				expectSave(
					isPlainObject(meta) &&
						meta.schema_version === 1 &&
						!meta.archived &&
						!meta.archive &&
						!meta.archive_ref &&
						!meta.phase_archived &&
						!meta.archive_state &&
						record(meta.phase_acceptance).accepted_by_user !== true,
					"Archived or accepted phase.",
				);
			}
		}
		lines.push(
			JSON.stringify(row, null, 2),
			row.verified ? "Mark this result verified only after checking its evidence." : "Unverified result.",
		);
		edit("state.json", `${JSON.stringify(state, null, 2)}\n`);
		edit("STATE.md", mirror);
	}
	checkMirror(state, mirror);
	lines.push(...edits.map((e) => `PhysGo/${e.file}`), "No phase acceptance or dirty change.");
	expectSave(Buffer.byteLength(lines.join("\n")) < 60000, "Record preview too large.");
	const stateHash = sha256Hex(edits.find((e) => e.file === "state.json")?.after ?? json);
	const digest = inputDigest({
		op,
		fields,
		sourceHash,
		sources: [...before].map(([name, v]) => [name, v === null ? null : sha256Hex(v)]),
		edits: edits.map((e) => [e.file, sha256Hex(e.after)]),
	});
	const recheck = (n: number) => {
		if (checkSource && !checkSource()) return false;
		if (folder && phaseDirectories(base).find((f) => f.phaseId === folder?.phaseId)?.dirName !== folder.dirName)
			return false;
		const written = edits.slice(0, n);
		for (const [file, value] of before)
			if (read(file) !== (written.find((e) => e.file === file)?.after ?? value)) return false;
		return true;
	};
	return { digest, stateHash, lines, edits, result, recheck, title: `Review ${op}` };
}
