import { isAbsolute, relative } from "node:path";
import type { FileWriteObserver } from "@physgo/contracts";

export interface FileChange {
	readonly path: string;
	/** null is a confirmed absence. Missing snapshots permit only a path label. */
	readonly before?: string | null;
	readonly after?: string | null;
}

const DOCUMENT = /\.(?:md|mdx|markdown|tex|bib|sty|cls|rst|typ|org|qmd|txt)$/i;
const SOURCE =
	/(?:\.(?:py|pyi|ipynb|r|jl|m|nb|sh|bash|zsh|fish|ps1|bat|cmd|lua|rb|pl|go|rs|swift|java|kt|cs|c|cc|cpp|cxx|cu|h|hh|hpp|f|f90|f95|for|[cm]?[jt]sx?|vue|svelte|css|html?|sql|toml|ya?ml|cmake)|\/(?:Makefile|Dockerfile|CMakeLists\.txt))$/i;
const IGNORED = /(?:^|\/)(?:\.tmp|\.git|\.workflow|node_modules|__pycache__|\.cache)\//;

/** Keep only this run's first and last verified text. Never reconstruct it from Git or model output. */
export class TurnFiles {
	private readonly cwd: string;
	private active?: { sessionId: string; files: Map<string, FileChange>; remaining: number };

	constructor(cwd: string) {
		this.cwd = cwd;
	}

	start(sessionId: string): void {
		// A model retry or continuation can start again before the run settles.
		if (this.active?.sessionId !== sessionId)
			this.active = { sessionId, files: new Map(), remaining: 4 * 1024 * 1024 };
	}

	capture(sessionId: string, _toolCallId: string): FileWriteObserver | undefined {
		const run = this.active;
		if (!run || run.sessionId !== sessionId) return;
		return (path, before, after) => {
			if (
				run !== this.active ||
				!isAbsolute(path) ||
				IGNORED.test(relative(this.cwd, path)) ||
				(!DOCUMENT.test(path) && !SOURCE.test(path))
			)
				return;
			const prior = run.files.get(path);
			if (prior) run.remaining += (prior.before?.length ?? 0) + (prior.after?.length ?? 0);
			// An intervening external change breaks the chain. Do not attribute it to the agent.
			const first = prior ? (prior.after === before ? prior.before : undefined) : before;
			const size = (first?.length ?? 0) + (after?.length ?? 0);
			if (first === undefined || after === undefined || size > run.remaining) {
				run.files.set(path, { path });
				return;
			}
			run.files.set(path, { path, before: first, after });
			run.remaining -= size;
		};
	}

	finish(): FileChange[] {
		const run = this.active;
		this.active = undefined;
		if (!run) return [];
		return [...run.files.values()]
			.filter(({ before, after }) => before === undefined || before !== after)
			.sort((a, b) => Number(DOCUMENT.test(b.path)) - Number(DOCUMENT.test(a.path)));
	}
}
