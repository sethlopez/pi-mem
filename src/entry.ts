/**
 * The entry file format: YAML frontmatter for bookkeeping and evidence, a markdown body for the
 * belief. Only the body is required. Code edits only the fields it owns and keeps comments, key
 * order, and formatting through the `yaml` Document API.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type Document, isMap, isSeq, parseDocument, YAMLMap } from "yaml";

export const ENTRY_FORMAT = 1;
export const MAX_BODY_CHARS = 600;
/** New entry slugs are cut to this, at a word boundary: entries get cited, so they stay short. */
const MAX_ENTRY_SLUG_CHARS = 24;
/** Record slugs only name a file, so they may run longer. Also the most any slug may be, so older entries keep their names. */
export const MAX_SLUG_CHARS = 60;
/** An entry's reason: one sentence, a tweet at most. */
export const MAX_WHY_CHARS = 140;
/** Evidence keeps its first item and the newest four. */
export const MAX_EVIDENCE_TAIL = 4;

export const KINDS = ["instruction", "preference", "fact", "lesson"] as const;
export type Kind = (typeof KINDS)[number];
export type Scope = "global" | "project";
export type Status = "active" | "pending";
/** Why an entry left the store: forgotten, expired, or a review change (merged into another, superseded by a newer one, trimmed to fit, its condition met, promoted into a repository file). */
export const ARCHIVE_REASONS = ["forgot", "expired", "merged", "superseded", "trimmed", "met", "promoted", "revised"] as const;
export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];

export interface Evidence {
	via: "remember" | "restate" | "forget" | "restore" | "review" | "manual";
	session?: string;
	message?: string;
	at?: string;
	quote: string;
	replyTo?: string;
	messageHash?: string;
}

export interface Entry {
	scope: Scope;
	/** Absolute path of the file. */
	path: string;
	format: number;
	slug: string;
	title: string;
	kind: Kind;
	status: Status;
	pendingReason?: string;
	created?: string;
	expires?: string;
	renewable: boolean;
	renewals: number;
	lastRenewed?: string;
	condition?: string;
	paths?: string[];
	/** Why the user wants this: one sentence the agent inferred, at most MAX_WHY_CHARS. */
	why?: string;
	/** When `revise` last changed the entry at the user's request. */
	revised?: string;
	bodyHash?: string;
	evidence: Evidence[];
	archived?: ArchiveReason;
	archivedAt?: string;
	/** The body as stored, at most MAX_BODY_CHARS. */
	body: string;
	/** The stored body was longer than the limit and was cut on load. */
	truncated: boolean;
	/** No bodyHash: the user wrote the file. */
	handWritten: boolean;
	/** bodyHash does not match: the user edited the body. */
	handEdited: boolean;
}

