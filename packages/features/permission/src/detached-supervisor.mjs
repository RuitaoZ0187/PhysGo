#!/usr/bin/env node
// Independent supervisor for detached local long computations.
// Runs under node with a minimal env, spawns bwrap in its own process group,
// streams output to a private log file, and atomically writes a result JSON.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import path from "node:path";

const INHERITED_ROOT_FD = 3;
const TASK_ID_PATTERN = /^det-[0-9a-f]{16,64}$/;
const MAX_SPEC_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const LOG_TRUNCATION_MARKER = Buffer.from("\n[log truncated: kept most recent output]\n", "utf8");
const MINIMAL_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	LANG: "C.UTF-8",
};

let taskId = null;
let logPath = null;
let resultPath = null;
let startedAt = Date.now();
let pathsValidated = false;
let resultWritten = false;
let exitScheduled = false;
let logFd = null;
let child = null;
let childPid = null;
let processStartTime = undefined;
let inheritRootFd = false;
let scienceFds=[];
let handshakePending = false;
let handshakeFlushed = false;

process.on("SIGHUP", () => {
	// Detached computation must survive terminal closure.
});
process.on("disconnect", () => {
	// Parent IPC closure must not terminate the supervisor.
});
process.on("error", () => {
	// Best-effort IPC errors are ignored.
});

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function closeLog() {
	if (logFd === null) return;
	const fd = logFd;
	logFd = null;
	try {
		closeSync(fd);
	} catch {
		// ignore
	}
}

function closeInheritedRootFd() {
	if (!inheritRootFd) return;
	try {
		closeSync(INHERITED_ROOT_FD);
for(const fd of scienceFds)closeSync(fd);
	} catch {
		// ignore
	}
}

function detachChannel() {
	try {
		if (process.connected) process.disconnect();
	} catch {
		// ignore
	}
}

function exitAfterFlush(message, code) {
	if (exitScheduled) return;
	exitScheduled = true;
	let exited = false;
	const exitNow = () => {
		if (exited) return;
		exited = true;
		process.exit(code);
	};
	if (message && typeof process.send === "function" && process.connected) {
		try {
			process.send(message, () => {
				detachChannel();
				setTimeout(exitNow, 10);
			});
			setTimeout(exitNow, 150);
			return;
		} catch {
			// fall through to immediate exit
		}
	}
	if (process.connected && handshakePending && !handshakeFlushed) {
		let attempts = 0;
		const waitForHandshake = () => {
			if (handshakeFlushed || !process.connected || attempts >= 5) {
				detachChannel();
				exitNow();
				return;
			}
			attempts += 1;
			setTimeout(waitForHandshake, 10);
		};
		waitForHandshake();
		return;
	}
	exitNow();
}

function sendHandshake(message) {
	try {
		if (typeof process.send === "function" && process.connected) {
			handshakePending = true;
			process.send(message, () => {
				handshakePending = false;
				handshakeFlushed = true;
				detachChannel();
			});
			setTimeout(detachChannel, 100);
			return;
		}
	} catch {
		// parent may already be gone
	}
	handshakeFlushed = true;
}

function readProcessStartTime(pid) {
	try {
		const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = raw.lastIndexOf(")");
		if (close < 0) return undefined;
		const fields = raw.slice(close + 2).trim().split(/\s+/);
		// Field 3 is `state`; field 22 (`starttime`) is index 19 after `)`.
		const starttime = fields[19];
		return typeof starttime === "string" && /^\d+$/.test(starttime) ? starttime : undefined;
	} catch {
		return undefined;
	}
}

function verifyJobsDir(dir) {
	const info = lstatSync(dir);
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error("managed detached jobs directory is not a real directory");
	}
	if ((info.mode & 0o777) !== 0o700) {
		throw new Error("managed detached jobs directory must be 0700");
	}
}

function openLog(filePath, dir) {
	verifyJobsDir(dir);
	const existing = lstatSync(filePath, { throwIfNoEntry: false });
	if (existing !== undefined) {
		if (existing.isSymbolicLink()) throw new Error("refusing symlink detached log path");
		if (!existing.isFile() || existing.nlink !== 1) throw new Error("detached log path is not a private regular file");
	}
	const fd = openSync(
		filePath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1) throw new Error("detached log is not a private regular file");
		fchmodSync(fd, 0o600);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function readTailBytes(filePath, length) {
	try {
		const info = lstatSync(filePath);
		if (info.isSymbolicLink() || !info.isFile() || length <= 0) return Buffer.alloc(0);
		const count = Math.min(info.size, length);
		if (count <= 0) return Buffer.alloc(0);
		const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const buffer = Buffer.alloc(count);
			readSync(fd, buffer, 0, count, info.size - count);
			return buffer;
		} finally {
			closeSync(fd);
		}
	} catch {
		return Buffer.alloc(0);
	}
}

