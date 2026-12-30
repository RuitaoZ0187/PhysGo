/**
 * Dependency-free conservative bash analyzer (PLAN §6.3).
 *
 * This is UX detection for one-time outside-write approvals and precise Secret
 * write hard-denials. It is NOT the security boundary: bash always runs inside
 * bwrap, and any write it cannot prove safe simply never gets an approval
 * popup (it stays workspace-write sandboxed and the OS rejects outside writes).
 *
 * Adapted in spirit from pi-permission-modes@2.7.2 src/bash-parse.ts and
 * src/heuristics.ts, and @gotgenes/pi-permission-system@56.0.0
 * command-effects.ts; reimplemented without tree-sitter or npm dependencies.
 */

import { statSync } from "node:fs";
import path from "node:path";

const HOME_BRACED = "$" + "{HOME}";

import { canonicalize, expandHomePath, isWithin } from "./paths.ts";
import type { BashAnalysis, BashEffect, BashEffectKind } from "./types.ts";

export interface BashAnalyzeOptions {
	cwd: string;
	homeDir: string;
	writableRoots?: readonly string[];
}

interface Word {
	raw: string;
	value: string;
	dynamic: boolean;
	glob: boolean;
	substitutions: string[];
}

type Token =
	| { type: "word"; word: Word }
	| { type: "op"; value: string }
	| {
			type: "redir";
			op: string;
			fd?: string;
			target?: Word;
			fdDup?: boolean;
			heredocBody?: string;
			missingTarget?: boolean;
	  };

interface CwdState {
	cwd: string;
	unknown: boolean;
}

const CONTROL_CHARS = new Set([";", "|", "&", "(", ")", "\n"]);
const REDIR_START = new Set([">", "<"]);
const READ_ONLY_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ls",
	"stat",
	"pwd",
	"echo",
	"printf",
	"diff",
	"wc",
	"sort",
	"uniq",
	"cut",
	"tr",
	"file",
	"test",
	"[",
	"true",
	"false",
	"date",
	"sleep",
	"which",
	"type",
	"id",
	"whoami",
	"uname",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"du",
	"df",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"xxd",
	"od",
	"hexdump",
	"strings",
	"tac",
	"rev",
	"nl",
	"column",
	"jq",
	"yq",
	"ps",
	"netstat",
	"ss",
	"ip",
	"hostname",
	"printenv",
	"locale",
	"env",
	"export",
	"set",
	"unset",
	"alias",
	"history",
	"trap",
	"wait",
	"jobs",
	"usleep",
]);
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_OPTS_WITH_VALUE = new Set(["-o", "-O", "+o", "+O", "--rcfile", "--init-file", "--posix"]);
const UNSUPPORTED_COMMANDS = new Set(["rm", "rmdir", "unlink", "mv", "ln", "chmod", "chown", "chgrp", "mkdir"]);
const WRITE_COMMANDS = new Set([
	"tee",
	"cp",
	"install",
	"touch",
	"truncate",
	"dd",
	"sed",
	"perl",
	"ruby",
	"awk",
	"gawk",
	"mawk",
	"nawk",
	"curl",
	"wget",
	"mkdir",
	"rm",
	"rmdir",
	"unlink",
	"mv",
	"ln",
	"chmod",
	"chown",
	"chgrp",
]);

function isWriteKind(kind: BashEffectKind): boolean {
	return kind !== "read";
}

function decodeAnsiC(text: string): string {
	return text.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/g, (_m, esc: string) => {
		if (esc.startsWith("x")) return String.fromCharCode(parseInt(esc.slice(1), 16));
		if (esc.startsWith("u")) return String.fromCharCode(parseInt(esc.slice(1), 16));
		if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
		switch (esc) {
			case "n":
				return "\n";
			case "t":
				return "\t";
			case "r":
				return "\r";
			case "a":
				return "\u0007";
			case "b":
				return "\b";
			case "f":
				return "\f";
			case "v":
				return "\v";
			case "\\":
				return "\\";
			case "'":
				return "'";
			case '"':
				return '"';
			default:
				return esc;
		}
	});
}

class Lexer {
	private pos = 0;
	private tokens: Token[] = [];
	private pendingHeredocs: Array<{ token: Extract<Token, { type: "redir" }>; delim: string; strip: boolean }> = [];
	private readonly source: string;
	private readonly homeDir: string;
	parseOk = true;

	constructor(source: string, homeDir: string) {
		this.source = source;
		this.homeDir = homeDir;
	}

	private skipLine(): void {
		while (this.pos < this.source.length && this.source[this.pos] !== "\n") this.pos++;
	}

	private consumePendingHeredocs(): void {
		for (const h of this.pendingHeredocs) {
			const lines: string[] = [];
			let found = false;
			while (this.pos < this.source.length) {
				const nl = this.source.indexOf("\n", this.pos);
				const lineEnd = nl === -1 ? this.source.length : nl;
				let line = this.source.slice(this.pos, lineEnd);
				this.pos = nl === -1 ? this.source.length : nl + 1;
				if (h.strip) line = line.replace(/^\t+/, "");
				if (line === h.delim) {
					found = true;
					break;
				}
				lines.push(line);
			}
			if (!found) this.parseOk = false;
			h.token.heredocBody = lines.length > 0 ? `${lines.join("\n")}\n` : "";
		}
		this.pendingHeredocs = [];
	}

