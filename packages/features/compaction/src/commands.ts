import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { CommandContext, CompactionLockPort, DecisionPort } from "@physgo/contracts";
import { applyCardPlan } from "./card-apply.ts";
import { dryRunCardPlan } from "./card-plan.ts";
import {
	getCompactionConfigPath,
	loadCompactionConfig,
	readCompactionConfigRawSnapshot,
	writeCompactionMode,
} from "./config.ts";
import { formatCompactionDiagnostics } from "./diagnostics.ts";
import { formatSaveWorkPreflight } from "./workflow-preflight.ts";

export interface NativeCompactionCommands {
	readonly lock: CompactionLockPort;
	compact(focus?: string): Promise<void>;
	setMode(mode: string): void;
	canAuto(): boolean;
	state(): {
		idle: boolean;
		auto: boolean;
		contextWindow?: number;
		reserveTokens?: number;
		keepRecentTokens?: number;
		usage?: unknown;
		manager: {
			getSessionId(): string;
			getLeafId(): string | null;
			getBranch(): unknown;
			buildSessionProjection(): unknown;
		};
	};
}
const safe = (value: string) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, " ").slice(0, 3900);
function formatConfigSummary(loaded: ReturnType<typeof loadCompactionConfig>): string {
	const config = loaded.config;
	const lines = [
		`compaction mode: ${config.mode}`,
		`handled reasons: ${config.handledReasons.length > 0 ? config.handledReasons.join(",") : "(none; disabled)"}`,
		`config file: ${loaded.filePath ?? "?"}${loaded.missing ? " (missing; default auto)" : ""}`,
		`adapter: enableSegmented=${config.adapter.enableSegmented} includeThinking=${config.adapter.includeThinking} allowSplitTurn=${config.adapter.allowSplitTurn} timeoutMs=${config.adapter.timeoutMs} maxOutputTokens=${config.adapter.maxOutputTokens} maxRepairAttempts=${config.adapter.maxRepairAttempts} toolReliefFraction=${config.adapter.toolReliefFraction ?? 0.65} pressureFraction=${config.adapter.pressureFraction ?? 0.8}`,
	];
	for (const warning of loaded.warnings) lines.push(`config warning: ${warning}`);
	return lines.join("\n");
}

