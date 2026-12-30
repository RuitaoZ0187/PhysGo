/**
 * T6 workflow library: save-work preflight + resume-work authoritative anchor.
 *
 * Pure/read-only library. No fs/session/network writes and no direct fs reads:
 * branch entries are supplied by the caller (`sessionManager.getBranch()` or
 * `branchEntries`); file inspection and post-save readback happen ONLY through
 * injected callbacks (`inspectPath`/`fileExists`/`readFile`/`readback`).
 * `node:crypto` is used only for pure sha256 calculation.
 *
 * Evidence rules:
 *  - raw session entries are the only session evidence source (including raw
 *    entries shadowed by compaction or replaced by context_edit).
 *  - compaction summaries, branch summaries, context_edit replacements,
 *    checkpoint/card/custom derived messages and recall/derived tool outputs
 *    are NEVER evidence (`derivedNotEvidence: true`).
 *  - every candidate has a stable key, a raw locator and an explicit
 *    disposition (accepted / superseded / irrelevant-with-reason / unresolved).
 *    Default is unresolved. `complete:true` requires: complete scan, no
 *    truncated/permission gaps, all candidates validly disposed, all file
 *    verifications ok and a successful post-save readback. Dirty is never
 *    cleared unless `complete:true`.
 */
import { createHash } from "node:crypto";

export const WORKFLOW_PREFLIGHT_SCHEMA_VERSION = 1;
export const DERIVED_NOT_EVIDENCE = true;
export const DISPOSITION_STATUSES = Object.freeze([
  "accepted",
  "superseded",
  "irrelevant-with-reason",
  "unresolved",
]);
export const WORKFLOW_LOCATOR_KINDS = Object.freeze([
  "session",
  "branch",
  "entry",
  "tool_event",
  "artifact",
  "version",
  "logical_path",
  "archive_mapping",
]);

export const RESUME_PAYLOAD_PROTECTION = Object.freeze({
  protected: true,
  scope: "current_user_span",
  firstTurn: true,
  appliesTo: Object.freeze([
    "state.json tool result",
    "CONTEXT.md tool result",
    "resume-work first-turn payload",
  ]),
  deterministicSmallCutProtected: true,
  foldedBySmallCut: false,
  protectionReason:
    "resume-work first-turn state/CONTEXT tool results belong to the current task (user-span); deterministic small-cut must not fold them.",
  autoExecute: false,
  autoReshape: false,
  writesSession: false,
  readOnly: true,
});

export const RESUME_ANCHOR_NOTICE =
  "Authoritative state anchor built deterministically from caller-provided PhysGo state/CONTEXT, not an LLM summary. Read-only: no auto execution, no auto reshape, no session write.";

export const RESUME_PAYLOAD_PROTECTION_HINT =
  "首 turn state/CONTEXT/resume payload 属于当前任务（user-span 保护），确定性小切不得折叠；本锚点只读，不自动执行/重塑/写 session。";

export const DEFAULT_PREFLIGHT_LIMITS = Object.freeze({
  maxScanEntries: 100_000,
  maxCandidates: 20_000,
  maxNumbersPerEntry: 40,
  maxPreviewChars: 240,
});

const EXCLUDED_TOOL_NAMES = new Set([
  "session_recall",
  "compaction_card",
  "context_card",
  "working_checkpoint",
  "workflow_read",
]);