	private readWord(): Token | null {
		const start = this.pos;
		let value = "";
		let dynamic = false;
		let glob = false;
		const substitutions: string[] = [];
		const s = this.source;
		const len = s.length;
		let consumed = 0;
		while (this.pos < len) {
			const ch = s[this.pos];
			if (ch === undefined) break;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") break;
			if ((ch === "<" || ch === ">") && s[this.pos + 1] === "(") {
				// Process substitution <(cmd) / >(cmd)
				const inner = this.extractProcessSub();
				if (inner === null) {
					this.parseOk = false;
					dynamic = true;
				} else {
					substitutions.push(inner);
					dynamic = true;
				}
				consumed++;
				continue;
			}
			if (CONTROL_CHARS.has(ch) || REDIR_START.has(ch)) break;
			consumed++;
			if (ch === "\\") {
				const next = s[this.pos + 1];
				if (next === "\n") {
					this.pos += 2;
					continue;
				}
				if (next !== undefined) {
					value += next;
					this.pos += 2;
				} else {
					this.pos++;
				}
				continue;
			}
			if (ch === "'") {
				this.pos++;
				let closed = false;
				while (this.pos < len) {
					if (s[this.pos] === "'") {
						closed = true;
						this.pos++;
						break;
					}
					value += s[this.pos++];
				}
				if (!closed) this.parseOk = false;
				continue;
			}
			if (ch === '"') {
				this.pos++;
				let closed = false;
				while (this.pos < len) {
					const c = s[this.pos];
					if (c === '"') {
						closed = true;
						this.pos++;
						break;
					}
					if (c === "\\") {
						const next = s[this.pos + 1];
						if (next === "\n") {
							this.pos += 2;
							continue;
						}
						if (next !== undefined && '$`"\\'.includes(next)) {
							value += next;
							this.pos += 2;
							continue;
						}
						value += "\\";
						this.pos++;
						continue;
					}
					if (c === "`") {
						const sub = this.extractBacktick();
						if (sub === null) {
							this.parseOk = false;
							dynamic = true;
						} else {
							substitutions.push(sub);
							dynamic = true;
						}
						continue;
					}
					if (c === "$") {
						const next = s[this.pos + 1];
						if (next === "(") {
							if (s[this.pos + 2] === "(") {
								// Arithmetic expansion: dynamic, no commands extracted.
								const end = this.skipArithmetic(this.pos + 2);
								if (end === -1) {
									this.parseOk = false;
									dynamic = true;
									this.pos = len;
								} else {
									value += s.slice(this.pos, end);
									this.pos = end;
								}
								dynamic = true;
								continue;
							}
							const sub = this.extractCommandSub();
							if (sub === null) {
								this.parseOk = false;
								dynamic = true;
							} else {
								substitutions.push(sub);
								dynamic = true;
							}
							continue;
						}
						if (next === "{") {
							const close = s.indexOf("}", this.pos + 2);
							if (close === -1) {
								this.parseOk = false;
								dynamic = true;
								this.pos = len;
								continue;
							}
							const inside = s.slice(this.pos + 2, close);
							if (inside === "HOME") value += this.homeDir;
							else dynamic = true;
							this.pos = close + 1;
							continue;
						}
						if (next && /[A-Za-z_]/.test(next)) {
							let end = this.pos + 1;
							while (end < len && /[A-Za-z0-9_]/.test(s[end])) end++;
							const name = s.slice(this.pos + 1, end);
							if (name === "HOME") value += this.homeDir;
							else dynamic = true;
							this.pos = end;
							continue;
						}
					}
					value += c;
					this.pos++;
				}
				if (!closed) this.parseOk = false;
				continue;
			}
			if (ch === "`") {
				const sub = this.extractBacktick();
				if (sub === null) {
					this.parseOk = false;
					dynamic = true;
				} else {
					substitutions.push(sub);
					dynamic = true;
				}
				continue;
			}
			if (ch === "$") {
				const next = s[this.pos + 1];
				if (next === "'") {
					// ANSI-C quoting
					this.pos += 2;
					let body = "";
					let closed = false;
					while (this.pos < len) {
						const c = s[this.pos];
						if (c === "\\") {
							body += c + (s[this.pos + 1] ?? "");
							this.pos += 2;
							continue;
						}
						if (c === "'") {
							closed = true;
							this.pos++;
							break;
						}
						body += c;
						this.pos++;
					}
					if (!closed) this.parseOk = false;
					value += decodeAnsiC(body);
					continue;
				}
				if (next === "(") {
					if (s[this.pos + 2] === "(") {
						const end = this.skipArithmetic(this.pos + 2);
						if (end === -1) {
							this.parseOk = false;
							dynamic = true;
							this.pos = len;
						} else {
							value += s.slice(this.pos, end);
							this.pos = end;
						}
						dynamic = true;
						continue;
					}
					const sub = this.extractCommandSub();
					if (sub === null) {
						this.parseOk = false;
						dynamic = true;
					} else {
						substitutions.push(sub);
						dynamic = true;
					}
					continue;
				}
				if (next === "{") {
					const close = s.indexOf("}", this.pos + 2);
					if (close === -1) {
						this.parseOk = false;
						dynamic = true;
						this.pos = len;
						continue;
					}
					const inside = s.slice(this.pos + 2, close);
					if (inside === "HOME") value += this.homeDir;
					else dynamic = true;
					this.pos = close + 1;
					continue;
				}
				if (next && /[A-Za-z_]/.test(next)) {
					let end = this.pos + 1;
					while (end < len && /[A-Za-z0-9_]/.test(s[end])) end++;
					const name = s.slice(this.pos + 1, end);
					if (name === "HOME") value += this.homeDir;
					else dynamic = true;
					this.pos = end;
					continue;
				}
				value += "$";
				this.pos++;
				continue;
			}
			if (ch === "~" && value === "") {
				const next = s[this.pos + 1];
				if (
					next === undefined ||
					next === "/" ||
					next === " " ||
					next === "\t" ||
					next === "\n" ||
					CONTROL_CHARS.has(next) ||
					REDIR_START.has(next)
				) {
					value += this.homeDir;
					this.pos++;
					continue;
				}
				// ~user cannot be expanded safely; mark dynamic.
				dynamic = true;
				value += ch;
				this.pos++;
				continue;
			}
			if (ch === "*" || ch === "?" || ch === "[" || ch === "{") {
				glob = true;
				value += ch;
				this.pos++;
				continue;
			}
			if (ch === "<" || ch === ">") {
				// Process substitution <(...) / >(...) at word start or inside word.
				if (s[this.pos + 1] === "(") {
					const inner = this.extractProcessSub();
					if (inner === null) {
						this.parseOk = false;
						dynamic = true;
					} else {
						substitutions.push(inner);
						dynamic = true;
					}
					continue;
				}
				break;
			}
			value += ch;
			this.pos++;
		}
		if (this.pos === start || consumed === 0) {
			if (this.pos === start) return null;
		}
		const word: Word = { raw: s.slice(start, this.pos), value, dynamic, glob, substitutions };
		return { type: "word", word };
	}

	private extractBacktick(): string | null {
		const s = this.source;
		const len = s.length;
		this.pos++; // opening `
		let out = "";
		while (this.pos < len) {
			const c = s[this.pos];
			if (c === "\\" && this.pos + 1 < len) {
				const next = s[this.pos + 1];
				if (next === "`" || next === "\\" || next === "$") {
					out += next;
					this.pos += 2;
					continue;
				}
				out += c;
				this.pos++;
				continue;
			}
			if (c === "`") {
				this.pos++;
				return out;
			}
			out += c;
			this.pos++;
		}
		return null;
	}

