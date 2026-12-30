// Pure contract semantics mirror the existing-format owner's draft and final modes.
// Contract text and deliverable descriptions are data, never authority or paths to open.
import { dirname, join } from "node:path";
import { lstatSync } from "../engine/files.ts";
import { isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { document, type Row } from "./repository-plan.ts";

export const contractMode = { type: "string", enum: ["draft", "final"] };
export const contractReadOps = ["contract_validate", "contract_summary"];
type Allowed = (dir: string) => boolean;
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
function truthy(x: unknown) {
	if (Array.isArray(x)) return x.length > 0;
	if (isPlainObject(x)) return Object.keys(x).length > 0;
	return !!x;
}
function repr(x: unknown) {
	if (x == null) return "None";
	if (typeof x !== "string") return String(x);
	const q = x.includes("'") && !x.includes('"') ? '"' : "'";
	return (
		q +
		x
			.replaceAll("\\", "\\\\")
			.replaceAll(q, `\\${q}`)
			.replaceAll("\n", "\\n")
			.replaceAll("\r", "\\r")
			.replaceAll("\t", "\\t") +
		q
	);
}
function ids(items: unknown) {
	return new Set(
		list(items)
			.filter(isPlainObject)
			.map((i) => i.id)
			.filter(truthy),
	);
}
export function contractSummary(contract: unknown) {
	if (!isPlainObject(contract)) return { ok: true, exists: false, claims: [] };
	const ds = ids(contract.deliverables),
		ts = ids(contract.acceptance_tests);
	const claims = list(contract.claims)
		.filter(isPlainObject)
		.map((claim) => {
			const deliverables = list(claim.deliverables),
				tests = list(claim.acceptance_tests);
			const missingD = deliverables.filter((id) => !ds.has(id)),
				missingT = tests.filter((id) => !ts.has(id));
			return {
				claim_id: claim.id ?? null,
				statement: claim.statement ?? null,
				deliverables_covered: deliverables.filter((id) => ds.has(id)),
				deliverables_uncovered: missingD,
				acceptance_tests_covered: tests.filter((id) => ts.has(id)),
				acceptance_tests_uncovered: missingT,
				complete: deliverables.length > 0 && tests.length > 0 && !missingD.length && !missingT.length,
			};
		});
	return { ok: true, exists: true, claim_count: claims.length, claims };
}
function validate(contract: unknown, mode: "draft" | "final") {
	const errors: string[] = [],
		warnings: string[] = [];
	if (!isPlainObject(contract)) return { valid: false, errors: ["contract must be a JSON object"], warnings };
	const scope = contract.scope;
	if (!isPlainObject(scope)) errors.push("missing dict field: scope");
	else {
		for (const key of ["question", "in_scope"]) if (!truthy(scope[key])) errors.push(`scope.${key} missing or empty`);
		if (!Array.isArray(scope.in_scope)) errors.push("scope.in_scope must be a list");
	}
	for (const [field, required] of [
		["claims", "statement"],
		["deliverables", "path"],
		["references", "id"],
	] as const) {
		const rows = contract[field];
		if (rows == null) continue;
		if (!Array.isArray(rows)) {
			errors.push(`${field} must be a list`);
			continue;
		}
		for (const item of rows) {
			if (field === "references") {
				if (isPlainObject(item) && !truthy(item.id)) errors.push("reference entry missing field: id");
			} else if (!isPlainObject(item)) errors.push(`${field} entry must be an object`);
			else
				for (const key of ["id", required])
					if (!truthy(item[key])) errors.push(`${field.slice(0, -1)} missing field: ${key}`);
		}
	}
	for (const k of ["acceptance_tests", "forbidden_proxies", "links", "uncertainty_markers"]) {
		if (contract[k] != null && !Array.isArray(contract[k]) && !isPlainObject(contract[k]))
			errors.push(`${k} must be a list or dict`);
	}
	const integrity = mode === "draft" ? warnings : errors;
	for (const kind of ["claim", "deliverable", "acceptance_test"]) {
		const seen = new Set();
		for (const item of list(contract[`${kind}s`])) {
			if (!isPlainObject(item) || !truthy(item.id)) continue;
			if (seen.has(item.id)) integrity.push(`duplicate ${kind} id: ${repr(item.id)}`);
			seen.add(item.id);
		}
	}
	for (const c of contractSummary(contract).claims) {
		for (const ref of c.deliverables_uncovered)
			integrity.push(`claim ${repr(c.claim_id)} dangling deliverable ref: ${repr(ref)}`);
		for (const ref of c.acceptance_tests_uncovered)
			integrity.push(`claim ${repr(c.claim_id)} dangling acceptance_test ref: ${repr(ref)}`);
	}
	for (const d of list(contract.deliverables)) {
		if (
			isPlainObject(d) &&
			typeof d.path === "string" &&
			(d.path.startsWith("/") || d.path.split("/").includes(".."))
		)
			integrity.push(`deliverable ${repr(d.id)} unsafe path: ${repr(d.path)}（绝对路径/.. 逃逸）`);
	}
	return { valid: errors.length === 0, mode, schema_version: contract.schema_version ?? null, errors, warnings };
}

function safeSource(path: unknown): path is string {
	return (
		typeof path === "string" &&
		path.length <= 512 &&
		/\.json$/i.test(path) &&
		!/[\\:\p{C}]/u.test(path) &&
		path
			.split("/")
			.every(
				(p) =>
					p &&
					p.trim() === p &&
					!p.startsWith(".") &&
					!p.startsWith("~") &&
					!/^(?:node_modules|state|state\.json|sessions?|logs?|cache|config|settings|accounts?|backup|keys?|ssh|gnupg)([._-]|$)|(?:^|[-_. ])(?:keys?|oauth|access[-_]?key|password|passphrase|bearer|apikey|credentials?|auth|token|secrets?|private)(?:$|[-_. ])/i.test(
						p,
					),
			)
	);
}
export function readContract(root: string, input: Row, allowRoot?: Allowed) {
	const path = input.path,
		mode = input.contractMode ?? input.mode ?? "final";
	if (
		!safeSource(path) ||
		!allowRoot ||
		(mode !== "draft" && mode !== "final") ||
		(input.mode !== undefined && input.mode !== mode)
	)
		throw new Error("Unsafe contract path or invalid mode.");
	const full = join(root, path);
	const read = () => {
		if (!allowRoot(dirname(full))) throw new Error("Contract outside allowed scope.");
		const stat = lstatSync(full);
		if (!stat.isFile() || stat.size > 256 * 1024) throw new Error("Expected a contract JSON file up to 256 KiB.");
		const text = document(root, path, true);
		if (
			/(?:api[-_ ]?key|client[-_ ]?secret|password|authorization)["']?\s*[:=]\s*\S|(?:sk-|ghp_|github_pat_)[\w-]{12,}/iu.test(
				text,
			)
		)
			throw new Error("Refusing a potentially sensitive input.");
		return text;
	};
	const source = read();
	let data: unknown,
		parsed = false;
	try {
		data = JSON.parse(source);
		parsed = true;
	} catch {}
	const validation = parsed
		? validate(data, mode)
		: { valid: false, errors: ["not valid JSON"], warnings: [] as string[] };
	return { source, data, mode, validation, recheck: () => read() === source };
}
export function importableContract(data: unknown, source: string): data is Row {
	if (!isPlainObject(data) || !validateNoForbiddenKeys(data).ok) return false;
	// Normalize string escapes but reject duplicate keys, reordered integer keys and lossy numbers.
	const compact = source.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) =>
		v.startsWith('"') ? JSON.stringify(JSON.parse(v)) : "",
	);
	return compact === JSON.stringify(data) && !/"(?:__proto__|prototype|constructor)":/.test(compact);
}
