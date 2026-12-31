/**
 * Background job manager for PhysGo.
 *
 * This module never spawns processes itself: callers must provide a runner
 * that delegates command execution to the registered bash execution port so
 * the permission/sandbox/approval gate remains authoritative.
 *
 * With `agentDir` configured, job records and bounded output logs are persisted
 * under `<agentDir>/physgo/background/jobs/` so state survives process/terminal
 * restarts and detached jobs can be reconciled/queried across sessions.
 */

import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface BackgroundOwnerInfo {
	ownerSessionId?: string;
	branchLeafId?: string | null;
	cwd?: string;
	/** Accepted aliases matching the shorter `{sessionId, leafId}` option spelling. */
	sessionId?: string;
	leafId?: string | null;
}

export interface BackgroundStartMeta extends BackgroundOwnerInfo {
	/** Elapsed sandbox time for a live, already running attached child. */
	handoffElapsedMs?: number;
	detached?: boolean;
	pid?: number;
	processStartTime?: string;
	logPath?: string;
	resultPath?: string;
}

export interface BackgroundDetachedDescriptor {
	pid: number;
	/** Alias accepted for `processStartTime`. */
	startTime?: string;
	processStartTime?: string;
	logPath?: string;
	resultPath?: string;
	status?: BackgroundJobStatus;
	stopReason?: string;
	exitCode?: number | null;
	output?: string;
}

export interface BackgroundRunOutcome {
	scientificFailure?: boolean;
	text: string;
	isError?: boolean;
	exitCode?: number | null;
	stopReason?: string;
	/** Optional full output log retained by the underlying shell tool. */
	fullOutputPath?: string;
	/** Returned by a runner that launched a process which must outlive this call. */
	detached?: BackgroundDetachedDescriptor;
}

export interface BackgroundRunnerOptions {
	signal: AbortSignal;
	onUpdate: (text: string) => void;
	/** Attached runner may report its sandbox child pid once spawned. */
	onPid?: (pid: number) => void;
}

export type BackgroundRunner = (command: string, options: BackgroundRunnerOptions) => Promise<BackgroundRunOutcome>;

export type BackgroundNotificationSink = (
	content: string,
	details: Record<string, unknown>,
	signal?: AbortSignal,
) => unknown;

export interface RemoteJobObservation {
	status: "running" | "unknown" | "exited" | "failed" | "killed";
	exitCode?: number;
	output?: string;
}
const remoteJobPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/;
export interface BackgroundManagerOptions {
	/** Read-only reconciliation for an already submitted job. No submission capability. */
	queryRemote?: (remoteJobId: string) => Promise<RemoteJobObservation>;
	sendMessage: BackgroundNotificationSink;
	/** Called when running-job state changes (start/finish/kill/shutdown/output). */
	onChange?: () => void;
	reminderMs?: number;
	maxReminders?: number;
	now?: () => number;
	maxOutputChars?: number;
	/** Enables on-disk persistence under `<agentDir>/physgo/background/jobs/`. */
	agentDir?: string;
	/** Default owner metadata applied to jobs started without explicit metadata. */
	owner?: BackgroundOwnerInfo | (() => BackgroundOwnerInfo | undefined);
	/** Injectable liveness check (tests never rely on a real process table). */
	isPidAlive?: (pid: number) => boolean;
	/** Optional injectable process start-time probe used to detect pid reuse. */
	readProcessStartTime?: (pid: number) => string | undefined;
	/** Injectable signal sender for detached stop requests. */
	signalProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
	/** Queue ownerless-sink completion notifications until the owning session binds again. */
	queueUndelivered?: boolean;
	/** Read-only manager: load existing records for display but never write sidecars or signal processes. */
	readOnly?: boolean | (() => boolean);
	/** Bound for `outputTail` written into persisted records (default 8 KiB). */
	maxOutputTailChars?: number;
	/** Bound for on-disk job logs; older output is replaced by a truncation marker (default 4 MiB). */
	maxLogBytes?: number;
	/** Poll interval for detached result files (default 100 ms). */
	detachedPollMs?: number;
}

export type BackgroundJobStatus = "running" | "stopping" | "exited" | "failed" | "killed" | "unknown";

export type BackgroundStopReason =
	| "completed"
	| "exit-nonzero"
	| "timeout"
	| "aborted"
	| "user-stop"
	| "error"
	| "unknown"
	| (string & {});

export interface BackgroundJob {
	scientificFailure?: boolean;
	/** Process-local ownership. A one-shot CLI must drain jobs adopted from direct Bash before disposal. */
	handedOff?: true;
	remoteJobId?: string;
	id: string;
	name?: string;
	command: string;
	status: BackgroundJobStatus;
	exitCode?: number | null;
	stopReason?: BackgroundStopReason;
	ownerSessionId?: string;
	branchLeafId?: string | null;
	cwd?: string;
	pid?: number;
	processStartTime?: string;
	logPath?: string;
	resultPath?: string;
	detached?: boolean;
	reconciledAt?: number;
	startedAt: number;
	endedAt?: number;
	output: string;
	/** Optional full output log retained by the underlying shell tool. */
	fullOutputPath?: string;
	/** Bounded tail of `output` also persisted in the JSON record. */
	outputTail?: string;
	lastOutputAt: number;
	reminders: number;
}

export interface BackgroundDetachedRecord extends BackgroundStartMeta {
	id?: string;
	name?: string;
	command: string;
	pid: number;
	status?: BackgroundJobStatus;
	startedAt?: number;
	endedAt?: number;
	exitCode?: number | null;
	stopReason?: BackgroundStopReason;
	output?: string;
	outputTail?: string;
	lastOutputAt?: number;
	reminders?: number;
	detached?: boolean;
	reconciledAt?: number;
}

/** Keep process termination distinct from an advisory diagnostic in the log. */
export function jobOutcome(job: BackgroundJob): string {
	if (job.status === "running" || job.status === "stopping") return job.status;
	if (job.stopReason === "timeout" || job.stopReason === "aborted") return job.stopReason;
	if (job.status === "killed") return "cancelled";
	if (job.status === "unknown") return "unknown";
	if (typeof job.exitCode === "number" && job.exitCode !== 0) return "command-nonzero";
	if (job.stopReason === "denied") return "denied";
	if (job.status === "failed") return "tool-error";
	if (job.scientificFailure) return "scientific-warning";
	return job.exitCode === 0 ? "exited" : "unknown";
}

const DEFAULT_REMINDER_MS = 10 * 60_000;
const DEFAULT_MAX_REMINDERS = 3;
const DEFAULT_MAX_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_MAX_OUTPUT_TAIL_CHARS = 8 * 1024;
const DEFAULT_MAX_LOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_DETACHED_POLL_MS = 100;
const LOG_TRUNCATION_MARKER = Buffer.from("\n[log truncated: kept most recent output]\n", "utf8");
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const JOB_ID_PATTERN = /^job[1-9]\d{0,14}$/;
const JOB_FILE_PATTERN = /^(job[1-9]\d{0,14})\.json$/;
const VALID_STATUSES: ReadonlySet<BackgroundJobStatus> = new Set([
	"running",
	"stopping",
	"exited",
	"failed",
	"killed",
	"unknown",
]);

function clampOutput(text: string, max: number): string {
	if (text.length <= max) return text;
	return text.slice(text.length - max);
}

function tailLines(text: string, lines = 30): string {
	const trimmed = text.trimEnd();
	if (!trimmed) return "(no output)";
	return trimmed.split("\n").slice(-lines).join("\n");
}

function boundedTail(text: string, max = 1_400): string {
	const tail = tailLines(text);
	if (tail.length <= max) return tail;
	return `…${tail.slice(-max)}`;
}

function elapsedSeconds(startedAt: number, endedAt: number | undefined, now: number): number {
	return Math.max(0, Math.round(((endedAt ?? now) - startedAt) / 1000));
}

function formatDuration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	if (m < 60) return `${m}m${s}s`;
	const h = Math.floor(m / 60);
	return `${h}h${m % 60}m`;
}

function isTimeoutText(text: string): boolean {
	return /timeout:\d+|\[nestedTool:TIMEOUT\]|timed out/i.test(text);
}

function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		// EPERM means the process exists but belongs to another user.
		return code === "EPERM";
	}
}

function defaultSignalProcess(pid: number, signal: NodeJS.Signals | number = "SIGTERM"): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

function defaultReadProcessStartTime(pid: number): string | undefined {
	try {
		if (process.platform !== "linux") return undefined;
		const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = raw.lastIndexOf(")");
		if (close < 0) return undefined;
		const fields = raw
			.slice(close + 2)
			.trim()
			.split(/\s+/);
		const starttime = fields[19];
		return typeof starttime === "string" && /^\d+$/.test(starttime) ? starttime : undefined;
	} catch {
		return undefined;
	}
}

