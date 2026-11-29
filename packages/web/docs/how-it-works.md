# How the web config was chosen

The [README](../README.md) covers what this package sets. This page shows the measurements behind it.

We ran each of pi-web-access's jobs against the providers that need no key (Exa, Keenable, Parallel, DuckDuckGo, degoog and AnySearch) and against DeepSeek, on one day in October 2026. In November we ran the searches and the claims again with pi-web-access 0.48.0, adding OpenAI through a Codex login and the classifier that judges a search. No provider was the best at every job, so the config picks one per job. The runs are small: 8 searches, 7 claims, one summary, 7 pages and 5 questions. Treat a gap of one point as noise.

## Exa and OpenAI search cleanest, and Exa in half a second

In November each provider ran the same 8 searches, and we read the first four links of each: 32 links per provider. The searches included an ambiguous one ("bun test mutation testing"), a niche one about pi's own API, one in Portuguese about the ANPD, and one about a flag of `tmux capture-pane`.

| Provider   | Links on topic | Median time |
| ---------- | -------------- | ----------- |
| Exa        | 31 of 32       | 0.43 s      |
| OpenAI     | 31 of 32       | 7.8 s       |
| Keenable   | 26 of 32       | 0.30 s      |
| Parallel   | 26 of 32       | 0.84 s      |
| DuckDuckGo | 22 of 32       | 9.9 s       |
| DeepSeek   | 17 of 32       | 0.74 s      |

DuckDuckGo still read "bun" as the blood test. Keenable answered the Bun search with Vitest tools and the ratatui one with a Ruby binding, and DeepSeek found nothing for `tmux`. OpenAI's search through Codex matched Exa, but at eighteen times the wait, so it comes second, where it only answers when Exa fails. xAI's search needs a SuperGrok or X Premium login, and Jina's search a key, so neither ran.

## A classifier catches a search that missed entirely

With `off-topic` in `fallbackOn`, a classifier reads each answer and moves on to the next provider when nothing in it is about the question. It does not catch one stray link among good ones, only a response that missed: with DuckDuckGo first and Exa after it, the judge sent "bun test mutation testing" on to Exa, and kept DuckDuckGo's answer about the ANPD. In 16 searches on Exa it flagged none, and it added 0.2 s to each: the median went from 0.37 s to 0.58 s. We measured Typesafe's Jev; pi-web-access calibrated it and Cloudflare's two at the same threshold.

## Only Keenable found the evidence against every false claim

`source_check` gathers passages for a claim. In October four of five claims were true, and the fifth said Bun's runtime is written in Go: every provider found evidence for the true ones, but only Keenable, DeepSeek and AnySearch brought back a passage saying Bun is written in Zig. In November we gave each provider two false claims, that Bun is written in Go and that the xz backdoor came in through a GitHub Actions workflow. Keenable refuted both; Exa, OpenAI, DeepSeek, Parallel and DuckDuckGo each refuted one. For a claim you doubt, ask for `provider: "keenable"`.

## Summaries are as good as the pages behind them

A summary is written by Claude Haiku 4.5 whatever the provider, so the provider only changes what Haiku reads. We asked each one about DeepSeek's search API and checked four facts: the price, the rate limits of 100 and 25 requests per second, that only successful requests are billed, and that calls through Claude Code are free until November 2026.

Parallel got all four, because it returned DeepSeek's own documentation in full. Exa, Keenable and DeepSeek gave a limit of 5 requests per second, an older number that blog posts still repeat. AnySearch's summary invented a price per token. For a summary you will act on, ask for `provider: "parallel-mcp"`.

## Reading a page fails on a few sites, and Jina covers them

Each reader fetched 7 pages, and we looked for two facts on each.

| Reader                 | Facts found | Missed                               |
| ---------------------- | ----------- | ------------------------------------ |
| Exa                    | 13 of 14    | one detail on ratatui's page         |
| pi-web-access, locally | 12 of 14    | the ANPD's page on gov.br            |
| Jina                   | 12 of 14    | the arXiv PDF, which refused it      |
| Parallel               | 10 of 14    | gov.br, and returns up to 157k chars |
| DeepSeek               | 10 of 14    | gov.br and the PDF, in up to 15 s    |

Exa read best, but pi-web-access only fetches through Exa with an Exa API key. So the config keeps the local reader first, which is free and private, and sends only the pages it fails on to Jina, which read gov.br without a key.

## A small model answers about a page as well as Opus

In answer mode, a model reads the fetched page and answers one question. Five questions had 10 facts in all.

| Model                        | Facts    | Time  |
| ---------------------------- | -------- | ----- |
| `deepseek/deepseek-flash`    | 10 of 10 | 2.1 s |
| `openai-codex/gpt-6-luna`    | 10 of 10 | 2.1 s |
| `anthropic/claude-haiku-4-5` | 10 of 10 | 2.6 s |
| `xai/grok-4.7`               | 10 of 10 | 3.9 s |
| Opus 5.5, the session's      | 10 of 10 | 3.9 s |
| `anthropic/claude-haiku-5-5` | 9 of 10  | 2.5 s |

Opus is what answers when nothing is set, and it was among the slowest and costs the most. DeepSeek Flash comes first because it costs fractions of a cent per answer and leaves your plans alone; GPT-6 Luna comes next for when there is no DeepSeek login.

## Checking the config against each new version

`test/contract.test.ts` writes the harness's config into a temporary folder and runs pi-web-access's own code against it, in a process of its own: the search routing must come back as written, judge included, the fetch routing must not be refused, the answer model it looks for must be DeepSeek Flash, and every judge the harness can write must be one pi-web-access calibrated. A second test breaks the fetch routing on purpose and expects the refusal, so a pass means the check really ran. The daily workflow runs these against each new pi-web-access before the pin moves.
