import { dirname, join } from "node:path";
import type { FeatureContext } from "@physgo/contracts";
import { existsSync } from "../engine/files.ts";
import { appendMerge, startReview } from "../engine/save-work/merge.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { decisionExcerpt, inputDigest, isPlainObject } from "./contract.ts";
import { type ContentChange, expectSave } from "./repository-content-plan.ts";
import { loadSnapshot } from "./repository-coverage.ts";
import { normalizeDeficiencyAdd, projectDeficiencies } from "./repository-deficiency.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { projectFinalization } from "./repository-finalize.ts";
import { projectFindings } from "./repository-findings.ts";
import { statusProjection } from "./repository-judgment.ts";
import { mergeRepository } from "./repository-merge.ts";
import { validateRepositoryMirror } from "./repository-mirror.ts";
import { document, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { repositoryT6 } from "./repository-t6.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

export function append(text: string, phase: string, plan: string, entry: string, date: string) {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	if (text.replaceAll(eol, "").match(/[\r\n]/) || !/^##\s+总览\s*$/m.test(text) || /^\s*(?:```|~~~)/m.test(text))
		throw new Error("Unsupported context document");
	const lines = text.split(eol);
	const starts = lines.flatMap((l, i) => {
		const m = /^##\s+Phase\s+([\d.]+)(?=\s|[:：]|$)/i.exec(l.trim());
		return m ? [{ i, key: normalizePhaseNumber(m[1]) }] : [];
	});
	const compare = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
	function ordered(items: { i: number; key: string | undefined }[]) {
		let last = "";
		for (const { key } of items) {
			if (!key || compare(last, key) >= 0) throw new Error("Ambiguous headings");
			last = key;
		}
	}
	ordered(starts);
	const current = starts.find((s) => s.key === phase);
	const bodyEnd = lines.findIndex((l, i) => i > (current?.i ?? -1) && /^##\s/.test(l.trim()));
	let at = current
		? bodyEnd < 0
			? lines.length
			: bodyEnd
		: (starts.find((s) => compare(s.key!, phase) > 0)?.i ?? lines.length);
	const add: string[] = [];
	if (!current) add.push(`## Phase ${phase}`);
	const plans = current
		? lines.slice(current.i + 1, at).flatMap((l, n) => {
				const m = /^###\s+([\d.]+\s*-\s*\d+)/.exec(l.trim());
				if (!m) return [];
				const key = normalizePlanKey(m[1]);
				if (!key?.startsWith(`${phase}-`)) throw new Error("Phase mismatch");
				return [{ i: current.i + 1 + n, key }];
			})
		: [];
	ordered(plans);
	const found = plans.find((p) => p.key === plan);
	at = plans.find((p) => compare(p.key, plan) > 0)?.i ?? at;
	if (!found) add.push(`### ${plan}`);
	else if (lines.slice(found.i + 1, at).some((l) => l.replace(/^- \d{4}-\d\d-\d\d[：:]\s*/, "").trim() === entry))
		throw new Error("Entry already recorded");
	const bullet = `- ${date}：${entry}`;
	while (at > 0 && !lines[at - 1].trim()) at--;
	if (!found && at > 0 && (!current || at > current.i + 1)) add.unshift("");
	add.push(bullet);
	if (!found && lines[at]?.trim()) add.push("");
	lines.splice(at, 0, ...add);
	const after = lines.join(eol);
	if (Buffer.byteLength(after) > 4 * 1024 * 1024) throw new Error("Context too large");
	return { after, bullet };
}
export function transformSection(text: string, name: string, transform: (lines: string[]) => string[]) {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(eol);
	const indexes = lines.flatMap((l, i) => (l.trim() === `## ${name}` ? [i] : []));
	expectSave(indexes.length === 1 && !/^\s*(?:~~~|\x60\x60\x60)/m.test(text), `Missing or ambiguous section ${name}`);
	const start = indexes[0] + 1;
	let end = start;
	while (end < lines.length && !/^#{1,2}\s/.test(lines[end].trim())) end++;
	return [...lines.slice(0, start), ...transform(lines.slice(start, end)), ...lines.slice(end)].join(eol);
}
function overview(text: string, value: string) {
	const key = (s: string) =>
		["当前焦点：", "上次活动：", "项目现状：", "未完成主线："].find((k) => s.trim().startsWith(k)) ?? "";
	const want = new Map<string, string[]>();
	for (const line of value.replace(/\r?\n$/, "").split(/\r?\n/)) {
		const prefix = key(line);
		if (!want.has(prefix)) want.set(prefix, []);
		want.get(prefix)!.push(line);
	}
	return transformSection(text, "总览", (lines) => {
		let pad = 0;
		while (lines.length && !lines.at(-1)?.trim()) {
			pad++;
			lines.pop();
		}
		const result = lines
			.filter((l) => l.trim() !== "（新项目，尚无工作记录）")
			.map((l) => (key(l) ? (want.get(key(l))?.shift() ?? l) : l));
		return [...result, ...Array.from(want.values()).flat(), ...Array<string>(pad).fill("")];
	});
}
function bullet(item: unknown) {
	const row = record(item);
	const text =
		typeof item === "string"
			? item
			: [row.text, row.question, row.summary, row.todo].find((s) => typeof s === "string");
	expectSave(typeof text === "string" && !/[\r\n]/.test(text), "Invalid existing list item.");
	return `- ${text}`;
}
function setList(text: string, title: string, before: unknown, after: unknown[]) {
	expectSave(Array.isArray(before));
	const stale = new Set(before.map(bullet));
	const expected = after.map(bullet);
	for (const line of expected) stale.delete(line);
	return transformSection(text, title, (lines) => {
		const result = lines.filter(
			(l) => !stale.has(l.trim()) && !["None yet.", "None", "No conventions locked yet.", "-"].includes(l.trim()),
		);
		let cursor = 0;
		for (const line of expected) {
			let i = cursor;
			while (i < result.length && result[i].trim() !== line) i++;
			if (i === result.length) {
				result.splice(cursor, 0, line);
				cursor++;
			} else cursor = i + 1;
		}
		return result;
	});
}
function checkedMirror(state: Row, md: string) {
	const v = validateRepositoryMirror(state, md);
	expectSave(
		!state.mirror_sync_pending && v.valid === true && v.diverged === false,
		"State or its mirror requires verification.",
		"STATE_INVALID",
	);
}
function updateState(state: Row, md: string, plan: Row, phase: string, timestamp: string) {
	const { recordSession, pendingTodos, openQuestions, ...findings } = plan;
	if (Object.keys(findings).length) md = projectFindings(state, md, findings, phase, timestamp);
	for (const [key, title, items] of [
		["open_questions", "Open Questions", openQuestions],
		["pending_todos", "Pending Todos", pendingTodos],
	] as const) {
		if (!Array.isArray(items)) continue;
		md = setList(md, title, state[key], items);
		state[key] = items;
	}
	if (isPlainObject(recordSession)) {
		const continuation = record(state.continuation);
		expectSave(continuation.handoff === undefined || isPlainObject(continuation.handoff), "Invalid handoff");
		continuation.handoff = {
			...record(continuation.handoff),
			stopped_at: recordSession.stoppedAt,
			resume_file: recordSession.resumeFile ?? "PhysGo/CONTEXT.md",
			recorded_at: timestamp,
		};
	}
	state._synced_at = timestamp;
	checkedMirror(state, md);
	return md;
}
export function localTimestamp(date: Date) {
	const offset = -date.getTimezoneOffset(),
		minutes = Math.abs(offset);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${new Date(date.getTime() + offset * 60000).toISOString().slice(0, 19) + (offset < 0 ? "-" : "+") + two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}
export type ContentEdit = { file: string; before: string | null; after: string };
const ledgerFile = "DEFICIENCIES.md";
function ledgerText(base: string) {
	return existsSync(join(base, ledgerFile)) ? document(base, ledgerFile, true) : null;
}
function ledgerProjection(base: string, items: readonly unknown[], date: string) {
	const before = ledgerText(base);
	const { after, results } = projectDeficiencies(before, items, date);
	const changed = before !== after;
	const edits: ContentEdit[] = changed ? [{ file: ledgerFile, before, after }] : [];
	const lines = [
		"PhysGo/DEFICIENCIES.md",
		...(changed && before?.includes("\r") ? ["Normalize ledger line endings to LF."] : []),
		...results.map(
			(entry, i) =>
				String(i + 1) +
				" · " +
				entry.id +
				" · " +
				entry.status +
				(entry.duplicate ? " (duplicate, no append)" : " (append)"),
		),
	];
	return { before, after, results, edits, lines };
}
export function previewDeficiency(base: string, input: unknown, date: string) {
	const item = normalizeDeficiencyAdd(input);
	const { before, after, results, edits, lines } = ledgerProjection(base, [item], date);
	const stateHash = sha256Hex(document(base, "state.json", true));
	const digest = inputDigest({
		item,
		stateHash,
		before: before === null ? null : sha256Hex(before),
		after: sha256Hex(after),
	});
	return {
		stateHash,
		digest,
		edits,
		title: "Append a deficiency?",
		lines: [...lines, JSON.stringify(item, null, 2), "Keep project state, dirty and acceptance unchanged."],
		recheck: (n: number) =>
			sha256Hex(document(base, "state.json", true)) === stateHash && ledgerText(base) === (n ? after : before),
		result: results[0],
	};
}
export function previewContent(
	base: string,
	change: ContentChange,
	timestamp: string,
	ctx: FeatureContext,
	toolCallId: string,
	allowRoot: (dir: string) => boolean,
) {
	const { normalized: p, revision, opId, contentHash } = change;
	const { phase, context, clearDirty } = p;
	const workspace = dirname(base);
	const audit = (expected?: ContentEdit[]) =>
		repositoryT6(workspace, ctx.session.getBranch(), { ignoreToolCallId: toolCallId, t6: p.t6, allowRoot, expected });
	const initial = audit();
	// A verified selection cannot resolve the rest of the branch or clear dirty.
	const selectionOnly = !!p.merge && !clearDirty && !context && !p.deficiencies;
	const eligible = (a: typeof initial) => a.precheckOk || (selectionOnly && a.ok);
	const advisory = initial.precheckOk
		? []
		: [
				"Partial · 仅保存选区。整分支仍有 " +
					initial.dispositions.unresolvedCount +
					" 条候选未处置、" +
					initial.t6Candidates.gaps.length +
					" 项缺口，保留待核对。",
			];
	expectSave(
		eligible(initial),
		"Review all branch candidates and resolve gaps from save_plan before writing.",
		"T6_INCOMPLETE",
	);
	const source = new Map<string, string | null>();
	function read(path: string) {
		const value = document(base, path, true);
		source.set(path, value);
		return value;
	}
	const json = read("state.json");
	const state: unknown = JSON.parse(json);
	expectSave(isPlainObject(state));
	const pos = record(state.position);
	expectSave(
		normalizePhaseNumber(pos.current_phase) === phase &&
			(!p.focusPlan || normalizePlanKey(pos.current_plan) === p.focusPlan),
		"Current focus changed.",
		"REVISION_CONFLICT",
	);
	expectSave(
		!p.preconditions.stateDigest || p.preconditions.stateDigest === sha256Hex(JSON.stringify(state)),
		"State digest changed.",
		"REVISION_CONFLICT",
	);
	const markdown = read("STATE.md");
	checkedMirror(state, markdown);
	const folder = phaseDirectories(base).find((f) => f.phaseId === phase);
	expectSave(folder, "Missing current phase.");
	const dir = join("phases", folder.dirName);
	const docs = phaseDocuments(base, folder);
	read(join(dir, ".physgo-phase.json"));
	const statusFile = join(dir, ".physgo-status.json");
	const status = read(statusFile);
	expectSave(
		docs.meta?.schema_version === 1 &&
			!docs.meta.archived &&
			!docs.meta.archive_ref &&
			!docs.status?.archive &&
			!docs.status?.archived &&
			record(docs.status?.phase_acceptance).accepted_by_user === false,
		"Archived, accepted or invalid phase.",
	);
	const session = record(docs.status?.session);
	expectSave(
		session.dirty === p.preconditions.dirty && session.revision === revision,
		"Session revision changed or already clean.",
		"REVISION_CONFLICT",
	);
	const judging = !!(p.assessments || p.contentReviews);
	const plan = normalizePlanKey(pos.current_plan);
	if (plan || context?.entries?.length || judging || p.close || p.phaseAcceptance !== undefined) {
		expectSave(docs.file && docs.valid && (!plan || docs.plans.get(plan)?.content), "Missing or invalid PLAN.");
		read(join(dir, docs.file));
	}
	const edits: ContentEdit[] = [];
	const add = (file: string, after: string) => {
		const before = source.get(file);
		expectSave(before !== undefined && Buffer.byteLength(after) <= 4 * 1024 * 1024, "Invalid or oversized target.");
		if (before !== after) edits.push({ file, before, after });
	};
	const lines = [`Phase ${phase} · revision ${revision}`, `PhysGo/state.json · ${sha256Hex(json)}`];
	const review = p.merge ? startReview(p.merge, state) : undefined;
	if (review || (p.state && Object.keys(p.state).length)) {
		// Do not round off numeric literals, discard duplicate fields or reorder a noncanonical state document.
		const compact = json.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : ""));
		expectSave(compact === JSON.stringify(state), "Ambiguous or lossy state serialization.", "STATE_INVALID");
		let next = markdown;
		if (review) {
			next = mergeRepository(state, markdown, review, phase, timestamp, setList);
			state._synced_at = timestamp;
			checkedMirror(state, next);
			lines.push(...review.lines, ...advisory);
		} else if (p.state) {
			for (const [key, items] of [
				["open_questions", p.state.openQuestions],
				["pending_todos", p.state.pendingTodos],
			] as const) {
				if (items !== undefined)
					lines.push(`Replace entire ${key} (previous values)`, JSON.stringify(state[key], null, 2));
			}
			// Apply gateway defaults only on projection, after calculating the canonical plan hash.
			if (isPlainObject(p.state.recordSession)) {
				lines.push("Session handoff · resume from PhysGo/CONTEXT.md");
			}
			next = updateState(state, markdown, p.state, phase, timestamp);
		}
		add("state.json", `${JSON.stringify(state, null, 2)}\n`);
		add("STATE.md", next);
	}
	const original = read("CONTEXT.md");
	let text = original;
	for (const entry of context?.entries ?? []) {
		expectSave(docs.plans.get(entry.plan)?.content, `Undeclared plan ${entry.plan}`);
		text = append(text, phase, entry.plan, entry.entry, timestamp.slice(0, 10)).after;
	}
	if (context?.overview !== undefined) text = overview(text, context.overview);
	const merged = review ? appendMerge(text, review, state, opId) : undefined;
	add("CONTEXT.md", merged?.content ?? text);
	const ledger = p.deficiencies ? ledgerProjection(base, p.deficiencies, timestamp.slice(0, 10)) : undefined;
	if (ledger) {
		// Deficiencies are outside the default review scope. A snapshot explicitly
		// freezing the ledger, however, cannot authorize a review of an edited copy.
		if (ledger.edits.length) {
			for (const review of p.contentReviews ?? []) {
				if (typeof review.snapshotId !== "string") continue;
				const { files } = loadSnapshot(base, review.snapshotId);
				expectSave(
					Array.isArray(files) && !files.some((f) => record(f).relpath === "PhysGo/DEFICIENCIES.md"),
					"Save would change a reviewed ledger.",
				);
			}
			for (const item of p.assessments ?? []) {
				for (const row of [item, ...(Array.isArray(item.criteria) ? item.criteria : [])]) {
					const evidence = record(row).evidence;
					expectSave(
						Array.isArray(evidence) &&
							!evidence.some((e) => typeof e === "string" && e.split("#")[0] === "PhysGo/DEFICIENCIES.md"),
						"Changing the ledger would invalidate assessment evidence.",
					);
				}
			}
		}
		source.set(ledgerFile, ledger.before);
		edits.push(...ledger.edits);
		lines.push(...ledger.lines);
	}
	const judged = judging
		? statusProjection({
				phase,
				docs,
				status,
				timestamp,
				allowRoot,
				assessments: p.assessments,
				contentReviews: p.contentReviews,
				planText: source.get(join(dir, docs.file!))!,
				overlay: new Map(edits.filter((e) => e.file !== ledgerFile).map((e) => [e.file, e.after])),
			})
		: undefined;
	const initialStatus = judged?.after ?? status;
	if (judged) add(statusFile, initialStatus);
	const beforeClose = edits.length;
	const finalization =
		p.close || p.phaseAcceptance !== undefined
			? projectFinalization(base, p, docs, initialStatus, timestamp, edits, allowRoot)
			: undefined;
	if (finalization) {
		lines.unshift(...finalization.lines);
		edits.push(...finalization.edits);
	}
	const prior = finalization?.after ?? initialStatus;
	const updatedRevision = finalization?.revision ?? judged?.revision ?? revision;
	const cleared = previewDirtyClear(prior, phase, updatedRevision);
	const beforeClear = edits.length;
	if (clearDirty) edits.push({ file: statusFile, before: prior, after: cleared.after });
	expectSave(edits.length > 0, "No changes to save.");
	lines.push(
		...edits.map((e) => `PhysGo/${e.file}`),
		JSON.stringify(p, null, 2),
		clearDirty
			? `Clear dirty after verification. Revision ${revision} → ${cleared.revision}`
			: finalization
				? "Keep the current dirty flag."
				: "Keep dirty. No new user acceptance.",
	);
	expectSave(Buffer.byteLength(lines.join("\n")) < 60000, "Preview too large. Split the save into smaller steps.");
	const digest = inputDigest({
		contentHash,
		source: [...source].map(([file, v]) => [file, v === null ? null : sha256Hex(v)]),
		targets: edits.map((e) => [e.file, sha256Hex(e.after)]),
		branch: initial.digest,
	});
	const stateHash = sha256Hex(edits.find((e) => e.file === "state.json")?.after ?? json);
	const recheck = (n: number) => {
		if (phaseDirectories(base).find((f) => f.phaseId === phase)?.dirName !== folder.dirName) return false;
		for (const filename of [`${phase}-PLAN.md`, "PLAN.md"])
			if (existsSync(join(base, dir, filename)) !== (docs.file === filename)) return false;
		if (judged && (!finalization?.journal || n <= beforeClose) && !judged.recheck()) return false;
		if (finalization && !finalization.recheck(Math.max(0, n - beforeClose))) return false;
		const written = [...new Map(edits.slice(0, n).map((e) => [e.file, e])).values()];
		for (const [file, prior] of source)
			if (
				(file === ledgerFile ? ledgerText(base) : document(base, file, true)) !==
				(written.find((e) => e.file === file)?.after ?? prior)
			)
				return false;
		const fresh = audit(n ? written : undefined);
		if (fresh.digest !== initial.digest || !eligible(fresh)) return false;
		if (n > 0 && !fresh.readback.ok) return false;
		if (n >= beforeClear)
			checkedMirror(record(JSON.parse(document(base, "state.json", true))), document(base, "STATE.md", true));
		return true;
	};
	return {
		stateHash,
		digest,
		recheck,
		edits,
		lines,
		...(review
			? { reviewSummary: [...review.lines, ...advisory] }
			: finalization &&
					p.close?.length === 1 &&
					p.phaseAcceptance === undefined &&
					!judging &&
					!p.context &&
					!p.deficiencies &&
					!p.state
				? {
						reviewSummary: [
							"验收计划 " + p.close[0]!.plan + " · " + p.close[0]!.summaryTitle,
							decisionExcerpt(p.close[0]!.summaryMd),
							"写入 SUMMARY，更新 CONTEXT，登记计划验收并使用本次审查快照。" +
								(clearDirty ? "同时清除未保存标记。" : ""),
							"阶段仍待单独确认。取消保留先前保存。",
						],
					}
				: {}),
		title: finalization ? `Save Work · Review decisions · Phase ${phase}` : `Review save_content · ${opId}`,
		closeJournal: finalization?.journal,
		beforeClose,
		result: {
			status: "committed",
			...(merged ? { mergeReceipt: merged.receipt } : {}),
			opId,
			contentHash,
			phase,
			dirtyCleared: clearDirty === true,
			revision: clearDirty ? cleared.revision : updatedRevision,
			...(ledger
				? { deficiencies: ledger.results, deficienciesWritten: ledger.results.filter((e) => !e.duplicate).length }
				: {}),
			assessmentsWritten: p.assessments?.length ?? 0,
			contentReviewsWritten: p.contentReviews?.length ?? 0,
			stateChanged: edits.some((e) => e.file === "state.json"),
			t6: {
				complete: initial.precheckOk,
				...(!initial.precheckOk
					? {
							scope: "selection",
							closureAllowed: false,
							unresolvedCount: initial.dispositions.unresolvedCount,
							blockers: initial.blockers.filter((b) => b.code !== "readback-not-performed"),
						}
					: {}),
				readback: { performed: true, ok: true },
				candidateCounts: initial.candidateCounts,
				digest: initial.digest,
			},
			acceptanceChanged: !!finalization?.closedPlans.length || p.phaseAcceptance === true,
			...(finalization ? { closedPlans: finalization.closedPlans, phaseAcceptance: p.phaseAcceptance } : {}),
		},
	};
}
