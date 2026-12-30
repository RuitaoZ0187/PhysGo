import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { matchSecret, type PermissionService } from "@physgo/permission";
import { type TaskMode, validateAcceptance } from "@physgo/subagents";

type Policy = PermissionService["snapshot"];

/** Only worker-local, regular single-link artifacts count. Pin the directory
 * chain, never follow links and do not export paths, file data or verifier errors. */
function verifyFile(name: string, policy: Policy) {
	const { workspace, secrets } = policy;
	if (!workspace || policy.configError || process.platform !== "linux") return { ok: false };
	const canonical = resolve(workspace, name);
	const parts = relative(workspace, canonical).split("/");
	if (parts.some((p) => !p || p.startsWith(".")) || matchSecret(canonical, secrets) || parts.length > 64)
		return { ok: false };
	const handles: number[] = [];
	try {
		const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		handles.push(openSync(workspace, flags | constants.O_DIRECTORY));
		for (const [i, part] of parts.entries()) {
			const path = `/proc/self/fd/${handles.at(-1)}/${part}`;
			handles.push(openSync(path, flags | (i === parts.length - 1 ? 0 : constants.O_DIRECTORY)));
		}
		const stat = fstatSync(handles.at(-1)!);
		return { ok: stat.isFile() && stat.nlink === 1, canonical };
	} catch {
		return { ok: false };
	} finally {
		for (const fd of handles.reverse()) closeSync(fd);
	}
}

/** The process exit code and an idle worker do not establish a valid result. */
export function childResult(text: string, taskMode: TaskMode, policy: Policy) {
	const missing = {
		hostStatus: "completed_with_warnings",
		verdict: "needs_revision",
		summary: "Return envelope missing or invalid.",
	};
	try {
		const result = validateAcceptance({
			text,
			taskMode,
			workspace: policy.workspace ?? "",
			verifyFile: (name) => verifyFile(name, policy),
		});
		const env = result.envelope;
		if (
			!env ||
			env.task_mode !== taskMode ||
			(env.status !== "completed" && env.status !== "pass") ||
			(env.verdict !== "pass" && env.verdict !== "warning")
		)
			return missing;
		if (result.verdict === "needs_revision")
			return { ...missing, summary: "Return envelope did not meet the requested task mode." };
		const workspace = policy.workspace;
		const filesVerified = workspace
			? result.filesVerified
					.map((absolute) => relative(workspace, absolute).split(sep).join("/"))
					.filter(
						(path) =>
							path.length > 0 &&
							!path.startsWith("../") &&
							path !== ".." &&
							!path.split("/").some((part) => !part || part.startsWith(".")) &&
							path.length <= 240,
					)
					.slice(0, 32)
			: [];
		return {
			hostStatus: "completed",
			verdict: result.verdict,
			summary: "Return envelope checked. Research conclusions require independent review.",
			...(filesVerified.length > 0 ? { filesVerified } : {}),
		};
	} catch {
		return missing;
	}
}
