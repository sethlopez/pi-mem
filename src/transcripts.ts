/**
 * Transcript search: keyword search over the project's past pi session logs. Files are streamed line
 * by line, newest first, so a search never loads a whole session or blocks the TUI. Matches are
 * ranked with BM25 over the messages scanned, and the scan stops at a time limit and says so.
 */

import { createReadStream, promises as fs } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { normalizeText } from "./entry.ts";
import type { SessionLine } from "./store.ts";

export const SCAN_TIME_LIMIT_MS = 2000;
export const MAX_TRANSCRIPT_HITS = 50;
const SNIPPET_CHARS = 240;
const AROUND_MESSAGES = 3;
const AROUND_TEXT_CHARS = 1500;
const TOOL_TEXT_CHARS = 500;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** A past session file to search. */
export interface TranscriptSource {
	session: string;
	file: string;
	mtimeMs: number;
	subagent?: boolean;
}

export type Branch = "active" | "abandoned" | "unknown";
export type ChatRole = "user" | "assistant" | "tool";

export interface TranscriptHit {
	session: string;
	message: string;
	role: ChatRole;
	at: string;
	branch: Branch;
	snippet: string;
	score: number;
}

export interface TranscriptSearch {
	hits: TranscriptHit[];
	/** Every message that matched, before the cut to `limit`. */
	matched: number;
	/** Sessions read to the end, and sessions available. */
	scanned: number;
	total: number;
	/** Why the scan stopped before reading every session. */
	stopped?: "time" | "aborted";
}

/** Search terms: lowercase words of two or more letters or digits. */
export function searchTerms(query: string): string[] {
	return [
		...new Set(
			normalizeText(query)
				.toLowerCase()
				.split(/[^\p{L}\p{N}]+/u)
				.filter((t) => t.length >= 2),
		),
	];
}

/** pi's default session directory for a working directory, without creating it. */
export function defaultSessionDir(agentDir: string, cwd: string): string {
	const safe = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(agentDir, "sessions", safe);
}

async function realOrSelf(path: string): Promise<string> {
	try {
		return await fs.realpath(path);
	} catch {
		return resolve(path);
	}
}

function within(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** The session header: the file's first line. Reads at most 64 KB. */
async function readHeader(file: string): Promise<{ id?: string; cwd?: string } | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, "r");
		const buffer = Buffer.alloc(65_536);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		const end = text.indexOf("\n");
		const header = JSON.parse(end < 0 ? text : text.slice(0, end)) as { type?: string; id?: unknown; cwd?: unknown };
		if (header.type !== "session") return undefined;
		return { id: typeof header.id === "string" ? header.id : undefined, cwd: typeof header.cwd === "string" ? header.cwd : undefined };
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

export interface ListOptions {
	/** The project's `sessions.jsonl`, merged by session. */
	listed: Map<string, SessionLine>;
	/** Directories to backfill from: session files whose header cwd lies in the project. */
	dirs: string[];
	projectRoot: string;
	/** The current session's file, which is already in context. */
	exclude?: string;
}

/**
 * Session files to search, newest first: the ones `sessions.jsonl` lists, plus files in `dirs` from
 * before the list existed. Missing files are dropped.
 */
export async function listTranscripts(opts: ListOptions): Promise<TranscriptSource[]> {
	const byFile = new Map<string, { session: string; subagent?: boolean }>();
	for (const line of opts.listed.values()) {
		if (line.file) byFile.set(resolve(line.file), { session: line.session, subagent: line.subagent });
	}
	const root = await realOrSelf(opts.projectRoot);
	const cwdCache = new Map<string, string>();
	for (const dir of new Set(opts.dirs.map((d) => resolve(d)))) {
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(dir, name);
			if (byFile.has(file)) continue;
			const header = await readHeader(file);
			if (!header?.id || !header.cwd) continue;
			let cwd = cwdCache.get(header.cwd);
			if (cwd === undefined) {
				cwd = await realOrSelf(header.cwd);
				cwdCache.set(header.cwd, cwd);
			}
			if (within(cwd, root)) byFile.set(file, { session: header.id });
		}
	}
	const exclude = opts.exclude ? resolve(opts.exclude) : undefined;
	const out: TranscriptSource[] = [];
	await Promise.all(
		[...byFile].map(async ([file, info]) => {
			if (file === exclude) return;
			try {
				const stat = await fs.stat(file);
				out.push({ file, session: info.session, mtimeMs: stat.mtimeMs, ...(info.subagent ? { subagent: true } : {}) });
			} catch {
				// Deleted: pi's session picker or the user removed it.
			}
		}),
	);
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

