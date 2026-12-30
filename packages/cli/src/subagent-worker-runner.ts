// Testable worker run/interrupt controller: owns the queue, run epoch,
// single-notice interrupted status ownership and prompt result classification.
import type { SessionBranchEntry } from "@physgo/contracts";
import type { SubagentHostStartRequest } from "@physgo/subagents";
import { buildWorkerPrompt, clampWorkerText, lastAssistantText, WorkerQueueState } from "./subagent-worker-state.ts";

export interface WorkerRunHost {
	prompt(text: string, imageKeys?: string[]): Promise<void>;
	abort(): Promise<void>;
	getBranch(): readonly SessionBranchEntry[];
}

export interface WorkerRunControllerOptions {
	readonly resumed?: boolean;
	readonly emitStatus: (
		status: "running" | "idle" | "failed",
		summary?: string,
		terminal?: "completed" | "aborted",
	) => void;
	readonly ensureReady: () => Promise<WorkerRunHost | undefined>;
	readonly currentHost: () => WorkerRunHost | undefined;
	readonly isShuttingDown: () => boolean;
}

export class WorkerRunController {
	readonly queue = new WorkerQueueState();
	private busy = false;
	private dispatched = false;
	private runEpoch = 0;
	private readonly options: WorkerRunControllerOptions;

	constructor(options: WorkerRunControllerOptions) {
		this.options = options;
	}

	async pump(request: SubagentHostStartRequest): Promise<void> {
		if (this.busy || this.options.isShuttingDown()) return;
		this.busy = true;
		try {
			while (!this.options.isShuttingDown()) {
				let host = this.options.currentHost();
				if (!host) host = await this.options.ensureReady();
				if (this.options.isShuttingDown()) return;
				if (!host) {
					this.queue.clear();
					break;
				}
				if (this.queue.wasInterrupted() || !this.queue.hasQueuedFollowups()) break;
				const run = this.queue.takeRun();
				if (!run) break;
				const epoch = this.runEpoch;
				this.options.emitStatus("running", "running task");
				try {
					const prompt = buildWorkerPrompt(
						request,
						run.message,
						run.injected,
						this.dispatched || this.options.resumed === true,
					);
					this.dispatched = true;
					await host.prompt(prompt, run.imageKeys);
					if (this.options.isShuttingDown()) return;
					if (epoch !== this.runEpoch || this.queue.wasInterrupted()) {
						if (this.queue.consumeInterruptNotice()) {
							this.options.emitStatus("idle", "interrupted", "aborted");
						}
						continue;
					}
					const summary = clampWorkerText(lastAssistantText(host.getBranch()) || "completed", 16_000);
					this.options.emitStatus("idle", summary, "completed");
				} catch (error) {
					if (this.options.isShuttingDown()) return;
					if (epoch !== this.runEpoch || this.queue.wasInterrupted()) {
						if (this.queue.consumeInterruptNotice()) {
							this.options.emitStatus("idle", "interrupted", "aborted");
						}
					} else {
						const message = error instanceof Error ? error.message : String(error);
						this.options.emitStatus("failed", clampWorkerText(message, 500));
					}
				}
			}
			if (!this.options.isShuttingDown() && this.queue.wasInterrupted() && this.queue.consumeInterruptNotice()) {
				this.options.emitStatus("idle", "interrupted", "aborted");
			}
		} finally {
			this.busy = false;
		}
	}

	async interrupt(): Promise<void> {
		this.queue.interrupt();
		this.runEpoch += 1;
		if (this.busy) {
			const host = this.options.currentHost();
			if (host) {
				try {
					await host.abort();
				} catch {
					// Best-effort abort; idle interrupted is still emitted once.
				}
			}
		}
		if (this.queue.consumeInterruptNotice()) {
			this.options.emitStatus("idle", "interrupted", "aborted");
		}
	}

	canSuspend() {
		return (
			!this.busy &&
			!this.queue.hasQueuedFollowups() &&
			!this.queue.pendingInjectCount &&
			!this.options.isShuttingDown()
		);
	}
	enqueueFollowup(message: string, imageKeys?: string[]): void {
		this.queue.enqueueFollowup(message, imageKeys);
	}

	enqueueInject(message: string): void {
		this.queue.enqueueInject(message);
	}

	clear(): void {
		this.queue.clear();
	}
}
