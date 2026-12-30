import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Terminal } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import { createNativeTuiController, type NativeTuiController, type NativeTuiOptions } from "./archive/controller.ts";

const execFileAsync = promisify(execFile);
const PYTHON = "python3";
const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAUX_REPLY = "h2c queue reply";

// Allowed compliant strategies after a failed switch: keep the queued input as
// an unsent draft (with an explicit prompt) or explicitly reject it while
// retaining the editable text. Either way the screen must say it was not sent;
// silently sending it to the previous session is forbidden.
const UNSENT_NOTICE_PATTERN =
	/(not sent|unsent|not delivered|did not send|draft|草稿|未发送|未送出|rejected|reject|拒绝|保留|discarded)/i;

class FakeTerminal implements Terminal {
	columns: number;
	rows: number;
	writes: string[] = [];
	started = false;
	inputHandler?: (data: string) => void;
	resizeHandler?: () => void;
	constructor(columns = 124, rows = 32) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
	}
	stop(): void {
		this.started = false;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {
		this.writes.push("\x1b[?25l");
	}
	showCursor(): void {
		this.writes.push("\x1b[?25h");
	}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
}

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly sessionsDir: string;
}

function makeFixture(prefix: string): Fixture {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir, sessionsDir: join(agentDir, "sessions") };
}

function makeController(
	fx: Fixture,
	options: Partial<Pick<NativeTuiOptions, "sessionId" | "fauxReply" | "hostOverrides" | "terminal">> = {},
): Promise<NativeTuiController> {
	return createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: options.fauxReply ?? FAUX_REPLY,
		terminal: options.terminal ?? new FakeTerminal(124, 32),
		sessionAction: "new",
		...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		hostOverrides: {
			includeSubagents: false,
			includeWebResearch: false,
			goalFeatureOptions: { autoRound: false },
			...(options.hostOverrides ?? {}),
		},
	});
}

function listSessionFiles(fx: Fixture): string[] {
	if (!existsSync(fx.sessionsDir)) return [];
	return readdirSync(fx.sessionsDir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => join(fx.sessionsDir, name));
}

function readSessionHeader(file: string): { id: string; cwd: string; parentSession?: string } {
	const line = readFileSync(file, "utf8")
		.split("\n")
		.find((value) => value.length > 0);
	assert.ok(line);
	const parsed = JSON.parse(line) as { type?: string; id?: string; cwd?: string; parentSession?: string };
	assert.equal(parsed.type, "session");
	assert.equal(typeof parsed.id, "string");
	assert.equal(typeof parsed.cwd, "string");
	return parsed as { id: string; cwd: string; parentSession?: string };
}

function fileForSession(fx: Fixture, sessionId: string): string {
	const matches = listSessionFiles(fx).filter((file) => readSessionHeader(file).id === sessionId);
	assert.equal(matches.length, 1, `expected one session file for ${sessionId}, found ${matches.length}`);
	return matches[0] as string;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const rawBlock of content) {
		if (!rawBlock || typeof rawBlock !== "object") continue;
		const block = rawBlock as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("");
}

function branchMessages(controller: NativeTuiController): { role: string; text: string }[] {
	const messages: { role: string; text: string }[] = [];
	for (const entry of controller.runtime.session.getBranch()) {
		if (entry.type !== "message" || entry.message === undefined) continue;
		messages.push({
			role: String(entry.message.role),
			text: messageText(entry.message.content),
		});
	}
	return messages;
}

function userTexts(controller: NativeTuiController): string[] {
	return branchMessages(controller)
		.filter((message) => message.role === "user")
		.map((message) => message.text)
		.filter((text) => text.length > 0);
}

function assistantTexts(controller: NativeTuiController): string[] {
	return branchMessages(controller)
		.filter((message) => message.role === "assistant")
		.map((message) => message.text);
}

