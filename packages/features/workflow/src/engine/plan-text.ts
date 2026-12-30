// Shared Markdown syntax only. Each plan owns its sections, statuses and approval rules.
export type PlainRecord = Record<string, unknown>;

const PLACEHOLDER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|待补|待定|占位|未填写|\.{3,}|…+)$/i;

export const MARKDOWN_HEADING_PATTERN = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

export const EXPLICIT_FIELD_PATTERN = /^\s*(?:[-*+]\s*)?([A-Za-z][A-Za-z0-9 _-]*|[\u3400-\u9fff]+)\s*[:：]\s*(.*)$/;

export function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasDefined(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

export function normalizeKey(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[\s_-]+/g, "")
		.trim();
}

export function stripBullet(line: string): string {
	return line
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
		.trim();
}

export function isPlaceholderText(value: string): boolean {
	const cleaned = stripBullet(value)
		.toLowerCase()
		.replace(/[。.!！?？:：]+$/g, "")
		.trim();
	return cleaned.length === 0 || PLACEHOLDER_PATTERN.test(cleaned);
}

export function meaningfulLines(text: string): string[] {
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = stripBullet(raw);
		if (line.length === 0) continue;
		if (/^#{1,6}\s+/.test(raw.trim())) continue;
		out.push(line);
	}
	return out;
}

export function isPlaceholderOnly(text: string): boolean {
	const lines = meaningfulLines(text);
	return lines.length === 0 || lines.every((line) => isPlaceholderText(line));
}

export function normalizeApprover(raw: string): "user" | "ai" | "invalid" {
	const normalized = raw.trim().toLowerCase();
	if (
		/(?:^|[\s:_-])(ai|assistant|model|agent|bot|llm)(?:$|[\s:_-])/.test(normalized) ||
		normalized.includes("模型") ||
		normalized.includes("助手")
	) {
		return "ai";
	}
	if (
		/(?:^|[\s:_-])(user|human)(?:$|[\s:_-])/.test(normalized) ||
		normalized.includes("用户") ||
		normalized.includes("人工") ||
		normalized === "explicit_user" ||
		normalized === "user_approved" ||
		normalized === "user-approved"
	) {
		return "user";
	}
	return "invalid";
}
