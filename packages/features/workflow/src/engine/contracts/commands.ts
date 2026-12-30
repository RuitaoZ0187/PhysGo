// Full-capability v2 command surface: seven explicit /wf-* commands.
// The seven names include the P0 six plus /wf-run-plan (restored in Full v2).

export const WORKFLOW_COMMAND_NAMES = [
	"wf-health",
	"wf-resume-work",
	"wf-brain-storm",
	"wf-discuss",
	"wf-plan",
	"wf-save-work",
	"wf-run-plan",
] as const;

export type WorkflowCommandName = (typeof WORKFLOW_COMMAND_NAMES)[number];

export interface WorkflowCommandDescriptor {
	readonly name: WorkflowCommandName;
	readonly slash: `/wf-${string}`;
	readonly summary: string;
}

export const WORKFLOW_COMMANDS: readonly WorkflowCommandDescriptor[] = [
	{
		name: "wf-health",
		slash: "/wf-health",
		summary: "Read-only deterministic + research-semantic health check; never repairs automatically.",
	},
	{
		name: "wf-resume-work",
		slash: "/wf-resume-work",
		summary: "Restore research context, suggest next steps and continue the task you choose.",
	},
	{
		name: "wf-brain-storm",
		slash: "/wf-brain-storm",
		summary: "Explore research questions, sources and counterexamples without creating project records.",
	},
	{
		name: "wf-discuss",
		slash: "/wf-discuss",
		summary:
			"Record a phase discussion and its sources (NN-MM-DISCUSS.md, independent numbering) with preview and confirmation.",
	},
	{
		name: "wf-plan",
		slash: "/wf-plan",
		summary: "Phase-level PLAN kickoff; draft/approval uses unified <phaseId>-<MM>-PLAN.md identity.",
	},
	{
		name: "wf-save-work",
		slash: "/wf-save-work",
		summary:
			"Save work and review pending acceptance. --select opens State, --selected saves checked ranges, --no-change confirms review only.",
	},
	{
		name: "wf-run-plan",
		slash: "/wf-run-plan",
		summary:
			"Approved-plan execution kickoff: gate/init/status, managed brief/budget/dispatch honesty, RUN-REPORT and awaiting_acceptance stop boundary (never acceptance).",
	},
] as const;
