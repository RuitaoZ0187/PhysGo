import { AsyncLocalStorage } from "node:async_hooks";

// Each command / nested tool owns its clock. A terminal question suspends only
// its ancestors; unrelated jobs and abort signals remain live.
const clocks = new AsyncLocalStorage<readonly ExecutionBudget[]>();

export function pauseForHumanInput(): () => void {
	const current = clocks.getStore() ?? [];
	for (const clock of current) clock.pause();
	let done = false;
	return () => {
		if (done) return;
		done = true;
		for (const clock of current) clock.resume();
	};
}

export class ExecutionBudget {
	private timer?: ReturnType<typeof setTimeout>;
	private remaining: number;
	private started = 0;
	private holds = 0;
	private closed = false;
	private readonly expire: () => void;

	constructor(ms: number, expire: () => void) {
		this.remaining = ms;
		this.expire = expire;
		this.arm();
	}
	run<T>(fn: () => T): T {
		return clocks.run([...(clocks.getStore() ?? []), this], fn);
	}
	private arm() {
		this.started = performance.now();
		this.timer = setTimeout(
			() => {
				this.closed = true;
				this.expire();
			},
			Math.max(1, Math.ceil(this.remaining)),
		);
	}
	pause() {
		if (this.closed || ++this.holds !== 1) return;
		clearTimeout(this.timer);
		this.remaining -= performance.now() - this.started;
	}
	resume() {
		if (!this.closed && --this.holds === 0) this.arm();
	}
	close() {
		this.closed = true;
		clearTimeout(this.timer);
	}
}
