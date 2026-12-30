import assert from "node:assert/strict";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import { seedProject } from "../../../features/workflow/test/fixture.ts";
export class FakeTerminal implements Terminal {
	columns = 128;
	readonly rows = 36;
	readonly kittyProtocolActive = false;
	private onInput?: (text: string) => void;

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.resize = onResize;
		this.onInput = onInput;
	}
	resize = () => {};
	stop(): void {}
	async drainInput(): Promise<void> {}
	output = "";
	write(chunk: string): void {
		this.output += chunk;
	}
	key(data: string) {
		assert.ok(this.onInput);
		this.onInput(data);
	}
	async expect(text: string) {
		for (let i = 0; i < 250; i++) {
			if (this.output.includes(text)) {
				const frame = this.output;
				this.output = "";
				return frame;
			}
			await new Promise((resolve) => setTimeout(resolve, 8));
		}
		assert.fail(`Missing: ${text} in ${this.output.slice(-500)}`);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}

	submit(text: string): void {
		assert.ok(this.onInput);
		this.onInput(text);
		this.onInput("\r");
	}
}

export function makeHarnessFixture(t: TestContext) {
	return makeFixture(t, false);
}

export function makeFixture(t: TestContext, research = true) {
	const root = mkdtempSync(join(tmpdir(), "physgo-workflow-read-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "workspace");
	const projectRoot = join(cwd, "project");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [projectRoot, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	if (research) seedProject(projectRoot);

	function configure(root: string): void {
		writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: root }));
	}
	if (research) configure(projectRoot);
	return {
		root,
		cwd,
		projectRoot,
		configure,
		hostOptions: {
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		},
	};
}

export const optionalFeatures = {
	includeSubagents: false,
	includeWebResearch: false,
	includeGoal: false,
	probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
};

export function snapshotTree(root: string): Map<string, string | Buffer> {
	const entries = new Map<string, string | Buffer>();
	function visit(relative: string): void {
		const path = join(root, relative);
		const info = lstatSync(path);
		if (info.isSymbolicLink()) {
			entries.set(relative, `link:${readlinkSync(path)}`);
		} else if (info.isDirectory()) {
			entries.set(relative, "directory");
			for (const name of readdirSync(path).sort()) visit(join(relative, name));
		} else {
			entries.set(relative, readFileSync(path));
		}
	}
	visit(".");
	return entries;
}
