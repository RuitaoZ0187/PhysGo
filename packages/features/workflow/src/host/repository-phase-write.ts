// Phase numbering and metadata for the existing PhysGo format. Directory creation
// is deferred to the confirmed writer, after the pending receipt and lock checks.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { existsSync, lstatSync, mkdirSync, readdirSync, phaseUidPattern as uidPattern } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import {
	document,
	optionalDocument,
	phaseDirectories,
	type Row,
	record,
	repositoryPhaseTypes as types,
} from "./repository-plan.ts";
import { checkMirror, projectSources } from "./repository-record-write.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

const phaseType = { type: "string", enum: types };
const metaName = ".physgo-phase.json";
const numeric = /^\d{1,3}(?:\.\d{1,3}){0,4}$/;
type Phases = ReturnType<typeof phaseDirectories>;
export const phaseWriteOps = ["phase_add", "phase_insert", "phase_set_type"];
export const phaseWriteFields = {
	phaseType,
	after: { type: "string" },
	subtypes: {
		anyOf: [
			{ type: "array", items: phaseType, maxItems: 32 },
			{ type: "string", maxLength: 500 },
		],
	},
};

function number(raw: unknown) {
	expectSave(typeof raw === "string" && numeric.test(raw.trim()), "Invalid phase number.");
	return normalizePhaseNumber(raw)!;
}
function typeChange(input: Row) {
	const { phaseType: primary, subtypes: raw = [] } = input;
	expectSave(typeof primary === "string" && types.includes(primary), "Provide a phaseType.");
	const items = typeof raw === "string" ? raw.split(",") : raw;
	expectSave(Array.isArray(items) && items.length <= 32, "Invalid subtypes.");
	const seen = new Set<string>();
	for (const item of items) {
		expectSave(
			typeof item === "string" && types.includes(item.trim()) && item.trim() !== primary,
			"Invalid subtype.",
		);
		seen.add(item.trim());
	}
	return { primary_type: primary, subtypes: types.filter((t) => seen.has(t)) };
}
function mode(project: string | null) {
	const declarations = project?.match(/^[ \t]*-[ \t]*mode[ \t]*:.*$/gm) ?? [];
	expectSave(
		declarations.length <= 1 && declarations.every((line) => /:[ \t]*(free|standard)[ \t]*$/.test(line)),
		"Invalid or ambiguous project mode.",
	);
	return /:[ \t]*free[ \t]*$/.test(declarations[0] ?? "") ? "free" : "standard";
}
function linesOf(source: string) {
	expectSave(!/[\u0085\u2028\u2029]/u.test(source), "Ambiguous lines.");
	const lines = source.split(/\r\n?|\n/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}
function roadmap(raw: string) {
	const lines = linesOf(raw);
	const headings = new Map<string, number>();
	let prefix = "### ",
		pad = true,
		separator = ": ";
	for (const [index, line] of lines.entries()) {
		const h = /^(#{2,4})\s+Phase\s+(\d+(?:\.\d+)*)(.*)$/.exec(line.trim());
		if (!h) continue;
		const phase = number(h[2]);
		expectSave(!headings.has(phase), "Duplicate roadmap phase.");
		if (!headings.size) {
			prefix = `${h[1]} `;
			pad = h[2].length >= 2 && h[2].startsWith("0");
			if (/^[-—](?:\s|$)/.test(h[3])) separator = `${h[3][0]} `;
		}
		headings.set(phase, index);
	}
	function render(id: string, description: string, after?: string) {
		expectSave(!/^\s*(?:~~~|\x60\x60\x60)/m.test(raw), "Ambiguous roadmap code fence.");
		const display = pad ? id : id.replace(/^0(?=\d)/, "");
		const heading = `${prefix}Phase ${display}${separator}${description}${after ? " (INSERTED)" : ""}`;
		const entry = [heading, "", "**Goal:** ", "", "**Depends on:** ", "", "**Plans:**", "- ", ""];
		if (after) {
			const base = headings.get(after);
			expectSave(base !== undefined, "Parent phase missing in ROADMAP.md.");
			let at = base + 1;
			while (at < lines.length && !lines[at].trim().startsWith("#")) at++;
			lines.splice(at, 0, ...entry);
		} else lines.push("", ...entry);
		return `${lines.join("\n")}\n`;
	}
	return { headings, render };
}
function nextNumber(sources: Iterable<string>, after?: string) {
	const prefix = after ? `${after}.` : "";
	let last = 0;
	for (const id of sources) {
		if (!id.startsWith(prefix)) continue;
		const child = id.slice(prefix.length);
		if (/^\d+$/.test(child)) last = Math.max(last, Number(child));
	}
	return number(prefix + String(last + 1));
}
export function phaseDecimal(base: string, after: string, phases: Phases) {
	const ids = phases.map((p) => p.phaseId);
	if (mode(document(base, "PROJECT.md")) === "standard")
		ids.push(...roadmap(document(base, "ROADMAP.md")).headings.keys());
	const next = nextNumber(ids, after);
	return { phase: after, next, after_phase: after, next_decimal: next };
}
function decode(text: string) {
	const value: unknown = JSON.parse(text);
	const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : ""));
	expectSave(
		isPlainObject(value) && value.schema_version === 1 && JSON.stringify(value) === compact,
		"Ambiguous phase metadata.",
	);
	return value;
}
function collect(phases: Phases, read: (name: string) => string | null) {
	const ids = new Map<string, string>();
	const metadata = new Map<string, Row>();
	for (const { phaseId, dirName } of phases) {
		const path = join("phases", dirName, metaName);
		const text = read(path);
		if (text === null) continue;
		expectSave(Buffer.byteLength(text) <= 16384, "Oversized phase metadata.");
		const value = decode(text);
		metadata.set(phaseId, value);
		const uid = value.phase_id;
		if (uid == null) continue;
		expectSave(typeof uid === "string" && uidPattern.test(uid) && !ids.has(uid), "Invalid or duplicate phase id.");
		ids.set(uid, phaseId);
	}
	return { ids, metadata };
}
export function phaseResolution(base: string, raw: unknown, phases: Phases) {
	expectSave(typeof raw === "string", "Missing phase query.");
	const query = raw.trim();
	expectSave(
		!/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(raw) &&
			!/[\\/]/.test(raw) &&
			query !== "." &&
			query !== ".." &&
			!/^[A-Za-z]:/.test(query),
		"Invalid phase query.",
	);
	const fail = (message: string) => ({
		ok: false as const,
		error_code: "phase_resolve_failed" as const,
		error: message.slice(0, 500),
	});
	if (phases.length === 0) {
		return fail("no phases yet");
	}
	const { ids, metadata } = collect(phases, (file) => optionalDocument(base, file));
	let phase: (typeof phases)[number] | undefined;
	if (uidPattern.test(query)) {
		const phaseId = ids.get(query);
		if (phaseId === undefined) {
			const knownIds = [...ids.keys()].sort();
			const knownSuffix = knownIds.length ? ` (known ids: ${knownIds.join(", ")})` : "";
			return fail(`no phase with phase_id '${query}'${knownSuffix}`);
		}
		phase = phases.find((p) => p.phaseId === phaseId);
	} else {
		const dash = query.indexOf("-");
		const directory =
			dash > 0 && numeric.test(query.slice(0, dash)) ? number(query.slice(0, dash)) + query.slice(dash) : query;
		phase = phases.find((p) => p.dirName === directory);
		if (!phase && numeric.test(query)) {
			const id = number(query);
			if (id) {
				phase = phases.find((p) => p.phaseId === id);
				if (!phase) {
					const prefix = `${id}.`;
					const children = phases.filter((p) => {
						if (!p.phaseId.startsWith(prefix)) {
							return false;
						}
						const rest = p.phaseId.slice(prefix.length);
						return rest.length > 0 && !rest.includes(".");
					});
					if (children.length > 1) {
						const names = children
							.map((p) => p.dirName)
							.sort()
							.map((name) => `'${name}'`);
						return fail(`phase '${query}' is ambiguous: [${names.join(", ")}]`);
					}
					phase = children[0];
				}
			}
		}
		if (!phase) {
			const knownDirs = phases.map((p) => p.dirName);
			const knownSuffix = knownDirs.length ? ` (known: ${knownDirs.join(", ")})` : "";
			return fail(`phase '${query}' not found${knownSuffix}`);
		}
	}
	const uid = phase && metadata.get(phase.phaseId)?.phase_id;
	expectSave(phase && uid, "Missing phase or phase id.");
	return {
		ok: true as const,
		query,
		mode: mode(document(base, "PROJECT.md")),
		phase_number: phase.phaseId,
		phase_id: uid,
		directory: `PhysGo/phases/${phase.dirName}`,
	};
}
function updatePosition(md: string, total: number, id?: string, name?: string) {
	const values = new Map([["Total Phases", String(total)]]);
	if (id && name) {
		values.set("Current Phase", id);
		values.set("Current Phase Name", name);
	}
	let inside = false,
		found = false;
	const lines = linesOf(md).map((line) => {
		const heading = /^#{1,6}\s+(.+)$/.exec(line.trim());
		if (heading) {
			inside = heading[1] === "Current Position";
			if (inside) {
				expectSave(!found, "Duplicate Current Position.");
				found = true;
			}
		}
		if (inside)
			for (const [label, value] of values) {
				const prefix = `**${label}:**`;
				if (line.trim().startsWith(prefix)) {
					values.delete(label);
					return `${prefix} ${value}`;
				}
			}
		return line;
	});
	expectSave(!values.size, "Missing position mirror.");
	return `${lines.join("\n")}\n`;
}
function directoryId(path: string) {
	const stat = lstatSync(path);
	expectSave(stat.isDirectory(), "Phase directory changed.");
	return [stat.dev, stat.ino].join("/");
}
function active(value: Row) {
	expectSave(
		!value.archived && !value.archive && !value.archive_ref && !value.phase_archived && !value.archive_state,
		"Archived phase.",
	);
}

