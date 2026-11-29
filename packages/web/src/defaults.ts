// What the harness writes into pi-web-access's web-search.json. The numbers behind each choice are
// in docs/how-it-works.md, and test/contract.test.ts runs them through the pinned version's own checks.

export interface WebDefault {
	key: string;
	value: unknown;
	/** What the harness wrote here before: a file that still holds one of them gets `value`. */
	previous?: readonly unknown[];
	why: string;
}

const FALLBACK_ON = ["transient", "quota", "network", "invalid-response", "empty"];

export const SEARCH_ROUTING = {
	providers: ["exa", "openai", "keenable", "parallel-mcp"],
	fallbackOn: [...FALLBACK_ON, "unsupported", "domain-miss"],
};

export const WEB_DEFAULTS: readonly WebDefault[] = [
	{
		key: "searchRouting",
		value: SEARCH_ROUTING,
		previous: [{ providers: ["exa", "keenable", "parallel-mcp"], fallbackOn: FALLBACK_ON }],
		why: "Exa and OpenAI each brought one off-topic link in 32; OpenAI takes 8 s and needs a Codex login, so it answers only when Exa fails",
	},
	{
		key: "fetchRouting",
		value: {
			providers: ["http", "jina", "parallel-mcp"],
			allowRemoteHostedProviders: true,
		},
		why: "the local reader misses pages that hide their text in scripts, such as gov.br, and Jina reads them without a key",
	},
];

export interface ModelChoice {
	provider: string;
	model: string;
}

/** The first one with a login answers `fetch_content` in answer mode; with none, the session's model does. */
export const ANSWER_MODELS: readonly ModelChoice[] = [
	{ provider: "deepseek", model: "deepseek-flash" },
	{ provider: "openai-codex", model: "gpt-6-luna" },
];

export const ANSWER_KEY = "fetch.answer";

/** The first classifier with a login judges whether a search answered off the topic; pi-web-access calibrated each. */
export const JUDGE_MODELS: readonly ModelChoice[] = [
	{ provider: "typesafe", model: "jev-latest" },
	{ provider: "cloudflare-workers-ai", model: "@cf/cloudflare/clef" },
	{ provider: "cloudflare-workers-ai", model: "typesafe/jev-1.14.0" },
];

export const JUDGE_KEY = "searchRouting.offTopicModel";

export function judged(routing: typeof SEARCH_ROUTING, judge: ModelChoice) {
	return {
		...routing,
		fallbackOn: [...routing.fallbackOn, "off-topic"],
		offTopicModel: `${judge.provider}/${judge.model}`,
	};
}
