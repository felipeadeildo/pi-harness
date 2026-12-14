// Reverse engineers the Claude Code release we mimic: version, features, betas and request shape.
// Drives the interactive TUI in a pty with its own config directory, so nothing reaches Anthropic.
//
// bun packages/providers/eval/claude-code/contract.ts [--version 2.1.299] [--channel latest]
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const BASE = "https://downloads.claude.ai/claude-code-releases";
const PROMPT = "Reply with the single word: pong";
const READY = 3_000;
const QUIET = 1_500;
const TURN = 120_000;
const POLL = 250;
const KEY = "sk-ant-api03-eval";

export type Channel = "stable" | "latest";

export interface Feature {
	name: string;
	/** What `anthropic-beta` carries to ask for it. */
	header: string;
	/** Whether a turn of the TUI asks for it. */
	turn: boolean;
	/** What enabling it changes, from the binary and from the turn captured here. */
	description: string;
}

/** From the field each feature is sent beside, its endpoint and the bundled docs: builds carry no descriptions. */
const NOTES: Record<string, string> = {
	"claude-code-20250219":
		"marks the request as Claude Code's, which is where Anthropic reads the plan from",
	"oauth-2025-04-20": "goes beside an OAuth token, so dropping it moves the request off that path",
	"interleaved-thinking-2025-05-14":
		"thinking carries on between tool calls instead of stopping at each one",
	"context-1m-2025-08-07": "the million token context window, on the models that have it",
	"context-management-2025-06-27":
		"travels with `context_management`, the edits that clear old tool results",
	"structured-outputs-2025-12-15": "travels with `output_config.format`, which pi never sends",
	"web-search-2025-03-05": "the server runs the search",
	"web-search-results-only-2026-11-15":
		"only on the web search tool's own query, which asks for results with no written answer, so a reply is unaffected",
	"advanced-tool-use-2025-11-20": "tools load on demand instead of all at once",
	"tool-search-tool-2025-10-19": "the earlier name of that same tool search",
	"effort-2025-11-24": "travels with `output_config.effort`",
	"task-budgets-2026-03-13": "travels with `task_budget`, which pi never sends",
	"prompt-caching-scope-2026-01-05":
		"changes what the cache covers, and nothing in the request itself",
	"prompt-caching-evict-2026-05-12": "travels with `evict_on_complete`, which pi never sends",
	"cache-keepalive-2026-09-03":
		"used on the call that keeps a cached conversation alive, not on a request for a reply",
	"extended-cache-ttl-2025-04-11": "a one hour `cache_control.ttl` is only honoured with it",
	"fast-mode-2026-02-01": 'travels with `speed: "fast"`, which pi never sends',
	"redact-thinking-2026-02-12": "hides the thinking of earlier turns from the model",
	"thinking-resumption-2026-07-17": "thinking picks up where an earlier request left it",
	"resumption-2026-10-08":
		"a reply cut by `max_tokens`, a server timeout or a pause comes with a token the next request continues from",
	"thinking-token-count-2026-05-13": "adds thinking counts to the usage the reply reports",
	"afk-mode-2026-01-31": "the server acts on it, and nothing in the request changes",
	"advisor-tool-2026-03-01": "the advisor tool, which asks a second model for advice",
	"cache-diagnosis-2026-04-07":
		"the reply says what the cache did; Claude Code drops this one when the API refuses it",
	"context-hint-2026-04-09": "the server acts on it, and nothing in the request changes",
	"mcp-servers-2025-12-04": "only used on the MCP server endpoints, so a reply is unaffected",
	"files-api-2025-04-14": "only used on the Files endpoints, so a reply is unaffected",
	"environments-2025-11-01": "only used on the environments endpoints, so a reply is unaffected",
	"ccr-byoc-2025-07-29": "only used on the code runner endpoints, so a reply is unaffected",
	"tool-provenance-2026-10-26":
		"travels with `x-cc-internal-tool-provenance-server-url`, the URLs of the servers behind the tools",
	"per-turn-control-2026-07-01": "travels with the per turn control fields",
	"timing-2026-09-09": "asks the reply to say how long the request took",
	"mid-conversation-tool-changes-2026-07-01":
		"lets the tool list change in the middle of a conversation",
	"inline-tools-2026-09-15":
		"tool definitions travel inside the messages instead of the `tools` field",
	"server-side-fallback-2026-06-01": "travels with `fallbacks`",
	"program-use-case-ids-2026-09-17": "travels with `program_use_case_id`, which names the use case",
	"server-side-fallback-2026-07-01": "travels with `fallbacks`, by category",
	"fallback-credit-2026-06-01": "counts a fallback against a credit",
	"auto-mode-classifier-2026-07-16": "the classifier that decides the auto mode",
	"claude-code-side-query-2026-09-29":
		"only on the side queries beside a turn, so a reply is unaffected",
	"dangerous-tool-use-2026-09-03": "travels with `safeguards`",
	"subagent-review-2026-11-17":
		"only on the auto mode's safety review of what a subagent did and reported, so a reply is unaffected",
	"thinking-display-updates-2026-08-18": "streams updates to how thinking is displayed",
	"message-threads-2026-08-12": "only used on the thread endpoints, so a reply is unaffected",
	"thinking-binding-controls-2026-08-01": "travels with `thinking.block_binding`",
	"mid-conversation-system-clear-at-2026-08-21": "lets a system block be cleared mid conversation",
};

