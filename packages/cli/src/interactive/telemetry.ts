// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

type MessageStartEvent = Extract<AgentSessionEvent, { type: "message_start" }>;
type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;

import { finiteOrZero } from "./utils.ts";

// Live TPS is the rate over this trailing window, so it tracks current speed.
const LIVE_TPS_WINDOW_MS = 2000;
// CJK/kana/hangul/fullwidth: roughly one token per character in common tokenizers.
const CJK_CHARS = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

type AgentMessage = MessageStartEvent["message"];
type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

interface MessageTiming {
	/** Cumulative estimate per delta; keeps one sample before the window as baseline. */
	samples: { ms: number; tokens: number }[];
}

interface TurnTiming {
	startMs: number;
	currentMessage: MessageTiming | null;
	generationMs: number;
	outputTokens: number;
}

interface TurnTpsSample {
	tps: number | null;
	outputTokens: number;
	generationMs: number;
}

/** Public footer telemetry: only TPS survives in the trimmed PhysGo fork. */
export interface TurnTelemetry {
	tps: number | null;
}

export interface LiveTps {
	tps: number;
	/** True between messages, when the value is the previous message's last rate. */
	stale: boolean;
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant";
}

/** ~4 chars/token for Latin text and code, ~1 token per CJK character. */
export function estimateDeltaTokens(delta: string): number {
	const cjk = delta.match(CJK_CHARS)?.length ?? 0;
	return cjk + (delta.length - cjk) / 4;
}

function round(value: number, decimals: number): number {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
}

export class TurnTelemetryTracker {
	private readonly now: () => number;
	private turn: TurnTiming | undefined;
	private agentStartMs: number | null = null;
	private agentTurns: TurnTpsSample[] = [];
	private lastLiveTps: number | null = null;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	/**
	 * Estimated output rate of the streaming message over the trailing window.
	 * Between messages of a run the last rate is kept as `stale`.
	 */
	getLiveTps(): LiveTps | null {
		const tps = this.windowTps();
		if (tps !== null) return { tps, stale: false };
		return this.lastLiveTps === null ? null : { tps: this.lastLiveTps, stale: true };
	}

	private windowTps(): number | null {
		const samples = this.turn?.currentMessage?.samples;
		if (!samples || samples.length < 2) return null;
		const first = samples[0]!;
		const now = this.now();
		// Samples are only pruned on new deltas, so a stall longer than the window means no recent output.
		if (now - samples.at(-1)!.ms >= LIVE_TPS_WINDOW_MS) return 0;
		const elapsedMs = now - first.ms;
		if (elapsedMs <= 0) return null;
		return round((samples.at(-1)!.tokens - first.tokens) / (elapsedMs / 1000), 1);
	}

	handle(event: AgentSessionEvent): TurnTelemetry | undefined {
		switch (event.type) {
			case "agent_start":
				if (this.agentStartMs === null) {
					this.agentStartMs = this.now();
					this.agentTurns = [];
					this.lastLiveTps = null;
				}
				return;
			case "agent_settled":
				return this.endAgent();
			case "turn_start":
				this.startTurn();
				return;
			case "message_start":
				this.startMessage(event.message);
				return;
			case "message_update":
				this.updateMessage(event);
				return;
			case "message_end":
				this.endMessage(event.message);
				return;
			case "tool_execution_start":
				return;
			case "turn_end":
				return this.endTurnAndCollect();
		}
	}

	private startTurn(): void {
		this.turn = {
			startMs: this.now(),
			currentMessage: null,
			generationMs: 0,
			outputTokens: 0,
		};
	}

	private startMessage(message: AgentMessage): void {
		if (!this.turn || !isAssistantMessage(message)) return;
		this.turn.currentMessage = { samples: [] };
	}

	private updateMessage(event: MessageUpdateEvent): void {
		const turn = this.turn;
		const current = turn?.currentMessage;
		const streamEvent = event.assistantMessageEvent;
		if (
			streamEvent.type !== "text_delta" &&
			streamEvent.type !== "thinking_delta" &&
			streamEvent.type !== "toolcall_delta"
		)
			return;
		if (streamEvent.delta.length === 0) return;
		const message = event.message;
		if (!turn || !current || !isAssistantMessage(message)) return;

		const now = this.now();
		const previous = current.samples.at(-1);
		const tokens = (previous?.tokens ?? 0) + estimateDeltaTokens(streamEvent.delta);
		const samples = current.samples;
		samples.push({ ms: now, tokens });
		while (samples.length > 2 && samples[1]!.ms <= now - LIVE_TPS_WINDOW_MS) samples.shift();
	}

	private endMessage(message: AgentMessage): void {
		const turn = this.turn;
		if (!turn || !isAssistantMessage(message)) return;
		const current = turn.currentMessage;
		if (!current) return;
		const endMs = this.now();
		turn.generationMs = endMs - turn.startMs;
		turn.outputTokens += finiteOrZero(message.usage?.output);
		this.lastLiveTps = this.windowTps() ?? this.lastLiveTps;
		turn.currentMessage = null;
	}

	private endTurnAndCollect(): TurnTelemetry | undefined {
		const sample = this.endTurn();
		if (sample && this.agentStartMs !== null) this.agentTurns.push(sample);
		return sample ? { tps: sample.tps } : undefined;
	}

	private endTurn(): TurnTpsSample | undefined {
		const turn = this.turn;
		this.turn = undefined;
		if (!turn || turn.outputTokens <= 0 || turn.generationMs <= 0) return undefined;
		const tps = round(turn.outputTokens / (turn.generationMs / 1000), 1);
		return { tps, outputTokens: turn.outputTokens, generationMs: turn.generationMs };
	}

	private endAgent(): TurnTelemetry | undefined {
		const turns = this.agentTurns;
		this.agentStartMs = null;
		this.agentTurns = [];
		this.lastLiveTps = null;
		if (turns.length === 0) return undefined;
		const outputTokens = turns.reduce((sum, turn) => sum + turn.outputTokens, 0);
		const generationMs = turns.reduce((sum, turn) => sum + turn.generationMs, 0);
		return {
			tps: outputTokens > 0 && generationMs > 0 ? round(outputTokens / (generationMs / 1000), 1) : null,
		};
	}
}
