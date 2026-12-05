/**
 * Review changes to existing entries: merges, contradictions, drift rewrites, trims, and met
 * conditions. The review applies them itself when no entry written or edited by hand loses
 * anything; otherwise they wait in the digest, which applies them through this module too.
 * Every file is backed up through `backup` before it changes, so undo-review covers it.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { buildBlock } from "./block.ts";
import { cleanWhy, type Entry, entryHash, type Evidence, MAX_BODY_CHARS, type Scope, sha256, trimEvidence, updateEntryText } from "./entry.ts";
import { atomicCreate, atomicWrite, readText } from "./fsutil.ts";
import { archive, checkWhy } from "./ops.ts";
import { checkPromotionText, projectBoundPaths, promotionTarget, targetBlocked, writePromotion } from "./promote.ts";
import { checkStoredText } from "./safety.ts";
import type { HeldChange, Store } from "./store.ts";
import { iso, parseIso } from "./time.ts";

export interface ChangeContext {
	store: Store;
	now: Date;
	/** Called with each path before it is written or removed. */
	backup: (path: string) => Promise<void>;
	/** The worktree promotions into repository files are written to. */
	worktree?: string;
	/** Called after a file outside the memory root is written, with its new text. */
	written?: (path: string, text: string) => Promise<void>;
}

/** `wait`: the change could not apply now but may later, so it stays in the digest. */
export type ChangeOutcome = { ok: true; note: string } | { ok: false; reason: string; wait?: boolean };

/** Hash of an entry's body as stored now: identifies the text a drift rewrite was proposed for. */
export function bodyFingerprint(entry: Entry): string {
	return sha256(entry.body.trim());
}

/** The slugs a change touches. */
export function changeSlugs(c: HeldChange): string[] {
	switch (c.kind) {
		case "merge":
			return [c.keep, ...c.drop];
		case "contradiction":
			return [c.older, c.newer];
		default:
			return [c.slug];
	}
}

/** When the user last said an entry: its newest evidence time or revision, else when it was created. */
export function lastSaid(entry: Entry): number {
	const times = entry.evidence.flatMap((e) => (e.at && e.via !== "manual" ? [parseIso(e.at)?.getTime() ?? 0] : []));
	return Math.max(0, ...times, parseIso(entry.created)?.getTime() ?? 0, parseIso(entry.revised)?.getTime() ?? 0);
}

/** Quotes the user said after the entry's last revision: what drift may compare the entry against. */
export function quotesSinceRevised(entry: Entry): Evidence[] {
	const revised = parseIso(entry.revised)?.getTime();
	return entry.evidence.filter((ev) => ev.via !== "manual" && (revised === undefined || (parseIso(ev.at)?.getTime() ?? 0) > revised));
}

/** Puts a contradiction's pair in order: the entry the user said last wins. */
export function orderContradiction(a: Entry, b: Entry): { older: Entry; newer: Entry } {
	return lastSaid(a) <= lastSaid(b) ? { older: a, newer: b } : { older: b, newer: a };
}

/** A text the review wants to write as a body. Undefined when it is fine, else the reason. */
export function checkNewBody(text: string): string | undefined {
	const body = text.trim();
	if (!body) return "the new text is empty";
	if (body.length > MAX_BODY_CHARS) return `the new text is ${body.length} characters; the limit is ${MAX_BODY_CHARS}`;
	return checkStoredText({ text: body }, { injection: true });
}

function hand(e: Entry): boolean {
	return e.handWritten || e.handEdited;
}

/**
 * Why a change needs the user, or undefined when the review may apply it. A met condition always
 * does. The rest do when an entry the user wrote or edited by hand would lose text or be archived.
 */
export function needsUser(c: HeldChange, bySlug: Map<string, Entry>): string | undefined {
	const get = (slug: string) => bySlug.get(slug);
	switch (c.kind) {
		case "condition":
			return "archiving for a met condition always asks you";
		case "promote":
			return "a promotion into a repository file always asks you";
		case "global":
			return "moving an entry to global memory always asks you";
		case "merge": {
			const losing = c.drop.map(get).filter((e): e is Entry => !!e && hand(e));
			if (losing.length > 0) return `${losing.map((e) => e.slug).join(", ")} ${losing.length === 1 ? "was" : "were"} written or edited by hand`;
			const keep = get(c.keep);
			if ((c.text || c.reason) && keep && hand(keep)) return `${keep.slug} was written or edited by hand and the merge rewrites it`;
			return undefined;
		}
		case "contradiction": {
			const older = get(c.older);
			return older && hand(older) ? `${older.slug} was written or edited by hand` : undefined;
		}
		default: {
			const e = get(c.slug);
			return e && hand(e) ? `${e.slug} was written or edited by hand` : undefined;
		}
	}
}

