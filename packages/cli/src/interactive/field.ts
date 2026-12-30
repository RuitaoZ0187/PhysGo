import { dialogFrame, type InteractiveMode, type Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// Keep the native account selector (keyboard, pointer and scrolling). It promotes the
// first line into the frame and normally paints the entire body as one bold heading.
export function connectorHeading(title: string, theme?: Theme) {
	if (!theme || !/^(SSH|Overleaf) · /.test(title)) return title;
	const [heading, ...rows] = title.split("\n");
	const body = rows.map((row) => {
		const field = /^([A-Za-z -]{2,16}) · (.+)$/.exec(row);
		if (!field) return theme.fg("muted", row);
		const [, label, value] = field;
		const color = /^(Missing|Expired|Invalid)$/.test(value!) ? "warning" : "text";
		return theme.fg("dim", label!.padEnd(13) + "  ") + theme.fg(color, value!);
	});
	return [heading, "\x1b[22m" + body.join("\n")].join("\n");
}

// No editor, shared kill ring, completion provider or transcript ever sees an API key.
export function promptField(
	mode: InteractiveMode,
	title: string,
	field: boolean | "path",
	signal: AbortSignal,
	theme?: Theme,
): Promise<string | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		let value = "";
		let error = "";
		const cancel = () => finish();
		function finish(result?: string) {
			value = "";
			signal.removeEventListener("abort", cancel);
			remove();
			resolve(result);
		}
		const remove = mode.mountManagedDialog({
			invalidate() {},
			render(width) {
				const [heading, ...context] = title.split("\n");

				const box = dialogFrame(theme, width, context.length ? heading : "Input");
				if (!context.length) context.push(heading);
				const binding = heading.startsWith("Overleaf · ");
				return box.wrap([
					...context.flatMap((line, i) =>
						wrapTextWithAnsi(line, box.columns).map((s) => box.line(s, i === 0 ? "title" : "text")),
					),
					...(binding ? [box.line("")] : []),
					box.line("> " + (field === true && value ? "••••••••" : value), binding ? "selected" : "text"),
					box.line(error || "Enter Continue · Esc Cancel · Ctrl+U Clear", error ? "error" : "hint"),
				]);
			},
			handleInput(data) {
				if (isKeyRelease(data) || isKeyRepeat(data)) return;
				error = "";
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return cancel();
				if (matchesKey(data, "enter")) {
					if (value.trim()) return finish(value.trim());
					error = "Enter a value or press Esc";
					return;
				}
				if (matchesKey(data, "backspace")) {
					value = value.slice(0, -1);
					return;
				}
				if (matchesKey(data, "ctrl+u")) {
					value = "";
					return;
				}
				const pasted = data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~");
				const chars = pasted ? data.slice(6, -6).trim() : data;
				const valid = field === "path" ? !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(chars) : /^[\x21-\x7e]+$/.test(chars);
				if (!valid || value.length + chars.length > 8192) {
					error =
						field === "path" ? "Expected a single-line path" : "Expected a single printable value without spaces";
					return;
				}
				value += chars;
			},
		});
		signal.addEventListener("abort", cancel, { once: true });
	});
}
