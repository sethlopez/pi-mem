/**
 * The digest: one list of what needs the user. Pending entries, evidence whose source message
 * changed, renewals the review held, and entries ending within 7 days. The user selects items to
 * accept or renew. Unselected items are snoozed for 60 days, except expiring entries, which simply
 * expire, and held renewals, which are dropped: they date from one session and go stale.
 *
 * Applying a selection goes through a review journal, so `/memory undo-review` reverses it.
 */

import { join } from "node:path";
import { type Entry, type Evidence, sha256, trimEvidence, updateEntryText } from "./entry.ts";
import { atomicCreate, atomicWrite, readText, tryLock } from "./fsutil.ts";
import { applyChange, changeSlugs, staleReason } from "./changes.ts";
import { crossProjectMatches } from "./promote.ts";
import { checkSkill, existingSkills, MIN_SKILL_SESSIONS, skillPath, skillSessionCount, skillText } from "./skills.ts";
import { Journal, newRunName } from "./review.ts";
import { messageTexts } from "./sessionfile.ts";
import { type DigestState, type HeldChange, heldChangeKey, type HeldRenewal, type HeldSkill, type Store } from "./store.ts";
import { DAY_MS, iso, parseIso, parseUntil, renew, RENEWAL_WINDOWS_DAYS } from "./time.ts";

export const SNOOZE_DAYS = 60;
export const EXPIRING_DAYS = 7;
const DIGEST_LOCK_STALE_MS = 6 * 3_600_000;

export type DigestKind = "pending" | "mismatch" | "renewal" | "expiring" | "change" | "skill";

export interface DigestItem {
	/** Stable across runs: names the item in snoozes. */
	key: string;
	kind: DigestKind;
	/** The entry the item is about. A skill item has none. */
	entry?: Entry;
	/** For a mismatch: the evidence item whose message changed, and the message's text now. */
	mismatch?: { evidence: Evidence; now?: string };
	/** For a held renewal. */
	held?: HeldRenewal;
	/** For a held review change: the change, and every entry it touches (`entry` is the first). */
	change?: { change: HeldChange; entries: Entry[] };
	/** For a skill backed by enough sessions. */
	skill?: HeldSkill;
}

/** Scope and name of what an item is about, for summaries. */
export function itemLabel(item: DigestItem): string {
	if (item.skill) return `${item.skill.scope} skill ${item.skill.name}`;
	return `${item.entry?.scope} ${item.entry?.slug}`;
}

/** Where an entry's evidence comes from: sessions and restatements, for the digest's evidence lines. */
export function evidenceSummary(entry: Entry): { sessions: string[]; restatements: number } {
	const sessions = [...new Set(entry.evidence.flatMap((e) => (e.session ? [e.session] : [])))];
	return { sessions, restatements: entry.evidence.filter((e) => e.via === "restate").length };
}

function mismatchKey(entry: Entry, ev: Evidence, hashNow: string): string {
	return `mismatch:${entry.slug}:${ev.message}:${hashNow}`;
}

/**
 * Evidence items whose session file still exists but whose message changed or disappeared. A
 * missing session file is not a mismatch: the quote is already copied.
 */
async function mismatches(store: Store, entries: Entry[]): Promise<DigestItem[]> {
	const wanted = new Map<string, Set<string>>();
	for (const e of entries) {
		for (const ev of e.evidence) {
			if (ev.via === "manual" || !ev.session || !ev.message || !ev.messageHash) continue;
			const ids = wanted.get(ev.session) ?? new Set<string>();
			ids.add(ev.message);
			wanted.set(ev.session, ids);
		}
	}
	if (wanted.size === 0) return [];
	const files = await store.allSessionFiles();
	const texts = new Map<string, Map<string, string>>();
	for (const [session, ids] of wanted) {
		const file = files.get(session);
		if (!file) continue;
		const found = await messageTexts(file, ids);
		if (found) texts.set(session, found);
	}
	const out: DigestItem[] = [];
	for (const entry of entries) {
		for (const ev of entry.evidence) {
			if (ev.via === "manual" || !ev.session || !ev.message || !ev.messageHash) continue;
			const inFile = texts.get(ev.session);
			if (!inFile) continue;
			const now = inFile.get(ev.message);
			const hashNow = now === undefined ? "gone" : sha256(now);
			if (hashNow === ev.messageHash) continue;
			out.push({ key: mismatchKey(entry, ev, hashNow), kind: "mismatch", entry, mismatch: { evidence: ev, ...(now !== undefined ? { now } : {}) } });
		}
	}
	return out;
}

