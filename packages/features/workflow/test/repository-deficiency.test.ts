import assert from "node:assert/strict";
import test from "node:test";
import {
	normalizeDeficiencies,
	normalizeDeficiencyAdd,
	projectDeficiencies,
} from "../src/host/repository-deficiency.ts";

import { parseLedger } from "../src/host/repository-records.ts";

const day = "2027-01-04";
const common = { symptom: "  页面   停顿 ", expected: "响应", actual: "无响应", evidence: "obs: click" };
const add = { op: "deficiency_add", ...common };
const path = "PhysGo/DEFICIENCIES.md";
const defaults = {
	schema_version: 1,
	ok: true,
	path,
	id: "D-001",
	status: "candidate",
	duplicate: false,
	fingerprint: "3677ca90c9ce",
};
// Exact output of PhysGo 1.1.0 deficiency_ops.add on a synthetic project using
// the save-content and standalone gateway defaults, with a fixed local date.
const first =
	"# DEFICIENCIES\n\n> PhysGo 项目缺陷与能力缺口账本（append-only；不是状态来源，resume 不读）。\n> 状态：candidate → open → fixed / wontfix / accepted；归因默认 unknown，由 reviewer/人工复核。\n\n## 2027-01-04 · project · D-001\n- 状态: candidate\n- 来源: save-work\n- 症状: 页面 停顿\n- 期望: 响应\n- 实际: 无响应\n- 影响: 未标注\n- 证据: obs: click\n- 归因: unknown\n- 复现: 未复现\n- 处置: 待归因\n- 指纹: 3677ca90c9ce\n";
const second =
	"## 2027-01-04 · 01.1-03 · D-002\n- 状态: open\n- 来源: user\n- 症状: 页面 停顿\n- 期望: 响应\n- 实际: 无响应\n- 影响: 多 行\n- 证据: obs: click\n- 归因: unknown\n- 升级面: tool\n- 症状码: TOOL\n- 复现: 试试\n- 处置: 待归因\n- 指纹: 1b48cc93ad69\n";

test("Save-content and standalone additions project exact 1.1.0 bytes and append-only duplicate receipts", () => {
	const items = normalizeDeficiencies([common, { ...common, evidence: "changed", status: "open" }]);
	assert.deepEqual(items[0], { ...common, symptom: "页面   停顿" });
	const saved = projectDeficiencies(null, items, day);
	assert.deepEqual(saved, { after: first, results: [defaults, { ...defaults, duplicate: true }] });
	const one = normalizeDeficiencyAdd({
		...add,
		phase: "1.01",
		plan: " 1.1 - 3 ",
		code: "TOOL",
		impact: " 多  行 ",
		repro: "试试",
		surface: "tool",
		status: "open",
	});
	assert.equal(one.source, "user");
	assert.equal(one.phase, "01.1");
	assert.equal(one.plan, "01.1-03");
	const result = projectDeficiencies(saved.after, [one], day);
	assert.deepEqual(result, {
		after: `${first}\n${second}`,
		results: [{ ...defaults, id: "D-002", status: "open", fingerprint: "1b48cc93ad69" }],
	});
	const duplicate = projectDeficiencies(result.after, [one], day);
	assert.equal(duplicate.after, result.after);
	assert.deepEqual(duplicate.results, [{ ...result.results[0], duplicate: true }]);
	const entries = parseLedger(result.after, "demo");
	assert.deepEqual(
		entries.map((x) => [x.id, x.source, x.fingerprint, x.path, x.project]),
		[
			["D-001", "save-work", "3677ca90c9ce", path, "demo"],
			["D-002", "user", "1b48cc93ad69", path, "demo"],
		],
	);
});
test("Legacy continuation lines dedupe without rewriting and the largest prior ID wins", () => {
	const before =
		"# old\n## 2027-01-04 | 01 | D-099\n- symptom: 页面\n  停顿\n- 期望: 响应\n- 实际: 无响应\n- 状态: fixed\n";
	const items = normalizeDeficiencies([
		{ ...common, phase: "01" },
		{ ...common, phase: "2" },
	]);
	assert.deepEqual(projectDeficiencies(before, items, day), {
		after:
			before +
			"\n## 2027-01-04 · 02 · D-100\n- 状态: candidate\n- 来源: save-work\n- 症状: 页面 停顿\n- 期望: 响应\n- 实际: 无响应\n- 影响: 未标注\n- 证据: obs: click\n- 归因: unknown\n- 复现: 未复现\n- 处置: 待归因\n- 指纹: f20c74701034\n",
		results: [
			{ ...defaults, id: "D-099", status: "fixed", duplicate: true, fingerprint: "4e4d47c484b4" },
			{ ...defaults, id: "D-100", fingerprint: "f20c74701034" },
		],
	});
	const crlf = before.replaceAll("\n", "\r\n");
	assert.equal(projectDeficiencies(crlf, items.slice(0, 1), day).after, crlf);
	const scoped = normalizeDeficiencyAdd({ ...add, source: "code-review", surface: "roles", code: "ROUTE" });
	const result = projectDeficiencies(first, [scoped], "2027-01-05");
	assert.equal(result.results[0].duplicate, false);
	assert.match(result.after, /- 来源: code-review/);
});
test("Closed validation refuses forged provenance, scope confusion and ambiguous ledger writes", () => {
	assert.deepEqual(normalizeDeficiencies([]), []);
	assert.throws(() => normalizeDeficiencies(Array(11).fill(common)));
	assert.throws(() => normalizeDeficiencies([{ ...common, source: "user" }]));
	assert.throws(() => normalizeDeficiencyAdd({ ...add, source: "admin" }));
	assert.throws(() => normalizeDeficiencyAdd({ ...add, op: "save_content" }));
	for (const patch of [
		{ status: "fixed" },
		{ evidence: "" },
		{ actual: 0 },
		{ symptom: "x\n## 01" },
		{ impact: "x".repeat(2001) },
		{ code: "OTHER" },
		{ id: "D-999" },
		{ force: true },
		{ phase: "../01" },
		{ phase: "01", plan: "02-01" },
		{ plan: "01-01" },
		{ attribution: "framework" },
		{ surface: "unknown" },
		{ path: "../../x" },
		{ date: day },
		{ evidence: "\u001b[31m" },
	]) {
		assert.throws(() => normalizeDeficiencyAdd({ ...add, ...patch }), JSON.stringify(patch));
		assert.throws(() => normalizeDeficiencies([{ ...common, ...patch }]), JSON.stringify(patch));
	}
	assert.throws(() => projectDeficiencies(first, [{ ...common, status: "fixed" }], day));
	assert.throws(() => projectDeficiencies(first, [common], "2027-02-29"));
	assert.throws(() => projectDeficiencies(first + first, [common], day));
	assert.throws(() => projectDeficiencies(`${first}## 2027-01-04 · 01 · D-bad\n`, [common], day));
	assert.throws(() => projectDeficiencies("x".repeat(4 * 1024 * 1024), [common], day));
});
