// Pure contracts shared by runtime, features and UI. No Pi, runtime, feature or UI implementation imports.

export type Unsubscribe = () => void | Promise<void>;

export const DIALOG_ACTIONS = ["approve", "deny", "cancel"] as const;
export type DialogAction = (typeof DIALOG_ACTIONS)[number];

export interface DialogRequest {
	readonly sessionChoice?: boolean;
	requestId: string;
	kind: string;
	title: string;
	body?: string;
	/** Host-computed local write summary. The full preview stays in body for inspection. */
	reviewSummary?: string;
}

export interface DialogResult {
	readonly scope?: "session";
	readonly note?: string;
	requestId: string;
	action: DialogAction;
}

export interface DecisionPort {
	request(request: DialogRequest, options?: { timeout?: number; signal?: AbortSignal }): Promise<DialogResult>;
}

// ---------------------------------------------------------------------------
// Tool execution approval (fail-closed)
// ---------------------------------------------------------------------------

export const TOOL_APPROVAL_STATUSES = ["approved", "denied", "cancelled", "timeout", "unavailable", "error"] as const;
export type ToolApprovalStatus = (typeof TOOL_APPROVAL_STATUSES)[number];

export interface ToolApprovalRequest {
	/** Normalized decision targets for the owning host's scoped grant lookup. */
	readonly targets?: readonly PermissionTarget[];
	/** A host without session-grant management can restrict this approval to one use. */
	readonly sessionChoice?: boolean;
	readonly requestId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly title: string;
	/** Optional host-generated overview. The full authorization body remains required for review. */
	readonly overview?: string;
	readonly body?: string;
	readonly timeoutMs?: number;
}

export interface ToolApprovalResult {
	readonly requestId: string;
	readonly status: ToolApprovalStatus;
	/** "session" remembers the approved target scope for the current conversation. */
	readonly scope?: "once" | "session";
	readonly note?: string;
	readonly reason?: string;
}

export interface ToolApprovalPort {
	requestApproval(
		request: ToolApprovalRequest,
		options?: { readonly signal?: AbortSignal },
	): Promise<ToolApprovalResult>;
}

// ---------------------------------------------------------------------------
// Permission policy (fail-closed)
// ---------------------------------------------------------------------------

