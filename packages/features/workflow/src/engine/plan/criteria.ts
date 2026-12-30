import { WorkflowOperationError } from "../contracts/ports.ts";

// Keep the declaration in the approved PLAN bytes and in RUN.criteria.text.
// Revisions and old clients can compare it using their existing hashes.
export function deliveryTerms(text: string) {
	const m = /^\[delivery=(assessment|conclusion|threshold) review=(default|required)\]\s+(.+)$/.exec(text);
	if (m) return { mode: m[1], independent: m[2] === "required", description: m[3] };
	if (/^\[(?:delivery|review)\s*=/i.test(text))
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"Use [delivery=assessment|conclusion|threshold review=default|required] followed by a criterion.",
		);
	return undefined;
}

export function deliveryPreview(content: string, draft = false) {
	if (!/\[(?:delivery|review)\s*=/i.test(content))
		return draft ? "" : "\n未约定结构化交付条件。执行前请核对复核要求及不确定结果的处理。";
	const criteria = parsePlanCriteria(content);
	const lines = criteria.map((c) => {
		const terms = deliveryTerms(c.text);
		if (!terms) return c.id + " · 未声明交付条件，请核对 · " + c.text;
		const mode =
			terms.mode === "assessment"
				? "完成评估（证据不足须说明）"
				: terms.mode === "conclusion"
					? "给出确定结论"
					: "达到指定阈值";
		return [c.id, mode, terms.independent ? "须独立复核" : "沿用既有复核要求", terms.description].join(" · ");
	});
	if (!lines.length)
		throw new WorkflowOperationError("INVALID_INPUT", "Put delivery conditions in the PLAN completion criteria.");
	return "\n" + lines.join("\n");
}

export interface RunCriterion {
	readonly id: string;
	readonly text: string;
}

/**
 * Parse completion criteria from the approved PLAN ("完成标准：" or a
 * "## 完成标准" heading followed by bullet/C-id entries). A legacy PLAN without
 * that section yields [] and keeps the old single-dispatch completion path.
 * An explicit completion-criteria section must parse cleanly: duplicate ids,
 * >100 items, zero parseable items and mixed non-bullet lines fail closed.
 */
export function parsePlanCriteria(content: string): RunCriterion[] {
	type RawCriterion = { readonly explicitId?: string; readonly text: string };
	const lines = content.replace(/\r\n?/g, "\n").split("\n");
	const decodeHeader = (line: string): { readonly inline?: string } | null => {
		const trimmed = line.trim();
		const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
		const body = heading ? heading[2] : trimmed;
		const cleaned = body.replace(/^[-*]\s+/, "").replace(/^\*\*(.*?)\*\*/, "$1");
		const match = /^(?:完成标准|completion criteria)\s*(?:[:：]\s*(.*))?$/i.exec(cleaned);
		if (!match) return null;
		if (!heading && !/[:：]/.test(cleaned)) return null;
		return { inline: match[1]?.trim() };
	};
	const otherLabelRe =
		/^\s*(?:[-*]\s+)?(?:\*\*)?(?:大目标|小目标(?:（验证点）|验证点)?|工作路径|方法(?:指引)?|goal|objective|path|method)(?:\*\*)?\s*[:：]/i;
	const rawItems: RawCriterion[] = [];
	let seenSection = false;
	let inside = false;
	const parseItem = (raw: string, label: string): void => {
		let value = raw
			.trim()
			.replace(/^(?:[-*]|\d+[.)])\s+/, "")
			.trim();
		if (!value) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} contains an empty completion criterion`);
		}
		if (/^C\d+\s*[.、:：)）]\s*$/i.test(value)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} contains a completion criterion with empty text`);
		}
		let explicitId: string | undefined;
		const explicit = /^C(\d+)\s*[.、:：)）]\s*(.+)$/i.exec(value);
		if (explicit) {
			explicitId = `C${Number(explicit[1])}`;
			value = explicit[2].trim();
		}
		if (!value) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} contains a completion criterion with empty text`);
		}
		if (deliveryTerms(value) && value.length > 1000)
			throw new WorkflowOperationError("INVALID_INPUT", "Split delivery criteria longer than 1000 characters.");
		rawItems.push({ ...(explicitId !== undefined ? { explicitId } : {}), text: value.slice(0, 1000) });
	};
	for (const [index, line] of lines.entries()) {
		const header = decodeHeader(line);
		if (header) {
			seenSection = true;
			inside = true;
			if (header.inline !== undefined && header.inline.length > 0) {
				const parts = header.inline
					.split(/[;；]\s*(?=C\d+\s*[.、:：)）])/i)
					.map((part) => part.trim())
					.filter((part) => part.length > 0);
				for (const part of parts) parseItem(part, `PLAN line ${index + 1}`);
			}
			continue;
		}
		if (!inside) continue;
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (/^#{1,6}\s+/.test(trimmed) || otherLabelRe.test(line)) {
			inside = false;
			continue;
		}
		if (/^(?:[-*]|\d+[.)])\s+\S/.test(trimmed) || /^C\d+\s*[.、:：)）]\s*\S/i.test(trimmed)) {
			parseItem(trimmed, `PLAN line ${index + 1}`);
			continue;
		}
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`PLAN completion criteria line ${index + 1} is not a bullet or C-id item: ${trimmed.slice(0, 120)}`,
		);
	}
	if (!seenSection) return [];
	if (rawItems.length === 0) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"PLAN has an explicit completion criteria section but no parseable criteria items",
		);
	}
	if (rawItems.length > 100) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`PLAN completion criteria exceeds 100 items (${rawItems.length})`,
		);
	}
	const explicitIds = new Set<string>();
	for (const item of rawItems) {
		if (item.explicitId === undefined) continue;
		if (explicitIds.has(item.explicitId)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`PLAN has duplicate completion criterion id ${item.explicitId}`,
			);
		}
		explicitIds.add(item.explicitId);
	}
	const used = new Set(explicitIds);
	let auto = 0;
	const out: RunCriterion[] = [];
	for (const item of rawItems) {
		let id = item.explicitId;
		if (id === undefined) {
			do {
				auto += 1;
				id = `C${auto}`;
			} while (used.has(id));
			used.add(id);
		}
		out.push({ id, text: item.text });
	}
	return out;
}
