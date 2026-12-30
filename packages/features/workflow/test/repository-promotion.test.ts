import assert from "node:assert/strict";
import test from "node:test";
import { projectPromotion } from "../src/host/repository-promotion.ts";

const common = {
	phase: "01",
	plan: "01-01",
	phaseDir: "PhysGo/phases/01-demo",
	phaseName: "demo",
	planName: "ignored",
	summaryTitle: "01-01 Mesh",
	summaryMd: "结果\n\n- 证据\n",
	sectionHash: "ca39f5088c2fbd5b50f2809534845d099de33296e59f1bfe461e2a618462c17e",
	date: "2027-01-04",
	summary: null,
	phaseContext: null,
	entry: "Done",
	context: "# 项目工作上下文（CONTEXT）\n## 总览\n\n## Phase 01（进行中）\n### 01-01 名称\n- 旧证据\n\n## Phase 02\n",
};
const section = `## 01-01 Mesh\n结果\n\n- 证据\n> phy-plan-section-hash: ${common.sectionHash}\n`;
const initialSummary = `# Phase 01: demo — SUMMARY\n\n## 总览（phase 完成定稿时写）\n\n${section}`;
// Reference vectors emitted by PhysGo 1.1.0 summary_ops and context_ops on synthetic projects.
test("Promotes the only active plan as a phase and verifies both sides on replay", () => {
	const result = projectPromotion(common);
	assert.deepEqual(result, {
		summary: initialSummary,
		context:
			"# 项目工作上下文（CONTEXT）\n## 总览\n\n<!-- phy-promotion: 01-01:2bc61024164c -->\n## Phase 01（已提升 → 见 01-CONTEXT.md）\n## Phase 02\n",
		phaseContext:
			"# Phase 01: demo — Context\n\n<!-- phy-promotion: 01-01:2bc61024164c -->\n## 01-01 名称\n- 旧证据\n- 2027-01-04：Done\n",
		promotionId: "2bc61024164c",
		alreadyPromoted: false,
	});
	assert.throws(() => projectPromotion({ ...common, ...result }));
	assert.deepEqual(projectPromotion({ ...common, ...result, entry: "" }), {
		...result,
		promotionId: null,
		alreadyPromoted: true,
	});
	assert.throws(() => projectPromotion({ ...common, ...result, entry: "", phaseContext: null }));
	assert.throws(() =>
		projectPromotion({
			...common,
			...result,
			entry: "",
			phaseContext: result.phaseContext.replace("旧证据", "不同证据"),
		}),
	);
});
test("Inserts absent phase before error index and does not synthesize a plan name", () => {
	const result = projectPromotion({ ...common, context: "# CONTEXT\n## 总览\n\n## 错误尝试索引\n- None\n" });
	assert.deepEqual(result, {
		summary: initialSummary,
		context:
			"# CONTEXT\n## 总览\n\n## Phase 01\n<!-- phy-promotion: 01-01:abe742e015ba -->\n### 01-01（完成，2027-01-04 人工确认 → 已提升，见 01-CONTEXT.md）\n## 错误尝试索引\n- None\n",
		phaseContext:
			"# Phase 01: demo — Context\n\n<!-- phy-promotion: 01-01:abe742e015ba -->\n## 01-01\n- 2027-01-04：Done\n",
		promotionId: "abe742e015ba",
		alreadyPromoted: false,
	});
});
test("Updates exact title and section, preserves sibling; reconciles a verified phase-only write", () => {
	const input = {
		...common,
		entry: "",
		context: "# CONTEXT\n## 总览\n\n## Phase 01\n### 1-1 Mesh\n- week 1\n\n- week 2\n\n### 01-02 future\n- soon\n",
		summary: "# SUMMARY\n\n## 01-01 Original\nold\n\n## 01-02 next\nnext\n",
	};
	const result = projectPromotion(input);
	assert.deepEqual(result, {
		summary: `# SUMMARY\n\n${section}\n## 01-02 next\nnext\n`,
		context:
			"# CONTEXT\n## 总览\n\n## Phase 01\n<!-- phy-promotion: 01-01:1361d6623aa5 -->\n### 01-01 Mesh（完成，2027-01-04 人工确认 → 已提升，见 01-CONTEXT.md）\n### 01-02 future\n- soon\n",
		phaseContext:
			"# Phase 01: demo — Context\n\n<!-- phy-promotion: 01-01:1361d6623aa5 -->\n## 01-01 Mesh\n- week 1\n- week 2\n",
		promotionId: "1361d6623aa5",
		alreadyPromoted: false,
	});
	assert.deepEqual(projectPromotion({ ...input, phaseContext: result.phaseContext }), {
		...result,
		alreadyPromoted: true,
	});
	assert.deepEqual(projectPromotion({ ...input, ...result }), { ...result, promotionId: null, alreadyPromoted: true });
	assert.throws(() =>
		projectPromotion({ ...input, phaseContext: result.phaseContext.replace("1361d6623aa5", "ffffffffffff") }),
	);
});
test("Refuses ambiguous or phantom sections, hidden headings, and marker injection", () => {
	for (const patch of [
		{ summary: "## 1-1 old\n## 01-01 duplicate\n" },
		{ summary: "## 01-09 phantom\n", declaredPlans: ["01-01"] },
		{ summaryMd: "result\n## 01-03 injected" },
		{ summaryMd: "text\n> phy-plan-section-hash: fake" },
		{ entry: "ok\n### 01-05 phantom" },
		{ entry: "", context: "# CONTEXT\n## 总览\n" },
		{ context: `${common.context}\n### 01-01 another\n` },
		{ context: `${common.context}## Phase 1\n` },
		{ context: "## 总览\n## Phase 01\n~~~\n### 01-01 hidden\n~~~\n" },
		{ context: common.context.replace("旧证据", "<!-- phy-promotion: 01-01:123456789012 -->") },
		{ phaseContext: "## 01-01 orphan\n- old\n" },
		{ phaseDir: "PhysGo/phases/02-other" },
	])
		assert.throws(() => projectPromotion({ ...common, ...patch }), JSON.stringify(patch));
});

