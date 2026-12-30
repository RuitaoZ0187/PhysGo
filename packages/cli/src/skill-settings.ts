// Explicit personal/project skill configuration. Project skills stay off by default.

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface SkillRootSetting {
	readonly path: string;
	readonly source: "personal" | "project";
}

interface SkillsConfig {
	schemaVersion: 1;
	personal: string[];
	project: boolean;
}

function within(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function validateSkillRoot(raw: string, label: string, agentDir: string): string {
	if (typeof raw !== "string" || raw.trim().length === 0 || !isAbsolute(raw))
		throw new Error(`[skills:CONFIG_ERROR] ${label} must be an absolute path: ${String(raw)}`);
	const requested = resolve(raw);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(requested);
	} catch {
		throw new Error(`[skills:CONFIG_ERROR] ${label} does not exist: ${requested}`);
	}
	if (!stat.isDirectory() || stat.isSymbolicLink())
		throw new Error(`[skills:CONFIG_ERROR] ${label} must be a real directory without symbolic links: ${requested}`);
	const canonical = realpathSync(requested);
	if (canonical !== requested)
		throw new Error(`[skills:CONFIG_ERROR] ${label} must not contain symbolic links: ${requested}`);
	if (within(agentDir, canonical))
		throw new Error(`[skills:CONFIG_ERROR] ${label} must stay outside the private agent directory`);
	return canonical;
}

export function loadSkillSettings(cwd: string, agentDir: string, env: NodeJS.ProcessEnv): readonly SkillRootSetting[] {
	const workspace = realpathSync(resolve(cwd));
	const agent = realpathSync(resolve(agentDir));
	const configPath = join(agentDir, "skills.json");
	let config: SkillsConfig = { schemaVersion: 1, personal: [], project: false };
	const stat = lstatSync(configPath, { throwIfNoEntry: false });
	if (stat) {
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
			throw new Error("[skills:CONFIG_ERROR] skills.json must be a regular file without links");
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
		} catch {
			throw new Error("[skills:CONFIG_ERROR] skills.json is not valid JSON");
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw new Error("[skills:CONFIG_ERROR] skills.json must contain an object");
		const record = parsed as Record<string, unknown>;
		for (const key of Object.keys(record))
			if (!["schemaVersion", "personal", "project"].includes(key))
				throw new Error(`[skills:CONFIG_ERROR] skills.json has unknown field: ${key}`);
		if (record.schemaVersion !== 1) throw new Error("[skills:CONFIG_ERROR] skills.json schemaVersion must be 1");
		if (
			record.personal !== undefined &&
			(!Array.isArray(record.personal) || record.personal.some((item) => typeof item !== "string"))
		)
			throw new Error("[skills:CONFIG_ERROR] skills.json personal must be an array of absolute paths");
		if (record.project !== undefined && typeof record.project !== "boolean")
			throw new Error("[skills:CONFIG_ERROR] skills.json project must be a boolean");
		config = {
			schemaVersion: 1,
			personal: (record.personal as string[] | undefined) ?? [],
			project: (record.project as boolean | undefined) ?? false,
		};
	}
	const envPersonal =
		typeof env.PHYSGO_PERSONAL_SKILLS === "string" && env.PHYSGO_PERSONAL_SKILLS.trim().length > 0
			? env.PHYSGO_PERSONAL_SKILLS.split(":").filter((entry) => entry.length > 0)
			: [];
	const personal = [...config.personal, ...envPersonal];
	const roots: SkillRootSetting[] = [];
	const seen = new Set<string>();
	for (const [index, path] of personal.entries()) {
		const canonical = validateSkillRoot(path, `personal skill root ${index + 1}`, agent);
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		roots.push({ path: canonical, source: "personal" });
	}
	const projectEnabled = config.project || env.PHYSGO_PROJECT_SKILLS === "1";
	if (projectEnabled) {
		const realWorkspace = realpathSync(workspace);
		for (const relativePath of [".agents/skills", ".pi/skills"]) {
			let current = realWorkspace;
			let skipped = false;
			for (const part of relativePath.split("/")) {
				const next = join(current, part);
				const entry = lstatSync(next, { throwIfNoEntry: false });
				if (!entry) {
					skipped = true;
					break;
				}
				if (!entry.isDirectory() || entry.isSymbolicLink())
					throw new Error(
						`[skills:CONFIG_ERROR] project skill root must be a real directory without symbolic links: ${next}`,
					);
				current = next;
			}
			if (skipped) continue;
			const requested = join(realWorkspace, relativePath);
			const canonical = realpathSync(requested);
			if (canonical !== requested || !within(realWorkspace, canonical))
				throw new Error(
					`[skills:CONFIG_ERROR] project skill root escapes the workspace through a link: ${requested}`,
				);
			if (seen.has(canonical)) continue;
			seen.add(canonical);
			roots.push({ path: canonical, source: "project" });
		}
	}
	return roots;
}
