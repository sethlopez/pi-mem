/** Transcript display for memory tools and commands. Display text never reaches the model. */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { MemoryDisplay } from "./ops.ts";

export function renderDisplay(display: MemoryDisplay, theme: Theme, expanded: boolean): Text {
	const prominent = display.glyph === "◆" || display.glyph === "◇";
	const color = display.tone === "warning" ? "warning" : display.tone === "accent" ? "accent" : "dim";
	const lines: string[] = [];
	const head = `${display.glyph} ${display.headline}`;
	lines.push(prominent ? theme.fg(color, theme.bold(head)) : theme.fg(color, head));
	// Prominent results always show the injected text. Dim ones show detail only when expanded.
	if (prominent || expanded) {
		if (display.body) for (const line of display.body.split("\n")) lines.push(`  ${line}`);
		for (const note of display.notes ?? []) lines.push(theme.fg("dim", `  ${note}`));
	}
	return new Text(lines.join("\n"), 0, 0);
}
