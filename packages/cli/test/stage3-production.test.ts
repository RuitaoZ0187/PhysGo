import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeHost } from "../src/host.ts";
import { terminalSsh } from "../src/workflow-ssh.ts";

test("SSH alias and rsync directory, manifest and partial-file recovery without network", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pg-ssh-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const config = join(root, "config"),
		shell = join(root, "local");
	writeFileSync(config, "Host lab\n HostName example.invalid\n User synthetic\n Port 2222\n");
	writeFileSync(
		shell,
		'#!/bin/sh\nset -eu\ncd "$(dirname "$0")"' + '\ntest "$1" = lab\nshift\ntest "$1" = rsync\nexec "$@"\n',
		{
			mode: 0o700,
		},
	);
	const ssh = terminalSsh(root, undefined, config, "'" + shell.replaceAll("'", "''") + "'");
	const target = ssh.resolve("lab");
	assert.equal(target.host, "example.invalid");
	assert.equal(target.port, 2222);
	mkdirSync(join(root, "work"));
	mkdirSync(join(root, "copy"));
	mkdirSync(join(root, "copy/.physgo-partial"));
	const data = Buffer.from([0, 255, 254, 2]);
	writeFileSync(join(root, "copy/.physgo-partial/data"), data.subarray(0, 2));
	writeFileSync(join(root, "work/data"), data);
	writeFileSync(join(root, "work/extra"), "extra");
	const req = {
		alias: "lab",
		root,
		localPath: "work",
		remotePath: "copy",
		paths: ["data"],
		direction: "upload" as const,
		preview: false,
		backup: ".backup",
	};
	assert.match(await ssh.transfer({ ...req, preview: true }), /data/);
	assert.ok(!existsSync(join(root, "copy/data")));
	const [cwd, agentDir, homeDir, tmpDir] = ["ws", "agent", "home", "tmp"].map((name) => join(root, name));
	for (const dir of [cwd, agentDir, homeDir, tmpDir, join(cwd, "work")]) mkdirSync(dir);
	writeFileSync(join(cwd, "work/data"), data);
	writeFileSync(
		join(agentDir, "research.json"),
		JSON.stringify({ schemaVersion: 3, connectors: { ssh: { enabled: true, hostConfigured: true } } }),
	);
	let prompts = 0;
	const runtimeHost = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, PI_OFFLINE: "1" },
		productTools: true,
		combined: true,
		workflow: "local",
		workflowConnectorPorts: {
			terminalSsh: ssh,
			process: {
				kind: "process",
				mock: true,
				async run() {
					throw Error("unexpected SSH process");
				},
			},
		},
		approvalPort: {
			async requestApproval(r) {
				prompts++;
				return { requestId: r.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(r) {
				prompts++;
				return { requestId: r.requestId, action: "approve" };
			},
		},
	});
	try {
		const out = await runtimeHost.runtime.executeTool("workflow_apply", {
			op: "connector",
			payload: {
				connector: "ssh",
				action: "transfer",
				direction: req.direction,
				alias: req.alias,
				localPath: req.localPath,
				remotePath: req.remotePath,
				paths: req.paths,
			},
		});
		assert.ok(!out.isError, JSON.stringify(out.details));
		assert.match(JSON.stringify(out.details), /verified_snapshot/);
		assert.equal(prompts, 1);
	} finally {
		await runtimeHost.dispose();
	}
	assert.deepEqual(readFileSync(join(root, "copy/data")), data);
	assert.ok(!existsSync(join(root, "copy/extra")));
	await ssh.transfer({ ...req, paths: [] });
	assert.equal(readFileSync(join(root, "copy/extra"), "utf8"), "extra");
	assert.equal(await ssh.transfer({ ...req, preview: true }), "");
});
for (const existing of [false, true])
	test("product TeX compile and render, existing project=" + existing, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pg-ordinary-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const [cwd, agentDir, homeDir, tmpDir] = ["ws", "agent", "home", "tmp"].map((name) => join(root, name));
		for (const d of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(d);
		writeFileSync(join(cwd, "main.tex"), "\\documentclass{article}\\begin{document}A\\newpage B\\end{document}");
		const state = join(cwd, "PhysGo/state.json");
		const original = JSON.stringify({
			_version: 1,
			project_reference: { project_name: "Test" },
			position: {},
			intermediate_results: [],
			open_questions: [],
			pending_todos: [],
			decisions: [],
			convention_lock: {},
			continuation: {},
		});
		if (existing) {
			mkdirSync(join(cwd, "PhysGo"));
			mkdirSync(join(cwd, "PhysGo/phases"));
			writeFileSync(join(cwd, "PhysGo/CONTEXT.md"), "# Context");
			writeFileSync(state, original);
		}
		const host = await createRuntimeHost({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, PI_OFFLINE: "1" },
			productTools: true,
			combined: true,
			workflow: "local",

			approvalPort: {
				async requestApproval(r) {
					return { requestId: r.requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request(r) {
					return { requestId: r.requestId, action: "approve" };
				},
			},
		});
		try {
			if (!existing) {
				const tool = host.runtime.tools.find((t) => t.name === "workflow_apply");
				const schema = tool?.parameters as {
					properties: { op: { enum: string[] }; payload: { description: string } };
				};
				assert.deepEqual(schema.properties.op.enum, ["manuscript", "connector", "maintain"]);
				assert.match(schema.properties.payload.description, /workflow_read op=help query=apply/);
				const guide = await host.runtime.executeTool("workflow_read", { op: "help", query: "apply" });
				assert.ok(!guide.isError);
				const help = JSON.stringify(guide.content);
				for (const action of [
					"translate_check",
					"compile",
					"render",
					"profile_mark_reviewed",
					"srvstatus",
					"revoke",
					"push",
					"approve",
				])
					assert.ok(help.includes(action), action);
				assert.doesNotMatch(help, /- init \{project:|- close \{|phase_mark_stale/);
				const denied = await host.runtime.executeTool("workflow_apply", {
					op: "maintain",
					payload: { action: "phase_mark_stale" },
				});
				assert.ok(denied.isError);
			}
			const apply = async (payload: Record<string, unknown>) => {
				const out = await host.runtime.executeTool("workflow_apply", { op: "manuscript", payload });
				assert.ok(!out.isError, JSON.stringify(out.details).slice(0, 600));
				return (out.details as { result: { pdfPath: string; pages: { path: string }[] } }).result;
			};
			const compiled = await apply({ action: "compile", tool: "pdflatex", path: "main.tex" });
			const images = await apply({ action: "render", path: compiled.pdfPath, firstPage: 1, lastPage: 5 });
			assert.partialDeepStrictEqual(images, {
				coverage: "partial",
				missingPages: [{ first: 3, last: 5 }],
				checkedPages: [],
				visualStatus: "unchecked",
			});
			assert.equal(images.pages.length, 2);
			assert.ok(!existsSync(join(cwd, "state/state.json")));
			if (existing) assert.equal(readFileSync(state, "utf8"), original);
			else assert.ok(!existsSync(state));
		} finally {
			await host.dispose();
		}
	});
