import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type AgentSession, type InteractiveMode, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { assertAgentDirectory } from "./provider-config.ts";

export type ManagedSupportUI = Pick<InteractiveMode, "selectTrustManaged">;

interface SupportContext {
	session: AgentSession;
	ui: ManagedSupportUI;
	agentDir: string;
	signal: AbortSignal;
	active(): boolean;
	line(message: string): void;
}

function guardTrustPath(dir: string) {
	if (realpathSync(dir) !== dir) throw new Error("Unsafe project trust directory");
	const file = lstatSync(join(dir, "trust.json"), { throwIfNoEntry: false });
	if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Unsafe project trust file");
}

async function trust(ctx: SupportContext) {
	const store = new ProjectTrustStore(ctx.agentDir);
	const cwd = ctx.session.sessionManager.getCwd();
	guardTrustPath(ctx.agentDir);
	const edit = store.beginManagedEdit(cwd);
	const selection = await ctx.ui.selectTrustManaged(ctx.signal, edit.entry);
	if (!selection || ctx.signal.aborted || !ctx.active()) return;
	guardTrustPath(ctx.agentDir);
	if (!edit.save(selection.updates)) return ctx.line("Project trust changed. Reopen /trust to review.");
	ctx.line(
		"Saved trust decision: " +
			(selection.trusted ? "trusted" : "untrusted") +
			". Managed project code and workspace permissions remain restricted.",
	);
}

export async function runSupportCommand(text: string, ctx: SupportContext) {
	if (ctx.signal.aborted || !ctx.active()) return;
	if (text.trim() !== "/trust") return ctx.line("Usage: /trust");
	try {
		await assertAgentDirectory(ctx.agentDir);
		await trust(ctx);
	} catch {
		if (ctx.active() && !ctx.signal.aborted)
			ctx.line("Could not complete /trust. Check the managed profile and workspace permissions.");
	}
}
