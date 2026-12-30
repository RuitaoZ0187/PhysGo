// Headless web-research feature: explicit config, guarded web tools, default public.

import type { Feature, FeatureContext, ToolContent, ToolRegistration, ToolResult } from "@physgo/contracts";
import { cloneWebConfig, loadWebConfig, validateWebConfig } from "./config.ts";
import { createResearchTools } from "./research-tools.ts";
import {
	createWebServices,
	type WebApproval,
	type WebApprovalBinding,
	type WebAuthorizationContext,
	type WebConfig,
	type WebDnsResolve,
	type WebFetchLike,
} from "./web.ts";

export const WEB_RESEARCH_FEATURE_ID = "web-research";

export interface BashToolOutcomeLike {
	readonly isError?: boolean;
	readonly result?: {
		readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
		readonly structuredContent?: unknown;
	};
}

export type WebResearchBashExecutor = (
	name: "bash",
	args: unknown,
	options?: { readonly signal?: AbortSignal },
) => Promise<BashToolOutcomeLike>;

export interface WebResearchFeatureOptions {
	/** Explicit agent directory for config and staging; never defaults to the real user home. */
	agentDir: string;
	/** Explicit workspace for the default staging location (<workspace>/.tmp/web-research) and staging containment. */
	workspace?: string;
	/** Explicit offline override: force policy mode=off and expose no tools (zero network). */
	offline?: boolean;
	/** Injected nested bash executor for PDF text extraction (runtime port pending). */
	bashExecutor?: WebResearchBashExecutor;
	/** Test seams for offline transport/DNS. */
	fetchImpl?: WebFetchLike;
	dnsResolve?: WebDnsResolve;
	/** Optional config override; still validated against agentDir before use. */
	config?: WebConfig;
	/** Approval seam for mode=ask (never accepted from tool params). */
	approvalProvider?: (ctx: WebAuthorizationContext) => WebApproval | null | Promise<WebApproval | null>;
	approvalBinding?: () => WebApprovalBinding | null;
}

export interface WebResearchFeature extends Feature {
	readonly warnings: readonly string[];
	readonly plannedToolNames: readonly string[];
	readonly services?: ReturnType<typeof createWebServices>;
}

interface LegacyResearchTool extends Pick<ToolRegistration, "promptSnippet" | "promptGuidelines"> {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	executionMode?: "sequential" | "parallel";
	execute(
		callId: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<{
		content?: ReadonlyArray<{ type?: string; text?: string }>;
		details?: unknown;
		isError?: boolean;
	}>;
}

function normalizeToolResult(toolName: string, raw: unknown): ToolResult {
	if (!raw || typeof raw !== "object") {
		throw new Error(`[tool:INVALID_RESULT] web tool "${toolName}" returned an invalid result`);
	}
	const record = raw as { content?: unknown; details?: unknown; isError?: unknown };
	if (!Array.isArray(record.content)) {
		throw new Error(`[tool:INVALID_RESULT] web tool "${toolName}" returned invalid content`);
	}
	const content: ToolContent[] = record.content.map((block) => {
		if (!block || typeof block !== "object") {
			throw new Error(`[tool:INVALID_RESULT] web tool "${toolName}" returned a non-object content block`);
		}
		const typed = block as { type?: unknown; text?: unknown };
		if (typed.type !== "text" || typeof typed.text !== "string") {
			throw new Error(`[tool:INVALID_RESULT] web tool "${toolName}" returned non-text content`);
		}
		return { type: "text", text: typed.text };
	});
	return {
		content,
		...(record.details === undefined ? {} : { details: record.details }),
		...(record.isError === true ? { isError: true } : {}),
	};
}

export function createWebResearchFeature(options: WebResearchFeatureOptions): WebResearchFeature {
	const warnings: string[] = [];
	const loaded =
		options.config === undefined
			? loadWebConfig(
					options.agentDir,
					undefined,
					options.workspace === undefined ? {} : { workspace: options.workspace },
				)
			: { config: options.config, warnings: [] as string[] };
	warnings.push(...loaded.warnings);

	let publicResearch: ReturnType<typeof createWebServices> | undefined;
	const plannedToolNames: string[] = [];
	let tools: LegacyResearchTool[] = [];
	let effectiveConfig: WebConfig = { policy: { mode: "off" } };
	if (loaded.warnings.length === 0) {
		let candidate = loaded.config;
		if (options.approvalProvider !== undefined) {
			candidate = { ...candidate, approvalProvider: options.approvalProvider };
		}
		if (options.approvalBinding !== undefined) {
			candidate = { ...candidate, approvalBinding: options.approvalBinding };
		}
		const validationError =
			options.config === undefined ? undefined : validateWebConfig(candidate, options.agentDir, options.workspace);
		if (validationError !== undefined) {
			warnings.push(`Web research configuration rejected (fail-closed): ${validationError}`);
		} else {
			effectiveConfig = cloneWebConfig(candidate, options.agentDir, options.workspace);
			if (options.offline === true) {
				effectiveConfig = {
					...effectiveConfig,
					policy: { mode: "off" },
				};
			}
		}
	}
	try {
		const services = createWebServices({
			config: effectiveConfig,
			...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
			...(options.dnsResolve === undefined ? {} : { dnsResolve: options.dnsResolve }),
		});
		if (services.policy.mode !== "off") {
			const allTools = createResearchTools(services, {
				maxSearchLimit: effectiveConfig.limits?.maxSearchLimit,
			}) as LegacyResearchTool[];
			publicResearch = services;
			tools = allTools;
			plannedToolNames.push(...tools.map((tool) => tool.name));
		}
	} catch (error) {
		warnings.push(
			`Web research configuration rejected (fail-closed): ${error instanceof Error ? error.message : String(error)}`,
		);
		tools = [];
	}

	const feature: WebResearchFeature = {
		id: WEB_RESEARCH_FEATURE_ID,
		...(publicResearch ? { services: publicResearch } : {}),
		warnings,
		plannedToolNames,
		register(context: FeatureContext): void {
			for (const legacy of tools) {
				const registration: ToolRegistration = {
					name: legacy.name,
					label: legacy.label ?? legacy.name,
					description: legacy.description,
					promptSnippet: legacy.promptSnippet,
					promptGuidelines: legacy.promptGuidelines,
					parameters: legacy.parameters,
					...(legacy.executionMode === undefined ? {} : { executionMode: legacy.executionMode }),
					execute: async (execContext, input) => {
						const legacyContext = {
							cwd: execContext.cwd,
							signal: execContext.signal,
							...(options.bashExecutor === undefined
								? {}
								: {
										executeTool: (name: string, args: unknown, toolOptions?: { signal?: AbortSignal }) =>
											options.bashExecutor?.(name as "bash", args, {
												signal: toolOptions?.signal ?? execContext.signal,
											}),
									}),
						};
						const raw = await legacy.execute(
							execContext.toolCallId,
							input,
							execContext.signal,
							undefined,
							legacyContext,
						);
						return normalizeToolResult(legacy.name, raw);
					},
				};
				context.tools.register(registration);
			}
		},
	};
	return feature;
}
