// Pure validator for the frozen pg-state-1 workflow state format.

import {
	ACTIVITY_KINDS,
	ARTIFACT_KINDS,
	DECISION_ID_PATTERN,
	EDGE_KINDS,
	EVIDENCE_KINDS,
	HUMAN_NOTE_ID_PATTERN,
	ISO_DATE_TIME_PATTERN,
	KIND_SPECIFIC_KEY_INFO_FIELDS,
	NODE_ID_PATTERN,
	NODE_KINDS,
	NODE_STATUSES,
	PG_STATE_LIMITS,
	PG_STATE_SCHEMA_VERSION,
	type PgStateV1,
	PLAN_ID_PATTERN,
	PLAN_STATES,
	PROJECT_MODES,
	QUESTION_ID_PATTERN,
	QUESTION_STATUSES,
	RELATIVE_PATH_PATTERN,
	REMINDER_ID_PATTERN,
	REMINDER_STATUSES,
	RESULT_ID_PATTERN,
	RESULT_REF_PATTERN,
	RESULT_STATUSES,
	type StateValidationError,
	type StateValidationResult,
	TODO_ID_PATTERN,
	TODO_STATUSES,
	URL_REF_PATTERN,
} from "../contracts/state.ts";

const MAX_ERRORS = 200;

const TOP_LEVEL_FIELDS = [
	"schemaVersion",
	"updatedAt",
	"project",
	"focus",
	"workflow",
	"todos",
	"openQuestions",
	"humanReminders",
	"currentSynthesis",
	"recentActivity",
] as const;

const NODE_FIELDS = [
	"id",
	"kind",
	"status",
	"title",
	"oneLine",
	"keyInfo",
	"artifacts",
	"evidenceRefs",
	"results",
	"aiUnderstanding",
] as const;

const KEY_INFO_SHARED_FIELDS = ["planState", "currentPlan", "keyResult", "nextStep"] as const;

const RESULT_FIELDS = ["id", "summary", "status", "refs"] as const;

const AI_UNDERSTANDING_FIELDS = ["summary", "updatedAt"] as const;

const EDGE_FIELDS = ["from", "to", "kind"] as const;

const HUMAN_NOTE_FIELDS = ["id", "text", "createdAt"] as const;

const SYNTHESIS_FIELDS = [
	"method",
	"code",
	"data",
	"selectedResults",
	"activeDecisions",
	"limitsAndOpen",
	"negativeResults",
] as const;

const SYNTHESIS_SECTION_FIELDS = ["summary", "refs"] as const;

const SELECTED_RESULT_FIELDS = ["nodeId", "resultId"] as const;

const NON_WHITESPACE_PATTERN = /\S/;

interface StringRule {
	readonly min?: number;
	readonly max?: number;
	readonly pattern?: RegExp;
	readonly nonWhitespace?: boolean;
}

const ERROR_CATEGORIES: Readonly<Record<string, string>> = {
	STATE_INVALID_TYPE: "STATE_SCHEMA_INVALID",
	STATE_INVALID_VALUE: "STATE_SCHEMA_INVALID",
	STATE_MISSING_FIELD: "STATE_SCHEMA_INVALID",
	STATE_UNKNOWN_FIELD: "STATE_SCHEMA_INVALID",
	STATE_PATTERN_MISMATCH: "STATE_SCHEMA_INVALID",
	STATE_OUT_OF_RANGE: "STATE_LIMIT_EXCEEDED",
	STATE_DANGLING_REFERENCE: "STATE_DANGLING_REF",
	STATE_INCONSISTENT_FIELD: "STATE_INVARIANT_VIOLATION",
	STATE_UNSUPPORTED_VERSION: "STATE_VERSION_UNSUPPORTED",
	STATE_TOO_MANY_ERRORS: "STATE_SCHEMA_INVALID",
};

class ErrorCollector {
	readonly errors: StateValidationError[] = [];
	private truncated = false;

	add(code: string, path: string, message: string): void {
		if (this.errors.length >= MAX_ERRORS) {
			if (!this.truncated) {
				this.truncated = true;
				this.errors.push({ code: "STATE_SCHEMA_INVALID", path: "", message: "validation error limit reached" });
			}
			return;
		}
		const category = ERROR_CATEGORIES[code] ?? (code.startsWith("STATE_") ? code : "STATE_SCHEMA_INVALID");
		this.errors.push({ code: category, path, message });
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkObject(value: unknown, path: string, errors: ErrorCollector): Record<string, unknown> | undefined {
	if (!isRecord(value)) {
		errors.add("STATE_INVALID_TYPE", path, "expected object");
		return undefined;
	}
	return value;
}

function checkExactKeys(
	value: Record<string, unknown>,
	path: string,
	required: readonly string[],
	optional: readonly string[],
	errors: ErrorCollector,
): void {
	for (const key of required) {
		if (!Object.hasOwn(value, key)) {
			errors.add("STATE_MISSING_FIELD", path ? `${path}.${key}` : key, "required field missing");
		}
	}
	const allowed = new Set([...required, ...optional]);
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			errors.add("STATE_UNKNOWN_FIELD", path ? `${path}.${key}` : key, "unknown field not allowed");
		}
	}
}

function codePointLength(value: string): number {
	let count = 0;
	for (const _ of value) count += 1;
	return count;
}

function checkString(value: unknown, path: string, rule: StringRule, errors: ErrorCollector): string | undefined {
	if (typeof value !== "string") {
		errors.add("STATE_INVALID_TYPE", path, "expected string");
		return undefined;
	}
	const length = codePointLength(value);
	if (rule.min !== undefined && length < rule.min) {
		errors.add("STATE_SCHEMA_INVALID", path, `string shorter than ${rule.min}`);
	}
	if (rule.max !== undefined && length > rule.max) {
		errors.add("STATE_OUT_OF_RANGE", path, `string longer than ${rule.max}`);
	}
	if (rule.nonWhitespace && !NON_WHITESPACE_PATTERN.test(value)) {
		errors.add("STATE_INVALID_VALUE", path, "string must contain a non-whitespace character");
	}
	if (rule.pattern && !rule.pattern.test(value)) {
		errors.add("STATE_PATTERN_MISMATCH", path, "string does not match required pattern");
	}
	return value;
}

function checkEnum(
	value: unknown,
	path: string,
	values: readonly string[],
	errors: ErrorCollector,
): string | undefined {
	const result = checkString(value, path, {}, errors);
	if (result === undefined) return undefined;
	if (!values.includes(result)) {
		errors.add("STATE_INVALID_VALUE", path, `expected one of: ${values.join(", ")}`);
	}
	return result;
}

