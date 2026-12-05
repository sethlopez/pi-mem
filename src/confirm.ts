/**
 * Yes/no dialog styled like the memory notices in the transcript: glyph and headline in the tone
 * color, the body in plain text, notes dim. Pi's own `confirm()` draws everything in accent bold.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { MemoryDisplay } from "./ops.ts";
import { renderDisplay } from "./render.ts";

const OPTIONS = ["Yes", "No"] as const;

/**
 * Asks with `display` as the dialog text. In the TUI the dialog matches the transcript notices.
 * Elsewhere (RPC) it falls back to `ctx.ui.confirm` with plain text. Escape and abort answer no.
 */
export async function confirmDisplay(ctx: ExtensionContext, display: MemoryDisplay, signal?: AbortSignal): Promise<boolean> {
	if (ctx.mode !== "tui") {
		const message = [display.body?.trim(), ...(display.notes ?? [])].filter(Boolean).join("\n\n");
		return ctx.ui.confirm(display.headline, message, { signal });
	}
	if (signal?.aborted) return false;
	return ctx.ui.custom<boolean>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			let finished = false;
			const finish = (answer: boolean) => {
				if (finished) return;
				finished = true;
				signal?.removeEventListener("abort", onAbort);
				done(answer);
			};
			const onAbort = () => finish(false);
			signal?.addEventListener("abort", onAbort, { once: true });

			// Border and hints use the injected theme, not pi's global one, which is unset outside the TUI.
			const border = { render: (width: number) => [theme.fg("border", "─".repeat(Math.max(1, width)))], invalidate() {} };
			const root = new Container();
			const list = new Container();
			const drawList = () => {
				list.clear();
				OPTIONS.forEach((option, i) => {
					const line = i === selected ? theme.fg("accent", `→ ${option}`) : `  ${theme.fg("text", option)}`;
					list.addChild(new Text(line, 1, 0));
				});
			};
			root.addChild(border);
			root.addChild(new Spacer(1));
			const notice = renderDisplay({ ...display, open: true }, theme, true);
			notice.setPaddingX(1);
			root.addChild(notice);
			root.addChild(new Spacer(1));
			root.addChild(list);
			root.addChild(new Spacer(1));
			root.addChild(new Text(theme.fg("dim", "↑↓ navigate  enter select  y/n answer  esc cancel"), 1, 0));
			root.addChild(new Spacer(1));
			root.addChild(border);
			drawList();

			return {
				render: (width: number) => root.render(width),
				invalidate: () => root.invalidate(),
				handleInput(data: string) {
					if (keybindings.matches(data, "tui.select.up") || data === "k") selected = 0;
					else if (keybindings.matches(data, "tui.select.down") || data === "j") selected = 1;
					else if (data === "y" || data === "Y") return finish(true);
					else if (data === "n" || data === "N") return finish(false);
					else if (keybindings.matches(data, "tui.select.confirm")) return finish(selected === 0);
					else if (keybindings.matches(data, "tui.select.cancel")) return finish(false);
					else return;
					drawList();
					tui.requestRender();
				},
			};
		},
		{ blocked: { kind: "permission", message: display.headline } },
	);
}
