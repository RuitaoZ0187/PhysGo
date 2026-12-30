import { resolve } from "node:path";
import { WorkflowOperationError } from "../engine/contracts/ports.ts";
import { inspectMaintain } from "../engine/project-state/index.ts";
import type { ResolvedWorkflowConfig } from "./config.ts";
import { FORBIDDEN_KEYS, isPlainObject } from "./contract.ts";
import { checkFields, field, invalid, phaseId } from "./flat-read.ts";

export const FLAT_APPLY_FIELDS = {
	project_init: ["dir", "name", "mode", "git"],
	phase_add: ["description", "phaseType", "subtypes"],
	discussion_add: ["phase", "discussionType", "status", "summary"],
	discuss_add: ["phase", "title", "summary", "body", "status", "refs"],
	discuss_append: ["phase", "discussionId", "summary", "body", "status", "refs"],
	convention_set: ["key", "value"],
} as const;
type Fields = Record<string, unknown>;
// Expand only known flat calls. No model-supplied identity, root override or approval can pass through.
export function expandChange(input: Fields, config: ResolvedWorkflowConfig) {
	const op = input.op;
	if (typeof op !== "string" || !Object.hasOwn(FLAT_APPLY_FIELDS, op)) invalid("Unknown workflow change");
	checkFields(input, FLAT_APPLY_FIELDS[op as keyof typeof FLAT_APPLY_FIELDS]);
	const root = config.projectRoot;
	if (!root) invalid("Configured project required");
	switch (op) {
		case "project_init": {
			const dir = field(input, "dir");
			if (resolve(config.workspaceRoot, dir) !== root)
				invalid("Only the configured project directory can be initialized");
			if (input.git !== undefined && typeof input.git !== "boolean") invalid("git must be boolean");
			return {
				op: "init",
				payload: {
					project: { name: field(input, "name"), mode: field(input, "mode") },
					git: input.git !== false,
				},
			};
		}
		case "phase_add": {
			if (input.subtypes !== undefined && (!Array.isArray(input.subtypes) || input.subtypes.length))
				invalid("Phase subtypes are not supported");
			const kind = field(input, "phaseType");
			if (!["general", "computation", "derivation", "literature"].includes(kind)) invalid("Unsupported phase type");
			return {
				op: "advance",
				payload: {
					transition: "add_phase",
					kind: kind === "computation" ? "code" : kind,
					title: field(input, "description"),
				},
			};
		}
		case "discussion_add":
			return {
				op: "record",
				payload: {
					type: "discussion",
					phaseId: phaseId(field(input, "phase")),
					kind: field(input, "discussionType"),
					status: field(input, "status"),
					summary: field(input, "summary"),
				},
			};
		case "discuss_add": {
			if (
				input.refs !== undefined &&
				(!Array.isArray(input.refs) || input.refs.some((item) => typeof item !== "string"))
			)
				invalid("refs must be an array of strings");
			for (const key of ["summary", "body", "status"] as const) {
				if (input[key] !== undefined && typeof input[key] !== "string") invalid(`${key} must be a string`);
			}
			if (typeof input.summary === "string" && input.summary.length > 1024) invalid("summary is too long");
			if (typeof input.body === "string" && input.body.length > 20000) invalid("body is too long");
			return {
				op: "discuss",
				payload: {
					action: "add",
					...(input.phase !== undefined ? { phaseId: phaseId(field(input, "phase")) } : {}),
					title: field(input, "title"),
					summary:
						typeof input.summary === "string" && input.summary.trim()
							? input.summary.trim()
							: field(input, "title"),
					...(typeof input.body === "string" ? { body: input.body } : {}),
					...(typeof input.status === "string" ? { status: input.status } : {}),
					...(Array.isArray(input.refs) ? { refs: [...input.refs] } : {}),
				},
			};
		}
		case "discuss_append": {
			if (
				input.refs !== undefined &&
				(!Array.isArray(input.refs) || input.refs.some((item) => typeof item !== "string"))
			)
				invalid("refs must be an array of strings");
			for (const key of ["summary", "body", "status"] as const) {
				if (input[key] !== undefined && typeof input[key] !== "string") invalid(`${key} must be a string`);
			}
			if (typeof input.summary === "string" && input.summary.length > 1024) invalid("summary is too long");
			if (typeof input.body === "string" && input.body.length > 20000) invalid("body is too long");
			return {
				op: "discuss",
				payload: {
					action: "append",
					...(input.phase !== undefined ? { phaseId: phaseId(field(input, "phase")) } : {}),
					discussionId: field(input, "discussionId"),
					...(typeof input.summary === "string" ? { summary: input.summary.trim() } : {}),
					...(typeof input.body === "string" ? { body: input.body } : {}),
					...(typeof input.status === "string" ? { status: input.status } : {}),
					...(Array.isArray(input.refs) ? { refs: [...input.refs] } : {}),
				},
			};
		}
		case "convention_set": {
			const key = field(input, "key");
			if (
				!/^[a-zA-Z][\w.-]{0,95}$/.test(key) ||
				["schemaVersion", "constructor", "prototype"].includes(key) ||
				FORBIDDEN_KEYS.has(key)
			)
				invalid("Unsupported convention key");
			const current = inspectMaintain({ projectRoot: root, target: "conventions", payload: {} });
			if (!current.ok) throw new WorkflowOperationError(current.error.code, current.error.message);
			if (!isPlainObject(current.data)) invalid("Invalid governance document");
			const conventions = current.data.conventions ?? {};
			if (!isPlainObject(conventions)) invalid("Invalid conventions");
			return {
				op: "maintain",
				payload: { action: "set_conventions", conventions: { ...conventions, [key]: field(input, "value") } },
			};
		}
		default:
			return invalid("Unsupported change");
	}
}
