/**
 * What a review run shows: every change with its evidence, what was held for the user, and what was
 * skipped and why. Also the digest's item text and its summary after the user chooses.
 */

import type { ApplyDigestResult, DigestItem } from "./digestitems.ts";
import { evidenceSummary, SNOOZE_DAYS } from "./digestitems.ts";
import type { MemoryDisplay } from "./ops.ts";
import type { AppliedChange, ReviewResult, UndoResult } from "./review.ts";
import type { Store } from "./store.ts";

function shortDate(value: string | undefined): string {
	const date = value ? new Date(value) : undefined;
	if (!date || Number.isNaN(date.getTime())) return "unknown date";
	return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function oneLine(text: string, max = 140): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function changeLines(c: AppliedChange, store: Store, started: string | undefined): string[] {
	const where = c.path ? store.displayPath(c.path) : c.slug ? `${c.scope} ${c.slug}` : "";
	const from = `session ${c.session.slice(0, 8)}, ${shortDate(started)}`;
	switch (c.kind) {
		case "entry":
			return [`+ saved ${where}`, `    ${oneLine(c.body ?? "")}`, `    you said: "${oneLine(c.quote ?? "", 200)}" (${from})`];
		case "pending":
			return [`? held for you ${where}`, `    ${oneLine(c.body ?? "")}`, `    you said: "${oneLine(c.quote ?? "", 200)}" (${from})`, `    held: ${c.reason ?? "needs your confirmation"}`];
		case "renewal":
			return [`↻ renewed ${where}`, `    relied on in ${from}${c.reason ? `: ${oneLine(c.reason)}` : ""}`];
		default:
			return [`· skipped "${oneLine(c.body ?? "", 80)}"`, `    ${oneLine(c.reason ?? "", 200)}`];
	}
}

export function reviewDisplay(result: ReviewResult, store: Store, model: string, small: boolean): MemoryDisplay {
	if (result.refused) return { glyph: "◇", tone: "warning", headline: "memory review not run", notes: [result.refused], open: true };
	const started = new Map(result.sessions.map((s) => [s.session, s.started]));
	const notes: string[] = [];
	if (result.recovered) notes.push(`finished the interrupted run ${result.recovered.run}${result.recovered.session ? ` (session ${result.recovered.session.slice(0, 8)})` : ""}`);
	const reviewed = result.sessions.filter((s) => !s.error && !s.skipped);
	for (const c of result.changes) notes.push(...changeLines(c, store, started.get(c.session)));
	for (const s of result.sessions) {
		if (s.error) notes.push(`! session ${s.session.slice(0, 8)} (${shortDate(s.started)}) failed: ${oneLine(s.error, 200)}; the next run tries again`);
	}
	const short = result.sessions.filter((s) => s.skipped).length;
	if (short > 0) notes.push(`${short} ${short === 1 ? "session" : "sessions"} too short or unreadable, not reviewed`);
	if (result.mode === "dry-run") notes.push("proposals only: nothing was changed (the review applies changes only in the interactive TUI)");
	else if (result.mode === "propose-pending") notes.push(small ? `${model} has a context window under 64K tokens, so new entries wait as pending and renewals are not applied` : "review.autoApply is off: new entries wait as pending and renewals are not applied");
	if (result.stoppedBy === "budget") notes.push(`stopped at the review token budget; ${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"} for the next run`);
	else if (result.stoppedBy === "model") notes.push(`stopped: the review model could not be reached (${oneLine(result.modelError ?? "", 160)}). Nothing was changed for the ${result.remaining} remaining ${result.remaining === 1 ? "session" : "sessions"}; run /memory review again once the model is available`);
	else if (result.stoppedBy === "aborted") notes.push(`cancelled; ${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"}`);
	else if (result.remaining > 0) notes.push(`${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"}`);
	if (result.run) notes.push("/memory undo-review reverses this run");
	notes.push(`${model} · ${result.inputTokens.toLocaleString("en-US")} input tokens`);
	const saved = result.changes.filter((c) => c.kind === "entry").length;
	const held = result.changes.filter((c) => c.kind === "pending").length;
	const renewed = result.changes.filter((c) => c.kind === "renewal").length;
	const counts = [`${reviewed.length} ${reviewed.length === 1 ? "session" : "sessions"}`];
	if (saved) counts.push(`${saved} saved`);
	if (held) counts.push(`${held} held for you`);
	if (renewed) counts.push(`${renewed} renewed`);
	if (!saved && !held && !renewed) counts.push("no changes");
	const tone = held > 0 || result.stoppedBy === "model" || result.sessions.some((s) => s.error) ? "warning" : "accent";
	return { glyph: "◆", tone, headline: `memory review · ${counts.join(", ")}`, notes, open: true };
}

export function undoDisplay(result: UndoResult, store: Store): MemoryDisplay {
	if (!result.ok) return { glyph: "◇", tone: "warning", headline: "memory review not undone", notes: [result.reason ?? ""], open: true };
	return {
		glyph: "◆",
		tone: "accent",
		headline: `memory review ${result.run} undone · ${result.restored.length} ${result.restored.length === 1 ? "file" : "files"} restored`,
		notes: [...result.restored.map((p) => store.displayPath(p)), `${result.sessions} ${result.sessions === 1 ? "session" : "sessions"} back in the review queue`],
		open: true,
	};
}

const KIND_LABEL: Record<DigestItem["kind"], string> = {
	pending: "held for you",
	mismatch: "source message changed",
	renewal: "renew?",
	expiring: "ends soon",
};

/** What selecting an item does, for the dialog's hint. */
export const SELECT_MEANS: Record<DigestItem["kind"], string> = {
	pending: "activate it",
	mismatch: "keep it as is and stop asking",
	renewal: "renew it",
	expiring: "renew it",
};

/** One digest item: a headline and its evidence lines. Every item shows where it came from. */
export function digestItemLines(item: DigestItem): { headline: string; lines: string[] } {
	const e = item.entry;
	const headline = `${KIND_LABEL[item.kind]} · ${e.scope} ${e.slug}`;
	const lines = [oneLine(e.body, 200)];
	const { sessions, restatements } = evidenceSummary(e);
	const first = e.evidence.find((ev) => ev.via !== "manual");
	const said = first ? `you said: "${oneLine(first.quote, 160)}" (session ${first.session?.slice(0, 8) ?? "?"}, ${shortDate(first.at)})` : undefined;
	const origin = e.handWritten ? "written by hand, no evidence" : `evidence: ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}, ${restatements} ${restatements === 1 ? "restatement" : "restatements"}`;
	switch (item.kind) {
		case "pending":
			if (said) lines.push(said);
			lines.push(`held: ${e.pendingReason ?? "needs your confirmation"}`);
			break;
		case "mismatch": {
			const ev = item.mismatch?.evidence;
			lines.push(`quote: "${oneLine(ev?.quote ?? "", 160)}" (session ${ev?.session?.slice(0, 8) ?? "?"}, ${shortDate(ev?.at)})`);
			lines.push(item.mismatch?.now === undefined ? `message ${ev?.message} is no longer in that session file` : `message ${ev?.message} now reads: "${oneLine(item.mismatch.now, 160)}"`);
			break;
		}
		case "renewal":
			lines.push(`relied on in session ${item.held?.session.slice(0, 8) ?? "?"}, ${shortDate(item.held?.at)}${item.held?.why ? `: ${oneLine(item.held.why, 160)}` : ""}`);
			lines.push(`ends ${shortDate(e.expires)} · renewal ${e.renewals} so far`);
			break;
		case "expiring":
			lines.push(`${e.renewable ? "ends" : "fixed end"} ${shortDate(e.expires)}${e.renewable ? "" : " · renewing asks for a new end"}`);
			if (said) lines.push(said);
			break;
	}
	lines.push(origin);
	return { headline, lines };
}

/** The digest as plain notes, for print, json, and rpc mode, where nothing is selectable. */
export function digestListDisplay(items: DigestItem[]): MemoryDisplay {
	if (items.length === 0) return { glyph: "○", tone: "dim", headline: "memory digest · nothing needs you", open: true };
	const notes: string[] = [];
	for (const item of items) {
		const { headline, lines } = digestItemLines(item);
		notes.push(headline, ...lines.map((l) => `    ${l}`));
	}
	notes.push("the digest is interactive only: run /memory digest in the TUI to choose");
	return { glyph: "◇", tone: "warning", headline: `memory digest · ${items.length} ${items.length === 1 ? "item" : "items"}`, notes, open: true };
}

/** The summary after the user chose. */
export function digestResultDisplay(result: ApplyDigestResult): MemoryDisplay {
	if (!result.ok) return { glyph: "◇", tone: "warning", headline: "memory digest not applied", notes: [result.reason ?? ""], open: true };
	const verbs: Record<string, string> = { accepted: "activated", renewed: "renewed", kept: "kept", snoozed: `snoozed ${SNOOZE_DAYS} days`, dropped: "dropped", expires: "left to expire", skipped: "skipped" };
	const notes = result.outcomes.map((o) => `${verbs[o.result]} · ${o.item.entry.scope} ${o.item.entry.slug}${o.note ? ` (${o.note})` : ""}`);
	if (result.run) notes.push("/memory undo-review reverses these changes");
	const counts = new Map<string, number>();
	for (const o of result.outcomes) counts.set(verbs[o.result] as string, (counts.get(verbs[o.result] as string) ?? 0) + 1);
	const head = [...counts].map(([v, n]) => `${n} ${v}`).join(", ") || "no changes";
	return { glyph: "◆", tone: "accent", headline: `memory digest · ${head}`, notes, open: true };
}