function fileMessageEntries(file: string): { role: string; text: string }[] {
	const entries: { role: string; text: string }[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line.trim().length === 0) continue;
		const parsed = JSON.parse(line) as { type?: string; message?: { role?: unknown; content?: unknown } };
		if (parsed.type !== "message" || parsed.message === undefined) continue;
		entries.push({ role: String(parsed.message.role), text: messageText(parsed.message.content) });
	}
	return entries;
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}

function screen(controller: NativeTuiController): string {
	return stripAnsi(controller.render(124).join("\n"));
}

function userRecordCount(rendered: string, text: string): number {
	return rendered.split("\n").filter((line) => {
		if (!line.includes(text)) return false;
		const trimmed = line.trim();
		return /^(?:you|user|用户|human)\s*[:：]/i.test(trimmed) || /^(?:>|›|❯)\s+/.test(trimmed);
	}).length;
}

function isTurnEvent(event: { type: string }): boolean {
	return (
		event.type === "turn_start" ||
		event.type === "assistant_text_delta" ||
		event.type === "agent_settled" ||
		event.type === "tool_start" ||
		event.type === "tool_end"
	);
}

async function assertQueuedInputNotSentToPreviousSession(
	controller: NativeTuiController,
	queuedText: string,
): Promise<void> {
	assert.equal(JSON.stringify(controller.runtime.session.getBranch()).includes(queuedText), false);
	const rendered = screen(controller);
	assert.match(rendered, /not found|error/i, `session switch failure must remain visible:\n${rendered}`);
	assert.ok(
		UNSENT_NOTICE_PATTERN.test(rendered),
		`screen must explicitly state queued input was not sent (unsent draft or explicit rejection):\n${rendered}`,
	);
	const editorText = controller.host.editor.getText();
	assert.ok(
		editorText.includes(queuedText) || rendered.includes(queuedText),
		`queued input must remain visible as editable draft or rejection notice:\n${rendered}`,
	);
}

