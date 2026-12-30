// Scoped git connector (Lean Full-Capability v2 Lane B).
//
// Actions: status (local), precheck (fixed `git status --porcelain -- <paths>`),
// commit (preview -> host confirm -> revalidate -> `git add -- <paths>` ->
// `git commit -m <message> -- <paths>` -> readback `git status`).
//
// Default disabled; fixed argv only through host-injected HostProcessPort, no
// shell strings, explicit selected file set only, failures/refusals write
// nothing or report truthful `unknown` after a possible side effect.

import { join } from "node:path";
import { GIT_ACTIONS, type HostProcessPort, isPortDisabled } from "../contracts/connectors.ts";
import { existsSync } from "../files.ts";

import type { StoragePaths } from "../storage/index.ts";

export const GIT_DEFAULT_TIMEOUT_MS = 30_000;

export const GIT_DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

export interface GitConfigLike {
	readonly enabled: boolean;
}

export function inspectGitLocal(
	paths: StoragePaths | null,
	config: GitConfigLike | undefined,
	port: HostProcessPort | undefined,
): Record<string, unknown> {
	let repoDetected = false;
	if (paths) {
		try {
			repoDetected = existsSync(join(paths.projectRoot, ".git"));
		} catch {
			repoDetected = false;
		}
	}
	return {
		name: "git",
		configEnabled: config?.enabled === true,
		portAvailable: !isPortDisabled(port),
		repoDetected,
		actions: GIT_ACTIONS,
		defaultTimeoutMs: GIT_DEFAULT_TIMEOUT_MS,
		defaultMaxOutputBytes: GIT_DEFAULT_MAX_OUTPUT_BYTES,
		scopedOnly: true,
		shellAllowed: false,
	};
}
