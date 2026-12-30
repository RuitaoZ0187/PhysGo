import { Loader, truncateToWidth } from "@earendil-works/pi-tui";
import type { BackgroundJob, BackgroundManager } from "@physgo/background";
import { jobLabel } from "@physgo/background";
import { scopedTheme, type Theme } from "./native-theme.ts";

export const RUNNING_WIDGET_KEY = "background-running";
export const RUNNING_SPINNER_FRAMES = Loader.defaultFrames;
export const RUNNING_SPINNER_INTERVAL_MS = Loader.defaultIntervalMs;

/** One-line text shown above the editor while background jobs run (spinner + running + jobs). */
export function formatRunningWidgetLine(jobs: readonly BackgroundJob[], frameIndex = 0): string {
	if (jobs.length === 0) return "";
	const labels = jobs.slice(0, 3).map(jobLabel);
	const extra = jobs.length > 3 ? ` +${jobs.length - 3} more` : "";
	const index =
		((frameIndex % RUNNING_SPINNER_FRAMES.length) + RUNNING_SPINNER_FRAMES.length) % RUNNING_SPINNER_FRAMES.length;
	return `${RUNNING_SPINNER_FRAMES[index]} running ${labels.join(", ")}${extra}`;
}

/** Custom widget component: empty (zero lines) when no job is running, dim gray line otherwise. */
export function createRunningWidgetComponent(manager: BackgroundManager, theme: Theme, getFrame: () => number) {
	const scoped = scopedTheme(theme, "background.widget");
	return {
		invalidate() {},
		render(width: number): string[] {
			const jobs = manager.runningJobs();
			const line = formatRunningWidgetLine(jobs, getFrame());
			if (line === "") return [];
			return [truncateToWidth(scoped.fg("dim", line), Math.max(1, width))];
		},
	};
}