const DERIVED_CUSTOM_RE = /(checkpoint|summary|card|compaction|derived|recall)/i;
const DELIVERY_CUSTOM_RE = /(deliver|artifact|result|subagent|agent|worker|job|background|handoff|save)/i;
const SHELL_TOOL_RE = /^(bash|sh|shell|exec|run_command|terminal|cmd)$/i;
const JOB_TOOL_RE = /(^|[._-])job|background/i;
const SUBAGENT_TOOL_RE = /^subagent|^agent|send_message|list_agents|spawn_agent|task_agent/i;
const DELIVERY_TOOL_RE = /deliver|present|artifact|register.*deliv/i;
const LIFECYCLE_TOOL_RE = /^(exit|exit_.*|close_plan|finish|finish_.*)$/i;
const NUMBER_RE = /(?<![A-Za-z0-9_./-])(\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][+-]?\d+)?%?)(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values ?? []) {
    if (typeof value !== "string" || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function truncateText(text, maxChars) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (!Number.isFinite(maxChars) || maxChars <= 0 || value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  const suffix = "…[truncated]";
  const keep = Math.max(0, Math.floor(maxChars) - suffix.length);
  return { text: value.slice(0, keep) + suffix, truncated: true };
}
function redactPreview(text) {
  return String(text ?? "")
    .replace(/\b(Authorization\s*:\s*)(?:Bearer\s+)?[^\s\n"']{4,}/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|secret|token|password|passwd|credential)\s*[:=]\s*["']?[^\s\n"']{4,}/gi, "$1=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}\b/gi, "Bearer [REDACTED]");
}

function extractContentText(content) {
  if (typeof content === "string") return { text: content, nonTextBlocks: 0 };
  if (!Array.isArray(content)) return { text: "", nonTextBlocks: content == null ? 0 : 1 };
  const parts = [];
  let nonTextBlocks = 0;
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      nonTextBlocks += 1;
    }
  }
  return { text: parts.join("\n"), nonTextBlocks };
}

function extractNumbers(text, maxNumbers = DEFAULT_PREFLIGHT_LIMITS.maxNumbersPerEntry) {
  if (typeof text !== "string" || !text) return { numbers: [], truncated: false };
  const numbers = [];
  const re = new RegExp(NUMBER_RE.source, "g");
  let match;
  while ((match = re.exec(text)) !== null) {
    if (numbers.length >= maxNumbers) return { numbers, truncated: true };
    const raw = match[1];
    const offset = match.index;
    numbers.push({
      value: raw,
      offset,
      matchLength: raw.length,
      contextSnippet: text.slice(Math.max(0, offset - 24), Math.min(text.length, offset + raw.length + 24)).replace(/\s+/g, " "),
    });
  }
  return { numbers, truncated: false };
}

export function classifyWorkflowTool(toolName) {
  const name = typeof toolName === "string" ? toolName.trim() : "";
  if (!name) return "other";
  if (EXCLUDED_TOOL_NAMES.has(name)) return "excluded";
  if (DELIVERY_TOOL_RE.test(name)) return "delivery";
  if (LIFECYCLE_TOOL_RE.test(name)) return "lifecycle";
  if (SHELL_TOOL_RE.test(name)) return "shell";
  if (JOB_TOOL_RE.test(name)) return "job";
  if (SUBAGENT_TOOL_RE.test(name)) return "subagent";
  if (/(^|[._-])(delete|remove|rm)([._-]|$)/i.test(name) || /^(delete|remove)_file$/i.test(name)) return "delete";
  if (/(^|[._-])(move|rename|mv)([._-]|$)/i.test(name) || /^(move|rename)_file$/i.test(name)) return "move";
  if (/archive/i.test(name)) return "archive";
  if (/(^|[._-])(edit|patch|replace|str_replace)([._-]|$)/i.test(name) || /^edit_file$/i.test(name)) return "edit";
  if (/(^|[._-])(write|create|overwrite|save)([._-]|$)/i.test(name) || /^write_file$/i.test(name)) return "write";
  return "other";
}

const INDIRECT_CATEGORIES = new Set(["shell", "job", "subagent"]);
const WRITE_CATEGORIES = new Set(["write", "edit", "delete", "move", "archive"]);

function extractPathRecords(args, category) {
  const out = [];
  const seen = new Set();
  const pathKeysPath = new Set(["path", "file_path", "filePath", "file", "filename", "target", "target_path", "targetPath"]);
  const pathKeysSource = new Set(["source", "source_path", "sourcePath", "from", "from_path", "src"]);
  const pathKeysDest = new Set(["destination", "dest", "destination_path", "to", "destPath"]);
  const push = (value, role) => {
    if (typeof value !== "string") return;
    const v = value.trim();
    if (!v || v.length > 1024 || /[\r\n\0]/.test(v)) return;
    const key = `${role}\0${v}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: v, role });
  };
  const visit = (value, depth) => {
    if (depth > 4 || value == null) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 50)) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string") {
        if (pathKeysPath.has(key)) push(item, "path");
        else if (pathKeysSource.has(key) && (category === "move" || category === "archive" || category === "write" || category === "edit")) push(item, "source");
        else if (pathKeysDest.has(key) && (category === "move" || category === "archive")) push(item, "destination");
        else if ((key === "paths" || key === "files") && item.length <= 1024) push(item, "path");
      } else if (key === "paths" || key === "files") {
        if (Array.isArray(item)) for (const one of item.slice(0, 50)) push(one, "path");
      } else if (key === "edits" && Array.isArray(item)) {
        for (const edit of item.slice(0, 50)) visit(edit, depth + 1);
      }
    }
  };
  visit(args, 0);
  return out;
}

function makeBranchId(branchEntries) {
  const pieces = [];
  for (const entry of branchEntries ?? []) {
    if (!entry || typeof entry !== "object") continue;
    pieces.push(`${String(entry.id ?? "")}:${String(entry.type ?? "")}`);
  }
  return sha256Text(pieces.join("\n"));
}

function normalizeLimits(input) {
  const limits = { ...DEFAULT_PREFLIGHT_LIMITS };
  if (isPlainObject(input)) {
    for (const key of Object.keys(DEFAULT_PREFLIGHT_LIMITS)) {
      const value = input[key];
      if (Number.isInteger(value) && value > 0) limits[key] = value;
    }
  }
  return limits;
}

function safePreview(text, maxChars = DEFAULT_PREFLIGHT_LIMITS.maxPreviewChars) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return truncateText(redactPreview(flat), maxChars);
}

function sessionLocator(base, entry, extra = {}) {
  return {
    source: "session",
    locatorKind: extra.locatorKind ?? "entry",
    sessionId: base.sessionId,
    branchId: base.branchId,
    leafId: base.leafId,
    seq: Number.isInteger(extra.seq) ? extra.seq : base.seqMap.get(entry?.id) ?? null,
    entryId: entry?.id ?? null,
    callId: extra.callId ?? null,
    toolName: extra.toolName ?? null,
    messageSeq: extra.messageSeq ?? null,
    shadowedByCompaction: entry?.id ? base.shadowedEntryIds.has(entry.id) : false,
    replacedByContextEdit: entry?.id ? base.editedTargetIds.has(entry.id) : false,
    derived: false,
    matchOffset: extra.matchOffset,
  };
}

function normalizeDisposition(raw) {
  if (typeof raw === "string") return { status: raw, reason: null };
  if (isPlainObject(raw)) return { ...raw, status: raw.status, reason: raw.reason ?? null };
  return { status: "unresolved", reason: null, malformed: true };
}

function planExplicitStart(options, branchEntries) {
  const explicit = options.explicitStart ?? options.start;
  if (isPlainObject(explicit)) {
    if (Number.isInteger(explicit.seq) && explicit.seq >= 0 && explicit.seq <= branchEntries.length) {
      return { startSeq: explicit.seq, reason: "explicit-start" };
    }
    if (isNonEmptyString(explicit.entryId)) {
      const index = branchEntries.findIndex((e) => e?.id === explicit.entryId);
      if (index >= 0) return { startSeq: index, reason: "explicit-start-entry" };
    }
    return { error: "invalid-explicit-start" };
  }
  if (Number.isInteger(options.startSeq) && options.startSeq >= 0 && options.startSeq <= branchEntries.length) {
    return { startSeq: options.startSeq, reason: "explicit-start" };
  }
  if (isNonEmptyString(options.startEntryId)) {
    const index = branchEntries.findIndex((e) => e?.id === options.startEntryId);
    if (index >= 0) return { startSeq: index, reason: "explicit-start-entry" };
    return { error: "invalid-explicit-start-entry" };
  }
  if (Number.isInteger(options.explicitStartSeq) && options.explicitStartSeq >= 0 && options.explicitStartSeq <= branchEntries.length) {
    return { startSeq: options.explicitStartSeq, reason: "explicit-start" };
  }
  return null;
}

function resolveScanOrigin(options, branchEntries, sessionId, branchId) {
  const wmRaw = options.watermark ?? options.lastSaveWork ?? (options.watermarkSeq !== undefined ? { seq: options.watermarkSeq } : null);
  let watermark = { status: "missing", reason: "no-watermark", raw: wmRaw ?? null, seq: null, entryId: null };
  if (wmRaw !== null && wmRaw !== undefined) {
    const wm = Number.isInteger(wmRaw) ? { seq: wmRaw } : isPlainObject(wmRaw) ? wmRaw : null;
    if (!wm) {
      watermark = { status: "invalid", reason: "invalid-watermark", raw: wmRaw, seq: null, entryId: null };
    } else {
      let reason = null;
      if (wm.sessionId !== undefined && wm.sessionId !== sessionId) reason = "watermark-session-mismatch";
      else if (wm.branchId !== undefined && wm.branchId !== branchId) reason = "watermark-branch-mismatch";
      let seq = null;
      if (Number.isInteger(wm.seq) && wm.seq >= 0) seq = wm.seq;
      else if (isNonEmptyString(wm.entryId)) {
        const idx = branchEntries.findIndex((e) => e?.id === wm.entryId);
        if (idx >= 0) seq = idx;
      }
      if (!reason && seq === null) reason = "watermark-seq-missing";
      if (!reason && seq >= branchEntries.length) reason = "watermark-seq-out-of-range";
      if (reason) watermark = { status: "invalid", reason, raw: wm, seq: null, entryId: wm.entryId ?? null };
      else watermark = { status: "valid", reason: null, raw: wm, seq, entryId: wm.entryId ?? null };
    }
  }
  const explicit = planExplicitStart(options, branchEntries);
  if (watermark.status === "valid") {
    return {
      watermark,
      startSeq: watermark.seq + 1,
      scanOrigin: "watermark",
      warning: explicit?.startSeq !== undefined ? "explicit-start-ignored-valid-watermark" : null,
    };
  }
  if (explicit && !explicit.error) {
    return { watermark, startSeq: explicit.startSeq, scanOrigin: explicit.reason, warning: watermark.status !== "missing" ? `watermark-${watermark.status}-fallback-explicit-start` : null };
  }
  return { watermark, startSeq: null, scanOrigin: null, error: { code: "NO_RELIABLE_WATERMARK_OR_EXPLICIT_START", message: "No valid watermark and no explicit start; refusing to claim complete scan." } };
}

function buildCompactionContext(branchEntries, startSeq, mapEntryIndex) {
  const compactions = [];
  const contextEdits = [];
  const shadowedIntervals = [];
  const shadowedEntryIds = new Set();
  const editedTargetIds = new Set();
  const shadowedCompactionCountById = new Map();
  for (let index = 0; index < branchEntries.length; index += 1) {
    const entry = branchEntries[index];
    if (!entry || entry.type !== "compaction") continue;
    const firstKeptIndex = entry.firstKeptEntryId ? mapEntryIndex.get(entry.firstKeptEntryId) : undefined;
    const firstKeptSeq = Number.isInteger(firstKeptIndex) ? firstKeptIndex : null;
    const stop = firstKeptSeq !== null ? firstKeptSeq : index;
    const range = stop > 0 ? { startSeq: 0, endSeq: stop - 1 } : null;
    for (let i = 0; i < stop; i += 1) {
      const id = branchEntries[i]?.id;
      if (typeof id === "string") {
        shadowedEntryIds.add(id);
        shadowedCompactionCountById.set(id, (shadowedCompactionCountById.get(id) ?? 0) + 1);
      }
    }
    const inPass = index >= startSeq;
    const interval = {
      kind: "compaction",
      compactionEntryId: entry.id,
      compactionSeq: index,
      firstKeptEntryId: entry.firstKeptEntryId ?? null,
      firstKeptSeq,
      startSeq: range?.startSeq ?? null,
      endSeq: range?.endSeq ?? null,
      entryCount: stop,
      inPass,
      inPassEntryCount: Math.max(0, stop - startSeq),
      derivedNotEvidence: true,
    };
    compactions.push(interval);
    if (range) shadowedIntervals.push({ ...interval });
  }
  for (let index = 0; index < branchEntries.length; index += 1) {
    const entry = branchEntries[index];
    if (!entry || entry.type !== "context_edit") continue;
    const targetIndex = mapEntryIndex.get(entry.targetId);
    if (typeof entry.targetId === "string") editedTargetIds.add(entry.targetId);
    const item = {
      kind: "context_edit",
      editEntryId: entry.id,
      editSeq: index,
      targetEntryId: entry.targetId ?? null,
      targetSeq: Number.isInteger(targetIndex) ? targetIndex : null,
      mode: entry.replacement === null ? "omit" : "replace",
      inPass: index >= startSeq,
      derivedNotEvidence: true,
    };
    contextEdits.push(item);
    shadowedIntervals.push(item);
  }
  shadowedIntervals.sort((a, b) => (a.compactionSeq ?? a.editSeq) - (b.compactionSeq ?? b.editSeq));
  const shadowedEntriesInPass = branchEntries
    .map((entry, seq) => ({ entry, seq }))
    .filter(({ entry, seq }) => seq >= startSeq && entry?.id && (shadowedEntryIds.has(entry.id) || editedTargetIds.has(entry.id)))
    .map(({ entry, seq }) => ({
      seq,
      entryId: entry.id,
      type: entry.type,
      role: entry.type === "message" ? entry.message?.role ?? null : null,
      shadowedByCompaction: shadowedEntryIds.has(entry.id),
      replacedByContextEdit: editedTargetIds.has(entry.id),
    }));
  const preStartShadowedCount = branchEntries.filter((entry, seq) => seq < startSeq && entry?.id && (shadowedEntryIds.has(entry.id) || editedTargetIds.has(entry.id))).length;
  const hadCompaction = compactions.length > 0;
  const hadContextEdit = contextEdits.length > 0;
  const passCompaction = compactions.some((c) => c.compactionSeq >= startSeq);
  const passContextEdit = contextEdits.some((e) => e.editSeq >= startSeq);
  const forcedPreflight = passCompaction || passContextEdit || shadowedEntriesInPass.length > 0;
  const hints = [];
  if (hadCompaction) hints.push(`pass includes compaction; ${shadowedEntriesInPass.length} shadowed raw entry(ies) in pass are enumerated from raw branch`);
  if (hadContextEdit) hints.push(`pass includes context_edit; raw targets remain evidence (replacements are derived, not evidence)`);
  if (forcedPreflight) hints.push("forced pre-compaction preflight: enumerate paths/numbers/constraints from raw shadowed entries; never use compaction summary/checkpoint/card as evidence");
  if (preStartShadowedCount > 0) hints.push(`${preStartShadowedCount} shadowed/edited raw entry(ies) before scan start (outside pass; rely on prior saved watermark)`);
  return {
    hadCompaction,
    hadContextEdit,
    forcedPreflight,
    compactions,
    contextEdits,
    shadowedIntervals,
    shadowedEntriesInPass,
    preStartShadowedCount,
    hints,
    shadowedEntryIds,
    editedTargetIds,
  };
}

function collectBranchToolInfo(branchEntries, startSeq) {
  const calls = new Map();
  const results = new Map();
  const duplicateCallIds = new Set();
  for (let seq = 0; seq < branchEntries.length; seq += 1) {
    const entry = branchEntries[seq];
    if (!entry || entry.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object") continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || block.type !== "toolCall" || typeof block.name !== "string") continue;
        const callId = typeof block.id === "string" && block.id ? block.id : `call@${entry.id}:${calls.size}`;
        if (calls.has(callId)) {
          duplicateCallIds.add(callId);
        } else {
          calls.set(callId, { callId, toolName: block.name, args: block.arguments, entry, seq, inPass: seq >= startSeq });
        }
      }
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const callId = message.toolCallId;
      if (!results.has(callId)) results.set(callId, { entry, seq, message, inPass: seq >= startSeq });
      else results.get(callId).duplicate = true;
    }
  }
  return { calls, results, duplicateCallIds };
}

function makeReadbackOutcome(readback, context) {
  if (readback === undefined || readback === null) {
    return { performed: false, status: "not-performed", ok: false, dirty: null, errors: ["readback not provided"], checks: [] };
  }
  let raw;
  try {
    raw = typeof readback === "function" ? readback(context) : readback;
  } catch (error) {
    return { performed: true, status: "failed", ok: false, dirty: null, errors: [String(error?.message ?? error)], checks: [] };
  }
  if (typeof raw === "boolean") raw = { ok: raw };
  if (!isPlainObject(raw)) {
    return { performed: true, status: "failed", ok: false, dirty: null, errors: ["invalid readback result"], checks: [] };
  }
  const errors = Array.isArray(raw.errors) ? raw.errors.map((e) => (typeof e === "string" ? e : JSON.stringify(e))) : [];
  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  const checksOk = checks.every((check) => !isPlainObject(check) || check.ok !== false);
  const ok = raw.ok === true && errors.length === 0 && checksOk && raw.dirty !== true;
  return {
    performed: true,
    status: ok ? "ok" : "failed",
    ok,
    dirty: typeof raw.dirty === "boolean" ? raw.dirty : null,
    version: raw.version ?? raw.savedVersion ?? null,
    errors,
    checks,
    stateFields: raw.stateFields ?? null,
    contextFields: raw.contextFields ?? null,
    danglingPaths: Array.isArray(raw.danglingPaths) ? raw.danglingPaths : [],
  };
}

export function buildSaveWorkPreflight(options = {}) {
  const sessionManager = options.sessionManager;
  let branchEntries;
  if (Array.isArray(options.branchEntries)) branchEntries = options.branchEntries;
  else if (sessionManager && typeof sessionManager.getBranch === "function") {
    try {
      branchEntries = sessionManager.getBranch();
    } catch {
      return { ok: false, kind: "save_work_preflight", error: { code: "BRANCH_UNAVAILABLE", message: "sessionManager.getBranch() failed" } };
    }
  }
  if (!Array.isArray(branchEntries)) {
    return { ok: false, kind: "save_work_preflight", error: { code: "BRANCH_UNAVAILABLE", message: "branch entries/sessionManager are required" } };
  }
  let sessionId = options.sessionId;
  if (!isNonEmptyString(sessionId) && sessionManager && typeof sessionManager.getSessionId === "function") {
    try { sessionId = sessionManager.getSessionId(); } catch { sessionId = null; }
  }
  if (!isNonEmptyString(sessionId)) sessionId = "current-session";
  let leafId = options.leafId ?? null;
  if (leafId === null && branchEntries.length > 0) {
    const last = branchEntries[branchEntries.length - 1];
    if (last && typeof last.id === "string") leafId = last.id;
  }
  const branchId = makeBranchId(branchEntries);
  const limits = normalizeLimits(options.limits);
  const endSeq = branchEntries.length - 1;
  const origin = resolveScanOrigin(options, branchEntries, sessionId, branchId);
  if (origin.error) {
    return {
      ok: false,
      kind: "save_work_preflight",
      schemaVersion: WORKFLOW_PREFLIGHT_SCHEMA_VERSION,
      sessionId,
      branchId,
      leafId,
      watermark: origin.watermark,
      error: origin.error,
      derivedNotEvidence: DERIVED_NOT_EVIDENCE,
    };
  }
  const startSeq = origin.startSeq;
  const mapEntryIndex = new Map();
  for (let i = 0; i < branchEntries.length; i += 1) {
    const id = branchEntries[i]?.id;
    if (typeof id === "string" && !mapEntryIndex.has(id)) mapEntryIndex.set(id, i);
  }
  const compaction = buildCompactionContext(branchEntries, startSeq, mapEntryIndex);
  const base = { sessionId, branchId, leafId, seqMap: mapEntryIndex, shadowedEntryIds: compaction.shadowedEntryIds, editedTargetIds: compaction.editedTargetIds };
  const warnings = [];
  if (origin.warning) warnings.push(origin.warning);
  for (const hint of compaction.hints) warnings.push(hint);

  const coverageGaps = [];
  const pushGap = (code, message, extra = {}) => {
    if (coverageGaps.some((g) => g.code === code)) return;
    coverageGaps.push({ code, message, ...extra, resolved: false });
  };
  const attestations = isPlainObject(options.attestations) ? options.attestations : {};
  const permissionMissing = [];
  const permissions = options.permissions;
  if (isPlainObject(permissions)) {
    if (permissions.sessionRead === false) permissionMissing.push("session");
    if (permissions.fileRead === false) permissionMissing.push("file");
  }
  if (Array.isArray(options.permissionMissing)) for (const p of options.permissionMissing) if (isNonEmptyString(p)) permissionMissing.push(p);
  if (permissionMissing.length > 0) pushGap("permission-missing", `permission missing: ${uniqueStrings(permissionMissing).join(", ")}`, { fields: uniqueStrings(permissionMissing) });

  const ignoreCallIds = new Set();
  if (isNonEmptyString(options.ignoreToolCallId)) ignoreCallIds.add(options.ignoreToolCallId);
  if (Array.isArray(options.ignoreCallIds)) {
    for (const id of options.ignoreCallIds) if (isNonEmptyString(id)) ignoreCallIds.add(id);
  }
  let truncated = false;
  if (startSeq > endSeq) {
    // empty pass: valid watermark at tip
  } else if (endSeq - startSeq + 1 > limits.maxScanEntries) {
    truncated = true;
    pushGap("scan-truncated", `pass has ${endSeq - startSeq + 1} entries > maxScanEntries ${limits.maxScanEntries}`);
  }
  const effectiveEnd = truncated ? Math.min(endSeq, startSeq + limits.maxScanEntries - 1) : endSeq;

  const candidates = [];
  const seenKeys = new Set();
  let candidatesTruncated = false;
  const derivedExcluded = [];
  const derivedExcludedSeen = new Set();
  const addDerivedExcluded = (entry, seq, reason, extra = {}) => {
    const id = entry?.id ?? `${seq}`;
    if (derivedExcludedSeen.has(id)) return;
    derivedExcludedSeen.add(id);
    derivedExcluded.push({ entryId: entry?.id ?? null, seq, type: entry?.type ?? null, ...extra, reason, derivedNotEvidence: true });
  };
  const addCandidate = (candidate) => {
    if (candidates.length >= limits.maxCandidates) {
      candidatesTruncated = true;
      return;
    }
    if (!candidate.key || seenKeys.has(candidate.key)) return;
    seenKeys.add(candidate.key);
    candidates.push(candidate);
  };
  const numbersBySource = new Map();
  const addNumbers = (text, sourceEntry, extra = {}) => {
    const { numbers, truncated: numTrunc } = extractNumbers(text, limits.maxNumbersPerEntry);
    if (numTrunc) {
      truncated = true;
      pushGap("numbers-truncated", `key numbers truncated for entry ${sourceEntry?.id ?? "?"}`);
    }
    if (!numbers.length) return [];
    const out = [];
    for (const num of numbers) {
      const key = `key_number:${sourceEntry?.id}:${num.offset}:${num.value}`;
      const locator = sessionLocator(base, sourceEntry, {
        locatorKind: extra.locatorKind ?? "entry",
        seq: extra.seq,
        callId: extra.callId ?? null,
        toolName: extra.toolName ?? null,
        messageSeq: extra.messageSeq ?? null,
        matchOffset: num.offset,
      });
      const candidate = {
        key,
        kind: "key_number",
        category: extra.category ?? "key_number",
        status: "anchor",
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        value: num.value,
        matchOffset: num.offset,
        matchLength: num.matchLength,
        contextSnippet: num.contextSnippet,
        source: locator,
        shadowedByCompaction: locator.shadowedByCompaction,
        replacedByContextEdit: locator.replacedByContextEdit,
      };
      addCandidate(candidate);
      out.push(candidate);
    }
    if (sourceEntry?.id) numbersBySource.set(sourceEntry.id, (numbersBySource.get(sourceEntry.id) ?? 0) + numbers.length);
    return out;
  };

  const toolInfo = collectBranchToolInfo(branchEntries, startSeq);
  for (const id of ignoreCallIds) {
    if (toolInfo.duplicateCallIds.has(id)) {
      pushGap(
        "duplicate-tool-call-id",
        `ignore tool call id ${id} occurs multiple times in the transcript; refusing to exclude it (fail-closed)`,
      );
    }
  }
  const processedCallIds = new Set();
  const processedResultIds = new Set();
  const indirectEvents = { shell: 0, job: 0, subagent: 0, customMessages: 0 };
  const userMessageEntries = [];

  const scanLimit = Math.min(effectiveEnd, branchEntries.length - 1);
  for (let seq = startSeq; seq <= scanLimit; seq += 1) {
    const entry = branchEntries[seq];
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      addDerivedExcluded(entry, seq, "derived-summary-not-evidence");
      continue;
    }
    if (entry.type === "context_edit") {
      addDerivedExcluded(entry, seq, "derived-context-edit-not-evidence", { targetEntryId: entry.targetId ?? null });
      continue;
    }
    if (entry.type === "custom_message") {
      const customType = typeof entry.customType === "string" ? entry.customType : "";
      if (DERIVED_CUSTOM_RE.test(customType)) {
        addDerivedExcluded(entry, seq, "derived-custom-message-not-evidence", { customType });
        continue;
      }
      const { text } = extractContentText(entry.content);
      const status = entry.details?.isError === true || entry.details?.ok === false || /error|failed/i.test(String(entry.details?.status ?? "")) ? "failed" : "delivered";
      const indirectCategory = /job|background/i.test(customType) ? "job" : /subagent|agent|worker/i.test(customType) ? "subagent" : null;
      if (indirectCategory) {
        indirectEvents[indirectCategory] += 1;
      }
      const source = sessionLocator(base, entry, { locatorKind: "entry", seq, messageSeq: seq });
      const numbers = addNumbers(text, entry, { seq, locatorKind: "entry", category: "custom_message" });
      addCandidate({
        key: `delivery:${entry.id}`,
        kind: "delivery",
        category: "custom_message",
        customType: customType || null,
        status,
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        visible: entry.display !== false,
        textPreview: safePreview(text, limits.maxPreviewChars).text,
        numbers: numbers.map((n) => n.value),
        indirectCategory,
        source,
        shadowedByCompaction: source.shadowedByCompaction,
        replacedByContextEdit: source.replacedByContextEdit,
      });
      continue;
    }
    if (entry.type === "custom") {
      const customType = typeof entry.customType === "string" ? entry.customType : "";
      if (DERIVED_CUSTOM_RE.test(customType)) {
        addDerivedExcluded(entry, seq, "derived-custom-not-evidence", { customType });
      } else if (DELIVERY_CUSTOM_RE.test(customType)) {
        let dataText = "";
        try { dataText = typeof entry.data === "string" ? entry.data : JSON.stringify(entry.data ?? {}); } catch { dataText = ""; }
        const source = sessionLocator(base, entry, { locatorKind: "entry", seq });
        addCandidate({
          key: `delivery:${entry.id}`,
          kind: "delivery",
          category: "custom_entry",
          customType,
          status: entry.data?.isError === true ? "failed" : "registered",
          derivedNotEvidence: DERIVED_NOT_EVIDENCE,
          textPreview: safePreview(dataText, limits.maxPreviewChars).text,
          source,
          shadowedByCompaction: source.shadowedByCompaction,
          replacedByContextEdit: source.replacedByContextEdit,
        });
      }
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object") continue;
    const role = message.role;

    if (role === "user") {
      const { text } = extractContentText(message.content);
      if (!text.trim()) continue;
      const flags = {
        requirement: true,
        constraint: /(约束|必须|不得|禁止|不要|只能|不能|务必|要求|constraint|must|never|do not|don't|required|only)/i.test(text),
        confirmation: /(确认|同意|批准|拍板|就按|按此|approved?|confirm(?:ed)?|go ahead|lgtm)/i.test(text),
      };
      const source = sessionLocator(base, entry, { locatorKind: "entry", seq, messageSeq: seq });
      const numbers = addNumbers(text, entry, { seq, locatorKind: "entry", messageSeq: seq, category: "user_message" });
      userMessageEntries.push({ key: `user_requirement:${entry.id}`, entryId: entry.id, seq });
      addCandidate({
        key: `user_requirement:${entry.id}`,
        kind: "user_requirement",
        category: flags.constraint ? "user_constraint" : flags.confirmation ? "user_confirmation" : "user_requirement",
        status: "explicit",
        flags,
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        messageSeq: seq,
        textPreview: safePreview(text, limits.maxPreviewChars).text,
        numbers: numbers.map((n) => n.value),
        source,
        shadowedByCompaction: source.shadowedByCompaction,
        replacedByContextEdit: source.replacedByContextEdit,
      });
      continue;
    }

    if (role === "bashExecution") {
      const command = typeof message.command === "string" ? message.command : "";
      const output = typeof message.output === "string" ? message.output : "";
      const failed = message.cancelled === true || (Number.isInteger(message.exitCode) && message.exitCode !== 0);
      indirectEvents.shell += 1;
      const source = sessionLocator(base, entry, { locatorKind: "entry", seq });
      const numbers = addNumbers(output, entry, { seq, locatorKind: "entry", category: "shell_output" });
      addCandidate({
        key: `indirect_event:${entry.id}`,
        kind: "indirect_event",
        category: "shell",
        toolName: "bashExecution",
        status: failed ? "failed" : "success",
        coverage: "unknown",
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        commandPreview: safePreview(command, limits.maxPreviewChars).text,
        numbers: numbers.map((n) => n.value),
        source,
        shadowedByCompaction: source.shadowedByCompaction,
        replacedByContextEdit: source.replacedByContextEdit,
      });
      continue;
    }

    if (role === "assistant") {
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (!block || block.type !== "toolCall" || typeof block.name !== "string") continue;
        const callId = typeof block.id === "string" && block.id ? block.id : null;
        if (!callId) continue;
        if (processedCallIds.has(callId)) continue;
        const call = toolInfo.calls.get(callId);
        if (!call || call.seq !== seq) continue;
        processedCallIds.add(callId);
        if (ignoreCallIds.has(callId) && !toolInfo.duplicateCallIds.has(callId)) {
          addDerivedExcluded(entry, seq, "current-save-call-not-evidence", { toolName: block.name, callId });
          continue;
        }
        const category = classifyWorkflowTool(block.name);
        if (category === "excluded") {
          addDerivedExcluded(entry, seq, "derived-tool-not-evidence", { toolName: block.name, callId });
          continue;
        }
        const result = toolInfo.results.get(callId) ?? null;
        const resultInPass = result && result.seq >= startSeq && result.seq <= scanLimit;
        const resultStatus = !result || !resultInPass ? "unconfirmed" : result.message.isError === true ? "failed" : "success";
        const resultText = result ? extractContentText(result.message.content).text : "";
        const callSource = sessionLocator(base, entry, {
          locatorKind: "tool_event",
          seq,
          callId,
          toolName: block.name,
        });
        const resultSource = result
          ? sessionLocator(base, result.entry, {
              locatorKind: "entry",
              seq: result.seq,
              callId,
              toolName: block.name,
            })
          : null;
        const paths = extractPathRecords(block.arguments, category);
        const numbers = result ? addNumbers(resultText, result.entry, { seq: result.seq, locatorKind: "entry", callId, toolName: block.name, category: "tool_result" }) : [];
        if (result) processedResultIds.add(result.entry.id);

        if (WRITE_CATEGORIES.has(category)) {
          addCandidate({
            key: `write_event:${entry.id}:${callId}`,
            kind: "write_event",
            category,
            status: resultStatus,
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: block.name,
            callId,
            intent: {
              seq,
              entryId: entry.id,
              callId,
              toolName: block.name,
              argsPreview: safePreview(JSON.stringify(block.arguments ?? {}), limits.maxPreviewChars).text,
              paths,
            },
            result: result
              ? {
                  present: true,
                  seq: result.seq,
                  entryId: result.entry.id,
                  isError: result.message.isError === true,
                  status: resultStatus,
                  textPreview: safePreview(resultText, limits.maxPreviewChars).text,
                  source: resultSource,
                }
              : { present: false, status: "unconfirmed", reason: "missing-tool-result" },
            paths,
            numbers: numbers.map((n) => n.value),
            source: callSource,
            shadowedByCompaction: callSource.shadowedByCompaction,
            replacedByContextEdit: callSource.replacedByContextEdit,
          });
        } else if (INDIRECT_CATEGORIES.has(category)) {
          indirectEvents[category] += 1;
          addCandidate({
            key: `indirect_event:${entry.id}:${callId}`,
            kind: "indirect_event",
            category,
            status: resultStatus,
            coverage: "unknown",
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: block.name,
            callId,
            intent: { seq, entryId: entry.id, callId, toolName: block.name, argsPreview: safePreview(JSON.stringify(block.arguments ?? {}), limits.maxPreviewChars).text, paths },
            result: result ? { present: true, seq: result.seq, entryId: result.entry.id, isError: result.message.isError === true, status: resultStatus, source: resultSource } : { present: false, status: "unconfirmed", reason: "missing-tool-result" },
            paths,
            numbers: numbers.map((n) => n.value),
            source: callSource,
            shadowedByCompaction: callSource.shadowedByCompaction,
            replacedByContextEdit: callSource.replacedByContextEdit,
          });
        } else if (category === "delivery") {
          addCandidate({
            key: `delivery:${entry.id}:${callId}`,
            kind: "delivery",
            category: "delivery_tool",
            status: resultStatus,
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: block.name,
            callId,
            paths,
            numbers: numbers.map((n) => n.value),
            result: result ? { present: true, seq: result.seq, entryId: result.entry.id, isError: result.message.isError === true, status: resultStatus, source: resultSource } : { present: false, status: "unconfirmed" },
            source: callSource,
            shadowedByCompaction: callSource.shadowedByCompaction,
            replacedByContextEdit: callSource.replacedByContextEdit,
          });
        } else if (category === "lifecycle") {
          addCandidate({
            key: `lifecycle_event:${entry.id}:${callId}`,
            kind: "lifecycle_event",
            category: "lifecycle",
            status: resultStatus,
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: block.name,
            callId,
            paths,
            result: result ? { present: true, seq: result.seq, entryId: result.entry.id, isError: result.message.isError === true, status: resultStatus, source: resultSource } : { present: false, status: "unconfirmed" },
            source: callSource,
            shadowedByCompaction: callSource.shadowedByCompaction,
            replacedByContextEdit: callSource.replacedByContextEdit,
          });
        } else {
          addCandidate({
            key: `result_anchor:${entry.id}:${callId}`,
            kind: "result_anchor",
            category: "tool_result",
            status: result ? resultStatus : "unconfirmed",
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: block.name,
            callId,
            result: result
              ? { present: true, seq: result.seq, entryId: result.entry.id, isError: result.message.isError === true, status: resultStatus, textPreview: safePreview(resultText, limits.maxPreviewChars).text, source: resultSource }
              : { present: false, status: "unconfirmed", reason: "missing-tool-result" },
            numbers: numbers.map((n) => n.value),
            source: callSource,
            shadowedByCompaction: callSource.shadowedByCompaction,
            replacedByContextEdit: callSource.replacedByContextEdit,
          });
        }
      }
      continue;
    }

    if (role === "custom") {
      const customType = typeof message.customType === "string" ? message.customType : "";
      if (DERIVED_CUSTOM_RE.test(customType)) {
        addDerivedExcluded(entry, seq, "derived-custom-message-not-evidence", { customType });
        continue;
      }
      const { text } = extractContentText(message.content);
      const source = sessionLocator(base, entry, { locatorKind: "entry", seq, messageSeq: seq });
      const numbers = addNumbers(text, entry, { seq, locatorKind: "entry", messageSeq: seq, category: "custom_message" });
      addCandidate({
        key: `delivery:${entry.id}`,
        kind: "delivery",
        category: "custom_message",
        customType: customType || null,
        status: "delivered",
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        textPreview: safePreview(text, limits.maxPreviewChars).text,
        numbers: numbers.map((n) => n.value),
        source,
        shadowedByCompaction: source.shadowedByCompaction,
        replacedByContextEdit: source.replacedByContextEdit,
      });
      continue;
    }

    if (role === "toolResult") {
      const callId = typeof message.toolCallId === "string" ? message.toolCallId : null;
      if (entry.id && processedResultIds.has(entry.id)) continue;
      if (callId && toolInfo.calls.has(callId)) {
        const call = toolInfo.calls.get(callId);
        if (ignoreCallIds.has(callId) && !toolInfo.duplicateCallIds.has(callId)) {
          addDerivedExcluded(entry, seq, "current-save-call-result-not-evidence", { toolName: call.toolName, callId });
          continue;
        }
        const category = classifyWorkflowTool(call.toolName);
        if (category === "excluded") {
          addDerivedExcluded(entry, seq, "derived-tool-result-not-evidence", { toolName: call.toolName, callId });
          continue;
        }
        if (call.seq < startSeq) {
          // call is before pass start but result is in pass: enumerate as unconfirmed anchor from result raw entry
          const resultText = extractContentText(message.content).text;
          const source = sessionLocator(base, entry, { locatorKind: "entry", seq, callId, toolName: call.toolName });
          const numbers = addNumbers(resultText, entry, { seq, locatorKind: "entry", callId, toolName: call.toolName, category: "tool_result" });
          addCandidate({
            key: `result_anchor:result:${entry.id}`,
            kind: "result_anchor",
            category: "tool_result",
            status: message.isError === true ? "failed" : "success",
            derivedNotEvidence: DERIVED_NOT_EVIDENCE,
            toolName: call.toolName,
            callId,
            callOutsidePass: true,
            result: { present: true, seq, entryId: entry.id, isError: message.isError === true, textPreview: safePreview(resultText, limits.maxPreviewChars).text },
            numbers: numbers.map((n) => n.value),
            source,
            shadowedByCompaction: source.shadowedByCompaction,
            replacedByContextEdit: source.replacedByContextEdit,
          });
          continue;
        }
        continue;
      }
      // orphan tool result
      const toolName = typeof message.toolName === "string" ? message.toolName : "unknown";
      if (EXCLUDED_TOOL_NAMES.has(toolName)) {
        addDerivedExcluded(entry, seq, "derived-tool-result-not-evidence", { toolName, callId });
        continue;
      }
      const resultText = extractContentText(message.content).text;
      const source = sessionLocator(base, entry, { locatorKind: "entry", seq, callId, toolName });
      const numbers = addNumbers(resultText, entry, { seq, locatorKind: "entry", callId, toolName, category: "tool_result" });
      addCandidate({
        key: `result_anchor:orphan:${entry.id}`,
        kind: "result_anchor",
        category: "tool_result",
        status: "unconfirmed",
        reason: "orphan-tool-result",
        derivedNotEvidence: DERIVED_NOT_EVIDENCE,
        toolName,
        callId,
        result: { present: true, seq, entryId: entry.id, isError: message.isError === true, textPreview: safePreview(resultText, limits.maxPreviewChars).text },
        numbers: numbers.map((n) => n.value),
        source,
        shadowedByCompaction: source.shadowedByCompaction,
        replacedByContextEdit: source.replacedByContextEdit,
      });
    }
  }

  if (candidatesTruncated) {
    truncated = true;
    pushGap("candidates-truncated", `candidate limit ${limits.maxCandidates} exceeded`);
  }
  if (indirectEvents.shell > 0 || indirectEvents.job > 0 || indirectEvents.subagent > 0) {
    const total = indirectEvents.shell + indirectEvents.job + indirectEvents.subagent;
    pushGap("indirect-writes-unknown", `${total} shell/job/subagent event(s): write/edit list cannot prove complete coverage`, { counts: { ...indirectEvents } });
  }
  for (const gap of coverageGaps) {
    const attestation = attestations[gap.code] ?? (gap.code === "indirect-writes-unknown" ? attestations.indirectWritesReviewed : null);
    const reason = typeof attestation === "string" ? attestation : isPlainObject(attestation) ? attestation.reason : null;
    if (isNonEmptyString(reason)) {
      gap.attested = true;
      gap.resolved = true;
      gap.attestationReason = reason;
    }
  }

  // Dispositions
  const dispositionInput = options.dispositions ?? options.candidateDispositions ?? {};
  const dispositionMap = new Map();
  if (Array.isArray(dispositionInput)) {
    for (const item of dispositionInput) {
      if (isPlainObject(item) && typeof (item.key ?? item.candidateKey) === "string") {
        dispositionMap.set(item.key ?? item.candidateKey, item);
      }
    }
  } else if (isPlainObject(dispositionInput)) {
    for (const [key, value] of Object.entries(dispositionInput)) dispositionMap.set(key, value);
  }
  const unknownDispositionKeys = [];
  for (const key of dispositionMap.keys()) {
    if (!candidates.some((c) => c.key === key)) unknownDispositionKeys.push(key);
  }
  if (unknownDispositionKeys.length > 0) warnings.push(`unknown-disposition-keys:${unknownDispositionKeys.length}`);

  // File verification specs
  const expectedFiles = new Map();
  const expectedInput = options.expectedFiles;
  if (Array.isArray(expectedInput)) {
    for (const item of expectedInput) {
      if (isPlainObject(item) && isNonEmptyString(item.path)) expectedFiles.set(item.path, item);
    }
  } else if (isPlainObject(expectedInput)) {
    for (const [path, value] of Object.entries(expectedInput)) {
      if (isPlainObject(value)) expectedFiles.set(path, { path, ...value });
    }
  }
  const archiveMap = isPlainObject(options.archiveMap) ? options.archiveMap : {};
  const pathSpecs = new Map();
  const addPathSpec = (path, role, category, candidateKey) => {
    if (!isNonEmptyString(path)) return;
    const key = `${path.split("\0")[0]}`;
    if (!pathSpecs.has(key)) pathSpecs.set(key, { path, roles: new Set(), categories: new Set(), candidateKeys: new Set() });
    const spec = pathSpecs.get(key);
    if (role) spec.roles.add(role);
    if (category) spec.categories.add(category);
    if (candidateKey) spec.candidateKeys.add(candidateKey);
  };
  for (const candidate of candidates) {
    if (!Array.isArray(candidate.paths)) continue;
    for (const p of candidate.paths) addPathSpec(p.path, p.role, candidate.category, candidate.key);
  }
  for (const path of expectedFiles.keys()) addPathSpec(path, "expected", "expected", null);

  const inspectPath = typeof options.inspectPath === "function" ? options.inspectPath : null;
  const fileExists = typeof options.fileExists === "function" ? options.fileExists : null;
  const readFile = typeof options.readFile === "function" ? options.readFile : null;
  const fileVerifications = [];
  const verificationByPath = new Map();
  const permissionFileMissing = permissionMissing.includes("file");

  for (const spec of pathSpecs.values()) {
    const expectation = expectedFiles.get(spec.path) ?? null;
    const categoryList = [...spec.categories];
    const roleList = [...spec.roles];
    let archivedPath = null;
    let mappingProvided = false;
    let mappingSource = null;
    if (Object.prototype.hasOwnProperty.call(archiveMap, spec.path) && isNonEmptyString(archiveMap[spec.path])) {
      archivedPath = archiveMap[spec.path];
      mappingProvided = true;
      mappingSource = "caller-archive-map";
    } else if (isNonEmptyString(expectation?.archivedPath)) {
      archivedPath = expectation.archivedPath;
      mappingProvided = true;
      mappingSource = "expected-files-archivedPath";
    }
    const requiresMapping = expectation?.logical === true || expectation?.archived === true || expectation?.requireArchiveMapping === true;
    const resolvedPath = mappingProvided ? archivedPath : requiresMapping ? null : spec.path;
    const defaultExists = categoryList.some((c) => c === "delete") || (categoryList.includes("move") && roleList.includes("source")) || (categoryList.includes("archive") && roleList.includes("source"));
    const exp = {
      exists: typeof expectation?.exists === "boolean" ? expectation.exists : requiresMapping && !mappingProvided ? true : !defaultExists,
      size: typeof expectation?.size === "number" ? expectation.size : null,
      sha256: typeof expectation?.sha256 === "string" ? expectation.sha256.toLowerCase() : null,
      provided: Boolean(expectation),
      sizeProvided: typeof expectation?.size === "number",
      sha256Provided: typeof expectation?.sha256 === "string",
    };
    const failures = [];
    let status = "ok";
    let exists = null;
    let readable = null;
    let size = null;
    let sha256 = null;

    if (permissionFileMissing) {
      status = "permission-missing";
      failures.push({ code: "permission-missing", message: "file read permission missing" });
    } else if (requiresMapping && !mappingProvided) {
      status = "failed";
      failures.push({ code: "missing-archive-mapping", message: `no caller archive mapping for ${spec.path}` });
    } else if (!inspectPath && !fileExists) {
      status = "unverified";
      failures.push({ code: "no-file-inspector", message: "no inspectPath/fileExists callback provided" });
    } else {
      try {
        let inspected;
        if (inspectPath) {
          inspected = inspectPath(resolvedPath, { originalPath: spec.path, role: roleList[0] ?? null, categories: categoryList, candidateKeys: [...spec.candidateKeys], mappingProvided });
        } else {
          inspected = { exists: fileExists(resolvedPath, { originalPath: spec.path, role: roleList[0] ?? null }) };
        }
        if (typeof inspected === "boolean") inspected = { exists: inspected };
        if (!isPlainObject(inspected)) throw new Error("inspector returned invalid result");
        if (typeof inspected.exists !== "boolean") throw new Error("inspector result missing boolean exists");
        exists = inspected.exists;
        readable = typeof inspected.readable === "boolean" ? inspected.readable : null;
        size = typeof inspected.size === "number" && Number.isFinite(inspected.size) ? inspected.size : null;
        sha256 = typeof inspected.sha256 === "string" ? inspected.sha256.toLowerCase() : null;
        if (inspected.error) failures.push({ code: "inspection-error", message: String(inspected.error) });
        if (exists && readable === false) failures.push({ code: "unreadable", message: "path exists but is not readable" });
        if (exists !== exp.exists) {
          failures.push({
            code: exp.exists ? "missing-path" : "unexpected-existing-path",
            message: exp.exists ? `path missing: ${resolvedPath}` : `path unexpectedly exists: ${resolvedPath}`,
            expected: exp.exists,
            actual: exists,
          });
        }
        if (exists && exp.sizeProvided) {
          if (size === null) failures.push({ code: "size-unavailable", message: "expected size was not reported by inspector" });
          else if (size !== exp.size) failures.push({ code: "size-mismatch", message: `size mismatch for ${resolvedPath}`, expected: exp.size, actual: size });
        }
        if (exists && exp.sha256Provided) {
          if (!sha256 && readFile) {
            try {
              const content = readFile(resolvedPath, { originalPath: spec.path, candidateKeys: [...spec.candidateKeys] });
              if (typeof content === "string" || Buffer.isBuffer(content)) sha256 = sha256Text(Buffer.isBuffer(content) ? content.toString("utf8") : content);
            } catch (error) {
              failures.push({ code: "read-error", message: String(error?.message ?? error) });
            }
          }
          if (!sha256) failures.push({ code: "hash-unavailable", message: "expected sha256 unavailable" });
          else if (sha256 !== exp.sha256) failures.push({ code: "sha256-mismatch", message: `sha256 mismatch for ${resolvedPath}`, expected: exp.sha256, actual: sha256 });
        }
      } catch (error) {
        failures.push({ code: "inspection-error", message: String(error?.message ?? error) });
      }
    }
    if (failures.length > 0 && status === "ok") status = "failed";
    const verification = {
      path: spec.path,
      roles: roleList,
      categories: categoryList,
      candidateKeys: [...spec.candidateKeys],
      resolvedPath,
      archivedPath: mappingProvided ? archivedPath : null,
      mappingProvided,
      mappingSource,
      exists,
      readable,
      size,
      sha256,
      expectation: exp.provided ? { exists: typeof expectation?.exists === "boolean" ? expectation.exists : null, size: exp.size, sha256: exp.sha256 } : null,
      status,
      failures,
    };
    fileVerifications.push(verification);
    verificationByPath.set(spec.path, verification);
    for (const candidateKey of spec.candidateKeys) {
      const candidate = candidates.find((c) => c.key === candidateKey);
      if (!candidate) continue;
      if (!Array.isArray(candidate.verifications)) candidate.verifications = [];
      candidate.verifications.push({ path: spec.path, role: roleList[0] ?? null, status, failures, resolvedPath, archivedPath: verification.archivedPath, mappingProvided });
    }
  }
  const verificationFailures = fileVerifications.filter((v) => v.status !== "ok");
  for (const candidate of candidates) {
    const failedVerifications = (candidate.verifications ?? []).filter((v) => v.status !== "ok");
    if (failedVerifications.length > 0) {
      candidate.verificationFailed = true;
      candidate.verificationFailureCodes = uniqueStrings(failedVerifications.flatMap((v) => v.failures.map((f) => f.code)));
    }
  }

  // Apply dispositions
  const unresolvedKeys = [];
  const invalidDispositionKeys = [];
  for (const candidate of candidates) {
    const provided = dispositionMap.has(candidate.key);
    const raw = provided ? normalizeDisposition(dispositionMap.get(candidate.key)) : null;
    let callerStatus = "unresolved";
    let reason = provided ? raw.reason ?? null : "no-disposition-provided";
    let valid = true;
    let error = null;
    if (provided) {
      if (raw.malformed || !DISPOSITION_STATUSES.includes(raw.status)) {
        valid = false;
        error = "invalid-status";
        callerStatus = "unresolved";
        invalidDispositionKeys.push(candidate.key);
      } else if (raw.status === "irrelevant-with-reason" && !isNonEmptyString(raw.reason)) {
        valid = false;
        error = "missing-reason";
        callerStatus = "unresolved";
        invalidDispositionKeys.push(candidate.key);
      } else {
        callerStatus = raw.status;
      }
    } else {
      valid = false;
      error = "missing-disposition";
    }
    candidate.callerDisposition = {
      status: callerStatus,
      reason,
      provided,
      valid,
      ...(error ? { error } : {}),
      ...(raw?.supersededBy ? { supersededBy: raw.supersededBy } : {}),
    };
    let effectiveStatus = callerStatus;
    let effectiveReason = reason;
    const unresolvedReasons = [];
    if (effectiveStatus === "unresolved") unresolvedReasons.push(provided ? reason ?? "unresolved" : "no-disposition-provided");
    if (candidate.verificationFailed) {
      if (effectiveStatus !== "unresolved") effectiveStatus = "unresolved";
      unresolvedReasons.push(`verification-failed:${candidate.verificationFailureCodes.join(",")}`);
      effectiveReason = "verification-failed";
    }
    candidate.disposition = {
      status: effectiveStatus,
      reason: effectiveReason,
      callerStatus,
      provided,
      valid,
      ...(error ? { error } : {}),
    };
    if (effectiveStatus === "unresolved") {
      candidate.unresolved = true;
      candidate.unresolvedReasons = unresolvedReasons;
      unresolvedKeys.push(candidate.key);
    } else {
      candidate.unresolved = false;
    }
  }

  // Readback
  const readbackContext = {
    sessionId,
    branchId,
    leafId,
    savedVersion: options.savedVersion ?? null,
    expectedState: options.expectedState ?? null,
    expectedContext: options.expectedContext ?? null,
    candidates: candidates.map((c) => ({ key: c.key, kind: c.kind, status: c.status, disposition: c.disposition.status })),
    dispositions: { allDisposed: unresolvedKeys.length === 0, unresolvedKeys },
    fileVerifications: fileVerifications.map((v) => ({ path: v.path, resolvedPath: v.resolvedPath, status: v.status, failures: v.failures })),
  };
  const readback = makeReadbackOutcome(options.readback, readbackContext);

  // Candidate summaries
  const byKind = {};
  const byCategory = {};
  const byStatus = {};
  const byDispositionStatus = {};
  for (const c of candidates) {
    byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
    byCategory[c.category] = (byCategory[c.category] ?? 0) + 1;
    byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;
    byDispositionStatus[c.disposition.status] = (byDispositionStatus[c.disposition.status] ?? 0) + 1;
  }
  const pathCandidates = candidates.filter((c) => c.kind === "write_event");
  const uniqueWritePaths = uniqueStrings(pathCandidates.flatMap((c) => (c.paths ?? []).map((p) => p.path)));

  // Closure
  const blockers = [];
  const unresolvedGaps = coverageGaps.filter((g) => !g.resolved);
  if (unresolvedGaps.length > 0) {
    for (const gap of unresolvedGaps) blockers.push({ code: gap.code, detail: gap.message });
  }
  if (truncated) blockers.push({ code: "scan-truncated", detail: "scan incomplete/truncated" });
  if (permissionMissing.length > 0 && !blockers.some((b) => b.code === "permission-missing")) {
    blockers.push({ code: "permission-missing", detail: permissionMissing.join(",") });
  }
  if (unresolvedKeys.length > 0) blockers.push({ code: "unresolved-candidates", detail: `${unresolvedKeys.length} candidate(s) unresolved or not validly disposed` });
  if (invalidDispositionKeys.length > 0) blockers.push({ code: "invalid-dispositions", detail: `${invalidDispositionKeys.length} invalid disposition(s)` });
  if (verificationFailures.length > 0) blockers.push({ code: "file-verification-failures", detail: `${verificationFailures.length} file verification failure(s)` });
  if (!readback.performed) blockers.push({ code: "readback-not-performed", detail: "post-save readback not provided" });
  else if (!readback.ok) blockers.push({ code: readback.dirty === true ? "readback-dirty" : "readback-failed", detail: readback.errors.join("; ") || "readback failed" });
  const derivedSourceViolation = candidates.some((c) => c.source?.derived !== false || ["compaction", "branch_summary", "context_edit"].includes(c.source?.entryType));
  if (derivedSourceViolation) blockers.push({ code: "derived-evidence-violation", detail: "derived entry used as evidence source" });
  const coverageComplete = unresolvedGaps.length === 0 && !truncated && permissionMissing.length === 0;
  const complete = blockers.length === 0;
  const dirtyBefore = typeof options.dirtyBefore === "boolean"
    ? options.dirtyBefore
    : typeof options.dirty === "boolean"
      ? options.dirty
      : isPlainObject(options.savedState) && typeof options.savedState.dirty === "boolean"
        ? options.savedState.dirty
        : true;
  const dirtyAfter = complete ? false : dirtyBefore;
  const dirty = {
    before: dirtyBefore,
    after: dirtyAfter,
    canClearDirty: complete,
    cleared: complete && dirtyBefore === true,
    requiresAttention: !complete,
  };

  candidates.sort((a, b) => (a.source?.seq ?? -1) - (b.source?.seq ?? -1) || String(a.key).localeCompare(String(b.key)));

  return {
    ok: true,
    kind: "save_work_preflight",
    schemaVersion: WORKFLOW_PREFLIGHT_SCHEMA_VERSION,
    sessionId,
    branchId,
    leafId,
    derivedNotEvidence: DERIVED_NOT_EVIDENCE,
    evidencePolicy: {
      derivedNotEvidence: true,
      rawOnly: true,
      disallowedSources: ["compaction", "branch_summary", "context_edit", "checkpoint", "card", "summary", "recall", "derived"],
      note: "Only raw branch entries are evidence; summaries/checkpoints/cards/recall/derived replacements are never evidence or approval.",
    },
    watermark: origin.watermark,
    scan: {
      startSeq,
      endSeq: effectiveEnd,
      branchEndSeq: endSeq,
      origin: origin.scanOrigin,
      entriesInPass: Math.max(0, effectiveEnd - startSeq + 1),
      truncated,
      limits,
    },
    compactionContext: {
      hadCompaction: compaction.hadCompaction,
      hadContextEdit: compaction.hadContextEdit,
      forcedPreflight: compaction.forcedPreflight,
      compactions: compaction.compactions,
      contextEdits: compaction.contextEdits,
      shadowedIntervals: compaction.shadowedIntervals,
      shadowedEntriesInPass: compaction.shadowedEntriesInPass,
      preStartShadowedCount: compaction.preStartShadowedCount,
      hints: compaction.hints,
    },
    derivedExcluded: { count: derivedExcluded.length, items: derivedExcluded },
    coverage: {
      complete: coverageComplete,
      scanComplete: !truncated,
      truncated,
      permissionMissing: uniqueStrings(permissionMissing),
      gaps: coverageGaps,
      indirectWrites: { detected: indirectEvents.shell + indirectEvents.job + indirectEvents.subagent > 0, counts: { ...indirectEvents } },
    },
    candidates,
    candidateCounts: {
      total: candidates.length,
      byKind,
      byCategory,
      byStatus,
      byDisposition: byDispositionStatus,
      writeEvents: pathCandidates.length,
      uniqueWritePaths: uniqueWritePaths.length,
      keyNumbers: byKind.key_number ?? 0,
      userMessages: byKind.user_requirement ?? 0,
      deliveries: byKind.delivery ?? 0,
    },
    writePaths: uniqueWritePaths,
    dispositions: {
      allDisposed: unresolvedKeys.length === 0,
      unresolvedKeys,
      invalidKeys: invalidDispositionKeys,
      unknownKeys: unknownDispositionKeys,
    },
    fileVerifications,
    verificationFailures: verificationFailures.map((v) => ({ path: v.path, resolvedPath: v.resolvedPath, status: v.status, failures: v.failures })),
    readback,
    dirty,
    complete,
    closure: {
      allowed: complete,
      blockers,
      unresolvedCandidates: unresolvedKeys.length,
      verificationFailures: verificationFailures.length,
      readbackOk: readback.ok === true && readback.performed === true,
      dirtyClearable: complete,
      coverageComplete,
    },
    warnings: uniqueStrings(warnings),
  };
}

// ---------------------------------------------------------------------------
// Locators + resume-work anchor
// ---------------------------------------------------------------------------

export function createWorkflowLocator(kind, fields = {}) {
  if (!WORKFLOW_LOCATOR_KINDS.includes(kind)) {
    return { ok: false, error: { code: "INVALID_LOCATOR_KIND", message: `unknown locator kind: ${kind}` } };
  }
  const input = isPlainObject(fields) ? { ...fields } : {};
  const provenanceKinds = new Set(["session", "branch", "entry", "tool_event"]);
  const provenanceOnly = provenanceKinds.has(kind);
  return {
    ok: true,
    locator: {
      kind,
      ...input,
      ...(provenanceOnly ? { provenanceOnly: true, grantsReadAccess: false, readOldBranch: false } : {}),
      readOnly: true,
    },
  };
}

export function resolveArchivePath(path, archiveMap) {
  if (!isNonEmptyString(path)) return { ok: false, originalPath: path ?? null, mapped: false, archivedPath: null, resolvedPath: null, missingMapping: true, reason: "invalid-path" };
  if (!isPlainObject(archiveMap) || !Object.prototype.hasOwnProperty.call(archiveMap, path)) {
    return { ok: true, originalPath: path, mapped: false, archivedPath: null, resolvedPath: null, missingMapping: true, reason: "no-caller-mapping" };
  }
  const mapped = archiveMap[path];
  if (!isNonEmptyString(mapped)) {
    return { ok: true, originalPath: path, mapped: false, archivedPath: null, resolvedPath: null, missingMapping: true, reason: "empty-caller-mapping" };
  }
  return { ok: true, originalPath: path, mapped: true, archivedPath: mapped, resolvedPath: mapped, missingMapping: false, reason: null };
}

export function resolveWorkflowLocator(locator, context = {}) {
  if (!isPlainObject(locator) || !WORKFLOW_LOCATOR_KINDS.includes(locator.kind)) {
    return { ok: false, kind: null, error: { code: "INVALID_LOCATOR", message: "locator must have a supported kind" }, accessGranted: false, readable: false, readOldBranch: false };
  }
  const kind = locator.kind;
  const currentSessionId = context.currentSessionId ?? null;
  const currentBranchId = context.currentBranchId ?? null;
  if (["session", "branch", "entry", "tool_event"].includes(kind)) {
    const oldSession = Boolean(
      (currentSessionId && locator.sessionId && locator.sessionId !== currentSessionId) ||
      (currentBranchId && locator.branchId && locator.branchId !== currentBranchId),
    );
    return {
      ok: true,
      kind,
      provenanceOnly: true,
      accessGranted: false,
      readable: false,
      readOldBranch: false,
      oldSession,
      reason: oldSession ? "old-session-or-branch-provenance-only" : "provenance-only-locator",
      note: "Old-session/branch locators are provenance references only; they do not grant access to read the old branch.",
    };
  }
  if (kind === "version") {
    return { ok: true, kind, provenanceOnly: true, accessGranted: false, readable: false, readOldBranch: false, version: locator.version ?? null, reason: "version-provenance" };
  }
  // artifact / logical_path / archive_mapping
  const originalPath = locator.originalPath ?? locator.path ?? null;
  const archiveMap = isPlainObject(context.archiveMap) ? context.archiveMap : {};
  const mapped = resolveArchivePath(originalPath, archiveMap);
  const explicitArchived = isNonEmptyString(locator.archivedPath) ? locator.archivedPath : null;
  const mappingProvided = mapped.mapped || Boolean(explicitArchived);
  const archivedPath = mapped.mapped ? mapped.archivedPath : explicitArchived;
  const requiresMapping = kind === "archive_mapping" || kind === "logical_path" || locator.logical === true || locator.archived === true || locator.requireArchiveMapping === true;
  let resolvedPath = mappingProvided ? archivedPath : kind === "artifact" ? originalPath : null;
  let missingMapping = requiresMapping && !mappingProvided;
  if (kind === "artifact" && !mappingProvided) resolvedPath = originalPath;
  if (locator.kind === "logical_path" && !mappingProvided) {
    return {
      ok: true,
      kind,
      provenanceOnly: false,
      accessGranted: false,
      readable: false,
      readOldBranch: false,
      originalPath,
      archivedPath: null,
      resolvedPath: null,
      mappingProvided: false,
      missingMapping: true,
      exists: null,
      requiresCheck: true,
      reason: "missing-caller-archive-mapping",
    };
  }
  let inspected = null;
  if (resolvedPath && typeof context.inspectPath === "function") {
    try {
      const result = context.inspectPath(resolvedPath, { originalPath, locatorKind: kind });
      inspected = typeof result === "boolean" ? { exists: result } : isPlainObject(result) ? result : null;
    } catch (error) {
      inspected = { error: String(error?.message ?? error) };
    }
  }
  return {
    ok: true,
    kind,
    provenanceOnly: false,
    accessGranted: false,
    readable: false,
    readOldBranch: false,
    originalPath,
    archivedPath: mappingProvided ? archivedPath : null,
    resolvedPath,
    mappingProvided,
    missingMapping,
    exists: inspected && typeof inspected.exists === "boolean" ? inspected.exists : null,
    size: inspected && typeof inspected.size === "number" ? inspected.size : null,
    sha256: inspected && typeof inspected.sha256 === "string" ? inspected.sha256 : null,
    requiresCheck: missingMapping || !resolvedPath || (inspected ? inspected.exists === false || Boolean(inspected.error) : true),
    reason: missingMapping ? "missing-caller-archive-mapping" : resolvedPath ? "path-resolved" : "unresolved-path",
  };
}

function normalizeWatermark(input, state) {
  let wm = input.watermark ?? state?.watermark ?? state?.lastSaveWorkWatermark ?? state?.lastSaveWork ?? null;
  if (wm == null && (state?.watermarkSeq !== undefined || input.watermarkSeq !== undefined)) {
    wm = { seq: state?.watermarkSeq ?? input.watermarkSeq };
  }
  if (Number.isInteger(wm)) wm = { seq: wm };
  if (isPlainObject(wm)) {
    const copy = { ...wm };
    if (copy.seq === undefined && copy.entryId === undefined && copy.version !== undefined) copy.seq = copy.seq ?? null;
    return copy;
  }
  return null;
}

function normalizeList(value) {
  if (Array.isArray(value)) return value;
  if (isNonEmptyString(value)) return [value];
  if (isPlainObject(value)) return Object.entries(value).map(([key, v]) => ({ id: key, text: typeof v === "string" ? v : JSON.stringify(v) }));
  return [];
}

function itemText(item) {
  if (typeof item === "string") return item;
  if (isPlainObject(item)) {
    if (isNonEmptyString(item.text)) return item.text;
    if (isNonEmptyString(item.title)) return item.title;
    if (isNonEmptyString(item.description)) return item.description;
    if (isNonEmptyString(item.path)) return item.path;
    return JSON.stringify(item);
  }
  return String(item ?? "");
}

function detectDecisionConflicts(savedDecisions, newerItems) {
  const conflicts = [];
  const savedById = new Map();
  for (const item of savedDecisions) {
    if (isPlainObject(item) && isNonEmptyString(item.id)) savedById.set(item.id, itemText(item));
  }
  for (const item of newerItems) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id)) continue;
    if (!savedById.has(item.id)) continue;
    const savedText = savedById.get(item.id);
    const newerText = itemText(item);
    if (newerText !== savedText) {
      conflicts.push({
        type: "decision-conflict",
        id: item.id,
        saved: savedText,
        newer: newerText,
        requiresCheck: true,
        resolution: "saved-anchor-kept; newer-change-not-applied",
      });
    }
  }
  return conflicts;
}

export function buildResumeWorkAnchor(input = {}) {
  const state = isPlainObject(input.state) ? input.state : isPlainObject(input.savedState) ? input.savedState : null;
  const contextText = isNonEmptyString(input.contextText)
    ? input.contextText
    : isNonEmptyString(input.context)
      ? input.context
      : isNonEmptyString(input.stateText)
        ? input.stateText
        : null;
  if (!state && !contextText) {
    return {
      ok: false,
      kind: "resume_work_anchor",
      schemaVersion: WORKFLOW_PREFLIGHT_SCHEMA_VERSION,
      error: { code: "NO_AUTHORITATIVE_STATE", message: "caller-provided state object or CONTEXT text is required (LLM summaries are not accepted)" },
      readOnly: true,
      writesSession: false,
    };
  }
  const maxChars = Number.isInteger(input.maxChars) && input.maxChars > 0 ? input.maxChars : Number.isInteger(input.maxTokens) && input.maxTokens > 0 ? input.maxTokens * 4 : 8000;
  const currentSessionId = input.currentSessionId ?? input.sessionId ?? state?.sessionId ?? null;
  const currentBranchId = input.currentBranchId ?? input.branchId ?? state?.branchId ?? null;
  const archiveMap = isPlainObject(input.archiveMap) ? input.archiveMap : isPlainObject(state?.archiveMap) ? state.archiveMap : isPlainObject(state?.archive_mappings) ? state.archive_mappings : {};
  const inspectPath = typeof input.inspectPath === "function" ? input.inspectPath : null;

  const savedVersion = input.version ?? input.savedVersion ?? state?.savedVersion ?? state?.version ?? state?.stateVersion ?? null;
  const watermark = normalizeWatermark(input, state);
  const dirty = typeof input.dirty === "boolean" ? input.dirty : typeof state?.dirty === "boolean" ? state.dirty : null;
  const source = {
    authoritative: true,
    llmSummary: false,
    derived: false,
    types: [state ? "state" : null, contextText ? "context" : null].filter(Boolean),
    stateProvided: Boolean(state),
    contextProvided: Boolean(contextText),
    statePath: input.statePath ?? state?.path ?? state?.source ?? null,
    contextLabel: input.contextLabel ?? null,
    note: "Explicit caller-provided PhysGo state/CONTEXT; not an LLM summary.",
  };

  const phase = state?.phase ?? state?.currentPhase ?? null;
  const plan = state?.plan ?? null;
  const goal = input.goal ?? state?.goal ?? null;
  const constraints = normalizeList(input.constraints ?? state?.constraints);
  const decisions = normalizeList(input.decisions ?? state?.decisions);
  const pendingTodos = normalizeList(input.pendingTodos ?? state?.pendingTodos ?? state?.pending_todos);
  const openQuestions = normalizeList(input.openQuestions ?? state?.openQuestions ?? state?.open_questions);
  const results = normalizeList(input.results ?? state?.results);
  const evidenceInput = input.evidence ?? state?.evidence ?? [];

  // Newer / post-watermark material: preserved, never overwritten by anchor.
  const newerFromInput = [];
  const pushNewer = (item, origin) => {
    if (item == null) return;
    if (Array.isArray(item)) {
      for (const one of item) pushNewer(one, origin);
      return;
    }
    if (isNonEmptyString(item)) {
      newerFromInput.push({ kind: "change", text: item, origin });
      return;
    }
    if (isPlainObject(item)) {
      newerFromInput.push({
        kind: item.kind ?? item.type ?? "change",
        id: item.id ?? null,
        text: itemText(item),
        seq: item.seq ?? null,
        origin,
      });
    }
  };
  pushNewer(input.newer, "input.newer");
  pushNewer(input.newerDecisions, "input.newerDecisions");
  pushNewer(input.unsavedChanges, "input.unsavedChanges");
  pushNewer(input.postWatermark?.items ?? input.postWatermark?.decisions ?? input.postWatermark, "input.postWatermark");
  if (isPlainObject(input.currentState)) {
    const currentDecisions = normalizeList(input.currentState.decisions);
    const savedIds = new Set(decisions.filter((d) => isPlainObject(d) && d.id).map((d) => d.id));
    for (const d of currentDecisions) {
      if (isPlainObject(d) && d.id && !savedIds.has(d.id)) pushNewer({ ...d, kind: "decision" }, "currentState.decisions");
    }
  }
  const computedConflicts = detectDecisionConflicts(decisions, [...newerFromInput, ...normalizeList(input.currentState?.decisions)]);
  const inputConflicts = [];
  for (const item of Array.isArray(input.conflicts) ? input.conflicts : []) {
    if (isNonEmptyString(item)) inputConflicts.push({ type: "reported-conflict", text: item, requiresCheck: true });
    else if (isPlainObject(item)) inputConflicts.push({ ...item, requiresCheck: true });
  }
  // dedupe conflicts by id+text
  const uniqueConflicts = [];
  const conflictSeen = new Set();
  for (const conflict of [...computedConflicts, ...inputConflicts]) {
    const k = `${conflict.id ?? conflict.type}\0${conflict.newer ?? conflict.text ?? JSON.stringify(conflict)}`;
    if (conflictSeen.has(k)) continue;
    conflictSeen.add(k);
    uniqueConflicts.push(conflict);
  }
  const afterWatermark = {
    hasNewer: newerFromInput.length > 0 || uniqueConflicts.length > 0,
    items: newerFromInput,
    conflicts: uniqueConflicts,
    watermarkSaved: watermark,
    watermarkCurrent: input.currentWatermark ?? input.currentState?.watermark ?? null,
    preserved: true,
    overwritesNewer: false,
    note: "Post-watermark/newer changes are shown separately and never overwrite the saved authoritative anchor; conflicts require user/host verification.",
  };

  // Locators
  const rawLocators = [];
  const inputLocators = [];
  for (const item of [...(Array.isArray(input.locators) ? input.locators : []), ...(Array.isArray(state?.locators) ? state.locators : [])]) {
    if (isPlainObject(item) && WORKFLOW_LOCATOR_KINDS.includes(item.kind)) inputLocators.push({ ...item });
  }
  if (currentSessionId) rawLocators.push({ kind: "session", sessionId: currentSessionId });
  if (currentBranchId) rawLocators.push({ kind: "branch", sessionId: currentSessionId, branchId: currentBranchId });
  if (savedVersion != null && savedVersion !== "") rawLocators.push({ kind: "version", version: String(savedVersion) });
  if (isPlainObject(watermark)) {
    rawLocators.push({
      kind: watermark.entryId ? "entry" : watermark.callId ? "tool_event" : "entry",
      sessionId: watermark.sessionId ?? currentSessionId,
      branchId: watermark.branchId ?? currentBranchId,
      entryId: watermark.entryId ?? null,
      seq: Number.isInteger(watermark.seq) ? watermark.seq : null,
      callId: watermark.callId ?? null,
      toolName: watermark.toolName ?? null,
    });
  }
  // evidence paths + archive mappings
  const evidenceStatuses = [];
  const evidenceList = Array.isArray(evidenceInput) ? evidenceInput : typeof evidenceInput === "string" ? [evidenceInput] : [];
  for (const item of evidenceList) {
    const path = typeof item === "string" ? item : isPlainObject(item) ? item.path ?? item.file ?? null : null;
    if (!isNonEmptyString(path)) continue;
    const logical = isPlainObject(item) && (item.logical === true || item.kind === "logical_path");
    const archived = isPlainObject(item) && item.archived === true;
    const explicitArchived = isPlainObject(item) && isNonEmptyString(item.archivedPath) ? item.archivedPath : null;
    const mapped = resolveArchivePath(path, archiveMap);
    const mappingProvided = mapped.mapped || Boolean(explicitArchived);
    const archivedPath = mapped.mapped ? mapped.archivedPath : explicitArchived;
    let locator;
    let status;
    if (logical || (archived && !mappingProvided)) {
      locator = {
        kind: "logical_path",
        path,
        resolvedPath: null,
        mappingProvided: false,
        missingMapping: true,
        exists: null,
        requiresCheck: true,
        ...(logical ? { logicalPath: true } : { archived: true }),
      };
      status = { path, kind: "logical_path", resolvedPath: null, archivedPath: null, mappingProvided: false, missingMapping: true, exists: null, requiresCheck: true, reason: "missing-caller-archive-mapping" };
    } else if (mappingProvided) {
      let inspected = null;
      if (inspectPath && archivedPath) {
        try {
          const raw = inspectPath(archivedPath, { originalPath: path, locatorKind: "archive_mapping" });
          inspected = typeof raw === "boolean" ? { exists: raw } : isPlainObject(raw) ? raw : null;
        } catch (error) {
          inspected = { error: String(error?.message ?? error) };
        }
      }
      const exists = inspected && typeof inspected.exists === "boolean" ? inspected.exists : null;
      locator = {
        kind: "archive_mapping",
        originalPath: path,
        path,
        archivedPath,
        resolvedPath: archivedPath,
        mappingProvided: true,
        mappingSource: mapped.mapped ? "caller-archive-map" : "evidence-archivedPath",
        exists,
        size: inspected && typeof inspected.size === "number" ? inspected.size : null,
        sha256: inspected && typeof inspected.sha256 === "string" ? inspected.sha256 : null,
        requiresCheck: exists === false || Boolean(inspected?.error) || (inspected === null && Boolean(inspectPath)),
        reason: exists === false ? "archived-path-missing" : inspected?.error ? "inspection-error" : inspected ? "resolved" : "unverified",
      };
      status = {
        path,
        kind: "archive_mapping",
        resolvedPath: archivedPath,
        archivedPath,
        mappingProvided: true,
        missingMapping: false,
        exists,
        requiresCheck: locator.requiresCheck,
        reason: locator.reason,
      };
    } else {
      let inspected = null;
      if (inspectPath) {
        try {
          const raw = inspectPath(path, { originalPath: path, locatorKind: "artifact" });
          inspected = typeof raw === "boolean" ? { exists: raw } : isPlainObject(raw) ? raw : null;
        } catch (error) {
          inspected = { error: String(error?.message ?? error) };
        }
      }
      const exists = inspected && typeof inspected.exists === "boolean" ? inspected.exists : null;
      locator = {
        kind: "artifact",
        path,
        resolvedPath: path,
        mappingProvided: false,
        exists,
        size: inspected && typeof inspected.size === "number" ? inspected.size : null,
        sha256: inspected && typeof inspected.sha256 === "string" ? inspected.sha256 : null,
        requiresCheck: exists === false || Boolean(inspected?.error) || (inspected === null && Boolean(inspectPath)),
        reason: exists === false ? "path-missing" : inspected?.error ? "inspection-error" : inspected ? "resolved" : "unverified",
      };
      status = { path, kind: "artifact", resolvedPath: path, archivedPath: null, mappingProvided: false, missingMapping: false, exists, requiresCheck: locator.requiresCheck, reason: locator.reason };
    }
    rawLocators.push(locator);
    evidenceStatuses.push(status);
  }
  // explicit archiveMap entries (caller mapping only)
  const archiveMappings = Object.entries(archiveMap).map(([originalPath, archivedPath]) => ({
    originalPath,
    archivedPath: isNonEmptyString(archivedPath) ? archivedPath : null,
    mappingProvided: isNonEmptyString(archivedPath),
  }));

  const normalizeLocatorForAnchor = (loc) => {
    const kind = loc.kind;
    if (["session", "branch", "entry", "tool_event"].includes(kind)) {
      const oldSession = Boolean(
        (currentSessionId && loc.sessionId && loc.sessionId !== currentSessionId) ||
        (currentBranchId && loc.branchId && loc.branchId !== currentBranchId),
      );
      return {
        ...loc,
        kind,
        provenanceOnly: true,
        grantsReadAccess: false,
        readOldBranch: false,
        oldSession,
        ...(oldSession ? { reason: "old-session-or-branch-provenance-only" } : {}),
      };
    }
    if (kind === "version") return { ...loc, kind, provenanceOnly: true, grantsReadAccess: false, readOldBranch: false };
    if (kind === "artifact" || kind === "logical_path" || kind === "archive_mapping") {
      return { ...loc, kind, grantsReadAccess: false, provenanceOnly: false };
    }
    return { ...loc, grantsReadAccess: false };
  };
  const locators = [...inputLocators, ...rawLocators].map(normalizeLocatorForAnchor);

  // Missing fields / requiresCheck
  const missingFields = [];
  if (savedVersion == null || savedVersion === "") missingFields.push("savedVersion");
  if (!watermark || (!Number.isInteger(watermark.seq) && !isNonEmptyString(watermark.entryId))) missingFields.push("watermark");
  if (!source.stateProvided && !source.contextProvided) missingFields.push("source");
  if (dirty === null) missingFields.push("dirty");
  const requiresCheck = [];
  for (const field of missingFields) requiresCheck.push({ code: `missing-${field}`, detail: `authoritative ${field} missing; shown as unknown, not fabricated`, requiresCheck: true });
  for (const conflict of uniqueConflicts) requiresCheck.push({ code: "conflict", detail: conflict, requiresCheck: true });
  for (const status of evidenceStatuses) {
    if (status.missingMapping) requiresCheck.push({ code: "missing-archive-mapping", detail: { path: status.path }, requiresCheck: true });
    else if (status.exists === false) requiresCheck.push({ code: "path-missing", detail: { path: status.path, resolvedPath: status.resolvedPath }, requiresCheck: true });
    else if (status.requiresCheck) requiresCheck.push({ code: status.reason ?? "path-needs-check", detail: { path: status.path, resolvedPath: status.resolvedPath }, requiresCheck: true });
  }
  const needsCheck = requiresCheck.length > 0;

  // Context excerpt bounded
  const contextChars = contextText ? contextText.length : 0;
  const contextExcerpt = contextText ? truncateText(contextText, Math.min(2000, Math.max(200, Math.floor(maxChars / 3)))).text : null;
  const contextTruncated = contextText ? contextText.length > contextExcerpt.length : false;

  // Build anchor text (bounded hard cap)
  const lines = [];
  const pushLine = (line) => lines.push(line);
  pushLine("[PhysGo authoritative state anchor · NOT an LLM summary · source=state/CONTEXT]");
  pushLine(`- savedVersion: ${savedVersion ?? "?"}`);
  pushLine(`- watermark: ${watermark ? JSON.stringify(watermark) : "?"}`);
  pushLine(`- source: ${source.types.join("+")} (authoritative=${source.authoritative}, llmSummary=false)`);
  pushLine(`- dirty: ${dirty === null ? "?" : String(dirty)}`);
  pushLine("## Phase / Plan / Goal");
  pushLine(`- phase: ${phase ?? "?"}; plan: ${typeof plan === "object" && plan !== null ? JSON.stringify(plan) : plan ?? "?"}; goal: ${typeof goal === "object" && goal !== null ? JSON.stringify(goal) : goal ?? "?"}`);
  pushLine("## Constraints / Decisions");
  if (constraints.length) for (const c of constraints) pushLine(`- constraint: ${itemText(c)}`);
  if (decisions.length) for (const d of decisions) pushLine(`- decision: ${itemText(d)}${isPlainObject(d) && d.id ? ` [id=${d.id}]` : ""}`);
  if (!constraints.length && !decisions.length) pushLine("- (none provided)");
  pushLine("## Pending Todos / Open Questions");
  if (pendingTodos.length) for (const t of pendingTodos) pushLine(`- todo: ${itemText(t)}`);
  if (openQuestions.length) for (const q of openQuestions) pushLine(`- open: ${itemText(q)}`);
  if (!pendingTodos.length && !openQuestions.length) pushLine("- (none provided)");
  pushLine("## Results / Evidence");
  if (results.length) for (const r of results.slice(0, 10)) pushLine(`- result: ${itemText(r)}`);
  if (evidenceStatuses.length) for (const e of evidenceStatuses) pushLine(`- evidence: ${e.path} -> kind=${e.kind} resolved=${e.resolvedPath ?? "MISSING_MAPPING"} exists=${e.exists === null ? "?" : e.exists}${e.requiresCheck ? " [needs-check]" : ""}`);
  if (!results.length && !evidenceStatuses.length) pushLine("- (none provided)");
  if (contextExcerpt) {
    pushLine("## CONTEXT 原文摘录（非摘要，有界）");
    pushLine(contextExcerpt);
  }
  pushLine("## After-Watermark / Newer Changes (未保存；不覆盖保存锚点)");
  if (afterWatermark.hasNewer) {
    for (const item of afterWatermark.items) pushLine(`- newer: ${item.kind}${item.id ? ` [id=${item.id}]` : ""}: ${item.text}`);
    for (const conflict of uniqueConflicts) pushLine(`- CONFLICT: ${conflict.id} saved="${conflict.saved}" newer="${conflict.newer}" [requires check]`);
  } else {
    pushLine("- (none reported)");
  }
  pushLine("## Conflicts / Needs Check");
  if (requiresCheck.length) for (const r of requiresCheck) pushLine(`- [needs-check] ${r.code}${typeof r.detail === "string" ? `: ${r.detail}` : r.detail?.path ? `: ${r.detail.path}` : ""}`);
  else pushLine("- none");
  pushLine("## Locators (provenance; old-session locators grant no branch read access)");
  let renderedLocators = 0;
  for (const loc of locators) {
    if (renderedLocators >= 12) { pushLine("- …more locators truncated"); break; }
    const summary = loc.kind === "session" ? `session=${loc.sessionId ?? "?"}`
      : loc.kind === "branch" ? `branch=${loc.branchId ?? "?"} session=${loc.sessionId ?? "?"}`
      : loc.kind === "entry" || loc.kind === "tool_event" ? `entry=${loc.entryId ?? "?"} seq=${loc.seq ?? "?"}${loc.callId ? ` call=${loc.callId}` : ""}`
      : loc.kind === "version" ? `version=${loc.version ?? "?"}`
      : loc.kind === "archive_mapping" ? `archive ${loc.originalPath} -> ${loc.archivedPath ?? "?"}`
      : loc.kind === "logical_path" ? `logical ${loc.path} -> ${loc.resolvedPath ?? "MISSING_MAPPING"}`
      : `artifact ${loc.path} resolved=${loc.resolvedPath ?? "?"}`;
    pushLine(`- ${loc.kind}${loc.oldSession ? " [OLD-SESSION provenance-only]" : ""}: ${summary}`);
    renderedLocators += 1;
  }
  pushLine("## Resume Payload Protection");
  pushLine(`- ${RESUME_PAYLOAD_PROTECTION_HINT}`);
  const fullText = lines.join("\n");
  let anchorText = fullText;
  let boundedTruncated = false;
  if (fullText.length > maxChars) {
    anchorText = truncateText(fullText, maxChars).text;
    boundedTruncated = true;
  }
  const bounded = {
    maxChars,
    chars: anchorText.length,
    estimatedTokens: Math.ceil(anchorText.length / 4),
    truncated: boundedTruncated || contextTruncated,
    contextTruncated,
  };

  return {
    ok: true,
    kind: "resume_work_anchor",
    schemaVersion: WORKFLOW_PREFLIGHT_SCHEMA_VERSION,
    authoritative: true,
    llmSummary: false,
    derived: false,
    readOnly: true,
    writesSession: false,
    autoExecute: false,
    autoReshape: false,
    savedVersion,
    watermark,
    source,
    dirty,
    phase,
    plan,
    goal,
    constraints,
    decisions,
    pendingTodos,
    openQuestions,
    results,
    context: { provided: Boolean(contextText), chars: contextChars, excerpt: contextExcerpt, truncated: contextTruncated },
    afterWatermark,
    conflicts: uniqueConflicts,
    missingFields,
    requiresCheck,
    needsCheck,
    locators,
    archiveMappings,
    evidence: evidenceStatuses,
    anchorText,
    bounded,
    resumePayloadProtection: { ...RESUME_PAYLOAD_PROTECTION, hint: RESUME_PAYLOAD_PROTECTION_HINT },
    notice: RESUME_ANCHOR_NOTICE,
  };
}
