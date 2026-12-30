import { FLAT_READ_FIELDS } from "../flat-read.ts";
import { FLAT_APPLY_FIELDS } from "../flat-write.ts";
import { LOCAL_ACTIONS, LOCAL_OPS } from "../tool-schema.ts";
// Central dispatch for Full v2 extended read/apply ops.
// Each lane owns its domain handler; this file only routes by op/target.
// Wave 0 freezes the routes so lanes can develop independently.

import {
	CAPABILITY_GROUP_IDS,
	CAPABILITY_GROUPS,
	CAPABILITY_REGISTRY_VERSION,
	LEGACY_SKILL_ALIASES,
} from "../../engine/contracts/capabilities.ts";

import { WORKFLOW_COMMAND_NAMES } from "../../engine/contracts/commands.ts";

import type { WorkflowResult } from "../../engine/contracts/ports.ts";

import { fail } from "../../engine/result.ts";

import { APPLY_OPS, READ_OPS } from "../contract.ts";

import { runAuditOp } from "./audit.ts";

import { inspectCodeTarget, prepareCodeApply } from "./code.ts";

import { inspectConnectorTarget, prepareConnectorApply } from "./connector.ts";

import { inspectDerivationTarget, prepareDerivationApply } from "./derivation.ts";

import { inspectLiteratureTarget, prepareLiteratureApply } from "./literature.ts";

import { inspectMaintainTarget, prepareMaintainApply } from "./maintain.ts";

import { inspectManuscriptTarget, prepareManuscriptApply } from "./manuscript.ts";

import { prepareReviewApply } from "./review.ts";

import { inspectRunPlanTarget, prepareRunPlanApply } from "./run-plan.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

const EXTENDED_INSPECT_TARGETS = new Set([
	"capabilities",
	"connectors",
	"manuscript",
	"literature",
	"derivation",
	"code",
	"run-plan",
	"conventions",
	"deficiencies",
	"reminders",
	"profile",
]);

export function isExtendedInspectTarget(target: string): boolean {
	return EXTENDED_INSPECT_TARGETS.has(target);
}

export async function dispatchExtendedRead(op: string, input: HostOpInput): Promise<WorkflowResult<unknown> | null> {
	if (op === "audit") return runAuditOp(input);
	if (op !== "inspect") return null;
	const target = String(input.payload.target ?? "");
	if (!EXTENDED_INSPECT_TARGETS.has(target)) return null;
	switch (target) {
		case "capabilities":
			return okCapabilities(
				input.ctx.local,
				!!input.ctx.connectorPorts?.subagents && input.config.connectors.subagents.enabled,
			);
		case "connectors":
			return inspectConnectorTarget(input);
		case "manuscript":
			return inspectManuscriptTarget(input);
		case "literature":
			return inspectLiteratureTarget(input);
		case "derivation":
			return inspectDerivationTarget(input);
		case "code":
			return inspectCodeTarget(input);
		case "run-plan":
			return inspectRunPlanTarget(input);
		case "conventions":
		case "deficiencies":
		case "reminders":
		case "profile":
			return inspectMaintainTarget(input);
		default:
			return fail("NOT_FOUND", `unknown inspect target: ${target}`);
	}
}

function okCapabilities(local = false, dispatch = false): WorkflowResult<unknown> {
	return {
		ok: true,
		outcome: "read_only",
		data: {
			registryVersion: CAPABILITY_REGISTRY_VERSION,
			enabled: {
				commands: local ? WORKFLOW_COMMAND_NAMES : ["wf-health", "wf-resume-work"],
				tools: local ? ["workflow_read", "workflow_apply"] : ["workflow_read"],
				ops: {
					read: READ_OPS,
					apply: local ? LOCAL_OPS : [],
				},
				flatOps: {
					read: Object.keys(FLAT_READ_FIELDS),
					apply: local ? Object.keys(FLAT_APPLY_FIELDS) : [],
				},
				actions: local
					? {
							...LOCAL_ACTIONS,
							"run-plan": dispatch
								? LOCAL_ACTIONS["run-plan"]
								: LOCAL_ACTIONS["run-plan"].filter(
										(action) => !["dispatch", "cancel", "reconcile"].includes(action),
									),
						}
					: {},
			},
			groups: CAPABILITY_GROUPS,
			groupIds: CAPABILITY_GROUP_IDS,
			commands: WORKFLOW_COMMAND_NAMES,
			tools: ["workflow_read", "workflow_apply"],
			ops: { read: READ_OPS, apply: APPLY_OPS },
			legacyAliases: LEGACY_SKILL_ALIASES,
			legacyAliasCount: Object.keys(LEGACY_SKILL_ALIASES).length,
		},
	};
}

export function getExtendedApplyHandler(op: string): ApplyOpHandler | null {
	switch (op) {
		case "manuscript":
			return prepareManuscriptApply;
		case "literature":
			return prepareLiteratureApply;
		case "derivation":
			return prepareDerivationApply;
		case "code":
			return prepareCodeApply;
		case "review":
			return prepareReviewApply;
		case "run-plan":
			return prepareRunPlanApply;
		case "maintain":
			return prepareMaintainApply;
		case "connector":
			return prepareConnectorApply;
		default:
			return null;
	}
}

export async function executeExtendedApply(input: HostOpInput & { readonly op: string }) {
	const handler = getExtendedApplyHandler(input.op);
	if (!handler) return null;
	return handler(input);
}
