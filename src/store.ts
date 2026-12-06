/** The memory root on disk: where each scope lives, loading entries, and the archive. */

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { type Entry, ENTRY_FORMAT, type Evidence, isValidSlug, type ParseError, parseEntry, type Scope, slugify } from "./entry.ts";
import { atomicWrite, listFiles, type Lock, readJsonLines, readText, tryLock } from "./fsutil.ts";
import { disambiguate, encodeRoot } from "./project.ts";
import { parseIso } from "./time.ts";

/** The only memory root. A repository cannot move it: nothing it controls is read here. */
export const DEFAULT_ROOT = join(homedir(), ".pi", "agent", "memory");
export const STORAGE_FORMAT = 1;
/** How long a write waits for another session's lock on the same scope. */
const WRITE_LOCK_WAIT_MS = 3000;

export interface ProjectMeta {
	root: string;
	rootCommit?: string;
	aliases: string[];
}

export interface LoadResult {
	entries: Entry[];
	errors: ParseError[];
}

export interface ArchivedEntry extends Entry {
	/** The archive time from the file name, `20261204T221500Z`. Names the version for restore. */
	version: string;
}

export type ScopeEvent =
	| { type: "seen"; slug: string; at: string }
	/** The model cited an entry in a chat reply. Folded into frontmatter at the next fresh block. */
	| { type: "cite"; slug: string; at: string; session: string; message: string };

/** One line of a project's `sessions.jsonl`. Several lines may name one session; later fields win. */
export interface SessionLine {
	session: string;
	/** The session file, when the session is persisted. */
	file?: string;
	cwd?: string;
	started?: string;
	/** A headless session: print or json mode, which is how sub-agents run. The review skips it. */
	subagent?: boolean;
	/** Set by `/mem off`, cleared by `/mem on`. The review and transcript search skip it. */
	off?: boolean;
}

/** One line of a project's `flags.jsonl`: something the model thought might be worth remembering. */
export interface FlagLine {
	note: string;
	session: string;
	message?: string;
	at: string;
}

/** A project's `counters.json`, for the footer and the review reminder. */
export interface Counters {
	/** Sessions with enough user messages to review, not yet reviewed. */
	sessions: number;
	flags: number;
	/** Conversation growth in tokens across those sessions (see `promptGrowth`). */
	tokens: number;
}

export const EMPTY_COUNTERS: Counters = { sessions: 0, flags: 0, tokens: 0 };

/** One session in `reviews.json`. */
export interface ReviewedSession {
	at: string;
	/** The last entry on the branch the review read. */
	through?: string;
	/** The review run, for undo. */
	run?: string;
}

/** A renewal the review found while its changes were not applied automatically. Waits in the digest. */
export interface HeldRenewal {
	slug: string;
	session: string;
	/** The session's date: when the entry was relied on. */
	at: string;
	why?: string;
}

/** Where a held change came from: the reviewed session, its date, and the model's reason. */
interface ChangeSource {
	session: string;
	at: string;
	why?: string;
	/** Why it waits for the user instead of being applied. */
	because?: string;
}

/**
 * A change the review proposed that needs the user: it touches an entry written or edited by hand,
 * review changes are not applied automatically, or it is a met condition. Waits in the digest.
 */
export type HeldChange =
	/** `reason`: a new `why` for the kept entry, written with the merge. */
	| (ChangeSource & { kind: "merge"; keep: string; drop: string[]; text?: string; reason?: string })
	| (ChangeSource & { kind: "contradiction"; older: string; newer: string })
	/** `from` is the hash of the body the rewrite was proposed for; a changed body makes it stale. */
	| (ChangeSource & { kind: "drift"; slug: string; from: string; text: string })
	| (ChangeSource & { kind: "trim"; slug: string })
	/** `evidence`: the user's words that say the condition was met, verified at review time. */
	| (ChangeSource & { kind: "condition"; slug: string; evidence: Evidence })
	/**
	 * Promotion into a repository file: `target` is relative to the worktree (`AGENTS.md`, `docs/x.md`),
	 * `text` what to add (the body when absent), `heading` the section to add it under, `from` the
	 * body's hash when proposed.
	 */
	| (ChangeSource & { kind: "promote"; slug: string; target: string; text?: string; heading?: string; from: string })
	/** Promotion from project to global. `found`: other projects holding the same entry, when code found it. */
	| (ChangeSource & { kind: "global"; slug: string; found?: string[] })
	/** A reason for an entry that has none. `text` is the new `why`; `ChangeSource.why` stays the model's reason for proposing it. */
	| (ChangeSource & { kind: "why"; slug: string; text: string });

