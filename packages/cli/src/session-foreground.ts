import { pauseForHumanInput } from "@physgo/runtime";
import type { InteractionView } from "./native-tui.ts";

// One instance per kernel. An approval interrupted by a view switch must be
// displayed again in its owner session, never answered by the next view.
export function sessionForeground(ports: ReturnType<InteractionView["portsForGeneration"]>, writable: () => boolean) {
	let focus = new AbortController();
	let suspended = false,
		closed = false;
	const waiting = new Set<() => void>();
	function signalChange() {
		for (const resume of [...waiting]) resume();
	}
	async function inView<T>(
		signal: AbortSignal | undefined,
		cancelled: T,
		show: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		while (!closed && !signal?.aborted) {
			if (suspended) {
				const resumeClock = pauseForHumanInput();
				try {
					await new Promise<void>((resolve) => {
						const wake = () => {
							waiting.delete(wake);
							signal?.removeEventListener("abort", wake);
							resolve();
						};
						waiting.add(wake);
						signal?.addEventListener("abort", wake, { once: true });
					});
				} finally {
					resumeClock();
				}
				continue;
			}
			if (!writable()) return cancelled;
			const owner = focus.signal;
			const result = await show(signal ? AbortSignal.any([signal, owner]) : owner);
			if (!owner.aborted) return !closed && !signal?.aborted && writable() ? result : cancelled;
		}
		return cancelled;
	}
	const queue: (() => void)[] = [];
	function deliver(fn: () => void) {
		if (closed) return;
		if (suspended) queue.push(fn);
		else fn();
	}
	return {
		deliver,
		get suspended() {
			return suspended;
		},
		suspend() {
			suspended = true;
			focus.abort();
		},
		resume() {
			if (!suspended || closed) return;
			focus = new AbortController();
			suspended = false;
			signalChange();
			for (const run of queue.splice(0)) deliver(run);
		},
		close() {
			closed = true;
			focus.abort();
			signalChange();
			queue.length = 0;
		},
		ports: {
			...ports,
			approvalPort: {
				requestApproval: (request, opts) =>
					inView(opts?.signal, { requestId: request.requestId, status: "cancelled" as const }, (signal) =>
						ports.approvalPort.requestApproval(request, { ...opts, signal }),
					),
			},
			decisionPort: {
				request: (request, opts) =>
					inView(opts?.signal, { requestId: request.requestId, action: "cancel" as const }, (signal) =>
						ports.decisionPort.request(request, { ...opts, signal }),
					),
			},
			notificationPort: {
				notify(message) {
					deliver(() => {
						if (!message.signal?.aborted) void ports.notificationPort.notify(message);
					});
				},
			},
		} satisfies typeof ports,
	};
}
