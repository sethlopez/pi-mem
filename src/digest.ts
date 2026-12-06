/**
 * What a review run shows: every change with its evidence, what was held for the user, and what was
 * skipped and why. Also the digest's item text and its summary after the user chooses.
 */

import type { ApplyDigestResult, DigestItem } from "./digestitems.ts";
import type { Entry } from "./entry.ts";
import type { HeldChange, HeldSkill } from "./store.ts";
import { evidenceSummary, itemLabel, SNOOZE_DAYS } from "./digestitems.ts";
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

function changeTarget(c: HeldChange): string {
	switch (c.kind) {
		case "merge":
			return `${c.drop.join(", ")} → ${c.keep}`;
		case "contradiction":
			return `${c.older} vs ${c.newer}`;
		case "promote":
			return `${c.slug} → ${c.target}`;
		default:
			return c.slug;
	}
}

function appliedLines(c: AppliedChange, store: Store, started: string | undefined): string[] {
	const where = c.path ? store.displayPath(c.path) : c.slug ? `${c.scope} ${c.slug}` : "";
	const from = `session ${c.session.slice(0, 8)}, ${shortDate(started)}`;
	switch (c.kind) {
		case "entry":
			return [`+ saved ${where}`, `    ${oneLine(c.body ?? "")}`, `    you said: "${oneLine(c.quote ?? "", 200)}" (${from})`];
		case "pending":
			return [`? held for you ${where}`, `    ${oneLine(c.body ?? "")}`, `    you said: "${oneLine(c.quote ?? "", 200)}" (${from})`, `    held: ${c.reason ?? "needs your confirmation"}`];
		case "renewal":
			return [`↻ renewed ${where}`, `    relied on in ${from}${c.reason ? `: ${oneLine(c.reason)}` : ""}`];
		case "changed":
			return [`~ ${c.change ? CHANGE_LABEL[c.change.kind] : "changed"}: ${oneLine(c.reason ?? "")}`, ...(c.change?.why ? [`    ${oneLine(c.change.why, 200)} (${from})`] : [`    (${from})`])];
		case "held":
			return [`? in the digest: ${c.change ? `${CHANGE_LABEL[c.change.kind]} ${c.change ? changeTarget(c.change) : ""}` : c.slug}`, `    ${oneLine(c.reason ?? "")} (${from})`];
		case "proposed":
			return [`~ would ${c.change ? `${CHANGE_LABEL[c.change.kind]} ${changeTarget(c.change)}` : c.slug}${c.reason ? `, asking you: ${oneLine(c.reason)}` : ""}`, `    ${oneLine(c.change?.why ?? "", 200)} (${from})`];
		case "skill":
			return [`▸ skill ${c.scope} ${c.slug}: ${oneLine(c.body ?? "", 120)}`, `    ${oneLine(c.reason ?? "")} (${from})`];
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
	for (const c of result.changes) notes.push(...appliedLines(c, store, started.get(c.session)));
	for (const s of result.sessions) {
		if (s.error) notes.push(`! session ${s.session.slice(0, 8)} (${shortDate(s.started)}) failed: ${oneLine(s.error, 200)}; the next run tries again`);
	}
	const short = result.sessions.filter((s) => s.skipped).length;
	if (short > 0) notes.push(`${short} ${short === 1 ? "session" : "sessions"} too short or unreadable, not reviewed`);
	if (result.mode === "dry-run") notes.push("proposals only: nothing was changed (the review applies changes only in the interactive TUI)");
	else if (result.mode === "propose-pending") notes.push(small ? `${model} has a context window under 64K tokens, so new entries wait as pending and renewals are not applied` : "review.autoMaintain is off: new entries wait as pending and renewals and changes wait in the digest");
	if (result.stoppedBy === "budget") notes.push(`stopped at the review token budget; ${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"} for the next run`);
	else if (result.stoppedBy === "model") notes.push(`stopped: the review model could not be reached (${oneLine(result.modelError ?? "", 160)}). Nothing was changed for the ${result.remaining} remaining ${result.remaining === 1 ? "session" : "sessions"}; run /mem review again once the model is available`);
	else if (result.stoppedBy === "aborted") notes.push(`cancelled; ${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"}`);
	else if (result.remaining > 0) notes.push(`${result.remaining} ${result.remaining === 1 ? "session remains" : "sessions remain"}`);
	if (result.run) notes.push("/mem undo-review reverses this run");
	notes.push(`${model} · ${result.inputTokens.toLocaleString("en-US")} input tokens`);
	const saved = result.changes.filter((c) => c.kind === "entry").length;
	const held = result.changes.filter((c) => c.kind === "pending").length;
	const renewed = result.changes.filter((c) => c.kind === "renewal").length;
	const changed = result.changes.filter((c) => c.kind === "changed").length;
	const toDigest = result.changes.filter((c) => c.kind === "held").length;
	const counts = [`${reviewed.length} ${reviewed.length === 1 ? "session" : "sessions"}`];
	if (saved) counts.push(`${saved} saved`);
	if (held) counts.push(`${held} held for you`);
	if (renewed) counts.push(`${renewed} renewed`);
	if (changed) counts.push(`${changed} changed`);
	const skills = result.changes.filter((c) => c.kind === "skill").length;
	if (toDigest) counts.push(`${toDigest} in the digest`);
	if (skills) counts.push(`${skills} ${skills === 1 ? "skill" : "skills"} noted`);
	if (!saved && !held && !renewed && !changed && !toDigest && !skills) counts.push("no changes");
	const tone = held > 0 || result.stoppedBy === "model" || result.sessions.some((s) => s.error) ? "warning" : "accent";
	return { glyph: "◆", tone, headline: `memory review · ${counts.join(", ")}`, notes, open: true };
}

export function undoDisplay(result: UndoResult, store: Store): MemoryDisplay {
	if (!result.ok) return { glyph: "◇", tone: "warning", headline: "memory review not undone", notes: [result.reason ?? ""], open: true };
	return {
		glyph: "◆",
		tone: "accent",
		headline: `memory review ${result.run} undone · ${result.restored.length} ${result.restored.length === 1 ? "file" : "files"} restored`,
		notes: [...result.restored.map((p) => store.displayPath(p)), ...result.kept.map((p) => `left as is: ${p} changed after the review wrote it; remove the promoted text by hand`),
			...result.revised.map((p) => `left as is: ${store.displayPath(p)} was revised after the review`), `${result.sessions} ${result.sessions === 1 ? "session" : "sessions"} back in the review queue`],
		open: true,
	};
}

const KIND_LABEL: Record<DigestItem["kind"], string> = {
	pending: "held for you",
	mismatch: "source message changed",
	renewal: "renew?",
	expiring: "ends soon",
	change: "review change",
	skill: "new private skill",
};

const CHANGE_LABEL: Record<HeldChange["kind"], string> = {
	merge: "merge",
	contradiction: "contradiction",
	drift: "rewrite to match what you said",
	trim: "archive to fit the prompt budget",
	condition: "condition met, archive?",
	promote: "promote into the repository",
	global: "move to global memory",
	why: "add a reason",
};

/** What selecting an item does, for the dialog's hint. */
const SELECT_MEANS: Record<DigestItem["kind"], string> = {
	pending: "activate it",
	mismatch: "keep it as is and stop asking",
	renewal: "renew it",
	expiring: "renew it",
	change: "apply it",
	skill: "write it",
};

const CHANGE_MEANS: Record<HeldChange["kind"], string> = {
	merge: "merge them",
	contradiction: "archive the older entry",
	drift: "rewrite it",
	trim: "archive it",
	condition: "archive it",
	promote: "write it to the file and archive the entry",
	global: "move it to global",
	why: "add the reason",
};

/** What selecting an item does. */
export function selectMeans(item: DigestItem): string {
	return item.change ? CHANGE_MEANS[item.change.change.kind] : SELECT_MEANS[item.kind];
}

/** One entry's evidence in a line: its first quote with session and date, and how much backs it. */
function entryEvidence(e: Entry): string {
	const { sessions, restatements } = evidenceSummary(e);
	if (e.handWritten && e.evidence.length === 0) return "written by hand, no evidence";
	const first = e.evidence.find((ev) => ev.via !== "manual");
	const said = first ? `you said "${oneLine(first.quote, 120)}" (session ${first.session?.slice(0, 8) ?? "?"}, ${shortDate(first.at)}) · ` : "";
	const edited = e.handWritten ? ", written by hand" : e.handEdited ? ", edited by hand" : "";
	return `${said}${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}, ${restatements} ${restatements === 1 ? "restatement" : "restatements"}${edited}`;
}

function changeLines(item: DigestItem): { headline: string; lines: string[] } {
	const { change, entries } = item.change as NonNullable<DigestItem["change"]>;
	const by = new Map(entries.map((e) => [e.slug, e]));
	const lines: string[] = [];
	const show = (role: string, slug: string) => {
		const e = by.get(slug);
		if (!e) return;
		lines.push(`${role} ${slug}: ${oneLine(e.body, 160)}`, ...(e.why ? [`  why: ${e.why}`] : []), `  ${entryEvidence(e)}`);
	};
	let target = "";
	switch (change.kind) {
		case "merge":
			target = `${change.drop.join(", ")} → ${change.keep}`;
			show("keep", change.keep);
			for (const d of change.drop) show("fold in", d);
			if (change.text) lines.push(`new text: ${oneLine(change.text, 200)}`);
			if (change.reason) lines.push(`new why: ${oneLine(change.reason, 200)}`);
			break;
		case "contradiction":
			target = `${change.older} vs ${change.newer}`;
			show("archive (said earlier)", change.older);
			show("keep (said later)", change.newer);
			break;
		case "drift":
			target = change.slug;
			show("now", change.slug);
			lines.push(`new text: ${oneLine(change.text, 200)}`);
			break;
		case "trim":
			target = change.slug;
			show("archive", change.slug);
			break;
		case "condition":
			target = change.slug;
			show("archive", change.slug);
			lines.push(`until: ${by.get(change.slug)?.condition ?? "?"}`);
			lines.push(`you said "${oneLine(change.evidence.quote, 160)}" (session ${change.session.slice(0, 8)}, ${shortDate(change.evidence.at ?? change.at)})`);
			break;
		case "promote":
			target = `${change.slug} → ${change.target}`;
			show("entry", change.slug);
			lines.push(`adds to ${change.target}${change.heading ? ` under "${change.heading}"` : " at the end"}: ${oneLine(change.text ?? by.get(change.slug)?.body ?? "", 200)}`);
			lines.push("written as an uncommitted change for git diff; refused while the file has unstaged changes");
			break;
		case "global":
			target = change.slug;
			show("entry", change.slug);
			if (change.found?.length) lines.push(`the same entry is in ${change.found.length === 1 ? "project" : "projects"} ${change.found.join(", ")}`);
			break;
		case "why":
			target = change.slug;
			show("entry", change.slug);
			lines.push(`why: ${oneLine(change.text, 200)}`);
			break;
	}
	lines.push(change.session ? `from the review of session ${change.session.slice(0, 8)}, ${shortDate(change.at)}${change.why ? `: ${oneLine(change.why, 160)}` : ""}` : "found by comparing projects, no model call");
	if (change.because) lines.push(`asks you: ${change.because}`);
	return { headline: `${CHANGE_LABEL[change.kind]} · ${item.entry?.scope} ${target}`, lines };
}

/** A skill item shows its whole text, so the user reads every step before it is written. */
function skillLines(skill: HeldSkill): { headline: string; lines: string[] } {
	const lines = [`description: ${oneLine(skill.description, 400)}`, "steps:", ...skill.body.trim().split("\n").map((l) => `  ${l}`)];
	const sessions = [...new Map(skill.sessions.map((s) => [s.session, s])).values()];
	lines.push(`seen in ${sessions.length} sessions:`);
	for (const s of sessions) lines.push(`  session ${s.session.slice(0, 8)}, ${shortDate(s.at)}${s.why ? `: ${oneLine(s.why, 160)}` : ""}`);
	lines.push(`written to ${skill.scope === "global" ? "global" : "this project's"} private skills, never the repository; loads from the next conversation`);
	return { headline: `${KIND_LABEL.skill} · ${skill.scope} ${skill.name}`, lines };
}

/** One digest item: a headline and its evidence lines. Every item shows where it came from. */
export function digestItemLines(item: DigestItem): { headline: string; lines: string[] } {
	if (item.change) return changeLines(item);
	if (item.skill) return skillLines(item.skill);
	const e = item.entry as Entry;
	const headline = `${KIND_LABEL[item.kind]} · ${e.scope} ${e.slug}`;
	const lines = [oneLine(e.body, 200)];
	if (e.why) lines.push(`why: ${e.why}`);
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
	notes.push("the digest is interactive only: run /mem digest in the TUI to choose");
	return { glyph: "◇", tone: "warning", headline: `memory digest · ${items.length} ${items.length === 1 ? "item" : "items"}`, notes, open: true };
}

/** The summary after the user chose. */
export function digestResultDisplay(result: ApplyDigestResult): MemoryDisplay {
	if (!result.ok) return { glyph: "◇", tone: "warning", headline: "memory digest not applied", notes: [result.reason ?? ""], open: true };
	const verbs: Record<string, string> = { applied: "applied", accepted: "activated", renewed: "renewed", kept: "kept", snoozed: `snoozed ${SNOOZE_DAYS} days`, dropped: "dropped", expires: "left to expire", skipped: "skipped", waits: "still waiting", written: "written" };
	const notes = result.outcomes.map((o) => `${verbs[o.result]} · ${itemLabel(o.item)}${o.note ? ` (${o.note})` : ""}`);
	if (result.run) notes.push("/mem undo-review reverses these changes");
	const counts = new Map<string, number>();
	for (const o of result.outcomes) counts.set(verbs[o.result] as string, (counts.get(verbs[o.result] as string) ?? 0) + 1);
	const head = [...counts].map(([v, n]) => `${n} ${v}`).join(", ") || "no changes";
	return { glyph: "◆", tone: "accent", headline: `memory digest · ${head}`, notes, open: true };
}