/** id and parentId from the head of a line pi wrote, without parsing the rest. */
const HEAD = /^\{"type":"([a-z_]+)","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;
/** The first `"role"` in a message line is the message's own: pi writes `message` after the entry fields. */
const ROLE = /"role":"([A-Za-z]+)"/;

interface RawEntry {
	type?: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	message?: { role?: string; content?: unknown };
}

function textOf(content: unknown, role: string): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as { type?: string; text?: unknown };
		// Assistant text only: thinking and tool-call arguments are not chat.
		if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
		else if (role === "toolResult" && typeof p.text === "string") parts.push(p.text);
	}
	return parts.join("\n");
}

function chatRole(role: string | undefined, includeTools: boolean): ChatRole | undefined {
	if (role === "user") return "user";
	if (role === "assistant") return "assistant";
	if (role === "toolResult" && includeTools) return "tool";
	return undefined;
}

function snippetOf(text: string, terms: string[]): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const lower = flat.toLowerCase();
	let at = -1;
	for (const t of terms) {
		const i = lower.indexOf(t);
		if (i >= 0 && (at < 0 || i < at)) at = i;
	}
	if (flat.length <= SNIPPET_CHARS) return flat;
	const start = Math.max(0, Math.min(at - SNIPPET_CHARS / 3, flat.length - SNIPPET_CHARS));
	const piece = flat.slice(start, start + SNIPPET_CHARS);
	return `${start > 0 ? "…" : ""}${piece}${start + SNIPPET_CHARS < flat.length ? "…" : ""}`;
}

function activePath(parents: Map<string, string | null>, leaf: string | undefined): Set<string> {
	const path = new Set<string>();
	let id = leaf;
	while (id && !path.has(id)) {
		path.add(id);
		id = parents.get(id) ?? undefined;
	}
	return path;
}

interface Candidate {
	session: string;
	message: string;
	role: ChatRole;
	at: string;
	branch: Branch;
	snippet: string;
	tf: number[];
	length: number;
	phrase: boolean;
	order: number;
}

export interface SearchOptions {
	includeTools?: boolean;
	limit?: number;
	timeLimitMs?: number;
	signal?: AbortSignal;
}

/**
 * Streams each file, newest first. A line is parsed only when its raw text contains a term, so
 * large tool outputs cost a substring check. Every match is kept and ranked at the end with BM25
 * over the messages scanned, so a common word cannot crowd out the best match.
 */
