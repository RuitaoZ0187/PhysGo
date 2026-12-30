// Pure offline TeX/BibTeX reference, table and numeric/unit audit helpers.
//
// Boundaries:
// - No network, no process execution, no filesystem writes, no dependencies.
// - Offline text/structure audit only. Real TeX compilation and rendered visual
//   verification are explicitly BLOCKED here (optional host/P1 connector work).
// - No global symbol/unit inference: unit conversions are applied only from an
//   explicitly supplied conversion table. Semantic/physical judgment remains C-level.

export type TexSeverity = "important" | "reminder" | "info";

export interface TexFinding {
	readonly code: string;
	readonly severity: TexSeverity;
	readonly message: string;
	readonly locator: string;
	readonly expected?: unknown;
	readonly actual?: unknown;
	readonly field?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function makeFinding(
	code: string,
	severity: TexSeverity,
	message: string,
	locator: string,
	extra: {
		readonly field?: string;
		readonly expected?: unknown;
		readonly actual?: unknown;
		readonly details?: Readonly<Record<string, unknown>>;
	} = {},
): TexFinding {
	return {
		code,
		severity,
		message,
		locator,
		...(extra.field !== undefined ? { field: extra.field } : {}),
		...(extra.expected !== undefined ? { expected: extra.expected } : {}),
		...(extra.actual !== undefined ? { actual: extra.actual } : {}),
		...(extra.details !== undefined ? { details: extra.details } : {}),
	};
}

function okFromFindings(findings: readonly TexFinding[]): boolean {
	return !findings.some((finding) => finding.severity === "important");
}

function lineAt(text: string, offset: number): number {
	let line = 1;
	const limit = Math.min(offset, text.length);
	for (let i = 0; i < limit; i += 1) {
		if (text.charCodeAt(i) === 10) line += 1;
	}
	return line;
}

function stripTexComments(text: string): string {
	const out = text.split("");
	let inComment = false;
	for (let i = 0; i < out.length; i += 1) {
		const ch = out[i];
		if (inComment) {
			if (ch === "\n") inComment = false;
			else out[i] = " ";
			continue;
		}
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "%") {
			inComment = true;
			out[i] = " ";
		}
	}
	return out.join("");
}

function normalizeTexUnit(raw: unknown): string | null {
	const text = nonEmptyString(raw);
	if (text === null) return null;
	let unit = text.trim();
	unit = unit.replace(/^\$+|\$+$/g, "").trim();
	unit = unit.replace(/\\mathrm\{([^{}]*)\}/g, "$1");
	unit = unit.replace(/\\text\{([^{}]*)\}/g, "$1");
	unit = unit.replace(/\\mathrm\s+([A-Za-z]+)/g, "$1");
	unit = unit.replace(/\\[,;:! ]/g, " ");
	unit = unit.replace(/~+/g, " ");
	unit = unit.replace(/\s+/g, " ").trim();
	return unit.length > 0 ? unit : null;
}

function parseNumericToken(raw: unknown): number | null {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw !== "string") return null;
	const text = raw.replace(/^\$+|\$+$/g, "").trim();
	if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
		const value = Number(text);
		return Number.isFinite(value) ? value : null;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Offline BibTeX/TeX reference audit.
// ---------------------------------------------------------------------------

export interface TexFileInput {
	readonly path?: string;
	readonly content: string;
	readonly locator?: string;
}

export interface TexReferenceAuditInput {
	readonly tex?: string;
	readonly files?: readonly TexFileInput[];
	readonly bibKeys?: readonly string[];
	readonly bibContent?: string;
	readonly bibEntries?: readonly unknown[];
	readonly locator?: string;
}

export interface TexReferenceAuditReport {
	readonly ok: boolean;
	readonly findings: readonly TexFinding[];
	readonly citedKeys: readonly string[];
	readonly labels: readonly string[];
	readonly duplicateLabels: readonly string[];
	readonly missingCiteKeys: readonly string[];
	readonly missingRefLabels: readonly string[];
	readonly warnings: readonly string[];
}

interface CommandGroup {
	readonly command: string;
	readonly arg: string;
	readonly line: number;
	readonly offset: number;
}

interface CommandGroupError {
	readonly command: string;
	readonly reason: string;
	readonly line: number;
	readonly offset: number;
}

function scanBracedCommands(
	content: string,
	commands: ReadonlySet<string>,
): { readonly groups: readonly CommandGroup[]; readonly errors: readonly CommandGroupError[] } {
	const groups: CommandGroup[] = [];
	const errors: CommandGroupError[] = [];
	const regex = /\\([A-Za-z]+)\*?/g;
	let match: RegExpExecArray | null = regex.exec(content);
	while (match !== null) {
		const command = match[1];
		if (commands.has(command)) {
			const startOffset = match.index;
			const line = lineAt(content, startOffset);
			let i = regex.lastIndex;
			while (i < content.length && /\s/.test(content[i])) i += 1;
			if (content[i] !== "{") {
				errors.push({ command, reason: "missing opening brace after command", line, offset: startOffset });
				regex.lastIndex = i;
			} else {
				const close = content.indexOf("}", i + 1);
				if (close === -1) {
					errors.push({ command, reason: "unclosed braced argument", line, offset: startOffset });
					regex.lastIndex = content.length;
				} else {
					const arg = content.slice(i + 1, close);
					groups.push({ command, arg, line, offset: startOffset });
					regex.lastIndex = close + 1;
				}
			}
		}
		match = regex.exec(content);
	}
	return { groups, errors };
}

