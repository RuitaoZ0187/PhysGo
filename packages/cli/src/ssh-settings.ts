// Local, user-initiated connector settings. This dialog never runs ssh or opens an OpenSSH file.
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadWorkflowConfig, validateWorkflowConfig } from "@physgo/workflow";
import { writeJson } from "./accounts.ts";
import type { RuntimeHost } from "./host.ts";
import type { ProfileUI } from "./product-profile.ts";
import { assertAgentDirectory, configurationObject, readAgentJson } from "./provider-config.ts";

export async function configureSsh(
	ctx: { agentDir: string; cwd: string; workflow?: string; sshSettings?: RuntimeHost["sshSettings"] },
	select: ProfileUI["select"],
	line: (text: string) => void,
) {
	const { agentDir, cwd, sshSettings } = ctx;
	if (!sshSettings) return line("SSH settings unavailable.");
	const { research, offline } = sshSettings;
	const name = research ? "research.json" : "workflow.json";
	const path = join(agentDir, name).replace(/[\p{Cc}\p{Cf}]/gu, " ");
	try {
		await assertAgentDirectory(agentDir);
		const loaded = loadWorkflowConfig(agentDir, cwd, research);
		if (!loaded.ok) {
			line(`SSH · ${path}\n无法使用当前配置（${loaded.code}）。请检查文件和隔离配置路径，原文件未改动。`);
			return;
		}
		const raw = await readAgentJson(agentDir, name, true);
		if (!raw && !research) return line("SSH settings changed. Open /ssh again.");
		if (raw && raw.schemaVersion !== 3) {
			line(`SSH · ${path}\n当前配置版本不支持连接器，原文件未改动。`);
			return;
		}
		const ssh = loaded.value.connectors.ssh;
		const isolated = ssh.isolatedConfigPath;
		const targets = ssh.targets?.length ?? 0;
		const enabled = ssh.enabled && Boolean(isolated || ssh.hostConfigured);
		const status = enabled ? (isolated ? "Isolated" : "Host OpenSSH") : "Off";
		const choices = ["Cancel"];
		const enable = isolated ? "Enable isolated config" : "Enable host OpenSSH";
		if (!enabled) choices.push(enable);
		if (ssh.enabled) choices.push("Disable SSH");
		const title = [
			`SSH · ${status}${offline ? " · Offline" : ""}`,
			`Profile · ${path}`,
			isolated ? "Config · " + isolated.replace(/[\p{Cc}\p{Cf}]/gu, " ") : "Config · ~/.ssh/config",
			"Targets · " + (targets ? targets + " configured" : isolated ? "None" : "OpenSSH aliases"),
			"Remote · Not verified",
			"",
			targets ? "仅限已配置的目标。" : isolated ? "使用隔离配置。" : "沿用 Linux 或 WSL 的 OpenSSH 别名和登录设置。",
			"此处只修改当前档案，不连接服务器。远端写入仍需审批。",
			...(offline ? ["离线模式下无法连接。"] : []),
			...(ctx.workflow !== "local" ? ["当前会话未启用本地 Workflow，可用 --workflow local 启用。"] : []),
		].join("\n");
		const choice = await select(title, choices);
		if (!choice || choice === "Cancel" || !choices.includes(choice)) return;

		// Retain the original JSON, including legacy fields, targets and script registrations.
		// A missing research.json implicitly enables TeX. Never write the synthesized projectRoot.
		const record = raw ?? { schemaVersion: 3, connectors: { tex: { enabled: true } } };
		const connectors = configurationObject(record.connectors);
		const nextSsh = {
			...configurationObject(connectors?.ssh),
			enabled: choice === enable,
			...(choice === enable && !isolated ? { hostConfigured: true } : {}),
		};
		const next = { ...record, connectors: { ...connectors, ssh: nextSsh } };
		if (!validateWorkflowConfig(next).ok || Buffer.byteLength(JSON.stringify(next, null, 2)) >= 1024 * 1024) {
			line(`SSH · ${path}\n新配置无法通过校验，原文件未改动。`);
			return;
		}
		if (!isDeepStrictEqual(raw, await readAgentJson(agentDir, name, true))) {
			line("SSH settings changed. Open /ssh again.");
			return;
		}
		await writeJson(agentDir, name, next);
		line(
			`SSH · ${nextSsh.enabled ? "Enabled" : "Disabled"} · ${path}` +
				(ctx.workflow === "local" ? "\n执行 /reload 重新载入当前会话，再发起 Workflow 写入。" : ""),
		);
	} catch {
		line(`SSH · ${path}\n无法读取或保存配置，请检查文件及目录权限。`);
	}
}