export async function searchTranscripts(sources: TranscriptSource[], query: string, opts: SearchOptions = {}): Promise<TranscriptSearch> {
	const terms = searchTerms(query);
	const phrase = normalizeText(query).toLowerCase();
	const includeTools = opts.includeTools ?? false;
	const limit = opts.limit ?? MAX_TRANSCRIPT_HITS;
	const deadline = performance.now() + (opts.timeLimitMs ?? SCAN_TIME_LIMIT_MS);
	const candidates: Candidate[] = [];
	let documents = 0;
	let scanned = 0;
	let stopped: TranscriptSearch["stopped"];
	if (terms.length === 0) return { hits: [], matched: 0, scanned: 0, total: sources.length };

	for (const source of sources) {
		if (opts.signal?.aborted) {
			stopped = "aborted";
			break;
		}
		if (performance.now() > deadline) {
			stopped = "time";
			break;
		}
		const parents = new Map<string, string | null>();
		const found: Candidate[] = [];
		let leaf: string | undefined;
		let complete = true;
		let stream: ReturnType<typeof createReadStream>;
		try {
			stream = createReadStream(source.file, { encoding: "utf8" });
		} catch {
			continue;
		}
		const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
		try {
			for await (const line of lines) {
				if (opts.signal?.aborted || performance.now() > deadline) {
					complete = false;
					stopped = opts.signal?.aborted ? "aborted" : "time";
					break;
				}
				const head = HEAD.exec(line);
				let type = head?.[1];
				let id = head?.[2];
				let parentId: string | null = head ? (head[3] ?? null) : null;
				if (!head) {
					// Not in pi's usual key order: parse it to keep the tree whole.
					if (!line.includes('"id"')) continue;
					try {
						const raw = JSON.parse(line) as RawEntry;
						if (raw.type === "session" || typeof raw.id !== "string") continue;
						type = raw.type;
						id = raw.id;
						parentId = raw.parentId ?? null;
					} catch {
						continue;
					}
				}
				if (!id) continue;
				parents.set(id, parentId);
				leaf = id;
				if (type !== "message") continue;
				const role = chatRole(ROLE.exec(line)?.[1], includeTools);
				if (!role) continue;
				documents++;
				const lower = line.toLowerCase();
				if (!terms.some((t) => lower.includes(t))) continue;
				let entry: RawEntry;
				try {
					entry = JSON.parse(line) as RawEntry;
				} catch {
					continue;
				}
				const text = textOf(entry.message?.content, entry.message?.role ?? "");
				const words = searchTerms(text);
				const lowerText = normalizeText(text).toLowerCase();
				const tf = terms.map((t) => countOccurrences(lowerText, t));
				if (tf.every((n) => n === 0)) continue;
				found.push({
					session: source.session,
					message: id,
					role,
					at: entry.timestamp ?? "",
					branch: "unknown",
					snippet: snippetOf(text, terms),
					tf,
					length: Math.max(words.length, 1),
					phrase: terms.length > 1 && lowerText.includes(phrase),
					order: candidates.length + found.length,
				});
			}
		} catch {
			// Unreadable file: keep what matched before the error.
		} finally {
			lines.close();
			stream.destroy();
		}
		if (complete) {
			scanned++;
			const path = activePath(parents, leaf);
			for (const c of found) c.branch = path.has(c.message) ? "active" : "abandoned";
		}
		candidates.push(...found);
		if (!complete) break;
	}

	const hits = rank(candidates, terms.length, Math.max(documents, candidates.length)).slice(0, limit);
	return { hits, matched: candidates.length, scanned, total: sources.length, ...(stopped ? { stopped } : {}) };
}

function countOccurrences(text: string, term: string): number {
	let n = 0;
	for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) n++;
	return n;
}

/** BM25 over the scanned messages. A query phrase found whole scores half again. Newer wins ties. */
function rank(candidates: Candidate[], termCount: number, documents: number): TranscriptHit[] {
	if (candidates.length === 0) return [];
	const df = Array.from({ length: termCount }, (_, i) => candidates.filter((c) => (c.tf[i] ?? 0) > 0).length);
	const idf = df.map((n) => Math.log(1 + (documents - n + 0.5) / (n + 0.5)));
	const avgdl = candidates.reduce((sum, c) => sum + c.length, 0) / candidates.length;
	const scored = candidates.map((c) => {
		let score = 0;
		c.tf.forEach((f, i) => {
			if (f === 0) return;
			score += (idf[i] ?? 0) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * c.length) / avgdl)));
		});
		if (c.phrase) score *= 1.5;
		return { c, score };
	});
	scored.sort((a, b) => b.score - a.score || a.c.order - b.c.order);
	return scored.map(({ c, score }) => ({
		session: c.session,
		message: c.message,
		role: c.role,
		at: c.at,
		branch: c.branch,
		snippet: c.snippet,
		score: Math.round(score * 100) / 100,
	}));
}

