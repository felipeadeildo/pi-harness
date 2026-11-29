import { join } from "node:path";

import { createApp, defineFeature, type FeatureScope } from "@adeildo/pi-kit";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
	type Applied,
	applyDefaults,
	type LoggedIn,
	readDecided,
	webSearchConfigPath,
	writeDecided,
} from "./config.ts";
import { ANSWER_MODELS, JUDGE_MODELS, type ModelChoice } from "./defaults.ts";
import { installedPackages, standaloneSource } from "./standalone.ts";

export { ANSWER_MODELS, JUDGE_MODELS, WEB_DEFAULTS } from "./defaults.ts";

export interface WebOptions {
	/** Where the harness records which defaults it already wrote. */
	decidedPath?: string;
	configPath?: () => string;
	packages?: () => ReturnType<typeof installedPackages>;
	mount?: (pi: ExtensionAPI) => void;
}

export function webFeature(options: WebOptions = {}) {
	return defineFeature({
		id: "web",
		description: "Web search, page fetching and answers from a page, from pi-web-access",
		setup(scope) {
			const standalone = standaloneSource(
				(options.packages ?? (() => installedPackages(process.cwd())))(),
			);
			if (standalone === undefined) (options.mount ?? loadWebAccess())(scope);
			const decidedPath =
				options.decidedPath ?? join(getAgentDir(), "extensions", "pi-harness", "web.json");
			scope.onSessionStart((ctx) =>
				setUp(scope, ctx, {
					decidedPath,
					configPath: (options.configPath ?? webSearchConfigPath)(),
					standalone,
				}),
			);
		},
	});
}

export const web = webFeature();

/**
 * A `require`, not an `import`: pi's loader then compiles pi-web-access and hands it pi's own
 * modules. An import runs it natively, and it loads a second copy of pi wherever one is installed.
 */
function loadWebAccess(): (pi: ExtensionAPI) => void {
	const loaded = require("pi-web-access/dist/index.js") as { default: (pi: ExtensionAPI) => void };
	return loaded.default;
}

function setUp(
	scope: FeatureScope,
	ctx: ExtensionContext,
	where: { decidedPath: string; configPath: string; standalone: string | undefined },
): void {
	const applied = applyDefaults(where.configPath, where.decidedPath, loggedIn(ctx));
	if (applied.error !== undefined) scope.warn(`${applied.error}, so its defaults were not written`);
	else if (applied.written.length > 0)
		ctx.ui.notify(
			`Web search set up in ${where.configPath}: ${applied.written.join(", ")}${models(applied)}.`,
			"info",
		);

	if (where.standalone === undefined) return;
	const state = readDecided(where.decidedPath);
	if (state.toldStandalone === where.standalone) return;
	ctx.ui.notify(
		`pi-web-access is installed on its own (${where.standalone}), so the harness's pinned copy stays off. Remove it from your packages to use the pinned one.`,
		"info",
	);
	writeDecided(where.decidedPath, { ...state, toldStandalone: where.standalone });
}

function loggedIn(ctx: ExtensionContext): LoggedIn {
	const registry = ctx.modelRegistry;
	if (registry === undefined) return {};
	return {
		answer: ANSWER_MODELS.find(({ provider, model }) => {
			const found = registry.find(provider, model);
			return found !== undefined && registry.hasConfiguredAuth(found);
		}),
		judge: JUDGE_MODELS.find(
			({ provider, model }) =>
				registry.findOfType("classifier", provider, model) !== undefined &&
				registry.getProviderAuthStatus(provider).configured,
		),
	};
}

function models({ answer, judge }: Applied): string {
	const parts: string[] = [];
	if (answer !== undefined) parts.push(`answers from ${named(answer)}`);
	if (judge !== undefined) parts.push(`off-topic results judged by ${named(judge)}`);
	return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

function named({ provider, model }: ModelChoice): string {
	return `${provider}/${model}`;
}

export default function piWeb(pi: ExtensionAPI): void {
	createApp(pi, { name: "pi-web" }).use(web).build();
}
