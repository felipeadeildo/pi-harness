// The pi settings the harness changes, for `/harness setup`. `bun run pi:defaults` fails when pi
// moves a default one of them was chosen against.
import type { SettingsManager } from "@earendil-works/pi-coding-agent";

type Value = string | number | boolean;

export interface PiSetting {
	key: string;
	value: Value;
	/** Pi's default when the value was chosen. */
	piDefault: Value;
	why: string;
	read(settings: SettingsManager): Value;
}

export const PI_SETTINGS: readonly PiSetting[] = [
	{
		key: "outputPad",
		value: 0,
		piDefault: 1,
		why: "the look frames the editor and draws the strip, so pi's extra row is empty space",
		read: (settings) => settings.getOutputPad(),
	},
	{
		key: "warnings.anthropicExtraUsage",
		value: false,
		piDefault: true,
		why: "the providers piece bills Anthropic to the Claude plan, so the extra usage warning is wrong",
		read: (settings) => settings.getWarnings().anthropicExtraUsage ?? true,
	},
	{
		key: "steeringMode",
		value: "all",
		piDefault: "one-at-a-time",
		why: "every message typed while the agent works reaches it at the next step",
		read: (settings) => settings.getSteeringMode(),
	},
	{
		key: "followUpMode",
		value: "all",
		piDefault: "one-at-a-time",
		why: "every follow-up queued while the agent works is sent together when it stops",
		read: (settings) => settings.getFollowUpMode(),
	},
	{
		key: "notices.cacheMisses",
		value: true,
		piDefault: false,
		why: "a cache miss is money, and the look shows how much of the prompt was cached but not what the miss cost",
		read: (settings) => settings.getNotices().cacheMisses,
	},
	{
		key: "notices.cacheWarming",
		value: true,
		piDefault: false,
		why: "the providers piece decides each refresh by its price, and the notice says what the refreshes cost",
		read: (settings) => settings.getNotices().cacheWarming,
	},
	{
		key: "notices.compactionCosts",
		value: true,
		piDefault: false,
		why: "a compaction or a branch summary is billed like any request, and the notice says what it cost",
		read: (settings) => settings.getNotices().compactionCosts,
	},
	{
		key: "notices.reasoningDrops",
		value: true,
		piDefault: false,
		why: "a provider dropping earlier reasoning changes what the model remembers, and nothing in the look says so",
		read: (settings) => settings.getNotices().reasoningDrops,
	},
	{
		key: "quietStartup",
		value: "header",
		piDefault: false,
		why: "the start screen says what changed since the last session, and pi's list of every skill, prompt and extension loaded buries it",
		read: (settings) => settings.getQuietStartup(),
	},
	{
		key: "markdown.mermaid",
		value: "off",
		piDefault: "streaming",
		why: "the diagrams piece draws Mermaid blocks as pictures, and pi's own Unicode art runs first and would take them",
		read: (settings) => settings.getMermaidRenderingMode(),
	},
];