/** Every item that needs the user now, without snoozed or kept ones. Reads session files for the hash check. */
export async function collectDigest(store: Store, now: Date): Promise<DigestItem[]> {
	const { entries } = await store.loadAll();
	const state = await store.readDigest();
	const snoozed = (key: string) => (parseIso(state.snoozed[key])?.getTime() ?? 0) > now.getTime();
	const items: DigestItem[] = [];
	for (const entry of entries) {
		if (entry.status === "pending") items.push({ key: `pending:${entry.scope}:${entry.slug}`, kind: "pending", entry });
	}
	for (const item of await mismatches(store, entries)) {
		if (!state.kept.includes(item.key)) items.push(item);
	}
	const bySlug = new Map(entries.map((e) => [e.slug, e]));
	for (const held of state.held) {
		const entry = bySlug.get(held.slug);
		if (entry?.status === "active" && entry.renewable && entry.expires !== undefined) items.push({ key: `renewal:${held.slug}:${held.session}`, kind: "renewal", entry, held });
	}
	for (const change of state.changes) {
		const key = heldChangeKey(change);
		// Stale ones are dropped when the digest is applied.
		if (staleReason(change, bySlug)) continue;
		const touched = changeSlugs(change).map((s) => bySlug.get(s) as Entry);
		items.push({ key: `change:${key}`, kind: "change", entry: touched[0] as Entry, change: { change, entries: touched } });
	}
	// Project entries another project holds too: offered for global scope, found without a model call.
	const offered = new Set(state.changes.map(heldChangeKey));
	for (const [slug, found] of await crossProjectMatches(store, entries)) {
		const change: HeldChange = { kind: "global", slug, found, session: "", at: iso(now), because: "moving an entry to global memory always asks you" };
		const key = heldChangeKey(change);
		const entry = bySlug.get(slug);
		if (offered.has(key) || !entry) continue;
		items.push({ key: `change:${key}`, kind: "change", entry, change: { change, entries: [entry] } });
	}
	const written = new Set((await existingSkills(store)).map((s) => s.name));
	for (const skill of state.skills) {
		if (skillSessionCount(skill) < MIN_SKILL_SESSIONS || written.has(skill.name)) continue;
		items.push({ key: `skill:${skill.name}`, kind: "skill", skill });
	}
	const soon = now.getTime() + EXPIRING_DAYS * DAY_MS;
	for (const entry of entries) {
		const end = parseIso(entry.expires)?.getTime();
		if (entry.status !== "active" || end === undefined || end > soon) continue;
		// A new entry's first window is 7 days, so it ends "soon" from the start. List it once half
		// its window has passed, when a citation could renew it too.
		const since = parseIso(entry.lastRenewed ?? entry.created)?.getTime();
		if (since !== undefined && now.getTime() - since < (end - since) / 2) continue;
		items.push({ key: `expiring:${entry.scope}:${entry.slug}`, kind: "expiring", entry });
	}
	return items.filter((i) => i.kind === "expiring" || i.kind === "renewal" || !snoozed(i.key));
}

export interface DigestOutcome {
	item: DigestItem;
	/** What happened, for the summary. */
	result: "accepted" | "renewed" | "kept" | "snoozed" | "dropped" | "expires" | "skipped" | "applied" | "waits" | "written";
	note?: string;
}

export interface ApplyDigestOptions {
	now: Date;
	/** The worktree promotions into repository files are written to. */
	worktree?: string;
	/** A new end for a fixed entry the user chose to renew. Undefined skips it. */
	askUntil?: (entry: Entry) => Promise<string | undefined>;
}

export interface ApplyDigestResult {
	ok: boolean;
	reason?: string;
	run?: string;
	outcomes: DigestOutcome[];
}

/**
 * Applies the user's choice. Selected items are accepted; the rest are snoozed, dropped, or left to
 * expire. Every changed file is backed up in a journal first, so undo-review covers it.
 */
