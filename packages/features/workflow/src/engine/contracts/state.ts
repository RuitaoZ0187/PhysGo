// Frozen pg-state-1 workflow state contract types (Phase 0).

export const PG_STATE_SCHEMA_VERSION = "pg-state-1" as const;

export const PROJECT_MODES = ["standard", "free"] as const;

export type ProjectMode = (typeof PROJECT_MODES)[number];

export const NODE_KINDS = ["literature", "derivation", "code", "manuscript", "general"] as const;

export type NodeKind = (typeof NODE_KINDS)[number];

export const NODE_STATUSES = ["planned", "active", "blocked", "in_review", "accepted", "archived"] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

export const PLAN_STATES = ["none", "draft", "approved", "running", "done"] as const;

export type PlanState = (typeof PLAN_STATES)[number];

export const ARTIFACT_KINDS = ["plan", "report", "candidate", "data", "file"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const EVIDENCE_KINDS = ["file", "url", "result", "summary", "archive"] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const RESULT_STATUSES = ["provisional", "supported", "accepted", "superseded"] as const;

export type ResultStatus = (typeof RESULT_STATUSES)[number];

export const EDGE_KINDS = ["next", "depends"] as const;

export type EdgeKind = (typeof EDGE_KINDS)[number];

export const TODO_STATUSES = ["open", "doing", "done"] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];

export const QUESTION_STATUSES = ["open", "resolved"] as const;

export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const REMINDER_STATUSES = ["open", "acknowledged", "resolved"] as const;

export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export const ACTIVITY_KINDS = ["plan", "work", "verify", "accept", "note"] as const;

export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const KIND_SPECIFIC_KEY_INFO_FIELDS = {
	literature: "sourceScope",
	derivation: "proofTarget",
	code: "verifyTarget",
	manuscript: "targetVenue",
} as const;

export const NODE_ID_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?$/;

export const PLAN_ID_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?-(?:0[1-9]|[1-9][0-9])$/;

export const RESULT_ID_PATTERN = /^R[1-9][0-9]*$/;

export const RESULT_REF_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?:R[1-9][0-9]*$/;

export const TODO_ID_PATTERN = /^T[1-9][0-9]*$/;

export const QUESTION_ID_PATTERN = /^Q[1-9][0-9]*$/;

export const REMINDER_ID_PATTERN = /^HR[1-9][0-9]*$/;

export const HUMAN_NOTE_ID_PATTERN = /^HR[1-9][0-9]*-N[1-9][0-9]*$/;

export const DECISION_ID_PATTERN = /^D[1-9][0-9]*$/;

export const ISO_DATE_TIME_PATTERN =
	/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export const RELATIVE_PATH_PATTERN =
	/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)(?!^[A-Za-z]:)(?!.*:\/\/)(?!^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?:R[1-9][0-9]*$)[^\u0000-\u001f\u007f]+$/;

export const URL_REF_PATTERN = /^https?:\/\/[^\s\u0000-\u001f\u007f]+$/;

export const PG_STATE_LIMITS = {
	nodes: 64,
	edges: 256,
	todos: 200,
	openQuestions: 100,
	humanReminders: 100,
	recentActivity: 30,
	humanNotesPerReminder: 50,
	artifactsPerNode: 32,
	evidenceRefsPerNode: 64,
	resultsPerNode: 64,
	refsPerItem: 32,
	aiResponseRefs: 16,
	selectedResults: 64,
	activeDecisions: 64,
	limitsAndOpen: 64,
	negativeResults: 64,
	projectNameLength: 120,
	nodeTitleLength: 160,
	oneLineLength: 400,
	keyInfoTextLength: 600,
	kindKeyInfoTextLength: 400,
	targetVenueLength: 200,
	artifactLabelLength: 120,
	resultSummaryLength: 1000,
	aiUnderstandingLength: 2000,
	todoTextLength: 600,
	questionTextLength: 600,
	reminderTextLength: 1000,
	humanNoteTextLength: 1000,
	aiResponseTextLength: 1000,
	synthesisSectionLength: 1000,
	synthesisNoteLength: 800,
	activitySummaryLength: 300,
	relativePathLength: 500,
	urlRefLength: 500,
} as const;

export interface ProjectInfo {
	readonly aiUnderstanding?: AiUnderstanding;
	readonly name: string;
	readonly mode: ProjectMode;
}