export const HELD_CHANGE_KINDS = ["merge", "contradiction", "drift", "trim", "condition", "promote", "global", "why"] as const;

/** A held change's identity, for snoozes and deduplication. */
export function heldChangeKey(c: HeldChange): string {
	switch (c.kind) {
		case "merge":
			return `merge:${c.keep}:${[...c.drop].sort().join(",")}`;
		case "contradiction":
			return `contradiction:${c.older}:${c.newer}`;
		case "drift":
			return `drift:${c.slug}:${c.from}`;
		case "promote":
			return `promote:${c.slug}:${c.target}`;
		default:
			return `${c.kind}:${c.slug}`;
	}
}

/** One session where the user walked through a skill's procedure. */
export interface SkillSession {
	session: string;
	at: string;
	why?: string;
}

/**
 * A private skill the review proposed. Held until two or more sessions back it, then offered in
 * the digest. Name, description, and body come from the newest proposal.
 */
export interface HeldSkill {
	name: string;
	description: string;
	body: string;
	scope: Scope;
	sessions: SkillSession[];
}

/** A project's `digest.json`: what waits for the user besides pending entries. Written under the review lock. */
export interface DigestState {
	held: HeldRenewal[];
	changes: HeldChange[];
	skills: HeldSkill[];
	/** Item key to the time its snooze ends. */
	snoozed: Record<string, string>;
	/** Evidence mismatches the user kept: item keys that are never raised again. */
	kept: string[];
}

/** How far `events.jsonl` has been folded into entries, as a byte offset. */
interface FoldState {
	offset: number;
}

export class Store {
	readonly root: string;
	readonly projectId: string | undefined;
	/** The repository's directory name, for display paths. */
	readonly projectLabel: string | undefined;
	/** A storage format newer than this code knows: every write is refused. */
	readOnlyFormat = false;

	constructor(root: string, projectId?: string, projectLabel?: string) {
		this.root = root;
		this.projectId = projectId;
		this.projectLabel = projectLabel;
	}

	scopes(): Scope[] {
		return this.projectId ? ["global", "project"] : ["global"];
	}

	scopeDir(scope: Scope): string {
		if (scope === "global") return join(this.root, "global");
		if (!this.projectId) throw new Error("no project memory here: this directory has no project");
		return join(this.root, "projects", this.projectId);
	}

	entriesDir(scope: Scope): string {
		return join(this.scopeDir(scope), "entries");
	}

	archiveDir(scope: Scope): string {
		if (scope === "global") return join(this.root, "archive", "global");
		if (!this.projectId) throw new Error("no project memory here: this directory has no project");
		return join(this.root, "archive", "projects", this.projectId);
	}

	entryPath(scope: Scope, slug: string): string {
		return join(this.entriesDir(scope), `${slug}.md`);
	}

	eventsPath(scope: Scope): string {
		return join(this.scopeDir(scope), "events.jsonl");
	}

	foldPath(scope: Scope): string {
		return join(this.scopeDir(scope), "folded.json");
	}

	/**
	 * Complete events appended since the last fold, and the offset to save once they are applied.
	 * `events.jsonl` is never rewritten: other sessions append to it. A torn last line waits for
	 * the next fold. A log shorter than the saved offset was replaced by hand and is read again.
	 */
	async unfoldedEvents(scope: Scope): Promise<{ events: ScopeEvent[]; offset: number }> {
		let offset = 0;
		const saved = await readText(this.foldPath(scope));
		if (saved !== undefined) {
			try {
				const n = Number((JSON.parse(saved) as Partial<FoldState>).offset);
				if (Number.isInteger(n) && n >= 0) offset = n;
			} catch {
				// Unreadable: fold from the start. Renewals are rate-limited, so this is harmless.
			}
		}
		let data: Buffer;
		try {
			data = await fs.readFile(this.eventsPath(scope));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return { events: [], offset: 0 };
			throw err;
		}
		if (offset > data.length) offset = 0;
		const end = data.lastIndexOf(0x0a) + 1;
		if (end <= offset) return { events: [], offset };
		const events: ScopeEvent[] = [];
		for (const line of data.subarray(offset, end).toString("utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				events.push(JSON.parse(line) as ScopeEvent);
			} catch {
				// A line from a crashed writer.
			}
		}
		return { events, offset: end };
	}

	async saveFoldOffset(scope: Scope, offset: number): Promise<void> {
		const state: FoldState = { offset };
		await atomicWrite(this.foldPath(scope), `${JSON.stringify(state)}\n`);
	}