/** The ones pi asks for by itself, which the settings therefore cannot take away. */
const PI_ASKS = new Set([
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"server-side-fallback-2026-07-01",
	"thinking-binding-controls-2026-08-01",
	"inline-tools-2026-09-15",
]);

/** Read from the identifiers a minified predicate tests; a window with none is left out. */
const GATES: readonly (readonly [string, string])[] = [
	["firstPartyOnlyBetas", "Anthropic's own API only."],
	["anthropicAws", "Anthropic's own API only."],
	["firstPartyCapabilityBetas", "Only when the account has the capability."],
	["experimentalBetasOff", "Off once experimental betas are disabled."],
	["vertex", "Vertex and Foundry only."],
	["bedrock", "Bedrock and Mantle only."],
	["perTurnTiming", "Only when per turn timing is on."],
	["interleavedThinking", "Only while thinking is on."],
	["haiku", "Not sent for Haiku."],
];

/** The class of gate each header sits behind, when the build states one. */
export function gates(source: string, declared: readonly Declaration[]): Map<string, string> {
	const known = new Map(declared.map(({ variable, header }) => [variable, header]));
	const found = new Map<string, string>();
	for (const match of source.matchAll(/\{beta:([A-Za-z_$][\w$]*),when:/g)) {
		const header = known.get(match[1] ?? "");
		if (header === undefined || match.index === undefined) continue;
		const identifiers = new Set(predicate(source, match.index).split(/[^A-Za-z0-9_$]+/));
		for (const [keyword, phrase] of GATES)
			if (identifiers.has(keyword)) {
				found.set(header, phrase);
				break;
			}
	}
	return found;
}

/** The text of the predicate at `at`, or of the function it only calls. */
function predicate(source: string, at: number): string {
	const own = untilBrace(source, at);
	const callee = /when:\(\)=>([A-Za-z_$][\w$]*)\(\)$/.exec(own)?.[1];
	if (callee === undefined) return own;

	// Minified names repeat across modules, so the closest definition before the table wins.
	const defined = source.lastIndexOf(`function ${callee}(){`, at);
	return defined === -1 ? own : untilBrace(source, defined);
}

// Past the object's own brace starts the next feature's gate.
function untilBrace(source: string, from: number): string {
	const close = source.indexOf("}", from);
	return source.slice(from, close === -1 ? from + 200 : close);
}

function describe(header: string, gate: string | undefined): string {
	const note = NOTES[header] ?? "nothing in this build says what it does";
	const sentence = `${note.charAt(0).toUpperCase()}${note.slice(1)}.`;
	const parts = [gate, sentence].filter((part) => part !== undefined);
	if (PI_ASKS.has(header))
		parts.push("Pi already asks for this one, so this switch cannot turn it off.");
	return parts.join(" ");
}

export interface Contract {
	version: string;
	userAgent: string;
	/** What `cc_entrypoint` of the billing header carries. */
	entrypoint: string;
	identity: string;
	/** The blocks a turn puts in `system`, by length, and where the cache breakpoints are. */
	system: { length: number; cacheControl: boolean }[];
	/** The body fields a turn sends besides `system` and `messages`. */
	fields: string[];
	features: Feature[];
}

/** The version a channel points at, as plain text. */
export async function channelVersion(channel: Channel): Promise<string> {
	const version = (await text(`${BASE}/${channel}`)).trim();
	if (!/^[0-9]+(\.[0-9]+)+$/.test(version))
		throw new Error(`${channel} answered ${JSON.stringify(version)}, which is not a version`);
	return version;
}

/** `before` is the previous build's registry, which stands in when this build has none to read. */
export async function capture(
	version: string,
	workdir: string,
	before: readonly Feature[],
): Promise<Contract> {
	const binary = await download(version, workdir);
	const turn = await probeTurn(binary, PROMPT);
	const source = (await readFile(binary)).toString("latin1");

	const system = blocks(turn.body.system);
	const features = registry(source, betasOf(turn.headers), before);

	return {
		version,
		userAgent: headerOf(turn.headers, "user-agent"),
		entrypoint: billing(system)?.match(/cc_entrypoint=([^;]+)/)?.[1] ?? "",
		identity: system[1]?.text ?? "",
		system: system.map((block) => ({
			length: block.text.length,
			cacheControl: block.cache_control !== undefined,
		})),
		fields: Object.keys(turn.body)
			.filter((field) => field !== "system" && field !== "messages")
			.toSorted(),
		features,
	};
}

/** The platform directory Anthropic uses for this host. */
function platform(): string {
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	if (process.platform === "darwin") return `darwin-${arch}`;
	if (process.platform === "linux") return `linux-${arch}`;
	throw new Error(`${process.platform} is not a platform Claude Code ships for`);
}

interface Manifest {
	platforms: Record<string, { binary: string; checksum: string }>;
}

/** Downloads the version into `workdir` and returns the binary's path. */
async function download(version: string, workdir: string): Promise<string> {
	const manifest = JSON.parse(await text(`${BASE}/${version}/manifest.json`)) as Manifest;
	const key = platform();
	const entry = manifest.platforms[key];
	if (entry === undefined) throw new Error(`${version} does not ship for ${key}`);

	const binary = join(workdir, `claude-${version}`);
	if (await exists(binary)) return binary;

	await mkdir(workdir, { recursive: true });
	const response = await fetch(`${BASE}/${version}/${key}/${entry.binary}.zst`);
	if (!response.ok || !(await unpack(response, `${binary}.zst`, binary))) {
		const plain = await fetch(`${BASE}/${version}/${key}/${entry.binary}`);
		if (!plain.ok) throw new Error(`${entry.binary}: ${plain.status} ${plain.statusText}`);
		await writeFile(binary, Buffer.from(await plain.arrayBuffer()));
	}
	await chmod(binary, 0o755);

	const digest = createHash("sha256")
		.update(await readFile(binary))
		.digest("hex");
	if (digest !== entry.checksum)
		throw new Error(`${key}: the binary hashes to ${digest}, not to ${entry.checksum}`);
	return binary;
}

/** Unpacks a `.zst`, saying whether this host has the `zstd` to do it. */
async function unpack(response: Response, packed: string, binary: string): Promise<boolean> {
	await writeFile(packed, Buffer.from(await response.arrayBuffer()));
	const done = await exec("zstd", ["-d", "-f", packed, "-o", binary]).then(
		() => true,
		() => false,
	);
	await rm(packed, { force: true });
	return done;
}

interface Declaration {
	name: string;
	header: string;
	/** The minified variable holding it, which is what a gate table names. */
	variable: string;
}

/**
 * The features a build declares, with what a turn of it asked for. A build shipped as bytecode keeps
 * its strings but not the calls pairing a name with its header, so the previous registry stands in:
 * less the headers the build no longer carries, plus any beta its turn sends that it did not list.
 */
export function registry(
	source: string,
	betas: readonly string[],
	before: readonly Feature[],
): Feature[] {
	const sent = new Set(betas);
	const declared = declarations(source);
	if (declared !== undefined) {
		const gated = gates(source, declared);
		return declared.map(({ name, header }) => ({
			name,
			header,
			turn: sent.has(header),
			description: describe(header, gated.get(header)),
		}));
	}
	if (before.length === 0)
		throw new Error("this build has no feature registry, and there is none before it to carry");

	const kept = before
		.filter((feature) => source.includes(feature.header))
		.map((feature) => ({ ...feature, turn: sent.has(feature.header) }));
	const listed = new Set(kept.map((feature) => feature.header));
	const added = betas
		.filter((header) => !listed.has(header) && !header.startsWith("x-cc-internal-"))
		.map((header) => ({
			name: nameOf(header),
			header,
			turn: true,
			description: describe(header, undefined),
		}));
	return [...kept, ...added];
}

/** `context-1m-2025-08-07` is `context_1m`: the header less its date. */
function nameOf(header: string): string {
	return header.replace(/-\d{4}-?\d{2}-?\d{2}.*$/, "").replaceAll("-", "_");
}

/** `VAR=z("name", "header")`. The builder function's name changes between builds, so it is read off the `"claude_code"` call. */
function declarations(source: string): Declaration[] | undefined {
	const anchor = source.indexOf('"claude_code"');
	if (anchor < 0) return undefined;

	const factory = /=([A-Za-z_$][\w$]*)\($/.exec(source.slice(anchor - 40, anchor))?.[1];
	if (factory === undefined) throw new Error("this build declares its features with no call");

	const window = source.slice(anchor - 200, anchor + 6_000);
	const pair =
		/([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\("([a-z][a-z0-9_]*)",\s*("[a-z0-9][a-z0-9.-]*"|[A-Za-z_$][\w$]*)\)/g;
	const found: Declaration[] = [];
	for (const [, variable, callee, name, spelled] of window.matchAll(pair)) {
		if (callee !== factory || variable === undefined || name === undefined || spelled === undefined)
			continue;
		const header = spelled.startsWith('"')
			? spelled.slice(1, -1)
			: constant(source, spelled, anchor);
		// `x-cc-internal-` headers are latches between Claude Code's own processes, not features.
		if (header === undefined || header.startsWith("x-cc-internal-")) continue;
		found.push({ name, header, variable });
	}
	if (found.length < 20)
		throw new Error(`this build yielded ${found.length} features, which is too few to trust`);
	return found;
}

/** The name must stand alone; the closest assignment before the registry wins. */
export function constant(source: string, name: string, before: number): string | undefined {
	const assigned = new RegExp(
		`(?<![\\w$])${name.replaceAll("$", "\\$")}="([a-z0-9][a-z0-9.-]*)"`,
		"g",
	);
	let found: string | undefined;
	for (const match of source.matchAll(assigned)) {
		if (found !== undefined && match.index > before) break;
		found = match[1];
	}
	return found;
}

interface Turn {
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

interface Block {
	type: string;
	text: string;
	cache_control?: unknown;
}

/** Types once the TUI stops drawing, so build startup time does not matter. */
async function probeTurn(binary: string, prompt: string): Promise<Turn> {
	const home = await mkdtemp(join(tmpdir(), "claude-code-eval-"));
	const config = join(home, "config");
	await mkdir(config, { recursive: true });
	await writeFile(join(config, ".claude.json"), JSON.stringify(seed(home)));

	let turn: Turn | undefined;

	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = parse(Buffer.concat(chunks).toString("utf8"));
			if (request.method !== "POST" || body === undefined || !asks(body, prompt)) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end("{}");
				return;
			}
			turn ??= { headers: redact(request.headers), body };
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(STREAM);
		});
	});

	const port = await new Promise<number>((resolve, reject) => {
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (typeof address !== "object" || address === null) reject(new Error("no port"));
			else resolve(address.port);
		});
	});

	const command =
		process.platform === "darwin" ? ["-q", "/dev/null", binary] : ["-qec", binary, "/dev/null"];
	const child = spawn("script", command, {
		env: {
			...process.env,
			TERM: "xterm-256color",
			COLUMNS: "120",
			LINES: "40",
			CLAUDE_CONFIG_DIR: config,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
			ANTHROPIC_API_KEY: KEY,
			// Otherwise the local server counts as a custom URL, and the turn is not the one
			// api.anthropic.com gets.
			_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1",
			DISABLE_TELEMETRY: "1",
			DISABLE_AUTOUPDATER: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		},
		cwd: home,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr?.resume();

	try {
		await settled(child, READY, QUIET);
		child.stdin?.write(`${prompt}\r`);
		await waitFor(() => turn !== undefined, Date.now() + TURN);
		if (turn === undefined) throw new Error(`no turn arrived within ${TURN} ms`);
		return turn;
	} finally {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		server.close();
		await rm(home, { recursive: true, force: true });
	}
}

/** What the TUI needs to skip its first run questions. */
function seed(cwd: string): Record<string, unknown> {
	return {
		hasCompletedOnboarding: true,
		theme: "dark",
		hasTrustDialogAccepted: true,
		customApiKeyResponses: { approved: [KEY], rejected: [] },
		projects: {
			[cwd]: {
				hasTrustDialogAccepted: true,
				allowedTools: [],
				hasCompletedProjectOnboarding: true,
			},
		},
	};
}

/** Resolves once the child has drawn something and then stopped drawing for `quiet` ms. */
function settled(child: ChildProcess, min: number, quiet: number): Promise<void> {
	return new Promise((resolve) => {
		let timer = setTimeout(resolve, min);
		child.stdout?.on("data", () => {
			clearTimeout(timer);
			timer = setTimeout(resolve, quiet);
		});
	});
}

/** A turn, in the shape the Messages API sends it. */
const STREAM = [
	`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_eval", type: "message", role: "assistant", model: "claude-eval", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}`,
	`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
	`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } })}`,
	`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
	`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}`,
	`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
	"",
].join("\n\n");

/** The naming request also carries the prompt, inside `<session>`, so the text alone is not enough. */
function asks(body: Record<string, unknown>, prompt: string): boolean {
	if (!Array.isArray(body.messages)) return false;
	return body.messages.some((message) => {
		if (!isObject(message) || message.role !== "user" || !Array.isArray(message.content))
			return false;
		return message.content.some(
			(block) => isObject(block) && block.type === "text" && block.text === prompt,
		);
	});
}

function billing(system: Block[]): string | undefined {
	return system.find((block) => block.text.startsWith("x-anthropic-billing-header"))?.text;
}

/** The headers as strings, with anything that can sign a request taken out. */
function redact(headers: Record<string, string | string[] | undefined>): Record<string, string> {
	const keep: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		if (name === "authorization" || name === "x-api-key") keep[name] = "<redacted>";
		else keep[name] = Array.isArray(value) ? value.join(", ") : value;
	}
	return keep;
}

function headerOf(headers: Record<string, string>, name: string): string {
	const value = headers[name];
	if (value === undefined) throw new Error(`the turn sent no ${name}`);
	return value;
}

function betasOf(headers: Record<string, string>): string[] {
	return headerOf(headers, "anthropic-beta")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
}

/** The request body, or nothing when the request carried none. */
function parse(sent: string): Record<string, unknown> | undefined {
	if (sent === "") return undefined;
	try {
		const body: unknown = JSON.parse(sent);
		return isObject(body) ? body : undefined;
	} catch {
		return undefined;
	}
}

/** The text blocks of a `system` array, which is the only kind Claude Code sends. */
function blocks(system: unknown): Block[] {
	if (!Array.isArray(system)) throw new Error("the turn sent no system blocks");
	return system.filter(
		(block): block is Block =>
			isObject(block) && block.type === "text" && typeof block.text === "string",
	);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function text(url: string): Promise<string> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
	return response.text();
}

function exec(command: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(command, args, (error) => (error === null ? resolve() : reject(error)));
	});
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

/** Waits for `ready` to hold, up to `deadline`. */
async function waitFor(ready: () => boolean, deadline: number): Promise<void> {
	while (Date.now() < deadline && !ready()) await sleep(POLL);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			channel: { type: "string", default: "latest" },
			workdir: { type: "string", default: join(tmpdir(), "claude-code-eval") },
		},
	});
	const version = values.version ?? (await channelVersion(values.channel as Channel));
	const golden = JSON.parse(
		await readFile(join(import.meta.dir, "golden.json"), "utf-8"),
	) as Contract;
	console.log(JSON.stringify(await capture(version, values.workdir, golden.features), null, 2));
}