interface CitationScan {
	readonly occurrences: readonly {
		readonly key: string;
		readonly command: string;
		readonly line: number;
		readonly locator: string;
	}[];
	readonly malformed: readonly {
		readonly command: string;
		readonly reason: string;
		readonly line: number;
		readonly locator: string;
	}[];
}

function scanCitations(content: string, docLocator: string): CitationScan {
	const occurrences: CitationScan["occurrences"][number][] = [];
	const malformed: CitationScan["malformed"][number][] = [];
	const regex = /\\([A-Za-z]+)\*?/g;
	let match: RegExpExecArray | null = regex.exec(content);
	while (match !== null) {
		const command = match[1];
		if (/^cite[A-Za-z]*$/.test(command) || command === "nocite") {
			const line = lineAt(content, match.index);
			let i = regex.lastIndex;
			while (i < content.length && /\s/.test(content[i])) i += 1;
			let malformedReason: string | null = null;
			while (content[i] === "[") {
				const closeBracket = content.indexOf("]", i + 1);
				if (closeBracket === -1) {
					malformedReason = "unclosed optional argument";
					i = content.length;
					break;
				}
				i = closeBracket + 1;
				while (i < content.length && /\s/.test(content[i])) i += 1;
			}
			if (malformedReason === null && content[i] !== "{") {
				malformedReason = "missing opening brace";
			}
			if (malformedReason === null) {
				const close = content.indexOf("}", i + 1);
				if (close === -1) {
					malformedReason = "unclosed citation key list";
				} else {
					const arg = content.slice(i + 1, close);
					if (arg.trim().length === 0) {
						malformedReason = "empty citation key list";
					} else {
						const parts = arg.split(",").map((part) => part.trim());
						if (parts.some((part) => part.length === 0)) {
							malformedReason = "empty key in citation list";
						}
						for (const key of parts) {
							if (key.length > 0)
								occurrences.push({ key, command, line, locator: `${docLocator}:line ${line}` });
						}
					}
					regex.lastIndex = close + 1;
				}
			}
			if (malformedReason !== null) {
				malformed.push({ command, reason: malformedReason, line, locator: `${docLocator}:line ${line}` });
			}
		}
		match = regex.exec(content);
	}
	return { occurrences, malformed };
}

