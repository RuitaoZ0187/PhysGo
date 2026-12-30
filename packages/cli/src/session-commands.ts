import type { Feature } from "@physgo/contracts";
import type { RuntimeHost } from "./host.ts";
import { permissionStatus } from "./interactive/permission-status.ts";

const commandOrder =
	"permission context todos goal sidebar compaction subagent discuss wf-resume-work wf-save-work wf-plan wf-discuss wf-brain-storm wf-health wf-run-plan llama mcp".split(
		" ",
	);
export function bySessionOrder(a: { name: string }, b: { name: string }): number {
	return commandOrder.indexOf(a.name) - commandOrder.indexOf(b.name);
}

export function sessionCommands(
	getHost: () => RuntimeHost,
	options: {
		headless: boolean;

		workflow?: "local" | "read";
		work?: string;
	},
): Feature {
	return {
		id: "session-commands",
		register({ commands }) {
			commands.register({
				name: "llama",
				description: "Manage llama.cpp router models",
				handler(_args, ctx) {
					ctx.notify(
						options.headless
							? "/llama is available in interactive mode"
							: "Configure llama.cpp with /login llama.cpp",
						"warning",
					);
				},
			});
			if (!options.headless) return;
			commands.register({
				name: "permission",
				description: "Show workspace, secret protection and sandbox status",
				handler(args, ctx) {
					const host = getHost();
					const snapshot = host.permission.snapshot;
					const level =
						snapshot.workspaceError || snapshot.configError || snapshot.tmpDirError || !snapshot.sandbox.ok
							? "warning"
							: "info";
					for (const text of permissionStatus({
						snapshot,
						active: host.runtime.activeToolNames,
						generation: ctx.session.generation,
						sessionId: ctx.session.id,
						workflow: options.workflow,
						work: options.work,
						headless: true,
						details: args === "details",
					}))
						ctx.notify(text, level);
				},
			});
			commands.register({
				name: "sidebar",
				description: "Manage sidebar panels",
				handler(_args, ctx) {
					ctx.notify("/sidebar requires TUI mode", "error");
				},
			});
			commands.register({
				name: "context",
				description: "[usage|injections|config] - Inspect context usage, injections",
				handler(args, ctx) {
					const view = args.trim() || "usage";
					if (view === "config")
						return ctx.notify(
							"Use /context config in the interactive terminal to create or update this profile.",
							"warning",
						);
					if (view !== "usage" && view !== "injections")
						return ctx.notify("Usage: /context [usage|injections|config]", "error");
					ctx.notify(`/context ${view} needs a UI that can show custom views.`, "warning");
				},
			});
		},
	};
}