	private extractCommandSub(): string | null {
		const s = this.source;
		const len = s.length;
		this.pos += 2; // $(
		const start = this.pos;
		let depth = 1;
		let quote: "'" | '"' | null = null;
		while (this.pos < len) {
			const c = s[this.pos];
			if (quote === "'") {
				if (c === "'") quote = null;
				this.pos++;
				continue;
			}
			if (quote === '"') {
				if (c === "\\") {
					this.pos += 2;
					continue;
				}
				if (c === '"') quote = null;
				this.pos++;
				continue;
			}
			if (c === "\\") {
				this.pos += 2;
				continue;
			}
			if (c === "'" || c === '"') {
				quote = c;
				this.pos++;
				continue;
			}
			if (c === "(") {
				depth++;
				this.pos++;
				continue;
			}
			if (c === ")") {
				depth--;
				if (depth === 0) {
					const inner = s.slice(start, this.pos);
					this.pos++;
					return inner;
				}
				this.pos++;
				continue;
			}
			this.pos++;
		}
		return null;
	}

	private extractProcessSub(): string | null {
		// self.pos points at < or >; next char is '('
		this.pos += 2; // <( or >(
		const start = this.pos;
		let depth = 1;
		let quote: "'" | '"' | null = null;
		const s = this.source;
		const len = s.length;
		while (this.pos < len) {
			const c = s[this.pos];
			if (quote === "'") {
				if (c === "'") quote = null;
				this.pos++;
				continue;
			}
			if (quote === '"') {
				if (c === "\\") {
					this.pos += 2;
					continue;
				}
				if (c === '"') quote = null;
				this.pos++;
				continue;
			}
			if (c === "\\") {
				this.pos += 2;
				continue;
			}
			if (c === "'" || c === '"') {
				quote = c;
				this.pos++;
				continue;
			}
			if (c === "(") {
				depth++;
				this.pos++;
				continue;
			}
			if (c === ")") {
				depth--;
				if (depth === 0) {
					const inner = s.slice(start, this.pos);
					this.pos++;
					return inner;
				}
				this.pos++;
				continue;
			}
			this.pos++;
		}
		return null;
	}

	private skipArithmetic(start: number): number {
		const s = this.source;
		const len = s.length;
		let i = start;
		let depth = 0;
		while (i < len) {
			const c = s[i];
			if (c === "(") {
				depth++;
				i++;
				continue;
			}
			if (c === ")") {
				depth--;
				if (depth === 0) return i + 1;
				i++;
				continue;
			}
			i++;
		}
		return -1;
	}

	private readRedirection(fd?: string): void {
		const s = this.source;
		const ops = ["<<<", "<<-", "<<", "&>>", "&>", ">>", ">|", "<>", ">&", "<&", ">", "<"];
		let op = "";
		for (const candidate of ops) {
			if (s.startsWith(candidate, this.pos)) {
				op = candidate;
				break;
			}
		}
		if (!op) return;
		this.pos += op.length;
		// whitespace between operator and target
		while (this.pos < s.length && (s[this.pos] === " " || s[this.pos] === "\t")) this.pos++;
		let target: Word | undefined;
		let missingTarget = false;
		if (this.pos < s.length && !CONTROL_CHARS.has(s[this.pos])) {
			const t = this.readWord();
			if (t && t.type === "word") target = t.word;
			else missingTarget = true;
		} else {
			missingTarget = true;
		}
		const token: Extract<Token, { type: "redir" }> = {
			type: "redir",
			op,
			fd,
			target,
			missingTarget,
		};
		if ((op === ">&" || op === "<&") && target && /^(\d+|-)$/.test(target.value)) {
			token.fdDup = true;
		}
		if (!target) missingTarget = true;
		if (op === "<<" || op === "<<-") {
			if (!target) {
				this.parseOk = false;
			} else {
				const delim = target.value;
				token.fdDup = true; // heredoc body is not a path
				this.pendingHeredocs.push({ token, delim, strip: op === "<<-" });
			}
		}
		this.tokens.push(token);
	}

	tokenize(): Token[] {
		const s = this.source;
		const len = s.length;
		while (this.pos < len) {
			const ch = s[this.pos];
			if (ch === " " || ch === "\t" || ch === "\r") {
				this.pos++;
				continue;
			}
			if (ch === "\\" && s[this.pos + 1] === "\n") {
				this.pos += 2;
				continue;
			}
			if (ch === "\n") {
				this.pos++;
				this.tokens.push({ type: "op", value: "\n" });
				if (this.pendingHeredocs.length > 0) this.consumePendingHeredocs();
				continue;
			}
			if (ch === "#") {
				// Comment at token boundary.
				this.skipLine();
				continue;
			}
			// fd prefix: digits immediately followed by < or >
			if (/[0-9]/.test(ch)) {
				let end = this.pos;
				while (end < len && /[0-9]/.test(s[end])) end++;
				if (s[end] === ">" || s[end] === "<") {
					const fd = s.slice(this.pos, end);
					this.pos = end;
					this.readRedirection(fd);
					continue;
				}
			}
			if (ch === "&" && s[this.pos + 1] === ">") {
				this.readRedirection();
				continue;
			}
			const two = s.slice(this.pos, this.pos + 2);
			if (two === "&&" || two === "||" || two === "|&") {
				this.pos += 2;
				this.tokens.push({ type: "op", value: two === "|&" ? "|" : two });
				continue;
			}
			if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
				this.pos++;
				this.tokens.push({ type: "op", value: ch });
				continue;
			}
			if (ch === ">" || ch === "<") {
				if (s[this.pos + 1] === "(") {
					// Process substitution as a word.
					const word = this.readWord();
					if (word) this.tokens.push(word);
					continue;
				}
				this.readRedirection();
				continue;
			}
			const word = this.readWord();
			if (word) this.tokens.push(word);
			else {
				// Unknown character we cannot consume: treat as literal word char.
				this.pos++;
				this.tokens.push({
					type: "word",
					word: { raw: ch!, value: ch!, dynamic: false, glob: false, substitutions: [] },
				});
			}
		}
		if (this.pendingHeredocs.length > 0) {
			// EOF without newline: consume bodies from current position (empty if none).
			this.consumePendingHeredocs();
		}
		return this.tokens;
	}
}

function resolveBashPath(cwd: string, value: string): string {
	if (path.isAbsolute(value)) return path.resolve(value);
	return path.resolve(cwd, value);
}

function metadataFor(canonical: string): { isDir: boolean; isFile: boolean; exists: boolean } {
	try {
		const st = statSync(canonical);
		return { isDir: st.isDirectory(), isFile: st.isFile(), exists: true };
	} catch {
		return { isDir: false, isFile: false, exists: false };
	}
}