export interface ParseError {
	path: string;
	message: string;
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function sha256(text: string): string {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** The hash code stores for an entry it wrote: the body, plus the reason when there is one. */
export function entryHash(body: string, why?: string): string {
	const b = body.trim();
	return why ? sha256(`${b}\n\nwhy: ${why}`) : sha256(b);
}

/** A reason as stored: one line, trimmed. Empty is undefined. */
export function cleanWhy(why: string | undefined): string | undefined {
	const w = why?.replace(/\s+/g, " ").trim();
	return w || undefined;
}

export function normalizeText(text: string): string {
	return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** For deduplication: case, whitespace, and trailing punctuation do not count. */
export function dedupeKey(body: string): string {
	return sha256(
		normalizeText(body)
			.toLowerCase()
			.replace(/[.!;:,]+$/, ""),
	);
}

export function slugify(title: string, max = MAX_ENTRY_SLUG_CHARS): string {
	const slug = title
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (slug.length <= max) return slug;
	// Cut at the last whole word that fits; a single over-long word is cut mid-word.
	const cut = slug.slice(0, max + 1);
	const lastHyphen = cut.lastIndexOf("-");
	return (lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut.slice(0, max)).replace(/-+$/, "");
}

export function isValidSlug(slug: string): boolean {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= MAX_SLUG_CHARS;
}

/** The whole body of an entry file, not cut to MAX_BODY_CHARS: what `bodyHash` covers. */
export function fullBodyOf(text: string): string {
	return splitFile(text).body.trim();
}

function splitFile(text: string): { yaml: string | undefined; body: string } {
	const match = FRONTMATTER.exec(text);
	if (!match) return { yaml: undefined, body: text };
	return { yaml: match[1] ?? "", body: text.slice(match[0].length) };
}

function str(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value instanceof Date) return value.toISOString().replace(/\.\d{3}Z$/, "Z");
	if (typeof value === "number") return String(value);
	return undefined;
}

function parseEvidence(value: unknown): Evidence[] {
	if (!Array.isArray(value)) return [];
	const out: Evidence[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const quote = str(record.quote);
		const via = str(record.via) as Evidence["via"] | undefined;
		if (!quote || !via) continue;
		const evidence: Evidence = { via, quote };
		for (const key of ["session", "message", "at", "replyTo", "messageHash"] as const) {
			const v = str(record[key]);
			if (v) evidence[key] = v;
		}
		out.push(evidence);
	}
	return out;
}

/** Parses an entry file. Throws on frontmatter that is not valid YAML or not a mapping. */
export function parseEntry(text: string, path: string, scope: Scope): Entry {
	const { yaml, body: rawBody } = splitFile(text);
	let data: Record<string, unknown> = {};
	if (yaml !== undefined && yaml.trim()) {
		const doc = parseDocument(yaml);
		if (doc.errors.length > 0) throw new Error(doc.errors[0]?.message ?? "invalid YAML");
		const js = doc.toJS() as unknown;
		if (js !== null && (typeof js !== "object" || Array.isArray(js))) {
			throw new Error("frontmatter is not a mapping");
		}
		data = (js ?? {}) as Record<string, unknown>;
	}
	const fileSlug = basename(path).replace(/\.md$/, "").replace(/\.\d{8}T\d{6}Z$/, "");
	const fullBody = rawBody.trim();
	const body = fullBody.length > MAX_BODY_CHARS ? fullBody.slice(0, MAX_BODY_CHARS) : fullBody;
	const slugValue = str(data.slug)?.toLowerCase() ?? fileSlug.toLowerCase();
	const kind = KINDS.includes(data.kind as Kind) ? (data.kind as Kind) : "instruction";
	const bodyHash = str(data.bodyHash);
	const renewals = Number(data.renewals ?? 0);
	const paths = Array.isArray(data.paths) ? data.paths.map(str).filter((p): p is string => !!p) : undefined;
	const archived = ARCHIVE_REASONS.includes(data.archived as ArchiveReason) ? (data.archived as ArchiveReason) : undefined;
	const storedWhy = cleanWhy(str(data.why));
	// A hand-written reason longer than the limit is cut, like a long body; the hash covers what is stored.
	const why = storedWhy && storedWhy.length > MAX_WHY_CHARS ? storedWhy.slice(0, MAX_WHY_CHARS) : storedWhy;
	return {
		scope,
		path,
		format: Number(data.format ?? ENTRY_FORMAT),
		slug: slugValue,
		title: str(data.title) ?? slugValue,
		kind,
		status: data.status === "pending" ? "pending" : "active",
		pendingReason: str(data.pendingReason),
		created: str(data.created),
		expires: str(data.expires),
		renewable: data.renewable !== false,
		renewals: Number.isFinite(renewals) && renewals >= 0 ? Math.floor(renewals) : 0,
		lastRenewed: str(data.lastRenewed),
		condition: str(data.condition),
		paths: paths && paths.length > 0 ? paths : undefined,
		why,
		revised: str(data.revised),
		bodyHash,
		evidence: parseEvidence(data.evidence),
		archived,
		archivedAt: str(data.archivedAt),
		body,
		truncated: fullBody.length > MAX_BODY_CHARS,
		handWritten: bodyHash === undefined,
		handEdited: bodyHash !== undefined && bodyHash !== entryHash(fullBody, storedWhy),
	};
}

/** Field order for files code creates. */
const FIELD_ORDER = [
	"format",
	"slug",
	"title",
	"kind",
	"status",
	"pendingReason",
	"created",
	"expires",
	"renewable",
	"renewals",
	"lastRenewed",
	"condition",
	"paths",
	"why",
	"revised",
	"bodyHash",
	"archived",
	"archivedAt",
	"evidence",
] as const;

export type EntryFields = Partial<Omit<Entry, "scope" | "path" | "body" | "truncated" | "handWritten" | "handEdited">>;

function cleanEvidence(items: Evidence[]): Record<string, string>[] {
	return items.map((item) => {
		const out: Record<string, string> = { via: item.via };
		for (const key of ["session", "message", "at", "quote", "replyTo", "messageHash"] as const) {
			const v = item[key];
			if (v !== undefined) out[key] = v;
		}
		return out;
	});
}

/** Keeps the first evidence item and the newest four. */
export function trimEvidence(items: Evidence[]): Evidence[] {
	if (items.length <= 1 + MAX_EVIDENCE_TAIL) return items;
	return [items[0] as Evidence, ...items.slice(-MAX_EVIDENCE_TAIL)];
}

function fieldNode(doc: Document, key: string, value: unknown) {
	return doc.createNode(key === "evidence" ? cleanEvidence(value as Evidence[]) : value);
}

/** Serializes a new entry file. */
export function serializeEntry(fields: EntryFields, body: string): string {
	const doc = parseDocument("{}");
	const map = new YAMLMap();
	doc.contents = map as never;
	for (const key of FIELD_ORDER) {
		const value = fields[key as keyof EntryFields];
		if (value === undefined) continue;
		if (key === "evidence" && Array.isArray(value) && value.length === 0) continue;
		map.set(key, fieldNode(doc, key, value));
	}
	return `---\n${doc.toString({ lineWidth: 0 })}---\n\n${body.trim()}\n`;
}

/**
 * Updates the fields code owns in an existing file and keeps everything else as it was:
 * comments, key order, unknown keys, and the body. `undefined` removes a field.
 * A file without frontmatter gets one.
 */
export function updateEntryText(text: string, changes: Partial<Record<(typeof FIELD_ORDER)[number], unknown>>, newBody?: string): string {
	const { yaml, body } = splitFile(text);
	const doc: Document = yaml !== undefined && yaml.trim() ? parseDocument(yaml) : parseDocument("{}");
	if (doc.errors.length > 0) throw new Error(doc.errors[0]?.message ?? "invalid YAML");
	if (!isMap(doc.contents)) doc.contents = new YAMLMap() as never;
	const map = doc.contents;
	if (!isMap(map)) throw new Error("frontmatter is not a mapping");
	for (const [key, value] of Object.entries(changes)) {
		if (value === undefined) {
			map.delete(key);
			continue;
		}
		if (key === "evidence") {
			// The first item never changes, so keep its node and any comments on it.
			const node = map.get(key, true);
			const next = cleanEvidence(value as Evidence[]);
			if (isSeq(node) && node.items.length > 0 && next.length > 0) {
				const first = node.items[0];
				node.items = [first, ...next.slice(1).map((item) => doc.createNode(item))];
				continue;
			}
		}
		map.set(key, fieldNode(doc, key, value));
	}
	let outBody = body.startsWith("\n") ? body : `\n${body}`;
	if (newBody !== undefined) outBody = `\n${newBody.trim()}\n`;
	return `---\n${doc.toString({ lineWidth: 0 })}---\n${outBody}`;
}
