import { describe, expect, test } from "bun:test";

import type { UsageRecord } from "@earendil-works/pi-coding-agent";

import { fitFor } from "../src/bid.ts";
import type { Peer } from "../src/folder.ts";

/** A model that bids 0.7 and keeps what it was asked. */
function bidding() {
	const asked: string[] = [];
	const registry = {
		streamSimple: (_model: unknown, context: { messages: { content: unknown }[] }) => {
			asked.push(String(context.messages[0]?.content));
			return {
				result: async () => ({
					content: [
						{ type: "toolCall", name: "bid", arguments: { fit: 0.7, reason: "same work" } },
					],
				}),
			};
		},
	};
	return { asked, registry: registry as never };
}

const me: Peer = {
	session: "a",
	startedAt: 0,
	stateAt: 0,
	state: "idle",
	edited: new Map([["src/fleet.ts", 1]]),
	ran: [],
	commits: [{ sha: "abc1234", subject: "Count the IPs", at: 1 }],
};

const usage = (total: number) =>
	({ input: 10, output: 2, cost: { total } }) as UsageRecord["usage"];

describe("the bid", () => {
	test("each model asked hands what it cost to the session, the one that did not bid included", async () => {
		const replies = [
			{ provider: "anthropic", model: "haiku", usage: usage(0.001), content: [] },
			{
				provider: "openai",
				model: "mini",
				usage: usage(0.002),
				content: [{ type: "toolCall", name: "bid", arguments: { fit: 0.4, reason: "" } }],
			},
		];
		const registry = { streamSimple: () => ({ result: async () => replies.shift() }) };
		const records: UsageRecord[] = [];
		const fit = await fitFor(
			registry as never,
			[{} as never, {} as never],
			"add /v1/fleet",
			me,
			AbortSignal.timeout(1000),
			(record) => records.push(record),
		);

		expect(fit.fit).toBe(0.4);
		expect(records).toEqual([
			{ kind: "bid", provider: "anthropic", model: "haiku", usage: usage(0.001) },
			{ kind: "bid", provider: "openai", model: "mini", usage: usage(0.002) },
		]);
	});

	test("the model reads what the session edited and committed", async () => {
		const { asked, registry } = bidding();
		const fit = await fitFor(
			registry,
			[{} as never],
			"add /v1/fleet",
			me,
			AbortSignal.timeout(1000),
			() => {},
		);
		expect(fit).toEqual({ fit: 0.7, reason: "same work" });
		expect(asked[0]).toBe(
			["Request: add /v1/fleet", "", "Edited: src/fleet.ts", "Committed: Count the IPs"].join("\n"),
		);
	});

	test("a session that touched nothing says so", async () => {
		const { asked, registry } = bidding();
		const bare = { ...me, commits: [] };
		await fitFor(
			registry,
			[{} as never],
			"add /v1/fleet",
			{ ...bare, edited: new Map() },
			AbortSignal.timeout(1000),
			() => {},
		);
		expect(asked[0]).toBe(
			"Request: add /v1/fleet\n\nThe session has not edited or committed anything yet.",
		);
	});
});
