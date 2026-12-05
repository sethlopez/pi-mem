/**
 * Records and flags. A record is a spike or investigation result, kept in the project's `records/`
 * and reachable only through recall. A flag is a note for the review, appended to `flags.jsonl`.
 * Neither is ever injected.
 */

import { join } from "node:path";
import { parse, stringify } from "yaml";
import { MAX_SLUG_CHARS, normalizeText, slugify } from "./entry.ts";
import { appendJsonLine, atomicCreate, listFiles, readText } from "./fsutil.ts";
import type { OpResult } from "./ops.ts";
import { checkStoredText } from "./safety.ts";
import type { FlagLine, Store } from "./store.ts";
import { iso, stamp } from "./time.ts";

export const MAX_RECORD_CHARS = 20_000;
export const MAX_FLAG_CHARS = 1_000;
const RECORD_PREVIEW_LINES = 4;
/** The most of a record's body recall returns. The rest needs a narrower query or the read tool. */
export const RECALL_RECORD_CHARS = 2_000;

function refused(reason: string, headline: string, body?: string): OpResult {
	return { ok: false, text: `Not saved: ${reason}`, display: { glyph: "◇", tone: "warning", headline, body, notes: [reason] } };
}

export interface RecordParams {
	title: string;
	body: string;
}

/** Writes `records/<UTC stamp>-<slug>.md`. Records are never judged durable or not: they always land. */
export async function record(store: Store, params: RecordParams, ctx: { sessionId: string }, now = new Date()): Promise<OpResult> {
	if (store.readOnlyFormat) return refused("memory is read-only (written by a newer version of this extension)", "record not saved · read-only");
	if (!store.projectId) return refused("there is no project here (the home directory has no project memory), so there is nowhere to keep a record", "record not saved · no project");
	const title = params.title.trim();
	const body = params.body.trim();
	if (!body) return refused("body is empty", "record not saved · empty");
	if (body.length > MAX_RECORD_CHARS) return refused(`body is ${body.length} characters; the limit is ${MAX_RECORD_CHARS}. Keep the result, not the raw output.`, "record not saved · too long");
	const slug = slugify(title, MAX_SLUG_CHARS);
	if (!slug) return refused("title must contain letters or digits", "record not saved · bad title", body);
	const unsafe = checkStoredText({ title, body }, { injection: true });
	if (unsafe) return refused(unsafe, `record not saved · ${unsafe.split(/[.(]/)[0]}`, body);

	const created = iso(now);
	const head = stringify({ title, created, session: ctx.sessionId }, { lineWidth: 0 });
	const content = `---\n${head}---\n\n${body}\n`;
	await store.ensureFormat();
	let path = "";
	for (let offset = 0; ; offset++) {
		path = join(store.recordsDir(), `${stamp(new Date(now.getTime() + offset * 1000))}-${slug}.md`);
		if (await atomicCreate(path, content)) break;
	}
	const where = store.displayPath(path);
	const preview = body.split("\n").slice(0, RECORD_PREVIEW_LINES).join("\n");
	return {
		ok: true,
		text: `Recorded at ${where}. It is never injected; recall finds it.`,
		display: { glyph: "▪", tone: "dim", headline: `recorded · ${where}`, body: preview },
	};
}

export interface FlagParams {
	note: string;
}

/** Appends a note for the review. The caller decides whether flags are allowed in this session. */
export async function flag(store: Store, params: FlagParams, ctx: { sessionId: string; messageId?: string }, now = new Date()): Promise<OpResult & { line?: FlagLine }> {
	if (store.readOnlyFormat) return refused("memory is read-only (written by a newer version of this extension)", "not flagged · read-only");
	if (!store.projectId) return refused("there is no project here, so there is no review queue", "not flagged · no project");
	const note = normalizeText(params.note);
	if (!note) return refused("note is empty", "not flagged · empty");
	if (note.length > MAX_FLAG_CHARS) return refused(`note is ${note.length} characters; the limit is ${MAX_FLAG_CHARS}`, "not flagged · too long");
	const unsafe = checkStoredText({ note }, { injection: true });
	if (unsafe) return refused(unsafe, `not flagged · ${unsafe.split(/[.(]/)[0]}`, note);
	const line: FlagLine = { note, session: ctx.sessionId, ...(ctx.messageId ? { message: ctx.messageId } : {}), at: iso(now) };
	await store.ensureFormat();
	await appendJsonLine(store.flagsPath(), line);
	return { ok: true, text: "Flagged for the next memory review. Nothing is saved as memory until then.", display: { glyph: "⚑", tone: "dim", headline: "flagged for review", body: note }, line };
}

export interface RecordHit {
	path: string;
	title: string;
	created?: string;
	body: string;
	truncated: boolean;
	score: number;
}

/** Keyword search over the project's records: phrase 5, each term 1. Newest first on ties. */
export async function searchRecords(store: Store, terms: string[], phrase: string): Promise<RecordHit[]> {
	if (!store.projectId) return [];
	const dir = store.recordsDir();
	const names = await listFiles(dir, ".md");
	const hits: RecordHit[] = [];
	await Promise.all(
		names.map(async (name) => {
			const path = join(dir, name);
			const text = await readText(path);
			if (text === undefined) return;
			const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
			const head = match?.[1] ?? "";
			const body = (match ? text.slice(match[0].length) : text).trim();
			let meta: { title?: unknown; created?: unknown } = {};
			try {
				meta = (parse(head) as typeof meta | null) ?? {};
			} catch {
				// A hand-edited record with broken frontmatter is still searchable by its body.
			}
			const title = typeof meta.title === "string" ? meta.title : name.replace(/\.md$/, "");
			const created = typeof meta.created === "string" ? meta.created : undefined;
			const haystack = normalizeText(`${title} ${body}`).toLowerCase();
			let score = phrase && haystack.includes(phrase) ? 5 : 0;
			for (const t of terms) if (haystack.includes(t)) score += 1;
			if (terms.length === 0 && !phrase) score = 1;
			if (score === 0) return;
			const truncated = body.length > RECALL_RECORD_CHARS;
			hits.push({ path, title, created, body: truncated ? `${body.slice(0, RECALL_RECORD_CHARS)}…` : body, truncated, score });
		}),
	);
	return hits.sort((a, b) => b.score - a.score || b.path.localeCompare(a.path));
}
