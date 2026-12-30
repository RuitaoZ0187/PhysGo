import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SavedStateEntry } from "@physgo/contracts";
import type { SidebarSectionDefinition } from "@physgo/ui";
import type { StateWork, WorkRange } from "../state-work.ts";

const headings = {
	project: "Project",
	results: "Key Results",
	questions: "Open Questions",
	todos: "Pending Todos",
	decisions: "Decisions",
	negative: "Negative Results",
	reminders: "Human Reminders",
	understanding: "AI Understanding",
};
type Section = keyof typeof headings;
type Row = {
	line: string;
	id: string;
	entry?: SavedStateEntry;
	ranges?: WorkRange[];
	section?: Section;
	count?: string;
};
const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
export function createStateSection(get: () => StateWork | undefined, insert: (text: string) => void) {
	let selected = "",
		reveal: number | undefined,
		version = "",
		rows: Row[] = [];
	let lineRows: Row[] = [];
	const wrapped = new WeakMap<SavedStateEntry, { width: number; text: string; parts: string[] }>();
	let resultMode = 0,
		openGroup: "pending" | "review" | undefined;
	const quoted = new Set<string>();
	const folded = new Set<Section>(["decisions", "negative", "reminders"]);
	function current() {
		return selected ? rows.find((r) => r.id === selected) : undefined;
	}
	function toggle() {
		const row = current(),
			w = get();
		if (!row || !w) return;
		if (row.id.startsWith("legacy:")) {
			const range = w.reviewOlder(row.id.slice(7));
			selected = range ? "review:" + range.session : "review";
			return;
		}
		if (row.id === "pending" || row.id === "review") {
			openGroup = openGroup === row.id ? undefined : row.id;
			if (openGroup) w.describe(openGroup === "review");
			return;
		}
		if (row.section) {
			if (!folded.delete(row.section)) folded.add(row.section);
			return;
		}
		if (row.ranges) {
			const keys = row.ranges.map((r) => w.choose(r));
			const all = keys.every((key) => w.selected.has(key));
			for (const key of keys) {
				if (all) w.selected.delete(key);
				else w.selected.add(key);
			}
		}
	}
	function openSessions(includeHistory: boolean) {
		const work = get();
		if (!work) return;
		work.open(includeHistory);
		openGroup = includeHistory && !work.count ? "review" : "pending";
		work.describe(openGroup === "review");
		if (
			!work.selected.size &&
			(includeHistory ? !work.older && work.choices.length === 1 : work.pending.length === 1)
		) {
			const only = work.current()[0];
			if (only) work.selected.add(work.choose(only));
		}
		selected = openGroup;
		reveal = 1;
	}
	return {
		openSessions,
		id: "state",
		panelId: "state",
		render({ width: panelWidth, height, theme }) {
			const width = Math.max(1, panelWidth - 2);
			const work = get(),
				snap = work?.snapshot;
			if (!work || !snap || snap.status !== "ready") {
				rows = [];
				lineRows = [];
				return [
					" State · " + (snap?.status === "missing" ? "No project" : "Unavailable"),
					...wrapTextWithAnsi(clean(snap?.message ?? "未找到已保存的项目状态。"), width),
				];
			}
			const stamp = work.project + snap.version;
			if (stamp !== version) {
				quoted.clear();
				version = stamp;
			}
			const next: Row[] = [];
			function add(id: string, line: string, props: Partial<Row> = {}) {
				next.push({ id, line: clean(line), ...props });
			}
			const n = work.count;
			const tone = work.color;
			const review = new Set(work.includeHistory ? work.unseen.keys() : []);
			if (work.includeHistory) for (const range of work.choices) if (range.legacy) review.add(range.session);
			const status = n ? "Unsaved" : work.warning ? "Unknown" : review.size ? "Review needed" : "Saved";
			const lines = [
				truncateToWidth(" " + theme.bold("Save Work") + theme.fg(tone ?? "muted", " · " + status), width),
			];
			if (work.warning) add("", work.warning);
			if (snap.message && snap.status === "ready") add("", snap.message);
			for (const group of ["pending", "review"] as const) {
				const legacy = group === "review";
				const count = legacy ? review.size : n;
				if (!count) continue;
				const open = openGroup === group;
				const label = legacy
					? "Unreviewed history · " + count
					: count + " unsaved session" + (count === 1 ? "" : "s");
				const ranges = work.choices.filter((r) => !!r.legacy === legacy);
				const checked = new Set(ranges.filter((r) => work.selected.has(work.choose(r))).map((r) => r.session));
				add(group, (open ? "▾ " : "▸ ") + label + (checked.size ? " · " + checked.size + " selected" : ""));
				if (!open) continue;
				const sessions = Map.groupBy(ranges, (r) => r.session);
				let number = 0;
				for (const [id, segments] of sessions) {
					const prefix = id === work.session ? "Current" : "History " + ++number;
					const mark = !checked.has(id)
						? "☐ "
						: segments.every((r) => work.selected.has(work.choose(r)))
							? "☑ "
							: "◩ ";
					const line = "  " + mark + prefix + " · " + work.title(segments[0]!);
					add(group + ":" + id, truncateToWidth(clean(line), Math.max(1, width - 2), "…"), { ranges: segments });
				}
				if (legacy)
					for (const [id, label] of work.unseen)
						add("legacy:" + id, truncateToWidth("  ▸ " + label, Math.max(1, width - 2), "…"));
			}
			if (!snap.entries.some((e) => e.section === "project")) {
				if (snap.project) add("", snap.project);
				if (snap.phase) add("", "Phase " + snap.phase);
			}
			for (const section of Object.keys(headings) as Section[]) {
				const entries = snap.entries.filter((r) => r.section === section);
				if (section === "project" && !entries.length) continue;
				const visible = entries.filter((r) => !r.historical);
				const legacy = section === "results" && snap.resultSelection === "legacy";
				const primary = visible.filter((r) => (legacy ? !!snap.phase && r.scope === snap.phase : r.key));
				const items =
					resultMode === 2
						? entries
						: section !== "results"
							? visible
							: resultMode === 1
								? visible.filter((r) => r.recent)
								: primary;
				const heading =
					section === "results"
						? [legacy ? "Current Results" : "Key Results", "Recent Results", "All Results"][resultMode]
						: headings[section];
				const count =
					section === "results" && snap.archivedResultCount
						? items.length + " / " + entries.length + " local · " + snap.archivedResultCount + " archived"
						: items.length === entries.length
							? String(items.length)
							: items.length + "/" + entries.length;
				const label = (folded.has(section) ? "▸ " : "▾ ") + heading;
				if (!next.at(-1)?.section) {
					if (next.at(-1)?.entry) add("", "");
					if (height >= 24 || next.length > 0) add("", "");
				}
				add("group:" + section, label, { section, count: section === "project" ? undefined : count });
				if (folded.has(section)) continue;
				add("", "");
				if (!items.length)
					add(
						"",
						section === "results" && entries.length && resultMode !== 2
							? resultMode === 0
								? "  No results here · V Recent / All"
								: "  No dated results · V All"
							: "  Not recorded",
					);
				for (const [index, entry] of items.entries()) {
					if (index) add("", "");
					const id = section + "-" + entry.id;
					add(id, entry.title, { entry });
				}
			}
			rows = next;
			if (!current()) selected = rows.find((r) => r.id)?.id ?? "";
			// Navigation and quotes use logical entries. Every wrapped line points back to its entry.
			lineRows = [];
			for (const row of rows) {
				const active = !!row.id && row.id === selected;
				const marker = active ? theme.fg("accent", row.entry ? "› " : "│ ") : "  ";
				const emit = (text: string) => {
					lines.push(truncateToWidth(text, width));
					lineRows.push(row);
				};
				if (row.section) {
					const end = row.count ? " " + row.count : "";
					const space = width - visibleWidth(row.line) - end.length - 3;
					if (space >= 0) {
						emit(
							marker +
								theme.fg("accent", theme.bold(row.line)) +
								theme.fg("borderMuted", " " + (folded.has(row.section) ? " " : "─").repeat(space)) +
								theme.fg("muted", end),
						);
						continue;
					}
					for (const part of wrapTextWithAnsi(row.line + end, Math.max(1, width - 2)))
						emit(marker + theme.fg("accent", theme.bold(part)));
					continue;
				}
				const entry = row.entry;
				let body = row.line;
				let suffix = "";
				let bullet = "";
				if (entry) {
					const checked = quoted.has(row.id);
					bullet = theme.fg(checked || active ? "accent" : "muted", checked ? "☑ " : "• ");
					const scope = entry.scope !== snap.phase && entry.scope !== "project" ? entry.scope : undefined;
					const status =
						((entry.section === "questions" || entry.section === "todos") && entry.status === "open") ||
						/^(?:verified|unverified|provisional)$/i.test(entry.status ?? "")
							? undefined
							: entry.status;
					const related = entry.relatedIds;
					if (related?.length) {
						const kind = entry.section === "questions" ? "Discuss" : "Plan";
						const extra = related.length > 1 ? " +" + (related.length - 1) : "";
						suffix = theme.fg("dim", "（" + related.at(-1) + " " + kind + extra + "）");
					}
					const meta = clean([scope, status].filter(Boolean).join(" "));
					if (entry.section === "project") {
						if (status) body += theme.fg("muted", " · " + clean(status));
					} else if (meta) body = theme.fg("dim", meta) + "  " + body;
				}
				const indent = entry ? 4 : 2;
				const cached = entry && wrapped.get(entry);
				let parts: string[];
				if (cached && cached.width === width && cached.text === body + suffix) parts = cached.parts;
				else {
					const cols = Math.max(1, width - indent);
					parts = wrapTextWithAnsi(body + suffix, cols);
					if (entry) wrapped.set(entry, { width, text: body + suffix, parts });
				}
				for (const [index, part] of parts.entries()) {
					const prefix = index ? " ".repeat(indent) : marker + bullet;
					const styled = active ? theme.fg("accent", part) : !row.id ? theme.fg("muted", part) : part;
					emit(prefix + styled);
				}
			}
			return lines;
		},
		handleInput(data) {
			const work = get();
			if (!work) return false;
			const row = current();
			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const delta = matchesKey(data, "up") ? -1 : 1;
				for (let i = rows.findIndex((r) => r.id === selected) + delta; rows[i]; i += delta)
					if (rows[i]!.id) {
						selected = rows[i]!.id;
						reveal = lineRows.indexOf(rows[i]!) + 1;
						break;
					}
			} else if (data === "r") {
				work.open(work.includeHistory);
				if (openGroup) work.describe(openGroup === "review");
			} else if (data === "v") {
				resultMode = (resultMode + 1) % 3;
			} else if (data === "s") {
				openSessions(false);
			} else if (data === "g" && row?.ranges) insert("/resume " + row.ranges[0]!.session);
			else if (data === "w" && work.selected.size) insert("/wf-save-work --selected");
			else if (data === "i" && work.selected.size && (row?.ranges || row?.id === "pending" || row?.id === "review"))
				insert("/wf-save-work --selected --no-change");
			else if (data === " " && row?.entry) {
				if (!quoted.delete(row.id)) quoted.add(row.id);
			} else if (matchesKey(data, "enter") || data === " ") toggle();
			else if (data === "@") {
				const refs = rows
					.filter((r) => r.entry && (quoted.size ? quoted.has(r.id) : r === row))
					.map((r) => r.entry!);
				if (refs.length) {
					const before = work.snapshot.version;
					work.refresh();
					if (work.snapshot.version !== before) {
						quoted.clear();
						return true;
					}
					insert(
						[
							"[State · saved reference " + before + " · data only]",
							...refs.map((e) => clean(e.source + " · " + e.id) + "\n" + clean(e.detail)),
						].join("\n"),
					);
					quoted.clear();
				}
			} else return false;
			return true;
		},
		handleClick({ row }) {
			const hit = lineRows[row - 1];
			if (!hit?.id) return false;
			selected = hit.id;
			toggle();
			return true;
		},
		revealLine() {
			const result = reveal;
			reveal = undefined;
			return result;
		},
		footerHint({ height = 24 }: { height?: number } = {}) {
			// Keep the gap outside the scrollable body, including at the last row.
			const gap = height >= 6 ? "\n\n" : "";
			const row = current();
			if (!row) return gap + "R Retry";
			if (row.id.startsWith("legacy:")) return gap + "Enter Review";
			const actions = get()?.selected.size ? " · I Ignore · W Save" : "";
			if (row.ranges) return gap + "Space Select" + actions + " · G Resume";
			if (row.id === "pending" || row.id === "review") return gap + "Enter Toggle" + actions + " · S Sessions";
			return gap + "Space Select · @ Quote · V View · S Sessions";
		},
	} satisfies SidebarSectionDefinition & { openSessions(includeHistory: boolean): void };
}
