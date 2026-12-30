/**
 * Strict local workflow configuration reader (`<agentDir>/workflow.json`).
 *
 * No Pi imports here; caller supplies the agent directory.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const WORKFLOW_CONFIG_FILE_NAME = "workflow.json";
export const WORKFLOW_CONFIG_SCHEMA_VERSION = 1;
const ALLOWED_KEYS = new Set(["schemaVersion", "engineBin", "timeoutMs", "maxOutputBytes", "materialsRoot", "runPlanBudget"]);
// Legacy materialsRoot is accepted and ignored; no material library is active.

export interface RunPlanBudget {
	maxRunning?: number;
	maxDispatches?: number;
}

export interface WorkflowConfig {
	schemaVersion: 1;
	engineBin: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	runPlanBudget?: RunPlanBudget;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateRunPlanBudget(raw: unknown): { value?: RunPlanBudget; error?: string } {
	if (!isRecord(raw)) return { error: "workflow config runPlanBudget must be an object" };
	const keys = Object.keys(raw);
	const unknown = keys.filter((key) => key !== "maxRunning" && key !== "maxDispatches");
	if (unknown.length > 0) return { error: `unknown runPlanBudget field: ${unknown[0]}` };
	const value: RunPlanBudget = {};
	if (raw.maxRunning !== undefined) {
		if (typeof raw.maxRunning !== "number" || !Number.isInteger(raw.maxRunning) || raw.maxRunning < 1 || raw.maxRunning > 24) {
			return { error: "runPlanBudget.maxRunning must be an integer 1..24" };
		}
		value.maxRunning = raw.maxRunning;
	}
	if (raw.maxDispatches !== undefined) {
		if (
			typeof raw.maxDispatches !== "number" ||
			!Number.isInteger(raw.maxDispatches) ||
			raw.maxDispatches < 1 ||
			raw.maxDispatches > 500
		) {
			return { error: "runPlanBudget.maxDispatches must be an integer 1..500" };
		}
		value.maxDispatches = raw.maxDispatches;
	}
	if (value.maxRunning === undefined && value.maxDispatches === undefined) {
		return { error: "runPlanBudget must define maxRunning or maxDispatches" };
	}
	return { value };
}

export function validateWorkflowConfig(raw: unknown): { config?: WorkflowConfig; error?: string } {
	if (!isRecord(raw)) return { error: "workflow config must be a JSON object" };
	const keys = Object.keys(raw);
	const unknown = keys.filter((key) => !ALLOWED_KEYS.has(key));
	if (unknown.length > 0) return { error: `unknown workflow config field: ${unknown[0]}` };
	if (raw.schemaVersion !== WORKFLOW_CONFIG_SCHEMA_VERSION) {
		return { error: "workflow config schemaVersion must be 1" };
	}
	if (typeof raw.engineBin !== "string" || raw.engineBin.trim().length === 0) {
		return { error: "workflow config engineBin must be a non-empty path" };
	}
	if (!path.isAbsolute(raw.engineBin)) {
		return { error: "workflow config engineBin must be an absolute path" };
	}
	const config: WorkflowConfig = { schemaVersion: 1, engineBin: raw.engineBin };
	if (raw.timeoutMs !== undefined) {
		if (
			typeof raw.timeoutMs !== "number" ||
			!Number.isInteger(raw.timeoutMs) ||
			raw.timeoutMs < 100 ||
			raw.timeoutMs > 60_000
		) {
			return { error: "workflow config timeoutMs must be an integer 100..60000" };
		}
		config.timeoutMs = raw.timeoutMs;
	}
	if (raw.maxOutputBytes !== undefined) {
		if (
			typeof raw.maxOutputBytes !== "number" ||
			!Number.isInteger(raw.maxOutputBytes) ||
			raw.maxOutputBytes < 64 * 1024 ||
			raw.maxOutputBytes > 64 * 1024 * 1024
		) {
			return { error: "workflow config maxOutputBytes must be an integer 65536..67108864" };
		}
		config.maxOutputBytes = raw.maxOutputBytes;
	}
	if (raw.runPlanBudget !== undefined) {
		const budget = validateRunPlanBudget(raw.runPlanBudget);
		if (budget.error) return { error: budget.error };
		config.runPlanBudget = budget.value;
	}
	return { config };
}

export function loadWorkflowConfig(agentDir: unknown): { config?: WorkflowConfig; path?: string; error?: string } {
	if (typeof agentDir !== "string" || agentDir.length === 0) {
		return { error: "agent dir is not available" };
	}
	const filePath = path.join(agentDir, WORKFLOW_CONFIG_FILE_NAME);
	if (!existsSync(filePath)) {
		return { error: `workflow config missing: ${filePath}`, path: filePath };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (error) {
		return {
			error: `workflow config unreadable/invalid JSON: ${error instanceof Error ? error.message : "error"}`,
			path: filePath,
		};
	}
	const validated = validateWorkflowConfig(parsed);
	if (validated.error) return { error: validated.error, path: filePath };
	return { config: validated.config, path: filePath };
}
