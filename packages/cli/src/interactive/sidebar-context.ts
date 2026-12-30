import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SidebarSectionDefinition } from "@physgo/ui";
import { contextDiagnostics, createContextDashboard, DETAILS } from "./context-dashboard.ts";
import { type ContextUsageCategory, readContextUsageDisplay } from "./context-usage.ts";

const formatter = new Intl.NumberFormat("en-US");
const total = (tokens: number) => formatter.format(tokens);

export function createContextSection(
	getSession: () => AgentSession,
	agentDir?: string,
	openDetail?: (categoryId: string) => void,
): SidebarSectionDefinition {
	let currentSession: AgentSession | undefined;
	let selectedId: string | undefined;
	let expanded = false;
	let diagnostics = false;
	let categories: readonly ContextUsageCategory[] = [];
	let rows = new Map<number, string>();
	let reveal: number | undefined;
	const dashboard = createContextDashboard(agentDir);
	function showDetail(id: string): boolean {
		if (id === DETAILS) {
			diagnostics = true;
			reveal = 0;
			return true;
		}
		selectedId = id;
		if (openDetail) openDetail(id);
		else {
			expanded = true;
			reveal = 0;
		}
		return true;
	}

	function selectCategory({ row }: { row: number }) {
		const id = rows.get(row);
		return id !== undefined && showDetail(id);
	}

	return {
		id: "context",
		panelId: "context",
		render({ theme, width, height }) {
			const session = getSession();
			if (currentSession !== session) {
				currentSession = session;
				selectedId = undefined;
				expanded = false;
				diagnostics = false;
				reveal = undefined;
			}
			const data = readContextUsageDisplay(session, agentDir);
			const estimate = data.estimatedTokens ?? 0;
			const view = dashboard(data, width, theme, selectedId, height);
			categories = view.categories;
			selectedId = view.selectedId;
			const selected = categories.find((c) => c.id === selectedId);
			rows = new Map();
			const lines: string[] = [];
			const append = (line: string) => lines.push(...wrapTextWithAnsi(line, Math.max(1, width)));
			if (diagnostics) {
				append(theme.fg("text", " Context details"));
				for (const detail of contextDiagnostics(data)) append(` ${detail}`);
				return lines;
			}
			if (expanded && selected) {
				append(theme.fg("text", ` ${selected.label} details`));
				append(` ~${total(selected.tokens)} estimated tokens`);
				if (estimate > 0) {
					const percent = (selected.tokens / estimate) * 100;
					append(theme.fg("dim", ` ${percent.toFixed(1)}% of the local estimate`));
				}
				if (selected.children?.length) append(theme.fg("mdHeading", " Breakdown"));
				for (const child of selected.children ?? []) {
					append(` ${child.label} · ~${total(child.tokens)}`);
				}
				if (selected.itemCount) append(` ${selected.itemCount} context items`);
				return lines;
			}
			for (const [index, id] of view.rows) rows.set(lines.length + index, id);
			lines.push(...view.lines);
			return lines;
		},
		handleInput(data) {
			if (diagnostics) {
				if (!matchesKey(data, "escape") && !matchesKey(data, "d")) return false;
				diagnostics = false;
				reveal = 0;
				return true;
			}
			if (!expanded && matchesKey(data, "d")) return showDetail(DETAILS);
			if (expanded && matchesKey(data, "escape")) {
				expanded = false;
				reveal = 0;
				return true;
			}
			if (!expanded && selectedId && matchesKey(data, "enter")) return showDetail(selectedId);
			if (expanded || categories.length === 0) return false;
			const up = matchesKey(data, "up") || data === "k";
			const down = matchesKey(data, "down") || data === "j";
			const home = matchesKey(data, "home"),
				end = matchesKey(data, "end");
			if (!up && !down && !home && !end) return false;
			const index = categories.findIndex(({ id }) => id === selectedId);
			const next =
				categories[
					home
						? 0
						: end
							? categories.length - 1
							: Math.max(0, Math.min(categories.length - 1, index + (up ? -1 : 1)))
				];
			selectedId = next?.id;
			reveal = [...rows].find(([, id]) => id === selectedId)?.[0];
			return true;
		},
		handleClick: selectCategory,
		handlePreviewClick({ row }) {
			// Diagnostics live in the sidebar itself, so first dismiss the main detail.
			return rows.get(row) !== DETAILS && selectCategory({ row });
		},
		revealLine() {
			const line = reveal;
			reveal = undefined;
			return line;
		},
		footerHint() {
			return expanded || diagnostics ? "Esc Back" : undefined;
		},
	};
}
