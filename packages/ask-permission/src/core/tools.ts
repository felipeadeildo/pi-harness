import { dirname } from "node:path";

import { tildify } from "@adeildo/pi-kit";

import {
	commandsOf,
	commandWords,
	isReadOnlyCommand,
	type ShellCommand,
	type ShellWord,
} from "#core/readonly-bash.ts";

/** What an always yes can remember, broadest first. */
export interface Rememberable {
	levels: string[];
	/** The last level is the exact call, not a start that others share. */
	exact: boolean;
	/** One command of a longer line. */
	part?: true;
}

export interface LineCommand extends Rememberable {
	onlyReads: boolean;
}

export interface CallDescriptor {
	summary: string;
	/** Each covers the whole call, the last one exactly. */
	levels: string[];
	/** A shell line of several commands, which an always yes covers one by one. */
	commands?: LineCommand[];
}

export type ToolInput = Record<string, unknown>;

export interface ToolAdapter {
	describe(input: ToolInput): CallDescriptor;
	/** Undefined when the paths cannot be read. */
	paths(input: ToolInput): string[] | undefined;
	edits?: boolean;
	/** Never writes, whatever the input. Unlike `readOnly`, it does not pass the read-only bash layer. */
	onlyReads?: boolean;
	readOnly?(input: ToolInput): boolean;
	alwaysAsks?(input: ToolInput): boolean;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const INPUT_SUMMARY_MAX = 400;

const EMPTY_COMMAND = "(empty command)";
// A word the shell reads as it is written, so it needs no quotes.
const BARE_WORD = /^[\w@%+=:,./-]+$/;
// PowerShell is not parsed here: a line that could hold a second statement is remembered whole.
const PLAIN_POWERSHELL = /^[\w@%+=:,./\\\s-]+$/;
const CD_FLAG = /^-[LPe@]+$/;
const RELATIVE = /^\.\.?(\/|$)/;

const bash: ToolAdapter = {
	describe: (input) => lineTarget(text(input.command) ?? ""),
	paths: (input) => commandPaths(text(input.command) ?? ""),
	readOnly: (input) => isReadOnlyCommand(text(input.command) ?? ""),
};

const powershell: ToolAdapter = {
	describe: (input) => powershellTarget(text(input.command) ?? ""),
	paths: () => undefined,
};

const fileReader: ToolAdapter = {
	describe: (input) => {
		const path = text(input.path) ?? "";
		return { summary: path.trim() || "(no path)", levels: pathLevels(path) };
	},
	paths: (input) => [text(input.path)?.trim() || "."],
	onlyReads: true,
};

const fileWriter: ToolAdapter = { ...fileReader, edits: true, onlyReads: false };

const mcp: ToolAdapter = {
	describe: mcpTarget,
	paths: () => [],
};

const BUILT_IN: Record<string, ToolAdapter> = {
	bash,
	powershell,
	read: fileReader,
	grep: fileReader,
	find: fileReader,
	ls: fileReader,
	write: fileWriter,
	edit: fileWriter,
	mcp,
};

export type CustomTools = ReadonlyMap<string, Partial<ToolAdapter>>;

export function toolAdapter(toolName: string, custom: CustomTools = new Map()): ToolAdapter {
	const builtIn = BUILT_IN[toolName];
	if (builtIn) return builtIn;

	return {
		describe: (input) => ({ summary: summarizeInput(input), levels: [toolName] }),
		paths: () => [],
		...custom.get(toolName),
	};
}

export function isBuiltInTool(toolName: string): boolean {
	return toolName in BUILT_IN;
}

export function asToolInput(input: unknown): ToolInput {
	return typeof input === "object" && input !== null ? (input as ToolInput) : {};
}

// The start of a line covers it only when the line is one command: past a `&&`, a `|` or a
// subshell, `cd /repo` and `pnpm` would let anything through.
function lineTarget(command: string): CallDescriptor {
	const line = command.trim();
	if (line === "") return { summary: EMPTY_COMMAND, levels: [EMPTY_COMMAND] };

	const commands = commandsOf(command) ?? [];
	if (commands.length > 1)
		return { summary: line, levels: [line], commands: commands.map(lineCommand) };
	const start = startLevels(commands[0]?.words ?? []);
	return { summary: line, levels: [...new Set([...start, line])] };
}

/** The whole call, as an always yes remembers it when the call is not a line of several commands. */
export function wholeCall(target: CallDescriptor): Rememberable {
	return { levels: target.levels, exact: true };
}

function lineCommand({ words, onlyReads }: ShellCommand): LineCommand {
	const exact = words.every((word) => word.literal);
	const levels = startLevels(words);
	if (exact) levels.push(shellText(words));
	return { levels: [...new Set(levels)], exact, onlyReads, part: true };
}

/** The program, then the program and its first argument. An assignment before them changes what the
 * program does, so it leaves only the exact command. */
function startLevels(words: readonly ShellWord[]): string[] {
	if (ASSIGNMENT.test(words[0]?.text ?? "")) return [];
	const levels: string[] = [];
	for (let count = 1; count <= Math.min(2, words.length); count++) {
		const start = words.slice(0, count);
		if (!start.every((word) => word.literal)) break;
		levels.push(shellText(start));
	}
	return levels;
}

// Quoted as bash would read them back, so a remembered `echo 'a; rm x'` is never the line `echo a; rm x`.
function shellText(words: readonly ShellWord[]): string {
	return words
		.map(({ text: word }) =>
			BARE_WORD.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`,
		)
		.join(" ");
}

function powershellTarget(command: string): CallDescriptor {
	const line = command.trim();
	if (line === "") return { summary: EMPTY_COMMAND, levels: [EMPTY_COMMAND] };
	if (!PLAIN_POWERSHELL.test(line)) return { summary: line, levels: [line] };
	const words = line.split(/\s+/);
	return {
		summary: line,
		levels: [...new Set([words[0] ?? line, words.slice(0, 2).join(" "), line])],
	};
}

export function pathLevels(path: string): string[] {
	const exact = path.trim();
	if (!exact) return ["(no path)"];

	const display = tildify(exact);
	const directory = dirname(display);
	if (directory === "." || directory === display) return [display];

	return [directory, display];
}

function commandPaths(command: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
	const words = commandWords(command, env);
	if (words === undefined) return undefined;

	const paths: string[] = [];
	for (const word of words) {
		const path = pathValue(word);
		if (path !== undefined) paths.push(path);
	}

	// The folder a `cd` enters is reached too, and a bare one enters home.
	for (const { words: cd } of commandsOf(command, env) ?? []) {
		if (cd[0]?.text !== "cd") continue;
		const target = cd.slice(1).find(({ text: word }) => word !== "--" && !CD_FLAG.test(word));
		const folder = target?.text ?? "~";
		if (folder === "-" || (env.CDPATH && searchesCdPath(folder))) return undefined;
		paths.push(folder);
	}
	return [...new Set(paths)];
}

// Bash looks such a name up in every folder CDPATH lists.
function searchesCdPath(folder: string): boolean {
	return !folder.startsWith("/") && !folder.startsWith("~") && !RELATIVE.test(folder);
}

function pathValue(word: string): string | undefined {
	const value = word.startsWith("-") ? word.slice(word.indexOf("=") + 1) : word;
	if (value === "" || value.startsWith("-") || URL_SCHEME.test(value)) return undefined;
	return /^(~|\/|\.\.?$|\.\.?\/)/.test(value) || value.includes("/") ? value : undefined;
}

function summarizeInput(input: ToolInput): string {
	const keys = Object.keys(input);
	if (keys.length === 0) return "(no input)";

	try {
		const json = JSON.stringify(input);
		return json.length > INPUT_SUMMARY_MAX ? `${json.slice(0, INPUT_SUMMARY_MAX - 3)}...` : json;
	} catch {
		return `{ ${keys.join(", ")} }`;
	}
}

export function tokenize(command: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;

	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (char === undefined) break;

		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			continue;
		}

		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}

		if (char === "\\" && index + 1 < command.length) {
			const escaped = command[index + 1];
			if (escaped !== undefined) current += escaped;
			index++;
			continue;
		}

		if (/\s/.test(char)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}

		current += char;
	}

	if (current) tokens.push(current);
	return tokens;
}

function mcpTarget(input: ToolInput): CallDescriptor {
	const server = text(input.server);
	const tool = text(input.tool);

	if (server && tool) {
		return { summary: `${server}:${tool}`, levels: [server, `${server}:${tool}`] };
	}
	if (tool) return { summary: tool, levels: [tool] };
	if (server) return { summary: server, levels: [server] };
	return { summary: summarizeInput(input), levels: ["mcp"] };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}
