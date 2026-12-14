import { describe, expect, test } from "bun:test";

import { constant, gates, registry } from "../eval/claude-code/contract.ts";

describe("reading a header the registry spelled as a constant", () => {
	test("the name stands alone, so an HTML attribute ending in it does not count", () => {
		const source = `<link href="thumb.png">var c="x",ef="oauth-2025-04-20";REGISTRY`;
		expect(constant(source, "ef", source.indexOf("REGISTRY"))).toBe("oauth-2025-04-20");
	});

	test("a name the minifier reused takes the assignment nearest before the registry", () => {
		const source = `a="early-2024-01-01";b;a="oauth-2025-04-20";REGISTRY;a="late-2026-01-01"`;
		expect(constant(source, "a", source.indexOf("REGISTRY"))).toBe("oauth-2025-04-20");
	});

	test("one assigned only after the registry still resolves", () => {
		const source = `REGISTRY;a="oauth-2025-04-20"`;
		expect(constant(source, "a", 0)).toBe("oauth-2025-04-20");
	});
});

describe("the registry of a build", () => {
	const code = {
		name: "claude_code",
		header: "claude-code-20250219",
		turn: true,
		description: "Marks the request.",
	};
	const evict = {
		name: "prompt_caching_evict",
		header: "prompt-caching-evict-2026-05-12",
		turn: false,
		description: "Travels with `evict_on_complete`.",
	};
	const effort = {
		name: "effort",
		header: "effort-2025-11-24",
		turn: false,
		description: "Travels with `output_config.effort`.",
	};

	test("in source, is read from the calls that declare it, and the build before is ignored", () => {
		const declared = Array.from({ length: 20 }, (_, i) => `f${i}=A("x${i}","x-2026-01-${i}")`);
		const source = `${" ".repeat(200)}var a=A("claude_code","claude-code-20250219"),${declared.join(",")};`;
		const found = registry(source, ["claude-code-20250219"], [evict]);
		expect(found).toHaveLength(21);
		expect(found[0]).toMatchObject({ name: "claude_code", turn: true });
		expect(found.some((feature) => feature.header === evict.header)).toBe(false);
	});

	test("in bytecode, is the build before's, less what the build no longer carries", () => {
		const strings = "truetengu_falconclaude-code-20250219/dev/memeffort-2025-11-24per-turn";
		const found = registry(
			strings,
			["claude-code-20250219", "effort-2025-11-24"],
			[code, evict, effort],
		);
		expect(found).toEqual([code, { ...effort, turn: true }]);
	});

	test("in bytecode, a beta the turn sends that the registry did not list is added", () => {
		const strings = "claude-code-20250219context-1m-2025-08-07x-cc-internal-latch";
		const found = registry(
			strings,
			["claude-code-20250219", "context-1m-2025-08-07", "x-cc-internal-latch"],
			[code],
		);
		expect(found.map(({ name, header, turn }) => ({ name, header, turn }))).toEqual([
			{ name: "claude_code", header: "claude-code-20250219", turn: true },
			{ name: "context_1m", header: "context-1m-2025-08-07", turn: true },
		]);
		expect(found[1]?.description).toContain("million token context window");
	});

	test("in bytecode, with no build before to carry, is refused", () => {
		expect(() => registry("claude-code-20250219", ["claude-code-20250219"], [])).toThrow(
			"no feature registry",
		);
	});
});

describe("reading the gate of a feature", () => {
	const scope = {
		name: "prompt_caching_scope",
		header: "prompt-caching-scope-2026-01-05",
		variable: "J",
	};
	const effort = { name: "effort", header: "effort-2025-11-24", variable: "E" };

	test("a predicate that only calls a function is read from the function's body", () => {
		// The second `D8` is another module's.
		const source = [
			`function D8(){if(!Qy())return!1;let e=Re();return e==="firstParty"||e==="anthropicAws"}`,
			`var W0=[{beta:J,when:()=>D8()},{beta:E,when:(e)=>e.vertex}];`,
			`function D8(e){return e?"1":"0"}`,
		].join("");
		const found = gates(source, [scope, effort]);
		expect(found.get(scope.header)).toBe("Anthropic's own API only.");
		expect(found.get(effort.header)).toBe("Vertex and Foundry only.");
	});

	test("a function with no known name in it leaves the gate out", () => {
		const source = `function D8(){return Qy()}var W0=[{beta:J,when:()=>D8()}];`;
		expect(gates(source, [scope]).has(scope.header)).toBe(false);
	});
});