export function previewPhaseWrite(base: string, input: Row, timestamp: string, allowRoot: (path: string) => boolean) {
	const { op, ...fields } = input;
	expectSave(typeof op === "string" && phaseWriteOps.includes(op) && validateNoForbiddenKeys(input).ok);
	const changing = op === "phase_set_type";
	const allowed = changing ? ["phase"] : op === "phase_insert" ? ["description", "after"] : ["description"];
	expectSave(
		Object.keys(fields).every((k) => [...allowed, "phaseType", "subtypes"].includes(k)),
		"Unexpected phase field.",
	);
	const types = typeChange(input);
	const { state, json, md, before, remember, read, edit, edits } = projectSources(base);
	const phases = phaseDirectories(base);
	const root = join(base, "phases");
	const parent = directoryId(root);
	expectSave(allowRoot(root), "Unauthorized phase directory.");
	const { ids, metadata } = collect(phases, remember);
	const project = remember("PROJECT.md");
	expectSave(project !== null, "Missing PROJECT.md.");
	const projectMode = mode(project);
	const standard = projectMode === "standard";
	const road = standard && !changing ? remember("ROADMAP.md") : null;
	if (standard && !changing) expectSave(road !== null, "Missing ROADMAP.md.");
	const layout = roadmap(road ?? "");
	const after = op === "phase_insert" ? number(input.after) : undefined;
	const names = phases.map((p) => p.phaseId);
	if (after) expectSave(names.includes(after), "Missing parent phase directory.");
	const id = changing
		? number(input.phase)
		: nextNumber(after ? [...names, ...layout.headings.keys()] : standard ? layout.headings.keys() : names, after);
	const archived = state.archived_phases;
	expectSave(archived == null || isPlainObject(archived), "Invalid phase archive.");
	const archivedIds = Object.keys(record(archived)).map(normalizePhaseNumber);
	expectSave(!archivedIds.includes(id) && (!after || !archivedIds.includes(after)), "Archived phase.");
	const phase = phases.find((p) => p.phaseId === id);
	const description = typeof input.description === "string" ? input.description.trim() : "";
	if (!changing) {
		expectSave(!phase && phases.length < 500, "Phase already exists or project is full.");
		expectSave(
			description &&
				description.length <= 200 &&
				!description.startsWith("-") &&
				!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(description),
			"Invalid phase description.",
		);
	} else expectSave(phase, "Missing phase directory.");
	const slug =
		description
			.toLowerCase()
			.replace(/[^\p{L}\p{N}_]+/gu, "-")
			.replace(/^-|-$/g, "") || "phase";
	const dirName = phase?.dirName ?? `${id}-${slug}`;
	expectSave(Buffer.byteLength(dirName) <= 255, "Phase directory name too long.");
	const folder = join("phases", dirName);
	const path = join(base, folder);
	const target = join(folder, metaName);
	const prior = metadata.get(id) ?? {};
	let uid = prior.phase_id;
	for (let i = 0; !uid && i < 5; i++) {
		const candidate = `p-${randomBytes(4).toString("hex")}`;
		if (!ids.has(candidate)) uid = candidate;
	}
	expectSave(uid, "Phase id collision.");
	const meta = { schema_version: 1, ...types, phase_id: uid };
	const lines = [op, `PhysGo/${folder}`];
	let result: Row;
	let mirror = md;
	if (changing) {
		// A shared declaration can inform a preview, but can never be its write target.
		if (metadata.has(id)) lstatSync(join(base, target));
		active(prior);
		expectSave(
			Object.keys(prior).every((k) => Object.hasOwn(meta, k)),
			"Unrecognized metadata would be lost.",
		);
		const statusSource = remember(join(folder, ".physgo-status.json"));
		if (statusSource !== null) {
			const status = decode(statusSource);
			active(status);
			expectSave(isPlainObject(status.plans) && !Object.keys(status.plans).length, "Phase has execution records.");
			const acceptance = status.phase_acceptance;
			expectSave(
				acceptance == null || (isPlainObject(acceptance) && acceptance.accepted_by_user === false),
				"Phase acceptance must be inactive.",
			);
		}
		expectSave(!remember(join(folder, `${id}-CONTEXT.md`))?.trim(), "Phase has execution context.");
		const plans = [`${id}-PLAN.md`, "PLAN.md"].filter((file) => remember(join(folder, file)) !== null);
		expectSave(plans.length <= 1, "Ambiguous phase plan.");
		result = {
			phase_number: id,
			...types,
			requires_rebase: plans.length > 0,
			invalidated: { assessments_staled: 0, acceptances_staled: 0 },
		};
		lines.push(
			"Previous metadata",
			JSON.stringify(prior),
			plans.length ? "Rebase the existing PLAN before execution." : "No PLAN or execution records.",
		);
	} else {
		expectSave(!existsSync(path) && remember(target) === null, "Phase directory already exists.");
		result = {
			mode: projectMode,
			phase_number: id,
			...(after ? { after_phase: after } : { padded: id }),
			name: description,
			slug,
			directory: `PhysGo/${folder}`,
			roadmap_updated: standard,
		};
		lines.push("Create docs/ and work/", JSON.stringify(result));
	}
	const metadataText = `${JSON.stringify(meta, null, 2)}\n`;
	lines.push(metadataText);
	edit(target, metadataText);
	if (!changing) {
		if (standard) edit("ROADMAP.md", layout.render(id, description, after));
		const move = !!after || !standard;
		expectSave(isPlainObject(state.position));
		if (move) {
			lines.push(
				`Move focus from ${JSON.stringify(state.position.current_phase)} to ${id}. Current plan remains ${JSON.stringify(state.position.current_plan)}. Recheck plan before work.`,
			);
			state.position.current_phase = id;
		} else lines.push("Leave current phase and plan unchanged.");
		state._synced_at = timestamp;
		mirror = updatePosition(md, phases.length + 1, move ? id : undefined, description);
		checkMirror(state, mirror);
		edit("state.json", `${JSON.stringify(state, null, 2)}\n`);
		edit("STATE.md", mirror);
		lines.push(`Total phases: ${phases.length + 1}`);
	}
	lines.push(...edits.map((e) => `PhysGo/${e.file}`));
	expectSave(Buffer.byteLength(lines.join("\n")) < 60000, "Phase preview too large.");
	const stateHash = sha256Hex(edits.find((e) => e.file === "state.json")?.after ?? json);
	const original = phases.map((p) => p.dirName).sort();
	const updated = changing ? original : [...original, dirName].sort();
	let directory = changing ? directoryId(path) : undefined;
	const digest = inputDigest({
		op,
		fields,
		parent,
		directory,
		original,
		sources: [...before].map(([name, v]) => [name, v === null ? null : sha256Hex(v)]),
		edits: edits.map((e) => [e.file, sha256Hex(e.after)]),
	});
	const recheck = (n: number) => {
		if (!allowRoot(root) || directoryId(root) !== parent) return false;
		const live = phaseDirectories(base)
			.map((p) => p.dirName)
			.sort();
		if (JSON.stringify(live) !== JSON.stringify(directory ? updated : original)) return false;
		if (directory) {
			if (directoryId(path) !== directory || !allowRoot(path)) return false;
			if (!changing) {
				const files = readdirSync(path).sort();
				if (files.join("/") !== (n ? `${metaName}/docs/work` : "docs/work")) return false;
				for (const sub of ["docs", "work"]) if (readdirSync(join(path, sub)).length) return false;
			}
		} else if (existsSync(path)) return false;
		const written = edits.slice(0, n);
		for (const [file, value] of before)
			if (read(file) !== (written.find((e) => e.file === file)?.after ?? value)) return false;
		return true;
	};
	const createPhase = changing
		? undefined
		: (held: () => boolean) => {
				if (!held() || !recheck(0)) throw new Error("Stale phase approval");
				mkdirSync(path, { mode: 0o700 });
				directory = directoryId(path);
				for (const sub of ["docs", "work"]) {
					if (!held() || !allowRoot(path) || directoryId(path) !== directory) throw new Error("Phase changed");
					mkdirSync(join(path, sub), { mode: 0o700 });
				}
				if (!held() || !recheck(0)) throw new Error("Phase creation readback failed");
			};
	return { digest, stateHash, lines, edits, result, recheck, createPhase, title: `Review ${op}` };
}