function parseBibContentKeys(
	content: string,
	locator: string,
): { readonly keys: readonly string[]; readonly findings: readonly TexFinding[] } {
	const keys: string[] = [];
	const findings: TexFinding[] = [];
	const regex = /@\s*([A-Za-z]+)\s*\{\s*([^,\s{}]*)\s*,/g;
	let match: RegExpExecArray | null = regex.exec(content);
	while (match !== null) {
		const entryType = match[1].toLowerCase();
		if (entryType === "string" || entryType === "comment" || entryType === "preamble") {
			match = regex.exec(content);
			continue;
		}
		const key = match[2]?.trim() ?? "";
		const line = lineAt(content, match.index);
		const keyLocator = `${locator}:line ${line}`;
		if (key.length === 0) {
			findings.push(
				makeFinding("TEX_BIB_KEY_MISSING", "important", "BibTeX entry is missing a citation key.", keyLocator, {
					expected: "non-empty citation key",
					actual: "",
				}),
			);
		} else {
			keys.push(key);
		}
		match = regex.exec(content);
	}
	return { keys, findings };
}

export function auditTexReferences(input: TexReferenceAuditInput): TexReferenceAuditReport {
	const findings: TexFinding[] = [];
	const warnings: string[] = [];
	const citedOrder: string[] = [];
	const labelOrder: string[] = [];
	const duplicateLabels: string[] = [];
	const missingCiteKeys: string[] = [];
	const missingRefLabels: string[] = [];

	const docs: { readonly content: string; readonly locator: string }[] = [];
	if (typeof input?.tex === "string") {
		docs.push({ content: input.tex, locator: input.locator ?? "tex" });
	}
	if (Array.isArray(input?.files)) {
		input.files.forEach((file, index) => {
			if (file && typeof file.content === "string") {
				docs.push({
					content: file.content,
					locator: file.locator ?? file.path ?? `tex-file[${index}]`,
				});
			} else {
				findings.push(
					makeFinding(
						"TEX_FILE_INVALID",
						"important",
						"TeX file entry must contain text content.",
						`files[${index}]`,
						{ expected: "string content", actual: typeof file?.content },
					),
				);
			}
		});
	}
	if (docs.length === 0) {
		findings.push(
			makeFinding(
				"TEX_INPUT_MISSING",
				"reminder",
				"No TeX content supplied; reference audit had nothing to scan.",
				input?.locator ?? "tex",
				{
					expected: "tex string or files[]",
					actual: null,
				},
			),
		);
	}

	// Bibliography keys from explicit array, BibTeX content and/or entry objects.
	const bibKnown =
		input?.bibKeys !== undefined || typeof input?.bibContent === "string" || Array.isArray(input?.bibEntries);
	const bibKeySet = new Set<string>();
	const bibDuplicateSeen = new Map<string, string>();
	const registerBibKey = (rawKey: string, locator: string): void => {
		const key = rawKey.trim();
		if (key.length === 0) {
			findings.push(
				makeFinding("TEX_BIB_KEY_MISSING", "important", "BibTeX entry is missing a citation key.", locator, {
					expected: "non-empty citation key",
					actual: "",
				}),
			);
			return;
		}
		const firstLocator = bibDuplicateSeen.get(key);
		if (firstLocator !== undefined) {
			findings.push(
				makeFinding(
					"TEX_BIB_KEY_DUPLICATE",
					"important",
					`Duplicate BibTeX citation key "${key}" (first seen at ${firstLocator}).`,
					locator,
					{ expected: "unique citation key", actual: key, details: { firstLocator } },
				),
			);
		} else {
			bibDuplicateSeen.set(key, locator);
		}
		bibKeySet.add(key);
	};
	if (Array.isArray(input?.bibKeys)) {
		for (const [index, raw] of input.bibKeys.entries()) registerBibKey(String(raw), `bibKeys[${index}]`);
	}
	if (typeof input?.bibContent === "string") {
		const parsed = parseBibContentKeys(input.bibContent, input.locator ?? "bib");
		findings.push(...parsed.findings);
		for (const [index, key] of parsed.keys.entries()) registerBibKey(key, `bibContent[${index}]`);
	}
	if (Array.isArray(input?.bibEntries)) {
		input.bibEntries.forEach((raw, index) => {
			if (typeof raw === "string") registerBibKey(raw, `bibEntries[${index}]`);
			else if (isPlainRecord(raw)) {
				registerBibKey(String(raw.key ?? raw.citationKey ?? raw.id ?? ""), `bibEntries[${index}].key`);
			} else {
				findings.push(
					makeFinding(
						"TEX_BIB_ENTRY_INVALID",
						"important",
						"Bib entry must be a string key or object with key/citationKey/id.",
						`bibEntries[${index}]`,
						{ expected: "string or object", actual: typeof raw },
					),
				);
			}
		});
	}
	if (!bibKnown) {
		warnings.push("Bibliography keys were not provided; missing citation key check was skipped.");
	}

	// Scan labels and references in all documents.
	const allLabels: TexFinding[] = [];
	const referenced: { readonly label: string; readonly locator: string }[] = [];
	const firstLabelSeen = new Map<string, string>();
	const _missingCiteSet = new Set<string>();
	const missingCiteFirst = new Map<string, { locator: string; occurrences: { quote: string }[] }>();

	for (const doc of docs) {
		const stripped = stripTexComments(doc.content);
		const labelScan = scanBracedCommands(stripped, new Set(["label"]));
		for (const error of labelScan.errors) {
			allLabels.push(
				makeFinding(
					"TEX_LABEL_MALFORMED",
					"reminder",
					`Malformed \\${error.command}: ${error.reason}.`,
					`${doc.locator}:line ${error.line}`,
					{ expected: "\\label{key}", actual: error.reason },
				),
			);
		}
		for (const group of labelScan.groups) {
			const label = group.arg.trim();
			const loc = `${doc.locator}:line ${group.line}`;
			if (label.length === 0) {
				allLabels.push(
					makeFinding("TEX_LABEL_MALFORMED", "important", "Label key is empty.", loc, {
						expected: "non-empty label key",
						actual: "",
					}),
				);
				continue;
			}
			if (!labelOrder.includes(label)) labelOrder.push(label);
			const first = firstLabelSeen.get(label);
			if (first !== undefined) {
				if (!duplicateLabels.includes(label)) duplicateLabels.push(label);
				allLabels.push(
					makeFinding(
						"TEX_LABEL_DUPLICATE",
						"important",
						`Duplicate label "${label}" (first defined at ${first}).`,
						loc,
						{ expected: "unique label", actual: label, details: { firstLocator: first, duplicateLocator: loc } },
					),
				);
			} else {
				firstLabelSeen.set(label, loc);
			}
		}

		const refScan = scanBracedCommands(
			stripped,
			new Set(["ref", "eqref", "autoref", "cref", "Cref", "pageref", "nameref"]),
		);
		for (const error of refScan.errors) {
			findings.push(
				makeFinding(
					"TEX_REF_MALFORMED",
					"reminder",
					`Malformed \\${error.command}: ${error.reason}.`,
					`${doc.locator}:line ${error.line}`,
					{ expected: "\\ref{label}", actual: error.reason },
				),
			);
		}
		for (const group of refScan.groups) {
			const label = group.arg.trim();
			const loc = `${doc.locator}:line ${group.line}`;
			if (label.length === 0) {
				findings.push(
					makeFinding("TEX_REF_MALFORMED", "important", "Referenced label key is empty.", loc, {
						expected: "non-empty label key",
						actual: "",
					}),
				);
			} else {
				referenced.push({ label, locator: loc });
			}
		}

		const citationScan = scanCitations(stripped, doc.locator);
		for (const bad of citationScan.malformed) {
			findings.push(
				makeFinding(
					"TEX_CITE_MALFORMED",
					"important",
					`Malformed citation command \\${bad.command}: ${bad.reason}.`,
					bad.locator,
					{ expected: "\\cite{key}", actual: bad.reason },
				),
			);
		}
		for (const occurrence of citationScan.occurrences) {
			if (!citedOrder.includes(occurrence.key)) citedOrder.push(occurrence.key);
			if (bibKnown && occurrence.key !== "*" && !bibKeySet.has(occurrence.key)) {
				const existing = missingCiteFirst.get(occurrence.key);
				if (existing) {
					existing.occurrences.push({ quote: `${occurrence.locator} \\${occurrence.command}{${occurrence.key}}` });
				} else {
					missingCiteFirst.set(occurrence.key, {
						locator: occurrence.locator,
						occurrences: [{ quote: `${occurrence.locator} \\${occurrence.command}{${occurrence.key}}` }],
					});
				}
			}
		}
	}

	findings.push(...allLabels);

	if (bibKnown) {
		for (const key of citedOrder) {
			if (key === "*") continue;
			const missing = missingCiteFirst.get(key);
			if (!missing) continue;
			if (!missingCiteKeys.includes(key)) missingCiteKeys.push(key);
			findings.push(
				makeFinding(
					"TEX_CITE_KEY_MISSING",
					"important",
					`Citation key "${key}" is not present in the provided bibliography.`,
					missing.locator,
					{
						expected: "citation key present in bibliography",
						actual: key,
						details: { occurrences: missing.occurrences },
					},
				),
			);
		}
	}

	const allLabelSet = new Set(labelOrder);
	const missingRefSet = new Set<string>();
	for (const ref of referenced) {
		if (allLabelSet.has(ref.label)) continue;
		if (missingRefSet.has(ref.label)) continue;
		missingRefSet.add(ref.label);
		missingRefLabels.push(ref.label);
		findings.push(
			makeFinding(
				"TEX_LABEL_MISSING",
				"important",
				`Referenced label "${ref.label}" has no matching \\label definition.`,
				ref.locator,
				{ expected: "matching \\label", actual: ref.label },
			),
		);
	}

	if (docs.length > 0 && bibKnown && citedOrder.length === 0) {
		warnings.push("No citation commands found in TeX content.");
	}

	return {
		ok: okFromFindings(findings),
		findings,
		citedKeys: citedOrder,
		labels: labelOrder,
		duplicateLabels,
		missingCiteKeys,
		missingRefLabels,
		warnings,
	};
}

// ---------------------------------------------------------------------------
// Offline table consistency: column counts, numeric cells, units, labels.
// ---------------------------------------------------------------------------

export interface TexTableSpec {
	readonly id?: string;
	readonly label?: string;
	readonly locator?: string;
	readonly columns: readonly string[];
	readonly units?: readonly (string | null | undefined)[];
	readonly expectedUnits?: Readonly<Record<string, string>>;
	readonly numericColumns?: readonly (string | number)[];
	readonly rows: readonly (readonly (string | number)[])[];
}

export interface TexTableAuditInput {
	readonly tables?: readonly TexTableSpec[];
	readonly tex?: string;
	readonly referencedLabels?: readonly string[];
	readonly locator?: string;
}

export interface TexTableAuditReport {
	readonly ok: boolean;
	readonly findings: readonly TexFinding[];
	readonly labels: readonly string[];
	readonly referencedLabels: readonly string[];
	readonly tableCount: number;
	readonly warnings: readonly string[];
}

function extractHeaderUnit(header: string): { readonly name: string; readonly unit: string | null } {
	const text = header.trim();
	const m = text.match(/^(.*?)\s*[([]([^()[\]]+)[)\]]\s*$/);
	if (!m) return { name: text, unit: null };
	const name = m[1].trim();
	const unit = normalizeTexUnit(m[2]);
	return { name: name.length > 0 ? name : text, unit };
}

function splitTexCells(rowText: string): string[] {
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < rowText.length; i += 1) {
		const ch = rowText[i];
		if (ch === "\\" && i + 1 < rowText.length) {
			current += ch + rowText[i + 1];
			i += 1;
			continue;
		}
		if (ch === "&") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

export function auditTableConsistency(input: TexTableAuditInput): TexTableAuditReport {
	const findings: TexFinding[] = [];
	const warnings: string[] = [];
	const labels: string[] = [];
	const referencedLabels: string[] = [];
	const referenceOrder: string[] = [];
	const labelSeen = new Map<string, string>();
	const tableLocatorBase = input?.locator ?? "table";

	const registerLabel = (labelRaw: unknown, locator: string): string | null => {
		const label = nonEmptyString(labelRaw);
		if (label === null) return null;
		if (!labels.includes(label)) labels.push(label);
		const first = labelSeen.get(label);
		if (first !== undefined) {
			findings.push(
				makeFinding(
					"TEX_TABLE_LABEL_DUPLICATE",
					"important",
					`Duplicate table label "${label}" (first seen at ${first}).`,
					locator,
					{
						expected: "unique table label",
						actual: label,
						details: { firstLocator: first, duplicateLocator: locator },
					},
				),
			);
		} else {
			labelSeen.set(label, locator);
		}
		return label;
	};

	let tableCount = 0;
	if (Array.isArray(input?.tables)) {
		input.tables.forEach((table, tableIndex) => {
			tableCount += 1;
			const labelCandidate = nonEmptyString(table?.label) ?? nonEmptyString(table?.id);
			const baseLocator =
				table?.locator ?? `${tableLocatorBase}#table[${tableIndex}]${labelCandidate ? `:${labelCandidate}` : ""}`;
			if (labelCandidate) registerLabel(labelCandidate, `${baseLocator}.label`);
			const columns = Array.isArray(table?.columns)
				? table.columns.map((header: unknown) => String(header).trim())
				: [];
			if (columns.length === 0) {
				findings.push(
					makeFinding("TEX_TABLE_COLUMNS_MISSING", "important", "Table has no column headers.", baseLocator, {
						expected: "non-empty columns[]",
						actual: columns.length,
					}),
				);
				return;
			}
			const headerUnits = columns.map((header: string) => extractHeaderUnit(header));
			const declaredUnits = Array.isArray(table.units)
				? table.units.map((unit: unknown) => (unit === null || unit === undefined ? null : String(unit)))
				: null;
			if (declaredUnits && declaredUnits.length !== columns.length) {
				findings.push(
					makeFinding(
						"TEX_TABLE_UNIT_COUNT_MISMATCH",
						"important",
						"Table units[] length must match column count.",
						baseLocator,
						{ expected: columns.length, actual: declaredUnits.length },
					),
				);
			}
			const effectiveUnits: (string | null)[] = columns.map((_header: string, index: number) => {
				const declared = declaredUnits?.[index];
				const normalizedDeclared = declared ? normalizeTexUnit(declared) : null;
				const headerUnit = headerUnits[index]?.unit ?? null;
				if (normalizedDeclared && headerUnit && normalizedDeclared !== headerUnit) {
					findings.push(
						makeFinding(
							"TEX_TABLE_UNIT_MISMATCH",
							"important",
							`Declared unit "${declared}" conflicts with header unit "${headerUnit}" for column ${columns[index]}.`,
							`${baseLocator}#column=${headerUnits[index]?.name ?? columns[index]}`,
							{
								field: "unit",
								expected: headerUnit,
								actual: normalizedDeclared,
								details: { columnIndex: index, column: columns[index] },
							},
						),
					);
				}
				return normalizedDeclared ?? headerUnit;
			});
			const rows = Array.isArray(table?.rows) ? table.rows : [];
			rows.forEach((row: unknown, rowIndex: number) => {
				if (!Array.isArray(row)) {
					findings.push(
						makeFinding(
							"TEX_TABLE_ROW_INVALID",
							"important",
							"Table row must be an array of cells.",
							`${baseLocator}#row[${rowIndex}]`,
							{ expected: "array", actual: typeof row },
						),
					);
					return;
				}
				if (row.length !== columns.length) {
					findings.push(
						makeFinding(
							"TEX_TABLE_COLUMN_COUNT",
							"important",
							`Row ${rowIndex} has ${row.length} cells but header has ${columns.length} columns.`,
							`${baseLocator}#row[${rowIndex}]`,
							{
								expected: columns.length,
								actual: row.length,
								details: { rowIndex, row },
							},
						),
					);
				}
			});

			if (table?.expectedUnits && isPlainRecord(table.expectedUnits)) {
				for (const columnName of Object.keys(table.expectedUnits).sort()) {
					const expectedNorm = normalizeTexUnit(table.expectedUnits[columnName]);
					let columnIndex = columns.findIndex(
						(header: string) =>
							header === columnName || headerUnits[columns.indexOf(header)]?.name === columnName,
					);
					if (columnIndex === -1) {
						columnIndex = headerUnits.findIndex(
							(parsed: { readonly name: string; readonly unit: string | null }) =>
								parsed.name === columnName.trim(),
						);
					}
					if (columnIndex === -1) {
						findings.push(
							makeFinding(
								"TEX_TABLE_COLUMN_MISSING",
								"important",
								`Expected table column "${columnName}" was not found.`,
								`${baseLocator}#column=${columnName}`,
								{ expected: columnName, actual: columns },
							),
						);
						continue;
					}
					const actualUnit = effectiveUnits[columnIndex] ?? null;
					if (actualUnit === null) {
						findings.push(
							makeFinding(
								"TEX_TABLE_UNIT_MISMATCH",
								"important",
								`Column "${columnName}" lacks unit metadata; expected "${expectedNorm}".`,
								`${baseLocator}#column=${columnName}`,
								{ field: "unit", expected: expectedNorm, actual: null, details: { columnIndex } },
							),
						);
					} else if (expectedNorm !== null && actualUnit !== expectedNorm) {
						findings.push(
							makeFinding(
								"TEX_TABLE_UNIT_MISMATCH",
								"important",
								`Column "${columnName}" unit "${actualUnit}" differs from expected "${expectedNorm}".`,
								`${baseLocator}#column=${columnName}`,
								{ field: "unit", expected: expectedNorm, actual: actualUnit, details: { columnIndex } },
							),
						);
					}
				}
			}

			const numericIndices = new Set<number>();
			if (Array.isArray(table?.numericColumns)) {
				for (const selector of table.numericColumns) {
					if (typeof selector === "number") {
						if (Number.isInteger(selector) && selector >= 0 && selector < columns.length)
							numericIndices.add(selector);
						else {
							findings.push(
								makeFinding(
									"TEX_TABLE_NUMERIC_COLUMN_MISSING",
									"reminder",
									`Numeric column index ${selector} is out of range.`,
									baseLocator,
									{ expected: `0..${columns.length - 1}`, actual: selector },
								),
							);
						}
					} else {
						const name = String(selector).trim();
						let idx = columns.findIndex((header: string) => header === name);
						if (idx === -1)
							idx = headerUnits.findIndex(
								(parsed: { readonly name: string; readonly unit: string | null }) => parsed.name === name,
							);
						if (idx === -1) {
							findings.push(
								makeFinding(
									"TEX_TABLE_NUMERIC_COLUMN_MISSING",
									"reminder",
									`Numeric column "${name}" was not found.`,
									baseLocator,
									{ expected: "existing column name", actual: name },
								),
							);
						} else {
							numericIndices.add(idx);
						}
					}
				}
			} else {
				effectiveUnits.forEach((unit, index) => {
					if (unit !== null) numericIndices.add(index);
				});
			}
			rows.forEach((row: unknown, rowIndex: number) => {
				if (!Array.isArray(row)) return;
				for (const columnIndex of numericIndices) {
					if (columnIndex >= row.length) continue;
					const rawCell = row[columnIndex];
					const cell = rawCell === null || rawCell === undefined ? "" : String(rawCell).trim();
					if (cell.length === 0) {
						findings.push(
							makeFinding(
								"TEX_TABLE_NUMERIC_MISSING",
								"reminder",
								`Numeric cell is empty at row ${rowIndex}, column ${columns[columnIndex]}.`,
								`${baseLocator}#row[${rowIndex}].col[${columnIndex}]`,
								{
									expected: "numeric value",
									actual: null,
									details: { rowIndex, columnIndex, column: columns[columnIndex] },
								},
							),
						);
						continue;
					}
					if (/^[-—–]+$/.test(cell)) continue;
					if (parseNumericToken(cell) === null) {
						findings.push(
							makeFinding(
								"TEX_TABLE_NUMERIC_INVALID",
								"important",
								`Cell "${cell}" in numeric column "${columns[columnIndex]}" is not a finite number.`,
								`${baseLocator}#row[${rowIndex}].col[${columnIndex}]`,
								{
									expected: "finite numeric value",
									actual: cell,
									details: { rowIndex, columnIndex, column: columns[columnIndex] },
								},
							),
						);
					}
				}
			});
		});
	}

	// Parse table* environments from TeX text for column counts and labels.
	if (typeof input?.tex === "string") {
		const stripped = stripTexComments(input.tex);
		const tableEnvRegex = /\\begin\{(table\*?)\}([\s\S]*?)\\end\{\1\}/g;
		let tableMatch: RegExpExecArray | null = tableEnvRegex.exec(stripped);
		while (tableMatch !== null) {
			tableCount += 1;
			const block = tableMatch[2] ?? "";
			const blockLine = lineAt(stripped, tableMatch.index);
			const blockLocator = `${input.locator ?? "tex"}:line ${blockLine}`;
			const labelsInBlock = [...block.matchAll(/\\label\{([^{}]*)\}/g)].map((m) => m[1]);
			for (const label of labelsInBlock) registerLabel(label, blockLocator);
			if (labelsInBlock.filter((label) => label.trim().length > 0).length === 0) {
				findings.push(
					makeFinding(
						"TEX_TABLE_LABEL_MISSING",
						"reminder",
						"Table environment has no \\label; table references cannot be checked cross-document.",
						blockLocator,
						{ expected: "\\label{tab:...}", actual: null },
					),
				);
			}
			const tabularRegex = /\\begin\{tabular\*?\}(?:\{[^{}]*\})?([\s\S]*?)\\end\{tabular\*?\}/g;
			let tabMatch: RegExpExecArray | null = tabularRegex.exec(block);
			let tabularIndex = 0;
			while (tabMatch !== null) {
				const tabLocator = `${blockLocator},tabular[${tabularIndex}]`;
				const cleanedBody = (tabMatch[1] ?? "").replace(
					/\\(?:hline|toprule|midrule|bottomrule|cline\{[^{}]*\}|cmidrule(?:\([^)]*\))?\{[^{}]*\}|addlinespace(?:\[[^\]]*\])?)/g,
					"",
				);
				const rowTexts = cleanedBody.split(/\\\\/g).map((row) => row.trim());
				let expectedColumns: number | null = null;
				let rowIndex = 0;
				for (const rowText of rowTexts) {
					if (rowText.length === 0) continue;
					const cells = splitTexCells(rowText);
					if (cells.length === 1 && cells[0].trim().length === 0) continue;
					if (expectedColumns === null) {
						expectedColumns = cells.length;
					} else if (cells.length !== expectedColumns) {
						findings.push(
							makeFinding(
								"TEX_TABLE_COLUMN_COUNT",
								"important",
								`TeX table row has ${cells.length} cells but expected ${expectedColumns} columns.`,
								`${tabLocator}.row[${rowIndex}]`,
								{ expected: expectedColumns, actual: cells.length, details: { rowIndex, cells } },
							),
						);
					}
					rowIndex += 1;
				}
				tabularIndex += 1;
				tabMatch = tabularRegex.exec(block);
			}
			tableMatch = tableEnvRegex.exec(stripped);
		}

		const refRegex = /\\(?:ref|eqref|autoref|cref|Cref)\{([^{}]*)\}/g;
		let refMatch: RegExpExecArray | null = refRegex.exec(stripped);
		while (refMatch !== null) {
			const refLabel = (refMatch[1] ?? "").trim();
			if (refLabel.length > 0 && !referenceOrder.includes(refLabel)) {
				referenceOrder.push(refLabel);
				referencedLabels.push(refLabel);
			}
			refMatch = refRegex.exec(stripped);
		}
	}
	if (Array.isArray(input?.referencedLabels)) {
		for (const raw of input.referencedLabels) {
			const label = nonEmptyString(raw);
			if (label === null) continue;
			if (!referenceOrder.includes(label)) {
				referenceOrder.push(label);
				referencedLabels.push(label);
			}
		}
	}
	const knownLabelSet = new Set(labels);
	for (const refLabel of referencedLabels) {
		if (!refLabel.startsWith("tab:")) continue;
		if (knownLabelSet.has(refLabel)) continue;
		findings.push(
			makeFinding(
				"TEX_TABLE_LABEL_MISSING",
				"important",
				`Reference to table label "${refLabel}" has no matching table label definition.`,
				`${input?.locator ?? "tex"}#ref=${refLabel}`,
				{ expected: "matching table label", actual: refLabel },
			),
		);
	}

	if (tableCount === 0) warnings.push("No tables were supplied for consistency audit.");

	return {
		ok: okFromFindings(findings),
		findings,
		labels,
		referencedLabels,
		tableCount,
		warnings,
	};
}

