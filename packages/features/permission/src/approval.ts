// Concise approval prompt text for permission gates.

import type { PolicyPermissionRequest } from "./types.ts";

function escapeDisplay(value: string): string {
	return String(value).replace(/[\u0000-\u001F\u007F]/g, (ch) => {
		return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
	});
}

const labels: Record<string, string> = {
	write: "写入",
	edit: "编辑",
	delete: "删除",
	move: "移动",
	mkdir: "创建目录",
	meta: "修改属性",
	link: "创建链接",
};

export function buildApprovalMessage(request: PolicyPermissionRequest): string {
	const counts = new Map<string, number>();
	const lines: string[] = [];
	for (const target of request.targets) {
		const key =
			target.kind === "new-dir" ? "mkdir" : request.tool === "bash" ? (target.operation ?? "write") : request.tool;
		const action = labels[key] ?? "写入";
		counts.set(action, (counts.get(action) ?? 0) + 1);
		const text = escapeDisplay(target.display ?? target.operationPath ?? target.path);
		const description = request.tool === "bash" && target.display ? text : action + " " + text;
		lines.push("  • " + description);
	}
	const summary = Array.from(counts, ([action, n]) => action + " " + n + " 项").join(" · ");
	return ["工作区外 · " + (summary || "请求变更权限"), ...lines].join("\n");
}
