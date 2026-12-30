import { reserveSaveWorkResult } from "@physgo/subagents";
import type { RuntimeHost } from "./host.ts";

type Panel = NonNullable<RuntimeHost["agentsPanel"]>;
type Job = { session: string; prompt: string };
type Result = { session: string; alias?: string; report?: string; error?: string; cancelled?: boolean };

// Listen for changes in capacity and terminal states. Streaming text and tool
// progress cannot change either, and should not trigger a scan on every token.
function until(panel: Panel, signal: AbortSignal, ready: () => boolean) {
	return new Promise<void>((resolve) => {
		const off = panel.subscribe((activity) => {
			if (!activity) check();
		});
		function done() {
			off();
			signal.removeEventListener("abort", done);
			resolve();
		}
		function check() {
			if (signal.aborted || ready()) done();
		}
		signal.addEventListener("abort", done, { once: true });
		check();
	});
}

async function collect(runtime: RuntimeHost["runtime"], panel: Panel, job: Job, signal: AbortSignal): Promise<Result> {
	const item: Result = { session: job.session };
	const { label, delivery, release } = reserveSaveWorkResult(panel);
	try {
		while (!signal.aborted) {
			await until(panel, signal, () => {
				const { running, limit } = panel.overview();
				return running < limit;
			});
			if (signal.aborted) break;
			const response = await runtime.executeTool(
				"subagent",
				{
					role: "worker",
					task: job.prompt,
					task_mode: "evidence",
					context_mode: "clean",
					label,
				},
				{ signal },
			);
			const details = response.details as { alias?: string; error?: { code?: string } } | undefined;
			if (response.isError) {
				if (details?.error?.code === "SUBAGENT_LIMIT") continue;
				throw Error(response.content.map((part) => part.text).join("\n") || "Worker dispatch failed");
			}
			const alias = details?.alias ?? JSON.parse(response.content[0]?.text ?? "{}").alias;
			if (typeof alias !== "string" || !alias) throw Error("Missing worker alias");
			item.alias = alias;
			const state = () => panel.overview().agents.find((agent) => agent.alias === alias && agent.label === label);
			await until(panel, signal, () => state()?.status !== "running");
			if (signal.aborted) {
				if (state()?.status === "running") await panel.stop(alias);
				break;
			}
			const final = state();
			if (final?.stopped || final?.interrupted) return { ...item, cancelled: true, error: "Cancelled" };
			if (!delivery.report && !delivery.error) throw Error("Worker stopped without a report");
			return { ...item, ...delivery };
		}
		return { ...item, error: "Cancelled" };
	} catch (error) {
		return { ...item, error: error instanceof Error ? error.message : "Worker unavailable" };
	} finally {
		release();
	}
}

export async function organizeHistory(
	runtime: RuntimeHost["runtime"],
	panel: Panel,
	jobs: readonly Job[],
	signal: AbortSignal,
): Promise<Result[]> {
	if (!runtime.activeToolNames.includes("subagent"))
		return jobs.map(({ session }) => ({ session, error: "Subagent tool disabled" }));
	const results: Result[] = [];
	let next = 0;
	async function consume() {
		while (next < jobs.length) {
			const index = next++;
			results[index] = await collect(runtime, panel, jobs[index], signal);
		}
	}
	await Promise.all(Array.from({ length: Math.min(jobs.length, panel.overview().limit) }, consume));
	return results;
}