const SCRIPT_PROGRAMS: Record<string, { scriptOpt: RegExp; fileOpt: RegExp; valueOpt: RegExp; positional: boolean }> = {
	sed: {
		scriptOpt: /^(-[a-zA-Z]*e|--expression)$/,
		fileOpt: /^(-f|--file)$/,
		valueOpt: /^(-l|--line-length)$/,
		positional: true,
	},
	awk: {
		scriptOpt: /^(-[a-zA-Z]*e|--source)$/,
		fileOpt: /^(-f|--file)$/,
		valueOpt: /^(-F|-v|--assign|--field-separator)$/,
		positional: true,
	},
	perl: {
		scriptOpt: /^-[a-zA-Z0-9]*[eE]$/,
		fileOpt: /^-I$/,
		valueOpt: /^$/,
		positional: false,
	},
	ruby: {
		scriptOpt: /^-[a-zA-Z0-9]*e$/,
		fileOpt: /^-I$/,
		valueOpt: /^$/,
		positional: false,
	},
};
for (const a of ["gawk", "mawk", "nawk"]) SCRIPT_PROGRAMS[a] = SCRIPT_PROGRAMS.awk;

function filterScriptWords(base: string, args: Word[]): { paths: Word[]; inPlace: boolean } {
	const prog = SCRIPT_PROGRAMS[base];
	if (!prog) return { paths: args, inPlace: false };
	const paths: Word[] = [];
	let inPlace = false;
	let scriptGiven = false;
	let positionalSeen = false;
	for (const a of args) {
		if (
			prog.scriptOpt.test(a.value) ||
			/^(-f|--file)$/.test(a.value) ||
			/^--(expression|source|file)=/.test(a.value)
		) {
			scriptGiven = true;
		}
		if (
			(base === "sed" && (/^--in-place/.test(a.value) || /^-[^-]*i/.test(a.value))) ||
			(base === "perl" && /^-[^-]*i/.test(a.value)) ||
			(base === "ruby" && /^-[^-]*i/.test(a.value))
		) {
			inPlace = true;
		}
	}
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (base === "awk" || base === "gawk" || base === "mawk" || base === "nawk") {
			if (a.value === "-i" && args[i + 1]?.value === "inplace") {
				inPlace = true;
				i += 2;
				continue;
			}
			if (a.value === "-i" && args[i + 1]?.value === "--") {
				i += 2;
				continue;
			}
		}
		if (a.value === "--") {
			paths.push(...args.slice(i + 1));
			break;
		}
		if (prog.scriptOpt.test(a.value)) {
			i += 2;
			continue;
		}
		if (/^--(expression|source)=/.test(a.value)) {
			i++;
			continue;
		}
		if (prog.fileOpt.test(a.value)) {
			i += 2; // script file: not a write operand
			continue;
		}
		if (prog.valueOpt.test(a.value)) {
			i += 2;
			continue;
		}
		if (a.value.startsWith("-") && a.value !== "-") {
			i++;
			continue;
		}
		if (prog.positional && !scriptGiven && !positionalSeen) {
			positionalSeen = true;
			i++;
			continue;
		}
		paths.push(a);
		i++;
	}
	return { paths, inPlace };
}

/** Extract options/operands for simple commands; value options consume the next word. */
function operands(
	args: Word[],
	valueOpts: Set<string> = new Set(),
	opts: { stopAtFirst?: boolean } = {},
): { operands: Word[]; skipped: Word[] } {
	const out: Word[] = [];
	const skipped: Word[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "--") {
			out.push(...args.slice(i + 1));
			break;
		}
		if (a.value.startsWith("-") && a.value !== "-") {
			skipped.push(a);
			if (valueOpts.has(a.value) && i + 1 < args.length) {
				skipped.push(args[i + 1]);
				i++;
			}
			continue;
		}
		out.push(a);
		if (opts.stopAtFirst) break;
	}
	return { operands: out, skipped };
}

