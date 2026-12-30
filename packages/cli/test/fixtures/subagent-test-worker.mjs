// Synthetic offline subagent worker fixture for child-process host tests.
// Speaks the JSONL protocol; never uses network/real home or legacy bundles.
import { writeFileSync } from "node:fs";

const mode = process.env.TEST_WORKER_MODE ?? "normal";
let shuttingDown = false;
let started = false;
let pendingInjects = [];
let busy = false;

function emit(payload) {
	try {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	} catch {
		// Parent closed pipe.
	}
}

function sendStatus(status, summary, outcome) {
	emit({
		type: "status",
		status,
		...(summary === undefined ? {} : { summary }),
		...(outcome === undefined ? {} : { outcome }),
	});
}

function handleTask(request, text) {
	if (text.includes("WRITE_ARTIFACT")) {
		writeFileSync("artifact.txt", "artifact from child\n", "utf8");
	}
	sendStatus("idle", `child:${request.role}`, {
		pid: process.pid,
		cwd: process.cwd(),
		home: process.env.HOME,
		tmp: process.env.TMPDIR,
		envKeys: Object.keys(process.env).sort(),
		legacySecret: process.env.LEGACY_SECRET ?? null,
		extra: process.env.PHYSGO_EXTRA ?? null,
		path: process.env.PATH ?? null,
		roleEnv: process.env.PHYSGO_SUBAGENT_ROLE ?? null,
		agentDir: process.env.PHYSGO_AGENT_DIR ?? null,
		workspace: process.env.PHYSGO_WORKSPACE ?? null,
		taskMode: request.taskMode,
		contextMode: request.contextMode,
	});
}

function handleLine(line) {
	if (shuttingDown) return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		if (mode === "normal") sendStatus("failed", "invalid json");
		return;
	}
	if (!message || typeof message !== "object") return;
	if (message.type === "start") {
		if (mode === "no-ready") return;
		if (mode === "bad-json") {
			process.stdout.write("not-json\n");
			return;
		}
		if (mode === "spam-line") {
			process.stdout.write(`${"x".repeat(4096)}\n`);
			return;
		}
		if (started) {
			sendStatus("failed", "duplicate start");
			return;
		}
		started = true;
		if (mode === "stderr-secret") {
			process.stderr.write("SECRET_STDERR_MARKER\n");
		}
		emit({ type: "ready" });
		sendStatus("running", "starting");
		const request = message.request;
		const task = typeof request?.payload?.pack === "string" ? request.payload.pack : "";
		busy = true;
		setTimeout(() => {
			busy = false;
			if (task.includes("SEND_MAIN")) emit({ type: "child_message", message: "child needs attention" });
			handleTask(request, task);
		}, 5);
		return;
	}
	if (!started) return;
	if (message.type === "shutdown") {
		shuttingDown = true;
		if (mode === "ignore-shutdown") {
			process.on("SIGTERM", () => {});
			return;
		}
		process.exit(0);
	}
	if (message.type === "message") {
		if (message.mode === "interrupt") {
			pendingInjects = [];
			sendStatus("idle", "interrupted");
			return;
		}
		if (message.mode === "inject") {
			pendingInjects.push(message.message);
			return;
		}
		if (message.mode === "followup") {
			if (typeof message.message === "string" && message.message.includes("FAIL")) {
				sendStatus("failed", "failed by request");
				return;
			}
			const text = [...pendingInjects, message.message].join("\n");
			pendingInjects = [];
			if (text.includes("WRITE_ARTIFACT")) {
				writeFileSync("artifact.txt", "artifact from followup\n", "utf8");
			}
			if (text.includes("SEND_MAIN")) emit({ type: "child_message", message: `followup to main: ${text}` });
			sendStatus("idle", `echo:${text}`, {
				pid: process.pid,
				mode: message.mode,
				injected: [...pendingInjects],
			});
		}
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index !== -1) {
		const line = buffer.slice(0, index).replace(/\r$/, "");
		buffer = buffer.slice(index + 1);
		if (line.length > 0) handleLine(line);
		index = buffer.indexOf("\n");
	}
});
process.stdin.on("end", () => {
	shuttingDown = true;
});
process.on("uncaughtException", (error) => {
	sendStatus("failed", `fixture error: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
void busy;