export interface FocusPointer {
	readonly nodeId?: string;
	readonly todoId?: string;
}

export interface KeyInfo {
	readonly planState: PlanState;
	readonly currentPlan: string | null;
	readonly keyResult?: string;
	readonly nextStep?: string;
	readonly sourceScope?: string;
	readonly proofTarget?: string;
	readonly verifyTarget?: string;
	readonly targetVenue?: string;
}

export interface Artifact {
	readonly kind: ArtifactKind;
	readonly path: string;
	readonly label?: string;
}

export interface EvidenceRef {
	readonly kind: EvidenceKind;
	readonly ref: string;
}

export interface NodeResult {
	readonly id: string;
	readonly summary: string;
	readonly status: ResultStatus;
	readonly refs: readonly string[];
}

export interface AiUnderstanding {
	readonly refs?: readonly string[];
	readonly summary: string;
	readonly updatedAt: string;
}

export interface WorkflowNode {
	readonly id: string;
	readonly kind: NodeKind;
	readonly status: NodeStatus;
	readonly title: string;
	readonly oneLine: string;
	readonly keyInfo: KeyInfo;
	readonly artifacts: readonly Artifact[];
	readonly evidenceRefs: readonly EvidenceRef[];
	readonly results: readonly NodeResult[];
	readonly aiUnderstanding: AiUnderstanding;
}

export interface WorkflowEdge {
	readonly from: string;
	readonly to: string;
	readonly kind: EdgeKind;
}

export interface WorkflowGraph {
	readonly nodes: readonly WorkflowNode[];
	readonly edges: readonly WorkflowEdge[];
}

export interface TodoItem {
	readonly id: string;
	readonly nodeId?: string;
	readonly text: string;
	readonly status: TodoStatus;
	readonly refs?: readonly string[];
}

export interface OpenQuestion {
	readonly id: string;
	readonly nodeId?: string;
	readonly text: string;
	readonly status: QuestionStatus;
	readonly reason?: string;
	readonly refs?: readonly string[];
}

export interface AiResponse {
	readonly text: string;
	readonly at: string;
	readonly refs?: readonly string[];
}

export interface HumanReminderNote {
	readonly id: string;
	readonly text: string;
	readonly createdAt: string;
}

export interface HumanReminder {
	readonly id: string;
	readonly nodeId?: string;
	readonly targetRef?: string;
	readonly text: string;
	readonly humanNotes: readonly HumanReminderNote[];
	readonly status: ReminderStatus;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly resolvedAt?: string;
	readonly aiResponse?: AiResponse;
}

export interface SynthesisSection {
	readonly summary: string;
	readonly refs: readonly string[];
}

export interface SelectedResult {
	readonly nodeId: string;
	readonly resultId: string;
}

export interface ActiveDecision {
	readonly id: string;
	readonly summary: string;
	readonly nodeId?: string;
	readonly refs: readonly string[];
}

export interface SynthesisNote {
	readonly summary: string;
	readonly nodeId?: string;
	readonly refs: readonly string[];
}

export interface CurrentSynthesis {
	readonly method: SynthesisSection;
	readonly code: SynthesisSection;
	readonly data: SynthesisSection;
	readonly selectedResults: readonly SelectedResult[];
	readonly activeDecisions: readonly ActiveDecision[];
	readonly limitsAndOpen: readonly SynthesisNote[];
	readonly negativeResults: readonly SynthesisNote[];
}

export interface RecentActivity {
	readonly at: string;
	readonly nodeId?: string;
	readonly kind: ActivityKind;
	readonly summary: string;
	readonly ref?: string;
}

export type StateHash = string;

export interface PgStateV1 {
	readonly schemaVersion: typeof PG_STATE_SCHEMA_VERSION;
	readonly updatedAt: string;
	readonly project: ProjectInfo;
	readonly focus: FocusPointer | null;
	readonly workflow: WorkflowGraph;
	readonly todos: readonly TodoItem[];
	readonly openQuestions: readonly OpenQuestion[];
	readonly humanReminders: readonly HumanReminder[];
	readonly currentSynthesis: CurrentSynthesis;
	readonly recentActivity: readonly RecentActivity[];
}
export interface StateValidationError {
	readonly code: string;
	readonly path: string;
	readonly message: string;
}

export type StateValidationResult =
	| { readonly ok: true; readonly state: PgStateV1 }
	| { readonly ok: false; readonly errors: readonly StateValidationError[] };
