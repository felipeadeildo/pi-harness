// The gate, in a real browser: the daemon a bridge starts, the page it serves, and the flow. One line
// per step. Run it with `bun run gate`.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import permission from "@adeildo/pi-ask-permission";
import piQuestions from "@adeildo/pi-ask-questions";
import { TOOL_NAME } from "@adeildo/pi-ask-questions";
import { logPath, readTail, targetOf } from "@adeildo/pi-kit";
import { createRig, type Rig } from "@adeildo/pi-kit/rig";
import { emptySessionState, envelope, PROTOCOL } from "@adeildo/pi-remote-protocol";
import { GOES_ALONE } from "@adeildo/pi-remote-protocol/client";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Browser, chromium, type Page } from "playwright-core";

import { requestLink } from "../../src/cli/open.ts";
import { findWebDir } from "../../src/daemon/app.ts";
import piRemote from "../../src/index.ts";
import { readCurrent } from "../../src/launcher.ts";
import { daemonPaths, TICKET_ENV, TMUX_SOCKET } from "../../src/places.ts";
import { line } from "../../src/wire/lines.ts";

/** Where a browser is, if this machine has one. The CI runner does; a laptop may not. */
const BROWSERS = [
	"/usr/bin/google-chrome-stable",
	"/usr/bin/google-chrome",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const STEPS = [
	"the daemon's link opens the app, and the session list is there",
	"the list leads to the session's screen",
	"a prompt sent to an idle session runs",
	"a follow-up sent during a run waits in the queue, and can be taken back",
	"a question the model asks is answered in the browser",
	"after the daemon restarts, a reloaded page still draws the session and its mode",
	"a command typed offline goes out after the reload",
	"the session's changes open to a diff, and the diff to the file",
	"a new session starts from the page in a recent folder, and opens",
	"a shell opened from the page runs a command, and a reload draws the same screen",
] as const;

type Result = { ok: boolean; why?: string };
type Report = Result & { step: number };

let rig: Rig | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
let root = "";

function browserPath(): string | undefined {
	if (process.env.CHROME_PATH !== undefined) return process.env.CHROME_PATH;
	const system = BROWSERS.find((path) => existsSync(path));
	if (system !== undefined) return system;
	// A machine that ran Playwright's own installer has a browser in its cache, under a versioned
	// folder: take the newest, because the one the tests name may not be the one that is there.
	const cache = join(homedir(), ".cache", "ms-playwright");
	if (!existsSync(cache)) return undefined;
	const builds = readdirSync(cache)
		.filter((name) => name.startsWith("chromium-"))
		.sort()
		.at(-1);
	if (builds === undefined) return undefined;
	for (const binary of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
		const at = join(cache, builds, binary);
		if (existsSync(at)) return at;
	}
	return undefined;
}

async function main(): Promise<number> {
	root = mkdtempSync(join(tmpdir(), "pi-remote-gate-"));
	process.env.PI_REMOTE_DIR = root;
	process.env.PI_REMOTE_SHARE = "1";
	// The remote's tmux server lives under the run's folder, never beside the owner's.
	process.env.TMUX_TMPDIR = root;
	process.env.SHELL = "/bin/sh";
	delete process.env.TMUX;
	// Its own port, so two runs or a leftover daemon cannot collide on 7878.
	const port = await freePort();
	const reports: Report[] = [];
	try {
		if (findWebDir(join(import.meta.dir, "..", "..", "dist")) === undefined) {
			console.error("gate: no page beside the daemon; run `bun run --cwd packages/remote build`");
			return 1;
		}
		// The bridge starts the daemon when none answers, which is the path a user takes.
		const work = changedRepository(join(root, "work"));
		const rigRoot = join(root, "rig");
		fakeStart(rigRoot, work);
		rig = await createRig({
			root: rigRoot,
			cwd: work,
			// The permission feature owns the session mode, and the composer offers it: without it the picker
			// would promise a change the session cannot make.
			extensions: [piRemote, piQuestions, permission],
			// "ask me" gets a question back; every other prompt answers slowly, so a run is still going when
			// the next step types.
			answer: (context) =>
				lastSaid(context).includes("slow answer")
					? fauxAssistantMessage(`${"Answered, one word after another. ".repeat(60)}`.trim())
					: lastSaid(context).includes("ask me") && !answeredSince(context)
						? fauxAssistantMessage([
								fauxToolCall(TOOL_NAME, {
									questions: [
										{
											header: "Deploy",
											question: "Ship the release now?",
											options: [
												{ label: "Ship it", description: "Publish today." },
												{ label: "Wait", description: "Publish tomorrow." },
											],
										},
									],
								}),
							])
						: fauxAssistantMessage("Answered, one word after another, slowly."),
			// Fast enough that a tool call's JSON arrives in about a second, slow enough that the long
			// answer below still takes seconds to write out.
			tokensPerSecond: 50,
			settings: { remote: { port, startSessions: true, terminal: true } },
		});
		const link = await waitForLink();
		if ("url" in link) {
			browser = await chromium.launch({ executablePath: browserPath(), headless: true });
			page = await browser.newPage();
			// What the page says when it fails is the difference between "the app did not load" and
			// "the app loaded and drew nothing", and only the console tells them apart.
			page.on("console", (line) => {
				if (line.type() === "error") console.error(`page: ${line.text().slice(0, 160)}`);
			});
			page.on("pageerror", (error) => console.error(`page threw: ${String(error).slice(0, 160)}`));
			// The gate moves time: the outbox window is two minutes, and a test does not wait them.
			await page.clock.install();
			await page.goto(link.url);
			reports.push({ step: 1, ...(await seesList(page)) });
			reports.push({ step: 2, ...(await opensSession(page)) });
			reports.push({ step: 3, ...(await sendsPrompt(page, rig)) });
			reports.push({ step: 4, ...(await queuesFollowUp(page, rig)) });
			reports.push({ step: 5, ...(await answersQuestion(page, rig)) });
			reports.push({ step: 6, ...(await survivesRestart(page)) });
			reports.push({ step: 7, ...(await sentWhileOffline(page, rig)) });
			reports.push({ step: 8, ...(await readsChanges(page)) });
			reports.push({ step: 9, ...(await startsSession(page, work)) });
			reports.push({ step: 10, ...(await runsShell(page, work)) });
		} else {
			reports.push({ step: 1, ok: false, why: link.why });
		}
	} finally {
		stopDaemon();
		if (realTmux !== undefined) spawnSync(realTmux, ["-L", TMUX_SOCKET, "kill-server"]);
		await browser?.close();
		browser = undefined;
		rig?.dispose();
		rig = undefined;
		rmSync(root, { recursive: true, force: true });
		delete process.env.PI_REMOTE_DIR;
		delete process.env.PI_REMOTE_SHARE;
		delete process.env.TMUX_TMPDIR;
	}
	// The daemon this run started is gone: `stopDaemon` is what makes the next run able to listen,
	// and a signal 0 is how the same run can tell that it worked.
	const holder = readCurrent(root)?.pid;
	if (holder !== undefined) {
		try {
			process.kill(holder, 0);
			console.error(`gate: the daemon ${holder} outlived the run`);
			reports.push({ step: 0, ok: false, why: `the daemon ${holder} outlived the run` });
		} catch {
			// The process is gone, which is what the end of a run asks for.
		}
	}

	for (const [at, name] of STEPS.entries()) {
		const report = reports.find((one) => one.step === at + 1);
		const mark = report?.ok === true ? "pass" : "fail";
		console.log(
			`${mark}  ${at + 1}. ${name}${report?.why === undefined ? "" : ` — ${report.why}`}`,
		);
	}
	const passed = STEPS.every((_, at) => reports.some((one) => one.step === at + 1 && one.ok));
	return passed && reports.every((one) => one.ok) ? 0 : 1;
}

/** The daemon the bridge started, found by the socket it leaves in the remote's folder. */
async function waitForLink(): Promise<{ url: string } | { why: string }> {
	const { socket } = daemonPaths(root);
	const deadline = Date.now() + 30_000;
	for (;;) {
		const link = await requestLink(socket);
		if ("url" in link) return link;
		if (Date.now() > deadline) return { why: link.reason };
		await Bun.sleep(100);
	}
}

/** Every session the daemon knows is a row, and each row is the link to its screen. */
async function seesList(page: Page): Promise<Result> {
	const rows = page.locator("a[href*='/session/']");
	try {
		await rows.first().waitFor({ timeout: 30_000 });
		return { ok: (await rows.count()) > 0 };
	} catch (error) {
		const text = (
			await page
				.locator("body")
				.innerText()
				.catch(() => "")
		).slice(0, 160);
		return { ok: false, why: `no session link (${short(error)}) at ${page.url()}: ${text}` };
	}
}

/** The row opens the screen, which draws the conversation and the composer. */
async function opensSession(page: Page): Promise<Result> {
	try {
		const row = page.locator("a[href*='/session/']").first();
		const href = await row.getAttribute("href");
		await row.click();
		if (href !== null) await page.waitForURL(`**${href}`, { timeout: 30_000 });
		await page.getByTestId("composer").waitFor({ timeout: 30_000 });
		return await carriesTheOpeningsState(page);
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

/** No `cost.changed` has been sent yet, so only the opening can have put the cost there. */
async function carriesTheOpeningsState(page: Page): Promise<Result> {
	const deadline = Date.now() + 20_000;
	let seen = "no cached state";
	while (Date.now() < deadline) {
		seen = await page.evaluate(() => {
			const key = Object.keys(localStorage).find((one) => one.startsWith("pi-remote:session:"));
			const state = JSON.parse(localStorage.getItem(key ?? "") ?? "{}").state ?? {};
			return typeof state.cost?.total === "number" ? "cost" : `no cost (${Object.keys(state)})`;
		});
		if (seen === "cost") return { ok: true };
		await Bun.sleep(200);
	}
	return { ok: false, why: `the page holds no cost the opening carried: ${seen}` };
}

/** The session's settings sheet, open on one of its rows. */
async function openSetting(page: Page, row: RegExp): Promise<void> {
	await page.getByRole("button", { name: /^Session settings: / }).click({ timeout: 20_000 });
	await page.getByRole("dialog", { name: "Session" }).getByRole("button", { name: row }).click({
		timeout: 20_000,
	});
}

async function marksTheChosenOption(page: Page): Promise<Result> {
	try {
		await openSetting(page, /^Permission mode: /);
		const sheet = page.getByRole("dialog", { name: "Permission mode" });
		await sheet.waitFor({ timeout: 20_000 });
		const row = sheet.getByRole("radio", { checked: true });
		const rows = await sheet.getByRole("radio").count();
		const bars = await sheet.getByTestId("option-bar").count();
		const marked = (await row.first().getByTestId("option-bar").count()) === 1;
		await sheet.getByRole("button", { name: "Close", exact: true }).click({ timeout: 10_000 });
		return rows > 1 && bars === 1 && marked
			? { ok: true }
			: {
					ok: false,
					why: `of ${rows} rows the sheet has ${bars} marks and the chosen one ${marked ? "has" : "lacks"} it`,
				};
	} catch (error) {
		return { ok: false, why: `the permission dial did not open a sheet (${short(error)})` };
	}
}

/** The registry's size depends on the machine's credentials, so the step needs one model at least. */
async function searchesModels(page: Page): Promise<Result> {
	try {
		// The rig's model is `rig/scripted`. The opening is the only thing that carries it to a page that
		// opens after the session started, so a chip that names it has read the opening.
		await page.getByRole("button", { name: /^Session settings: model scripted/ }).waitFor({
			timeout: 20_000,
		});
		await openSetting(page, /^Model: scripted/);
		const sheet = page.getByRole("dialog", { name: "Model" });
		await sheet.waitFor({ timeout: 20_000 });
		const all = await sheet.getByRole("radio").count();
		await sheet.getByRole("textbox", { name: "Search models" }).fill("zzzz-no-such-model");
		const none = await sheet.getByRole("radio").count();
		await sheet.getByRole("textbox", { name: "Search models" }).fill("");
		const back = await sheet.getByRole("radio").count();
		await sheet.getByRole("button", { name: "Close", exact: true }).click({ timeout: 10_000 });
		return all >= 1 && none === 0 && back === all
			? { ok: true }
			: {
					ok: false,
					why: `the model sheet listed ${all}, then ${none} for a search nothing matches, then ${back}`,
				};
	} catch (error) {
		return { ok: false, why: `the model chip did not open a sheet (${short(error)})` };
	}
}

/** Each of the three steps (typed, sent, branch grew) fails with its own sentence. */
async function sendsPrompt(page: Page, rig: Rig): Promise<Result> {
	try {
		// Counted before the click, not after: the scripted model answers at once, so a run that starts
		// and ends between the click and the first read looks like no run at all.
		const entries = (): number => rig.session.sessionManager.getBranch().length;
		const before = entries();
		const box = page.getByRole("textbox", { name: "Prompt" });
		await box.click({ timeout: 20_000 });
		await box.fill("say hello from the gate");
		if ((await box.inputValue()) !== "say hello from the gate")
			return { ok: false, why: "the field did not take the text" };
		// The composer has two buttons whose name starts with "Send" ("Send" and "Send now"), and a
		// click on a disabled one does nothing: exact, and then the field must be empty afterwards.
		await page.getByRole("button", { name: "Send", exact: true }).click({ timeout: 20_000 });
		if ((await box.inputValue()) !== "")
			return { ok: false, why: "the screen did not send: the field still holds the text" };

		const deadline = Date.now() + 20_000;
		while (entries() <= before && Date.now() < deadline) await Bun.sleep(100);
		if (entries() > before) {
			const origin = page
				.locator(".remote-you", { hasText: "say hello from the gate" })
				.locator(".remote-from");
			const marked = Date.now() + 20_000;
			let said = "";
			while (!said.startsWith("from ") && Date.now() < marked) {
				said = (
					(await origin
						.first()
						.textContent({ timeout: 1_000 })
						.catch(() => "")) ?? ""
				).trim();
				if (!said.startsWith("from ")) await Bun.sleep(100);
			}
			if (!said.startsWith("from "))
				return { ok: false, why: `the prompt the browser sent says no origin (read "${said}")` };
			// The label of what the person said wears the theme's accent: the page is light, and pi's light
			// accent is #7459b4. The state carries the name; only the app knows the value.
			const who = await page
				.locator(".remote-you", { hasText: "say hello from the gate" })
				.locator(".remote-who")
				.first()
				// Runs in the page, where `getComputedStyle` is a global this file's types do not know.
				.evaluate(
					(label) =>
						(
							globalThis as unknown as { getComputedStyle(of: unknown): { color: string } }
						).getComputedStyle(label).color,
				);
			if (who !== "rgb(116, 89, 180)")
				return {
					ok: false,
					why: `the label of the prompt the browser sent is colored ${who}, not the accent`,
				};
			const searched = await searchesModels(page);
			return searched.ok ? await marksTheChosenOption(page) : searched;
		}
		const seen = await rig
			.until((line) => line.type === "prompt.received", 2_000)
			.then(() => true)
			.catch(() => false);
		return {
			ok: false,
			why: seen
				? "the bridge logged the prompt and pi never started: the inbox or the delivery"
				: "the prompt never reached the bridge: the outbox or the wire",
		};
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

async function queuesFollowUp(page: Page, rig: Rig): Promise<Result> {
	try {
		const box = page.getByRole("textbox", { name: "Prompt" });
		// The step before left a run going; this one needs its own, or its first message is the one
		// that waits and the queue row is about the wrong prompt.
		const idle = Date.now() + 20_000;
		while (!rig.session.isIdle && Date.now() < idle) await Bun.sleep(50);
		await box.click({ timeout: 20_000 });
		await box.fill("first, a slow answer please");
		await page.keyboard.press("Enter");
		// The run is what makes the next message wait, so the step waits for it to start, on the event
		// the session is in, not on the branch having grown.
		const deadline = Date.now() + 20_000;
		const busy = (): boolean => !rig.session.isIdle;
		while (!busy() && Date.now() < deadline) await Bun.sleep(50);
		if (!busy()) return { ok: false, why: "the run never started" };

		// A run that ended first means the message went in at once, not that the queue is broken.
		const sentWhileBusy = busy();
		const before = rig.session.sessionManager.getBranch().length;
		// The row is told by its id, which the screen carries as the DOM id: an earlier row can still
		// be waiting, and a second row with the same words is the row text cannot tell apart.
		const heldIds = (): Promise<string[]> =>
			page.getByTestId("held-row").evaluateAll((rows) => rows.map((one) => one.id));
		const known = new Set(await heldIds());
		await box.fill("wait for me");
		await page.keyboard.press("Enter");
		let fresh: string | undefined;
		let mostRows = 0;
		const appeared = Date.now() + 90_000;
		while (fresh === undefined && Date.now() < appeared) {
			const ids = await heldIds();
			mostRows = Math.max(mostRows, ids.length);
			fresh = ids.find((id) => id !== "" && !known.has(id));
			if (fresh === undefined) await Bun.sleep(100);
		}
		if (fresh === undefined) {
			const delivered = rig.session.sessionManager.getBranch().length > before;
			return {
				ok: false,
				why: `no queue row (rows before: ${known.size}, most rows seen: ${mostRows}, run going at the send: ${sentWhileBusy}, message delivered: ${delivered})`,
			};
		}
		const row = page.locator(`[data-testid="held-row"][id="${fresh}"]`);
		const said = (await row.getByTestId("held-text").innerText()).trim();

		await row.getByRole("button", { name: "Withdraw", exact: true }).click();
		await row.waitFor({ state: "detached", timeout: 20_000 });
		return said === "wait for me" ? { ok: true } : { ok: false, why: `the queue showed "${said}"` };
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

/** The proof is the question closing in the session state and the run going on. */
async function answersQuestion(page: Page, rig: Rig): Promise<Result> {
	try {
		const box = page.getByRole("textbox", { name: "Prompt" });
		await box.click({ timeout: 20_000 });
		await box.fill("ask me before you ship");
		await page.keyboard.press("Enter");

		// The option's accessible name carries its description, so the match is a prefix.
		const option = page.getByRole("button", { name: /^Ship it/ });
		try {
			// The scripted model writes the tool call at two tokens a second, so the JSON takes ~30 s.
			await option.waitFor({ timeout: 90_000 });
		} catch {
			const said = await page
				.locator("body")
				.innerText()
				.catch(() => "");
			return { ok: false, why: `no question: ${JSON.stringify(said.slice(0, 300))}` };
		}
		// Once on the session's screen, in the dialog. The list beside it also shows the question in
		// its row, so the count stays inside `main`.
		const seen = await page.getByRole("main").getByText("Ship the release now?").count();
		if (seen !== 1)
			return { ok: false, why: `the question is on the screen ${seen} times, not once` };
		const before = rig.session.sessionManager.getBranch().length;
		await option.click();
		await page.getByRole("button", { name: "Send answer", exact: true }).click();

		// The question closed and the run went on: the dialog is gone, and the branch grew with the
		// answer the model read and the words it said after it.
		await option.waitFor({ state: "detached", timeout: 60_000 });
		const deadline = Date.now() + 60_000;
		while (rig.session.sessionManager.getBranch().length <= before && Date.now() < deadline)
			await Bun.sleep(50);
		return rig.session.sessionManager.getBranch().length > before
			? { ok: true }
			: { ok: false, why: "the run did not go on after the answer" };
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

/** The model asks once per prompt, or it would ask again after every tool result. */
function answeredSince(context: { messages: readonly { role?: string }[] }): boolean {
	const lastUser = context.messages.map((one) => one.role).lastIndexOf("user");
	return context.messages.slice(lastUser + 1).some((one) => one.role === "toolResult");
}

/** What the person last typed, which is how the scripted model knows which turn it is answering. */
function lastSaid(context: { messages: readonly { role?: string; content?: unknown }[] }): string {
	const last = [...context.messages].reverse().find((one) => one.role === "user");
	const content = last?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (typeof part === "object" && part !== null && "text" in part ? part.text : ""))
		.filter((text): text is string => typeof text === "string")
		.join(" ");
}

/** The screen says it was queued; the branch says it arrived. */
async function sentWhileOffline(page: Page, rig: Rig): Promise<Result> {
	try {
		const before = rig.session.sessionManager.getBranch().length;
		const box = page.getByRole("textbox", { name: "Prompt" });
		await page.context().setOffline(true);
		try {
			await box.click({ timeout: 20_000 });
		} catch {
			const open = await page.getByRole("button", { name: /^Ship it/ }).count();
			const shown = await page.getByTestId("composer").isVisible();
			return {
				ok: false,
				why: `the prompt could not be clicked (question open: ${open > 0}, composer shown: ${shown}, ${await cachedState(page)})`,
			};
		}
		await box.fill("typed while the wire was down");
		await page.keyboard.press("Enter");
		// The device keeps it: the outbox is drawn, and nothing reached the session.
		await page.getByTestId("composer").waitFor({ timeout: 20_000 });
		await Bun.sleep(500);

		await page.context().setOffline(false);
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.getByTestId("composer").waitFor({ timeout: 60_000 });

		const arrived = Date.now() + 60_000;
		while (rig.session.sessionManager.getBranch().length <= before && Date.now() < arrived)
			await Bun.sleep(200);
		if (rig.session.sessionManager.getBranch().length > before) return { ok: true };
		// Where the command stopped tells the failures apart: `ready`/`held` is the queue's reading, `sent`
		// the connection took it, `received` the session's log has it.
		const kept = await page.evaluate(() => {
			const found: { key: string; id?: string; state?: string; at?: number }[] = [];
			for (let at = 0; at < localStorage.length; at++) {
				const key = localStorage.key(at) ?? "";
				const value = localStorage.getItem(key) ?? "";
				if (!value.includes("typed while the wire was down")) continue;
				const outbox = (
					JSON.parse(value) as {
						outbox?: { id: string; state: string; at: number; data?: { text?: string } }[];
					}
				).outbox;
				const one = outbox?.find(
					(command) => command.data?.text === "typed while the wire was down",
				);
				found.push({ key, id: one?.id, state: one?.state, at: one?.at });
			}
			return found;
		});
		const first = kept[0];
		if (first === undefined)
			return { ok: false, why: "the command left the outbox and never reached the session" };
		const age = first.at === undefined ? undefined : Date.now() - first.at;
		const waiting = first.state === "waiting";
		const manager = rig.session.sessionManager;
		const received =
			first.id !== undefined &&
			readTail(logPath(targetOf(manager as never))).some(
				(event) =>
					event.type === "command.received" && (event.data as { id?: string }).id === first.id,
			);
		return {
			ok: false,
			why: `the command is still in the outbox (state: ${first.state}, ready: ${waiting && age !== undefined && age <= GOES_ALONE}, held: ${waiting && age !== undefined && age > GOES_ALONE}, sent: ${first.state === "sent"}, received: ${received})`,
		};
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

/** The state the page draws from, not what the daemon sent. */
async function cachedState(page: Page): Promise<string> {
	return page.evaluate(() => {
		for (let at = 0; at < localStorage.length; at++) {
			const key = localStorage.key(at) ?? "";
			if (!key.startsWith("pi-remote:session:")) continue;
			const state = (
				JSON.parse(localStorage.getItem(key) ?? "{}") as {
					state?: {
						questions?: Record<string, { closed?: boolean }>;
						permissions?: { serves?: boolean; mode?: string };
					};
				}
			).state;
			const questions = Object.entries(state?.questions ?? {}).map(
				([id, one]) => `${id}${one.closed === true ? ":closed" : ":open"}`,
			);
			return `cache questions=[${questions.join(",")}] serves=${state?.permissions?.serves} mode=${state?.permissions?.mode}`;
		}
		return "no cached session";
	});
}

async function survivesRestart(page: Page): Promise<Result> {
	try {
		const dial = page.getByRole("button", { name: /^Session settings: / });
		// A field that is not on the page yet reads as "not edits", so a slow page is a wait and not a
		// 30-second error that says nothing about which part was missing.
		const isEdits = async (): Promise<boolean> =>
			(
				(await dial.getAttribute("aria-label", { timeout: 1_000 }).catch(() => null)) ?? ""
			).endsWith("permission mode edits");
		await openSetting(page, /^Permission mode: /);
		await page.getByRole("radio", { name: "edits", exact: true }).click({ timeout: 20_000 });
		// The chip follows the state, so a mode that sticks is the state having taken it.
		const chosen = Date.now() + 20_000;
		while (!(await isEdits()) && Date.now() < chosen) await Bun.sleep(100);
		if (!(await isEdits())) return { ok: false, why: "the mode never stuck, before any restart" };

		// The daemon goes away, as a restart does.
		const holder = readCurrent(root)?.pid;
		if (holder === undefined) return { ok: false, why: "no daemon to restart" };
		process.kill(holder, "SIGTERM");
		const back = Date.now() + 45_000;
		while (readCurrent(root)?.pid === holder && Date.now() < back) await Bun.sleep(200);
		if (readCurrent(root)?.pid === holder) return { ok: false, why: "no daemon came back" };

		await page.reload({ waitUntil: "domcontentloaded" });
		await page.getByTestId("composer").waitFor({ timeout: 60_000 });
		// The mode and the closed question arrive together; reading one once is a race.
		const settled = Date.now() + 60_000;
		const stillOpen = async (): Promise<boolean> =>
			(await page.getByRole("button", { name: /^Ship it/ }).count()) > 0;
		while ((!(await isEdits()) || (await stillOpen())) && Date.now() < settled)
			await Bun.sleep(200);
		const mode = await isEdits();
		const closed = !(await stillOpen());
		return mode && closed
			? { ok: true }
			: {
					ok: false,
					why: `mode back=${mode}, question closed=${closed}, dials on the page=${await dial.count()}, composers=${await page.getByTestId("composer").count()}, ${await cachedState(page)}`,
				};
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

const ADDED = "a line the session added";

/** A repository with one commit and `notes.md` changed since, as the session's folder. */
function changedRepository(dir: string): string {
	mkdirSync(dir, { recursive: true });
	// A hook that runs the gate sets `GIT_DIR`, which would point these at the checkout.
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "gate",
		GIT_AUTHOR_EMAIL: "gate@example.com",
		GIT_COMMITTER_NAME: "gate",
		GIT_COMMITTER_EMAIL: "gate@example.com",
	};
	const git = (...args: string[]): void => {
		const done = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args[0]}: ${done.stderr}`);
	};
	writeFileSync(join(dir, "notes.md"), "the first line\n");
	git("init", "-q");
	git("add", ".");
	git("commit", "-qm", "first");
	appendFileSync(join(dir, "notes.md"), `${ADDED}\n`);
	return dir;
}

async function readsChanges(page: Page): Promise<Result> {
	try {
		await page.getByRole("link", { name: "Files and changes" }).click({ timeout: 20_000 });
		const row = page.getByRole("button", { name: /notes\.md/ });
		try {
			await row.click({ timeout: 20_000 });
		} catch {
			const said = await page
				.locator("main")
				.innerText()
				.catch(() => "");
			return {
				ok: false,
				why: `no notes.md in the changes: ${JSON.stringify(said.slice(0, 200))}`,
			};
		}
		const added = page.getByText(ADDED);
		try {
			await added.first().waitFor({ timeout: 20_000 });
		} catch {
			return { ok: false, why: "the row opened and no diff with the added line showed" };
		}
		const open = page.getByRole("link", { name: "Open the file" });
		await open.click();
		// The diff holds both lines too, and stays a moment after the URL changes.
		await open.waitFor({ state: "detached", timeout: 20_000 });
		try {
			await page.getByText("the first line").first().waitFor({ timeout: 20_000 });
			await added.first().waitFor({ timeout: 20_000 });
		} catch {
			return { ok: false, why: "the file opened without the line the diff showed" };
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

let tmuxLog = "";
/** Found before the fake goes first on PATH: the terminal step needs the real one. */
const realTmux = Bun.which("tmux") ?? undefined;

/**
 * The daemon starts pi with tmux; here both are fakes first on PATH. The tmux one keeps the
 * arguments of a start (the one with the ticket) and hands every other call to the real tmux.
 * One pi session file names `work` as a recent folder.
 */
function fakeStart(rigRoot: string, work: string): void {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	tmuxLog = join(root, "tmux-args");
	const real = realTmux === undefined ? "exit 127" : `exec "${realTmux}" "$@"`;
	writeFileSync(
		join(bin, "tmux"),
		`#!/bin/sh\ncase "$*" in *${TICKET_ENV}=*) printf '%s\\n' "$@" > "${tmuxLog}";; *) ${real};; esac\n`,
		{ mode: 0o755 },
	);
	writeFileSync(join(bin, "pi"), "#!/bin/sh\n", { mode: 0o755 });
	process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
	const sessions = join(rigRoot, "agent", "sessions", "work");
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, "1.jsonl"), `${JSON.stringify({ type: "session", cwd: work })}\n`);
}

/** What pi's bridge says first, with the ticket tmux was given, so the daemon ties it to the start. */
function fakeBridge(
	at: { machine: string; session: string; epoch: string },
	cwd: string,
	ticket: string,
): Socket {
	const client = connect(daemonPaths(root).socket);
	client.once("connect", () => {
		client.write(line(envelope("hello", "bridge", { protocol: PROTOCOL, version: "0.0.0" }, at)));
		const live = { pid: process.pid, startedAt: Date.now(), cwd, kind: "terminal", ticket };
		client.write(line(envelope("event", "session.live", live, { ...at, seq: 0 })));
		const summary = {
			session: at.session,
			machine: at.machine,
			cwd,
			kind: "terminal",
			state: emptySessionState(),
		};
		client.write(line(envelope("event", "state", { summary, entries: [] }, { ...at, seq: 1 })));
	});
	return client;
}

async function startsSession(page: Page, work: string): Promise<Result> {
	const machine = /\/session\/([^/]+)\//.exec(page.url())?.[1];
	if (machine === undefined) return { ok: false, why: `not on a session: ${page.url()}` };
	let bridge: Socket | undefined;
	try {
		await page.getByRole("link", { name: "New session" }).first().click({ timeout: 20_000 });
		await page
			.getByRole("button", { name: /^Start pi in / })
			.first()
			.click({ timeout: 20_000 });
		const asked = Date.now() + 20_000;
		while (!existsSync(tmuxLog) && Date.now() < asked) await Bun.sleep(50);
		if (!existsSync(tmuxLog)) return { ok: false, why: "the page asked, and tmux never ran" };
		const args = readFileSync(tmuxLog, "utf8").split("\n");
		const folder = args[args.indexOf("-c") + 1];
		if (folder !== realpathSync(work))
			return { ok: false, why: `tmux ran in ${folder}, not ${work}` };
		const ticket = args
			.find((arg) => arg.startsWith(`${TICKET_ENV}=`))
			?.slice(TICKET_ENV.length + 1);
		if (ticket === undefined) return { ok: false, why: "tmux ran without the ticket" };
		const session = randomUUID();
		bridge = fakeBridge({ machine, session, epoch: "e1" }, folder, ticket);
		try {
			await page.waitForURL(new RegExp(`/session/${machine}/${session}`), { timeout: 20_000 });
		} catch {
			return { ok: false, why: `the started session never opened, the page is at ${page.url()}` };
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, why: short(error) };
	} finally {
		bridge?.destroy();
	}
}

/** The command prints what it was not typed as, so the screen shows the shell ran it. */
const TYPED = "printf 'gate %s\\n' $((6 * 7))";
const PRINTED = "gate 42";

async function runsShell(page: Page, work: string): Promise<Result> {
	if (realTmux === undefined) return { ok: false, why: "tmux is not installed here" };
	try {
		await page
			.getByRole("link", { name: "Terminals", exact: true })
			.first()
			.click({ timeout: 20_000 });
		await page.getByLabel("New shell in").fill(work, { timeout: 20_000 });
		await page.getByRole("button", { name: "Open shell" }).click();
		await page.waitForURL(/\/terminal\//, { timeout: 20_000 });
		const screen = page.locator(".xterm-rows");
		// Typed before the shell draws its prompt, the line is echoed and the output follows the prompt.
		const printed = screen.getByText(new RegExp(`(^|\\s)${PRINTED}$`));
		await page.getByText(/^Connected to /).waitFor({ timeout: 20_000 });
		await page.locator(".xterm-helper-textarea").focus();
		await page.keyboard.type(TYPED);
		await page.keyboard.press("Enter");
		try {
			await printed.waitFor({ timeout: 20_000 });
		} catch {
			return { ok: false, why: `the shell never printed "${PRINTED}": ${await screenOf(page)}` };
		}
		await page.reload();
		await page.getByText(/^Connected to /).waitFor({ timeout: 20_000 });
		try {
			await printed.waitFor({ timeout: 20_000 });
		} catch {
			return {
				ok: false,
				why: `after the reload the screen lost "${PRINTED}": ${await screenOf(page)}`,
			};
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, why: short(error) };
	}
}

async function screenOf(page: Page): Promise<string> {
	const text = await page
		.locator(".xterm-rows")
		.innerText()
		.catch(() => "");
	return JSON.stringify(text.trim().slice(-200));
}

/** The detached daemon outlives this process and would hold the port for the next run. */
function stopDaemon(): void {
	// The socket is renamed after binding, so `lsof` on its path finds nothing; use the pid it wrote.
	const holder = readCurrent(root)?.pid;
	if (holder !== undefined) {
		try {
			process.kill(holder, "SIGTERM");
		} catch {
			// Already gone: the socket outlived it, and nothing else holds the port.
		}
	}
	const { socket } = daemonPaths(root);
	const found = spawnSync("lsof", ["-t", `--`, socket], { encoding: "utf8" });
	for (const pid of (found.stdout ?? "").split("\n")) {
		const at = Number(pid.trim());
		if (Number.isInteger(at) && at > 0) {
			try {
				process.kill(at, "SIGTERM");
			} catch {
				// Already gone: the socket outlived it, and nothing else holds the port.
			}
		}
	}
}

/** A port nothing listens on, taken and released so the daemon can have it. */
function freePort(): number {
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
	const { port } = server;
	server.stop(true);
	return port;
}

function short(error: unknown): string {
	return (
		String(error instanceof Error ? error.message : error)
			.split("\n")[0]
			?.slice(0, 120) ?? "unknown"
	);
}

process.exit(await main());
