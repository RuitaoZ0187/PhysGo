import type { WorkflowLocalDispatchPort, WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import type { SubagentDispatchReceipt, SubagentPort } from "./engine/contracts/connectors.ts";
import { fail, okRead } from "./engine/result.ts";
export function localPort(host: WorkflowLocalDispatchPort, signal?: AbortSignal): SubagentPort {
	const roles = new Map<string, string>();
	async function receipt(
		id: string,
		role: string | undefined,
		run: () => Promise<WorkflowLocalDispatchReceipt | undefined>,
	) {
		let value: WorkflowLocalDispatchReceipt | undefined;
		try {
			value = await run();
		} catch {
			value = undefined;
		}
		const status =
			value?.dispatchId === id &&
			["running", "completed", "failed", "cancelled"].includes(value.status) &&
			value.status !== "timed_out"
				? value.status
				: "unknown";
		const report = role === "reviewer" && status === "completed" ? value?.summary?.trim() : undefined;
		const verdict = report?.match(/^VERDICT: (pass|fail|uncovered)\r?\n[\s\S]*\S$/)?.[1];
		return okRead<SubagentDispatchReceipt>({
			...(report
				? { reviewReport: report, reviewVerdict: verdict === "pass" || verdict === "fail" ? verdict : "uncovered" }
				: {}),
			dispatchId: id,
			role: role ?? "worker",
			status,
			startedAt: new Date().toISOString(),
		});
	}
	return {
		kind: "subagents",
		dispatch(request) {
			const review = request.blind ? host.blind : host.review;
			if (request.role === "reviewer" && request.taskMode === "evidence" && review) {
				roles.set(request.dispatchId, request.role);
				return receipt(request.dispatchId, request.role, () =>
					review(
						{ dispatchId: request.dispatchId, task: request.brief },
						{ signal, timeoutMs: request.timeoutMs },
					),
				);
			}
			if (request.role !== "worker" || request.taskMode !== "artifact") {
				return Promise.resolve(
					fail<SubagentDispatchReceipt>(
						"DISABLED",
						"Local dispatch supports worker/artifact tasks only; reviewer evidence requires a host-injected SubagentPort",
						{ reason: "LOCAL_PORT_ROLE_UNSUPPORTED", requestedRole: request.role, taskMode: request.taskMode },
					),
				);
			}
			roles.set(request.dispatchId, request.role);
			return receipt(request.dispatchId, request.role, () =>
				host.dispatch(
					{ dispatchId: request.dispatchId, task: request.brief },
					{
						signal,
						timeoutMs: request.timeoutMs,
						...(request.parallelPlan ? { parallelPlan: request.parallelPlan } : {}),
					},
				),
			);
		},
		status(id) {
			return receipt(id, roles.get(id), () => host.lookup(id));
		},
		cancel(id) {
			return receipt(id, roles.get(id), () => host.cancel(id));
		},
	};
}
