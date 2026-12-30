import assert from "node:assert/strict";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { renderWorkingCheckpoint } from "@physgo/compaction";

export function buildCheckpointFromPrompt(prompt: string, tag = "synthetic measurement"): string {
	const metadata = /## Host metadata[^\n]*\n+```json\s*([\s\S]*?)```/.exec(prompt);
	assert.ok(metadata, "missing checkpoint host metadata");
	const meta = JSON.parse(metadata[1]!);
	const anchors = [
		...new Set<string>(meta.sourceRanges.map((range: { startSeq: number }) => `seq:${range.startSeq}`)),
	];
	assert.ok(anchors.length > 0);
	return renderWorkingCheckpoint({
		...meta,
		uncovered: meta.uncovered ?? [],
		toVerify: meta.toVerify ?? [],
		sections: {
			goalAndConstraints: [{ kind: "user_requirement", text: "Preserve original calibration values.", anchors }],
			state: [{ kind: "completed", text: `Measurement recorded: ${tag}`, anchors: [] }],
			decisions: [{ kind: "decision", text: "Check raw records before use.", anchors }],
			reasoningAndAssumptions: [{ kind: "assumption", text: "No inferred values.", anchors: [] }],
			attemptedAndRejected: (() => {
				const withdraw = /WITHDRAW_FACT:\s*([^\n]+)/.exec(prompt);
				if (withdraw) {
					return [
						{
							kind: "superseded_decision" as const,
							text: `Withdrawn during background preparation: ${withdraw[1]!.trim().slice(0, 240)}`,
							anchors,
						},
					];
				}
				return [{ kind: "attempted" as const, text: "Reviewed the historical measurements.", anchors: [] }];
			})(),
			evidenceAndArtifacts: (() => {
				const quote = /QUOTE_ANCHOR:\s*([^\n]+)/.exec(prompt);
				return [
					{ kind: "evidence" as const, text: "Raw branch retained for verification.", anchors },
					...(quote
						? [
								{
									kind: "reference" as const,
									text: `Explicit reference carried: ${quote[1]!.trim().slice(0, 200)}`,
									anchors,
								},
							]
						: []),
				];
			})(),
			openQuestionsAndNextSteps: [{ kind: "next_step", text: "Continue from the retained tail.", anchors: [] }],
			rawAnchors: anchors,
		},
	});
}
export const legacySentinel = "UNEXPECTED_PI_SUMMARY";
export async function createCheckpointModel(tag?: string) {
	const provider = fauxProvider({
		models: [
			{ id: "checkpoint-current", contextWindow: 200_000, maxTokens: 16384 },
			{ id: "checkpoint-next", contextWindow: 64_000, maxTokens: 16384 },
		],
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(provider.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "checkpoint-current");
	const model2 = modelRuntime.getModel("faux", "checkpoint-next");
	assert.ok(model);
	assert.ok(model2);
	const checkpointPrompts: string[] = [],
		legacyCalls: string[] = [];
	const respond: FauxResponseFactory = (context, _options, _state, current) => {
		assert.ok(current.id === model.id || current.id === model2.id);
		const prompt = context.messages
			.filter((m) => m.role === "user")
			.map((m) =>
				typeof m.content === "string"
					? m.content
					: m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
			)
			.join("\n");
		if (prompt.includes("## Host metadata")) {
			checkpointPrompts.push(prompt);
			return fauxAssistantMessage(buildCheckpointFromPrompt(prompt, tag ?? `round ${checkpointPrompts.length}`));
		}
		if (/<conversation>|## Progress So Far|## Constraints & Preferences/.test(prompt)) {
			legacyCalls.push(current.id);
			throw new Error(legacySentinel);
		}
		throw new Error("Unrecognized compaction model request");
	};
	return { provider, modelRuntime, model, model2, respond, legacyCalls, checkpointPrompts };
}