// ---------------------------------------------------------------------------
// Offline numeric/unit pairing with explicit conversion table only.
// ---------------------------------------------------------------------------

export interface NumericUnitItem {
	readonly value: number | string;
	readonly unit?: string | null;
	readonly quantity?: string;
	readonly dimensionless?: boolean;
	readonly locator?: string;
}

export interface ExplicitUnitConversion {
	readonly from: string;
	readonly to: string;
	readonly factor: number;
	readonly locator?: string;
}

export interface NormalizedNumericUnitItem {
	readonly value: number | null;
	readonly unit: string | null;
	readonly quantity?: string;
	readonly convertedValue?: number;
	readonly expectedUnit?: string;
	readonly locator: string;
}

export interface NumericUnitsAuditInput {
	readonly items?: readonly NumericUnitItem[];
	readonly expectedUnitByQuantity?: Readonly<Record<string, string>>;
	readonly conversions?: readonly ExplicitUnitConversion[];
	readonly locator?: string;
}

export interface NumericUnitsAuditReport {
	readonly ok: boolean;
	readonly findings: readonly TexFinding[];
	readonly items: readonly NormalizedNumericUnitItem[];
	readonly conversionsUsed: readonly {
		readonly from: string;
		readonly to: string;
		readonly factor: number;
		readonly itemLocator: string;
	}[];
	readonly warnings: readonly string[];
}