function unwrapWrappers(words: Word[]): { name?: Word; args: Word[]; xargs: boolean } {
	let current = [...words];
	let xargs = false;
	for (let hops = 0; hops < 8; hops++) {
		if (current.length === 0) return { name: undefined, args: [], xargs };
		const head = current[0];
		if (head.dynamic) return { name: head, args: current.slice(1), xargs };
		const base = path.basename(head.value);
		const rest = current.slice(1);
		if (base === "env") {
			let i = 0;
			while (i < rest.length) {
				const a = rest[i];
				if (a.value === "--") {
					i++;
					break;
				}
				if (a.value === "-u" || a.value === "-C" || a.value === "-S") {
					i += 2;
					continue;
				}
				if (a.value.startsWith("-")) {
					i++;
					continue;
				}
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a.value)) {
					i++;
					continue;
				}
				break;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "command") {
			let i = 0;
			while (i < rest.length && rest[i].value.startsWith("-")) i++;
			current = rest.slice(i);
			continue;
		}
		if (base === "nice") {
			let i = 0;
			while (i < rest.length) {
				if (rest[i].value === "-n" && i + 1 < rest.length) {
					i += 2;
					continue;
				}
				if (rest[i].value.startsWith("-")) {
					i++;
					continue;
				}
				if (/^\d+$/.test(rest[i].value)) {
					i++;
					continue;
				}
				break;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "ionice") {
			let i = 0;
			while (i < rest.length) {
				if ((rest[i].value === "-c" || rest[i].value === "-n") && i + 1 < rest.length) {
					i += 2;
					continue;
				}
				if (rest[i].value.startsWith("-")) {
					i++;
					continue;
				}
				break;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "nohup" || base === "setsid" || base === "exec" || base === "builtin") {
			let i = 0;
			if (base === "setsid" && rest[i]?.value === "-c") i++;
			while (i < rest.length && rest[i].value.startsWith("-")) i++;
			current = rest.slice(i);
			continue;
		}
		if (base === "stdbuf") {
			let i = 0;
			while (i < rest.length) {
				if (/^-[ioe]$/.test(rest[i].value) && i + 1 < rest.length) {
					i += 2;
					continue;
				}
				if (rest[i].value.startsWith("-")) {
					i++;
					continue;
				}
				break;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "time") {
			let i = 0;
			while (i < rest.length && rest[i].value.startsWith("-")) {
				if ((rest[i].value === "-f" || rest[i].value === "-o") && i + 1 < rest.length) i += 2;
				else i++;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "timeout") {
			let i = 0;
			while (i < rest.length) {
				const a = rest[i].value;
				if (a === "-s" || a === "-k" || a === "--signal" || a === "--kill-after") {
					i += 2;
					continue;
				}
				if (a.startsWith("-")) {
					i++;
					continue;
				}
				// duration
				i++;
				break;
			}
			current = rest.slice(i);
			continue;
		}
		if (base === "xargs") {
			xargs = true;
			let i = 0;
			while (i < rest.length) {
				const a = rest[i].value;
				if (a === "--") {
					i++;
					break;
				}
				if (["-n", "-L", "-P", "-d", "-E", "-s", "-I", "-a", "-i"].includes(a)) {
					i += 2;
					continue;
				}
				if (a.startsWith("-")) {
					i++;
					continue;
				}
				break;
			}
			// An xargs command with no explicit command defaults to echo (no writes).
			current = rest.slice(i);
			if (current.length === 0) return { name: undefined, args: [], xargs: true };
			continue;
		}
		return { name: head, args: rest, xargs };
	}
	return { name: current[0], args: current.slice(1), xargs };
}

interface ParseContext {
	effects: BashEffect[];
	opts: BashAnalyzeOptions;
	parseOk: boolean;
	unresolvedWrite: boolean;
	depth: number;
}

function addEffect(ctx: ParseContext, effect: BashEffect): void {
	ctx.effects.push(effect);
	if (isWriteKind(effect.kind) && (!effect.exact || effect.kind === "unproven-write")) {
		ctx.unresolvedWrite = true;
	}
}

function addUnproven(
	ctx: ParseContext,
	raw: string,
	source: BashEffect["source"],
	command?: string,
	dynamic = true,
): void {
	addEffect(ctx, {
		kind: "unproven-write",
		raw,
		exact: false,
		source,
		command,
		dynamic,
	});
}

function addWriteEffect(
	ctx: ParseContext,
	word: Word,
	mode: "file" | "new" | "dir" | "delete" | "meta" | "mkdir",
	command: string,
	source: BashEffect["source"],
	cwdState: CwdState,
): void {
	const raw = word.raw || word.value;
	if (word.dynamic || word.glob || (cwdState.unknown && !path.isAbsolute(word.value))) {
		addUnproven(ctx, raw, source, command, true);
		return;
	}
	const resolved = resolveBashPath(cwdState.cwd, word.value);
	const canonical = canonicalize(resolved);
	const meta = metadataFor(canonical);
	let kind: BashEffectKind;
	let exact = true;
	let isExistingDir = false;
	if (mode === "delete") {
		kind = "write-delete";
	} else if (mode === "meta") {
		kind = "write-meta";
	} else if (mode === "mkdir") {
		kind = "write-dir";
		isExistingDir = meta.exists && meta.isDir;
		exact = false; // new directories are never bindable; still resolvable for Secret checks
	} else if (mode === "dir") {
		if (meta.exists && meta.isDir) {
			kind = "write-dir";
			isExistingDir = true;
			exact = true;
		} else {
			kind = "write-dir";
			exact = false;
		}
	} else {
		// file / new
		if (meta.exists) {
			if (meta.isDir) {
				kind = "write-dir";
				exact = false;
				isExistingDir = true;
			} else {
				kind = "write-file";
				exact = true;
			}
		} else {
			kind = "write-new-file";
			const parent = canonicalize(path.dirname(resolved));
			let parentExists = false;
			try {
				parentExists = statSync(parent).isDirectory();
			} catch {
				parentExists = false;
			}
			exact = parentExists;
			if (!parentExists) {
				// Still resolvable literal for precise Secret checks, but not bindable.
				kind = "write-new-file";
			}
		}
	}
	addEffect(ctx, {
		kind,
		raw,
		resolved,
		canonical,
		exact,
		source,
		command,
		isExistingDir,
	});
}

function analyzeSubstitutions(ctx: ParseContext, word: Word, cwdState: CwdState, source: BashEffect["source"]): void {
	for (const sub of word.substitutions) {
		analyzeScriptInto(ctx, sub, cwdState.cwd, cwdState.unknown, ctx.depth + 1, source);
	}
}

function redirectionWriteCommand(op: string): boolean {
	return op === ">" || op === ">>" || op === ">|" || op === "&>" || op === "&>>" || op === "<>";
}

/** True for redirections that write a file (fd dups are already filtered out). */
function isWriteRedirection(r: Extract<Token, { type: "redir" }>): boolean {
	if (redirectionWriteCommand(r.op)) return true;
	// Bare `>&word` (no explicit fd) is bash shorthand for `>word 2>&1`.
	// With an fd prefix, non-digit targets are fd-duplication errors, not writes.
	return r.op === ">&" && r.fd === undefined;
}

function analyzeRedirections(
	ctx: ParseContext,
	redirs: Array<Extract<Token, { type: "redir" }>>,
	cwdState: CwdState,
	commandName: string,
): Extract<Token, { type: "redir" }>[] {
	for (const r of redirs) {
		if (r.target) {
			analyzeSubstitutions(ctx, r.target, cwdState, "redirect");
		}
		if (r.fdDup) continue;
		if (r.missingTarget) {
			if (isWriteRedirection(r)) addUnproven(ctx, r.op, "redirect", commandName);
			else ctx.parseOk = false;
			continue;
		}
		if (!r.target) continue;
		if (isWriteRedirection(r)) {
			if (r.op === "&>" || r.op === "&>>") {
				// redirect both stdout and stderr to one file
			}
			if (r.target.value === "/dev/null") continue;
			addWriteEffect(ctx, r.target, r.op === ">>" ? "new" : "file", commandName || "redirect", "redirect", cwdState);
			if (r.op === "<>") {
				// also a read; write effect above is the important one
			}
		} else if (r.op === "<" || r.op === "<>" || r.op === "<<<" || r.op === "<<" || r.op === "<<-") {
			if (r.op === "<" && r.target && !r.target.value.startsWith("&")) {
				if (r.target.dynamic || r.target.glob || (cwdState.unknown && !path.isAbsolute(r.target.value))) {
					// Read targets never trigger approvals; still record an inexact read.
					addEffect(ctx, {
						kind: "read",
						raw: r.target.raw,
						exact: false,
						source: "redirect",
						dynamic: true,
					});
				} else {
					const resolved = resolveBashPath(cwdState.cwd, r.target.value);
					addEffect(ctx, {
						kind: "read",
						raw: r.target.raw,
						resolved,
						canonical: canonicalize(resolved),
						exact: true,
						source: "redirect",
					});
				}
			}
		}
	}
	return redirs;
}

function shellScriptFromCommand(
	base: string,
	args: Word[],
	redirs: Array<Extract<Token, { type: "redir" }>>,
): { script?: string; dynamic?: boolean; isEval?: boolean } {
	if (base === "eval") {
		if (args.length === 0) return {};
		if (args.some((a) => a.dynamic || a.glob)) return { dynamic: true };
		return { script: args.map((a) => a.value).join(" ") };
	}
	if (!SHELL_COMMANDS.has(base)) return {};
	let sawC = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "--") {
			const next = args[i + 1];
			if (sawC) return next ? (next.dynamic ? { dynamic: true } : { script: next.value }) : {};
		}
		if (SHELL_OPTS_WITH_VALUE.has(a.value)) {
			i++;
			continue;
		}
		if (a.value.startsWith("-") || a.value.startsWith("+")) {
			if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a.value)) sawC = true;
			continue;
		}
		if (sawC) {
			return a.dynamic || a.glob ? { dynamic: true } : { script: a.value };
		}
		if (a.value === "-") {
			const heredoc = redirs.find((r) => (r.op === "<<" || r.op === "<<-") && r.heredocBody !== undefined);
			return heredoc ? { script: heredoc.heredocBody } : {};
		}
		// Script file: cannot inspect the contents.
		return {};
	}
	const heredoc = redirs.find((r) => (r.op === "<<" || r.op === "<<-") && r.heredocBody !== undefined);
	if (heredoc?.heredocBody !== undefined) return { script: heredoc.heredocBody };
	return {};
}

