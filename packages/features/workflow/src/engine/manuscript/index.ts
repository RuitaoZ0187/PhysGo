// Manuscript/TeX engine entry: action dispatch + read-only inspect.

import type { HostProcessPort } from "../contracts/connectors.ts";

import type { ClockPort } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import { prepareCompile, prepareRender, type TexCompileConfig } from "./compile.ts";

import { isManuscriptAction, MANUSCRIPT_ACTIONS } from "./constants.ts";

import { createManuscriptContext } from "./paths.ts";

import type { PreparedManuscriptOperation } from "./prepared.ts";

import { inspectManuscript, prepareBackup, prepareExportBib, prepareInitProject, prepareRestore } from "./project.ts";

import { prepareReview } from "./review.ts";

import { prepareTranslate, prepareTranslateCheck } from "./translation.ts";

import { prepareWriteBrief, prepareWriteDraft, prepareWriteSection } from "./writing.ts";

export interface ManuscriptOperationOptions {
	readonly texConfig?: TexCompileConfig;
	readonly processPort?: HostProcessPort;
}

export interface PrepareManuscriptInput {
	readonly projectRoot: string;
	readonly payload: Record<string, unknown>;
	readonly clock: ClockPort;
	readonly options?: ManuscriptOperationOptions;
}

export function prepareManuscriptOperation(input: PrepareManuscriptInput): PreparedManuscriptOperation {
	const action = input.payload.action;
	if (!isManuscriptAction(action)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`manuscript.action must be one of ${MANUSCRIPT_ACTIONS.join("|")}`,
			{ field: "action" },
		);
	}
	const ctx = createManuscriptContext(input.projectRoot, input.clock);
	switch (action) {
		case "init_project":
			return prepareInitProject(ctx, input.payload);
		case "write_brief":
			return prepareWriteBrief(ctx, input.payload);
		case "write_draft":
			return prepareWriteDraft(ctx, input.payload);
		case "write_section":
			return prepareWriteSection(ctx, input.payload);
		case "review":
			return prepareReview(ctx, input.payload);
		case "translate":
			return prepareTranslate(ctx, input.payload);
		case "translate_check":
			return prepareTranslateCheck(ctx, input.payload);
		case "render":
			return prepareRender(ctx, input.payload, {
				texConfig: input.options?.texConfig ?? { enabled: false },
				processPort: input.options?.processPort,
			});
		case "compile":
			return prepareCompile(ctx, input.payload, {
				texConfig: input.options?.texConfig ?? { enabled: false },
				processPort: input.options?.processPort,
			});
		case "backup":
			return prepareBackup(ctx, input.payload);
		case "restore":
			return prepareRestore(ctx, input.payload);
		case "export_bib":
			return prepareExportBib(ctx, input.payload);
	}
}

export interface InspectManuscriptInput {
	readonly projectRoot: string;
	readonly clock: ClockPort;
	readonly limit?: number;
	readonly texConfig?: TexCompileConfig;
	readonly texPortAvailable?: boolean;
}

export function inspectManuscriptTargetData(input: InspectManuscriptInput): Record<string, unknown> {
	const ctx = createManuscriptContext(input.projectRoot, input.clock);
	return inspectManuscript(ctx, {
		...(input.limit !== undefined ? { limit: input.limit } : {}),
		...(input.texConfig !== undefined ? { texConfig: input.texConfig } : {}),
		...(input.texPortAvailable !== undefined ? { texPortAvailable: input.texPortAvailable } : {}),
	});
}