const ISO_CAPTURE_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function isValidCalendarDateTime(value: string): boolean {
	const match = ISO_CAPTURE_PATTERN.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	if (month < 1 || month > 12) return false;
	const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	if (day < 1 || day > days[month - 1]) return false;
	if (hour > 23 || minute > 59 || second > 59) return false;
	if (match[8] !== undefined) {
		const offsetHour = Number(match[8]);
		const offsetMinute = Number(match[9]);
		if (offsetHour > 23 || offsetMinute > 59) return false;
	}
	return true;
}

function checkIsoDateTime(value: unknown, path: string, errors: ErrorCollector): string | undefined {
	const text = checkString(value, path, { pattern: ISO_DATE_TIME_PATTERN }, errors);
	if (text !== undefined && ISO_DATE_TIME_PATTERN.test(text) && !isValidCalendarDateTime(text)) {
		errors.add("STATE_INVALID_VALUE", path, "invalid calendar date/time");
	}
	return text;
}

function checkPatternString(
	value: unknown,
	path: string,
	pattern: RegExp,
	errors: ErrorCollector,
	maxLength?: number,
	nonWhitespace = false,
): string | undefined {
	const rule: StringRule = { pattern };
	if (maxLength !== undefined) Object.assign(rule, { max: maxLength });
	if (nonWhitespace) Object.assign(rule, { nonWhitespace: true });
	return checkString(value, path, rule, errors);
}

function checkArray(
	value: unknown,
	path: string,
	maxItems: number,
	errors: ErrorCollector,
): readonly unknown[] | undefined {
	if (!Array.isArray(value)) {
		errors.add("STATE_INVALID_TYPE", path, "expected array");
		return undefined;
	}
	if (value.length > maxItems) {
		errors.add("STATE_OUT_OF_RANGE", path, `array longer than ${maxItems}`);
	}
	return value;
}

function checkRelativePath(value: unknown, path: string, errors: ErrorCollector): string | undefined {
	return checkString(
		value,
		path,
		{
			min: 1,
			max: PG_STATE_LIMITS.relativePathLength,
			pattern: RELATIVE_PATH_PATTERN,
		},
		errors,
	);
}

function checkUrlRef(value: unknown, path: string, errors: ErrorCollector): string | undefined {
	return checkString(value, path, { min: 1, max: PG_STATE_LIMITS.urlRefLength, pattern: URL_REF_PATTERN }, errors);
}

function checkRefString(value: unknown, path: string, errors: ErrorCollector): string | undefined {
	if (typeof value !== "string") {
		errors.add("STATE_INVALID_TYPE", path, "expected string");
		return undefined;
	}
	const isRelative = RELATIVE_PATH_PATTERN.test(value);
	const isResultRef = RESULT_REF_PATTERN.test(value);
	const isUrl = URL_REF_PATTERN.test(value);
	if (!isRelative && !isResultRef && !isUrl) {
		errors.add("STATE_PATTERN_MISMATCH", path, "expected relative path, result reference, or http(s) URL");
		return value;
	}
	if (isUrl && codePointLength(value) > PG_STATE_LIMITS.urlRefLength) {
		errors.add("STATE_OUT_OF_RANGE", path, `string longer than ${PG_STATE_LIMITS.urlRefLength}`);
	}
	if (!isUrl && codePointLength(value) > PG_STATE_LIMITS.relativePathLength) {
		errors.add("STATE_OUT_OF_RANGE", path, `string longer than ${PG_STATE_LIMITS.relativePathLength}`);
	}
	return value;
}

// A merge may cite other source locators in CONTEXT. Only retain valid State pointers here.
export function savedRefs(refs: readonly string[]): string[] {
	return [...new Set(refs)]
		.filter((ref) => {
			const errors = new ErrorCollector();
			checkRefString(ref, "ref", errors);
			return !errors.errors.length;
		})
		.slice(0, PG_STATE_LIMITS.refsPerItem);
}
function checkRefArray(
	value: unknown,
	path: string,
	maxItems: number,
	errors: ErrorCollector,
): readonly string[] | undefined {
	const items = checkArray(value, path, maxItems, errors);
	if (!items) return undefined;
	const seen = new Set<string>();
	const refs: string[] = [];
	items.forEach((item, index) => {
		const ref = checkRefString(item, `${path}.${index}`, errors);
		if (ref === undefined) return;
		if (seen.has(ref)) {
			errors.add("STATE_DUPLICATE_ID", `${path}.${index}`, "duplicate reference");
		}
		seen.add(ref);
		refs.push(ref);
	});
	return refs;
}

