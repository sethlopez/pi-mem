/**
 * What a review run shows. In phase 5b this is a summary: every change with its evidence, what was
 * held for the user, and what was skipped and why. The selectable digest comes in phase 5c.
 */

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