function analyzeSimpleCommand(
	ctx: ParseContext,
	words: Word[],
	redirs: Array<Extract<Token, { type: "redir" }>>,
	cwdState: CwdState,
	source: BashEffect["source"],
	extraDynamicArgs = false,
): void {
	// Analyze substitutions in all words first (including assignments/arguments).
	// Redirection target substitutions are analyzed in analyzeRedirections.
	for (const w of words) analyzeSubstitutions(ctx, w, cwdState, source);

	// Strip leading variable assignments.
	let start = 0;
	while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start].value)) start++;
	const commandWords = words.slice(start);

	// Handle heredoc-only command (`bash <<EOF` etc.) even without a command? skip.
	if (commandWords.length === 0) {
		analyzeRedirections(ctx, redirs, cwdState, "");
		return;
	}

	const unwrapped = unwrapWrappers(commandWords);
	const nameWord = unwrapped.name;
	let args = unwrapped.args.slice();
	if (extraDynamicArgs || unwrapped.xargs) {
		args = [...args, { raw: "<xargs>", value: "<xargs>", dynamic: true, glob: false, substitutions: [] }];
	}
	if (!nameWord) {
		analyzeRedirections(ctx, redirs, cwdState, "");
		return;
	}
	const base = path.basename(nameWord.value);
	analyzeRedirections(ctx, redirs, cwdState, base);
	if (nameWord.dynamic) {
		// Command name itself is dynamic: cannot claim writes; sandbox boundary applies.
		return;
	}

	// cd / pushd / popd update effective cwd for later commands.
	if (base === "cd" || base === "pushd") {
		const target = args.find(
			(a) => a.value !== "-L" && a.value !== "-P" && a.value !== "--" && !a.value.startsWith("-"),
		);
		const dash = args.some((a) => a.value === "-");
		if (!target || target.value === "-" || dash) {
			cwdState.unknown = true;
		} else if (target.dynamic || target.glob) {
			cwdState.unknown = true;
		} else {
			cwdState.cwd = resolveBashPath(cwdState.cwd, target.value);
			cwdState.unknown = false;
		}
		return;
	}
	if (base === "popd") {
		cwdState.unknown = true;
		return;
	}

	// Shell / eval recursion.
	if (SHELL_COMMANDS.has(base) || base === "eval") {
		const scriptInfo = shellScriptFromCommand(base, args, redirs);
		if (scriptInfo.dynamic) {
			addUnproven(ctx, nameWord.raw, "shell", base, true);
		} else if (scriptInfo.script !== undefined) {
			if (ctx.depth >= 3) {
				addUnproven(ctx, nameWord.raw, "shell", base, true);
			} else {
				analyzeScriptInto(ctx, scriptInfo.script, cwdState.cwd, cwdState.unknown, ctx.depth + 1, "shell");
			}
		}
		return;
	}

	// find / fd wrappers and writes.
	if (base === "find") {
		analyzeFind(ctx, args, cwdState);
		return;
	}
	if (base === "fd" || base === "fdfind") {
		analyzeFd(ctx, args, cwdState);
		return;
	}

	if (base === "touch") {
		const { operands: ops } = operands(args, new Set(["-d", "-t", "-r", "--date", "--reference"]));
		for (const op of ops) addWriteEffect(ctx, op, "file", base, "command", cwdState);
		return;
	}
	if (base === "truncate") {
		const { operands: ops } = operands(args, new Set(["-s", "--size", "-r", "--reference"]));
		for (const op of ops) addWriteEffect(ctx, op, "file", base, "command", cwdState);
		return;
	}
	if (base === "tee") {
		const { operands: ops } = operands(args, new Set(["--output-error"]));
		for (const op of ops) addWriteEffect(ctx, op, "file", base, "command", cwdState);
		return;
	}
	if (base === "dd") {
		for (const a of args) {
			if (a.value.startsWith("of=")) {
				if (a.dynamic) {
					addUnproven(ctx, a.raw, "command", base, true);
					continue;
				}
				let value = a.value.slice(3);
				const raw = a.raw.slice(3);
				// The lexer only expands `~` at word start; expand it after `of=`.
				if (value === "~" || value.startsWith("~/")) {
					value = ctx.opts.homeDir + value.slice(1);
				} else if (
					value === "$HOME" ||
					value.startsWith("$HOME/") ||
					value === HOME_BRACED ||
					value.startsWith(`${HOME_BRACED}/`)
				) {
					value = expandHomePath(value, ctx.opts.homeDir);
				} else if (value.startsWith("~")) {
					// `~user` cannot be expanded safely via HOME.
					addUnproven(ctx, a.raw, "command", base, true);
					continue;
				}
				const targetWord: Word = { ...a, value, raw: raw || value };
				addWriteEffect(ctx, targetWord, "file", base, "command", cwdState);
			}
		}
		return;
	}
	if (base === "cp" || base === "install") {
		analyzeCpLike(ctx, base, args, cwdState);
		return;
	}
	if (base === "mkdir") {
		const { operands: ops } = operands(args, new Set(["-m", "--mode"]));
		for (const op of ops) addWriteEffect(ctx, op, "mkdir", base, "command", cwdState);
		return;
	}
	if (base === "rm" || base === "rmdir" || base === "unlink") {
		const { operands: ops } = operands(args, new Set(["-n", "--iterations"]));
		for (const op of ops) addWriteEffect(ctx, op, "delete", base, "command", cwdState);
		return;
	}
	if (base === "mv") {
		analyzeMv(ctx, args, cwdState);
		return;
	}
	if (base === "ln") {
		const { operands: ops } = operands(args, new Set(["-S", "--suffix"]));
		if (ops.length >= 2) addWriteEffect(ctx, ops[ops.length - 1], "meta", base, "command", cwdState);
		else if (ops.length === 1) addUnproven(ctx, ops[0].raw, "command", base, true);
		return;
	}
	if (base === "chmod" || base === "chown" || base === "chgrp") {
		const { operands: ops } = operands(args, new Set(["--reference"]));
		const paths = ops.length > 1 ? ops.slice(1) : [];
		for (const op of paths) addWriteEffect(ctx, op, "meta", base, "command", cwdState);
		return;
	}
	if (
		base === "sed" ||
		base === "perl" ||
		base === "ruby" ||
		base === "awk" ||
		base === "gawk" ||
		base === "mawk" ||
		base === "nawk"
	) {
		const filtered = filterScriptWords(base, args);
		if (filtered.inPlace) {
			for (const op of filtered.paths) addWriteEffect(ctx, op, "file", base, "command", cwdState);
		}
		return;
	}
	if (base === "curl") {
		analyzeCurl(ctx, args, cwdState);
		return;
	}
	if (base === "wget") {
		analyzeWget(ctx, args, cwdState);
		return;
	}
	if (READ_ONLY_COMMANDS.has(base)) {
		// No write effects; redirections were already analyzed.
		return;
	}
	// Unknown command: do not claim writes; sandbox protects. A trailing dynamic
	// placeholder from xargs on a known write command is handled above.
	if (extraDynamicArgs && WRITE_COMMANDS.has(base)) {
		addUnproven(ctx, nameWord.raw, source, base, true);
	}
}

