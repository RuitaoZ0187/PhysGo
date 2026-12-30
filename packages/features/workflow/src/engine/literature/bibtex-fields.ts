// Shared scanning only. Import and audit normalize escaped values differently.
export function findMatchingBrace(text: string, openIndex: number, quotedFields = true): number {
	let depth = 1;
	let index = openIndex + 1;
	let quote = false;
	while (index < text.length) {
		const ch = text[index];
		if (ch === "\\") {
			index += 2;
			continue;
		}
		if (quote) {
			if (ch === '"') quote = false;
			index += 1;
			continue;
		}
		if (quotedFields && ch === '"') {
			quote = true;
			index += 1;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return index;
		}
		index += 1;
	}
	return -1;
}

export function findMatchingParen(text: string, openIndex: number, quotedFields = true): number {
	let depth = 1;
	let braceDepth = 0;
	let index = openIndex + 1;
	let quote = false;
	while (index < text.length) {
		const ch = text[index];
		if (ch === "\\") {
			index += 2;
			continue;
		}
		if (quote) {
			if (ch === '"') quote = false;
			index += 1;
			continue;
		}
		if (quotedFields && ch === '"') {
			quote = true;
			index += 1;
			continue;
		}
		if (ch === "{") braceDepth += 1;
		else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
		else if (braceDepth === 0) {
			if (ch === "(") depth += 1;
			else if (ch === ")") {
				depth -= 1;
				if (depth === 0) return index;
			}
		}
		index += 1;
	}
	return -1;
}

export function splitTopLevelFields(body: string): readonly string[] {
	const parts: string[] = [];
	let depth = 0;
	let quote = false;
	let start = 0;
	for (let index = 0; index < body.length; index += 1) {
		const ch = body[index];
		if (ch === "\\") {
			index += 1;
			continue;
		}
		if (quote) {
			if (ch === '"') quote = false;
			continue;
		}
		if (depth === 0 && ch === '"') {
			quote = true;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}" && depth > 0) depth -= 1;
		else if (ch === "," && depth === 0) {
			parts.push(body.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(body.slice(start));
	return parts;
}
