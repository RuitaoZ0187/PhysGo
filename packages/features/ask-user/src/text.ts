// Pure text helpers shared by the ask-user questionnaire model and formatting.

export const MAX_INPUT_POINTS = 8000;

export function codePointLength(text: string): number {
	let count = 0;
	for (const _ of String(text)) count += 1;
	return count;
}

function stripControlExceptNewline(text: string): string {
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export function sanitizeInputText(text: string): string {
	const normalized = String(text)
		.replace(/\r\n|[\r\n\t]/g, " ")
		.replace(/\u0085|\u2028|\u2029/g, " ");
	return stripControlExceptNewline(normalized);
}

export function flattenPaste(raw: string, maxPoints: number = MAX_INPUT_POINTS): { text: string; tooLong: boolean } {
	const flattened = sanitizeInputText(raw);
	if (codePointLength(flattened) > maxPoints) {
		return { text: "", tooLong: true };
	}
	return { text: flattened, tooLong: false };
}

export function escapeDisplay(text: string): string {
	return String(text)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, (ch) => {
			const code = ch.charCodeAt(0);
			return `\\x${code.toString(16).padStart(2, "0")}`;
		});
}