export function auditNumericUnits(input: NumericUnitsAuditInput): NumericUnitsAuditReport {
	const findings: TexFinding[] = [];
	const warnings: string[] = [];
	const normalizedItems: NormalizedNumericUnitItem[] = [];
	const conversionsUsed: NumericUnitsAuditReport["conversionsUsed"][number][] = [];
	const baseLocator = input?.locator ?? "numeric-units";

	interface ConversionEntry {
		readonly from: string;
		readonly to: string;
		readonly factor: number;
		readonly locator: string;
	}
	const conversionMap = new Map<string, ConversionEntry>();
	if (Array.isArray(input?.conversions)) {
		input.conversions.forEach((conversion, index) => {
			const loc = conversion?.locator ?? `conversions[${index}]`;
			const from = normalizeTexUnit(conversion?.from);
			const to = normalizeTexUnit(conversion?.to);
			const factor = conversion?.factor;
			if (from === null || to === null) {
				findings.push(
					makeFinding(
						"TEX_UNIT_CONVERSION_INVALID",
						"important",
						"Explicit unit conversion requires non-empty from/to units.",
						loc,
						{
							expected: "non-empty from/to",
							actual: { from: conversion?.from ?? null, to: conversion?.to ?? null },
						},
					),
				);
				return;
			}
			if (typeof factor !== "number" || !Number.isFinite(factor) || factor === 0) {
				findings.push(
					makeFinding(
						"TEX_UNIT_CONVERSION_INVALID",
						"important",
						"Explicit unit conversion factor must be a finite non-zero number.",
						loc,
						{ expected: "finite non-zero factor", actual: factor ?? null },
					),
				);
				return;
			}
			const key = `${from}->${to}`;
			const existing = conversionMap.get(key);
			if (
				existing &&
				Math.abs(existing.factor - factor) > 1e-12 * Math.max(1, Math.abs(existing.factor), Math.abs(factor))
			) {
				findings.push(
					makeFinding(
						"TEX_UNIT_CONVERSION_CONFLICT",
						"important",
						`Conflicting explicit conversion factors for ${from} -> ${to}.`,
						loc,
						{
							expected: existing.factor,
							actual: factor,
							details: { from, to, firstLocator: existing.locator },
						},
					),
				);
				return;
			}
			if (existing) {
				warnings.push(`Duplicate explicit conversion entry for ${from} -> ${to}; identical factor ignored.`);
				return;
			}
			conversionMap.set(key, { from, to, factor, locator: loc });
		});
	}

	if (!Array.isArray(input?.items)) {
		findings.push(
			makeFinding("TEX_INPUT_MISSING", "reminder", "No numeric/unit items were supplied.", baseLocator, {
				expected: "items[]",
				actual: null,
			}),
		);
		return { ok: true, findings, items: normalizedItems, conversionsUsed, warnings };
	}

	input.items.forEach((item, index) => {
		const locator = item?.locator ?? `${baseLocator}#item[${index}]`;
		let value: number | null = null;
		let embeddedUnit: string | null = null;
		const rawValue = item?.value;
		if (typeof rawValue === "number") {
			if (Number.isFinite(rawValue)) value = rawValue;
		} else if (typeof rawValue === "string") {
			const m = rawValue.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(.*)$/);
			if (m) {
				const parsed = Number(m[1]);
				if (Number.isFinite(parsed)) value = parsed;
				embeddedUnit = normalizeTexUnit(m[2]);
			}
		}
		if (value === null) {
			findings.push(
				makeFinding(
					"TEX_NUMERIC_INVALID",
					"important",
					"Numeric value could not be parsed as a finite number.",
					locator,
					{ expected: "finite number", actual: rawValue ?? null },
				),
			);
		}
		const providedUnit = normalizeTexUnit(item?.unit);
		let unit: string | null = providedUnit ?? embeddedUnit;
		if (providedUnit !== null && embeddedUnit !== null && providedUnit !== embeddedUnit) {
			findings.push(
				makeFinding(
					"TEX_UNIT_CONFLICT",
					"important",
					`Embedded unit "${embeddedUnit}" conflicts with provided unit "${providedUnit}".`,
					locator,
					{ expected: embeddedUnit, actual: providedUnit, details: { rawValue } },
				),
			);
			unit = providedUnit;
		}
		if (unit === null && item?.dimensionless !== true) {
			findings.push(
				makeFinding(
					"TEX_UNIT_MISSING",
					"reminder",
					"Numeric value has no unit and is not marked dimensionless.",
					locator,
					{ expected: "unit or dimensionless=true", actual: null, details: { value } },
				),
			);
		}
		if (unit !== null && item?.dimensionless === true) {
			findings.push(
				makeFinding(
					"TEX_UNIT_UNEXPECTED",
					"reminder",
					"Value is marked dimensionless but carries a unit.",
					locator,
					{ expected: null, actual: unit },
				),
			);
		}

		const quantity = nonEmptyString(item?.quantity) ?? undefined;
		const expectedUnitRaw =
			quantity !== undefined && input?.expectedUnitByQuantity && isPlainRecord(input.expectedUnitByQuantity)
				? input.expectedUnitByQuantity[quantity]
				: undefined;
		const expectedUnit = normalizeTexUnit(expectedUnitRaw);
		let convertedValue: number | undefined;

		if (expectedUnit !== null && unit !== null && unit !== expectedUnit) {
			const conversion = conversionMap.get(`${unit}->${expectedUnit}`);
			if (conversion && value !== null) {
				convertedValue = value * conversion.factor;
				conversionsUsed.push({
					from: conversion.from,
					to: conversion.to,
					factor: conversion.factor,
					itemLocator: locator,
				});
				findings.push(
					makeFinding(
						"TEX_UNIT_CONVERSION_APPLIED",
						"info",
						`Applied explicit conversion ${conversion.from} -> ${conversion.to} (factor ${conversion.factor}).`,
						locator,
						{
							field: "unit",
							expected: expectedUnit,
							actual: unit,
							details: {
								originalValue: value,
								convertedValue,
								factor: conversion.factor,
								conversionLocator: conversion.locator,
								quantity: quantity ?? null,
							},
						},
					),
				);
			} else {
				findings.push(
					makeFinding(
						"TEX_UNIT_MISMATCH",
						"important",
						`Unit "${unit}" differs from expected "${expectedUnit}" and no explicit conversion table entry exists; no implicit conversion is applied.`,
						locator,
						{
							field: "unit",
							expected: expectedUnit,
							actual: unit,
							details: { quantity: quantity ?? null, implicitConversionApplied: false },
						},
					),
				);
			}
		} else if (expectedUnit !== null && unit === null) {
			// Missing-unit reminder was already emitted; record expected unit for context.
			warnings.push(`Item at ${locator} has expected unit "${expectedUnit}" but no declared unit.`);
		}

		normalizedItems.push({
			value,
			unit,
			...(quantity !== undefined ? { quantity } : {}),
			...(convertedValue !== undefined ? { convertedValue } : {}),
			...(expectedUnit !== null ? { expectedUnit } : {}),
			locator,
		});
	});

	return {
		ok: okFromFindings(findings),
		findings,
		items: normalizedItems,
		conversionsUsed,
		warnings,
	};
}