function validateProject(value: unknown, path: string, errors: ErrorCollector): void {
	const project = checkObject(value, path, errors);
	if (!project) return;
	checkExactKeys(project, path, ["name", "mode"], ["aiUnderstanding"], errors);
	if (Object.hasOwn(project, "aiUnderstanding"))
		validateAiUnderstanding(project.aiUnderstanding, path + ".aiUnderstanding", errors);
	if (Object.hasOwn(project, "name")) {
		checkString(
			project.name,
			`${path}.name`,
			{ min: 1, max: PG_STATE_LIMITS.projectNameLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(project, "mode")) {
		checkEnum(project.mode, `${path}.mode`, PROJECT_MODES, errors);
	}
}

function validateFocus(value: unknown, path: string, errors: ErrorCollector): void {
	if (value === null) return;
	const focus = checkObject(value, path, errors);
	if (!focus) return;
	checkExactKeys(focus, path, [], ["nodeId", "todoId"], errors);
	if (!Object.hasOwn(focus, "nodeId") && !Object.hasOwn(focus, "todoId")) {
		errors.add("STATE_MISSING_FIELD", path, "focus must contain nodeId or todoId");
	}
	if (Object.hasOwn(focus, "nodeId")) {
		checkPatternString(focus.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	}
	if (Object.hasOwn(focus, "todoId")) {
		checkPatternString(focus.todoId, `${path}.todoId`, TODO_ID_PATTERN, errors);
	}
}

function validateKeyInfo(value: unknown, path: string, kind: unknown, errors: ErrorCollector): void {
	const keyInfo = checkObject(value, path, errors);
	if (!keyInfo) return;
	const kindField =
		typeof kind === "string" && Object.hasOwn(KIND_SPECIFIC_KEY_INFO_FIELDS, kind)
			? KIND_SPECIFIC_KEY_INFO_FIELDS[kind as keyof typeof KIND_SPECIFIC_KEY_INFO_FIELDS]
			: undefined;
	const allowed = kindField ? [...KEY_INFO_SHARED_FIELDS, kindField] : [...KEY_INFO_SHARED_FIELDS];
	const required: string[] = ["planState", "currentPlan"];
	checkExactKeys(
		keyInfo,
		path,
		required,
		allowed.filter((key) => !required.includes(key)),
		errors,
	);

	let planState: string | undefined;
	if (Object.hasOwn(keyInfo, "planState")) {
		planState = checkEnum(keyInfo.planState, `${path}.planState`, PLAN_STATES, errors);
	}
	if (Object.hasOwn(keyInfo, "currentPlan")) {
		if (keyInfo.currentPlan === null) {
			if (planState !== undefined && planState !== "none") {
				errors.add(
					"STATE_SCHEMA_INVALID",
					`${path}.currentPlan`,
					"currentPlan must not be null when planState is not none",
				);
			}
		} else {
			checkPatternString(keyInfo.currentPlan, `${path}.currentPlan`, PLAN_ID_PATTERN, errors);
			if (planState === "none") {
				errors.add(
					"STATE_SCHEMA_INVALID",
					`${path}.currentPlan`,
					"currentPlan must be null when planState is none",
				);
			}
		}
	}
	if (Object.hasOwn(keyInfo, "keyResult")) {
		checkString(
			keyInfo.keyResult,
			`${path}.keyResult`,
			{ min: 1, max: PG_STATE_LIMITS.keyInfoTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(keyInfo, "nextStep")) {
		checkString(
			keyInfo.nextStep,
			`${path}.nextStep`,
			{ min: 1, max: PG_STATE_LIMITS.keyInfoTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (kindField && Object.hasOwn(keyInfo, kindField)) {
		const max =
			kindField === "targetVenue" ? PG_STATE_LIMITS.targetVenueLength : PG_STATE_LIMITS.kindKeyInfoTextLength;
		checkString(keyInfo[kindField], `${path}.${kindField}`, { min: 1, max, nonWhitespace: true }, errors);
	}
}

function validateArtifact(value: unknown, path: string, errors: ErrorCollector): void {
	const artifact = checkObject(value, path, errors);
	if (!artifact) return;
	checkExactKeys(artifact, path, ["kind", "path"], ["label"], errors);
	if (Object.hasOwn(artifact, "kind")) checkEnum(artifact.kind, `${path}.kind`, ARTIFACT_KINDS, errors);
	if (Object.hasOwn(artifact, "path")) checkRelativePath(artifact.path, `${path}.path`, errors);
	if (Object.hasOwn(artifact, "label")) {
		checkString(
			artifact.label,
			`${path}.label`,
			{ min: 1, max: PG_STATE_LIMITS.artifactLabelLength, nonWhitespace: true },
			errors,
		);
	}
}

function validateEvidenceRef(value: unknown, path: string, errors: ErrorCollector): void {
	const evidence = checkObject(value, path, errors);
	if (!evidence) return;
	checkExactKeys(evidence, path, ["kind", "ref"], [], errors);
	const kind = Object.hasOwn(evidence, "kind")
		? checkEnum(evidence.kind, `${path}.kind`, EVIDENCE_KINDS, errors)
		: undefined;
	if (!Object.hasOwn(evidence, "ref")) return;
	if (kind === "result") {
		checkPatternString(evidence.ref, `${path}.ref`, RESULT_REF_PATTERN, errors);
	} else if (kind === "url") {
		checkUrlRef(evidence.ref, `${path}.ref`, errors);
	} else if (kind === "file" || kind === "summary" || kind === "archive") {
		checkRelativePath(evidence.ref, `${path}.ref`, errors);
	} else {
		checkRefString(evidence.ref, `${path}.ref`, errors);
	}
}

function validateResult(value: unknown, path: string, errors: ErrorCollector): void {
	const result = checkObject(value, path, errors);
	if (!result) return;
	checkExactKeys(result, path, RESULT_FIELDS, [], errors);
	if (Object.hasOwn(result, "id")) checkPatternString(result.id, `${path}.id`, RESULT_ID_PATTERN, errors);
	if (Object.hasOwn(result, "summary")) {
		checkString(
			result.summary,
			`${path}.summary`,
			{ min: 1, max: PG_STATE_LIMITS.resultSummaryLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(result, "status")) checkEnum(result.status, `${path}.status`, RESULT_STATUSES, errors);
	if (Object.hasOwn(result, "refs")) checkRefArray(result.refs, `${path}.refs`, PG_STATE_LIMITS.refsPerItem, errors);
}

function validateAiUnderstanding(value: unknown, path: string, errors: ErrorCollector): void {
	const understanding = checkObject(value, path, errors);
	if (!understanding) return;
	checkExactKeys(understanding, path, AI_UNDERSTANDING_FIELDS, ["refs"], errors);
	if (Object.hasOwn(understanding, "refs"))
		checkRefArray(understanding.refs, path + ".refs", PG_STATE_LIMITS.refsPerItem, errors);
	if (Object.hasOwn(understanding, "summary")) {
		checkString(
			understanding.summary,
			`${path}.summary`,
			{ min: 1, max: PG_STATE_LIMITS.aiUnderstandingLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(understanding, "updatedAt"))
		checkIsoDateTime(understanding.updatedAt, `${path}.updatedAt`, errors);
}

function validateNode(value: unknown, path: string, errors: ErrorCollector): void {
	const node = checkObject(value, path, errors);
	if (!node) return;
	checkExactKeys(node, path, NODE_FIELDS, [], errors);
	if (Object.hasOwn(node, "id")) checkPatternString(node.id, `${path}.id`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(node, "kind")) checkEnum(node.kind, `${path}.kind`, NODE_KINDS, errors);
	if (Object.hasOwn(node, "status")) checkEnum(node.status, `${path}.status`, NODE_STATUSES, errors);
	if (Object.hasOwn(node, "title")) {
		checkString(
			node.title,
			`${path}.title`,
			{ min: 1, max: PG_STATE_LIMITS.nodeTitleLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(node, "oneLine")) {
		checkString(
			node.oneLine,
			`${path}.oneLine`,
			{ min: 1, max: PG_STATE_LIMITS.oneLineLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(node, "keyInfo")) validateKeyInfo(node.keyInfo, `${path}.keyInfo`, node.kind, errors);
	if (Object.hasOwn(node, "artifacts")) {
		const artifacts = checkArray(node.artifacts, `${path}.artifacts`, PG_STATE_LIMITS.artifactsPerNode, errors);
		artifacts?.forEach((item, index) => {
			validateArtifact(item, `${path}.artifacts.${index}`, errors);
		});
	}
	if (Object.hasOwn(node, "evidenceRefs")) {
		const evidenceRefs = checkArray(
			node.evidenceRefs,
			`${path}.evidenceRefs`,
			PG_STATE_LIMITS.evidenceRefsPerNode,
			errors,
		);
		evidenceRefs?.forEach((item, index) => {
			validateEvidenceRef(item, `${path}.evidenceRefs.${index}`, errors);
		});
	}
	if (Object.hasOwn(node, "results")) {
		const results = checkArray(node.results, `${path}.results`, PG_STATE_LIMITS.resultsPerNode, errors);
		results?.forEach((item, index) => {
			validateResult(item, `${path}.results.${index}`, errors);
		});
	}
	if (Object.hasOwn(node, "aiUnderstanding")) {
		validateAiUnderstanding(node.aiUnderstanding, `${path}.aiUnderstanding`, errors);
	}
}

function validateEdge(value: unknown, path: string, errors: ErrorCollector): void {
	const edge = checkObject(value, path, errors);
	if (!edge) return;
	checkExactKeys(edge, path, EDGE_FIELDS, [], errors);
	if (Object.hasOwn(edge, "from")) checkPatternString(edge.from, `${path}.from`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(edge, "to")) checkPatternString(edge.to, `${path}.to`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(edge, "kind")) checkEnum(edge.kind, `${path}.kind`, EDGE_KINDS, errors);
}

function validateWorkflow(value: unknown, path: string, errors: ErrorCollector): void {
	const workflow = checkObject(value, path, errors);
	if (!workflow) return;
	checkExactKeys(workflow, path, ["nodes", "edges"], [], errors);
	if (Object.hasOwn(workflow, "nodes")) {
		const nodes = checkArray(workflow.nodes, `${path}.nodes`, PG_STATE_LIMITS.nodes, errors);
		nodes?.forEach((item, index) => {
			validateNode(item, `${path}.nodes.${index}`, errors);
		});
	}
	if (Object.hasOwn(workflow, "edges")) {
		const edges = checkArray(workflow.edges, `${path}.edges`, PG_STATE_LIMITS.edges, errors);
		edges?.forEach((item, index) => {
			validateEdge(item, `${path}.edges.${index}`, errors);
		});
	}
}

function validateTodo(value: unknown, path: string, errors: ErrorCollector): void {
	const todo = checkObject(value, path, errors);
	if (!todo) return;
	checkExactKeys(todo, path, ["id", "text", "status"], ["nodeId", "refs"], errors);
	if (Object.hasOwn(todo, "refs")) checkRefArray(todo.refs, path + ".refs", PG_STATE_LIMITS.refsPerItem, errors);
	if (Object.hasOwn(todo, "id")) checkPatternString(todo.id, `${path}.id`, TODO_ID_PATTERN, errors);
	if (Object.hasOwn(todo, "nodeId")) checkPatternString(todo.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(todo, "text")) {
		checkString(
			todo.text,
			`${path}.text`,
			{ min: 1, max: PG_STATE_LIMITS.todoTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(todo, "status")) checkEnum(todo.status, `${path}.status`, TODO_STATUSES, errors);
}

function validateOpenQuestion(value: unknown, path: string, errors: ErrorCollector): void {
	const question = checkObject(value, path, errors);
	if (!question) return;
	checkExactKeys(question, path, ["id", "text", "status"], ["nodeId", "refs", "reason"], errors);
	if (Object.hasOwn(question, "reason"))
		checkString(question.reason, path + ".reason", { min: 1, max: 1000, nonWhitespace: true }, errors);
	if (Object.hasOwn(question, "refs"))
		checkRefArray(question.refs, path + ".refs", PG_STATE_LIMITS.refsPerItem, errors);
	if (Object.hasOwn(question, "id")) checkPatternString(question.id, `${path}.id`, QUESTION_ID_PATTERN, errors);
	if (Object.hasOwn(question, "nodeId"))
		checkPatternString(question.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(question, "text")) {
		checkString(
			question.text,
			`${path}.text`,
			{ min: 1, max: PG_STATE_LIMITS.questionTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(question, "status")) checkEnum(question.status, `${path}.status`, QUESTION_STATUSES, errors);
}

function validateAiResponse(value: unknown, path: string, errors: ErrorCollector): void {
	const response = checkObject(value, path, errors);
	if (!response) return;
	checkExactKeys(response, path, ["text", "at"], ["refs"], errors);
	if (Object.hasOwn(response, "text")) {
		checkString(
			response.text,
			`${path}.text`,
			{ min: 1, max: PG_STATE_LIMITS.aiResponseTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(response, "at")) checkIsoDateTime(response.at, `${path}.at`, errors);
	if (Object.hasOwn(response, "refs"))
		checkRefArray(response.refs, `${path}.refs`, PG_STATE_LIMITS.aiResponseRefs, errors);
}

function validateHumanNote(value: unknown, path: string, reminderId: string | undefined, errors: ErrorCollector): void {
	const note = checkObject(value, path, errors);
	if (!note) return;
	checkExactKeys(note, path, HUMAN_NOTE_FIELDS, [], errors);
	const id = Object.hasOwn(note, "id")
		? checkPatternString(note.id, `${path}.id`, HUMAN_NOTE_ID_PATTERN, errors)
		: undefined;
	if (id !== undefined && reminderId !== undefined && !id.startsWith(`${reminderId}-`)) {
		errors.add("STATE_INCONSISTENT_FIELD", `${path}.id`, `human note id must start with ${reminderId}-`);
	}
	if (Object.hasOwn(note, "text")) {
		checkString(
			note.text,
			`${path}.text`,
			{ min: 1, max: PG_STATE_LIMITS.humanNoteTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(note, "createdAt")) checkIsoDateTime(note.createdAt, `${path}.createdAt`, errors);
}

function validateReminder(value: unknown, path: string, errors: ErrorCollector): void {
	const reminder = checkObject(value, path, errors);
	if (!reminder) return;
	checkExactKeys(
		reminder,
		path,
		["id", "text", "humanNotes", "status", "createdAt", "updatedAt"],
		["nodeId", "targetRef", "resolvedAt", "aiResponse"],
		errors,
	);
	const reminderId = Object.hasOwn(reminder, "id")
		? checkPatternString(reminder.id, `${path}.id`, REMINDER_ID_PATTERN, errors)
		: undefined;
	if (Object.hasOwn(reminder, "nodeId"))
		checkPatternString(reminder.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(reminder, "targetRef")) checkRefString(reminder.targetRef, `${path}.targetRef`, errors);
	if (Object.hasOwn(reminder, "text")) {
		checkString(
			reminder.text,
			`${path}.text`,
			{ min: 1, max: PG_STATE_LIMITS.reminderTextLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(reminder, "humanNotes")) {
		const notes = checkArray(
			reminder.humanNotes,
			`${path}.humanNotes`,
			PG_STATE_LIMITS.humanNotesPerReminder,
			errors,
		);
		notes?.forEach((item, index) => {
			validateHumanNote(item, `${path}.humanNotes.${index}`, reminderId, errors);
		});
	}
	const status = Object.hasOwn(reminder, "status")
		? checkEnum(reminder.status, `${path}.status`, REMINDER_STATUSES, errors)
		: undefined;
	if (Object.hasOwn(reminder, "createdAt")) checkIsoDateTime(reminder.createdAt, `${path}.createdAt`, errors);
	if (Object.hasOwn(reminder, "updatedAt")) checkIsoDateTime(reminder.updatedAt, `${path}.updatedAt`, errors);
	if (Object.hasOwn(reminder, "resolvedAt")) checkIsoDateTime(reminder.resolvedAt, `${path}.resolvedAt`, errors);
	if (Object.hasOwn(reminder, "aiResponse")) validateAiResponse(reminder.aiResponse, `${path}.aiResponse`, errors);
	if (status === "resolved") {
		if (!Object.hasOwn(reminder, "resolvedAt")) {
			errors.add("STATE_MISSING_FIELD", `${path}.resolvedAt`, "resolved reminder requires resolvedAt");
		}
	} else if (status === "acknowledged") {
		if (!Object.hasOwn(reminder, "aiResponse")) {
			errors.add("STATE_MISSING_FIELD", `${path}.aiResponse`, "acknowledged reminder requires aiResponse");
		}
		if (Object.hasOwn(reminder, "resolvedAt")) {
			errors.add("STATE_UNKNOWN_FIELD", `${path}.resolvedAt`, "resolvedAt is only allowed for resolved reminders");
		}
	} else if (status === "open") {
		if (Object.hasOwn(reminder, "aiResponse")) {
			errors.add("STATE_UNKNOWN_FIELD", `${path}.aiResponse`, "open reminder must not carry aiResponse");
		}
		if (Object.hasOwn(reminder, "resolvedAt")) {
			errors.add("STATE_UNKNOWN_FIELD", `${path}.resolvedAt`, "resolvedAt is only allowed for resolved reminders");
		}
	}
}

function validateSynthesisSection(value: unknown, path: string, errors: ErrorCollector): void {
	const section = checkObject(value, path, errors);
	if (!section) return;
	checkExactKeys(section, path, SYNTHESIS_SECTION_FIELDS, [], errors);
	if (Object.hasOwn(section, "summary")) {
		checkString(section.summary, `${path}.summary`, { min: 0, max: PG_STATE_LIMITS.synthesisSectionLength }, errors);
	}
	if (Object.hasOwn(section, "refs")) checkRefArray(section.refs, `${path}.refs`, PG_STATE_LIMITS.refsPerItem, errors);
}

function validateSelectedResult(value: unknown, path: string, errors: ErrorCollector): void {
	const selected = checkObject(value, path, errors);
	if (!selected) return;
	checkExactKeys(selected, path, SELECTED_RESULT_FIELDS, [], errors);
	if (Object.hasOwn(selected, "nodeId"))
		checkPatternString(selected.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(selected, "resultId"))
		checkPatternString(selected.resultId, `${path}.resultId`, RESULT_ID_PATTERN, errors);
}

function validateActiveDecision(value: unknown, path: string, errors: ErrorCollector): void {
	const decision = checkObject(value, path, errors);
	if (!decision) return;
	checkExactKeys(decision, path, ["id", "summary", "refs"], ["nodeId"], errors);
	if (Object.hasOwn(decision, "id")) checkPatternString(decision.id, `${path}.id`, DECISION_ID_PATTERN, errors);
	if (Object.hasOwn(decision, "summary")) {
		checkString(
			decision.summary,
			`${path}.summary`,
			{ min: 1, max: PG_STATE_LIMITS.synthesisNoteLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(decision, "nodeId"))
		checkPatternString(decision.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(decision, "refs"))
		checkRefArray(decision.refs, `${path}.refs`, PG_STATE_LIMITS.refsPerItem, errors);
}

function validateSynthesisNote(value: unknown, path: string, errors: ErrorCollector): void {
	const note = checkObject(value, path, errors);
	if (!note) return;
	checkExactKeys(note, path, ["summary", "refs"], ["nodeId"], errors);
	if (Object.hasOwn(note, "summary")) {
		checkString(
			note.summary,
			`${path}.summary`,
			{ min: 1, max: PG_STATE_LIMITS.synthesisNoteLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(note, "nodeId")) checkPatternString(note.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(note, "refs")) checkRefArray(note.refs, `${path}.refs`, PG_STATE_LIMITS.refsPerItem, errors);
}

function validateCurrentSynthesis(value: unknown, path: string, errors: ErrorCollector): void {
	const synthesis = checkObject(value, path, errors);
	if (!synthesis) return;
	checkExactKeys(synthesis, path, SYNTHESIS_FIELDS, [], errors);
	for (const key of ["method", "code", "data"] as const) {
		if (Object.hasOwn(synthesis, key)) validateSynthesisSection(synthesis[key], `${path}.${key}`, errors);
	}
	if (Object.hasOwn(synthesis, "selectedResults")) {
		const selected = checkArray(
			synthesis.selectedResults,
			`${path}.selectedResults`,
			PG_STATE_LIMITS.selectedResults,
			errors,
		);
		selected?.forEach((item, index) => {
			validateSelectedResult(item, `${path}.selectedResults.${index}`, errors);
		});
	}
	if (Object.hasOwn(synthesis, "activeDecisions")) {
		const decisions = checkArray(
			synthesis.activeDecisions,
			`${path}.activeDecisions`,
			PG_STATE_LIMITS.activeDecisions,
			errors,
		);
		decisions?.forEach((item, index) => {
			validateActiveDecision(item, `${path}.activeDecisions.${index}`, errors);
		});
	}
	if (Object.hasOwn(synthesis, "limitsAndOpen")) {
		const limits = checkArray(
			synthesis.limitsAndOpen,
			`${path}.limitsAndOpen`,
			PG_STATE_LIMITS.limitsAndOpen,
			errors,
		);
		limits?.forEach((item, index) => {
			validateSynthesisNote(item, `${path}.limitsAndOpen.${index}`, errors);
		});
	}
	if (Object.hasOwn(synthesis, "negativeResults")) {
		const negative = checkArray(
			synthesis.negativeResults,
			`${path}.negativeResults`,
			PG_STATE_LIMITS.negativeResults,
			errors,
		);
		negative?.forEach((item, index) => {
			validateSynthesisNote(item, `${path}.negativeResults.${index}`, errors);
		});
	}
}

function validateActivity(value: unknown, path: string, errors: ErrorCollector): void {
	const activity = checkObject(value, path, errors);
	if (!activity) return;
	checkExactKeys(activity, path, ["at", "kind", "summary"], ["nodeId", "ref"], errors);
	if (Object.hasOwn(activity, "at")) checkIsoDateTime(activity.at, `${path}.at`, errors);
	if (Object.hasOwn(activity, "nodeId"))
		checkPatternString(activity.nodeId, `${path}.nodeId`, NODE_ID_PATTERN, errors);
	if (Object.hasOwn(activity, "kind")) checkEnum(activity.kind, `${path}.kind`, ACTIVITY_KINDS, errors);
	if (Object.hasOwn(activity, "summary")) {
		checkString(
			activity.summary,
			`${path}.summary`,
			{ min: 1, max: PG_STATE_LIMITS.activitySummaryLength, nonWhitespace: true },
			errors,
		);
	}
	if (Object.hasOwn(activity, "ref")) checkRefString(activity.ref, `${path}.ref`, errors);
}

function validateStructure(input: unknown, errors: ErrorCollector): void {
	if (!isRecord(input)) {
		errors.add("STATE_PARSE_ERROR", "$", "expected top-level object");
		return;
	}
	const root = input;
	checkExactKeys(
		root,
		"$",
		TOP_LEVEL_FIELDS.filter((key) => key !== "schemaVersion"),
		["schemaVersion"],
		errors,
	);
	if (!Object.hasOwn(root, "schemaVersion") || typeof root.schemaVersion !== "string") {
		errors.add("STATE_UNSUPPORTED_VERSION", "$.schemaVersion", `expected ${PG_STATE_SCHEMA_VERSION}`);
	} else if (root.schemaVersion !== PG_STATE_SCHEMA_VERSION) {
		errors.add("STATE_UNSUPPORTED_VERSION", "$.schemaVersion", `expected ${PG_STATE_SCHEMA_VERSION}`);
	}
	if (Object.hasOwn(root, "updatedAt")) checkIsoDateTime(root.updatedAt, "$.updatedAt", errors);
	if (Object.hasOwn(root, "project")) validateProject(root.project, "$.project", errors);
	if (Object.hasOwn(root, "focus")) validateFocus(root.focus, "$.focus", errors);
	if (Object.hasOwn(root, "workflow")) validateWorkflow(root.workflow, "$.workflow", errors);
	if (Object.hasOwn(root, "todos")) {
		const todos = checkArray(root.todos, "$.todos", PG_STATE_LIMITS.todos, errors);
		todos?.forEach((item, index) => {
			validateTodo(item, `$.todos.${index}`, errors);
		});
	}
	if (Object.hasOwn(root, "openQuestions")) {
		const questions = checkArray(root.openQuestions, "$.openQuestions", PG_STATE_LIMITS.openQuestions, errors);
		questions?.forEach((item, index) => {
			validateOpenQuestion(item, `$.openQuestions.${index}`, errors);
		});
	}
	if (Object.hasOwn(root, "humanReminders")) {
		const reminders = checkArray(root.humanReminders, "$.humanReminders", PG_STATE_LIMITS.humanReminders, errors);
		reminders?.forEach((item, index) => {
			validateReminder(item, `$.humanReminders.${index}`, errors);
		});
	}
	if (Object.hasOwn(root, "currentSynthesis"))
		validateCurrentSynthesis(root.currentSynthesis, "$.currentSynthesis", errors);
	if (Object.hasOwn(root, "recentActivity")) {
		const activity = checkArray(root.recentActivity, "$.recentActivity", PG_STATE_LIMITS.recentActivity, errors);
		activity?.forEach((item, index) => {
			validateActivity(item, `$.recentActivity.${index}`, errors);
		});
	}
}

function checkUniqueIds(items: readonly { readonly id: string }[], path: string, errors: ErrorCollector): void {
	const seen = new Set<string>();
	items.forEach((item, index) => {
		if (seen.has(item.id)) {
			errors.add("STATE_DUPLICATE_ID", `${path}.${index}.id`, `duplicate id ${item.id}`);
		}
		seen.add(item.id);
	});
}

function checkResultRefExists(
	ref: string,
	nodeResults: ReadonlyMap<string, ReadonlySet<string>>,
	path: string,
	errors: ErrorCollector,
): void {
	if (!RESULT_REF_PATTERN.test(ref)) return;
	const separator = ref.lastIndexOf(":");
	const nodeId = ref.slice(0, separator);
	const resultId = ref.slice(separator + 1);
	if (!nodeResults.get(nodeId)?.has(resultId)) {
		errors.add("STATE_DANGLING_REFERENCE", path, `unknown result reference ${ref}`);
	}
}

function checkRefsExist(
	refs: readonly string[] | undefined,
	nodeResults: ReadonlyMap<string, ReadonlySet<string>>,
	path: string,
	errors: ErrorCollector,
): void {
	if (!refs) return;
	refs.forEach((ref, index) => {
		checkResultRefExists(ref, nodeResults, `${path}.${index}`, errors);
	});
}

function checkTimestampOrder(
	value: string,
	min: string | undefined,
	max: string | undefined,
	path: string,
	errors: ErrorCollector,
): void {
	const timestamp = Date.parse(value);
	if (min !== undefined && timestamp < Date.parse(min)) {
		errors.add("STATE_INVARIANT_VIOLATION", path, "timestamp precedes lower bound");
	}
	if (max !== undefined && timestamp > Date.parse(max)) {
		errors.add("STATE_INVARIANT_VIOLATION", path, "timestamp exceeds upper bound");
	}
}

function checkEdges(state: PgStateV1, nodeIds: ReadonlySet<string>, errors: ErrorCollector): void {
	const seen = new Set<string>();
	const adjacency = new Map<string, string[]>();
	const indegree = new Map<string, number>();
	for (const id of nodeIds) {
		adjacency.set(id, []);
		indegree.set(id, 0);
	}
	state.workflow.edges.forEach((edge, index) => {
		if (!nodeIds.has(edge.from)) {
			errors.add("STATE_DANGLING_REFERENCE", `$.workflow.edges.${index}.from`, `unknown node ${edge.from}`);
		}
		if (!nodeIds.has(edge.to)) {
			errors.add("STATE_DANGLING_REFERENCE", `$.workflow.edges.${index}.to`, `unknown node ${edge.to}`);
		}
		if (edge.from === edge.to) {
			errors.add("STATE_INVARIANT_VIOLATION", `$.workflow.edges.${index}`, "self-loop edge is not allowed");
		}
		const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
		if (seen.has(key)) {
			errors.add("STATE_DUPLICATE_ID", `$.workflow.edges.${index}`, "duplicate edge");
		}
		seen.add(key);
		if (nodeIds.has(edge.from) && nodeIds.has(edge.to)) {
			adjacency.get(edge.from)?.push(edge.to);
			indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
		}
	});
	const queue: string[] = [];
	for (const [id, degree] of indegree) {
		if (degree === 0) queue.push(id);
	}
	let visited = 0;
	while (queue.length > 0) {
		const current = queue.shift() as string;
		visited += 1;
		for (const next of adjacency.get(current) ?? []) {
			const nextDegree = (indegree.get(next) ?? 0) - 1;
			indegree.set(next, nextDegree);
			if (nextDegree === 0) queue.push(next);
		}
	}
	if (visited !== nodeIds.size) {
		errors.add("STATE_INVARIANT_VIOLATION", "$.workflow.edges", "workflow edges must form a DAG (cycle detected)");
	}
}

function validateCrossReferences(state: PgStateV1, errors: ErrorCollector): void {
	const nodeIds = new Set<string>();
	const nodeResults = new Map<string, Set<string>>();
	state.workflow.nodes.forEach((node, index) => {
		if (nodeIds.has(node.id)) {
			errors.add("STATE_DUPLICATE_ID", `$.workflow.nodes.${index}.id`, `duplicate node id ${node.id}`);
		}
		nodeIds.add(node.id);
		const resultIds = new Set<string>();
		node.results.forEach((result, resultIndex) => {
			if (resultIds.has(result.id)) {
				errors.add(
					"STATE_DUPLICATE_ID",
					`$.workflow.nodes.${index}.results.${resultIndex}.id`,
					`duplicate result id ${result.id}`,
				);
			}
			resultIds.add(result.id);
		});
		nodeResults.set(node.id, resultIds);
	});

	state.workflow.nodes.forEach((node, index) => {
		checkTimestampOrder(
			node.aiUnderstanding.updatedAt,
			undefined,
			state.updatedAt,
			`$.workflow.nodes.${index}.aiUnderstanding.updatedAt`,
			errors,
		);
	});

	state.workflow.nodes.forEach((node, index) => {
		if (node.keyInfo.currentPlan !== null) {
			const prefix = `${node.id}-`;
			if (!node.keyInfo.currentPlan.startsWith(prefix)) {
				errors.add(
					"STATE_DANGLING_REFERENCE",
					`$.workflow.nodes.${index}.keyInfo.currentPlan`,
					`currentPlan must belong to node ${node.id}`,
				);
			}
		}
		node.evidenceRefs.forEach((evidence, evidenceIndex) => {
			if (evidence.kind === "result" || RESULT_REF_PATTERN.test(evidence.ref)) {
				checkResultRefExists(
					evidence.ref,
					nodeResults,
					`$.workflow.nodes.${index}.evidenceRefs.${evidenceIndex}.ref`,
					errors,
				);
			}
		});
		node.results.forEach((result, resultIndex) => {
			checkRefsExist(result.refs, nodeResults, `$.workflow.nodes.${index}.results.${resultIndex}.refs`, errors);
		});
	});

	checkEdges(state, nodeIds, errors);

	checkUniqueIds(state.todos, "$.todos", errors);
	checkUniqueIds(state.openQuestions, "$.openQuestions", errors);
	checkUniqueIds(state.humanReminders, "$.humanReminders", errors);

	state.todos.forEach((todo, index) => {
		if (todo.nodeId !== undefined && !nodeIds.has(todo.nodeId)) {
			errors.add("STATE_DANGLING_REFERENCE", `$.todos.${index}.nodeId`, `unknown node ${todo.nodeId}`);
		}
	});
	state.openQuestions.forEach((question, index) => {
		if (question.nodeId !== undefined && !nodeIds.has(question.nodeId)) {
			errors.add("STATE_DANGLING_REFERENCE", `$.openQuestions.${index}.nodeId`, `unknown node ${question.nodeId}`);
		}
	});
	state.humanReminders.forEach((reminder, index) => {
		const path = `$.humanReminders.${index}`;
		if (reminder.nodeId !== undefined && !nodeIds.has(reminder.nodeId)) {
			errors.add("STATE_DANGLING_REFERENCE", `${path}.nodeId`, `unknown node ${reminder.nodeId}`);
		}
		checkTimestampOrder(reminder.createdAt, undefined, state.updatedAt, `${path}.createdAt`, errors);
		checkTimestampOrder(reminder.updatedAt, reminder.createdAt, state.updatedAt, `${path}.updatedAt`, errors);
		if (reminder.resolvedAt !== undefined) {
			checkTimestampOrder(reminder.resolvedAt, reminder.createdAt, reminder.updatedAt, `${path}.resolvedAt`, errors);
		}
		if (reminder.aiResponse !== undefined) {
			checkTimestampOrder(
				reminder.aiResponse.at,
				reminder.createdAt,
				reminder.updatedAt,
				`${path}.aiResponse.at`,
				errors,
			);
		}
		const noteIds = new Set<string>();
		reminder.humanNotes.forEach((note, noteIndex) => {
			const notePath = `${path}.humanNotes.${noteIndex}`;
			if (noteIds.has(note.id)) {
				errors.add("STATE_DUPLICATE_ID", `${notePath}.id`, `duplicate human note id ${note.id}`);
			}
			noteIds.add(note.id);
			checkTimestampOrder(note.createdAt, reminder.createdAt, reminder.updatedAt, `${notePath}.createdAt`, errors);
		});
		if (reminder.targetRef !== undefined) {
			checkResultRefExists(reminder.targetRef, nodeResults, `${path}.targetRef`, errors);
		}
		if (reminder.aiResponse?.refs) {
			checkRefsExist(reminder.aiResponse.refs, nodeResults, `${path}.aiResponse.refs`, errors);
		}
	});

	if (state.focus) {
		if (state.focus.nodeId !== undefined && !nodeIds.has(state.focus.nodeId)) {
			errors.add("STATE_DANGLING_REFERENCE", "$.focus.nodeId", `unknown node ${state.focus.nodeId}`);
		} else if (state.focus.nodeId !== undefined) {
			const focusNode = state.workflow.nodes.find((node) => node.id === state.focus?.nodeId);
			if (focusNode?.status === "archived") {
				errors.add("STATE_INVARIANT_VIOLATION", "$.focus.nodeId", "focus must not reference an archived node");
			}
		}
		if (state.focus.todoId !== undefined) {
			const todo = state.todos.find((item) => item.id === state.focus?.todoId);
			if (!todo) {
				errors.add("STATE_DANGLING_REFERENCE", "$.focus.todoId", `unknown todo ${state.focus.todoId}`);
			} else if (state.focus.nodeId !== undefined && todo.nodeId !== state.focus.nodeId) {
				errors.add("STATE_INCONSISTENT_FIELD", "$.focus.nodeId", "focus nodeId does not match focused todo nodeId");
			}
		}
	}

	for (const key of ["method", "code", "data"] as const) {
		checkRefsExist(state.currentSynthesis[key].refs, nodeResults, `$.currentSynthesis.${key}.refs`, errors);
	}
	const selectedSeen = new Set<string>();
	state.currentSynthesis.selectedResults.forEach((selected, index) => {
		const key = `${selected.nodeId}:${selected.resultId}`;
		if (selectedSeen.has(key)) {
			errors.add("STATE_DUPLICATE_ID", `$.currentSynthesis.selectedResults.${index}`, "duplicate selected result");
		}
		selectedSeen.add(key);
		if (!nodeIds.has(selected.nodeId)) {
			errors.add(
				"STATE_DANGLING_REFERENCE",
				`$.currentSynthesis.selectedResults.${index}.nodeId`,
				`unknown node ${selected.nodeId}`,
			);
		} else {
			const targetNode = state.workflow.nodes.find((node) => node.id === selected.nodeId);
			const targetResult = targetNode?.results.find((result) => result.id === selected.resultId);
			if (!targetResult) {
				errors.add(
					"STATE_DANGLING_REFERENCE",
					`$.currentSynthesis.selectedResults.${index}.resultId`,
					`unknown result ${selected.nodeId}:${selected.resultId}`,
				);
			} else if (targetResult.status === "superseded") {
				errors.add(
					"STATE_DANGLING_REFERENCE",
					`$.currentSynthesis.selectedResults.${index}.resultId`,
					"selected result must not be superseded",
				);
			}
		}
	});

	const decisionIds = new Set<string>();
	state.currentSynthesis.activeDecisions.forEach((decision, index) => {
		// Discussion decision IDs are scoped per phase (D1, D2, ... in each phase DISCUSSION.md);
		// uniqueness is therefore enforced on (nodeId, id), not globally across phases.
		const decisionKey = `${decision.nodeId ?? ""}:${decision.id}`;
		if (decisionIds.has(decisionKey)) {
			errors.add(
				"STATE_DUPLICATE_ID",
				`$.currentSynthesis.activeDecisions.${index}.id`,
				`duplicate decision id ${decision.id}${decision.nodeId ? ` for phase ${decision.nodeId}` : ""}`,
			);
		}
		decisionIds.add(decisionKey);
		if (decision.nodeId !== undefined && !nodeIds.has(decision.nodeId)) {
			errors.add(
				"STATE_DANGLING_REFERENCE",
				`$.currentSynthesis.activeDecisions.${index}.nodeId`,
				`unknown node ${decision.nodeId}`,
			);
		}
		checkRefsExist(decision.refs, nodeResults, `$.currentSynthesis.activeDecisions.${index}.refs`, errors);
	});
	for (const [key, notes] of [
		["limitsAndOpen", state.currentSynthesis.limitsAndOpen],
		["negativeResults", state.currentSynthesis.negativeResults],
	] as const) {
		notes.forEach((note, index) => {
			if (note.nodeId !== undefined && !nodeIds.has(note.nodeId)) {
				errors.add(
					"STATE_DANGLING_REFERENCE",
					`$.currentSynthesis.${key}.${index}.nodeId`,
					`unknown node ${note.nodeId}`,
				);
			}
			checkRefsExist(note.refs, nodeResults, `$.currentSynthesis.${key}.${index}.refs`, errors);
		});
	}

	state.recentActivity.forEach((entry, index) => {
		if (entry.nodeId !== undefined && !nodeIds.has(entry.nodeId)) {
			errors.add("STATE_DANGLING_REFERENCE", `$.recentActivity.${index}.nodeId`, `unknown node ${entry.nodeId}`);
		}
		if (entry.ref !== undefined) {
			checkResultRefExists(entry.ref, nodeResults, `$.recentActivity.${index}.ref`, errors);
		}
		checkTimestampOrder(entry.at, undefined, state.updatedAt, `$.recentActivity.${index}.at`, errors);
	});
	for (let index = 1; index < state.recentActivity.length; index += 1) {
		if (Date.parse(state.recentActivity[index - 1].at) < Date.parse(state.recentActivity[index].at)) {
			errors.add("STATE_INVARIANT_VIOLATION", `$.recentActivity.${index}.at`, "recentActivity must be newest first");
		}
	}
}

export function validatePgStateV1(input: unknown): StateValidationResult {
	const structuralErrors = new ErrorCollector();
	validateStructure(input, structuralErrors);
	if (structuralErrors.errors.length > 0) {
		return { ok: false, errors: structuralErrors.errors };
	}
	const state = input as PgStateV1;
	const crossErrors = new ErrorCollector();
	validateCrossReferences(state, crossErrors);
	if (crossErrors.errors.length > 0) {
		return { ok: false, errors: crossErrors.errors };
	}
	return { ok: true, state };
}