function appendLogChunk(chunk) {
	if (logFd === null) return;
	try {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		if (bytes.length === 0) return;
		const size = fstatSync(logFd).size;
		if (size + bytes.length <= MAX_LOG_BYTES) {
			writeSync(logFd, bytes);
			return;
		}
		const keep = Math.max(1, MAX_LOG_BYTES - LOG_TRUNCATION_MARKER.length);
		const existing = readTailBytes(logPath, keep);
		const combined = Buffer.concat([existing, bytes]);
		const tail = combined.subarray(Math.max(0, combined.length - keep));
		ftruncateSync(logFd, 0);
		writeSync(logFd, LOG_TRUNCATION_MARKER);
		writeSync(logFd, tail);
	} catch {
		// Best-effort bounded log writer.
	}
}

function atomicWriteResult(filePath, record) {
	const dir = path.dirname(filePath);
	verifyJobsDir(dir);
	const existing = lstatSync(filePath, { throwIfNoEntry: false });
	if (existing !== undefined) {
		if (existing.isSymbolicLink()) throw new Error("refusing symlink detached result path");
		if (!existing.isFile()) throw new Error("detached result path is not a regular file");
	}
	const temp = path.join(
		dir,
		`.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
	);
	let fd;
	try {
		fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		fchmodSync(fd, 0o600);
		writeFileSync(fd, JSON.stringify(record), "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, filePath);
		try {
			const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			try {
				fsyncSync(dirFd);
			} finally {
				closeSync(dirFd);
			}
		} catch {
			// Directory fsync is best-effort.
		}
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
		try {
			unlinkSync(temp);
		} catch {
			// already published or missing
		}
	}
}

function writeFinalResult(partial) {
	if (resultWritten || !pathsValidated || !resultPath || !logPath || !taskId) return;
	resultWritten = true;
	const record = {
		version: 1,
		taskId,
		status: partial.status,
		exitCode: partial.exitCode ?? null,
		signal: partial.signal ?? null,
		...(partial.stopReason === undefined ? {} : { stopReason: partial.stopReason }),
		pid: childPid,
		...(processStartTime === undefined ? {} : { processStartTime }),
		startedAt,
		endedAt: partial.endedAt ?? Date.now(),
		logPath,
	};
	try {
		atomicWriteResult(resultPath, record);
	} catch {
		// If the result cannot be written, the caller treats the task as unknown.
	}
}

function failStartup(reason) {
	writeFinalResult({
		status: "failed",
		exitCode: null,
		signal: null,
		stopReason: reason,
		endedAt: Date.now(),
	});
	exitAfterFlush({ type: "failed", reason }, 1);
}

function validateSpec(spec, specPath) {
	if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("spec must be an object");
	if (spec.version !== 1) throw new Error("unsupported spec version");
	if (typeof spec.taskId !== "string" || !TASK_ID_PATTERN.test(spec.taskId)) {
		throw new Error("invalid task id");
	}
	const specDir = path.dirname(specPath);
	if (path.basename(specPath) !== `${spec.taskId}.spec.json`) {
		throw new Error("spec filename does not match task id");
	}
	if (
		!Array.isArray(spec.argv) ||
		spec.argv.length === 0 ||
		spec.argv.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.includes("\0"))
	) {
		throw new Error("invalid argv");
	}
	if (!path.isAbsolute(spec.argv[0]) || path.resolve(spec.argv[0]) !== spec.argv[0]) {
		throw new Error("argv[0] must be an absolute normalized path");
	}
	for (const [label, expectedBasename] of [
		["logPath", `${spec.taskId}.log`],
		["resultPath", `${spec.taskId}.result.json`],
	]) {
		const value = spec[label];
		if (
			typeof value !== "string" ||
			value.length === 0 ||
			value.includes("\0") ||
			!path.isAbsolute(value) ||
			path.resolve(value) !== value ||
			path.dirname(value) !== specDir ||
			path.basename(value) !== expectedBasename
		) {
			throw new Error(`invalid ${label}`);
		}
	}
	verifyJobsDir(specDir);
	if (typeof spec.startedAt !== "number" || !Number.isFinite(spec.startedAt)) {
		throw new Error("invalid startedAt");
	}
	if (spec.inheritRootFd !== undefined && typeof spec.inheritRootFd !== "boolean") {
		throw new Error("invalid inheritRootFd flag");
	}
	return {
		taskId: spec.taskId,
		logPath: spec.logPath,
		resultPath: spec.resultPath,
		startedAt: spec.startedAt,
		argv: spec.argv,
		inheritRootFd: spec.inheritRootFd === true,
scienceCount:spec.scienceCount??0,
	};
}

function forwardSignal(signal) {
	if (!child || typeof child.pid !== "number") return;
	try {
		process.kill(-child.pid, signal);
		return;
	} catch {
		// fall through to direct child signal
	}
	try {
		process.kill(child.pid, signal);
	} catch {
		// child already gone
	}
}

function main() {
	const specPath = process.argv[2];
	if (
		typeof specPath !== "string" ||
		specPath.length === 0 ||
		specPath.includes("\0") ||
		!path.isAbsolute(specPath) ||
		path.resolve(specPath) !== specPath
	) {
		failStartup("supervisor requires an absolute normalized spec path");
		return;
	}

	let raw;
	try {
		const info = lstatSync(specPath);
		if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > MAX_SPEC_BYTES) {
			throw new Error("spec is not a private regular file");
		}
		const fd = openSync(specPath, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			raw = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}
		if (Buffer.byteLength(raw, "utf8") > MAX_SPEC_BYTES) throw new Error("spec exceeds size limit");
	} catch (error) {
		failStartup(`cannot read detached spec: ${errorMessage(error)}`);
		return;
	}
	// Remove the spec as soon as it has been read so the command cannot linger on disk.
	try {
		unlinkSync(specPath);
	} catch {
		// probe/cleanup will still remove it if possible
	}

	let spec;
	try {
		spec = validateSpec(JSON.parse(raw), specPath);
	} catch (error) {
		failStartup(`invalid detached spec: ${errorMessage(error)}`);
		return;
	}
	taskId = spec.taskId;
	logPath = spec.logPath;
	resultPath = spec.resultPath;
	startedAt = spec.startedAt;
	inheritRootFd = spec.inheritRootFd;
	pathsValidated = true;

	if (inheritRootFd) {
		try {
			if(!Number.isInteger(spec.scienceCount)||spec.scienceCount<0||spec.scienceCount>64)throw Error("invalid science fd count");
			scienceFds=Array.from({length:spec.scienceCount},(_,i)=>INHERITED_ROOT_FD+1+i);
			if(scienceFds.some(fd=>!fstatSync(fd).isDirectory()))throw Error("invalid dependency descriptor");
			const info = fstatSync(INHERITED_ROOT_FD);
			if (!info.isDirectory()) throw new Error("inherited root fd is not a directory");
		} catch (error) {
			failStartup(`invalid inherited workflow root fd: ${errorMessage(error)}`);
			return;
		}
	}

	try {
		logFd = openLog(logPath, path.dirname(specPath));
	} catch (error) {
		failStartup(`cannot open detached log: ${errorMessage(error)}`);
		return;
	}

	const stdio = inheritRootFd ? ["ignore", "pipe", "pipe", INHERITED_ROOT_FD,...scienceFds] : ["ignore", "pipe", "pipe"];
	try {
		child = spawn(spec.argv[0], spec.argv.slice(1), {
			shell: false,
			cwd: "/",
			env: MINIMAL_ENV,
			detached: true,
			stdio,
			windowsHide: true,
		});
	} catch (error) {
		closeLog();
		closeInheritedRootFd();
		failStartup(`cannot spawn bwrap: ${errorMessage(error)}`);
		return;
	}
	closeInheritedRootFd();
	child.stdout?.on("data", (chunk) => appendLogChunk(chunk));
	child.stderr?.on("data", (chunk) => appendLogChunk(chunk));

	let started = false;
	child.once("spawn", () => {
		started = true;
		childPid = typeof child.pid === "number" ? child.pid : null;
		processStartTime = typeof childPid === "number" ? readProcessStartTime(childPid) : undefined;
		if (typeof childPid !== "number") {
			failStartup("bwrap spawn returned no pid");
			return;
		}
		sendHandshake({
			type: "started",
			pid: childPid,
			...(processStartTime === undefined ? {} : { processStartTime }),
			startedAt,
		});
	});
	child.once("error", (error) => {
		if (started) return;
		closeLog();
		writeFinalResult({
			status: "failed",
			exitCode: null,
			signal: null,
			stopReason: "spawn-error",
			endedAt: Date.now(),
		});
		exitAfterFlush({ type: "failed", reason: `cannot spawn bwrap: ${errorMessage(error)}` }, 1);
	});
	child.once("close", (code, signal) => {
		closeLog();
		const endedAt = Date.now();
		if (!started) {
			writeFinalResult({
				status: "failed",
				exitCode: null,
				signal: null,
				stopReason: "spawn-error",
				endedAt,
			});
			exitAfterFlush({ type: "failed", reason: "bwrap exited before spawn confirmation" }, 1);
			return;
		}
		let status;
		let stopReason;
		if (signal !== null) {
			status = "killed";
		} else if (code === 0) {
			status = "exited";
		} else {
			status = "failed";
			stopReason = "exit-nonzero";
		}
		writeFinalResult({
			status,
			exitCode: code ?? null,
			signal: signal ?? null,
			...(stopReason === undefined ? {} : { stopReason }),
			endedAt,
		});
		exitAfterFlush(null, 0);
	});

	process.on("SIGTERM", () => forwardSignal("SIGTERM"));
	process.on("SIGINT", () => forwardSignal("SIGINT"));
}

main();