/**
 * Why a change no longer applies, or undefined when it still does: an entry is gone or not active,
 * or a drift rewrite's entry changed since it was proposed.
 */
export function staleReason(c: HeldChange, bySlug: Map<string, Entry>): string | undefined {
	for (const slug of changeSlugs(c)) {
		const e = bySlug.get(slug);
		if (!e) return `${slug} is no longer in memory`;
		if (e.status !== "active") return `${slug} is pending`;
	}
	if (c.kind === "merge" || c.kind === "contradiction") {
		const scopes = new Set(changeSlugs(c).map((s) => bySlug.get(s)?.scope));
		if (scopes.size > 1) return "the entries are in different scopes";
	}
	if (c.kind === "drift" && bodyFingerprint(bySlug.get(c.slug) as Entry) !== c.from) return `${c.slug} changed since the review proposed the rewrite`;
	if (c.kind === "promote" && bodyFingerprint(bySlug.get(c.slug) as Entry) !== c.from) return `${c.slug} changed since the review proposed the promotion`;
	if (c.kind === "global" && bySlug.get(c.slug)?.scope !== "project") return `${c.slug} is already global`;
	if (c.kind === "why" && bySlug.get(c.slug)?.why) return `${c.slug} already has a reason`;
	// The user changed an entry after the session this change came from: their revision wins.
	const proposed = parseIso(c.at)?.getTime() ?? 0;
	for (const slug of changeSlugs(c)) {
		const revised = parseIso(bySlug.get(slug)?.revised)?.getTime();
		if (revised !== undefined && revised > proposed) return `${slug} was revised after the review proposed this`;
	}
	return undefined;
}

/** Scopes whose active entries do not all fit the prompt budget. */
export function overCap(entries: Entry[], scopes: Scope[], budgetBytes: number): Record<Scope, string[]> {
	return buildBlock(entries, scopes, { budgetBytes }).overflow;
}

async function rewrite(ctx: ChangeContext, entry: Entry, changes: Record<string, unknown>, body?: string): Promise<void> {
	const text = await readText(entry.path);
	if (text === undefined) throw new Error(`${entry.slug} was just archived by another session`);
	await ctx.backup(entry.path);
	await atomicWrite(entry.path, updateEntryText(text, changes, body));
}

async function retire(ctx: ChangeContext, entry: Entry, reason: "merged" | "superseded" | "trimmed" | "met" | "promoted", evidence?: Evidence): Promise<string> {
	await ctx.backup(entry.path);
	const changes: Record<string, unknown> = { archived: reason, archivedAt: iso(ctx.now) };
	if (evidence) changes.evidence = trimEvidence([...entry.evidence, evidence]);
	const target = await archive(ctx.store, entry, changes, ctx.now, ctx.backup);
	return ctx.store.displayPath(target);
}

/** The end and renewal count a merged entry keeps: the most durable of the renewable ones. */
function mergedExpiry(keep: Entry, all: Entry[]): Record<string, unknown> {
	// A fixed end is the user's; merging never moves it.
	if (!keep.renewable) return {};
	const renewable = all.filter((e) => e.renewable);
	const renewals = Math.max(...renewable.map((e) => e.renewals));
	const permanent = renewable.some((e) => e.expires === undefined);
	const expires = permanent ? undefined : iso(new Date(Math.max(...renewable.map((e) => parseIso(e.expires)?.getTime() ?? 0))));
	return { expires, renewals };
}

/** Evidence of several entries as one list: the kept entry's first item, then the rest by time. */
function mergedEvidence(keep: Entry, drops: Entry[]): Evidence[] {
	const [first, ...rest] = keep.evidence;
	const others = [...rest, ...drops.flatMap((d) => d.evidence)].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
	return trimEvidence(first ? [first, ...others] : others);
}

/**
 * Writes an entry into a repository file as an uncommitted change, then archives it as promoted:
 * the file now says it. Refused, and left waiting, while the file has changes of the user's own.
 */
async function promote(ctx: ChangeContext, entry: Entry, c: Extract<HeldChange, { kind: "promote" }>): Promise<ChangeOutcome> {
	if (!ctx.worktree) return { ok: false, reason: "this session is not in a git worktree", wait: true };
	const target = promotionTarget(c.target);
	if ("error" in target) return { ok: false, reason: target.error };
	const text = c.text ?? entry.body;
	const bad = checkPromotionText(text);
	if (bad) return { ok: false, reason: bad };
	const blocked = await targetBlocked(ctx.worktree, target.path);
	if (blocked) return { ok: false, reason: blocked, wait: true };
	const path = join(ctx.worktree, target.path);
	await ctx.backup(path);
	const after = await writePromotion(ctx.worktree, target.path, text, c.heading);
	await ctx.written?.(path, after);
	const where = await retire(ctx, entry, "promoted", { via: "manual", at: iso(ctx.now), quote: `/mem digest: promoted to ${path}` });
	return { ok: true, note: `written to ${path} (uncommitted; see git diff); ${entry.slug} archived (${where})` };
}

