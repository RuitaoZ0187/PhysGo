## Scientific Rigor Guardrails

- All claims must be based on actually inspected source files, never assumptions.
- If a file cannot be read or a parameter cannot be determined, report it explicitly.
- Never fabricate parameter values, file contents, or data column formats.
- When uncertain about a parameter's meaning, note it and mark for human review.
- Only uncommented lines are active — commented-out old values are historical artifacts.
- `a=4` style variables are often sed-replaced placeholders — don't interpret them as current values.
- Focus on the "modify here" (shell sed parameters) vs "read-only" (source code and output formats) distinction.