	lockPath(scope: Scope): string {
		return join(this.root, "locks", scope === "global" ? "global.lock" : `project-${this.projectId}.lock`);
	}

	/** Relative to the root, with the project ID shortened to the repository's directory name. */
	displayPath(path: string): string {
		let rel = relative(this.root, path).split(sep).join("/");
		if (this.projectId && this.projectLabel) {
			rel = rel.replace(`projects/${this.projectId}/`, `projects/${this.projectLabel}/`);
		}
		return rel;
	}

	async readFormat(): Promise<number | undefined> {
		const text = await readText(join(this.root, "format.json"));
		if (text === undefined) return undefined;
		try {
			const format = Number((JSON.parse(text) as { format?: unknown }).format);
			return Number.isFinite(format) ? format : undefined;
		} catch {
			return undefined;
		}
	}

	/** Checks the storage version. A newer one makes this store read-only. */
	async checkFormat(): Promise<void> {
		const format = await this.readFormat();
		this.readOnlyFormat = format !== undefined && format > STORAGE_FORMAT;
	}

	async ensureFormat(): Promise<void> {
		if ((await this.readFormat()) === undefined) {
			await atomicWrite(join(this.root, "format.json"), `${JSON.stringify({ format: STORAGE_FORMAT }, null, 2)}\n`);
		}
	}

	async load(scope: Scope): Promise<LoadResult> {
		const dir = this.entriesDir(scope);
		const names = await listFiles(dir, ".md");
		const entries: Entry[] = [];
		const errors: ParseError[] = [];
		const created = await this.firstSeen(scope);
		await Promise.all(
			names.map(async (name) => {
				const path = join(dir, name);
				const text = await readText(path);
				if (text === undefined) return;
				try {
					const entry = parseEntry(text, path, scope);
					if (!isValidSlug(entry.slug)) entry.slug = slugify(entry.slug) || "untitled";
					entry.created ??= created.get(entry.slug);
					entries.push(entry);
				} catch (err) {
					errors.push({ path, message: (err as Error).message });
				}
			}),
		);
		entries.sort((a, b) => a.slug.localeCompare(b.slug));
		errors.sort((a, b) => a.path.localeCompare(b.path));
		return { entries, errors };
	}

	async loadAll(): Promise<LoadResult> {
		const results = await Promise.all(this.scopes().map((s) => this.load(s)));
		return {
			entries: results.flatMap((r) => r.entries),
			errors: results.flatMap((r) => r.errors),
		};
	}

	async loadArchive(scope: Scope): Promise<ArchivedEntry[]> {
		const dir = this.archiveDir(scope);
		const names = await listFiles(dir, ".md");
		const out: ArchivedEntry[] = [];
		await Promise.all(
			names.map(async (name) => {
				const match = /^(.+)\.(\d{8}T\d{6}Z)\.md$/.exec(name);
				if (!match) return;
				const path = join(dir, name);
				const text = await readText(path);
				if (text === undefined) return;
				try {
					const entry = parseEntry(text, path, scope);
					entry.slug = match[1] ?? entry.slug;
					out.push({ ...entry, version: match[2] ?? "" });
				} catch {
					// An unreadable archive file is skipped. The archive never blocks anything.
				}
			}),
		);
		// Newest first.
		out.sort((a, b) => b.version.localeCompare(a.version) || a.slug.localeCompare(b.slug));
		return out;
	}

	async loadArchiveAll(): Promise<ArchivedEntry[]> {
		const results = await Promise.all(this.scopes().map((s) => this.loadArchive(s)));
		return results.flat().sort((a, b) => b.version.localeCompare(a.version));
	}

	/** First-seen times of hand-written entries that have no `created`. */
	async firstSeen(scope: Scope): Promise<Map<string, string>> {
		const map = new Map<string, string>();
		for (const event of await readJsonLines<ScopeEvent>(this.eventsPath(scope))) {
			if (event?.type === "seen" && !map.has(event.slug) && parseIso(event.at)) map.set(event.slug, event.at);
		}
		return map;
	}

	/** The scope's lock for a write. Waits briefly for another session. */
	async writeLock(scope: Scope): Promise<Lock> {
		const lock = await tryLock(this.lockPath(scope), WRITE_LOCK_WAIT_MS);
		if (!lock) throw new Error(`memory is busy: another pi session holds the ${scope} lock. Try again in a moment.`);
		return lock;
	}