test("Promoting neighboring plans in reverse order preserves the existing marker and historical bytes", () => {
	const x = {
		...common,
		declaredPlans: ["01-01", "01-02"],
		context: "## 总览\n## Phase 01（进行中）\n### 01-01 first\n- first\n### 01-02 second\n- second\n",
		entry: "",
	};
	const second = { ...x, plan: "01-02", summaryTitle: "Second" };
	const later = projectPromotion(second);
	const both = projectPromotion({ ...x, ...later });
	assert.equal(both.context.split("<!-- phy-promotion:").length, 3);
	assert.ok(both.context.endsWith(later.context.slice(later.context.indexOf("<!-- phy-promotion:"))));
	assert.ok(both.phaseContext.startsWith(later.phaseContext));
	assert.equal(projectPromotion({ ...x, ...both }).alreadyPromoted, true);
	assert.equal(projectPromotion({ ...second, ...both }).alreadyPromoted, true);
});
test("Refuses altered compact pointers and hidden identifiers that could bypass the declared plan gate", () => {
	const done = projectPromotion(common);
	assert.throws(() =>
		projectPromotion({
			...common,
			...done,
			entry: "",
			context: done.context.replace("## Phase 02", "- new text\n## Phase 02"),
		}),
	);
	assert.throws(() =>
		projectPromotion({ ...common, entry: "", context: common.context.replace("### 01-01", "### 01-010") }),
	);
	assert.throws(() => projectPromotion({ ...common, context: common.context.replace("### 01-01", "### 01-01-02") }));
	assert.throws(() => projectPromotion({ ...common, summaryMd: "结果\n### 01-02 injected" }));
});
