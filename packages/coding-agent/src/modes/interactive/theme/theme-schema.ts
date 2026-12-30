/**
 * Theme JSON validation, kept out of `theme.ts` on purpose.
 *
 * Validating user-authored theme files needs typebox, which costs ~17 MB of module graph to import.
 * Palette lookup does not, so a presentation that only uses built-in themes should never pay for it.
 * `main.ts` installs this validator before runtime resource loading; other consumers can opt in with
 * `setThemeJsonValidator()`. Built-in themes do not need validation.
 */

import { type Static, type TProperties, Type } from "typebox";
import { Compile } from "typebox/compile";
import { THEME_TOKENS, type ThemeColorValues, type ThemeTokenDescriptors } from "./theme-tokens.ts";

function colorValue(description?: string) {
	return Type.Union(
		[
			Type.String({
				description:
					"Hex color (#RGB or #RRGGBB), OKLCH or OKHSL color, variable reference, or empty string for terminal default",
			}),
			Type.Integer({
				minimum: 0,
				maximum: 255,
				description: "256-color palette index (0-255)",
			}),
		],
		description ? { description } : {},
	);
}

export const ColorValueSchema = colorValue();

export type ThemeColorValue = Static<typeof ColorValueSchema>;

function themeTokenProperties(tokens: ThemeTokenDescriptors): TProperties {
	const properties: TProperties = {};
	for (const [name, descriptor] of Object.entries(tokens)) {
		const schema = colorValue(descriptor.description);
		properties[name] = Type.Optional(schema);
	}
	return properties;
}

const ThemeColorsSchema = Type.Unsafe<ThemeColorValues<ThemeColorValue>>(
	Type.Object(themeTokenProperties(THEME_TOKENS), {
		description:
			"Theme color definitions (scrollbar, thinkingMax, and search highlight colors are optional and use compatible fallbacks)",
		additionalProperties: false,
	}),
);

export const ThemeJsonSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON schema reference" })),
		name: Type.String({
			pattern: "^[^/]+$",
			description:
				"Theme name. Must not contain '/' because it is reserved for automatic light/dark theme settings.",
		}),
		base: Type.Optional(
			Type.Union([Type.Literal("system")], {
				description:
					"Optional base palette. 'system' starts from Pi's terminal-derived system theme; colors may override individual tokens.",
			}),
		),
		appearance: Type.Optional(
			Type.Union([Type.Literal("dark"), Type.Literal("light")], {
				description: "Background the theme is designed for. Detected from the theme colors when omitted.",
			}),
		),
		vars: Type.Optional(
			Type.Record(Type.String(), ColorValueSchema, {
				description: "Reusable color variables",
			}),
		),
		colors: Type.Optional(ThemeColorsSchema),
		export: Type.Optional(
			Type.Object(
				{
					pageBg: Type.Optional(colorValue("Page background color")),
					cardBg: Type.Optional(colorValue("Card/container background color")),
					infoBg: Type.Optional(colorValue("Info sections background (system prompt, notices)")),
				},
				{
					description: "Optional colors for HTML export (defaults derived from userMessageBg if not specified)",
					additionalProperties: false,
				},
			),
		),
		physgo: Type.Optional(
			Type.Object(
				{
					colors: Type.Optional(
						Type.Record(
							Type.String({ pattern: "^[A-Za-z0-9_.-]+$" }),
							colorValue("Independent PhysGo position-slot color override; omit the slot to use the Pi token fallback"),
							{ description: "Position-slot overrides (e.g. header.accent, input.border, context.category.system-prompt)" },
						),
					),
				},
				{
					description: "PhysGo-only position color slots. Missing slots fall back to their Pi tokens.",
					additionalProperties: false,
				},
			),
		),
	},
	{
		title: "PhysGo Theme",
		description: "Theme schema for PhysGo Agent",
		additionalProperties: false,
	},
);

const compiledThemeSchema = Compile(ThemeJsonSchema);

export type ValidatedThemeJson = Static<typeof ThemeJsonSchema>;

/** Validate one theme document, throwing a message that names the offending tokens. */
export function validateThemeJson(label: string, json: unknown): ValidatedThemeJson {
	if (
		typeof json === "object" &&
		json !== null &&
		"name" in json &&
		typeof json.name === "string" &&
		json.name.includes("/")
	) {
		throw new Error(
			`Invalid theme name "${json.name}": theme names cannot contain "/" because it is reserved for automatic light/dark theme settings.`,
		);
	}

	if (!compiledThemeSchema.Check(json)) {
		const errors = Array.from(compiledThemeSchema.Errors(json));
		const otherErrors: string[] = [];

		for (const error of errors) {
			const path = error.instancePath || "/";
			otherErrors.push(`  - ${path}: ${error.message}`);
		}

		let errorMessage = `Invalid theme "${label}":\n`;
		if (otherErrors.length > 0) {
			errorMessage += `\n\nOther errors:\n${otherErrors.join("\n")}`;
		}

		throw new Error(errorMessage);
	}

	const record = json as { base?: string; colors?: Record<string, unknown>; physgo?: { colors?: Record<string, unknown> } };
	for (const [slot, value] of Object.entries(record.physgo?.colors ?? {})) {
		if (value === "") {
			throw new Error(
				`Invalid theme "${label}": physgo.colors.${slot} cannot be an empty string; omit the slot to use the Pi token fallback.`,
			);
		}
	}
	if (record.base !== "system") {
		const colors = record.colors ?? {};
		const missingColors = Object.entries(THEME_TOKENS)
			.filter(([name, descriptor]) => !("fallback" in descriptor) && !(name in colors))
			.map(([name]) => name);
		if (missingColors.length > 0) {
			let errorMessage = `Invalid theme "${label}":\n`;
			errorMessage += "\nMissing required color tokens:\n";
			errorMessage += missingColors
				.sort()
				.map((color) => `  - ${color}`)
				.join("\n");
			errorMessage += '\n\nPlease add these colors to your theme\'s "colors" object.';
			errorMessage += "\nSee the built-in themes (dark.json, light.json) for reference values.";
			throw new Error(errorMessage);
		}
	}

	return json as ValidatedThemeJson;
}