	/** Several scope locks, always taken in the same order so two sessions cannot deadlock. */
	async writeLocks(scopes: Scope[]): Promise<Lock> {
		const ordered = this.scopes().filter((s) => scopes.includes(s));
		const held: Lock[] = [];
		try {
			for (const scope of ordered) held.push(await this.writeLock(scope));
		} catch (err) {
			for (const lock of held.reverse()) await lock.release();
			throw err;
		}
		return {
			async release() {
				for (const lock of held.reverse()) await lock.release();
			},
		};
	}

	metaPath(id: string): string {
		return join(this.root, "projects", id, "meta.json");
	}

	/** Private skills, one directory each with a `SKILL.md`. pi learns of them through `resources_discover`. */
	skillsDir(scope: Scope): string {
		return join(this.scopeDir(scope), "skills");
	}

	recordsDir(): string {
		return join(this.scopeDir("project"), "records");
	}

	sessionsPath(): string {
		return join(this.scopeDir("project"), "sessions.jsonl");
	}

	flagsPath(): string {
		return join(this.scopeDir("project"), "flags.jsonl");
	}

	countersPath(): string {
		return join(this.scopeDir("project"), "counters.json");
	}

	countersLockPath(): string {
		return join(this.root, "locks", `counters-${this.projectId}.lock`);
	}

	reviewsPath(): string {
		return join(this.scopeDir("project"), "reviews.json");
	}

	reviewLockPath(): string {
		return join(this.root, "locks", `review-${this.projectId}.lock`);
	}

	/** One directory per review run, holding its journal and backups. */
	reviewRunsDir(): string {
		if (!this.projectId) throw new Error("no project memory here: this directory has no project");
		return join(this.root, "archive", "reviews", this.projectId);
	}

/**
	 * Sessions the review has read, with when and through which entry. Only the review writes this
	 * file, under its lock. A flag is cleared when its session was reviewed after the flag was raised,
	 * so `flags.jsonl` stays append-only.
	 */
	async reviewed(): Promise<Map<string, ReviewedSession>> {
		const map = new Map<string, ReviewedSession>();
		if (!this.projectId) return map;
		const text = await readText(this.reviewsPath());
		if (text === undefined) return map;
		try {
			const raw = JSON.parse(text) as { sessions?: Record<string, Partial<ReviewedSession>> };
			for (const [id, value] of Object.entries(raw.sessions ?? {})) {
				if (value && typeof value.at === "string") map.set(id, { at: value.at, ...(value.through ? { through: value.through } : {}), ...(value.run ? { run: value.run } : {}) });
			}
		} catch {
			// Unreadable: every session looks unreviewed. The review then reads some twice, which is safe.
		}
		return map;
	}

	digestPath(): string {
		return join(this.scopeDir("project"), "digest.json");
	}

	async readDigest(): Promise<DigestState> {
		const empty: DigestState = { held: [], changes: [], skills: [], snoozed: {}, kept: [] };
		if (!this.projectId) return empty;
		const text = await readText(this.digestPath());
		if (text === undefined) return empty;
		try {
			const raw = JSON.parse(text) as Partial<DigestState>;
			const held = Array.isArray(raw.held) ? raw.held.filter((h) => h && typeof h.slug === "string" && typeof h.session === "string" && typeof h.at === "string") : [];
			const snoozed: Record<string, string> = {};
			for (const [key, until] of Object.entries(raw.snoozed ?? {})) if (typeof until === "string") snoozed[key] = until;
			const kept = Array.isArray(raw.kept) ? raw.kept.filter((k): k is string => typeof k === "string") : [];
			const kinds = new Set<string>(HELD_CHANGE_KINDS);
			const changes = Array.isArray(raw.changes) ? raw.changes.filter((c) => c && kinds.has(c.kind) && typeof c.session === "string" && typeof c.at === "string") : [];
			const skills = Array.isArray(raw.skills)
				? raw.skills.filter((k) => k && isValidSlug(k.name) && typeof k.description === "string" && typeof k.body === "string" && (k.scope === "global" || k.scope === "project") && Array.isArray(k.sessions))
				: [];
			return { held, changes, skills, snoozed, kept };
		} catch {
			// Unreadable: snoozed items come back, which is safe.
			return empty;
		}
	}

	digestText(state: DigestState): string {
		return `${JSON.stringify(state, null, 1)}\n`;
	}