function firstDefined<T>(primary: T | undefined, fallback: T | undefined): T | undefined {
	return primary !== undefined ? primary : fallback;
}

function normalizeStopReason(value: unknown): BackgroundStopReason | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function isBackgroundJobStatus(value: unknown): value is BackgroundJobStatus {
	return typeof value === "string" && VALID_STATUSES.has(value as BackgroundJobStatus);
}

export function jobLabel(job: BackgroundJob): string {
	return job.name ? `${job.id} (${job.name})` : job.id;
}

interface BackgroundResultFile {
	exitCode?: number | null;
	status?: BackgroundJobStatus;
	stopped?: boolean;
	stopReason?: string;
	endedAt?: number;
}

interface LogTail {
	tail: string;
	truncated: boolean;
}

function readBoundedFileTail(path: string, maxChars: number): LogTail | undefined {
	try {
		const st = lstatSync(path);
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return undefined;
		if (st.size <= 0) return { tail: "", truncated: false };
		const length = Math.min(st.size, Math.max(1, maxChars));
		const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
		try {
			const pinned = fstatSync(fd);
			if (!pinned.isFile() || pinned.dev !== st.dev || pinned.ino !== st.ino || pinned.nlink !== 1) return;
			const buffer = Buffer.alloc(length);
			readSync(fd, buffer, 0, length, st.size - length);
			return { tail: buffer.toString("utf8"), truncated: st.size > length };
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function readTailBytes(path: string, length: number): Buffer {
	try {
		const st = lstatSync(path);
		if (st.isSymbolicLink() || !st.isFile() || length <= 0) return Buffer.alloc(0);
		const count = Math.min(st.size, length);
		if (count <= 0) return Buffer.alloc(0);
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(count);
			readSync(fd, buffer, 0, count, st.size - count);
			return buffer;
		} finally {
			closeSync(fd);
		}
	} catch {
		return Buffer.alloc(0);
	}
}

function readResultFile(path: string): BackgroundResultFile | undefined {
	try {
		const st = lstatSync(path);
		if (st.isSymbolicLink() || !st.isFile()) return undefined;
		if (st.size > MAX_RESULT_BYTES) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const record = parsed as Record<string, unknown>;
		const result: BackgroundResultFile = {};
		if (record.exitCode === null || (typeof record.exitCode === "number" && Number.isSafeInteger(record.exitCode))) {
			result.exitCode = record.exitCode as number | null;
		}
		if (isBackgroundJobStatus(record.status)) result.status = record.status;
		if (typeof record.stopped === "boolean") result.stopped = record.stopped;
		const stopReason = normalizeStopReason(record.stopReason);
		if (stopReason !== undefined) result.stopReason = stopReason;
		if (typeof record.endedAt === "number" && Number.isFinite(record.endedAt)) result.endedAt = record.endedAt;
		return result;
	} catch {
		return undefined;
	}
}

function validateDetachedPath(value: string, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
		throw new Error(`invalid detached ${label} path`);
	}
	if (!isAbsolute(value)) throw new Error(`detached ${label} path must be absolute`);
	if (resolve(value) !== value) throw new Error(`detached ${label} path must be normalized`);
	try {
		const st = lstatSync(value);
		if (st.isSymbolicLink()) throw new Error(`refusing symlink detached ${label} path`);
		if (!st.isFile()) throw new Error(`detached ${label} path is not a regular file`);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== "ENOENT") throw error;
	}
	return value;
}

export class BackgroundManager {
	private readonly sendMessage: BackgroundNotificationSink;
	private readonly onChange?: () => void;
	private readonly observers = new Set<() => void>();
	private readonly reminderMs: number;
	private readonly maxReminders: number;
	private readonly now: () => number;
	private readonly maxOutputChars: number;
	private readonly maxOutputTailChars: number;
	private readonly maxLogBytes: number;
	private readonly detachedPollMs: number;
	private readonly agentDir?: string;
	private readonly jobsDir?: string;
	private readonly ownerOption?: BackgroundOwnerInfo | (() => BackgroundOwnerInfo | undefined);
	private readonly isPidAliveFn: (pid: number) => boolean;
	private readonly readProcessStartTimeFn?: (pid: number) => string | undefined;
	private readonly signalProcessFn: (pid: number, signal?: NodeJS.Signals | number) => boolean;
	private readonly queueUndelivered: boolean;
	private readonly readOnlyOption?: boolean | (() => boolean);
	private readonly queuedNotifications = new Map<
		string,
		Array<{ content: string; details: Record<string, unknown> }>
	>();
	private readonly jobs = new Map<string, BackgroundJob>();
	private readonly controllers = new Map<string, AbortController>();
	private readonly reminderSignals = new Map<string, AbortController>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly logFds = new Map<string, number>();
	private readonly streamRaw = new Map<string, string>();
	private readonly streamOverflow = new Set<string>();
	private readonly sinks = new Map<string, BackgroundNotificationSink>();
	private readonly finishedNotified = new Set<string>();
	private detachedPollTimer: ReturnType<typeof setInterval> | undefined;
	private quietReconcile = false;
	private nextId = 1;
	private tempCounter = 0;
	private active = true;

	private readonly remoteQueries = new Map<string, Promise<void>>();
	private readonly queryRemote?: BackgroundManagerOptions["queryRemote"];
	constructor(options: BackgroundManagerOptions) {
		this.queryRemote = options.queryRemote;
		this.sendMessage = options.sendMessage;
		this.onChange = options.onChange;
		this.reminderMs = options.reminderMs ?? DEFAULT_REMINDER_MS;
		if (!Number.isSafeInteger(this.reminderMs) || this.reminderMs < 1 || this.reminderMs > 2147483647)
			throw new Error("invalid background reminderMs");
		this.maxReminders = options.maxReminders ?? DEFAULT_MAX_REMINDERS;
		this.now = options.now ?? (() => Date.now());
		this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
		this.maxOutputTailChars = options.maxOutputTailChars ?? DEFAULT_MAX_OUTPUT_TAIL_CHARS;
		this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
		this.detachedPollMs = options.detachedPollMs ?? DEFAULT_DETACHED_POLL_MS;
		if (!Number.isSafeInteger(this.maxOutputChars) || this.maxOutputChars < 1) {
			throw new Error("invalid background maxOutputChars");
		}
		if (!Number.isSafeInteger(this.maxOutputTailChars) || this.maxOutputTailChars < 1) {
			throw new Error("invalid background maxOutputTailChars");
		}
		if (!Number.isSafeInteger(this.maxLogBytes) || this.maxLogBytes < 64) {
			throw new Error("invalid background maxLogBytes");
		}
		if (!Number.isSafeInteger(this.detachedPollMs) || this.detachedPollMs < 10 || this.detachedPollMs > 60000) {
			throw new Error("invalid background detachedPollMs");
		}
		this.agentDir = options.agentDir;
		this.ownerOption = options.owner;
		this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
		this.readProcessStartTimeFn = options.readProcessStartTime ?? defaultReadProcessStartTime;
		this.signalProcessFn = options.signalProcess ?? defaultSignalProcess;
		this.queueUndelivered = options.queueUndelivered === true;
		this.readOnlyOption = options.readOnly;
		if (this.agentDir !== undefined) {
			this.jobsDir = join(this.agentDir, "physgo", "background", "jobs");
			this.validateJobsDirPath();
			this.loadRecords();
			this.quietReconcile = true;
			this.reconcile();
			this.quietReconcile = false;
			for (const job of this.jobs.values()) {
				if (job.status !== "running" && job.status !== "stopping" && !(job.remoteJobId && job.status === "unknown"))
					this.finishedNotified.add(job.id);
			}
			this.ensureDetachedPolling();
		}
	}