test("H2c: ordinary input queued behind a failed /resume is never sent to the previous session A", async () => {
	const fx = makeFixture("h2c-queue-resume-fail");
	const controller = await makeController(fx, { sessionId: "h2c-resume-A" });
	const queued = "queued after missing resume";
	try {
		await controller.submit("seed A prompt");
		await controller.whenIdle();
		const oldFile = fileForSession(fx, "h2c-resume-A");
		const oldFileBefore = readFileSync(oldFile, "utf8");
		const oldUsersBefore = userTexts(controller);
		const oldAssistantsBefore = assistantTexts(controller).length;

		const turnEvents: string[] = [];
		const unsubscribe = controller.runtime.events.subscribe((event) => {
			if (isTurnEvent(event)) turnEvents.push(event.type);
		});
		const first = controller.submit("/resume nonexistent-test-session");
		const second = controller.submit(queued);
		await Promise.all([first, second]);
		await controller.whenIdle();
		unsubscribe();

		assert.equal(controller.runtime.session.id, "h2c-resume-A");
		assert.deepEqual(userTexts(controller), oldUsersBefore);
		assert.equal(assistantTexts(controller).length, oldAssistantsBefore);
		assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore, "old session A file must remain unchanged");
		assert.deepEqual(
			turnEvents,
			[],
			`queued input must not start a model turn on old session A: ${turnEvents.join(",")}`,
		);
		await assertQueuedInputNotSentToPreviousSession(controller, queued);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: ordinary input queued behind /new runs exactly once on the new branch and is shown", async () => {
	const fx = makeFixture("h2c-queue-new");
	const controller = await makeController(fx, { sessionId: "h2c-new-A" });
	const queued = "queued after new";
	try {
		await controller.submit("seed A prompt");
		await controller.whenIdle();
		const oldFile = fileForSession(fx, "h2c-new-A");
		const oldFileBefore = readFileSync(oldFile, "utf8");
		const oldGeneration = controller.runtime.session.generation;

		const oldTurnEvents: string[] = [];
		const unsubscribe = controller.runtime.events.subscribe((event) => {
			if (isTurnEvent(event)) oldTurnEvents.push(event.type);
		});
		const first = controller.submit("/new");
		const second = controller.submit(queued);
		await Promise.all([first, second]);
		await controller.whenIdle();
		unsubscribe();

		const newId = controller.runtime.session.id;
		assert.notEqual(newId, "h2c-new-A");
		assert.ok(controller.runtime.session.generation > oldGeneration);
		assert.deepEqual(userTexts(controller), [queued]);
		const assistants = assistantTexts(controller);
		assert.equal(assistants.length, 1, "queued input must produce exactly one model turn on the new session");
		assert.ok(assistants[0]?.includes(FAUX_REPLY));
		assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore, "old session A file must remain unchanged");
		assert.deepEqual(oldTurnEvents, [], `old session A must not run the queued turn: ${oldTurnEvents.join(",")}`);

		const newFile = fileForSession(fx, newId);
		const persisted = fileMessageEntries(newFile);
		assert.deepEqual(
			persisted.filter((message) => message.role === "user").map((message) => message.text),
			[queued],
		);
		assert.equal(persisted.filter((message) => message.role === "assistant").length, 1);

		const rendered = screen(controller);
		assert.ok(rendered.includes(`session: new ${newId}`));
		assert.equal(
			userRecordCount(rendered, queued),
			1,
			`rendered screen must show the queued input as one user record:\n${rendered}`,
		);
		assert.equal((rendered.match(/assistant:/g) ?? []).length, 1);
		assert.ok(rendered.includes(FAUX_REPLY));
		assert.equal(controller.host.editor.getText().includes(queued), false, "sent input must not remain as a draft");
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c control: waiting for /new to complete before sending shows user input and executes once", async () => {
	const fx = makeFixture("h2c-queue-new-control");
	const controller = await makeController(fx, { sessionId: "h2c-new-control-A" });
	const prompt = "prompt after awaited new";
	try {
		await controller.submit("seed control");
		await controller.whenIdle();
		await controller.submit("/new");
		const newId = controller.runtime.session.id;
		assert.notEqual(newId, "h2c-new-control-A");
		await controller.submit(prompt);
		await controller.whenIdle();

		assert.deepEqual(userTexts(controller), [prompt]);
		assert.equal(assistantTexts(controller).length, 1);
		const rendered = screen(controller);
		assert.ok(rendered.includes(`session: new ${newId}`));
		assert.equal(userRecordCount(rendered, prompt), 1);
		assert.equal((rendered.match(/assistant:/g) ?? []).length, 1);
		assert.ok(rendered.includes(FAUX_REPLY));
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: ordinary input queued behind a successful /resume runs once on the resumed branch and is shown", async () => {
	const fx = makeFixture("h2c-queue-resume-ok");
	const target = await makeController(fx, { sessionId: "h2c-resume-target" });
	try {
		await target.submit("resume target seed");
		await target.whenIdle();
	} finally {
		await target.stop();
	}
	const targetFile = fileForSession(fx, "h2c-resume-target");

	const controller = await makeController(fx, { sessionId: "h2c-resume-current" });
	const queued = "queued after resume";
	try {
		await controller.submit("current seed");
		await controller.whenIdle();
		const currentFile = fileForSession(fx, "h2c-resume-current");
		const currentFileBefore = readFileSync(currentFile, "utf8");

		const oldTurnEvents: string[] = [];
		const unsubscribe = controller.runtime.events.subscribe((event) => {
			if (isTurnEvent(event)) oldTurnEvents.push(event.type);
		});
		const first = controller.submit("/resume h2c-resume-target");
		const second = controller.submit(queued);
		await Promise.all([first, second]);
		await controller.whenIdle();
		unsubscribe();

		assert.equal(controller.runtime.session.id, "h2c-resume-target");
		assert.deepEqual(userTexts(controller), ["resume target seed", queued]);
		const assistants = assistantTexts(controller);
		assert.equal(assistants.length, 2);
		assert.equal(assistants.filter((text) => text.includes(FAUX_REPLY)).length, 2);
		assert.equal(readFileSync(currentFile, "utf8"), currentFileBefore, "previous session file must remain unchanged");
		assert.deepEqual(oldTurnEvents, [], `previous session must not run the queued turn: ${oldTurnEvents.join(",")}`);

		const persisted = fileMessageEntries(targetFile);
		assert.deepEqual(
			persisted.filter((message) => message.role === "user").map((message) => message.text),
			["resume target seed", queued],
		);
		assert.equal(persisted.filter((message) => message.role === "assistant").length, 2);

		const rendered = screen(controller);
		assert.ok(rendered.includes("session: resumed h2c-resume-target"));
		assert.equal(userRecordCount(rendered, "resume target seed"), 1);
		assert.equal(
			userRecordCount(rendered, queued),
			1,
			`rendered screen must show the queued input as one user record:\n${rendered}`,
		);
		assert.equal((rendered.match(/assistant:/g) ?? []).length, 2);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: ordinary input queued behind a successful /fork runs once on the fork branch and is shown", async () => {
	const fx = makeFixture("h2c-queue-fork");
	const controller = await makeController(fx, { sessionId: "h2c-fork-parent" });
	const queued = "queued after fork";
	try {
		await controller.submit("seed parent prompt");
		await controller.whenIdle();
		const parentFile = fileForSession(fx, "h2c-fork-parent");
		const parentFileBefore = readFileSync(parentFile, "utf8");

		const oldTurnEvents: string[] = [];
		const unsubscribe = controller.runtime.events.subscribe((event) => {
			if (isTurnEvent(event)) oldTurnEvents.push(event.type);
		});
		const first = controller.submit("/fork");
		const second = controller.submit(queued);
		await Promise.all([first, second]);
		await controller.whenIdle();
		unsubscribe();

		const forkId = controller.runtime.session.id;
		assert.notEqual(forkId, "h2c-fork-parent");
		assert.deepEqual(userTexts(controller), ["seed parent prompt", queued]);
		const assistants = assistantTexts(controller);
		assert.equal(assistants.length, 2);
		assert.equal(assistants.filter((text) => text.includes(FAUX_REPLY)).length, 2);
		assert.equal(readFileSync(parentFile, "utf8"), parentFileBefore, "fork parent file must remain unchanged");
		assert.deepEqual(
			oldTurnEvents,
			[],
			`fork parent session must not run the queued turn: ${oldTurnEvents.join(",")}`,
		);

		const forkFile = fileForSession(fx, forkId);
		assert.equal(readSessionHeader(forkFile).parentSession, parentFile);
		const persisted = fileMessageEntries(forkFile);
		assert.deepEqual(
			persisted.filter((message) => message.role === "user").map((message) => message.text),
			["seed parent prompt", queued],
		);
		assert.equal(persisted.filter((message) => message.role === "assistant").length, 2);

		const rendered = screen(controller);
		assert.ok(rendered.includes(`session: forked ${forkId}`));
		assert.equal(userRecordCount(rendered, "seed parent prompt"), 1);
		assert.equal(
			userRecordCount(rendered, queued),
			1,
			`rendered screen must show the queued input as one user record:\n${rendered}`,
		);
		assert.equal((rendered.match(/assistant:/g) ?? []).length, 2);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2c: ordinary input queued behind a failed /fork is never sent to the previous session", async () => {
	const fx = makeFixture("h2c-queue-fork-fail");
	const controller = await makeController(fx, { sessionId: "h2c-fork-stay" });
	const queued = "queued after failed fork";
	try {
		await controller.submit("seed fork stay");
		await controller.whenIdle();
		const oldFile = fileForSession(fx, "h2c-fork-stay");
		const oldFileBefore = readFileSync(oldFile, "utf8");
		const oldUsersBefore = userTexts(controller);
		const oldAssistantsBefore = assistantTexts(controller).length;

		const turnEvents: string[] = [];
		const unsubscribe = controller.runtime.events.subscribe((event) => {
			if (isTurnEvent(event)) turnEvents.push(event.type);
		});
		const first = controller.submit("/fork nonexistent-parent-id");
		const second = controller.submit(queued);
		await Promise.all([first, second]);
		await controller.whenIdle();
		unsubscribe();

		assert.equal(controller.runtime.session.id, "h2c-fork-stay");
		assert.deepEqual(userTexts(controller), oldUsersBefore);
		assert.equal(assistantTexts(controller).length, oldAssistantsBefore);
		assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore, "old session file must remain unchanged");
		assert.deepEqual(
			turnEvents,
			[],
			`queued input must not start a model turn on old session: ${turnEvents.join(",")}`,
		);
		await assertQueuedInputNotSentToPreviousSession(controller, queued);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

for (const queued of [[], ["firstQueued"], ["firstQueued", "/clear", "secondQueued", "firstQueued"]]) {
	test(`H2c: failed /new preserves the active editor draft with ${queued.length} queued inputs`, async () => {
		const fx = makeFixture("h2c-queue-new-fail");
		const terminal = new FakeTerminal();
		let failNextBuild = false;
		const controller = await makeController(fx, {
			sessionId: "h2c-new-stay",
			terminal,
			hostOverrides: {
				featureFactories: [
					() => {
						if (failNextBuild) {
							failNextBuild = false;
							throw new Error("test candidate construction failed");
						}
						return { id: "queue-test", register() {} };
					},
				],
			},
		});
		const submitKeys = (text: string) => {
			terminal.sendInput(text);
			terminal.sendInput("\r");
		};
		const unfinished = "unfinishedNextDraft";
		try {
			await controller.submit("seed retained on old branch");
			const oldRuntime = controller.runtime;
			const oldFile = fileForSession(fx, oldRuntime.session.id);
			const oldFileBefore = readFileSync(oldFile, "utf8");
			const turnEvents: string[] = [];
			const unsubscribe = oldRuntime.events.subscribe((event) => {
				if (isTurnEvent(event)) turnEvents.push(event.type);
			});

			controller.start();
			failNextBuild = true;
			submitKeys("/new");
			for (const input of queued) submitKeys(input);
			terminal.sendInput(unfinished);
			assert.equal(controller.host.editor.getText(), unfinished);
			await controller.whenIdle();
			unsubscribe();

			assert.equal(controller.runtime, oldRuntime);
			assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore);
			assert.deepEqual(turnEvents, []);
			assert.equal(controller.host.editor.getText(), unfinished);
			const rendered = screen(controller);
			assert.ok(rendered.includes("test candidate construction failed"));
			assert.ok(rendered.includes("seed retained on old branch"));
			assert.ok(rendered.includes(unfinished));
			assert.deepEqual(
				Array.from(rendered.matchAll(/draft \(not sent\): (\w+)/g), (match) => match[1]),
				queued.filter((text) => text !== "/clear"),
			);
			if (queued.includes("/clear")) assert.ok(rendered.includes("command (not run): /clear"));

			// The retry uses the controller so that it leaves the active editor untouched,
			// just as a UI action that does not submit the editor would.
			await controller.submit("/new");
			assert.notEqual(controller.runtime.session.id, oldRuntime.session.id);
			assert.deepEqual(userTexts(controller), []);
			assert.deepEqual(assistantTexts(controller), []);
			assert.equal(controller.host.editor.getText(), unfinished);

			if (queued.length > 0) {
				await controller.submit("/clear");
				// History Up from the start of the current line recalls distinct submissions.
				// Returning Down restores the active draft and does not send a prompt.
				for (const _ of unfinished) terminal.sendInput("\x1b[D");
				const history = [...new Set([...queued].reverse())];
				for (const input of history) {
					terminal.sendInput("\x1b[A");
					assert.equal(controller.host.editor.getText(), input);
				}
				for (const _ of history) terminal.sendInput("\x1b[B");
				assert.equal(controller.host.editor.getText(), unfinished);
			}
			assert.deepEqual(userTexts(controller), []);
			assert.deepEqual(assistantTexts(controller), []);

			// A fresh explicit submission after retry is the only prompt on the new branch.
			terminal.sendInput("\r");
			await controller.whenIdle();
			assert.deepEqual(userTexts(controller), [unfinished]);
			assert.equal(assistantTexts(controller).length, 1);
			assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore);
		} finally {
			await controller.stop();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});
}

test("H2c: /quit while /new has queued inputs exits without sending or clearing the old session", async () => {
	const fx = makeFixture("h2c-queue-new-exit");
	const terminal = new FakeTerminal();
	const controller = await makeController(fx, { sessionId: "h2c-new-exit", terminal });
	try {
		await controller.submit("seed before quitting");
		const oldFile = fileForSession(fx, controller.runtime.session.id);
		const oldFileBefore = readFileSync(oldFile, "utf8");

		controller.start();
		for (const input of ["/new", "queued before exit", "/clear", "/quit"]) {
			terminal.sendInput(input);
			terminal.sendInput("\r");
		}

		assert.equal(await controller.waitForExit(), 0);
		await controller.whenIdle();
		assert.equal(terminal.started, false);
		assert.deepEqual(listSessionFiles(fx), [oldFile]);
		assert.equal(readFileSync(oldFile, "utf8"), oldFileBefore);
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

const PTY_CONTINUOUS_INPUT_DRIVER = String.raw`#!/usr/bin/env python3
import base64, fcntl, json, os, pty, select, struct, sys, termios, time
if len(sys.argv) != 8:
    print(json.dumps({"error": "usage: pty-continuous.py <node> <cli> <cwd> <agent_dir> <home_dir> <tmp_dir> <session_id>"}))
    sys.exit(2)
node_bin, cli_path, cwd, agent_dir, home_dir, tmp_dir, session_id = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    try:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 124, 0, 0))
    except OSError:
        pass
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home_dir,
        "TMPDIR": tmp_dir,
        "PI_CODING_AGENT_DIR": agent_dir,
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "NODE_OPTIONS": "--max-old-space-size=1024",
    }
    os.execve(node_bin, [node_bin, cli_path, "tui", "--cwd", cwd, "--agent-dir", agent_dir,
                         "--home-dir", home_dir, "--tmp-dir", tmp_dir, "--faux-reply", "offline tui reply",
                         "--session-action", "new", "--session-id", session_id], env)

output = bytearray()
deadline = time.time() + 25.0

def read_some(timeout=0.5):
    if time.time() > deadline:
        raise TimeoutError("pty deadline exceeded")
    ready, _, _ = select.select([master_fd], [], [], timeout)
    if ready:
        try:
            chunk = os.read(master_fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        output.extend(chunk)
        return True
    return False

def rendered_text():
    return output.decode("utf-8", "ignore")

def wait_for(predicate, timeout):
    end = time.time() + timeout
    while time.time() < end:
        if predicate(rendered_text()):
            return True
        read_some(0.2)
    return predicate(rendered_text())

def send_keys(text, delay=0.01):
    for ch in text:
        os.write(master_fd, ch.encode())
        time.sleep(delay)

status = None
try:
    if not wait_for(lambda s: "█▀▀▀▄" in s, 10.0):
        raise AssertionError("banner not rendered")
    send_keys("pty seed A")
    send_keys("\r")
    if not wait_for(lambda s: "offline tui reply" in s, 10.0):
        raise AssertionError("seed reply not rendered")
    time.sleep(0.25)
    # Continuous typing: switch command and follow-up ordinary input arrive in
    # one PTY write so both are submitted before the async switch can resolve.
    os.write(master_fd, b"/resume nonexistent-test-session\rpty queued message\r")
    if not wait_for(lambda s: "not found" in s or "error" in s, 8.0):
        raise AssertionError("switch failure not rendered")
    # Give a buggy implementation time to run the queued prompt on the old session.
    settle_end = time.time() + 0.8
    while time.time() < settle_end:
        read_some(0.1)
    snapshot = bytes(output)
    # Clear any retained draft (Ctrl+U) so the quit command is submitted as /quit.
    os.write(master_fd, b"\x15")
    time.sleep(0.1)
    os.write(master_fd, b"/quit\r")
    while time.time() < deadline:
        read_some(0.2)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done == pid:
            break
    else:
        os.kill(pid, 9)
        raise TimeoutError("tui did not exit after /quit")
    for _ in range(10):
        if not read_some(0.1):
            break
    print(json.dumps({
        "status": os.waitstatus_to_exitcode(status),
        "snapshot_b64": base64.b64encode(snapshot).decode("ascii"),
    }))
except Exception as exc:
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    print(json.dumps({
        "error": str(exc),
        "output_b64": base64.b64encode(bytes(output)).decode("ascii"),
    }))
    sys.exit(1)
`;

async function ansiSnapshotToScreen(ansi: string, cols = 124, rows = 32): Promise<string> {
	const TerminalCtor = xterm.Terminal;
	const term = new TerminalCtor({ cols, rows, allowProposedApi: true, scrollback: 0 });
	await new Promise<void>((resolve) => term.write(ansi, resolve));
	const buffer = term.buffer.active;
	const lines: string[] = [];
	for (let i = 0; i < buffer.length; i++) {
		lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
	}
	term.dispose();
	return lines.join("\n");
}

test("H2c PTY: continuous /resume failure typing does not send the follow-up input to session A", async () => {
	const fx = makeFixture("h2c-queue-pty");
	const driverPath = join(fx.root, "pty-continuous.py");
	const sessionId = "h2c-pty-A";
	const queued = "pty queued message";
	writeFileSync(driverPath, PTY_CONTINUOUS_INPUT_DRIVER, { mode: 0o700 });
	try {
		const result = await execFileAsync(
			PYTHON,
			[driverPath, process.execPath, CLI_PATH, fx.cwd, fx.agentDir, fx.homeDir, fx.tmpDir, sessionId],
			{ encoding: "utf8", timeout: 35000 },
		);
		const parsed = JSON.parse(result.stdout) as {
			status?: number;
			snapshot_b64?: string;
			error?: string;
			output_b64?: string;
		};
		const rawOutput = parsed.output_b64
			? Buffer.from(parsed.output_b64, "base64").toString("utf8")
			: parsed.snapshot_b64
				? Buffer.from(parsed.snapshot_b64, "base64").toString("utf8")
				: "";
		assert.equal(parsed.error, undefined, rawOutput);
		assert.equal(parsed.status, 0, "PTY process exits cleanly after /quit");
		assert.ok(parsed.snapshot_b64, "driver captured the screen while alt screen was active");
		const screenText = await ansiSnapshotToScreen(Buffer.from(parsed.snapshot_b64, "base64").toString("utf8"));

		const sessionFile = fileForSession(fx, sessionId);
		const persisted = fileMessageEntries(sessionFile);
		assert.deepEqual(
			persisted.filter((message) => message.role === "user").map((message) => message.text),
			["pty seed A"],
			"queued input must not be persisted to old session A",
		);
		assert.equal(persisted.filter((message) => message.role === "assistant").length, 1);
		assert.equal(readFileSync(sessionFile, "utf8").includes(queued), false);

		assert.match(screenText, /not found|error/i);
		assert.ok(
			UNSENT_NOTICE_PATTERN.test(screenText),
			`real PTY screen must explicitly state queued input was not sent:\n${screenText}`,
		);
		assert.ok(
			screenText.includes(queued),
			`real PTY screen must retain the unsent input as draft text or notice:\n${screenText}`,
		);
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});
