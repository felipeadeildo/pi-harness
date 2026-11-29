// The bridge inside every pi: keeps the launcher pointing at the newest pi and publishes the session
// to the daemon, starting one when none answers.
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	createApp,
	defineFeature,
	bySession,
	followSessionStatus,
	isObject,
	LOGGED_EVENT,
	logFrom,
	piSource,
	provideProtected,
	provideSessionStart,
	SESSION_STATUS,
	type Started,
} from "@adeildo/pi-kit";
import { type Envelope, PROMPT_KINDS, type PromptKind } from "@adeildo/pi-remote-protocol";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Activity, answerOf, branchOf, saidOf, watchBranch } from "./bridge/activity.ts";
import { ClientAsks } from "./bridge/asks.ts";
import { Bridge, type SessionKind } from "./bridge/bridge.ts";
import { Commands, Refused } from "./bridge/commands.ts";
import type { GoneReason } from "./bridge/connection.ts";
import { forwardDialogs } from "./bridge/dialogs.ts";
import { letterOf, SessionInbox } from "./bridge/inbox.ts";
import { PromptOrigins } from "./bridge/origins.ts";
import { commandsFor } from "./bridge/slash.ts";
import { openInBrowser } from "./browser.ts";
import { linkOf } from "./cli/open.ts";
import { commandApi } from "./commands-api.ts";
import { startDaemon, writeLauncher } from "./launcher.ts";
import { CLIENT_PORT, daemonDir, daemonPaths } from "./places.ts";
import { deskTerminal, forwardOtherDialogs, port, startSessions, terminal } from "./settings.ts";
import { builtVersion, VERSION } from "./version.ts";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

/** A terminal, or RPC with `PI_REMOTE_SHARE=1`. `pi -p` and subagents are not shown. */
export function sessionKind(mode: string): SessionKind | undefined {
	if (mode === "tui") return "terminal";
	if (mode === "rpc" && process.env.PI_REMOTE_SHARE === "1") return "background";
	return undefined;
}

/** A reload is no end: the next runtime goes on. */
export function goneReason(
	reason: "quit" | "reload" | "new" | "resume" | "fork",
): GoneReason | undefined {
	switch (reason) {
		case "quit":
			return "exit";
		case "reload":
			return undefined;
		case "new":
		case "resume":
		case "fork":
			return "replaced";
	}
}

export interface RemoteOptions {
	/** Where the built daemon, command and page are. */
	dist?: string;
}

