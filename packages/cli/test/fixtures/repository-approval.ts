// Seed only synthetic project inputs. Both the preview IDs and approval records
// must come from the real owner. Never pass these fixtures to a remote executor.
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function fixtureRoot(cwd: string) {
	const root = join(cwd, "PhysGo");
	if (!lstatSync(root).isDirectory()) throw new Error("Expected a synthetic PhysGo project");
	return root;
}

export function serverApprovalFixture(cwd: string) {
	const root = fixtureRoot(cwd);
	const topology = join(root, "SERVERS.md");
	const ledger = join(root, "SERVER-ACTION.md");
	writeFileSync(
		topology,
		[
			"# Servers State",
			"",
			"## 服务器拓扑（静态参考，用户配置）",
			"| 代号 | ssh 别名 | host | 项目路径 | 调度 | MAX_JOBS |",
			"|---|---|---|---|---|---|",
			"| a | fixture-offline | 203.0.113.10 | /srv/offline | Slurm | 1 |",
			"",
		].join("\n"),
		{ flag: "wx", mode: 0o600 },
	);
	return {
		topology,
		ledger,
		plan: {
			op: "server_plan",
			serverPlanRequest: { op: "backup", server: "a", target: "/srv/offline/stage-01", files: ["conf/run.cfg"] },
		},
		approve(expectedPlanSha256: string) {
			return {
				op: "server_approve",
				expectedPlanSha256,
				approvalQuote: "I approve the offline backup plan for this fixture.",
			};
		},
		files(planId: string) {
			if (!/^sp-\d{8}-[0-9a-f]{12}$/.test(planId)) throw new Error("Invalid fixture plan ID");
			const path = join(root, "server-actions", planId);
			return { plan: join(path, "plan.json"), approval: join(path, "approval.json") };
		},
	};
}
