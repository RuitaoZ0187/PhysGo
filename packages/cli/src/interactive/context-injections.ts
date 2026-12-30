import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { type InjectionSnapshot, normalizeMultilineText, type RequestSnapshot } from "@physgo/context-view";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { InjectionsView } from "@physgo/ui/context-injections";
import { createScrollRail } from "./scroll-rail.ts";

type Capture = Pick<RequestSnapshot, "id" | "origin" | "guard">;
export type ShowContextInjections = (snapshot: InjectionSnapshot, request?: Capture) => Promise<void>;

// Fallback snapshots include live prompt strings. Never expose them to search, diff, or
// clipboard before applying the same bounds and redaction as the captured request.
function sanitize(value: unknown, key = ""): unknown {
	if (typeof value === "string") {
		// IDs link rows, are never displayed, and must remain distinct even after label redaction.
		if (key === "id") return value;
		const text = normalizeMultilineText(value).replace(/\p{Cf}/gu, "");
		return redactRuntimeErrorText(text, key === "label" ? 160 : 12_000);
	}
	if (Array.isArray(value)) return value.map((item) => sanitize(item));
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, k)]));
}

export function showContextInjections(
	snapshot: InjectionSnapshot,
	request: Capture | undefined,
	tui: TUI,
	theme: Theme,
	signal: AbortSignal,
	copyText = copyToClipboard,
	onClose?: () => void,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		let closed = false;
		function close() {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", close);
			view.dispose();
			overlay.hide();
			onClose?.();
			resolve();
		}
		const refresh = () => {
			if (!closed) tui.requestRender();
		};
		const rail = createScrollRail();
		const view = new InjectionsView(
			theme,
			{
				snapshot: sanitize(snapshot) as InjectionSnapshot,
				requestMissing: !request,
				probe: request?.origin === "synthetic-probe",
				guard:
					request?.guard.status === "incomplete"
						? {
								...request.guard,
								reason: redactRuntimeErrorText(
									normalizeMultilineText(request.guard.reason).replace(/\p{Cf}/gu, ""),
									160,
								),
							}
						: request?.guard,
			},
			close,
			() => tui.terminal.rows,
			{ copyText, refresh },
		);
		const overlay = tui.showOverlay(
			{
				...rail.selection,
				render(width) {
					const { lines, viewport } = view.renderFrame(theme, width);
					// A single-row/no-padding render may alias the cached original frame.
					return rail.paint(
						lines.map((line) => truncateToWidth(line, width, "")),
						{ width, ...viewport, theme },
					);
				},
				invalidate() {
					view.invalidate();
				},
				handleInput(data) {
					if (closed || isKeyRelease(data)) return;
					if (matchesKey(data, "ctrl+c")) return close();
					view.handleInput(data);
					refresh();
				},
				handleMouse(event) {
					if (closed) return { handled: true };
					return rail.mouse(event, (offset) => view.scrollTo(offset)) ?? view.handleMouse(event);
				},
			},
			{ width: "100%", maxHeight: "100%", margin: 0, anchor: "top-left" },
		);
		if (signal.aborted) close();
		else signal.addEventListener("abort", close, { once: true });
	});
}
