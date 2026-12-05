/**
 * The footer status text. Counts use short labels or one-column symbols. The symbols come from
 * the mathematical, arrow, and geometric-shape blocks, not emoji, so each one is a single column
 * wide in a monospace font and takes the theme's color.
 *
 * States (a read-only format, `/mem off`, a project to relink) are always words, in parentheses
 * after the name; counts follow the colon: `pi-mem(ro, off, relink?): ≡ 3  ⚑ 1`.
 */

import type { FooterStyle } from "./settings.ts";

export interface FooterCounts {
	sessions: number;
	flags: number;
	pending: number;
	overflow: number;
	unreadable: number;
	readOnly: boolean;
	relink: boolean;
	off: boolean;
}

interface Part {
	label: string;
	icon: string;
}

type CountKey = "sessions" | "flags" | "pending" | "overflow" | "unreadable";
type StateKey = "readOnly" | "off" | "relink";

const COUNTS: Array<[CountKey, Part]> = [
	["sessions", { label: "sess", icon: "≡" }],
	["flags", { label: "flag", icon: "⚑" }],
	["pending", { label: "pend", icon: "⧗" }],
	["overflow", { label: "over", icon: "⇡" }],
	["unreadable", { label: "bad", icon: "✗" }],
];

const STATES: Array<[StateKey, string]> = [
	["readOnly", "ro"],
	["off", "off"],
	["relink", "relink?"],
];

/** The whole status text, or undefined when nothing applies, which hides the entry. */
export function footerText(style: FooterStyle, counts: FooterCounts): string | undefined {
	const icons = style === "icons";
	const states = STATES.filter(([key]) => counts[key]).map(([, label]) => label);
	const parts: string[] = [];
	for (const [key, part] of COUNTS) {
		const n = counts[key];
		if (n > 0) parts.push(icons ? `${part.icon} ${n}` : `${n} ${part.label}`);
	}
	if (states.length === 0 && parts.length === 0) return undefined;
	let name = "pi-mem";
	if (states.length > 0) name += `(${states.join(", ")})`;
	if (parts.length === 0) return name;
	return `${name}: ${parts.join(icons ? "  " : " · ")}`;
}
