// Shared prepared-operation shape and verified apply helper for manuscript op.

import {
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import { fail, failFromError } from "../result.ts";

import { withProjectLock } from "../storage/index.ts";

import type { ManuscriptContext } from "./paths.ts";

export interface ManuscriptPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
}

export interface PreparedManuscriptOperation {
	readonly preview: ManuscriptPreview;
	readonly confirmExtra?: string;
	readonly apply: (confirm: ConfirmBinding, actor: WorkflowActor) => Promise<WorkflowResult<unknown>>;
}

export interface BuiltOperation<TPlan> {
	readonly preview: ManuscriptPreview;
	readonly confirmExtra?: string;
	readonly plan: TPlan;
}

function validateConfirmBinding(confirm: unknown): ConfirmBinding {
	if (typeof confirm !== "object" || confirm === null || Array.isArray(confirm)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "manuscript apply requires confirmation binding");
	}
	const raw = confirm as Record<string, unknown>;
	if (
		typeof raw.previewDigest !== "string" ||
		raw.previewDigest.length === 0 ||
		typeof raw.baseStateHash !== "string" ||
		raw.baseStateHash.length === 0
	) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation binding is malformed");
	}
	return { previewDigest: raw.previewDigest, baseStateHash: raw.baseStateHash };
}

function validateActor(actor: unknown): WorkflowActor {
	if (!isWorkflowActor(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", "manuscript apply requires a valid workflow actor", {
			field: "actor",
		});
	}
	if (actor.kind === "ai") {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"manuscript apply requires a user or owner actor; ai is not allowed",
			{ field: "actor" },
		);
	}
	return actor;
}

export function makePreparedOperation<TPlan>(
	ctx: ManuscriptContext,
	action: string,
	build: () => BuiltOperation<TPlan>,
	perform: (plan: TPlan) => WorkflowResult<unknown> | Promise<WorkflowResult<unknown>>,
): PreparedManuscriptOperation {
	const built = build();
	return {
		preview: built.preview,
		...(built.confirmExtra !== undefined ? { confirmExtra: built.confirmExtra } : {}),
		apply: async (confirm, actor) => {
			try {
				const binding = validateConfirmBinding(confirm);
				validateActor(actor);
				return await withProjectLock(
					ctx.storage,
					`manuscript.${action}`,
					async () => {
						const fresh = build();
						if (
							binding.previewDigest !== fresh.preview.previewDigest ||
							binding.baseStateHash !== fresh.preview.baseStateHash
						) {
							return fail<unknown>(
								"CONFLICT",
								"files changed before apply; preview digest/baseStateHash mismatch (zero writes)",
								{
									expectedPreviewDigest: binding.previewDigest,
									currentPreviewDigest: fresh.preview.previewDigest,
									expectedBaseStateHash: binding.baseStateHash,
									currentBaseStateHash: fresh.preview.baseStateHash,
								},
							);
						}
						return await perform(fresh.plan);
					},
					{ clock: ctx.clock },
				);
			} catch (error) {
				if (error instanceof WorkflowOperationError && error.details?.partialFailure === true) {
					return {
						ok: false,
						outcome: "unknown",
						error: {
							code: error.code,
							message: error.message,
							...(error.details ? { details: error.details } : {}),
						},
					};
				}
				return failFromError(error);
			}
		},
	};
}