function configState(agentDir: string) {
	const filePath = getCompactionConfigPath(agentDir);
	const file = lstatSync(filePath, { throwIfNoEntry: false });
	if (file && (!file.isFile() || file.nlink !== 1)) throw Error("Unsafe compaction config file.");
	const loaded = loadCompactionConfig({ filePath });
	const snapshot = readCompactionConfigRawSnapshot({ filePath });
	return { filePath, loaded, snapshot };
}
export function createCompactionCommands(agentDir: string, decisions: DecisionPort, native?: NativeCompactionCommands) {
	let pending:
		| { plan: ReturnType<typeof dryRunCardPlan>; text: string; sessionId: string; generation: number }
		| undefined;
	function status(state = native?.state()) {
		const { loaded } = configState(agentDir);
		return `Compaction mode=${loaded.config.mode} · auto=${state?.auto ?? "unknown"}${loaded.warnings.length ? " · configuration warning" : ""}`;
	}
	function diagnostics(generation: number) {
		const state = native?.state();
		const summary = status(state);
		if (!state) return summary;
		const { loaded } = configState(agentDir);
		return safe(
			`${summary}\n${formatCompactionDiagnostics({
				...state,
				generation,
				pressureFraction: loaded.config.adapter.pressureFraction,
				toolReliefFraction: loaded.config.adapter.toolReliefFraction,
			})}`,
		);
	}
	async function handle(args: string, cmd: CommandContext) {
		const { session, signal } = cmd;
		const sessionId = session.id,
			generation = session.generation;
		const current = () => !signal.aborted && session.id === sessionId && session.generation === generation;
		const note = (s: string, level: "info" | "warning" | "error" = "info") => {
			if (current()) cmd.notify(safe(s), level);
		};
		async function confirm(title: string, body: string) {
			if (cmd.origin !== "direct-human" || !current()) return false;
			const requestId = randomUUID();
			const answer = await decisions.request({ kind: "confirm", title, body: safe(body), requestId });
			return current() && answer.requestId === requestId && answer.action === "approve";
		}
		if (args === "config" || args === "config status") {
			const { loaded } = configState(agentDir);
			note(
				`Compaction config (read-only)\n${formatConfigSummary(loaded)}\n${status()}`,
				loaded.warnings.length ? "warning" : "info",
			);
			return;
		}
		if (args === "preflight") {
			note(formatSaveWorkPreflight(session.getBranch()));
			return;
		}
		if (cmd.origin !== "direct-human") throw Error("A direct human command is required.");
		const mode = /^config\s+mode\s+(off|manual|auto)$/.exec(args)?.[1];
		if (mode) {
			const { loaded, filePath, snapshot } = configState(agentDir);
			if (!snapshot.ok || loaded.warnings.length)
				throw Error("Cannot safely update compaction.json. Check the existing configuration.");
			if (mode === "auto" && native && !native.canAuto())
				throw Error("Automatic compaction is disabled by the host.");
			if (
				!(await confirm(
					"Update compaction mode?",
					`compaction.json · ${loaded.config.mode} → ${mode}. 这会保存压缩模式，不会立即压缩。自动模式允许当前模型在达到阈值或上下文溢出时生成检查点。`,
				))
			)
				return note("Config update cancelled.");
			configState(agentDir);
			const saved = writeCompactionMode({
				filePath,
				mode,
				expectedSnapshot: { exists: snapshot.exists, text: snapshot.text },
			});
			if (!saved.ok) throw Error(`Config update refused · ${saved.reason ?? "configuration changed"}`);
			native?.setMode(mode);
			note(status());
			return;
		}
		if (!native) throw Error("Native compaction host unavailable.");
		const state = native.state();
		const sm = state.manager;
		const leaf = sm.getLeafId();
		const idle = () => {
			if (!current() || sm.getSessionId() !== sessionId || sm.getLeafId() !== leaf) return false;
			const now = native.state();
			return now.idle && sm === now.manager;
		};
		if (args === "card" || args === "card preview") {
			pending = undefined;
			const plan = dryRunCardPlan({
				sessionId,
				leafId: leaf,
				generation,
				capturedAt: Date.now(),
				contextWindow: state.contextWindow,
				reserveTokens: state.reserveTokens,
				branchEntries: sm.getBranch(),
				projection: sm.buildSessionProjection(),
				busy: !idle(),
			});
			const eligible = plan.eligible === true && plan.plan?.length > 0;
			const items = plan.plan ?? [];
			const text = [
				`Card preview · eligible=${eligible} · targets=${items.length} · estimated savings ${plan.totals?.savedTokens ?? 0} tokens`,
				...items
					.slice(0, 12)
					.map(
						(item: { entryId: string; toolName: string; savedTokens: number }) =>
							`${item.entryId} · ${item.toolName} · ${item.savedTokens} tokens`,
					),
				eligible
					? "Original history stays available through session_recall. Use /compaction card confirm to apply."
					: `No eligible cards · ${plan.reasons?.join(", ") || "recent results protected"}`,
			].join("\n");
			if (eligible) pending = { plan, text, sessionId, generation };
			note(text);
			return;
		}
		if (args === "card apply" || args === "card confirm") {
			const entry = pending;
			pending = undefined;
			if (configState(agentDir).loaded.config.mode === "off")
				return note("Compaction is disabled (mode=off). Context cards were not applied.", "warning");
			if (!entry || entry.sessionId !== sessionId || entry.generation !== generation)
				throw Error("No pending card preview. Run /compaction card first.");
			if (
				!(await confirm(
					"Apply context cards?",
					`将选中的工具结果折叠为卡片，完整记录仍可用 session_recall 回查。\n${entry.text}`,
				))
			)
				return note("Card update cancelled.");
			const transaction = { sessionId, generation, cwd: session.cwd, reason: "manual" as const };
			if (!idle()) throw Error("Session changed or busy. Preview again.");
			await native.lock.acquire(transaction);
			let message: string;
			let ok = false;
			try {
				if (!idle() || configState(agentDir).loaded.config.mode === "off")
					throw Error("Session or mode changed before card apply.");
				const result = applyCardPlan({
					plan: entry.plan,
					options: entry.plan.plannerOptions ?? {},
					sessionManager: sm,
					confirm: true,
					generation,
				});
				ok = result.ok === true;
				message = ok
					? `Applied ${result.writtenEntryIds.length} context cards. Original history retained.`
					: `Card update ${result.outcomeUnknown ? "outcome unknown" : result.partial ? "partially applied" : "refused"} · ${result.reason ?? "unavailable"}. Inspect the session before retrying.`;
			} finally {
				await native.lock.release(transaction);
			}
			note(message, ok ? "info" : "warning");
			return;
		}
		if (/^preview(?:\s|$)/.test(args)) {
			const { loaded, snapshot } = configState(agentDir);
			if (!snapshot.ok || loaded.warnings.length) throw Error("Preview unavailable · check /compaction config.");
			if (loaded.config.mode === "off")
				return note(
					"Compaction is disabled (mode=off). Use /compaction config mode manual or auto to enable Working Checkpoint. No compaction was triggered.",
					"warning",
				);
			const focus = args.replace(/^preview(?:\s+--confirm(?=\s|$))?/, "").trim();
			if (focus.length > 1200 || focus.startsWith("--"))
				throw Error("Use /compaction preview [--confirm] [focus up to 1200 characters].");
			if (!idle()) throw Error("Compaction unavailable while the session is busy.");
			const body = [
				formatConfigSummary(loaded),
				loaded.config.mode === "manual"
					? "Manual only · threshold and overflow cannot trigger compaction"
					: "Manual and automatic thresholds enabled",
				"预览不写入。提交前会核对分支、等待中的工具和预计节省的空间。",
				status(state),
				formatCompactionDiagnostics({
					...state,
					generation,
					pressureFraction: loaded.config.adapter.pressureFraction,
					toolReliefFraction: loaded.config.adapter.toolReliefFraction,
				}),
				`Focus · ${focus || "none"}`,
				"确认后，当前模型将压缩对话并保留原始记录。这不会保存项目。",
			].join("\n");
			note(body);
			if (!(await confirm("Run compaction?", body))) return note("Compaction preview cancelled.");
			const after = configState(agentDir).snapshot;
			if (!idle() || !after.ok || after.text !== snapshot.text)
				throw Error("Session or configuration changed. Preview again.");
			pending = undefined;
			await native.compact(focus || undefined);
			note("Working Checkpoint completed.");
			return;
		}
		throw Error(
			"Usage: /compaction [status|preflight|preview [--confirm] [focus]|card [preview|confirm|apply]|config [status|mode off|manual|auto]|lock [status|clear]]",
		);
	}
	return { status, diagnostics, handle };
}