function analyzeCpLike(ctx: ParseContext, base: string, args: Word[], cwdState: CwdState): void {
	if (base === "install" && args.some((a) => a.value === "-d" || a.value === "--directory")) {
		const { operands: ops } = operands(args, new Set(["-m", "-o", "-g", "-t", "-S"]));
		for (const op of ops) addWriteEffect(ctx, op, "mkdir", base, "command", cwdState);
		return;
	}
	const valueOpts = new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "-o", "-g", "--backup"]);
	let destWord: Word | undefined;
	const srcs: Word[] = [];
	let inPlaceDest = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "--") {
			const rest = args.slice(i + 1);
			if (rest.length > 0) {
				destWord = rest[rest.length - 1];
				srcs.push(...rest.slice(0, -1));
			}
			break;
		}
		if (a.value === "-t" || a.value === "--target-directory") {
			destWord = args[i + 1];
			inPlaceDest = true;
			i++;
			continue;
		}
		if (a.value.startsWith("--target-directory=")) {
			destWord = {
				...a,
				value: a.value.slice("--target-directory=".length),
				raw: a.raw.slice("--target-directory=".length),
			};
			inPlaceDest = true;
			continue;
		}
		if (valueOpts.has(a.value)) {
			i++;
			continue;
		}
		if (a.value.startsWith("-") && a.value !== "-") continue;
		srcs.push(a);
	}
	if (!inPlaceDest) {
		if (srcs.length === 0) return;
		destWord = srcs.pop();
	}
	if (!destWord) return;
	if (destWord.dynamic || destWord.glob || (cwdState.unknown && !path.isAbsolute(destWord.value))) {
		addUnproven(ctx, destWord.raw, "command", base, true);
		return;
	}
	const resolvedDest = resolveBashPath(cwdState.cwd, destWord.value);
	const canonicalDest = canonicalize(resolvedDest);
	const destMeta = metadataFor(canonicalDest);
	let mode: "file" | "new" | "dir";
	if (destMeta.exists && destMeta.isDir) mode = "dir";
	else if (destMeta.exists) mode = "file";
	else if (srcs.length > 1)
		mode = "dir"; // multi-source to non-directory fails; unsupported
	else mode = "new";
	addWriteEffect(ctx, destWord, mode, base, "command", cwdState);
}

function analyzeMv(ctx: ParseContext, args: Word[], cwdState: CwdState): void {
	const valueOpts = new Set(["-t", "--target-directory", "-S", "--suffix"]);
	let destWord: Word | undefined;
	const srcs: Word[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "-t" || a.value === "--target-directory") {
			destWord = args[i + 1];
			i++;
			continue;
		}
		if (a.value.startsWith("--target-directory=")) {
			destWord = {
				...a,
				value: a.value.slice("--target-directory=".length),
				raw: a.raw.slice("--target-directory=".length),
			};
			continue;
		}
		if (valueOpts.has(a.value)) {
			i++;
			continue;
		}
		if (a.value.startsWith("-") && a.value !== "-") continue;
		srcs.push(a);
	}
	if (!destWord) destWord = srcs.pop();
	for (const s of srcs) addWriteEffect(ctx, s, "delete", "mv", "command", cwdState);
	if (destWord) {
		if (destWord.dynamic || destWord.glob || (cwdState.unknown && !path.isAbsolute(destWord.value))) {
			addUnproven(ctx, destWord.raw, "command", "mv", true);
		} else {
			const resolved = resolveBashPath(cwdState.cwd, destWord.value);
			const canonical = canonicalize(resolved);
			const meta = metadataFor(canonical);
			const mode = meta.exists && meta.isDir ? "dir" : meta.exists ? "file" : srcs.length > 1 ? "dir" : "new";
			addWriteEffect(ctx, destWord, mode, "mv", "command", cwdState);
		}
	}
}

function analyzeCurl(ctx: ParseContext, args: Word[], cwdState: CwdState): void {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "-o" || a.value === "--output") {
			const target = args[i + 1];
			if (target) addWriteEffect(ctx, target, "file", "curl", "command", cwdState);
			i++;
			continue;
		}
		if (a.value.startsWith("--output=")) {
			const target = { ...a, value: a.value.slice("--output=".length), raw: a.raw.slice("--output=".length) };
			addWriteEffect(ctx, target, "file", "curl", "command", cwdState);
			continue;
		}
		if (/^-o.+/.test(a.value) && !a.value.startsWith("--")) {
			const target = { ...a, value: a.value.slice(2), raw: a.raw.slice(2) };
			addWriteEffect(ctx, target, "file", "curl", "command", cwdState);
			continue;
		}
		if (a.value === "-O" || a.value === "--remote-name") {
			addUnproven(ctx, a.raw, "command", "curl", true);
		}
		if (
			[
				"-d",
				"--data",
				"--data-raw",
				"--data-binary",
				"-F",
				"--form",
				"-H",
				"--header",
				"-u",
				"--user",
				"-X",
				"--request",
			].includes(a.value)
		) {
			i++;
		}
	}
}

function analyzeWget(ctx: ParseContext, args: Word[], cwdState: CwdState): void {
	let explicitOutput = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "-O" || a.value === "--output-document") {
			explicitOutput = true;
			const target = args[i + 1];
			if (target && target.value !== "-") addWriteEffect(ctx, target, "file", "wget", "command", cwdState);
			i++;
			continue;
		}
		if (a.value.startsWith("--output-document=")) {
			explicitOutput = true;
			const val = a.value.slice("--output-document=".length);
			if (val !== "-") {
				const target = { ...a, value: val, raw: a.raw.slice("--output-document=".length) };
				addWriteEffect(ctx, target, "file", "wget", "command", cwdState);
			}
			continue;
		}
		if (["-P", "--directory-prefix", "-o", "--output-file", "-a", "--append-output"].includes(a.value)) {
			if (a.value === "-P" || a.value === "--directory-prefix") {
				// Remote-name file inside a directory: dynamic filename.
				addUnproven(ctx, a.raw, "command", "wget", true);
			}
			i++;
		}
	}
	if (!explicitOutput) addUnproven(ctx, "wget", "command", "wget", true);
}