export async function applyDigest(store: Store, items: DigestItem[], selected: ReadonlySet<string>, opts: ApplyDigestOptions): Promise<ApplyDigestResult> {
	if (!store.projectId) return { ok: false, reason: "there is no project here", outcomes: [] };
	if (store.readOnlyFormat) return { ok: false, reason: "memory is read-only", outcomes: [] };
	const lock = await tryLock(store.reviewLockPath(), 0, DIGEST_LOCK_STALE_MS);
	if (!lock) return { ok: false, reason: "a review of this project is running", outcomes: [] };
	const { now } = opts;
	try {
		const run = await newRunName(store, now);
		let journal: Journal | undefined;
		const open = async () => {
			if (!journal) {
				journal = new Journal(join(store.reviewRunsDir(), run));
				await journal.write({ type: "start", run, at: iso(now), mode: "digest" });
			}
			return journal;
		};
		/** Rewrites one entry file under its scope lock, after a backup. False when the file is gone. */
		const update = async (entry: Entry, changes: (current: Entry) => Record<string, unknown>): Promise<boolean> => {
			const scope = await store.writeLock(entry.scope);
			try {
				const text = await readText(entry.path);
				if (text === undefined) return false;
				const current = (await store.load(entry.scope)).entries.find((e) => e.path === entry.path) ?? entry;
				await (await open()).backup("digest", entry.path);
				await atomicWrite(entry.path, updateEntryText(text, changes(current)));
				return true;
			} finally {
				await scope.release();
			}
		};
		const manual = (quote: string): Evidence => ({ via: "manual", at: iso(now), quote });
		const outcomes: DigestOutcome[] = [];
		const state = await store.readDigest();
		const renewedSlugs = new Set<string>();
		let stateChanged = false;

		// Expiring entries first, so a held renewal for the same entry is not applied twice.
		// Changes last: a merge or archive may remove an entry another item renews.
		const order: DigestKind[] = ["pending", "mismatch", "expiring", "renewal", "change", "skill"];
		const sorted = [...items].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
		for (const item of sorted) {
			const chosen = selected.has(item.key);
			if (item.kind === "skill") {
				const skill = item.skill as HeldSkill;
				if (!chosen) {
					state.snoozed[item.key] = iso(new Date(now.getTime() + SNOOZE_DAYS * DAY_MS));
					stateChanged = true;
					outcomes.push({ item, result: "snoozed" });
					continue;
				}
				state.skills = state.skills.filter((k) => k.name !== skill.name);
				stateChanged = true;
				const bad = checkSkill(skill);
				if (bad) {
					outcomes.push({ item, result: "skipped", note: bad });
					continue;
				}
				const path = skillPath(store, skill.scope, skill.name);
				const j = await open();
				await j.backup("digest", path);
				if (!(await atomicCreate(path, skillText(skill)))) {
					outcomes.push({ item, result: "skipped", note: "a skill by that name already exists" });
					continue;
				}
				outcomes.push({ item, result: "written", note: `${store.displayPath(path)}; available from the next conversation or /reload` });
				continue;
			}
			const entry = item.entry as Entry;
			if (item.kind === "pending") {
				if (!chosen) {
					state.snoozed[item.key] = iso(new Date(now.getTime() + SNOOZE_DAYS * DAY_MS));
					stateChanged = true;
					outcomes.push({ item, result: "snoozed" });
					continue;
				}
				const done = await update(entry, (cur) => {
					const fresh = cur.renewable && cur.expires !== undefined ? { expires: iso(new Date(Math.max(now.getTime() + RENEWAL_WINDOWS_DAYS[0] * DAY_MS, parseIso(cur.expires)?.getTime() ?? 0))), lastRenewed: iso(now) } : {};
					return { status: "active", pendingReason: undefined, ...fresh, evidence: trimEvidence([...cur.evidence, manual("/memory digest: accepted")]) };
				});
				outcomes.push({ item, result: done ? "accepted" : "skipped", ...(done ? {} : { note: "the file is gone" }) });
				continue;
			}
			if (item.kind === "mismatch") {
				if (!chosen) {
					state.snoozed[item.key] = iso(new Date(now.getTime() + SNOOZE_DAYS * DAY_MS));
					stateChanged = true;
					outcomes.push({ item, result: "snoozed" });
					continue;
				}
				const done = await update(entry, (cur) => ({ evidence: trimEvidence([...cur.evidence, manual(`/memory digest: kept after message ${item.mismatch?.evidence.message} changed`)]) }));
				if (done) {
					state.kept.push(item.key);
					stateChanged = true;
				}
				outcomes.push({ item, result: done ? "kept" : "skipped", ...(done ? {} : { note: "the file is gone" }) });
				continue;
			}
			if (item.kind === "expiring") {
				if (!chosen) {
					outcomes.push({ item, result: "expires" });
					continue;
				}
				let until: string | undefined;
				if (!entry.renewable) {
					until = await opts.askUntil?.(entry);
					const parsed = until ? parseUntil(until, now) : undefined;
					if (!parsed || "error" in parsed) {
						outcomes.push({ item, result: "skipped", note: parsed && "error" in parsed ? parsed.error : "it has a fixed end and needs a new one" });
						continue;
					}
					const end = parsed.kind === "permanent" ? undefined : iso(parsed.at);
					const done = await update(entry, (cur) => ({ expires: end, renewable: parsed.kind === "permanent", lastRenewed: iso(now), evidence: trimEvidence([...cur.evidence, manual(`/memory digest: new end ${until}`)]) }));
					if (done) renewedSlugs.add(entry.slug);
					outcomes.push({ item, result: done ? "renewed" : "skipped", note: done ? (end ? `fixed end ${end.slice(0, 10)}` : "now permanent") : "the file is gone" });
					continue;
				}
				let next: ReturnType<typeof renew> | undefined;
				const done = await update(entry, (cur) => {
					next = renew({ expires: cur.expires, renewals: cur.renewals, lastRenewed: cur.lastRenewed }, now);
					return { expires: next.expires, renewals: next.renewals, lastRenewed: next.lastRenewed, evidence: trimEvidence([...cur.evidence, manual("/memory digest: renewed")]) };
				});
				if (done) renewedSlugs.add(entry.slug);
				outcomes.push({ item, result: done ? "renewed" : "skipped", note: done ? (next?.expires ? `ends ${next.expires.slice(0, 10)}` : "now permanent") : "the file is gone" });
				continue;
			}
			if (item.kind === "change") {
				const change = item.change?.change as HeldChange;
				if (!chosen) {
					state.snoozed[item.key] = iso(new Date(now.getTime() + SNOOZE_DAYS * DAY_MS));
					stateChanged = true;
					outcomes.push({ item, result: "snoozed" });
					continue;
				}
				const key = heldChangeKey(change);
				state.changes = state.changes.filter((c) => heldChangeKey(c) !== key);
				const j = await open();
				const done = await applyChange({ store, now, backup: (path) => j.backup("digest", path), written: (path, text) => j.write({ type: "written", session: "digest", path, hash: sha256(text) }), ...(opts.worktree ? { worktree: opts.worktree } : {}) }, change);
				if (!done.ok && done.wait) {
					// Refused for now, for example a promotion target with unstaged changes: it stays.
					state.changes.push(change);
					stateChanged = true;
					outcomes.push({ item, result: "waits", note: done.reason });
					continue;
				}
				stateChanged = true;
				outcomes.push({ item, result: done.ok ? "applied" : "skipped", note: done.ok ? done.note : done.reason });
				continue;
			}
			// A renewal the review held.
			const held = item.held as HeldRenewal;
			state.held = state.held.filter((h) => !(h.slug === held.slug && h.session === held.session));
			stateChanged = true;
			if (!chosen) {
				outcomes.push({ item, result: "dropped" });
				continue;
			}
			if (renewedSlugs.has(entry.slug)) {
				outcomes.push({ item, result: "skipped", note: "already renewed in this digest" });
				continue;
			}
			let next: ReturnType<typeof renew> | undefined;
			const base = parseIso(held.at) ?? now;
			const done = await update(entry, (cur) => {
				next = renew({ expires: cur.expires, renewals: cur.renewals, lastRenewed: cur.lastRenewed }, base);
				return { expires: next.expires, renewals: next.renewals, lastRenewed: next.lastRenewed };
			});
			if (done) renewedSlugs.add(entry.slug);
			outcomes.push({ item, result: done ? "renewed" : "skipped", note: done ? (next?.expires ? `ends ${next.expires.slice(0, 10)}` : "now permanent") : "the file is gone" });
		}

		// Held changes whose entries are gone or changed can never apply: drop them.
		const live = new Map((await store.loadAll()).entries.map((e) => [e.slug, e]));
		const fresh = state.changes.filter((c) => !staleReason(c, live));
		if (fresh.length !== state.changes.length) {
			state.changes = fresh;
			stateChanged = true;
		}
		if (stateChanged) {
			// Expired snoozes are dropped as the file is rewritten.
			const snoozed: DigestState["snoozed"] = {};
			for (const [key, until] of Object.entries(state.snoozed)) if ((parseIso(until)?.getTime() ?? 0) > now.getTime()) snoozed[key] = until;
			const j = await open();
			await j.backup("digest", store.digestPath());
			await atomicWrite(store.digestPath(), store.digestText({ ...state, snoozed }));
		}
		if (journal) await journal.write({ type: "end", at: iso(now) });
		return { ok: true, ...(journal ? { run } : {}), outcomes };
	} finally {
		await lock.release();
	}
}
