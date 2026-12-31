import type { ToolExecutionContext, ToolResult } from "@physgo/contracts";
import type { BackgroundManager, BackgroundOwnerInfo, BackgroundRunOutcome } from "./manager.ts";

const QUICK_WAIT_MS = 1000;
const FOREGROUND_WAIT_MS = 120_000;
const MAX_PREFIX = 65536;

/** Run exactly once. Only transfer the stream and cancellation handle if the child outlives the wait. */
export async function runManagedBash(
	manager: BackgroundManager,
	owner: BackgroundOwnerInfo,
	command: string,
	context: ToolExecutionContext,
	foreground: boolean,
	jobTimeoutMs: number,
	run: (context: ToolExecutionContext, hardLimitMs: number) => Promise<ToolResult>,
	outcome: (result: ToolResult) => BackgroundRunOutcome,
): Promise<ToolResult> {
	const budget = context.bashHandoff;
	const remaining =
		budget?.deadline === undefined ? jobTimeoutMs : Math.min(jobTimeoutMs, budget.deadline - Date.now());
	const controller = new AbortController();
	const signals = [controller.signal];
	if (context.signal) signals.push(context.signal);
	if (budget?.signal) signals.push(budget.signal);
	const signal = AbortSignal.any(signals);
	if (remaining <= 0 || signal.aborted) throw new Error("Bash cancelled before startup");
	const waitMs = foreground ? FOREGROUND_WAIT_MS : QUICK_WAIT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const ready = Promise.withResolvers<number>();
	let spawnedAt = 0;
	let prefix = "";
	let omitted = 0;
	let sink: ((data: string) => void) | undefined;
	const running = run(
		{
			...context,
			signal,
			onPid(pid) {
				spawnedAt = performance.now();
				timer = setTimeout(() => ready.resolve(pid), waitMs);
				context.onPid?.(pid);
			},
			onOutput(chunk) {
				if (sink) {
					sink(chunk);
					return;
				}
				prefix += chunk;
				if (prefix.length > MAX_PREFIX) {
					omitted += prefix.length - MAX_PREFIX;
					prefix = prefix.slice(-MAX_PREFIX);
				}
				context.onOutput?.(chunk);
			},
		},
		Math.max(1, Math.floor(remaining)),
	);
	try {
		const first = await Promise.race([running, ready.promise]);
		if (typeof first !== "number") return first;
		if (signal.aborted) return await running;
		const buffered =
			(omitted ? "[Earlier output omitted: " + omitted + " chars. See retained Bash log on completion.]\n" : "") +
			prefix;
		const job = manager.start(
			command,
			budget?.name,
			(_command, stream) => {
				const cancel = () => controller.abort();
				if (stream.signal.aborted) cancel();
				else stream.signal.addEventListener("abort", cancel, { once: true });
				sink = stream.onUpdate;
				if (buffered) sink(buffered);
				return running.then(outcome).finally(() => stream.signal.removeEventListener("abort", cancel));
			},
			{ ...owner, pid: first, handoffElapsedMs: Math.round(performance.now() - spawnedAt) },
		);
		const output = buffered.length > 8000 ? "[Output tail; see job log]\n" + buffered.slice(-8000) : buffered;
		return {
			content: [
				{
					type: "text",
					text: `Running as background job ${job.id} (pid ${first}). Do not resubmit. Continue other work. When blocked use background {"action":"wait","id":"${job.id}"}. Omit timeout to await completion. Diagnose via action=status or action=kill id=${job.id}.${output ? "\nOutput so far:\n" + output : ""}`,
				},
			],
			details: {
				jobId: job.id,
				pid: first,
				status: job.status,
				detached: false,
				ownerSessionId: job.ownerSessionId,
				branchLeafId: job.branchLeafId,
				cwd: job.cwd,
				logPath: job.logPath,
				output,
				waitMs,
			},
		};
	} catch (error) {
		// A failed registration must never orphan a process or run it a second time.
		controller.abort();
		await running.catch(() => {});
		throw error;
	} finally {
		clearTimeout(timer);
	}
}
