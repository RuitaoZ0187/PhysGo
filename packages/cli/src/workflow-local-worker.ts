import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { InMemoryCredentialStore, type Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PermissionDecision, PermissionRequest } from "@physgo/contracts";
import {
	canonicalize,
	createManagedBuiltinToolsFeature,
	createPermissionService,
	isWithin,
	resolveAgainst,
} from "@physgo/permission";
import type { SubagentHostStartRequest } from "@physgo/subagents";
import { createRuntimeHost } from "./host.ts";
import { resolveProviderModelRuntime } from "./provider-config.ts";
import { runSubagentWorker } from "./subagent-worker.ts";

const TOOLS = ["read", "write", "edit", "bash"];
const MAX_TOOL_REQUESTS = 24;

function deny(reason: string): PermissionDecision {
	return { action: "deny", code: "WORKFLOW_WORKER_SCOPE", reason };
}

async function createLocalWorkerRuntime(request: SubagentHostStartRequest) {
	const workspace = process.env.PHYSGO_WORKSPACE;
	const work = process.env.PHYSGO_WORKFLOW_WORK;
	const agentDir = process.env.PHYSGO_AGENT_DIR;
	const homeDir = process.env.HOME;
	const tmpDir = process.env.TMPDIR;
	const modelModule = process.env.PHYSGO_WORKFLOW_MODEL_MODULE;
	const accountDir = process.env.PHYSGO_WORKFLOW_ACCOUNT_DIR;
	if (
		!workspace ||
		!work ||
		!agentDir ||
		!homeDir ||
		!tmpDir ||
		Boolean(accountDir) === Boolean(modelModule) ||
		(request.role !== "worker" && request.role !== "reviewer" && request.role !== "thinker")
	) {
		throw new Error("Invalid host-owned local Workflow worker configuration");
	}

	const workRoot = work;
	const allowed = request.role === "thinker" ? [] : request.role === "reviewer" ? ["read"] : TOOLS;
	async function offline(source: string) {
		const module = (await import(pathToFileURL(source).href)) as {
			createLocalProvider?: () => Provider | Promise<Provider>;
		};
		if (typeof module.createLocalProvider !== "function") throw new Error("Missing local provider factory");
		const modelRuntime = await ModelRuntime.create({
			packagedCatalog: true,
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(await module.createLocalProvider());
		await modelRuntime.refresh({ allowNetwork: false });
		const model = modelRuntime.getModel(request.route.provider, request.route.model);
		if (!model) throw new Error("Local Workflow provider route is unavailable");
		return { modelRuntime, model };
	}
	const { modelRuntime, model } = accountDir
		? await resolveProviderModelRuntime({
				agentDir: accountDir,
				provider: request.route.provider,
				model: request.route.model,
			})
		: await offline(modelModule!);

	const env = { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir };
	const permission = createPermissionService({
		workspaceCwd: workspace,
		agentDir,
		homeDir,
		tmpDir,
		env,
		privateWorkflowTmp: true,
	});
	let requests = 0;

	async function decide(call: PermissionRequest): Promise<PermissionDecision> {
		if (++requests > MAX_TOOL_REQUESTS) return deny("Local Worker tool budget exhausted");
		if (!allowed.includes(call.toolName) || canonicalize(call.cwd) !== workspace) {
			return deny("Local Worker tool or workspace is outside its scope");
		}
		if (call.toolName !== "bash") {
			const input = call.input as { path?: unknown } | null;
			if (typeof input?.path !== "string") return deny("Local Worker file tools require a path");
			const file = resolveAgainst(workspace, input.path, homeDir);
			if (file === workRoot || !isWithin(workRoot, file) || canonicalize(file) !== file) {
				return deny("Local Worker file tools may only use the designated work directory");
			}
			if (call.toolName === "read") {
				const info = lstatSync(file, { throwIfNoEntry: false });
				if (!info?.isFile() || info.nlink !== 1) {
					return deny("Local Worker reads require a regular file without links");
				}
			}
		}
		return permission.permissions.decide(call);
	}

	return createRuntimeHost({
		cwd: workspace,
		agentDir,
		homeDir,
		tmpDir,
		env,
		includeBuiltins: false,
		includeTodo: false,
		includeAskUser: false,
		includeBackground: false,
		includeGoal: false,
		includeCompaction: false,
		includeWebResearch: false,
		includeSubagents: false,
		skillsEnabled: false,
		features: [
			createManagedBuiltinToolsFeature(permission, {
				workflowWriteRoot: workRoot,
				restrictReadToWorkflowWriteRoot: true,
			}),
		],
		permissionPort: { decide },
		sandboxPort: permission.sandbox,
		session: { modelRuntime, model, thinkingLevel: "off", tools: [...allowed] },
	});
}

runSubagentWorker({ createRuntime: createLocalWorkerRuntime, singleTask: true });