/** Moves a project entry to global scope, unchanged but for a note in its evidence. */
async function toGlobal(ctx: ChangeContext, entry: Entry): Promise<ChangeOutcome> {
	if (projectBoundPaths(entry)) return { ok: false, reason: `${entry.slug} has paths relative to this project` };
	const text = await readText(entry.path);
	if (text === undefined) return { ok: false, reason: `${entry.slug} was just archived by another session` };
	const target = ctx.store.entryPath("global", entry.slug);
	await ctx.backup(target);
	const content = updateEntryText(text, { evidence: trimEvidence([...entry.evidence, { via: "manual", at: iso(ctx.now), quote: "/mem digest: moved to global" }]) });
	if (!(await atomicCreate(target, content))) return { ok: false, reason: `a global entry named "${entry.slug}" already exists` };
	await ctx.backup(entry.path);
	await fs.rm(entry.path, { force: true });
	return { ok: true, note: `${entry.slug} now applies in every project (${ctx.store.displayPath(target)})` };
}

/**
 * Applies one change. The caller holds the review lock; this takes the scope locks. Entries are
 * read fresh, so a change that went stale since it was proposed is refused.
 */
export async function applyChange(ctx: ChangeContext, c: HeldChange): Promise<ChangeOutcome> {
	const { store } = ctx;
	const lock = await store.writeLocks(store.scopes());
	try {
		const { entries } = await store.loadAll();
		const bySlug = new Map(entries.map((e) => [e.slug, e]));
		const stale = staleReason(c, bySlug);
		if (stale) return { ok: false, reason: stale };
		const get = (slug: string) => bySlug.get(slug) as Entry;
		switch (c.kind) {
			case "merge": {
				const keep = get(c.keep);
				const drops = c.drop.map(get);
				if (c.text) {
					const bad = checkNewBody(c.text);
					if (bad) return { ok: false, reason: bad };
				}
				const badWhy = checkWhy(c.reason);
				if (badWhy) return { ok: false, reason: badWhy };
				const why = cleanWhy(c.reason) ?? keep.why;
				const fields: Record<string, unknown> = { evidence: mergedEvidence(keep, drops), ...mergedExpiry(keep, [keep, ...drops]) };
				if (why !== keep.why) fields.why = why;
				if (c.text || why !== keep.why) fields.bodyHash = entryHash(c.text ?? keep.body, why);
				await rewrite(ctx, keep, fields, c.text?.trim());
				for (const d of drops) await retire(ctx, d, "merged");
				return { ok: true, note: `${drops.map((d) => d.slug).join(", ")} merged into ${keep.slug}` };
			}
			case "contradiction": {
				const { older, newer } = orderContradiction(get(c.older), get(c.newer));
				const where = await retire(ctx, older, "superseded");
				return { ok: true, note: `${older.slug} archived (${where}); ${newer.slug}, said later, stays` };
			}
			case "drift": {
				const bad = checkNewBody(c.text);
				if (bad) return { ok: false, reason: bad };
				const entry = get(c.slug);
				await rewrite(ctx, entry, { bodyHash: entryHash(c.text, entry.why) }, c.text.trim());
				return { ok: true, note: `${entry.slug} rewritten to match what you said` };
			}
			case "why": {
				const bad = checkWhy(c.text);
				const why = cleanWhy(c.text);
				if (bad || !why) return { ok: false, reason: bad ?? "the reason is empty" };
				const entry = get(c.slug);
				const handEdited = hand(entry);
				// A hand-edited entry keeps its mismatch, so later review rewrites still ask.
				await rewrite(ctx, entry, handEdited ? { why } : { why, bodyHash: entryHash(entry.body, why) });
				return { ok: true, note: `${entry.slug} now says why: ${why}` };
			}
			case "trim": {
				const where = await retire(ctx, get(c.slug), "trimmed");
				return { ok: true, note: `${c.slug} archived to fit the prompt budget (${where})` };
			}
			case "condition": {
				const where = await retire(ctx, get(c.slug), "met", c.evidence);
				return { ok: true, note: `${c.slug} archived: its condition was met (${where})` };
			}
			case "promote":
				return await promote(ctx, get(c.slug), c);
			case "global":
				return await toGlobal(ctx, get(c.slug));
		}
	} catch (err) {
		return { ok: false, reason: (err as Error).message };
	} finally {
		await lock.release();
	}
}
