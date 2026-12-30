// Seed a separate phase next to the synthetic active phase. The controller
// generates all package names, hashes, receipts and recycle-bin destinations.
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function seed(file: string, content: string | object) {
	writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, {
		flag: "wx",
		mode: 0o600,
	});
}
function phaseFixture(cwd: string, name: string) {
	const root = join(cwd, "PhysGo");
	const phases = join(root, "phases");
	if (!lstatSync(root).isDirectory() || !lstatSync(phases).isDirectory())
		throw new Error("Expected a synthetic PhysGo project");
	const phase = "02";
	const dir = join(phases, `${phase}-${name}`);
	mkdirSync(dir, { mode: 0o700 });
	for (const sub of ["docs", "work"]) mkdirSync(join(dir, sub), { mode: 0o700 });
	const roadmap = join(root, "ROADMAP.md");
	seed(roadmap, `# Roadmap\n\n### Phase 01: Demo\n\n**Goal:** mesh\n\n### Phase 02: ${name}\n\n**Goal:** check\n`);
	const meta = join(dir, ".physgo-phase.json");
	seed(meta, { schema_version: 1, primary_type: "general", subtypes: [], phase_id: "p-abcde012" });
	const planFile = join(dir, "02-PLAN.md");
	seed(
		planFile,
		"# Phase 02\n> primary_type: general\n\n## Plans\n\n### 02-01 Mesh check\n大目标：measure convergence\n小目标：residual\n工作路径：work/\n方法：refinement\n完成标准：compare\n",
	);
	return { dir, phase, meta, roadmap, planFile };
}
export function archiveFixture(cwd: string) {
	const f = phaseFixture(cwd, "archive");
	const status = join(f.dir, ".physgo-status.json");
	const accepted_at = "2026-12-20T10:00:00+08:00";
	const acceptance = { accepted_by_user: true, accepted_at, stale: false };
	seed(status, {
		schema_version: 1,
		plans: { "02-01": { acceptance } },
		phase_acceptance: acceptance,
		session: { dirty: false, revision: 2, last_saved_revision: 2 },
	});
	seed(join(f.dir, "02-CONTEXT.md"), "# Phase 02 context\n");
	seed(join(f.dir, "02-SUMMARY.md"), "# Phase 02 summary\n\nStable residual.\n");
	return {
		...f,
		status,
		plan: { op: "archive_plan", phase: f.phase },
		apply(expectedPlanSha256: string) {
			return {
				op: "archive_apply",
				phase: f.phase,
				expectedPlanSha256,
				approvalQuote: "I approve archiving the reviewed phase 02 package.",
			};
		},
	};
}
export function recycleFixture(cwd: string) {
	const f = phaseFixture(cwd, "recycle");
	const note = join(f.dir, "work", "note.txt");
	seed(note, "Synthetic unfinished calculation\n");
	return { ...f, note, remove: { op: "phase_remove", phase: f.phase } };
}
