// The diagram's colors come from the active pi theme, so it reads like the rest of the transcript.
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Color, colorToHex, type RgbColor, type TerminalColors } from "@earendil-works/pi-tui";

export type ThemeColors = Pick<Theme, "appearance" | "colors" | "getFgAnsi" | "fg">;

/** The `--pele-*` variables a diagram is drawn with, by name without the prefix. */
export type PeleColors = Record<string, string>;

const ROLES: Record<string, ThemeColor> = {
	fg: "text",
	muted: "muted",
	line: "accent",
	border: "borderMuted",
	accent: "accent",
	critical: "error",
	"series-1": "accent",
	"series-2": "syntaxString",
	"series-3": "success",
	"series-4": "error",
	"series-5": "syntaxVariable",
	"series-6": "warning",
	"series-7": "syntaxKeyword",
	"series-8": "thinkingXhigh",
};

/**
 * Nodes and lanes keep the terminal's own background, since the harness paints none. Labels over a
 * line are cut out in the background the terminal reported, or in black or white by the theme's
 * appearance. Each token has the color pi resolves for it, and an ANSI color is the terminal's own.
 */
export function peleColors(theme: ThemeColors, terminal: TerminalColors = {}): PeleColors {
	const colors: PeleColors = {};
	for (const [name, role] of Object.entries(ROLES))
		colors[name] = toHex(theme.colors[role], terminal.palette);
	colors.bg = terminal.background ? rgbHex(terminal.background) : guessedBackground(theme);
	colors.surface = "transparent";
	colors["surface-alt"] = "transparent";
	return colors;
}

function toHex(color: Color, palette: RgbColor[] | undefined): string {
	const reported = color.kind === "indexed" ? palette?.[color.index] : undefined;
	return reported ? rgbHex(reported) : colorToHex(color);
}

function rgbHex(color: RgbColor): string {
	return colorToHex({ kind: "rgb", ...color });
}

function guessedBackground(theme: ThemeColors): string {
	return theme.appearance === "dark" ? "#000000" : "#ffffff";
}
