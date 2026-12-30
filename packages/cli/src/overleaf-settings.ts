// Project-local Overleaf bindings use the same checks and approvals as Workflow.
// Project ID and overleaf_session2 are entered in masked dialogs; the session is
// written only to the profile's private client-managed store.
import type { NestedToolExecutor } from "@physgo/contracts";
import type { ProfileUI } from "./product-profile.ts";
import { configurationObject } from "./provider-config.ts";
import { normalizeOverleafSession, writeOverleafSession } from "./workflow-overleaf.ts";

const projectIdPattern = /^[0-9a-f]{24}$/i;

export async function configureOverleaf(ctx: {
	workflow?: string;
	agentDir: string;
	sshSettings?: { readonly offline: boolean };
	overleafClientAvailable?: boolean;
	executeTool?: NestedToolExecutor;
	ui: Pick<ProfileUI, "select" | "input">;
	line(text: string): void;
}) {
	const { executeTool, ui, line } = ctx;
	const client = ctx.overleafClientAvailable ? "Available" : "Unavailable";
	const availability = `Client · ${client} · Offline · ${ctx.sshSettings?.offline ? "Yes" : "No"}`;
	const remote = "Remote · Not verified";
	if (!ctx.workflow || !executeTool) {
		line(`Overleaf · ${availability}\n${remote}\n请在项目目录使用 --workflow local，再打开 /overleaf 绑定稿件。`);
		return;
	}
	const result = await executeTool("workflow_read", {
		op: "inspect",
		payload: {
			target: "connectors",
			connector: "overleaf",
			action: "status",
			...(ctx.workflow === "local" ? { query: "manuscript" } : {}),
		},
	});
	const status = configurationObject(configurationObject(result.details)?.result);
	if (result.isError || !status || typeof status.bound !== "boolean") {
		line(`Overleaf · ${availability}\n${remote}\n无法读取项目绑定。请检查项目与 Workflow 读取权限。`);
		return;
	}
	const { bound, projectId, localRoot } = status;
	if (
		status.legacyConfig === true ||
		status.reasonCode === "legacy_config" ||
		status.reasonCode === "legacy_binding" ||
		(bound && (typeof projectId !== "string" || !projectIdPattern.test(projectId) || typeof localRoot !== "string"))
	) {
		line(
			`Overleaf · Legacy Git settings\n${availability}\n${remote}\n旧版 Git 配置或绑定不兼容。请先检查并移除旧版字段，原文件未改动。`,
		);
		return;
	}
	const limit = status.configuredProjectId;
	const idLimit = typeof limit === "string" && projectIdPattern.test(limit) ? limit.toLowerCase() : undefined;
	const canCheck = ctx.workflow === "local" && ctx.overleafClientAvailable && !ctx.sshSettings?.offline;
	const canStore = ctx.workflow === "local" && !!ctx.overleafClientAvailable;
	const signIn = !canCheck
		? "Not checked"
		: status.authStatus === "missing"
			? "Missing"
			: status.authStatus === "expired"
				? "Expired"
				: status.authStatus === "invalid"
					? "Invalid"
					: "Unverified";
	const needsLogin = ["Missing", "Expired", "Invalid"].includes(signIn);
	const invalid =
		"当前档案的 overleaf_session2 会话记录格式或权限不正确。请在 /overleaf 选择 Bind project 或 Sign in 重新输入。";
	const unavailable =
		signIn === "Invalid"
			? invalid
			: bound
				? "当前档案缺少有效的 overleaf_session2 会话。选择 Sign in 输入会话值，仅保存在本机私有档案，无需改绑。"
				: "选择 Bind project，依次输入 24 位项目 ID 和 overleaf_session2 会话值。";
	const check = async (id: string) => {
		line("Overleaf · Verifying access…");
		try {
			const response = await executeTool("workflow_read", {
				op: "inspect",
				payload: { target: "connectors", connector: "overleaf", action: "diff", projectId: id },
			});
			const report = configurationObject(response.details);
			const result = configurationObject(report?.result);
			const error = configurationObject(report?.error);
			if (
				!response.isError &&
				report?.ok === true &&
				result?.remoteVerified === true &&
				result.projectId === id &&
				result.readOnly === true
			) {
				return line("Overleaf · Remote · Verified · " + id + "\n已核实该项目的读取权限，未上传或改写稿件。");
			}
			const reason = configurationObject(error?.details)?.reason ?? result?.reasonCode;
			const message =
				reason === "auth_invalid"
					? invalid
					: reason === "auth_expired"
						? "Sign-in expired · 请在 /overleaf 选择 Sign in 更新 overleaf_session2 会话。"
						: reason === "auth_missing"
							? "Sign-in missing · 请在 /overleaf 选择 Sign in 输入 overleaf_session2 会话。"
							: reason === "permission_denied"
								? "Access denied · 请核对项目 ID、账号权限和登录状态。"
								: reason === "network_error"
									? "Network error · 未能连接，请稍后重试。"
									: reason === "project_id_mismatch" || result?.remoteVerified
										? "Project mismatch · 请重新核对绑定。"
										: error?.code === "DENIED"
											? "Permission denied · 当前会话未获读取权限。"
											: "Check incomplete · 请检查项目绑定与只读差异。";
			line("Overleaf · Remote · Not verified\n" + message);
		} catch {
			line("Overleaf · Remote · Not verified\n核验未完成，绑定保留。");
		}
	};
	const title = [
		`Overleaf · ${bound ? "Bound" : "Not bound"}`,
		...(bound
			? [`Project ID · ${projectId}`, `Local folder · ${String(localRoot).replace(/[\p{Cc}\p{Cf}]/gu, " ")}`]
			: []),
		...(idLimit ? [`Project ID limit · ${idLimit}`] : []),
		availability,
		"Sign-in · " + signIn,
		remote,
		"",
		canCheck && needsLogin
			? unavailable
			: canCheck && bound
				? "只读核验当前项目，不上传或改写稿件。"
				: canStore
					? "可输入项目 ID 和 overleaf_session2 会话值；仅保存在当前档案，不写入项目或对话。"
					: "仅保存本地绑定，不传输文件。",
	];
	if (ctx.workflow !== "local") {
		line([...title, "当前会话只读。更改绑定请使用 --workflow local。"].join("\n"));
		return;
	}
	const promptSession = async (heading: string, extra: string[]): Promise<string | undefined> => {
		const value = await ui.input([heading, ...extra].join("\n"), true);
		if (value === undefined) return undefined;
		const session = normalizeOverleafSession(value);
		if (!session) {
			line(
				"Overleaf · Sign-in not saved\n请输入有效的 overleaf_session2 会话值（单个不含空格的字符串），未更改绑定或登录。",
			);
			return undefined;
		}
		return session;
	};
	const saveSession = (session: string) => {
		if (writeOverleafSession(ctx.agentDir, session)) return true;
		line("Overleaf · Sign-in not saved\n无法写入当前档案的私有会话文件，请检查档案目录权限后重试。");
		return false;
	};
	const signInAndCheck = async (id?: string) => {
		const session = await promptSession("Overleaf · Sign in", [
			"overleaf_session2 · 从已登录 Overleaf 的浏览器复制",
			"开发者工具 → Application → Cookies → overleaf.com → overleaf_session2",
			"仅保存在当前档案的私有会话文件，不写入项目、对话或日志。",
		]);
		if (!session) return;
		if (!saveSession(session)) return;
		line("Overleaf · Sign-in saved locally");
		if (id && canCheck) return check(id);
		if (id) line("Overleaf · " + remote + "\n离线或客户端不可用，未核验远端。");
	};
	const bind = bound ? "Change binding" : "Bind project";
	const signInAction = needsLogin ? "Sign in" : "Update sign-in";
	const choice = await ui.select(title.join("\n"), [
		"Cancel",
		bind,
		...(canCheck && bound && !needsLogin ? ["Verify access"] : []),
		...(canStore && bound ? [signInAction] : []),
		...(bound ? ["Unbind project"] : []),
	]);
	if (canCheck && bound && !needsLogin && choice === "Verify access") return check(String(projectId));
	if (canStore && bound && choice === signInAction) return signInAndCheck(String(projectId));
	let payload: Record<string, unknown>;
	let session: string | undefined;
	if (choice === bind) {
		const manuscript = configurationObject(status.manuscript);
		const choices = Array.isArray(manuscript?.candidates)
			? manuscript.candidates.filter(
					(v): v is string => typeof v === "string" && !!v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v),
				)
			: [];
		let folder = bound && typeof localRoot === "string" ? localRoot : choices[0];
		if (!bound && choices.length > 1) {
			const labels = choices.map((v, i) => String(i + 1) + " · " + v);
			const selected = await ui.select("Overleaf · Bind project\n发现多份 TeX 稿件，请选择要关联的目录。", [
				"Cancel",
				...labels,
			]);
			if (!selected || !labels.includes(selected)) return;
			folder = choices[labels.indexOf(selected)];
		}
		const destination = folder ?? "project";
		const reason = bound
			? "沿用本项目已绑定的手稿目录。"
			: choices.length > 1
				? "使用所选的手稿目录。"
				: folder
					? "已根据本地 TeX 文件定位手稿目录。"
					: manuscript?.defaultExists
						? "使用项目的默认手稿目录。"
						: "未定位到现有稿件，确认后将新建默认手稿目录。";
		const id = await ui.input(
			[
				"Overleaf · " + bind,
				"Step 1/2 · Project ID · 24 hex digits",
				"Local folder · " + destination.replace(/[\p{Cc}\p{Cf}]/gu, " ") + "/",
				reason,
				canCheck && !needsLogin
					? "绑定后自动读取远端快照核验权限，不上传或覆盖文件。"
					: "保存绑定与 overleaf_session2 后可只读核验远端，不写入项目文件。",
			].join("\n"),
		);
		if (!id) return;
		if (!projectIdPattern.test(id)) return line("请输入 24 位十六进制项目 ID，不要输入网址或凭据。");
		if (idLimit && id.toLowerCase() !== idLimit) return line("项目 ID 与当前限制不符，未更改绑定。");
		if (canStore) {
			session = await promptSession("Overleaf · Sign in", [
				"Step 2/2 · overleaf_session2 · 从已登录 Overleaf 的浏览器复制",
				"Project ID · " + id.toLowerCase(),
				"开发者工具 → Application → Cookies → overleaf.com → overleaf_session2",
				"仅保存在当前档案的私有会话文件，不写入项目、对话或日志。",
			]);
			if (!session) return;
		}
		payload = {
			connector: "overleaf",
			action: "bind",
			projectId: id.toLowerCase(),
			...(folder ? { localRoot: folder } : {}),
			...(bound ? { rebind: true } : {}),
		};
	} else if (bound && choice === "Unbind project") {
		payload = { connector: "overleaf", action: "unbind", projectId };
	} else {
		return;
	}
	const applied = await executeTool("workflow_apply", { op: "connector", payload });
	if (applied.isError || configurationObject(applied.details)?.ok !== true) {
		line(
			configurationObject(applied.details)?.code === "DENIED"
				? "当前会话未获绑定写入权限。请核对工具权限和 /health 显示的项目状态，再用 /overleaf 查看绑定。"
				: "未确认绑定变更完成。请用 /overleaf 核对当前状态。",
		);
		return;
	}
	if (payload.action !== "bind") return line("Overleaf · Unbound");
	const id = String(payload.projectId);
	line("Overleaf · Bound · " + id + " · " + String(payload.localRoot ?? "project") + "/");
	if (session) {
		if (!saveSession(session)) {
			line(
				"Overleaf · Remote · Not verified\n绑定已保存，但 overleaf_session2 会话未保存。请检查当前档案权限后重新打开 /overleaf → Sign in。",
			);
			return;
		}
		line("Overleaf · Sign-in saved locally");
	}
	if (!canCheck) return line(remote);
	if (session || !needsLogin) return check(id);
	line("Overleaf · " + remote + "\n" + unavailable);
}