	/**
	 * Session files from every project's `sessions.jsonl`, by session ID. A global entry's evidence
	 * can come from a session of another project.
	 */
	async allSessionFiles(): Promise<Map<string, string>> {
		const map = new Map<string, string>();
		let ids: string[];
		try {
			ids = await fs.readdir(join(this.root, "projects"));
		} catch {
			return map;
		}
		for (const id of ids) {
			for (const line of await readJsonLines<SessionLine>(join(this.root, "projects", id, "sessions.jsonl"))) {
				if (line && typeof line.session === "string" && typeof line.file === "string") map.set(line.session, line.file);
			}
		}
		return map;
	}

	reviewsText(sessions: Map<string, ReviewedSession>): string {
		return `${JSON.stringify({ sessions: Object.fromEntries(sessions) }, null, 1)}\n`;
	}

	async flags(): Promise<FlagLine[]> {
		if (!this.projectId) return [];
		return (await readJsonLines<FlagLine>(this.flagsPath())).filter((f) => f && typeof f.note === "string" && typeof f.session === "string");
	}

	/** Flags not yet cleared by a review of their session. */
	async openFlags(reviewed?: Map<string, ReviewedSession>): Promise<FlagLine[]> {
		const done = reviewed ?? (await this.reviewed());
		return (await this.flags()).filter((f) => {
			const r = done.get(f.session);
			return !r || r.at < f.at;
		});
	}

	/** The project's sessions, merged by session ID in file order. Empty outside a project. */
	async sessions(): Promise<Map<string, SessionLine>> {
		const map = new Map<string, SessionLine>();
		if (!this.projectId) return map;
		for (const line of await readJsonLines<SessionLine>(this.sessionsPath())) {
			if (!line || typeof line.session !== "string") continue;
			map.set(line.session, { ...map.get(line.session), ...line });
		}
		return map;
	}

	async readCounters(): Promise<Counters> {
		if (!this.projectId) return { ...EMPTY_COUNTERS };
		const text = await readText(this.countersPath());
		if (text === undefined) return { ...EMPTY_COUNTERS };
		try {
			const raw = JSON.parse(text) as Partial<Counters>;
			const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
			return { sessions: n(raw.sessions), flags: n(raw.flags), tokens: n(raw.tokens) };
		} catch {
			return { ...EMPTY_COUNTERS };
		}
	}

	/**
	 * Adds a delta to `counters.json` under a short lock. Returns the new counters, or undefined when
	 * another session held the lock; the caller keeps the delta for its next try.
	 */
	async addCounters(delta: Counters): Promise<Counters | undefined> {
		if (!this.projectId) return undefined;
		const lock = await tryLock(this.countersLockPath(), 500);
		if (!lock) return undefined;
		try {
			const current = await this.readCounters();
			const next: Counters = {
				sessions: Math.max(0, current.sessions + delta.sessions),
				flags: Math.max(0, current.flags + delta.flags),
				tokens: Math.max(0, current.tokens + delta.tokens),
			};
			await atomicWrite(this.countersPath(), `${JSON.stringify(next)}\n`);
			return next;
		} finally {
			await lock.release();
		}
	}
}

export async function readMeta(store: Store, id: string): Promise<ProjectMeta | undefined> {
	const text = await readText(store.metaPath(id));
	if (text === undefined) return undefined;
	try {
		const meta = JSON.parse(text) as ProjectMeta;
		return { root: meta.root, rootCommit: meta.rootCommit, aliases: Array.isArray(meta.aliases) ? meta.aliases : [] };
	} catch {
		return undefined;
	}
}

/**
 * The project ID for a root. Two roots that encode the same, such as `/a-b` and `/a/b`, are told
 * apart by `meta.json`: the second one gets a hash suffix.
 */
export async function projectIdFor(root: string, memoryRoot: string): Promise<string> {
	const probe = new Store(memoryRoot);
	const base = encodeRoot(root);
	const meta = await readMeta(probe, base);
	if (!meta || meta.root === root || meta.aliases.includes(root)) return base;
	return disambiguate(base, root);
}

/** Records the project's root and first commit. Written only when they change. */
export async function writeMeta(store: Store, root: string, rootCommit: string | undefined): Promise<void> {
	if (!store.projectId) return;
	const current = await readMeta(store, store.projectId);
	if (current && current.root === root && (current.rootCommit === rootCommit || !rootCommit)) return;
	await writeMetaFile(store, store.projectId, { root, rootCommit: rootCommit ?? current?.rootCommit, aliases: current?.aliases ?? [] });
}

export async function writeMetaFile(store: Store, id: string, meta: ProjectMeta): Promise<void> {
	await atomicWrite(store.metaPath(id), `${JSON.stringify(meta, null, 2)}\n`);
}

export { ENTRY_FORMAT };