export const PERMISSION_ACTIONS = ["allow", "deny", "ask"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

export interface PermissionRequest {
	/** Set only for tools invoked from a host command turn. Never an approval. */
	readonly command?: { readonly name: string; readonly option?: string };
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: unknown;
	readonly sessionId: string;
	readonly cwd: string;
}

export type PermissionTargetKind = "file" | "directory" | "new-file" | "new-dir";

/** Decision-time target identity carried to execution-time rechecks. */
export interface PermissionTarget {
	readonly path: string;
	readonly kind: PermissionTargetKind;
	/** Operation class used to keep session grants scoped to the approved action. */
	readonly operation?: string;
	/** Exact operation target when the sandbox must bind its parent directory. */
	readonly operationPath?: string;
	readonly raw?: string;
	readonly display?: string;
	readonly recursive?: boolean;
	readonly dev?: number;
	readonly ino?: number;
	readonly mode?: number;
	readonly nlink?: number;
	readonly parentPath?: string;
	readonly parentDev?: number;
	readonly parentIno?: number;
	readonly parentMode?: number;
}

export type PermissionDecision =
	| {
			readonly action: "allow";
			readonly code?: string;
			readonly reason?: string;
			/** Pre-approved targets propagated to the tool execution context. */
			readonly targets?: readonly PermissionTarget[];
	  }
	| {
			readonly action: "deny";
			readonly code?: string;
			readonly reason: string;
	  }
	| {
			readonly action: "ask";
			readonly code?: string;
			readonly reason?: string;
			readonly approval?: ToolApprovalRequest;
			readonly timeoutMs?: number;
			readonly targets?: readonly PermissionTarget[];
	  };

export interface SessionPermissionGrant {
	readonly id: string;
	readonly createdAt: number;
	readonly targets: readonly PermissionTarget[];
}

export interface PermissionPort {
	decide(request: PermissionRequest): Promise<PermissionDecision> | PermissionDecision;
}

// ---------------------------------------------------------------------------
// Structured user questions (ask-user feature; fail-closed without UI)
// ---------------------------------------------------------------------------

export interface QuestionOption {
	readonly label: string;
	readonly description?: string;
}

export interface QuestionPrompt {
	readonly id: string;
	readonly question: string;
	readonly header?: string;
	readonly options: readonly QuestionOption[];
	readonly multiSelect: boolean;
}

export interface QuestionAnswer {
	readonly id: string;
	readonly selected: readonly string[];
	readonly note?: string;
	readonly custom?: string;
}

export interface QuestionRequest {
	readonly requestId: string;
	readonly questions: readonly QuestionPrompt[];
	readonly timeoutMs?: number;
	/** Host-assigned origin label (main / role alias), never model supplied. */
	readonly source?: string;
}

export const QUESTION_RESPONSE_STATUSES = [
	"answered",
	"cancelled",
	"deferred",
	"timeout",
	"unavailable",
	"error",
] as const;
export type QuestionResponseStatus = (typeof QUESTION_RESPONSE_STATUSES)[number];

export interface QuestionResponse {
	readonly requestId: string;
	readonly status: QuestionResponseStatus;
	readonly answers?: readonly QuestionAnswer[];
	readonly reason?: string;
}

export interface QuestionPort {
	/** Native terminals wait for user input until explicitly cancelled. */
	readonly manualWait?: boolean;
	ask(request: QuestionRequest, options?: { readonly signal?: AbortSignal }): Promise<QuestionResponse>;
}

export interface NotificationMessage {
	/** Cancel an obsolete pending wake without exposing the signal in the transcript. */
	readonly signal?: AbortSignal;
	readonly source: string;
	readonly content: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

/** Host notification/wake port (background/subagent completion, reminders). */
export interface NotificationPort {
	notify(message: NotificationMessage): void | Promise<void>;
}

export const NOOP_NOTIFICATION_PORT: NotificationPort = {
	notify(): void {},
};

export const UNAVAILABLE_QUESTION_PORT: QuestionPort = {
	async ask(request: QuestionRequest): Promise<QuestionResponse> {
		return {
			requestId: request.requestId,
			status: "unavailable",
			reason: "No interactive question UI is available (fail-closed).",
		};
	},
};

export const DENY_PERMISSION_PORT: PermissionPort = {
	decide(): PermissionDecision {
		return {
			action: "deny",
			code: "PERMISSION_UNAVAILABLE",
			reason: "[permission:PERMISSION_UNAVAILABLE] No permission port is configured; denied (fail-closed).",
		};
	},
};

// ---------------------------------------------------------------------------
// Sandbox preparation (fail-closed)
// ---------------------------------------------------------------------------

export type SandboxMode = "workspace-write" | "none";

export interface SandboxRequest {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: unknown;
	readonly sessionId: string;
	readonly cwd: string;
}

export type SandboxContext =
	| {
			readonly mode: "workspace-write";
			readonly workspace: string;
			readonly writableRoots: readonly string[];
	  }
	| {
			readonly mode: "none";
			readonly writableRoots: readonly [];
	  };

export type SandboxDecision =
	| {
			readonly action: "allow";
			readonly context: SandboxContext;
	  }
	| {
			readonly action: "deny";
			readonly code?: string;
			readonly reason: string;
	  };

export interface SandboxPort {
	prepare(request: SandboxRequest): Promise<SandboxDecision> | SandboxDecision;
}

export const DENY_SANDBOX_PORT: SandboxPort = {
	prepare(): SandboxDecision {
		return {
			action: "deny",
			code: "SANDBOX_UNAVAILABLE",
			reason: "[sandbox:SANDBOX_UNAVAILABLE] No sandbox port is configured; denied (fail-closed).",
		};
	},
};

// ---------------------------------------------------------------------------
// Tool registration / execution
// ---------------------------------------------------------------------------

export interface TextToolContent {
	readonly type: "text";
	readonly text: string;
}

export interface ImageToolContent {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
	/** Empty display text keeps text-only consumers safe while the image travels as its own block. */
	readonly text: string;
}

export type ToolContent = TextToolContent | ImageToolContent;

export interface ToolResult {
	readonly content: readonly ToolContent[];
	readonly details?: unknown;
	readonly isError?: boolean;
}

export interface NestedToolExecuteOptions {
	/** Internal converters consume final output synchronously and cannot accept a job receipt. */
	readonly requireCompletion?: boolean;
	/** Host-only job flag. Never inferred from model tool arguments. */
	readonly background?: boolean;
	/** Host-only request for a long calculation that survives the launching terminal. */
	readonly detached?: boolean;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	/** Optional bounded incremental output sink (host only; never model supplied). */
	readonly onOutput?: (data: string) => void;
	/** Optional host observer for the sandbox child pid (never model supplied). */
	readonly onPid?: (pid: number) => void;
}

/** Unified gated nested tool executor; failures resolve as `isError: true` ToolResults. */
export type NestedToolExecutor = (
	name: string,
	args: unknown,
	options?: NestedToolExecuteOptions,
) => Promise<ToolResult>;

/** Host-only, after a verified local write. null means absent, undefined means unavailable. Not serialized. */
export type FileWriteObserver = (
	path: string,
	before: string | null | undefined,
	after: string | null | undefined,
) => void;

export interface ToolExecutionContext {
	/** Direct calls only. The host can transfer ownership to an active job manager after authorization. */
	readonly bashHandoff?: { readonly name?: string; readonly deadline?: number; readonly signal?: AbortSignal };
	readonly onFileWrite?: FileWriteObserver;
	/** Host-only job flag. Never inferred from model tool arguments. */
	readonly background?: boolean;
	/** Host-only flag for a detached long-running computation. */
	readonly detached?: boolean;
	readonly toolCallId: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly sandbox: SandboxContext;
	readonly signal?: AbortSignal;
	/** Optional bounded incremental output sink for streaming background jobs. */
	readonly onOutput?: (data: string) => void;
	/** Optional host observer for the sandbox child pid (streaming background jobs). */
	readonly onPid?: (pid: number) => void;
	/** Decision-time approved targets (when permission returned ask) for execution-time recheck. */
	readonly approvedTargets?: readonly PermissionTarget[];
	/** Present on runtime-managed tool calls; every nested call passes the same fail-closed gate. */
	readonly executeTool?: NestedToolExecutor;
	/** True when the active kernel model accepts image input blocks. */
	readonly modelSupportsImages?: boolean;
}

export interface ToolAnnotations {
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly idempotentHint?: boolean;
	readonly openWorldHint?: boolean;
}

export interface ToolRegistration {
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	/** JSON Schema object for the tool's parameters. */
	readonly parameters: Readonly<Record<string, unknown>>;
	readonly executionMode?: "sequential" | "parallel";
	readonly promptSnippet?: string;
	readonly promptGuidelines?: readonly string[];
	readonly annotations?: ToolAnnotations;
	execute(context: ToolExecutionContext, input: unknown): Promise<ToolResult> | ToolResult;
}

export const COMMAND_NOTICE_LEVELS = ["info", "warning", "error"] as const;
export type CommandNoticeLevel = (typeof COMMAND_NOTICE_LEVELS)[number];

export interface CommandContext {
	readonly images?: PromptImage[];
	/** Scoped session whose prompt method stages messages like sendUserMessage. */
	readonly session: SessionPort;
	readonly decisions: DecisionPort;
	readonly args: string;
	/** Trusted host-assigned input origin for the command invocation. */
	readonly origin: InputOrigin;
	/** Aborted on command timeout, unregister/dispose, or runtime shutdown. */
	readonly signal: AbortSignal;
	/** Stage a user message for delivery through the host session after this handler succeeds. */
	sendUserMessage(content: string): Promise<void>;
	/** Emit a host-visible notice (level defaults to info). */
	notify(message: string, level?: CommandNoticeLevel): void;
}

export interface CommandRegistration {
	readonly name: string;
	readonly description: string;
	/**
	 * Optional headless command handler. When absent, the name is metadata only
	 * (and slash input falls through to the kernel prompt path).
	 */
	readonly handler?: (args: string, context: CommandContext) => void | Promise<void>;
}

export interface ToolRegistryPort {
	register(tool: ToolRegistration): Unsubscribe;
	list(): readonly ToolRegistration[];
}

export interface CommandRegistryPort {
	register(command: CommandRegistration): Unsubscribe;
	list(): readonly CommandRegistration[];
}

// ---------------------------------------------------------------------------
// Session branch read/write
// ---------------------------------------------------------------------------

export const SESSION_BRANCH_REDACTION_REASONS = [
	"hidden",
	"thinking",
	"redacted",
	"encrypted",
	"image",
	"signature",
	"unknown",
] as const;
export type SessionBranchRedactionReason = (typeof SESSION_BRANCH_REDACTION_REASONS)[number];

export interface SessionBranchTextBlock {
	readonly type: "text";
	readonly text: string;
}

export interface SessionBranchToolCallBlock {
	readonly type: "toolCall";
	readonly id: string;
	readonly name: string;
	readonly arguments: Readonly<Record<string, unknown>>;
}

export interface SessionBranchRedactedBlock {
	readonly type: "redacted";
	readonly redacted: true;
	readonly reason: SessionBranchRedactionReason;
}

export type SessionBranchContentBlock =
	| SessionBranchTextBlock
	| SessionBranchToolCallBlock
	| SessionBranchRedactedBlock;

export type SessionBranchContent = string | readonly SessionBranchContentBlock[];

export interface SessionBranchMessage {
	readonly role: string;
	readonly content?: SessionBranchContent;
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly details?: unknown;
	readonly command?: string;
	readonly output?: string;
	readonly exitCode?: number | null;
	readonly cancelled?: boolean;
	readonly excludeFromContext?: boolean;
}

export interface SessionBranchEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly type: string;
	readonly timestamp?: string;
	readonly message?: SessionBranchMessage;
	readonly customType?: string;
	readonly data?: unknown;
	readonly firstKeptEntryId?: string | null;
	readonly targetId?: string;
}

export const INPUT_ORIGINS = ["direct-human", "command-handler", "goal-round", "auto-wake", "system"] as const;
export type InputOrigin = (typeof INPUT_ORIGINS)[number];

/** Image bytes encoded as base64. Local preview paths are never part of a prompt. */
export interface PromptImage {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
}

export interface PromptOptions {
	readonly images?: PromptImage[];
	/** Trusted host (or runtime-scoped wrapper) assigns the origin; never inferred from prompt text. */
	readonly origin?: InputOrigin;
	readonly goalRound?: { round: number; maxGoalRounds: number; objective: string };
}

export const SESSION_LIFECYCLE_ACTIONS = ["tree", "fork", "resume", "shutdown", "abort"] as const;
export type SessionLifecycleAction = (typeof SESSION_LIFECYCLE_ACTIONS)[number];

/** Final run outcome derived from the actual assistant messages, never inferred from UI text. */
export const AGENT_SETTLE_OUTCOMES = ["completed", "error", "aborted", "empty"] as const;
export type AgentSettleOutcome = (typeof AGENT_SETTLE_OUTCOMES)[number];

export type RuntimeEvent =
	| { type: "assistant_text_delta"; delta: string }
	| { type: "tool_start"; toolName: string; toolCallId: string }
	| { type: "tool_end"; toolName: string; toolCallId: string; isError: boolean }
	| { type: "turn_start"; turnIndex: number; origin: InputOrigin; generation: number }
	| { type: "agent_before_settle"; origin: InputOrigin; generation: number }
	| { type: "session_lifecycle"; action: SessionLifecycleAction; generation: number }
	| { type: "command_notice"; command: string; message: string; level: CommandNoticeLevel }
	| { type: "notification_wake"; source: string; generation: number }
	| {
			type: "compaction_transaction_error";
			phase: "release";
			reason: CompactionReason;
			sessionId: string;
			generation: number;
			message: string;
	  }
	| {
			type: "agent_settled";
			aborted: boolean;
			outcome: AgentSettleOutcome;
			generation: number;
			origin: InputOrigin;
			/** Redacted, bounded diagnostic for the final failure (present only when known). */
			error?: string;
	  };

export interface SessionPort {
	readonly id: string;
	/** Monotonic runtime-observed generation; increments on session identity changes (incl. A→B→A). */
	readonly generation: number;
	readonly cwd: string;
	getBranch(): readonly SessionBranchEntry[];
	appendCustomEntry(customType: string, data?: unknown): string;
	subscribe(listener: (event: RuntimeEvent) => void): Unsubscribe;
	prompt(text: string, options?: PromptOptions): Promise<void>;
	abort(): Promise<void>;
}

export const LIFECYCLE_PHASES = [
	"turn_start",
	"agent_before_settle",
	"session_tree",
	"session_fork",
	"session_resume",
	"session_shutdown",
	"session_abort",
	"notification_wake",
] as const;
export type LifecyclePhase = (typeof LIFECYCLE_PHASES)[number];

export interface LifecycleContext {
	readonly session: SessionPort;
	readonly generation: number;
	readonly origin: InputOrigin;
}

/** Waitable control hook; runtime awaits hooks at phase boundaries (wiring starts in Phase 1.1). */
export type LifecycleHook = (context: LifecycleContext) => void | Promise<void>;

export interface LifecyclePort {
	register(phase: LifecyclePhase, hook: LifecycleHook): Unsubscribe;
}

export interface ContextTransformContext {
	/** Read-only session facade; transformers cannot prompt/append/subscribe/abort/tool-run. */
	readonly session: SessionPort;
	/** Runtime session generation captured at transform start. */
	readonly generation: number;
	/** Cancellation signal for the current model request / transform phase (always present). */
	readonly signal: AbortSignal;
}

/**
 * Transformers receive a frozen, sanitized projection of the messages. Return
 * `undefined` to keep the current context, or an array that preserves the input
 * projection prefix and appends validated derived user messages only. Existing
 * system prompts/tool declarations and hidden/signature blocks are never
 * exposed or mutable through this port.
 */
export type ContextTransformer = (
	messages: readonly unknown[],
	context: ContextTransformContext,
) => readonly unknown[] | undefined | Promise<readonly unknown[] | undefined>;

export interface ContextTransformPort {
	register(transformer: ContextTransformer): Unsubscribe;
}

export interface EventBusPort {
	subscribe(listener: (event: RuntimeEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// Todo feature contract / minimal view model
// ---------------------------------------------------------------------------

export type TodoStatus = "pending" | "in_progress" | "completed";
export type TodoWaitingReason = "user" | "job" | "agent";

export interface TodoItem {
	readonly content: string;
	readonly status: TodoStatus;
	/** Why an unfinished item is waiting (displayed in the sidebar / todos view). */
	readonly waitingReason?: TodoWaitingReason;
	/** Optional association with a local or remote job / delegated agent. */
	readonly relatedJobId?: string;
	readonly relatedAlias?: string;
}

export interface TodoCounts {
	readonly pending: number;
	readonly inProgress: number;
	readonly completed: number;
}

export interface TodoDetails {
	readonly todos: readonly TodoItem[];
	readonly counts: TodoCounts;
	/** Monotonic snapshot revision used by todo_write to reject stale replacements. */
	readonly revision?: number;
}

export type TodoMarker = "✓" | "◐" | "○";

export interface TodoViewItem {
	readonly content: string;
	readonly status: TodoStatus;
	readonly marker: TodoMarker;
	readonly waitingReason?: TodoWaitingReason;
	readonly relatedJobId?: string;
	readonly relatedAlias?: string;
}

export interface TodoView {
	readonly visible: boolean;
	readonly counts: TodoCounts;
	readonly total: number;
	readonly heading: string;
	readonly items: readonly TodoViewItem[];
	readonly plainText: string;
}

// ---------------------------------------------------------------------------
// Native compaction lifecycle (host-neutral, read-only advisory)
// ---------------------------------------------------------------------------

export type CompactionReason = "manual" | "threshold" | "overflow";

export interface CompactionHookContext {
	readonly sessionId: string;
	readonly generation: number;
	readonly cwd: string;
	readonly reason: CompactionReason;
	readonly customInstructions?: string;
	readonly willRetry: boolean;
	readonly signal: AbortSignal;
	/** Frozen sanitized projection of the branch being compacted (read-only). */
	readonly branch: readonly SessionBranchEntry[];
}

export interface CompactionResultInput {
	readonly summary: string;
	readonly firstKeptEntryId: string;
	readonly tokensBefore: number;
	readonly details?: unknown;
}

export type CompactionHookDecision =
	| { readonly action: "proceed" }
	| { readonly action: "cancel"; readonly reason?: string }
	| { readonly action: "provide"; readonly compaction: CompactionResultInput };

export type CompactionHook = (
	context: CompactionHookContext,
) => CompactionHookDecision | undefined | Promise<CompactionHookDecision | undefined>;

export interface CompactionPort {
	register(hook: CompactionHook): Unsubscribe;
}

export interface CompactionTransactionContext {
	readonly sessionId: string;
	readonly generation: number;
	readonly cwd: string;
	readonly reason: CompactionReason;
}

/** Host-supplied compaction transaction lock port (fail-closed acquire/release). */
export interface CompactionLockPort {
	/** Verify current ownership before the single kernel append. */
	ownsLock?(): boolean;
	acquire(context: CompactionTransactionContext): void | Promise<void>;
	release(context: CompactionTransactionContext): void | Promise<void>;
}

/** One host-selected, isolated local worker. Tasks cannot change its execution configuration. */
export interface WorkflowLocalDispatchRequest {
	readonly dispatchId: string;
	readonly task: string;
}

export type WorkflowLocalDispatchStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out" | "unknown";

export interface WorkflowLocalDispatchReceipt {
	readonly dispatchId: string;
	readonly status: WorkflowLocalDispatchStatus;
	readonly summary?: string;
}

/**
 * Separate host capabilities for writable workers and clean read-only reviews. A missing receipt
 * is not permission to retry a previously persisted dispatch.
 */
export interface WorkflowLocalDispatchPort {
	blind?(
		request: WorkflowLocalDispatchRequest,
		options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
	): Promise<WorkflowLocalDispatchReceipt>;
	review?(
		request: WorkflowLocalDispatchRequest,
		options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
	): Promise<WorkflowLocalDispatchReceipt>;
	dispatch(
		request: WorkflowLocalDispatchRequest,
		options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly parallelPlan?: string },
	): Promise<WorkflowLocalDispatchReceipt>;
	lookup(dispatchId: string): Promise<WorkflowLocalDispatchReceipt | undefined>;
	cancel(dispatchId: string): Promise<WorkflowLocalDispatchReceipt | undefined>;
}

export interface FeatureContext {
	readonly session: SessionPort;
	readonly events: EventBusPort;
	readonly tools: ToolRegistryPort;
	readonly commands: CommandRegistryPort;
	readonly decisions: DecisionPort;
	/** Optional host context-transform port (compaction anchor/derived context hooks). */
	readonly context?: ContextTransformPort;
	/** Optional native compaction lifecycle port (read-only advisory before compact). */
	readonly compaction?: CompactionPort;
	/** Optional host lifecycle control-hook port (waitable boundaries). */
	readonly lifecycle?: LifecyclePort;
	/** Optional structured question port (ask-user; defaults unavailable/fail-closed). */
	readonly questions?: QuestionPort;
	/** Optional host-level gated tool executor (background/features beyond one tool call). */
	readonly executeTool?: NestedToolExecutor;
	/** Optional host notification/wake port. */
	readonly notifications?: NotificationPort;
}

export interface Feature {
	readonly id: string;
	register(context: FeatureContext): void | Promise<void>;
	dispose?(): void | Promise<void>;
}

/** Read-only projection of the saved project, independent of the active conversation. */
export interface SavedStateEntry {
	id: string;
	section: "project" | "understanding" | "results" | "questions" | "todos" | "decisions" | "negative" | "reminders";
	title: string;
	detail: string;
	source: string;
	status?: string;
	key?: boolean;
	recent?: boolean;
	historical?: boolean;
	relatedIds?: string[];
	scope?: string;
}
export interface SavedStateSnapshot {
	archivedResultCount?: number;
	resultSelection?: "explicit" | "legacy";
	status: "ready" | "missing" | "conflict" | "error";
	message?: string;
	root?: string;
	layout?: "repository" | "native";
	version?: string;
	project?: string;
	phase?: string;
	entries: readonly SavedStateEntry[];
	mergeReceipt?: { id: string; selection: string; baseVersion: string; version: string; verified: true };
}
