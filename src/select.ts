/**
 * The digest's multi-select, styled like the memory notices. pi's `ctx.ui.select` picks one item,
 * so this is a custom component like `confirm.ts`. Space toggles, `a` toggles all, enter applies,
 * escape cancels and changes nothing.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface SelectItem {
	key: string;
	headline: string;
	lines: string[];
	/** What selecting it does, shown for the item under the cursor. */
	means: string;
}

/** Items shown at once. Each takes several lines. */
const WINDOW = 5;

/**
 * Asks the user to pick any of `items`. Resolves to the selected keys, or undefined when cancelled.
 * Only for the TUI: callers list the items as text elsewhere.
 */
export async function selectMany(ctx: ExtensionContext, title: string, notes: string[], items: SelectItem[], signal?: AbortSignal): Promise<Set<string> | undefined> {
	if (signal?.aborted) return undefined;
	return ctx.ui.custom<Set<string> | undefined>(
		(tui, theme, keybindings, done) => {
			const chosen = new Set<string>();
			let cursor = 0;
			let finished = false;
			const finish = (answer: Set<string> | undefined) => {
				if (finished) return;
				finished = true;
				signal?.removeEventListener("abort", onAbort);
				done(answer);
			};
			const onAbort = () => finish(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });

			const render = (width: number): string[] => {
				const w = Math.max(20, width);
				const fit = (s: string) => truncateToWidth(s, w);
				// Evidence must be readable whole, so long lines wrap under their indent.
				const wrap = (indent: number, text: string, color: "dim" | "muted") => wrapTextWithAnsi(text, Math.max(10, w - indent)).map((l) => `${" ".repeat(indent)}${theme.fg(color, l)}`);
				const out: string[] = [theme.fg("border", "─".repeat(w)), ""];
				out.push(fit(` ${theme.fg("warning", theme.bold(`◇ ${title}`))}`));
				for (const n of notes) out.push(...wrap(3, n, "dim"));
				out.push("");
				const start = Math.min(Math.max(0, cursor - Math.floor(WINDOW / 2)), Math.max(0, items.length - WINDOW));
				if (start > 0) out.push(fit(theme.fg("dim", `   ↑ ${start} more`)));
				items.slice(start, start + WINDOW).forEach((item, offset) => {
					const i = start + offset;
					const here = i === cursor;
					const box = chosen.has(item.key) ? "[x]" : "[ ]";
					const head = `${here ? "→" : " "} ${box} ${item.headline}`;
					if (offset > 0) out.push("");
					out.push(fit(` ${here ? theme.fg("accent", head) : theme.fg("text", head)}`));
					for (const line of item.lines) out.push(...wrap(7, line, "dim"));
					if (here) out.push(...wrap(7, `space: ${item.means}`, "muted"));
				});
				const below = items.length - (start + WINDOW);
				if (below > 0) out.push(fit(theme.fg("dim", `   ↓ ${below} more`)));
				out.push("");
				out.push(...wrap(1, `${chosen.size} of ${items.length} selected · ↑↓ move  space select  a all  enter apply  esc cancel`, "dim"));
				out.push("", theme.fg("border", "─".repeat(w)));
				return out;
			};

			return {
				render,
				invalidate() {},
				handleInput(data: string) {
					const item = items[cursor];
					if (keybindings.matches(data, "tui.select.up") || data === "k") cursor = Math.max(0, cursor - 1);
					else if (keybindings.matches(data, "tui.select.down") || data === "j") cursor = Math.min(items.length - 1, cursor + 1);
					else if (data === " " && item) {
						if (chosen.has(item.key)) chosen.delete(item.key);
						else chosen.add(item.key);
					} else if (data === "a" || data === "A") {
						if (chosen.size === items.length) chosen.clear();
						else for (const i of items) chosen.add(i.key);
					} else if (data === "\r" || data === "\n" || keybindings.matches(data, "tui.select.confirm")) return finish(new Set(chosen));
					else if (data === "\u001b" || keybindings.matches(data, "tui.select.cancel")) return finish(undefined);
					else return;
					tui.requestRender();
				},
			};
		},
		{ blocked: { kind: "permission", message: title } },
	);
}