export function remoteFeature({ dist = DIST }: RemoteOptions = {}) {
	return defineFeature({
		id: "remote",
		description: "Reach your sessions from a phone, a browser or another machine",
		settings: [port, forwardOtherDialogs, startSessions, terminal, deskTerminal],
		setup(scope) {
			const source = piSource(scope);
			followSessionStatus(scope, (message) => scope.warn(message));
			// The agent runs as you: without this it could answer its own question or read the machine's key.
			provideProtected(scope.events, () => {
				const dir = daemonDir();
				return {
					paths: [dir],
					sockets: [
						daemonPaths(dir).socket,
						`127.0.0.1:${CLIENT_PORT}`,
						`localhost:${CLIENT_PORT}`,
					],
					commands: ["pi-remote"],
				};
			});
			let bridge: Bridge | undefined;
			let asks: ClientAsks | undefined;
			let inbox: SessionInbox | undefined;
			let commands: Commands | undefined;
			let restoreDialogs: (() => void) | undefined;
			let stopOrigins: (() => void) | undefined;
			let stopStarts: (() => void) | undefined;
			let stopBranch: (() => void) | undefined;
			let activity: Activity | undefined;
			let cwd: string | undefined;

			scope.on("session_start", (_event, ctx) => {
				const kind = sessionKind(ctx.mode);
				if (kind === undefined) return;
				cwd = ctx.cwd;
				activity = new Activity(ctx.cwd, (now) => bridge?.acting(now));
				const dir = daemonDir();
				const version = builtVersion(dist) ?? VERSION;
				if (version !== VERSION)
					scope.warn(
						`the remote's daemon and page were built from ${version}, and its source is ${VERSION}: run \`bun run --cwd packages/remote build\``,
					);
				try {
					writeLauncher(dir, {
						node: process.execPath,
						cli: join(dist, "cli.js"),
						daemon: join(dist, "daemon.js"),
						version,
					});
				} catch (error) {
					scope.warn(`could not write the pi-remote launcher: ${String(error)}`);
				}
				const origins = new PromptOrigins();
				stopOrigins?.();
				stopOrigins = origins.provide(scope);
				stopStarts?.();
				stopStarts = provideSessionStart(scope.events, async (request) =>
					startedOf(await bridge?.request("session.start", request, START_MS)),
				);
				const api = commandApi(scope, ctx, origins);
				inbox = new SessionInbox(scope, {
					send: (text, deliverAs) => api.send(text, deliverAs),
					busy: () => api.busy(),
					arrived: (text, by) => {
						api.arrived(text, by);
						bridge?.sentBy(text, by);
					},
					queued: (queue) => bridge?.queued(queue),
				});
				inbox.start();
				bridge = new Bridge(ctx, source, {
					path: daemonPaths(dir).socket,
					scope,
					version,
					kind,
					command: (message) => commands?.run(message),
					api,
					offered: () => commandsFor(scope.getCommands()),
					startDaemon: () => startDaemon(dir, port.get(scope)),
					warn: (message) => scope.warn(message),
				});
				// The folder as text: the watch can outlive this ctx, and a stale ctx throws when read.
				const folder = ctx.cwd;
				bridge.branched(branchOf(folder));
				stopBranch?.();
				stopBranch = watchBranch(folder, () => bridge?.branched(branchOf(folder)));
				bridge.start();
				commands = new Commands({
					session: ctx.sessionManager.getSessionId(),
					effects: {
						abort: () => ctx.abort(),
						compact: (instructions) =>
							ctx.compact(
								instructions === undefined ? undefined : { customInstructions: instructions },
							),
						rename: (name) => api.rename(name),
						setModel: (provider, id) => api.setModel(provider, id),
						setThinking: (level) => api.setThinking(level),
						setMode: (mode, by) => api.setMode(mode, by),
						prompt: (id, by, text, deliverAs) =>
							inbox?.put(letterOf(id, by, text, deliverAs ?? "followUp")),
						clearQueue: (ids) => inbox?.take(ids) ?? [],
						answerAsk: (fields, by) => {
							const ask = typeof fields.ask === "string" ? fields.ask : "";
							bridge?.answer(ask, fields.result, by);
						},
						stop: (force) => {
							if (force)
								throw new Refused("a forced stop needs a background session, which has a runner");
							bridge?.cancelAsks();
							ctx.abort();
							ctx.shutdown();
						},
					},
					history: bridge.ran(),
					answer: (kind, type, data, id) => bridge?.connection.answer(kind, type, data, id),
					received: (id, command, by) => {
						logFrom(ctx, scope.events, "command.received", { id, command, by });
					},
					outcome: (id, command, by, outcome) => {
						logFrom(ctx, scope.events, "command.outcome", { id, command, by, outcome });
					},
				});
				if (kind === "background") {
					asks = new ClientAsks({
						events: scope.events,
						send: (event) => bridge?.connection.event(event.type, event.data),
						warn: (message) => scope.warn(message),
					});
					asks.start();
				}
				if (kind === "terminal") {
					restoreDialogs?.();
					restoreDialogs = forwardDialogs(ctx.ui, {
						events: scope.events,
						ctx,
						terminal: () => bySession("terminal", scope, ctx.sessionManager),
						enabled: () => forwardOtherDialogs.get(scope),
					});
				}
			});

			scope.onShutdown(() => {
				stopStarts?.();
				stopStarts = undefined;
				stopOrigins?.();
				stopOrigins = undefined;
				stopBranch?.();
				stopBranch = undefined;
				asks?.stop();
				asks = undefined;
				restoreDialogs?.();
				restoreDialogs = undefined;
			});
			scope.on("agent_settled", () => {
				inbox?.settle();
				activity?.settled();
				if (cwd !== undefined) bridge?.branched(branchOf(cwd));
			});
			// The letter stays queued until a run starts, so a send pi drops is visible.
			scope.on("agent_start", () => {
				inbox?.started();
				activity?.started();
			});
			// Only the terminal can answer `custom()` and the editor.
			const onlyTerminal = (kind: string): kind is PromptKind =>
				PROMPT_KINDS.some((one) => one === kind);
			scope.on("ui_prompt_start", (event) => {
				if (onlyTerminal(event.kind)) bridge?.prompted(true, event.kind, event.title);
			});
			scope.on("ui_prompt_end", (event) => {
				if (onlyTerminal(event.kind)) bridge?.prompted(false, event.kind, undefined);
			});
			// Pi emits this before it clears the flag that makes a send throw, so the queue drains on the
			// next turn of the loop.
			const afterCompaction = (_event: unknown, ctx: ExtensionContext): void => {
				scope.defer(() => {
					if (ctx.isIdle()) inbox?.settle();
				});
			};
			scope.on("session_before_compact", () => activity?.compacting());
			scope.on("session_compact", afterCompaction);
			scope.on("session_compact_failed", afterCompaction);
			scope.on("message_start", (event) => bridge?.stream.messageStart(event));
			scope.on("message_update", (event) => {
				bridge?.stream.messageUpdate(event);
				activity?.streamed(event.assistantMessageEvent.type);
			});
			scope.on("message_end", (event) => {
				bridge?.stream.messageEnd(event);
				const said =
					event.message.role === "assistant" ? saidOf(answerOf(event.message)) : undefined;
				if (said !== undefined) bridge?.said(said);
			});
			scope.on("tool_execution_start", (event) => {
				bridge?.stream.toolStart(event);
				activity?.toolStarted(event.toolCallId, event.toolName, event.args);
			});
			scope.on("tool_execution_update", (event) => bridge?.stream.toolUpdate(event));
			scope.on("tool_execution_end", (event) => {
				bridge?.stream.toolEnd(event);
				activity?.toolEnded(event.toolCallId);
			});
			scope.on("turn_end", (event) => {
				bridge?.stream.turnEnd(event);
				// The turn's cost is whole only after its last message was forwarded.
				bridge?.charged();
			});
			scope.on("session_tree", (event) => {
				bridge?.connection.event("leaf.changed", { leaf: event.newLeafId });
			});
			// Pi's JSON mode has no form for a model change.
			scope.on("model_select", (event) => {
				bridge?.connection.event("pi.model_select", {
					type: "model_select",
					model: { provider: event.model.provider, id: event.model.id },
					source: event.source,
				});
			});
			scope.on("thinking_level_select", (event) => {
				bridge?.connection.event("pi.thinking_level_select", {
					type: "thinking_level_select",
					level: event.level,
				});
			});
			scope.on("session_info_changed", (event) => {
				bridge?.connection.event("pi.session_info_changed", {
					type: "session_info_changed",
					name: event.name,
				});
			});

			SESSION_STATUS.onChanged(scope, (state) => {
				if (state !== undefined) bridge?.connection.event("session.status", { status: state });
			});
			scope.events.on(LOGGED_EVENT, (line: unknown) => {
				if (!isObject(line) || typeof line.session !== "string" || typeof line.type !== "string")
					return;
				bridge?.logged({ session: line.session, type: line.type, data: line.data });
			});

			scope.registerCommand("remote", {
				description:
					"Open this machine's sessions in a browser, with a link good once for a minute",
				handler: async (_args, ctx) => {
					const link = linkOf(
						await bridge?.request("token.issue", {}),
						"the daemon did not answer",
					);
					if ("reason" in link) {
						ctx.ui.notify(`pi-remote: ${link.reason}, so there is no link yet`, "warning");
						return;
					}
					openInBrowser(link.url);
					const elsewhere =
						link.tailnet === undefined ? "" : `; on your devices on the tailnet, ${link.tailnet}`;
					ctx.ui.notify(`pi-remote: ${link.url} works once, for a minute${elsewhere}`, "info");
				},
			});

			scope.on("session_shutdown", async (event) => {
				const ending = bridge;
				bridge = undefined;
				await ending?.stop(goneReason(event.reason));
			});
		},
	});
}

export const remote = remoteFeature();

/** The daemon waits 20 s for the new pi; the rest is tmux and the socket. */
const START_MS = 30_000;

/** The daemon's answer to `session.start`, in the contract's words. */
export function startedOf(answer: Envelope | undefined): Started {
	const data = isObject(answer?.data) ? answer.data : {};
	if (
		answer?.kind === "reply" &&
		typeof data.machine === "string" &&
		typeof data.session === "string"
	)
		return { machine: data.machine, session: data.session };
	if (answer?.kind === "error" && typeof data.reason === "string") return { reason: data.reason };
	return { reason: "the remote's daemon did not answer in time" };
}

export default function piRemote(pi: ExtensionAPI): void {
	createApp(pi, { name: "pi-remote" }).use(remote).build();
}