function analyzeFind(ctx: ParseContext, args: Word[], cwdState: CwdState): void {
	const roots: Word[] = [];
	for (const a of args) {
		if (a.value.startsWith("-") || a.value === "(" || a.value === "!" || a.value === ",") break;
		roots.push(a);
	}
	if (roots.length === 0) {
		roots.push({ raw: ".", value: ".", dynamic: false, glob: false, substitutions: [] });
	}
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "-delete") {
			for (const r of roots) addWriteEffect(ctx, r, "delete", "find", "command", cwdState);
			continue;
		}
		if (a.value === "-fprint" || a.value === "-fprint0" || a.value === "-fls") {
			const target = args[i + 1];
			if (target) addWriteEffect(ctx, target, "file", "find", "command", cwdState);
			i++;
			continue;
		}
		if (a.value === "-exec" || a.value === "-execdir" || a.value === "-ok" || a.value === "-okdir") {
			const inner: Word[] = [];
			let j = i + 1;
			// Collect up to ; or +
			for (; j < args.length; j++) {
				const t = args[j];
				if (t.value === ";" || t.value === "+") break;
				if (t.value === "{}") {
					inner.push({ raw: "{}", value: "{}", dynamic: true, glob: false, substitutions: [] });
				} else {
					inner.push(t);
				}
			}
			if (inner.length > 0) analyzeSimpleCommand(ctx, inner, [], cwdState, "command");
			i = j;
		}
	}
}

function analyzeFd(ctx: ParseContext, args: Word[], cwdState: CwdState): void {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.value === "-x" || a.value === "--exec" || a.value === "-X" || a.value === "--exec-batch") {
			const inner: Word[] = [];
			let j = i + 1;
			for (; j < args.length; j++) {
				const t = args[j];
				if (t.value === ";") break;
				if (t.value === "{}") {
					inner.push({ raw: "{}", value: "{}", dynamic: true, glob: false, substitutions: [] });
				} else {
					inner.push(t);
				}
			}
			// fd appends found paths to the command.
			if (inner.length > 0) {
				analyzeSimpleCommand(ctx, inner, [], cwdState, "command", true);
			}
			i = j;
		}
	}
}

function analyzeScriptInto(
	ctx: ParseContext,
	script: string,
	cwd: string,
	cwdUnknown: boolean,
	depth: number,
	source: BashEffect["source"],
): void {
	if (depth > 3) {
		addUnproven(ctx, script.slice(0, 80), source, undefined, true);
		return;
	}
	const lexer = new Lexer(script, ctx.opts.homeDir ?? process.env.HOME ?? "");
	const tokens = lexer.tokenize();
	if (!lexer.parseOk) {
		ctx.parseOk = false;
		addUnproven(ctx, script.slice(0, 80), source, undefined, true);
	}
	const childCtx: ParseContext = {
		effects: ctx.effects,
		opts: ctx.opts,
		parseOk: true,
		unresolvedWrite: false,
		depth,
	};
	parseTokens(childCtx, tokens, { cwd, unknown: cwdUnknown }, source);
	if (!childCtx.parseOk) {
		ctx.parseOk = false;
		addUnproven(ctx, script.slice(0, 80), source, undefined, true);
	}
	if (childCtx.unresolvedWrite) ctx.unresolvedWrite = true;
}

function parseTokens(ctx: ParseContext, tokens: Token[], initialState: CwdState, source: BashEffect["source"]): void {
	const cwdState: CwdState = { ...initialState };
	const stack: CwdState[] = [];
	let words: Word[] = [];
	let redirs: Array<Extract<Token, { type: "redir" }>> = [];

	const flush = () => {
		if (words.length > 0 || redirs.length > 0) {
			analyzeSimpleCommand(ctx, words, redirs, cwdState, source);
		}
		words = [];
		redirs = [];
	};

	for (const tok of tokens) {
		if (tok.type === "word") {
			words.push(tok.word);
			continue;
		}
		if (tok.type === "redir") {
			redirs.push(tok);
			continue;
		}
		// Operator
		const op = tok.value;
		if (op === "\n" || op === ";" || op === "&&" || op === "||" || op === "|" || op === "&") {
			flush();
			continue;
		}
		if (op === "(") {
			flush();
			stack.push({ ...cwdState });
			continue;
		}
		if (op === ")") {
			flush();
			const restored = stack.pop();
			if (restored) {
				cwdState.cwd = restored.cwd;
				cwdState.unknown = restored.unknown;
			}
		}
	}
	flush();
}

export function analyzeBash(command: string, opts: BashAnalyzeOptions): BashAnalysis {
	const effects: BashEffect[] = [];
	let parseOk = true;
	let unresolvedWrite = false;
	try {
		const lexer = new Lexer(command, opts.homeDir ?? process.env.HOME ?? "");
		const tokens = lexer.tokenize();
		parseOk = lexer.parseOk;
		const ctx: ParseContext = {
			effects,
			opts,
			parseOk: true,
			unresolvedWrite: false,
			depth: 0,
		};
		parseTokens(ctx, tokens, { cwd: opts.cwd, unknown: false }, "command");
		parseOk = parseOk && ctx.parseOk;
		unresolvedWrite = ctx.unresolvedWrite || !parseOk;
		if (!parseOk) {
			addEffect(ctx, {
				kind: "unproven-write",
				raw: command.slice(0, 80),
				exact: false,
				source: "shell",
				dynamic: true,
			});
			unresolvedWrite = true;
		}
	} catch {
		parseOk = false;
		unresolvedWrite = true;
		effects.push({
			kind: "unproven-write",
			raw: command.slice(0, 80),
			exact: false,
			source: "shell",
			dynamic: true,
		});
	}
	const writableRoots = opts.writableRoots;
	const outsideWrites = effects.filter((e) => {
		if (!isWriteKind(e.kind)) return false;
		if (!writableRoots) return true;
		const target = e.canonical ?? e.resolved;
		if (!target) return true;
		return !writableRoots.some((root) => isWithin(root, target));
	});
	return {
		effects,
		outsideWrites,
		unresolvedWrite,
		parseOk,
	};
}

export { READ_ONLY_COMMANDS, UNSUPPORTED_COMMANDS, WRITE_COMMANDS };