export interface AroundMessage {
	message: string;
	role: ChatRole;
	at: string;
	text: string;
	/** The message `around` asked for. */
	target: boolean;
}

export interface AroundResult {
	session: string;
	branch: Branch;
	messages: AroundMessage[];
}

interface Node {
	id: string;
	parentId: string | null;
	role?: ChatRole;
	at: string;
	text?: string;
}

/**
 * The messages before and after one message, on its branch. `ref` is `<session>/<message>` from a
 * hit, or a bare message ID, which is looked for in every source. After a fork in the tree, the
 * active branch is followed if the message is on it, else the newest child.
 */
export async function aroundMessage(sources: TranscriptSource[], ref: string, opts: { includeTools?: boolean; signal?: AbortSignal } = {}): Promise<AroundResult | undefined> {
	const slash = ref.lastIndexOf("/");
	const session = slash >= 0 ? ref.slice(0, slash).trim() : undefined;
	const message = (slash >= 0 ? ref.slice(slash + 1) : ref).trim();
	if (!message) return undefined;
	const candidates = session ? sources.filter((s) => s.session === session || s.session.startsWith(session)) : sources;
	const includeTools = opts.includeTools ?? false;
	for (const source of candidates) {
		if (opts.signal?.aborted) return undefined;
		const nodes = new Map<string, Node>();
		const children = new Map<string, string[]>();
		let leaf: string | undefined;
		const stream = createReadStream(source.file, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
		try {
			for await (const line of lines) {
				let raw: RawEntry;
				try {
					raw = JSON.parse(line) as RawEntry;
				} catch {
					continue;
				}
				if (raw.type === "session" || typeof raw.id !== "string") continue;
				const node: Node = { id: raw.id, parentId: raw.parentId ?? null, at: raw.timestamp ?? "" };
				if (raw.type === "message") {
					const role = chatRole(raw.message?.role, includeTools);
					if (role) {
						node.role = role;
						const limit = role === "tool" ? TOOL_TEXT_CHARS : AROUND_TEXT_CHARS;
						const text = textOf(raw.message?.content, raw.message?.role ?? "").trim();
						node.text = text.length > limit ? `${text.slice(0, limit)}…` : text;
					}
				}
				nodes.set(node.id, node);
				if (node.parentId) children.set(node.parentId, [...(children.get(node.parentId) ?? []), node.id]);
				leaf = node.id;
			}
		} catch {
			continue;
		} finally {
			lines.close();
			stream.destroy();
		}
		const target = nodes.get(message);
		if (!target) continue;
		const active = activePath(new Map([...nodes].map(([id, n]) => [id, n.parentId])), leaf);
		const before: AroundMessage[] = [];
		for (let id = target.parentId; id && before.length < AROUND_MESSAGES; id = nodes.get(id)?.parentId ?? null) {
			const n = nodes.get(id);
			if (n?.role && n.text) before.unshift({ message: n.id, role: n.role, at: n.at, text: n.text, target: false });
		}
		const after: AroundMessage[] = [];
		for (let id: string | undefined = target.id; id && after.length < AROUND_MESSAGES; ) {
			const kids: string[] = children.get(id) ?? [];
			id = kids.find((k) => active.has(k)) ?? kids.at(-1);
			const n = id ? nodes.get(id) : undefined;
			if (n?.role && n.text) after.push({ message: n.id, role: n.role, at: n.at, text: n.text, target: false });
		}
		const self: AroundMessage[] = target.role && target.text !== undefined ? [{ message: target.id, role: target.role, at: target.at, text: target.text, target: true }] : [];
		return { session: source.session, branch: active.has(target.id) ? "active" : "abandoned", messages: [...before, ...self, ...after] };
	}
	return undefined;
}
