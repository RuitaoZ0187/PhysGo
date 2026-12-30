import { isAppleTerminalSession } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

/** PhysGo Φ mark: 5 cells wide and 2 lines tall using half blocks. */
export const PHYSGO_ICON_LINES = ["▄▀█▀▄", "▀▄█▄▀"] as const;

export function piLogoLines(): [string, string] {
	const paint = (line: string) => theme.fg("accent", line);
	return [paint(PHYSGO_ICON_LINES[0]), paint(PHYSGO_ICON_LINES[1])];
}

/**
 * Whether the terminal renders the half-block logo correctly. Apple Terminal draws gaps between rows and
 * misaligns the half blocks, so it gets the text wordmark instead.
 */
export function supportsPiLogo(): boolean {
	return !isAppleTerminalSession();
}

/** Text fallback for the logo: PhysGo wordmark. */
export function piWordmark(): string {
	return theme.fg("accent", theme.bold("PHYSGO"));
}