	private claimJobId(): string {
		if (this.jobsDir === undefined) return `job${this.nextId++}`;
		this.prepareJobsDir();
		for (;;) {
			const id = `job${this.nextId++}`;
			const recordPath = join(this.jobsDir, `${id}.json`);
			const logPath = join(this.jobsDir, `${id}.log`);
			let occupied = false;
			for (const candidate of [recordPath, logPath]) {
				try {
					lstatSync(candidate);
					occupied = true;
					break;
				} catch (error) {
					const code = (error as NodeJS.ErrnoException | undefined)?.code;
					if (code !== "ENOENT") occupied = true;
				}
			}
			if (occupied) continue;
			try {
				writeFileSync(recordPath, "{}", { mode: 0o600, flag: "wx" });
				chmodSync(recordPath, 0o600);
				return id;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code === "EEXIST") continue;
				throw error;
			}
		}
	}

	/** Register a receipt from a trusted submitter. Status and restart cannot submit. */
	public trackRemote(remoteJobId: string, command: string, meta: BackgroundOwnerInfo): BackgroundJob {
		const owner = this.resolveOwnerInfo(meta);
		if (
			!this.active ||
			this.isReadOnly() ||
			!owner.ownerSessionId ||
			!remoteJobPattern.test(remoteJobId) ||
			!command.trim()
		)
			throw Error("Invalid remote job receipt or read-only manager");
		for (const job of this.jobs.values()) {
			if (job.remoteJobId !== remoteJobId) continue;
			if (
				job.ownerSessionId !== owner.ownerSessionId ||
				job.cwd !== owner.cwd ||
				job.branchLeafId !== owner.branchLeafId ||
				job.command !== command
			)
				throw Error("Conflicting remote job receipt");
			return job;
		}
		const now = this.now();
		const job: BackgroundJob = {
			...owner,
			id: this.claimJobId(),
			remoteJobId,
			command,
			status: "running",
			startedAt: now,
			lastOutputAt: now,
			output: "",
			reminders: 0,
		};
		this.jobs.set(job.id, job);
		this.persist(job);
		this.changed();
		return job;
	}
	public async refreshRemote(id: string, ownerSessionId: string): Promise<void> {
		const job = this.jobs.get(id);
		if (
			!this.active ||
			this.isReadOnly() ||
			!job?.remoteJobId ||
			job.ownerSessionId !== ownerSessionId ||
			!["running", "unknown"].includes(job.status)
		)
			return;
		const pending = this.remoteQueries.get(id);
		if (pending) return pending;
		const remoteId = job.remoteJobId;
		const check = Promise.resolve().then(async () => {
			let result: RemoteJobObservation | undefined;
			try {
				result = await this.queryRemote?.(remoteId);
			} catch {
				/* A disconnect is not a terminal result. */
			}
			if (!this.active || this.isReadOnly() || this.jobs.get(id) !== job) return;
			job.reconciledAt = this.now();
			job.status =
				result && ["running", "unknown", "exited", "failed", "killed"].includes(result.status)
					? result.status
					: "unknown";
			if (typeof result?.output === "string") {
				job.output = clampOutput(result.output, this.maxOutputChars);
				job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
				job.lastOutputAt = job.reconciledAt;
			}
			if (job.status === "exited" && result?.exitCode) job.status = "failed";
			const terminal = job.status !== "running" && job.status !== "unknown";
			job.stopReason = job.status === "running" ? undefined : job.status === "exited" ? "completed" : job.status;
			if (terminal) {
				job.endedAt = job.reconciledAt;
				job.exitCode = Number.isInteger(result?.exitCode) ? result?.exitCode : null;
			}
			this.persist(job);
			if (terminal) this.finishNotification(job);
		});
		this.remoteQueries.set(id, check);
		try {
			await check;
		} finally {
			this.remoteQueries.delete(id);
			this.changed();
		}
	}
	public start(
		command: string,
		name: string | undefined,
		runner: BackgroundRunner,
		meta?: BackgroundStartMeta,
	): BackgroundJob {
		if (!this.active) throw new Error("background manager is closed");
		if (this.isReadOnly()) throw new Error("background manager is read-only");
		const id = this.claimJobId();
		const controller = new AbortController();
		const now = this.now();
		const startedAt = now - (meta?.handoffElapsedMs ?? 0);
		const owner = this.resolveOwnerInfo(meta);
		const job: BackgroundJob = {
			id,
			...(name ? { name } : {}),
			command,
			status: "running",
			startedAt,
			output: "",
			lastOutputAt: now,
			...(meta?.handoffElapsedMs !== undefined ? { handedOff: true as const } : {}),
			reminders: 0,
			...(owner.ownerSessionId !== undefined ? { ownerSessionId: owner.ownerSessionId } : {}),
			...(owner.branchLeafId !== undefined ? { branchLeafId: owner.branchLeafId } : {}),
			...(owner.cwd !== undefined ? { cwd: owner.cwd } : {}),
			...(meta?.detached === true ? { detached: true } : {}),
			...(meta?.pid !== undefined ? { pid: meta.pid } : {}),
			...(meta?.processStartTime !== undefined ? { processStartTime: meta.processStartTime } : {}),
			...(meta?.resultPath !== undefined ? { resultPath: meta.resultPath } : {}),
		};
		if (this.jobsDir !== undefined) {
			this.prepareJobsDir();
			job.logPath = meta?.logPath ?? join(this.jobsDir, `${id}.log`);
			if (job.logPath === join(this.jobsDir, `${id}.log`)) this.ensureLogFile(job.logPath);
			this.openLog(job);
		} else if (meta?.logPath !== undefined) {
			job.logPath = meta.logPath;
		}
		this.jobs.set(id, job);
		this.controllers.set(id, controller);
		this.streamRaw.set(id, "");
		this.streamOverflow.delete(id);
		this.persist(job);
		this.changed();
		this.armReminder(job);
		if (job.detached === true) this.ensureDetachedPolling();

		let runPromise: Promise<BackgroundRunOutcome>;
		try {
			runPromise = Promise.resolve(
				runner(command, {
					signal: controller.signal,
					onPid: (pid: number) => {
						if (job.status !== "running" && job.status !== "stopping") return;
						if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
						if (job.pid === pid) return;
						job.pid = pid;
						this.persist(job);
						this.changed();
					},
					onUpdate: (text: string) => {
						if (job.status !== "running") return;
						if (typeof text !== "string" || text.length === 0) return;
						job.output = clampOutput(job.output + text, this.maxOutputChars);
						job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
						const previous = this.streamRaw.get(id) ?? "";
						if (previous.length + text.length > this.maxOutputChars) this.streamOverflow.add(id);
						const raw = clampOutput(previous + text, this.maxOutputChars);
						this.streamRaw.set(id, raw);
						job.lastOutputAt = this.now();
						this.appendLog(job, text);
						this.clearReminder(id);
						this.armReminder(job);
						this.persist(job);
						this.changed();
					},
				}),
			);
		} catch (error) {
			runPromise = Promise.reject(error);
		}
		void runPromise.then(
			(outcome) => {
				const detachedDescriptor =
					!outcome.isError &&
					outcome.detached !== undefined &&
					Number.isSafeInteger(outcome.detached.pid) &&
					outcome.detached.pid > 0
						? outcome.detached
						: undefined;
				if (job.status === "running" && !controller.signal.aborted && detachedDescriptor !== undefined) {
					try {
						this.adoptDetachedOutcome(job, outcome, detachedDescriptor);
					} finally {
						this.closeLog(id);
						this.controllers.delete(id);
						this.streamRaw.delete(id);
						this.streamOverflow.delete(id);
						this.changed();
					}
					return;
				}
				try {
					if (job.status === "stopping" && controller.signal.aborted) {
						job.status = "killed";
						job.endedAt = this.now();
						this.closeLog(id);
						this.persist(job);
						this.finishNotification(job);
						return;
					}
					if (job.status !== "running" || controller.signal.aborted) return;
					const status: BackgroundJobStatus = outcome.isError ? "failed" : "exited";
					const stopReason = this.deriveStopReason(outcome, status);
					const exitCode = outcome.exitCode === undefined ? null : outcome.exitCode;
					const now = this.now();
					const raw = this.streamRaw.get(id) ?? "";
					if (typeof outcome.text === "string" && outcome.text.length > 0) {
						job.output = clampOutput(outcome.text, this.maxOutputChars);
						job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
						job.lastOutputAt = now;
						let append: string | undefined;
						if (raw.length === 0) append = outcome.text;
						else if (this.streamOverflow.has(id) || (job.handedOff && outcome.fullOutputPath))
							append = this.outcomeMetadataSuffix(outcome.text);
						else if (outcome.text === raw) append = undefined;
						else if (raw.endsWith(outcome.text)) append = undefined;
						else if (outcome.text.startsWith(raw)) append = outcome.text.slice(raw.length);
						else append = outcome.text;
						if (append !== undefined && append.length > 0) this.appendLog(job, append);
					}
					job.exitCode = exitCode;
					if (outcome.scientificFailure) job.scientificFailure = true;
					if (typeof outcome.fullOutputPath === "string" && outcome.fullOutputPath.length > 0)
						job.fullOutputPath = outcome.fullOutputPath;
					job.status = status;
					job.stopReason = stopReason;
					job.endedAt = now;
					this.closeLog(id);
					this.persist(job);
					this.finishNotification(job);
				} finally {
					this.clearReminder(id);
					this.controllers.delete(id);
					this.streamRaw.delete(id);
					this.streamOverflow.delete(id);
					this.changed();
				}
			},
			(error) => {
				try {
					if (job.status === "stopping" && controller.signal.aborted) {
						job.status = "killed";
						job.endedAt = this.now();
						this.closeLog(id);
						this.persist(job);
						this.finishNotification(job);
						return;
					}
					if (job.status !== "running" || controller.signal.aborted) return;
					const message = error instanceof Error ? error.message : String(error);
					const now = this.now();
					job.status = "failed";
					job.stopReason = isTimeoutText(message)
						? "timeout"
						: /^aborted\b/i.test(message.trim())
							? "aborted"
							: "error";
					job.endedAt = now;
					const appended = `[background runner error] ${message}`;
					job.output = clampOutput(`${job.output}\n${appended}`.trim(), this.maxOutputChars);
					job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
					job.lastOutputAt = now;
					const previousRaw = this.streamRaw.get(id) ?? "";
					this.appendLog(job, `${previousRaw.length > 0 && !previousRaw.endsWith("\n") ? "\n" : ""}${appended}`);
					this.closeLog(id);
					this.persist(job);
					this.finishNotification(job);
				} finally {
					this.clearReminder(id);
					this.controllers.delete(id);
					this.streamRaw.delete(id);
					this.streamOverflow.delete(id);
					this.changed();
				}
			},
		);

		return job;
	}

	/** Register or adopt a detached job record (launched outside the runner promise). */
	public trackDetached(record: BackgroundDetachedRecord): BackgroundJob {
		if (!this.active) throw new Error("background manager is closed");
		if (this.isReadOnly()) throw new Error("background manager is read-only");
		const pid = record.pid;
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
			throw new Error("invalid detached background pid");
		}
		if (typeof record.command !== "string" || record.command.length === 0) {
			throw new Error("invalid detached background command");
		}
		const providedLogPath = record.logPath !== undefined ? validateDetachedPath(record.logPath, "log") : undefined;
		const providedResultPath =
			record.resultPath !== undefined ? validateDetachedPath(record.resultPath, "result") : undefined;
		let id: string;
		if (record.id !== undefined) {
			if (!JOB_ID_PATTERN.test(record.id)) throw new Error("invalid background job id");
			id = record.id;
			const number = Number(record.id.slice(3));
			if (number >= this.nextId) this.nextId = number + 1;
		} else {
			id = this.claimJobId();
		}
		const owner = this.resolveOwnerInfo(record);
		const startedAt =
			record.startedAt !== undefined && Number.isFinite(record.startedAt) ? record.startedAt : this.now();
		const status = record.status !== undefined && VALID_STATUSES.has(record.status) ? record.status : "running";
		const output = clampOutput(record.output ?? record.outputTail ?? "", this.maxOutputChars);
		let logPath: string | undefined = providedLogPath;
		let resultPath: string | undefined = providedResultPath;
		if (this.jobsDir !== undefined) {
			this.prepareJobsDir();
			const defaultLog = join(this.jobsDir, `${id}.log`);
			const defaultResult = join(this.jobsDir, `${id}.result.json`);
			if (logPath === undefined) logPath = defaultLog;
			if (resultPath === undefined) resultPath = defaultResult;
			if (logPath === defaultLog) this.ensureLogFile(logPath);
		}
		const job: BackgroundJob = {
			id,
			...(record.name ? { name: record.name } : {}),
			command: record.command,
			status,
			startedAt,
			lastOutputAt:
				record.lastOutputAt !== undefined && Number.isFinite(record.lastOutputAt) ? record.lastOutputAt : startedAt,
			output,
			outputTail: clampOutput(output, this.maxOutputTailChars),
			reminders: record.reminders ?? 0,
			detached: true,
			pid,
			...(owner.ownerSessionId !== undefined ? { ownerSessionId: owner.ownerSessionId } : {}),
			...(owner.branchLeafId !== undefined ? { branchLeafId: owner.branchLeafId } : {}),
			...(owner.cwd !== undefined ? { cwd: owner.cwd } : {}),
			...(record.processStartTime !== undefined ? { processStartTime: record.processStartTime } : {}),
			...(logPath !== undefined ? { logPath } : {}),
			...(resultPath !== undefined ? { resultPath } : {}),
			...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
			...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
			...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
			...(record.reconciledAt !== undefined ? { reconciledAt: record.reconciledAt } : {}),
		};
		this.jobs.set(id, job);
		this.persist(job);
		this.changed();
		if (job.status === "running") this.armReminder(job);
		if (job.detached === true && (job.status === "running" || job.status === "stopping"))
			this.ensureDetachedPolling();
		return job;
	}

	public adoptDetached(record: BackgroundDetachedRecord): BackgroundJob {
		return this.trackDetached(record);
	}

	/**
	 * Reconcile non-terminal persisted/non-handle jobs:
	 * - a parseable resultPath finalizes exited/failed/killed;
	 * - a dead pid (or missing pid / mismatched start time) becomes unknown;
	 * - a live matching pid stays running/stopping.
	 * Never auto-restarts a job. Called automatically once after loading.
	 */
	public reconcile(): BackgroundJob[] {
		if (this.jobsDir === undefined) return [];
		const reconciled: BackgroundJob[] = [];
		for (const job of this.jobs.values()) {
			if (job.status !== "running" && job.status !== "stopping") continue;
			if (job.remoteJobId) {
				job.status = "unknown";
				job.stopReason = "unknown";
				this.persist(job);
				reconciled.push(job);
				continue;
			}
			if (this.controllers.has(job.id)) continue;
			if (this.reconcileJob(job)) reconciled.push(job);
		}
		if (reconciled.length > 0) this.changed();
		return reconciled;
	}

	public list(): BackgroundJob[] {
		return [...this.jobs.values()];
	}

	public jobsForSession(sessionId: string): BackgroundJob[] {
		return [...this.jobs.values()].filter((job) => job.ownerSessionId === sessionId);
	}

	/**
	 * Bind (or replace) the notification sink for one owning session.
	 * Returns an idempotent disposer that only removes this exact binding.
	 */
	public bindSink(sessionId: string, sink: BackgroundNotificationSink): () => void {
		if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("invalid background session id");
		if (typeof sink !== "function") throw new Error("invalid background notification sink");
		this.sinks.set(sessionId, sink);
		return () => {
			if (this.sinks.get(sessionId) === sink) this.sinks.delete(sessionId);
		};
	}

	/** Deliver completion notifications that arrived while the owning session had no sink. */
	public flushQueuedNotifications(ownerSessionId?: string): number {
		const owners = ownerSessionId === undefined ? [...this.queuedNotifications.keys()] : [ownerSessionId];
		let delivered = 0;
		for (const owner of owners) {
			const queue = this.queuedNotifications.get(owner);
			if (!queue || queue.length === 0) continue;
			const sink = this.sinks.get(owner);
			if (!sink) continue;
			this.queuedNotifications.delete(owner);
			for (const item of queue) {
				try {
					sink(item.content, item.details);
					delivered += 1;
				} catch {
					// Notification delivery is best-effort.
				}
			}
		}
		return delivered;
	}

	public unbindSink(sessionId: string): void {
		this.sinks.delete(sessionId);
	}

	public otherRunningCount(sessionId: string | undefined): number {
		let count = 0;
		for (const job of this.jobs.values()) {
			if (
				(job.status === "running" || job.status === "stopping") &&
				job.ownerSessionId !== undefined &&
				job.ownerSessionId !== sessionId
			)
				count++;
		}
		return count;
	}

	/** Only wait on records already resolved for the current owner. Local progress is event driven. */
	public wait(jobs: BackgroundJob[], mode: "any" | "all", owner: string, signal?: AbortSignal, timeout?: number) {
		return new Promise<"ready" | "blocked" | "interrupted" | "timeout">((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let deadline: ReturnType<typeof setTimeout> | undefined;
			const finish = (reason: "ready" | "blocked" | "interrupted" | "timeout") => {
				if (done) return;
				done = true;
				unsubscribe();
				clearTimeout(deadline);
				clearTimeout(timer);
				signal?.removeEventListener("abort", interrupt);
				resolve(reason);
			};
			const interrupt = () => finish("interrupted");
			const check = () => {
				if (!this.active || signal?.aborted || jobs.some((j) => this.get(j.id) !== j || j.ownerSessionId !== owner))
					return interrupt();
				if (
					jobs.some(
						(j) =>
							["unknown", "failed", "killed"].includes(j.status) || (j.status === "exited" && j.exitCode !== 0),
					)
				)
					return finish("blocked");
				if (jobs.filter((j) => j.status === "exited").length >= (mode === "any" ? 1 : jobs.length)) finish("ready");
			};
			const unsubscribe = this.subscribe(check);
			signal?.addEventListener("abort", interrupt, { once: true });
			let delay = 1000;
			if (timeout !== undefined)
				deadline = setTimeout(
					() => {
						check();
						if (!done) finish("timeout");
					},
					Math.ceil(timeout * 1000),
				);
			const remote = jobs.filter((j) => j.remoteJobId);
			const reconcile = async () => {
				if (done) return;
				await Promise.all(remote.map((j) => this.refreshRemote(j.id, owner)));
				check();
				if (!done) {
					timer = setTimeout(reconcile, delay);
					delay = Math.min(30000, delay * 2);
				}
			};
			if (this.isReadOnly() && jobs.some((j) => ["running", "stopping"].includes(j.status))) finish("blocked");
			else if (signal?.aborted || !this.active || !remote.length) check();
			else void reconcile().catch(() => finish("blocked"));
		});
	}

	public subscribe(listener: () => void): () => void {
		if (this.active) this.observers.add(listener);
		return () => {
			this.observers.delete(listener);
		};
	}

	/** Jobs currently in the running state (for the above-editor indicator). */
	public runningJobs(): BackgroundJob[] {
		return [...this.jobs.values()].filter((job) => job.status === "running");
	}

	public get(id: string): BackgroundJob | undefined {
		return this.jobs.get(id);
	}

	public status(id?: string, ownerSessionId?: string): string {
		this.refreshDetachedJobs();
		const now = this.now();
		if (!id) {
			const all = [...this.jobs.values()].filter(
				(job) => ownerSessionId === undefined || job.ownerSessionId === ownerSessionId,
			);
			if (all.length === 0) return "No background jobs.";
			return all
				.map((job) => {
					const code = job.exitCode !== undefined && job.exitCode !== null ? ` exit ${job.exitCode}` : "";
					const elapsed = formatDuration(elapsedSeconds(job.startedAt, job.endedAt, now));
					const reason =
						job.stopReason ?? (job.status === "running" || job.status === "stopping" ? "none" : "unknown");
					const remote = job.remoteJobId ? ", remoteJobId: " + job.remoteJobId : "";
					const log = job.logPath ? ", log via action=log" : "";
					return `${job.id}${job.name ? ` (${job.name})` : ""} [${job.status}${code}, ${elapsed}, stopReason: ${reason}] ${job.command} (lastOutputAt ${new Date(job.lastOutputAt).toISOString()}${remote}${log})`;
				})
				.join("\n");
		}
		const job = this.jobs.get(id);
		if (!job || (ownerSessionId !== undefined && job.ownerSessionId !== ownerSessionId)) {
			const ids = [...this.jobs.keys()];
			const visible = ownerSessionId === undefined ? ids : [];
			if (ownerSessionId !== undefined) return `No background job ${id} in this session.`;
			return `No background job ${id}${visible.length ? `; known: ${visible.join(", ")}` : ""}.`;
		}
		const output = this.refreshFromLog(job);
		const code = job.exitCode !== undefined && job.exitCode !== null ? ` exit ${job.exitCode}` : "";
		const elapsed = formatDuration(elapsedSeconds(job.startedAt, job.endedAt, now));
		const reason = job.stopReason ?? (job.status === "running" || job.status === "stopping" ? "none" : "unknown");
		const meta = [
			...(job.remoteJobId ? ["remoteJobId: " + job.remoteJobId] : []),
			`stopReason: ${reason}`,
			`lastOutputAt: ${new Date(job.lastOutputAt).toISOString()}`,
			...(job.ownerSessionId !== undefined ? [`ownerSessionId: ${job.ownerSessionId}`] : []),
			...(job.branchLeafId !== undefined && job.branchLeafId !== null ? [`branchLeafId: ${job.branchLeafId}`] : []),
			...(job.cwd !== undefined ? [`cwd: ${job.cwd}`] : []),
			...(job.pid !== undefined ? [`pid: ${job.pid}`] : []),
			...(job.detached === true ? ["detached: true"] : []),
			...(job.logPath !== undefined
				? ["logPath: " + job.logPath + " (host metadata only; use background action=log id=" + job.id + ")"]
				: []),
			...(job.resultPath !== undefined ? [`resultPath: ${job.resultPath}`] : []),
			...(job.reconciledAt !== undefined ? [`reconciledAt: ${new Date(job.reconciledAt).toISOString()}`] : []),
		];
		const fullLog = job.fullOutputPath !== undefined ? `Full log: ${job.fullOutputPath}\n` : "";
		return `${jobLabel(job)} [${job.status}${code}, ${elapsed}] ${job.command}\n${fullLog}${meta.join("\n")}\n${boundedTail(output)}`;
	}

	public kill(id: string, ownerSessionId?: string): string {
		const job = this.jobs.get(id);
		if (job && ownerSessionId !== undefined && job.ownerSessionId !== ownerSessionId) {
			return `No background job ${id} in this session.`;
		}
		if (!job) {
			if (ownerSessionId !== undefined) return `No background job ${id} in this session.`;
			const ids = [...this.jobs.keys()];
			return `No background job ${id}${ids.length ? `; known: ${ids.join(", ")}` : ""}.`;
		}
		if (this.isReadOnly()) return "Background jobs are read-only in this session.";
		if (job.remoteJobId)
			return "Remote job " + job.remoteJobId + " requires a separate remote cancellation. No signal sent.";
		if (job.status === "stopping") {
			return `Stop already requested for ${jobLabel(job)}; status: stopping (exit not confirmed).`;
		}
		if (job.status !== "running") return `${job.id} is not running (status: ${job.status}).`;
		const controller = this.controllers.get(id);
		if (controller !== undefined) {
			if (job.pid !== undefined) {
				job.status = "stopping";
				job.stopReason = "user-stop";
				this.clearReminder(id);
				this.persist(job);
				controller.abort();
				this.changed();
				return "Stop requested for " + id + "; use wait to confirm exit.";
			}
			job.status = "killed";
			job.stopReason = "user-stop";
			job.endedAt = this.now();
			this.clearReminder(id);
			this.closeLog(id);
			this.streamRaw.delete(id);
			this.streamOverflow.delete(id);
			this.persist(job);
			controller.abort();
			this.controllers.delete(id);
			this.changed();
			return `Stopped ${jobLabel(job)}.`;
		}
		// Detached/handle-less record: never claim "killed" without confirmation.
		if (job.resultPath !== undefined && readResultFile(job.resultPath) !== undefined) {
			this.reconcileJob(job);
			this.changed();
			return `${jobLabel(job)} already finished (status: ${job.status}).`;
		}
		const now = this.now();
		if (job.detached === true) {
			let verified = false;
			if (typeof job.pid === "number" && Number.isSafeInteger(job.pid) && job.pid > 0) {
				let alive = false;
				try {
					alive = this.isPidAliveFn(job.pid) === true;
				} catch {
					alive = false;
				}
				if (alive && job.processStartTime !== undefined) {
					let current: string | undefined;
					try {
						current = this.readProcessStartTimeFn?.(job.pid);
					} catch {
						current = undefined;
					}
					verified = current !== undefined && current === job.processStartTime;
				}
			}
			if (!verified) {
				this.clearReminder(id);
				job.status = "unknown";
				job.stopReason = "unknown";
				job.reconciledAt = now;
				this.persist(job);
				this.changed();
				return `Cannot send stop to ${jobLabel(job)}: process identity could not be verified; status unknown (exit not confirmed).`;
			}
		}
		this.clearReminder(id);
		if (typeof job.pid === "number" && Number.isSafeInteger(job.pid) && job.pid > 0) {
			let signalled = false;
			try {
				signalled = this.signalProcessFn(job.pid, "SIGTERM") === true;
			} catch {
				signalled = false;
			}
			if (signalled) {
				job.status = "stopping";
				job.stopReason = "user-stop";
				job.reconciledAt = now;
				this.persist(job);
				this.changed();
				return `Stop requested for ${jobLabel(job)} (pid ${job.pid}); exit is not yet confirmed (status: stopping).`;
			}
			let alive = false;
			try {
				alive = this.isPidAliveFn(job.pid) === true;
			} catch {
				alive = false;
			}
			job.status = "unknown";
			job.stopReason = "user-stop";
			job.reconciledAt = now;
			if (!alive && job.endedAt === undefined) job.endedAt = now;
			this.persist(job);
			this.changed();
			return `Stop request for ${jobLabel(job)} (pid ${job.pid}) could not be confirmed; status unknown (exit not confirmed).`;
		}
		job.status = "unknown";
		job.stopReason = "user-stop";
		job.reconciledAt = now;
		this.persist(job);
		this.changed();
		return `Cannot send stop to ${jobLabel(job)}: no pid recorded; status unknown (exit not confirmed).`;
	}

	public shutdown(): void {
		this.active = false;
		this.clearDetachedPolling();
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		for (const signal of this.reminderSignals.values()) signal.abort();
		this.reminderSignals.clear();
		const now = this.now();
		for (const job of this.jobs.values()) {
			// Only process-bound attached jobs are stopped on shutdown; detached
			// records must outlive the launching terminal.
			if (job.status === "running" && this.controllers.has(job.id)) {
				job.status = job.pid === undefined ? "killed" : "stopping";
				job.stopReason = "aborted";
				if (job.status === "killed") job.endedAt = now;
				this.closeLog(job.id);
				this.persist(job);
			}
		}
		for (const controller of this.controllers.values()) controller.abort();
		this.controllers.clear();
		for (const id of [...this.logFds.keys()]) this.closeLog(id);
		this.changed();
		this.observers.clear();
	}

	private resolveOwnerInfo(meta?: BackgroundOwnerInfo): BackgroundOwnerInfo {
		const fallback = this.ownerInfo();
		const normalizedFallback: BackgroundOwnerInfo = {
			ownerSessionId: firstDefined(fallback.ownerSessionId, fallback.sessionId),
			branchLeafId: firstDefined(fallback.branchLeafId, fallback.leafId),
			cwd: fallback.cwd,
		};
		const result: BackgroundOwnerInfo = {};
		const ownerSessionId = firstDefined(
			firstDefined(meta?.ownerSessionId, meta?.sessionId),
			normalizedFallback.ownerSessionId,
		);
		const branchLeafId = firstDefined(
			firstDefined(meta?.branchLeafId, meta?.leafId),
			normalizedFallback.branchLeafId,
		);
		const cwd = firstDefined(meta?.cwd, normalizedFallback.cwd);
		if (ownerSessionId !== undefined) result.ownerSessionId = ownerSessionId;
		if (branchLeafId !== undefined) result.branchLeafId = branchLeafId;
		if (cwd !== undefined) result.cwd = cwd;
		return result;
	}

	private ownerInfo(): BackgroundOwnerInfo {
		const source = this.ownerOption;
		if (typeof source === "function") {
			try {
				return source() ?? {};
			} catch {
				return {};
			}
		}
		return source ?? {};
	}

	private deriveStopReason(outcome: BackgroundRunOutcome, status: BackgroundJobStatus): BackgroundStopReason {
		const explicit = normalizeStopReason(outcome.stopReason);
		if (explicit !== undefined) return explicit;
		if (status === "failed") {
			if (typeof outcome.text === "string" && isTimeoutText(outcome.text)) return "timeout";
			if (typeof outcome.text === "string" && /^aborted\b/i.test(outcome.text.trim())) return "aborted";
			if (typeof outcome.exitCode === "number" && outcome.exitCode !== 0) return "exit-nonzero";
			return "error";
		}
		if (status === "exited") {
			if (typeof outcome.exitCode === "number" && outcome.exitCode !== 0) return "exit-nonzero";
			return "completed";
		}
		return "unknown";
	}

	private outcomeMetadataSuffix(text: string): string | undefined {
		const index = text.indexOf("\n[warning:");
		return index >= 0 ? text.slice(index) : undefined;
	}

	private adoptDetachedOutcome(
		job: BackgroundJob,
		outcome: BackgroundRunOutcome,
		descriptor: BackgroundDetachedDescriptor,
	): void {
		const now = this.now();
		const raw = this.streamRaw.get(job.id) ?? "";
		job.detached = true;
		job.pid = descriptor.pid;
		const startTime = descriptor.processStartTime ?? descriptor.startTime;
		if (startTime !== undefined) job.processStartTime = startTime;
		if (descriptor.resultPath !== undefined) {
			try {
				job.resultPath = validateDetachedPath(descriptor.resultPath, "result");
			} catch {
				// Invalid descriptor path is ignored; fall through to default below.
				if (this.jobsDir !== undefined && job.resultPath === undefined) {
					job.resultPath = join(this.jobsDir, `${job.id}.result.json`);
				}
			}
		} else if (this.jobsDir !== undefined && job.resultPath === undefined) {
			job.resultPath = join(this.jobsDir, `${job.id}.result.json`);
		}
		if (descriptor.exitCode !== undefined) job.exitCode = descriptor.exitCode;
		if (descriptor.logPath !== undefined && descriptor.logPath !== job.logPath) {
			try {
				const safeLogPath = validateDetachedPath(descriptor.logPath, "log");
				this.closeLog(job.id);
				job.logPath = safeLogPath;
			} catch {
				// Keep the existing (manager-owned) log path when the descriptor path is unsafe.
			}
		}
		const text = descriptor.output ?? (typeof outcome.text === "string" ? outcome.text : "");
		if (text.length > 0) {
			job.output = clampOutput(text, this.maxOutputChars);
			job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
			job.lastOutputAt = now;
			let append: string | undefined;
			if (raw.length === 0) append = text;
			else if (this.streamOverflow.has(job.id)) append = this.outcomeMetadataSuffix(text);
			else if (text === raw) append = undefined;
			else if (raw.endsWith(text)) append = undefined;
			else if (text.startsWith(raw)) append = text.slice(raw.length);
			else append = text;
			if (append !== undefined && append.length > 0) this.appendLog(job, append);
		}
		const nextStatus = descriptor.status;
		if (nextStatus !== undefined && nextStatus !== "running" && nextStatus !== "stopping") {
			job.status = nextStatus;
			const defaultReason: BackgroundStopReason =
				nextStatus === "killed"
					? "user-stop"
					: nextStatus === "failed"
						? typeof job.exitCode === "number" && job.exitCode !== 0
							? "exit-nonzero"
							: "error"
						: typeof job.exitCode === "number" && job.exitCode !== 0
							? "exit-nonzero"
							: nextStatus === "unknown"
								? "unknown"
								: "completed";
			job.stopReason = normalizeStopReason(descriptor.stopReason) ?? defaultReason;
			job.endedAt = now;
			this.clearReminder(job.id);
			this.persist(job);
			this.finishNotification(job);
		} else if (nextStatus === "stopping") {
			job.status = "stopping";
			const stopReason = normalizeStopReason(descriptor.stopReason);
			if (stopReason !== undefined) job.stopReason = stopReason;
			this.persist(job);
		} else {
			job.status = "running";
			job.stopReason = undefined;
			job.endedAt = undefined;
			this.persist(job);
			if (text.length > 0) {
				this.clearReminder(job.id);
				this.armReminder(job);
			}
		}
		if (job.detached === true && (job.status === "running" || job.status === "stopping"))
			this.ensureDetachedPolling();
	}

	private reconcileJob(job: BackgroundJob, fromPolling = false): boolean {
		const now = this.now();
		const markUnknown = (): boolean => {
			job.status = "unknown";
			job.stopReason = "unknown";
			if (job.endedAt === undefined) job.endedAt = now;
			job.reconciledAt = now;
			this.clearReminder(job.id);
			this.refreshFromLog(job);
			this.persist(job);
			this.changed();
			return true;
		};
		if (job.resultPath !== undefined) {
			const result = readResultFile(job.resultPath);
			if (result !== undefined) {
				let status: BackgroundJobStatus;
				let reason: BackgroundStopReason;
				const exitCode = result.exitCode;
				if (result.status !== undefined) {
					status = result.status;
					reason =
						normalizeStopReason(result.stopReason) ??
						(status === "killed"
							? "user-stop"
							: status === "failed"
								? typeof exitCode === "number" && exitCode !== 0
									? "exit-nonzero"
									: "error"
								: status === "unknown"
									? "unknown"
									: typeof exitCode === "number" && exitCode !== 0
										? "exit-nonzero"
										: "completed");
				} else if (result.stopped === true) {
					status = "killed";
					reason = normalizeStopReason(result.stopReason) ?? "user-stop";
				} else {
					status = "exited";
					reason =
						normalizeStopReason(result.stopReason) ??
						(typeof exitCode === "number" && exitCode !== 0 ? "exit-nonzero" : "completed");
				}
				if (result.exitCode !== undefined) job.exitCode = result.exitCode;
				else if (job.exitCode === undefined) job.exitCode = null;
				job.status = status;
				job.stopReason = reason;
				job.endedAt = result.endedAt ?? now;
				job.reconciledAt = now;
				this.refreshFromLog(job);
				if (status !== "running" && status !== "stopping") this.clearReminder(job.id);
				this.persist(job);
				if (status !== "running" && status !== "stopping") {
					if (this.quietReconcile) this.finishedNotified.add(job.id);
					else this.finishNotification(job);
					this.changed();
				}
				return true;
			}
		}
		if (typeof job.pid !== "number" || !Number.isSafeInteger(job.pid) || job.pid <= 0) {
			return markUnknown();
		}
		let alive = false;
		try {
			alive = this.isPidAliveFn(job.pid) === true;
		} catch {
			alive = false;
		}
		if (!alive) {
			if (fromPolling && job.status === "stopping") {
				// A stop was requested; wait briefly for the supervisor's final result
				// instead of racing it with an unknown verdict.
				job.reconciledAt = now;
				this.refreshFromLog(job);
				this.persist(job);
				return true;
			}
			return markUnknown();
		}
		if (job.processStartTime !== undefined) {
			let current: string | undefined;
			try {
				current = this.readProcessStartTimeFn?.(job.pid);
			} catch {
				current = undefined;
			}
			if (current === undefined || current !== job.processStartTime) return markUnknown();
		}
		// Alive and (when checkable) the same process: preserve running/stopping.
		job.reconciledAt = now;
		this.refreshFromLog(job);
		this.persist(job);
		return true;
	}

	private refreshDetachedJobs(): void {
		let activeDetached = false;
		for (const job of this.jobs.values()) {
			if (job.detached !== true) continue;
			if (job.status !== "running" && job.status !== "stopping") continue;
			this.reconcileJob(job, true);
			if (job.status === "running" || job.status === "stopping") activeDetached = true;
		}
		if (!activeDetached) this.clearDetachedPolling();
	}

	private ensureDetachedPolling(): void {
		if (!this.active || this.detachedPollTimer !== undefined) return;
		const hasResultPoll = [...this.jobs.values()].some(
			(job) => job.detached === true && (job.status === "running" || job.status === "stopping"),
		);
		if (!hasResultPoll) return;
		const timer = setInterval(() => {
			if (!this.active) {
				this.clearDetachedPolling();
				return;
			}
			this.refreshDetachedJobs();
		}, this.detachedPollMs);
		timer.unref?.();
		this.detachedPollTimer = timer;
	}

	private clearDetachedPolling(): void {
		if (this.detachedPollTimer === undefined) return;
		clearInterval(this.detachedPollTimer);
		this.detachedPollTimer = undefined;
	}

	private finishNotification(job: BackgroundJob): void {
		if (this.finishedNotified.has(job.id)) return;
		this.finishedNotified.add(job.id);
		this.notifyFinished(job);
	}

	private notifyFinished(job: BackgroundJob): void {
		if (!this.active) return;
		const code = job.exitCode !== undefined && job.exitCode !== null ? ` exit ${job.exitCode}` : "";
		const elapsed = formatDuration(elapsedSeconds(job.startedAt, job.endedAt, this.now()));
		const stopReason = job.stopReason ?? "unknown";
		const output = job.logPath !== undefined ? this.refreshFromLog(job) : job.output;
		const log = job.fullOutputPath !== undefined ? `Full log: ${job.fullOutputPath}\n` : "";
		const content = `Background job ${jobLabel(job)} ${job.status}${code} after ${elapsed} (stopReason: ${stopReason}).\n${log}Output tail:\n${boundedTail(output)}`;
		try {
			this.dispatchNotification(job, job.ownerSessionId, content, {
				jobId: job.id,
				...(job.remoteJobId ? { remoteJobId: job.remoteJobId } : {}),
				reason: "finished",
				outcome: jobOutcome(job),
				status: job.status,
				exitCode: job.exitCode ?? null,
				stopReason,
				ownerSessionId: job.ownerSessionId ?? null,
				branchLeafId: job.branchLeafId ?? null,
				cwd: job.cwd ?? null,
				detached: job.detached === true,
				startedAt: job.startedAt,
				endedAt: job.endedAt ?? null,
				wake: false,
				...(job.fullOutputPath !== undefined ? { fullOutputPath: job.fullOutputPath } : {}),
				...(job.logPath !== undefined ? { logPath: job.logPath } : {}),
				...(job.resultPath !== undefined ? { resultPath: job.resultPath } : {}),
			});
		} catch {
			// notification is best-effort
		}
	}

	private dispatchNotification(
		job: BackgroundJob | undefined,
		ownerSessionId: string | undefined,
		content: string,
		details: Record<string, unknown>,
		signal?: AbortSignal,
	): void {
		const owner =
			ownerSessionId ??
			job?.ownerSessionId ??
			(typeof details.ownerSessionId === "string" ? details.ownerSessionId : undefined);
		if (owner !== undefined) {
			const sink = this.sinks.get(owner);
			if (sink !== undefined) {
				try {
					const result = sink(content, details, signal);
					if (result && typeof (result as Promise<void>).catch === "function") {
						void (result as Promise<void>).catch(() => {});
					}
				} catch {
					// sink failure is best-effort and must not break job settlement
				}
				return;
			}
			if (this.queueUndelivered && details.reason === "finished" && owner !== undefined) {
				const queue = this.queuedNotifications.get(owner) ?? [];
				queue.push({ content, details });
				this.queuedNotifications.set(owner, queue);
				return;
			}
		}
		try {
			this.sendMessage(content, details, signal);
		} catch {
			// notification/wake is best-effort
		}
	}

	private changed(): void {
		for (const observer of this.observers) {
			try {
				observer();
			} catch {
				/* A detached display cannot affect job execution. */
			}
		}
		try {
			this.onChange?.();
		} catch {
			// UI refresh is best-effort
		}
	}

	private armReminder(job: BackgroundJob): void {
		if (!this.active || job.status !== "running" || this.timers.has(job.id) || job.reminders >= this.maxReminders)
			return;
		const timer = setTimeout(() => {
			this.timers.delete(job.id);
			if (!this.active) return;
			if (job.detached === true && job.resultPath !== undefined) this.refreshDetachedJobs();
			if (job.status !== "running") return;
			job.reminders++;
			this.persist(job);
			const current = new AbortController();
			this.reminderSignals.get(job.id)?.abort();
			this.reminderSignals.set(job.id, current);
			try {
				this.dispatchNotification(
					job,
					job.ownerSessionId,
					`Background job ${jobLabel(job)} is still running with no new output after ${Math.round(this.reminderMs / 60_000)}m. Check with background action=status id=${job.id}, or stop it with background action=kill id=${job.id} if it is stuck.`,
					{
						jobId: job.id,
						reason: "stalled",
						reminders: job.reminders,
						...(job.ownerSessionId !== undefined ? { ownerSessionId: job.ownerSessionId } : {}),
					},
					current.signal,
				);
			} catch {
				// notification is best-effort
			}
			this.armReminder(job);
		}, this.reminderMs);
		timer.unref?.();
		this.timers.set(job.id, timer);
	}

	private clearReminder(id: string): void {
		this.reminderSignals.get(id)?.abort();
		this.reminderSignals.delete(id);
		const timer = this.timers.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(id);
		}
	}

	private prepareJobsDir(): void {
		if (this.isReadOnly()) return;
		const root = this.agentDir;
		if (root === undefined) return;
		const components = [join(root, "physgo"), join(root, "physgo", "background"), this.jobsDir!];
		for (const component of components) {
			try {
				const st = lstatSync(component);
				if (st.isSymbolicLink()) throw new Error("refusing symlink background directory");
				if (!st.isDirectory()) throw new Error("background persistence path is not a directory");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "ENOENT") throw error;
			}
		}
		mkdirSync(this.jobsDir!, { recursive: true, mode: 0o700 });
		const st = lstatSync(this.jobsDir!);
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("refusing unsafe background directory");
		try {
			chmodSync(this.jobsDir!, 0o700);
		} catch {
			// best-effort permission hardening
		}
	}

	private validateJobsDirPath(): void {
		const root = this.agentDir;
		if (root === undefined) return;
		const components = [join(root, "physgo"), join(root, "physgo", "background"), this.jobsDir!];
		for (const component of components) {
			try {
				const st = lstatSync(component);
				if (st.isSymbolicLink()) throw new Error("refusing symlink background directory");
				if (!st.isDirectory()) throw new Error("background persistence path is not a directory");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code === "ENOENT") continue;
				throw error;
			}
		}
	}

	private loadRecords(): void {
		if (this.jobsDir === undefined) return;
		let entries: string[];
		try {
			entries = readdirSync(this.jobsDir);
		} catch {
			return;
		}
		const matches: Array<{ number: number; file: string; id: string }> = [];
		let maxNumber = 0;
		for (const file of entries) {
			const match = JOB_FILE_PATTERN.exec(file);
			if (!match) continue;
			const id = match[1]!;
			const number = Number(id.slice(3));
			if (number > maxNumber) maxNumber = number;
			matches.push({ number, file, id });
		}
		matches.sort((a, b) => a.number - b.number);
		for (const { file, id } of matches) {
			const path = join(this.jobsDir, file);
			try {
				const st = lstatSync(path);
				if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RECORD_BYTES) continue;
				const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
				const job = this.jobFromRecord(parsed, id);
				if (job === undefined) continue;
				if (job.logPath === undefined) {
					const candidate = join(this.jobsDir, `${id}.log`);
					try {
						const logStat = lstatSync(candidate);
						if (!logStat.isSymbolicLink() && logStat.isFile()) job.logPath = candidate;
					} catch {
						// no default log file
					}
				}
				if (
					job.resultPath === undefined &&
					job.detached === true &&
					(job.status === "running" || job.status === "stopping")
				) {
					const candidate = join(this.jobsDir, `${id}.result.json`);
					try {
						const resultStat = lstatSync(candidate);
						if (!resultStat.isSymbolicLink() && resultStat.isFile()) job.resultPath = candidate;
					} catch {
						// no default result file
					}
				}
				this.refreshFromLog(job);
				this.jobs.set(job.id, job);
			} catch {
				// Corrupt/unreadable records are tolerated and skipped.
			}
		}
		this.nextId = maxNumber + 1;
	}

	private jobFromRecord(parsed: unknown, expectedId: string): BackgroundJob | undefined {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const record = parsed as Record<string, unknown>;
		if (record.id !== expectedId) return undefined;
		if (typeof record.command !== "string") return undefined;
		if (!isBackgroundJobStatus(record.status)) return undefined;
		if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)) return undefined;
		const startedAt = record.startedAt;
		const outputTail =
			typeof record.outputTail === "string"
				? record.outputTail
				: typeof record.output === "string"
					? record.output
					: "";
		const output = clampOutput(outputTail, this.maxOutputChars);
		const job: BackgroundJob = {
			id: expectedId,
			...(typeof record.remoteJobId === "string" && remoteJobPattern.test(record.remoteJobId)
				? { remoteJobId: record.remoteJobId }
				: {}),
			...(typeof record.name === "string" && record.name.length > 0 ? { name: record.name } : {}),
			command: record.command,
			status: record.status,
			startedAt,
			output,
			outputTail: clampOutput(output, this.maxOutputTailChars),
			lastOutputAt:
				typeof record.lastOutputAt === "number" && Number.isFinite(record.lastOutputAt)
					? record.lastOutputAt
					: startedAt,
			reminders:
				typeof record.reminders === "number" && Number.isSafeInteger(record.reminders) && record.reminders >= 0
					? record.reminders
					: 0,
		};
		if (record.exitCode === null || (typeof record.exitCode === "number" && Number.isSafeInteger(record.exitCode))) {
			job.exitCode = record.exitCode as number | null;
		}
		if (record.scientificFailure === true) job.scientificFailure = true;
		const stopReason = normalizeStopReason(record.stopReason);
		if (stopReason !== undefined) job.stopReason = stopReason;
		if (typeof record.ownerSessionId === "string") job.ownerSessionId = record.ownerSessionId;
		if (record.branchLeafId === null || typeof record.branchLeafId === "string") {
			job.branchLeafId = record.branchLeafId as string | null;
		}
		if (typeof record.cwd === "string") job.cwd = record.cwd;
		if (typeof record.pid === "number" && Number.isSafeInteger(record.pid)) job.pid = record.pid;
		if (typeof record.processStartTime === "string") job.processStartTime = record.processStartTime;
		if (typeof record.logPath === "string") job.logPath = record.logPath;
		if (typeof record.resultPath === "string") job.resultPath = record.resultPath;
		if (typeof record.fullOutputPath === "string") job.fullOutputPath = record.fullOutputPath;
		if (typeof record.detached === "boolean") job.detached = record.detached;
		if (typeof record.endedAt === "number" && Number.isFinite(record.endedAt)) job.endedAt = record.endedAt;
		if (typeof record.reconciledAt === "number" && Number.isFinite(record.reconciledAt)) {
			job.reconciledAt = record.reconciledAt;
		}
		return job;
	}

	public retainedLog(id: string, owner: string): string | undefined {
		const job = this.jobs.get(id);
		if (!job || job.ownerSessionId !== owner) return;
		return (job.logPath && readBoundedFileTail(job.logPath, this.maxLogBytes)?.tail) || job.output;
	}

	private refreshFromLog(job: BackgroundJob): string {
		if (job.logPath === undefined) return job.output;
		const tail = readBoundedFileTail(job.logPath, this.maxOutputChars);
		if (tail === undefined || tail.tail.length === 0) return job.output;
		job.output = clampOutput(tail.tail, this.maxOutputChars);
		job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
		return job.output;
	}

	private assertSafeRecordTarget(path: string): void {
		try {
			const st = lstatSync(path);
			if (st.isSymbolicLink()) throw new Error("refusing symlink background record");
			if (!st.isFile()) throw new Error("background record path is not a regular file");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT") throw error;
		}
	}

	private serializeJob(job: BackgroundJob): Record<string, unknown> {
		if (
			job.outputTail === undefined ||
			job.outputTail.length !== Math.min(job.output.length, this.maxOutputTailChars)
		) {
			job.outputTail = clampOutput(job.output, this.maxOutputTailChars);
		}
		return {
			version: 1,
			id: job.id,
			...(job.remoteJobId ? { remoteJobId: job.remoteJobId } : {}),
			name: job.name ?? null,
			command: job.command,
			status: job.status,
			startedAt: job.startedAt,
			endedAt: job.endedAt ?? null,
			exitCode: job.exitCode ?? null,
			stopReason: job.stopReason ?? null,
			...(job.scientificFailure ? { scientificFailure: true } : {}),
			ownerSessionId: job.ownerSessionId ?? null,
			branchLeafId: job.branchLeafId === undefined ? null : job.branchLeafId,
			cwd: job.cwd ?? null,
			pid: job.pid ?? null,
			processStartTime: job.processStartTime ?? null,
			logPath: job.logPath ?? null,
			resultPath: job.resultPath ?? null,
			fullOutputPath: job.fullOutputPath ?? null,
			detached: job.detached === true,
			lastOutputAt: job.lastOutputAt,
			reminders: job.reminders,
			outputTail: job.outputTail,
			reconciledAt: job.reconciledAt ?? null,
			updatedAt: this.now(),
		};
	}

	private persist(job: BackgroundJob): void {
		if (this.isReadOnly()) return;
		if (this.jobsDir === undefined) return;
		if (!JOB_ID_PATTERN.test(job.id)) return;
		try {
			this.prepareJobsDir();
		} catch {
			return;
		}
		const target = join(this.jobsDir, `${job.id}.json`);
		const temp = join(this.jobsDir, `.${job.id}.json.${process.pid}.${this.tempCounter++}.tmp`);
		try {
			this.assertSafeRecordTarget(target);
			const record = this.serializeJob(job);
			writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
			chmodSync(temp, 0o600);
			this.assertSafeRecordTarget(target);
			renameSync(temp, target);
			chmodSync(target, 0o600);
		} catch {
			// Persistence must not break job execution; refuse symlinks/unsafe paths silently.
			try {
				rmSync(temp, { force: true });
			} catch {
				// ignore cleanup failure
			}
		}
	}

	private ensureLogFile(path: string): void {
		if (this.isReadOnly()) return;
		try {
			const existing = lstatSync(path);
			if (existing.isSymbolicLink()) return;
			if (!existing.isFile()) return;
			chmodSync(path, 0o600);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT") return;
		}
		try {
			writeFileSync(path, "", { mode: 0o600, flag: "a" });
			chmodSync(path, 0o600);
		} catch {
			// best-effort log creation
		}
	}

	private openLog(job: BackgroundJob): void {
		if (this.isReadOnly()) return;
		if (this.jobsDir === undefined || job.logPath === undefined) return;
		if (!job.logPath.startsWith(this.jobsDir)) return;
		try {
			const st = lstatSync(job.logPath);
			if (st.isSymbolicLink() || !st.isFile()) return;
		} catch {
			return;
		}
		try {
			const fd = openSync(job.logPath, "a", 0o600);
			this.logFds.set(job.id, fd);
			try {
				statSync(job.logPath);
			} catch {
				// ignore
			}
		} catch {
			// best-effort
		}
	}

	private appendLog(job: BackgroundJob, chunk: string): void {
		if (this.isReadOnly()) return;
		if (chunk.length === 0) return;
		const fd = this.logFds.get(job.id);
		if (fd === undefined) return;
		try {
			const bytes = Buffer.from(chunk, "utf8");
			const size = fstatSync(fd).size;
			if (size + bytes.length <= this.maxLogBytes) {
				writeSync(fd, bytes);
				return;
			}
			const keep = Math.max(1, this.maxLogBytes - LOG_TRUNCATION_MARKER.length);
			const existing = job.logPath === undefined ? Buffer.alloc(0) : readTailBytes(job.logPath, keep);
			const combined = Buffer.concat([existing, bytes]);
			const tail = combined.subarray(Math.max(0, combined.length - keep));
			ftruncateSync(fd, 0);
			writeSync(fd, LOG_TRUNCATION_MARKER);
			writeSync(fd, tail);
		} catch {
			// best-effort log append
		}
	}

	private closeLog(id: string): void {
		const fd = this.logFds.get(id);
		if (fd === undefined) return;
		this.logFds.delete(id);
		try {
			closeSync(fd);
		} catch {
			// ignore
		}
	}

	private isReadOnly(): boolean {
		try {
			return (typeof this.readOnlyOption === "function" ? this.readOnlyOption() : this.readOnlyOption) === true;
		} catch {
			return true;
		}
	}
}
