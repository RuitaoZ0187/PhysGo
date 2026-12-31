import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { repositorySkillPath } from "@physgo/workflow";
import { createRuntimeHost } from "../src/host.ts";
import { resolveSkill, skillAliases } from "../src/kernel-commands.ts";
import { createCheckpointModel } from "./fixtures/checkpoint-model.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("existing repositories expand all eleven explicit skill commands, keep generic writers and do not inject descriptions", async (t) => {
	const f = makeHarnessFixture(t);
	mkdirSync(join(f.cwd, "PhysGo"));
	writeFileSync(join(f.cwd, "PhysGo/state.json"), JSON.stringify({ _version: 1, position: { current_phase: "01" } }));
	const { provider, model, modelRuntime } = await createCheckpointModel();
	const host = await createRuntimeHost({
		...f.hostOptions,
		...optionalFeatures,
		workflow: "local",
		combined: true,
		productTools: true,
		session: { model, modelRuntime },
	});
	t.after(() => host.dispose());
	const r = host.runtime;
	assert.equal(Object.keys(skillAliases).length, 11);
	for (const name of ["write", "edit", "bash", "background"])
		assert.ok(
			r.tools.some((tool) => tool.name === name),
			name,
		);
	const explicit = r.skills.filter((s) => s.name.startsWith("physgo-"));
	assert.equal(explicit.length, 11);
	assert.ok(explicit.every((s) => s.disableModelInvocation));
	for (const name of Object.keys(skillAliases)) {
		const skill = readFileSync(join(repositorySkillPath, name, "SKILL.md"), "utf8")
			.replace(/^---\n[\s\S]+?\n---\n/, "")
			.trim();
		const line = `/skill:${name} synthetic-argument`;
		assert.equal(resolveSkill(line, r), line);
		let seen = "";
		let prompt = "";
		provider.setResponses([
			(context) => {
				const m = context.messages.at(-1)!;
				seen =
					typeof m.content === "string"
						? m.content
						: m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
				prompt = JSON.stringify(context.messages.filter((m) => m.role === "system"));
				return fauxAssistantMessage("ok");
			},
		]);
		await r.session.prompt(line, { origin: "direct-human" });
		assert.ok(seen.includes(skill), name);
		assert.ok(seen.includes("synthetic-argument"));
		assert.ok(prompt.length > 2);
		assert.ok(!explicit.some((s) => prompt.includes(JSON.stringify(s.description).slice(1, -1))));
	}
});

test("Explicit actions retain common constraints and allow returning to the complete built-in skill", async (t) => {
	const f = makeHarnessFixture(t);
	const { provider, model, modelRuntime } = await createCheckpointModel();
	const host = await createRuntimeHost({
		...f.hostOptions,
		...optionalFeatures,
		workflow: "local",
		combined: true,
		productTools: true,
		session: { model, modelRuntime },
	});
	t.after(() => host.dispose());
	const r = host.runtime;
	for (const [skill, action, required, skip] of [
		["connectors", "git", "precheck", "srvstatus.sh"],
		["connectors", "ssh", "srvstatus.sh", "### 1) Overleaf"],
		["connectors", "overleaf", "### 1) Overleaf", "srvstatus.sh"],
		["manuscript", "translate", "硬不变量", "## tex-write"],
		["manuscript", "compile", "action=compile", "## tex-translate"],
		["manuscript", "write", "## tex-write", "## tex-translate"],
		["literature", "verify", "### verify", "### ingest"],
		["literature", "discover", "### discover", "### verify"],
		["literature", "ingest", "### ingest", "### synthesize"],
		["literature", "synthesize", "### synthesize", "### ingest"],
	] as const) {
		const command = "/skill:" + skill;
		assert.equal(resolveSkill(command, r), command);
		const unscoped = command + " --action unknown material";
		assert.equal(resolveSkill(unscoped, r), unscoped);
		const input = command + " --action " + action + " 仅分析，不写入";
		const selected = resolveSkill(input, r)!;
		assert.ok(selected.includes(required), input);
		assert.ok(!selected.includes(skip), input);
		assert.ok(selected.includes("仅分析，不写入"));
		assert.ok(selected.includes("workflow_read") && selected.includes("workflow_apply"));
		let seen = "";
		provider.setResponses([
			(ctx) => {
				seen = JSON.stringify(ctx.messages.at(-1));
				return fauxAssistantMessage("ok");
			},
		]);
		await r.session.prompt(selected, { origin: "direct-human" });
		assert.ok(seen.includes(required) && !seen.includes(skip));
		const file = r.skills.find((s) => s.name === skill)!.filePath;
		const method = readFileSync(file, "utf8");
		const managed = skill === "connectors" ? "" : readFileSync(join(dirname(file), "WORKFLOW.md"), "utf8");
		const full = method + managed;
		if (managed) {
			assert.ok(selected.includes(method.slice(method.indexOf("# ")).trim()));
			assert.ok(managed.includes(required) && managed.includes(skip));
		}
		assert.ok(full.includes(skip));
		t.diagnostic(action + " " + Buffer.byteLength(full) + " -> " + Buffer.byteLength(selected));
	}
});
