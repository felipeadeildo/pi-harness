import { canOpenAboveEditor, openAboveEditor } from "@adeildo/pi-kit";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { type Scope, SCOPE_LABEL, SCOPES } from "#core/always-yes.ts";
import type { DialogAnswer, FolderOffer } from "#core/answer.ts";
import { type CallDescriptor, type Rememberable, wholeCall } from "#core/tools.ts";
import { fallbackChoices } from "#ui/decision-options.ts";

export async function askViaSelector(
	ctx: ExtensionContext,
	toolName: string,
	target: CallDescriptor,
	offer?: FolderOffer,
	always: Rememberable[] = [wholeCall(target)],
): Promise<DialogAnswer> {
	const choices = fallbackChoices(offer);
	const labels = choices.map((option) => `${option.key}. ${option.label}`);
	const asked = `Allow ${toolName}?`;
	const choice =
		// A host that can draw a component keeps the editor visible under the question, and one that
		// cannot still has the plain selector. Both answer the same list.
		canOpenAboveEditor(ctx.ui)
			? await overEditor(ctx, asked, target.summary, labels)
			: await ctx.ui.select(`${asked}\n${target.summary}`, labels);
	const option = choice ? choices[labels.indexOf(choice)] : undefined;
	if (!option) return { decision: "deny" };

	const folder = offer?.folders[offer.suggested];
	const open =
		option.open && offer && folder !== undefined
			? { path: folder, access: offer.access, scope: "session" as const }
			: undefined;

	let remember: string[] | undefined;
	let scope: Scope | undefined;
	if (option.always) {
		// One pick here: the questions' dialog is the one that keeps several commands of a line.
		const levels = [...new Set(always.flatMap((one) => one.levels))];
		const level =
			levels.length === 1 ? levels[0] : await ctx.ui.select("Always yes for...", levels);
		if (!level) return { decision: "deny" };
		remember = [level];

		const scopeLabels = SCOPES.map((candidate) => SCOPE_LABEL[candidate]);
		const picked = await ctx.ui.select("Remember for...", scopeLabels);
		if (!picked) return { decision: "deny" };
		scope = SCOPES[scopeLabels.indexOf(picked)];
	}

	let note: string | undefined;
	if (option.note) {
		const prompt = option.decision === "allow" ? "Note to the agent:" : "Reason for the agent:";
		note = (await ctx.ui.input(prompt))?.trim() || undefined;
	}

	return { decision: option.decision, note, remember, scope, open };
}

/** The keys the dialog reads, in the ones the terminal sends for them. */
const ONE = "1".charCodeAt(0);
const NINE = "9".charCodeAt(0);

/** Above the editor, so the command in question stays visible. */
async function overEditor(
	ctx: ExtensionContext,
	title: string,
	summary: string,
	labels: readonly string[],
): Promise<string | undefined> {
	const opened = openAboveEditor<number>(
		ctx.ui,
		(tools) => ({
			// The rows are known before the first frame, so the answer that says "no" is never the line
			// that gets cut: the list is shortened instead, and "esc denies" is drawn last, always.
			render: () => {
				const shown = labels.slice(0, Math.max(1, tools.rows() - 4));
				const more = labels.length - shown.length;
				return [title, summary, ...shown, ...(more > 0 ? [`and ${more} more`] : []), "esc denies"];
			},
			handleInput: (data) => {
				const code = data.charCodeAt(0);
				// A key it does not read is dropped: the answer is one of the numbers, and nothing else.
				if (data.length !== 1 || code < ONE || code > NINE) return;
				const at = code - ONE;
				if (at < labels.length) tools.done(at);
			},
		}),
		{ title },
	);
	const result = await opened.result;
	return result === undefined ? undefined : labels[result.value];
}
