// The diagram's colors come from the active pi theme, so it reads like the rest of the transcript.
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Color, colorToHex, type RgbColor, type TerminalColors } from "@earendil-works/pi-tui";

export type ThemeColors = Pick<Theme, "colors" | "getFgAnsi" | "fg">;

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
 * line are cut out in the background the terminal reported, or a guess from the text's lightness.
 * A token the theme leaves to the terminal (its default color, a faint one, an ANSI index) comes as
 * pi resolves it, with the palette the terminal reported for the ANSI colors.
 */
export function peleColors(theme: ThemeColors, terminal: TerminalColors = {}): PeleColors {
	const colors: PeleColors = {};
	for (const [name, role] of Object.entries(ROLES))
		colors[name] = toHex(theme.colors[role], terminal.palette);
	const dark = luminance(colors.fg ?? "#000000") > 0.5;
	colors.bg = terminal.background ? rgbHex(terminal.background) : dark ? "#000000" : "#ffffff";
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

function luminance(color: string): number {
	const value = Number.parseInt(color.slice(1), 16);
	const red = (value >> 16) & 255;
	const green = (value >> 8) & 255;
	const blue = value & 255;
	return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
}
