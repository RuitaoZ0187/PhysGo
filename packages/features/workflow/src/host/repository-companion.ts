import { join, sep } from "node:path";
import { currentWrite, withWriteAccess } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { loadWorkflowConfig } from "./config.ts";
import { inputDigest } from "./contract.ts";
import type { createOwnerSession } from "./owner-exec.ts";
import { previewGit } from "./owner-git.ts";
import { previewInit } from "./owner-init.ts";
import type { Check } from "./owner-snapshot.ts";
import { document } from "./repository-plan.ts";
export function repositoryPolicy(agentDir: string, root: string) {
	const config = loadWorkflowConfig(agentDir, root);
	if (!config.ok) return { git: false, key: config.code, protected: [] as string[] };
	const { value } = config;
	return {
		git: value.connectors.git.enabled === true && value.workspaceRoot === root,
		key: inputDigest(value),
		protected: [value.projectRoot, ...value.computeDirs.map((d) => d.path)].filter(
			(p): p is string => !!p && p !== root,
		),
	};
}
export async function previewCompanion(
	controller: ReturnType<typeof createOwnerSession>,
	agentDir: string,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	signal?: AbortSignal,
) {
	const policy = repositoryPolicy(agentDir, root);
	const approved = (dir: string) => allow(dir) && !policy.protected.some((p) => dir === p || dir.startsWith(p + sep));
	const initial = sha256Hex(document(join(root, "PhysGo"), "state.json", true));

	const unchanged = () =>
		!signal?.aborted &&
		allow(root) &&
		policy.key === repositoryPolicy(agentDir, root).key &&
		sha256Hex(document(join(root, "PhysGo"), "state.json", true)) === initial;
	if (input.op === "git_commit") {
		if (!policy.git) throw Error("GIT_DISABLED");
		if (
			Array.isArray(input.files) &&
			input.files.some(
				(f) =>
					typeof f !== "string" ||
					policy.protected.some((p) => join(root, f) === p || join(root, f).startsWith(p + sep)),
			)
		)
			throw Error("Another managed domain");
		return previewGit(controller, root, input, allow, unchanged, initial, signal);
	}
	if (input.op !== "project_init") throw Error("Unknown project operation");
	const operation = await previewInit(controller, root, input, approved, signal);
	if (operation.result.git.initialized && !policy.git) throw Error("GIT_DISABLED");
	let published = false;
	return {
		title: operation.title,
		result: operation.result,
		lines: operation.lines,
		digest: operation.digest,
		edits: [] as { before: string | null; after: string; file: string }[],
		stateHash: initial,
		recheck: (_n: number) => unchanged() && (published ? operation.verify() : operation.recheck()),
		companion: {
			entries: [{ file: String(input.dir), before: null, after: operation.digest, backup: null }],
			backup: (_folder: string, _name: string) => [] as string[],
			publish(current: () => boolean) {
				const base = currentWrite();
				const live = () => current() && unchanged();
				const assertActive = () => {
					if (!live()) throw Error("Changed during publication");
				};
				withWriteAccess(
					{
						...base,
						projectRoot: root,
						assertActive,
						onlyProjectInit: { target: operation.target, staging: operation.staging },
					},
					() => operation.publish(live),
				);
				published = true;
			},
		},
	};
}
