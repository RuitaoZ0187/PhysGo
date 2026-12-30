// Frozen Full v2 manuscript/TeX domain constants.
// Pure data only: no filesystem/Pi/process/network imports.

export const MANUSCRIPT_ACTIONS = [
	"init_project",
	"write_brief",
	"write_draft",
	"write_section",
	"review",
	"translate",
	"translate_check",
	"compile",
	"render",
	"backup",
	"restore",
	"export_bib",
] as const;

export type ManuscriptAction = (typeof MANUSCRIPT_ACTIONS)[number];

export const MANUSCRIPT_MODES = ["report", "tutorial", "note", "manuscript"] as const;

export type ManuscriptMode = (typeof MANUSCRIPT_MODES)[number];

export const MANUSCRIPT_DEPTHS = ["quick", "standard", "deep"] as const;

export type ManuscriptDepth = (typeof MANUSCRIPT_DEPTHS)[number];

export const MANUSCRIPT_ROOT_DIR = "project" as const;

export const MAIN_TEX_PATH = "project/main.tex" as const;

export const MAIN_ZH_TEX_PATH = "project/main.zh.tex" as const;

export const MAIN_PDF_PATH = "project/main.pdf" as const;

export const MAIN_BRIEF_PATH = "project/main.brief.md" as const;

export const PROJECT_BIB_PATH = "project/ref.bib" as const;

export const MANUSCRIPT_BUILD_DIR = "project/build" as const;

export const MANUSCRIPT_FIGURES_DIR = "project/figures" as const;

export const MANUSCRIPT_BACKUP_DIR = "project/backup" as const;

export const MAIN_BACKUP_PREFIX = "pdf-" as const;

export const SOURCE_BIB_PATH = "references/ref.bib" as const;

export const TRANSLATION_LEDGER_PATH = "project/translation/ledger.json" as const;

export const TERMINOLOGY_LEDGER_PATH = "project/translation/terminology.json" as const;

export const GLOSSARY_LEDGER_PATH = "project/translation/glossary.json" as const;

export const MANUSCRIPT_BACKUP_SCHEMA_VERSION = "pg-manuscript-backup-1" as const;

export const MANUSCRIPT_BRIEF_SCHEMA_VERSION = "pg-manuscript-brief-1" as const;

export const MANUSCRIPT_REVIEW_SCHEMA_VERSION = "pg-tex-review-1" as const;

export const MANUSCRIPT_TRANSLATE_RESULT_SCHEMA_VERSION = "pg-tex-translate-1" as const;

export const AUDIT_KINDS = [
	"citation",
	"units",
	"tex",
	"translation",
	"report-numbers",
	"claim-source",
	"manuscript-evidence",
] as const;

export type AuditKind = (typeof AUDIT_KINDS)[number];

export const AUDIT_BLOCKED_BOUNDARY = {
	compile: "BLOCKED",
	visual: "BLOCKED",
	live: "BLOCKED",
	note: "Read-only local deterministic audit: no compilation, no rendered visual verification, no live network verification, no disk writes.",
} as const;

export const MANUSCRIPT_BLOCKED_BOUNDARY = {
	compile: "BLOCKED",
	visual: "BLOCKED",
	live: "BLOCKED",
	note: "Deterministic offline manuscript checks only; real compilation requires the configured host process port and real visual review requires rendered pages plus the eyes fallback (BLOCKED offline).",
} as const;

export function isManuscriptAction(value: unknown): value is ManuscriptAction {
	return typeof value === "string" && (MANUSCRIPT_ACTIONS as readonly string[]).includes(value);
}

export function isManuscriptMode(value: unknown): value is ManuscriptMode {
	return typeof value === "string" && (MANUSCRIPT_MODES as readonly string[]).includes(value);
}

export function isManuscriptDepth(value: unknown): value is ManuscriptDepth {
	return typeof value === "string" && (MANUSCRIPT_DEPTHS as readonly string[]).includes(value);
}
