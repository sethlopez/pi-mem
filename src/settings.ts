/** The `sethlopez/pi-mem` key of pi's global settings file. A project's `.pi/settings.json` is never read. */

import { readFileSync } from "node:fs";
import { DEFAULT_SCOPE_BUDGET_BYTES } from "./block.ts";

/** The key in pi's global `settings.json` that holds this extension's settings. */
export const SETTINGS_KEY = "sethlopez/pi-mem";

export interface ReminderThresholds {
	sessions: number;
	flags: number;
	tokens: number;
}

export interface ReviewSettings {
	/** `provider/model-id`. Unset: the session's current model. */
	model?: string;
	/** Apply private-tier changes without asking. When false, the review only proposes. */
	autoMaintain: boolean;
	/** Save the entries the review finds as active. Off: they wait as pending in the digest, even with `autoMaintain` on. */
	autoAddEntries: boolean;
	/** Input tokens one review run may spend. */
	tokenBudget: number;
	/** User messages a session needs before it counts and is reviewed. */
	minMessages: number;
}

/** How the footer status names each count: short words, or one-column symbols. */
export type FooterStyle = "labels" | "icons";

export const FOOTER_STYLES: FooterStyle[] = ["labels", "icons"];

export interface Settings {
	scopeBudgetBytes: number;
	footer: FooterStyle;
	reminder: ReminderThresholds;
	review: ReviewSettings;
}

export const DEFAULT_SETTINGS: Settings = {
	scopeBudgetBytes: DEFAULT_SCOPE_BUDGET_BYTES,
	footer: "labels",
	reminder: { sessions: 5, flags: 10, tokens: 500_000 },
	review: { autoMaintain: true, autoAddEntries: false, tokenBudget: 200_000, minMessages: 3 },
};

/** A review model with a smaller context window only proposes, whatever `autoMaintain` says. */
export const MIN_REVIEW_CONTEXT = 64_000;

function positive(value: unknown, fallback: number, min = 1): number {
	const n = Number(value);
	return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

interface RawMemorySettings {
	scopeBudgetBytes?: unknown;
	footer?: unknown;
	reminder?: { sessions?: unknown; flags?: unknown; tokens?: unknown };
	review?: { model?: unknown; autoMaintain?: unknown; autoAddEntries?: unknown; tokenBudget?: unknown; minMessages?: unknown };
}

export function readSettings(path: string): Settings {
	let raw: RawMemorySettings = {};
	try {
		raw = ((JSON.parse(readFileSync(path, "utf8")) as Record<string, RawMemorySettings | undefined>)[SETTINGS_KEY]) ?? {};
	} catch {
		// No settings file or no memory key: defaults.
	}
	const d = DEFAULT_SETTINGS;
	const model = typeof raw.review?.model === "string" && raw.review.model.includes("/") ? raw.review.model : undefined;
	return {
		scopeBudgetBytes: positive(raw.scopeBudgetBytes, d.scopeBudgetBytes, 256),
		footer: FOOTER_STYLES.includes(raw.footer as FooterStyle) ? (raw.footer as FooterStyle) : d.footer,
		reminder: {
			sessions: positive(raw.reminder?.sessions, d.reminder.sessions),
			flags: positive(raw.reminder?.flags, d.reminder.flags),
			tokens: positive(raw.reminder?.tokens, d.reminder.tokens),
		},
		review: {
			...(model ? { model } : {}),
			autoMaintain: raw.review?.autoMaintain !== false,
			autoAddEntries: raw.review?.autoAddEntries === true,
			tokenBudget: positive(raw.review?.tokenBudget, d.review.tokenBudget, 1000),
			minMessages: positive(raw.review?.minMessages, d.review.minMessages),
		},
	};
}

/**
 * The model `review.model` names. An exact `provider/id` wins. Otherwise an ID without its date
 * suffix, such as `claude-haiku-4-5` for `claude-haiku-4-5-20251001`, picks the newest dated
 * version of that provider's model.
 */
export function findReviewModel<M extends { provider: string; id: string }>(models: readonly M[], spec: string): M | undefined {
	const slash = spec.indexOf("/");
	const provider = spec.slice(0, slash);
	const id = spec.slice(slash + 1);
	const mine = models.filter((m) => m.provider === provider);
	const exact = mine.find((m) => m.id === id);
	if (exact) return exact;
	const dated = mine.filter((m) => m.id.startsWith(`${id}-`) && /^\d{8}$/.test(m.id.slice(id.length + 1)));
	return dated.sort((a, b) => b.id.localeCompare(a.id))[0];
}

/** Which reminder thresholds the counters reach, as words for the notification. */
export function reachedThresholds(counters: { sessions: number; flags: number; tokens: number }, t: ReminderThresholds): string[] {
	const out: string[] = [];
	if (counters.sessions >= t.sessions) out.push(`${counters.sessions} unreviewed sessions`);
	if (counters.flags >= t.flags) out.push(`${counters.flags} flags`);
	if (counters.tokens >= t.tokens) out.push(`${Math.round(counters.tokens / 1000)}K session tokens`);
	return out;
}
